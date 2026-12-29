"""One device-level serialized read/write owner and finite remote-control leases."""

import asyncio
import math
import time
from contextlib import asynccontextmanager, contextmanager
from dataclasses import replace
from datetime import datetime, timedelta, timezone

from .legacy import IdentityMismatch, decode_float, decode_u32
from .model.alarms import ALARM_KEYS, AlarmTracker
from .model.points import CONTROLS, MEASUREMENTS, tidy
from .model.remote import REMOTE_KEYS, RemoteDraft
from .model.tou import OUTSIDE_MODES, WEEKDAYS, TouSchedule
from .profiles import get_profile
from .transport.modbus_tcp import UNSUPPORTED_CODES, DeviceException, EnergyLibError

SLOW_TIER = 30  # seconds: alarms, identity and control state
# Hardware can change without a reconnect (a battery/BMS connected later): re-probe
# capabilities on this tier so the host can add or remove entities.
CAPABILITY_TIER = 600
# HA starts each poll exactly one interval after the previous start, a few ms
# before a point's tier has fully elapsed; without slack every other tick is lost.
TIER_SLACK = 1.0


class ControlError(EnergyLibError):
    """Rejected or uncertain command. No private values in exception messages."""


class PartialWrite(ControlError):
    """A command may be partially applied: inspect authoritative read-back."""


class _PollDeferred(Exception):
    """Cooperative yield at a completed read boundary, never a transport failure."""


class DeviceRuntime:
    def __init__(self, client, profile_id, *, clock=time.monotonic, task_factory=None):
        self.client = client
        self.client.verify_write_identity = self._identity
        self.client.authorize_write_retry = self._authorize_write_retry
        self.client.read_checkpoint = self._poll_read_checkpoint
        self.profile = get_profile(profile_id)
        # The host (e.g. HA) can own background tasks so they are tracked and
        # cancelled on unload/shutdown; plain asyncio is the library default.
        self._task_factory = task_factory or asyncio.create_task
        self.identity = None
        self._lock = asyncio.Lock()
        self._pending_controls = 0
        self._control_tasks = {}
        self._poll_task = None
        self.last_control_timing = None
        self.poll_deferred = False
        self._clock = clock
        self._timestamps = {}
        self.values = {}
        self.attributes = {}
        self.controls = {}
        self.schedule = None
        self.allow_control = False
        self.last_command = "none"
        self._lease_task = None
        self._lease_generation = 0
        self.remote_deadline = None
        self._heartbeat = 0
        self._generation = -1
        self._identity_checked = -math.inf
        self._capabilities_checked = -math.inf
        self._known_capabilities = None  # From the last completed probe only.
        self.capabilities_changed = False  # The host reloads to add/remove entities.
        self._closed = False
        self.last_frame_count = 0
        self.alarms = AlarmTracker(self.profile.describe_alarm)
        self.draft = RemoteDraft()
        self.remote_status = "idle"
        self.remote_end_time = None
        self.remote_target = None
        self._poll_uncertain = False  # "unconfirmed" caused only by a failed poll
        # Mode to restore when leaving remote control: entering switches the device
        # to its manual mode, which it keeps after the session ends.
        self._remote_restore_mode = None
        self.state_changed = None

    @property
    def unique_id(self):
        return f"{self.profile.namespace}_{self.identity.serial}"

    @property
    def device_name(self):
        """Profile name plus the serial's last 4 characters, so devices stay distinct."""
        return f"{self.profile.device_name} {self.identity.serial[-4:]}"

    async def initialize(self, expected_serial=None):
        async with self._lock:
            await self._identity(expected_serial)
            await self.profile.configure(self.client, self.identity)
            await self._verify_connection()
            self._generation = self.client.generation
            self._capabilities_probed()

    def _capabilities_probed(self):
        """Record a completed probe; flag a change so the host can rebuild entities.

        Compared with the last completed probe, so a probe interrupted half-way
        (which resets the profile's sets first) never looks like a change.
        """
        current = frozenset(self.profile.capabilities)
        if self._known_capabilities is not None and current != self._known_capabilities:
            self.capabilities_changed = True
        self._known_capabilities = current
        self._capabilities_checked = self._clock()

    def _ensure_open(self):
        if self._closed:
            raise ControlError("Device runtime is closed")

    async def _identity(self, expected=None, *, allow_closed=False):
        if not allow_closed:
            self._ensure_open()
        identity = await self.profile.identify(self.client)
        if expected is None and self.identity is not None:
            expected = self.identity.serial
        if expected is not None and identity.serial != expected:
            raise IdentityMismatch("Endpoint identity changed")
        self.identity = identity
        self.client.write_generation = self.client.generation
        self._identity_checked = self._clock()

    async def _verify_connection(self):
        """A transparent read retry must not publish another device's data."""
        if self.client.write_generation != self.client.generation:
            await self._identity()

    async def _authorize_write_retry(self, address, words):
        """A reconnect can change limits or the constraints on a pending target."""
        await self._prepare_locked()
        self._gate()
        await self.profile.validate_write_retry(
            self.client, address, words, remote_owned=self.remote_deadline is not None
        )
        if self.client.generation != self._generation:
            raise ControlError("Connection changed while validating write retry")

    async def _prepare_locked(self, *, verify=True):
        """Verify identity and refresh capabilities before using a new connection.

        Polls may skip the identity read on a connection that is still the one
        last verified; any reconnect is re-identified by _verify_connection.
        """
        if (
            verify
            or not getattr(self.client, "connected", False)
            or self._generation != self.client.generation
        ):
            await self._identity()
        if self._generation == self.client.generation:
            return False
        await self.profile.configure(self.client, self.identity)
        await self._verify_connection()
        self._generation = self.client.generation
        self._capabilities_probed()
        self._timestamps.clear()
        return True

    def points(self):
        return [
            p
            for p in MEASUREMENTS.values()
            if (
                (
                    p.key in self.profile.mappings
                    or p.kind == "schedule"
                    or (p.key in ALARM_KEYS and "active_alarms" in self.profile.mappings)
                    or (
                        p.key in REMOTE_KEYS
                        and self.allow_control
                        and self.profile.controls_supported
                    )
                )
                and p.capabilities <= self.profile.capabilities
                and (p.kind != "schedule" or self.allow_control)
            )
        ]

    async def _read(self, mapping):
        if mapping.function == 2:
            result = await self.profile.read_discrete_inputs(
                self.client, mapping.address, mapping.count, unit_id=mapping.unit
            )
        else:
            result = await self.client.read_registers(
                mapping.function, mapping.address, mapping.count, unit_id=mapping.unit
            )
        await self._verify_connection()
        return result

    async def refresh(self, enabled, *, force=False):
        async with self._lock:
            self._poll_task = asyncio.current_task()
            self.poll_deferred = False
            count = self.client.requests
            try:
                self._poll_read_checkpoint()
                now = self._clock()
                # Identity and control state change rarely: check them on the 30 s
                # tier, not on every fast energy-flow tick.
                verify = force or now - self._identity_checked >= SLOW_TIER - TIER_SLACK
                if await self._prepare_locked(verify=verify):
                    force = True
                elif now - self._capabilities_checked >= CAPABILITY_TIER - TIER_SLACK:
                    await self.profile.configure(self.client, self.identity)
                    await self._verify_connection()
                    self._capabilities_probed()
                supported = {p.key for p in self.points()}
                enabled = set(enabled) & supported
                # Every enabled summary depends on exactly the same source reads.
                alarm_due = bool(enabled & ALARM_KEYS) and (
                    force
                    or now - self._timestamps.get("active_alarms", -math.inf)
                    >= SLOW_TIER - TIER_SLACK
                )
                if alarm_due:
                    for mapping in self.profile.mappings["active_alarms"]:
                        try:
                            bits = await self._read(mapping)
                        except EnergyLibError:
                            bits = None
                        self.alarms.observe(mapping, bits)
                    self._publish_alarms()
                    self._timestamps["active_alarms"] = now
                due = {
                    k
                    for k in enabled
                    if k not in ALARM_KEYS | REMOTE_KEYS
                    and (
                        force
                        or now - self._timestamps.get(k, -math.inf)
                        >= MEASUREMENTS[k].interval - TIER_SLACK
                    )
                }
                maps = [m for k in due for m in self.profile.mappings.get(k, ())]
                raw = {}
                blocks = self.profile.plan_reads(maps)
                for block in blocks:
                    self._poll_read_checkpoint()
                    try:
                        words = await self._read(block)
                    except DeviceException as err:
                        if not self.profile.can_fallback_read(block, err.code):
                            raise
                        # Only a definitive per-map response can isolate unsupported points.
                        for mapping in block.mappings:
                            try:
                                raw[mapping] = await self._read(mapping)
                            except DeviceException as point_error:
                                if point_error.code not in (*UNSUPPORTED_CODES, 11):
                                    raise
                                raw[mapping] = None
                    else:
                        for mapping in block.mappings:
                            offset = mapping.address - block.address
                            raw[mapping] = words[offset : offset + mapping.count]
                self._poll_read_checkpoint()
                for key in due:
                    if key == "tou_schedule":
                        await self._read_schedule()
                    else:
                        self._decode(key, raw)
                        if (
                            key == "battery_total_soc"
                            and self.values[key] is None
                            and self.profile.single_battery_confirmed
                        ):
                            mapping = self.profile.mappings["battery_soc"][0]
                            try:
                                self.values[key] = decode_float(
                                    await self._read(mapping), kind="soc"
                                )
                            except DeviceException as err:
                                if err.code not in UNSUPPORTED_CODES:
                                    raise
                        if (
                            key in ("battery_total_soc", "battery_soc")
                            and self.values[key] == 0
                            and await self._bms_offline()
                        ):
                            self.values[key] = None
                    self._timestamps[key] = now
                if (
                    self.allow_control
                    and self.profile.controls_supported
                    and (
                        force
                        or now - self._timestamps.get("controls", -math.inf)
                        >= SLOW_TIER - TIER_SLACK
                    )
                ):
                    self._poll_read_checkpoint()
                    self.controls = await self.profile.read_controls(self.client, strict=False)
                    self._timestamps["controls"] = now
                    if (
                        self._poll_uncertain
                        and self.remote_deadline is not None
                        and self.controls.get("remote_control")
                    ):
                        # This poll re-read the device: our session is still active.
                        self._poll_uncertain = False
                        target = self.remote_target or 0
                        self.remote_status = (
                            "charging" if target < 0 else "discharging" if target > 0 else "holding"
                        )
                await self._verify_connection()
                self.last_frame_count = self.client.requests - count
                self._publish_remote()
                return {k: self.values.get(k) for k in enabled}
            except _PollDeferred:
                # Includes profile-internal alarm/control/TOU/identity reads.
                # The in-flight exchange finished; keep unfinished tiers due.
                self.last_frame_count = self.client.requests - count
                self.poll_deferred = True
                self._publish_alarms()
                self._publish_remote()
                return {k: self.values.get(k) for k in enabled}
            except BaseException:
                self._timestamps.clear()  # Recovery must not publish stale slow-tier values.
                self._identity_checked = -math.inf  # Re-verify on the next poll.
                for mapping in self.profile.mappings.get("active_alarms", ()):
                    self.alarms.observe(mapping, None)
                self._publish_alarms()
                if self.remote_deadline is not None:
                    # Only this poll failed; a later poll may confirm the session again.
                    self._poll_uncertain = True
                    self.remote_status = "unconfirmed"
                    self._publish_remote()
                raise
            finally:
                self._poll_task = None

    async def _bms_offline(self):
        """Whether a charge of 0 % only means that the BMS does not answer.

        A real 6 kW inverter went from 100 % to 0 % when its BMS dropped out, with the
        battery still at 53.7 V. A battery without a BMS that really is at 0 % becomes
        unknown too: the inverter does not tell the two apart.
        """
        try:
            (mapping,) = self.profile.mappings["bms_online"]
            return decode_float(await self._read(mapping), kind="capability") == 0
        except DeviceException as err:
            if err.code not in UNSUPPORTED_CODES:
                raise
            return False

    async def _read_schedule(self):
        """The plan sensor; a plan that cannot be shown never stops the other readings."""
        key = "tou_schedule"
        try:
            self.schedule = await self.profile.read_schedule(self.client)
        except ValueError:
            # E.g. an unknown code written by the app. Saving a new plan replaces it.
            self.schedule = None
            self.values[key] = "unreadable"
            self.attributes[key] = {"readable": False}
        except DeviceException as err:
            if err.code not in UNSUPPORTED_CODES:
                raise
            self.schedule = self.values[key] = None
            self.attributes.pop(key, None)
        else:
            self.values[key] = "configured" if self.schedule.periods else "empty"
            self.attributes[key] = self.schedule.as_dict()

    def _publish_alarms(self):
        values, attributes = self.alarms.snapshot(self.profile.mappings.get("active_alarms", ()))
        # Grid/battery link state for flow displays: an active "disconnected" alarm
        # proves it; its absence proves nothing until every alarm source was read.
        codes = {a["code"] for a in attributes["alarms"]}
        # Alarms about the grid itself (outage, voltage or frequency out of range):
        # marked so a display can tell them from faults of the device (copies; the
        # tracker's records are not changed).
        grid_side = getattr(self.profile, "grid_side_alarms", frozenset())
        if grid_side:
            attributes = {
                **attributes,
                "alarms": [
                    {**a, "grid_side": True} if a["code"] in grid_side else a
                    for a in attributes["alarms"]
                ],
            }
        for link, wanted in getattr(self.profile, "link_alarms", {}).items():
            attributes[f"{link}_disconnected"] = (
                True if codes & wanted else False if attributes["complete"] else None
            )
        self.values.update(values)
        for key in ALARM_KEYS:
            self.attributes[key] = (
                attributes
                if key in ("active_alarms", "alarm_status")
                else {k: attributes[k] for k in ("complete", "unknown_count", "info_count")}
            )

    def _publish_remote(self):
        if self.remote_deadline is None and self.controls.get("remote_control"):
            # After an abrupt restart (or App control), an active device session
            # is not an owned HA task. Do not present it as idle or resume it.
            self.remote_status = "unconfirmed"
        self.values["remote_status"] = self.remote_status
        self.values["remote_end_time"] = self.remote_end_time
        self.attributes["remote_status"] = {
            "target_power_kw": self.remote_target,
            "end_time": self.remote_end_time.isoformat() if self.remote_end_time else None,
            "last_command": self.last_command,
        }

    def _remote_changed(self):
        self._publish_remote()
        if self.state_changed is not None and not self._closed:
            self.state_changed()

    def _decode(self, key, raw):
        maps = self.profile.mappings.get(key, ())
        parts = [raw.get(m) for m in maps]
        self.attributes.pop(key, None)
        if not parts or any(p is None for p in parts):
            self.values[key] = None
            return
        if maps[0].encoding == "bits":
            # FC02 points: a single link bit, or an enum the profile decodes.
            if MEASUREMENTS[key].kind == "connectivity":
                self.values[key] = bool(parts[0][0])
            else:
                self.values[key] = self.profile.decode_enum(key, parts[0])
        else:
            values = [
                decode_u32(words)
                if m.encoding == "u32"
                else decode_float(words, kind=MEASUREMENTS[key].kind)
                for words, m in zip(parts, maps, strict=True)
            ]
            # Profiles convert device sign conventions to the standard ones here
            # (grid + = import, battery + = discharge).
            values = [None if v is None else v * m.scale for v, m in zip(values, maps, strict=True)]
            if key == "work_mode":
                self.values[key] = self.profile.decode_enum(key, values[0])
            elif MEASUREMENTS[key].kind == "connectivity":
                self.values[key] = values[0] == 1
            elif MEASUREMENTS[key].kind == "heat":
                self.values[key] = (
                    None if values[0] is None else self.profile.decode_binary(key, values[0])
                )
            else:
                decoder = getattr(self.profile, "decode_value", None)
                if decoder is not None and len(values) > 1:
                    value = decoder(key, values)
                else:
                    value = max(values) if all(v is not None for v in values) else None
                self.values[key] = tidy(key, value)

    def control_options(self, definition, *, restoring=False):
        """Standard options this profile can encode and this model offers.

        Restoring a mode the device was already in (set from the App) only needs
        it to be encodable, not offered for selection.
        """
        if definition.key != "work_mode":
            return definition.options
        known = set(self.profile.work_mode_codes.values())
        return tuple(
            o
            for o in definition.options
            if o in known and (restoring or self.profile.work_mode_offered(o))
        )

    def _gate(self):
        self._ensure_open()
        if not self.allow_control or not self.profile.controls_supported:
            raise ControlError("Control is not enabled for this verified profile")

    async def _write_float(self, address, value):
        await self.profile.write_float(self.client, address, value)

    def _poll_read_checkpoint(self):
        task = asyncio.current_task()
        if self._pending_controls and self._poll_task is task and task not in self._control_tasks:
            raise _PollDeferred

    @contextmanager
    def prioritize_control(self):
        """Announce queued commands before any HA/device lock is acquired."""
        self._pending_controls += 1
        task = asyncio.current_task()
        self._control_tasks[task] = self._control_tasks.get(task, 0) + 1
        try:
            yield
        finally:
            self._pending_controls -= 1
            self._control_tasks[task] -= 1
            if not self._control_tasks[task]:
                del self._control_tasks[task]

    @asynccontextmanager
    async def _control_lock(self):
        queued = time.monotonic()
        with self.prioritize_control():
            async with self._lock:
                acquired, requests = time.monotonic(), self.client.requests
                try:
                    yield
                finally:
                    finished = time.monotonic()
                    self.last_control_timing = {
                        "queue_ms": round((acquired - queued) * 1000, 1),
                        "operation_ms": round((finished - acquired) * 1000, 1),
                        "total_ms": round((finished - queued) * 1000, 1),
                        "requests": self.client.requests - requests,
                    }

    def _check_soc_order(self, key, value):
        """Minimum <= backup <= maximum SOC, judged from cached values only.

        An unknown counterpart (empty cache or a limit the device does not offer)
        is left to the write read-back; a device already in conflict (set from
        the App) only blocks SOC writes.
        """
        pairs = [
            ("min_soc", "backup_soc", "Minimum SOC must not exceed backup SOC"),
            ("backup_soc", "max_soc", "Backup SOC must not exceed maximum SOC"),
        ]
        if "battery_2" in self.profile.capabilities:
            pairs += [
                (low + "_2", high + "_2", "Battery 2 " + message[0].lower() + message[1:])
                for low, high, message in pairs
            ]
        for low_key, high_key, message in pairs:
            low = value if low_key.removesuffix("_2") == key else self.controls.get(low_key)
            high = value if high_key.removesuffix("_2") == key else self.controls.get(high_key)
            if low is not None and high is not None and low > high:
                raise ControlError(message)

    async def set_control(self, key, value):
        self._gate()
        if key not in self.profile.control_keys:
            raise ControlError("Unsupported control")
        if key == "remote_power":
            return await self.set_battery_power(value, 300)
        if key == "remote_control":
            if value:
                return await self.set_battery_power(0, 300)
            return await self.stop_remote()
        async with self._control_lock():
            # A live connection is already pinned to its verified identity.
            # Re-identify/re-probe on reconnect, not before every parameter edit.
            await self._prepare_locked(verify=False)
            self._gate()
            if key not in self.profile.control_keys:
                raise ControlError("Unsupported control")
            definition = next(c for c in CONTROLS if c.key == key)
            if definition.options:
                if value not in self.control_options(definition):
                    raise ControlError("Unsupported mode")
            elif (isinstance(value, bool) and definition.platform != "switch") or not isinstance(
                value, (int, float)
            ):
                raise ControlError("Numeric value required")
            else:
                try:
                    low, high = definition.limits(self.profile.max_power_kw)
                except ValueError as err:
                    raise ControlError("Profile does not declare a rated power") from err
                if not math.isfinite(value) or not low <= value <= high:
                    raise ControlError("Value outside limits")
            if key == "work_mode" and self.remote_deadline is None:
                remote = self.controls.get("remote_control")
                if remote is None:
                    # Only right after start-up/recovery: one read, so a session
                    # started from the App is never overridden blindly.
                    remote = (await self.profile.read_controls(self.client, {"remote_control"}))[
                        "remote_control"
                    ]
                if remote:
                    raise ControlError("Stop remote control first")
            elif key == "work_mode":
                raise ControlError("Stop remote control first")
            if key in ("min_soc", "backup_soc", "max_soc"):
                self._check_soc_order(key, value)
            if key == "inverter_power" and not value and self.remote_deadline is not None:
                raise ControlError("Stop remote control first")
            # Basic edits have no dependency pre-read: the checks above use cached
            # control state (refreshed by every read-back and the 30 s tier).
            # Confirm every target through exact raw read-back.
            try:
                confirmed = await self.profile.apply_control(self.client, key, value)
                await self._verify_connection()
                if not self.controls:
                    # Bootstrap still needs a full snapshot. Normal edits reuse
                    # the exact raw read-back already obtained for each write.
                    confirmed = await self.profile.read_controls(self.client, strict=False)
                    await self._verify_connection()
                    self._timestamps["controls"] = self._clock()
                self.controls.update(confirmed)
                if "work_mode" in confirmed:
                    self.values["work_mode"] = confirmed["work_mode"]
                    self._timestamps["work_mode"] = self._clock()
                self.last_command = "confirmed"
                self._publish_remote()
            except asyncio.CancelledError:
                # The device may already have applied a write whose confirmation
                # was interrupted. Invalidate cached controls, never resend on
                # cancellation; the next poll reads the authoritative state.
                self.last_command = "uncertain"
                self.controls = {}
                self._timestamps.pop("controls", None)
                self._publish_remote()
                raise
            except EnergyLibError as err:
                self.last_command = "uncertain"
                await self._update_controls_best_effort()
                raise PartialWrite("Command failed; some parameters may have changed") from err

    async def _update_controls_best_effort(self):
        try:
            await self._identity()
            self.controls = await self.profile.read_controls(self.client, strict=False)
            await self._verify_connection()
            now = self._clock()
            self._timestamps["controls"] = now
            # This read-back also confirms the mode sensor; do not leave the
            # read-only mode stale until its 60-second polling tier is due.
            self.values["work_mode"] = self.controls.get("work_mode")
            self._timestamps["work_mode"] = now
            self._publish_remote()
        except EnergyLibError:
            self.controls = {}

    async def set_schedule(self, data, *, activate=False):
        self._gate()
        if type(activate) is not bool:
            raise ControlError("activate must be boolean")
        async with self._lock:
            await self._prepare_locked()
            self._gate()
            if "ctrl_tou" not in self.profile.capabilities or self.profile.tou_limits is None:
                raise ControlError("Device does not expose the TOU registers")
            schedule = TouSchedule.parse(data, self.profile.tou_limits)
            actual = await self.profile.read_controls(self.client, {"work_mode", "remote_control"})
            if actual["remote_control"]:
                raise ControlError("Stop remote control before editing TOU")
            previous = actual["work_mode"]
            mode = next(c for c in CONTROLS if c.key == "work_mode")
            if previous not in self.control_options(mode, restoring=True):
                raise ControlError("Cannot safely restore current mode")
            today = datetime.now().date()
            try:
                current = await self.profile.read_schedule(self.client)
            except ValueError:
                # The plan on the device cannot be read: this one replaces it whole.
                current = TouSchedule((), WEEKDAYS, OUTSIDE_MODES[0])
                current = replace(
                    current,
                    **dict(zip(("valid_from", "valid_until"), self.profile.fresh_validity(today))),
                )
            # Validity is not editable through this API or the native forms.
            # Retain the device's current bounds, even for a stale draft, unless
            # they have already expired: a saved plan would then never run.
            valid_from, valid_until = current.valid_from, current.valid_until
            if valid_until is not None and (
                valid_until < _calendar_day(today)
                or (valid_from is not None and valid_from > valid_until)
            ):
                valid_from, valid_until = self.profile.fresh_validity(today)
            schedule = replace(
                schedule,
                outside_mode=(
                    current.outside_mode if schedule.outside_mode is None else schedule.outside_mode
                ),
                valid_from=valid_from,
                valid_until=valid_until,
            )
            try:
                await self.profile.write_schedule(self.client, schedule)
                readback = await self.profile.read_schedule(self.client)
                await self._verify_connection()
                if not self.profile.schedules_equal(readback, schedule):
                    raise PartialWrite("TOU read-back mismatch")
                self.schedule = readback
                await self.profile.apply_control(
                    self.client, "work_mode", "time_of_use" if activate else previous
                )
                await self._verify_connection()
                self.last_command = "confirmed"
            except (EnergyLibError, ValueError) as err:
                self.schedule = None
                self.last_command = "uncertain"
                raise PartialWrite(
                    "TOU partially written; mode is not automatically reactivated"
                ) from err
            finally:
                await self._update_controls_best_effort()
                self._timestamps.pop("tou_schedule", None)

    async def set_battery_power(self, power_kw, duration):
        self._gate()
        if any(
            isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v)
            for v in (power_kw, duration)
        ):
            raise ControlError("Finite numeric power and duration required")
        if not 1 <= duration <= 86400:
            raise ControlError("Power or duration outside device limits")
        async with self._lock:
            await self._prepare_locked()
            self._gate()
            if not self.profile.max_power_kw or abs(power_kw) > self.profile.max_power_kw:
                raise ControlError("Power or duration outside device limits")
            actual = await self.profile.read_controls(self.client, {"work_mode", "remote_control"})
            if actual["work_mode"] == "time_of_use":
                raise ControlError("Leave TOU before starting remote control")
            if actual["remote_control"] and self.remote_deadline is None:
                raise ControlError("An unowned remote session must first be stopped")
            if self.remote_deadline is None:
                # A renewal keeps the mode recorded when the session started.
                mode = actual["work_mode"]
                options = self.control_options(
                    next(c for c in CONTROLS if c.key == "work_mode"), restoring=True
                )
                self._remote_restore_mode = (
                    mode if mode in options and mode != "time_of_use" else "self_consumption"
                )
            failure = None
            try:
                await self.profile.enter_remote(self.client, power_kw, self._restore_mode())
                await self._send_heartbeat()
                self.remote_deadline = self._clock() + duration
                self.remote_end_time = datetime.now(timezone.utc) + timedelta(seconds=duration)
                self.remote_target = float(power_kw)
                self.remote_status = (
                    "charging" if power_kw < 0 else "discharging" if power_kw > 0 else "holding"
                )
                # A renewed lease has its own owner. An old worker may already
                # be waiting to clean up after expiry or a heartbeat failure.
                self._lease_generation += 1
                if self._lease_task is not None:
                    self._lease_task.cancel()
                self._lease_task = self._task_factory(self._lease_loop(self._lease_generation))
                self.last_command = "confirmed"
            except EnergyLibError as err:
                failure = err
                self.last_command = "uncertain"
                self.remote_status = "unconfirmed"
            finally:
                await self._update_controls_best_effort()
                if not self.controls:
                    self.remote_status = "unconfirmed"
                elif (
                    failure is not None
                    and self.remote_deadline is None
                    and self.controls.get("remote_control") == 0
                ):
                    # Read-back proves no session started: nothing is left to resolve.
                    self.remote_status = "idle"
                self._remote_changed()
            if failure is not None:
                if self.remote_status == "idle":
                    raise ControlError("The device did not accept the remote request") from failure
                raise PartialWrite(
                    "Remote request uncertain; watchdog remains authoritative"
                ) from failure

    def _restore_mode(self):
        """Unknown after a restart (an unowned session): self-consumption, like the escape."""
        return self._remote_restore_mode or "self_consumption"

    async def _send_heartbeat(self):
        self._heartbeat = (self._heartbeat + 1) & 0xFFFF
        await self.profile.heartbeat(self.client, self._heartbeat)

    async def _lease_loop(self, generation):
        try:
            while generation == self._lease_generation and self.remote_deadline is not None:
                remaining = self.remote_deadline - self._clock()
                if remaining <= 0:
                    break
                await asyncio.sleep(min(10, remaining))
                async with self._lock:
                    if (
                        generation != self._lease_generation
                        or self.remote_deadline is None
                        or self._clock() >= self.remote_deadline
                    ):
                        break
                    await self._identity()
                    await self._send_heartbeat()
        except EnergyLibError:
            # A lost heartbeat means the device may have left early: stays unconfirmed.
            self._poll_uncertain = False
            self.last_command = "uncertain"
            self.remote_status = "unconfirmed"
        finally:
            async with self._lock:
                if generation == self._lease_generation:
                    try:
                        await self._identity()
                        await self.profile.leave_remote(self.client, self._restore_mode())
                        await self._verify_connection()
                        # A confirmed exit resolves doubt left by a failed poll, but not
                        # by a failed heartbeat or command.
                        if self.remote_status != "unconfirmed" or self._poll_uncertain:
                            self.remote_status = "completed"
                            self.last_command = "confirmed"
                    except EnergyLibError:
                        self.last_command = "uncertain"
                        self.remote_status = "unconfirmed"
                    finally:
                        self.remote_deadline = None
                        self.remote_end_time = None
                        self._lease_task = None
                        self._poll_uncertain = False
                        await self._update_controls_best_effort()
                        if not self.controls:
                            self.remote_status = "unconfirmed"
                        self._remote_changed()

    def _cancel_lease_locked(self):
        """Invalidate the worker before cancellation; caller owns the device lock."""
        self._lease_generation += 1
        task, self._lease_task = self._lease_task, None
        self.remote_deadline = None
        self.remote_end_time = None
        self._poll_uncertain = False
        if task is not None:
            task.cancel()
        return task

    async def stop_remote(self):
        self._gate()
        task = None
        try:
            async with self._lock:
                await self._prepare_locked()
                self._gate()
                task = self._cancel_lease_locked()
                try:
                    await self._identity()
                    await self.profile.leave_remote(self.client, self._restore_mode())
                    await self._verify_connection()
                    self.last_command = "confirmed"
                    self.remote_status = "stopped"
                except EnergyLibError:
                    self.last_command = "uncertain"
                    self.remote_status = "unconfirmed"
                    raise
                finally:
                    await self._update_controls_best_effort()
                    if not self.controls:
                        self.remote_status = "unconfirmed"
                    self._remote_changed()
        finally:
            if task is not None:
                await asyncio.gather(task, return_exceptions=True)

    async def close(self):
        task = None
        try:
            async with self._lock:
                self._closed = True
                owned_remote = self.remote_deadline is not None
                task = self._cancel_lease_locked()
                if owned_remote and self.profile.controls_supported:
                    try:
                        await self._identity(allow_closed=True)
                        await self.profile.leave_remote(self.client, self._restore_mode())
                    except EnergyLibError:
                        self.last_command = "uncertain"
                await self.client.close()
        finally:
            if task is not None:
                await asyncio.gather(task, return_exceptions=True)

    def schedule_status(self, now: datetime):
        if self.schedule is None:
            return "unreadable" if self.values.get("tou_schedule") == "unreadable" else None
        if self.controls.get("remote_control"):
            return "remote"
        if self.controls.get("work_mode") != "time_of_use":
            return "inactive"
        p = self.schedule.active(now)
        if p:
            return p.type
        until = self.schedule.valid_until
        return "expired" if until is not None and until < _calendar_day(now) else "outside_period"


def _calendar_day(day):
    """The device stores local calendar dates as UTC midnights (see TouSchedule.active)."""
    return datetime(day.year, day.month, day.day, tzinfo=timezone.utc)
