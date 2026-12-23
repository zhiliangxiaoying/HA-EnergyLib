"""Native manual and Zeroconf configuration for one inverter per entry."""

import asyncio
import re
from typing import Any

import voluptuous as vol
from homeassistant.config_entries import ConfigEntryState, ConfigFlow, ConfigFlowResult
from homeassistant.const import CONF_HOST, CONF_PORT
from homeassistant.helpers import selector
from homeassistant.helpers.service_info.zeroconf import ZeroconfServiceInfo

from . import auto_add, replace
from .const import (
    AECC_PROFILE_ID,
    CONF_ALLOW_CONTROL,
    CONF_PROFILE,
    CONF_PROFILE_ID,
    CONF_SOURCE,
    CONF_UNIT_ID,
    DEFAULT_PORT,
    DEFAULT_UNIT_ID,
    DOMAIN,
    PROFILE,
    SOURCE_AECC_LOCAL,
)
from .energylib_core.profiles import get_profile
from .protocol.device import (
    DeviceIdentity,
    IdentityMismatch,
    UnsupportedDevice,
)
from .protocol.discovery import Discovery, parse_discovery
from .protocol.modbus import CannotConnect, EnergyLibError, ModbusTcpClient

# AECC devices announce their local interface as `sxd-mdns-if…` over `_http._tcp`.
AECC_SERVICE = "_http._tcp.local."
AECC_NAME_PREFIX = "sxd-mdns-if"
AECC_PORT = 8080  # its default; the announcement may name another
LOGGER_PORT = 8888  # the data logger's Modbus TCP port
LOGGER_PORTS = {DEFAULT_PORT, LOGGER_PORT}  # DEFAULT_PORT: the form's default
AECC_TS_TYPE = 131  # an EMS with a Shenggerui inverter behind it (aecc_local.TS_DEVICE_TYPE)


async def async_probe(data: dict[str, Any]) -> DeviceIdentity:
    """Identify without keeping an unused connection alive."""
    client = ModbusTcpClient(data[CONF_HOST], data[CONF_PORT], data[CONF_UNIT_ID])
    try:
        return await get_profile(data.get(CONF_PROFILE_ID, "sinexcel_v2")).identify(client)
    finally:
        await client.close()


class EnergyLibConfigFlow(ConfigFlow, domain=DOMAIN):
    """Validate business-interface identity before creating/updating an entry."""

    VERSION = 2

    @staticmethod
    def async_get_options_flow(config_entry):
        from .options_flow import EnergyLibOptionsFlow

        return EnergyLibOptionsFlow()

    def __init__(self) -> None:
        self._discovery: Discovery | None = None
        self._data: dict[str, Any] = {}
        # Names of the inverters that cannot be reached, and whether one is being chosen.
        self._unreachable = ""
        self._picking = False

    def _schema(self, suggested: dict[str, Any]) -> vol.Schema:
        # One protocol profile (Sinexcel V001B031) for real and simulated devices,
        # so the user only supplies the connection. HA's deprecated advanced mode
        # (show_advanced_options, always True since 2026.x) is not used.
        schema = vol.Schema(
            {
                vol.Required(CONF_HOST): vol.All(str, vol.Length(min=1)),
                # A form convenience, not a guarantee about the device endpoint.
                # Discovery and failed submissions keep their actual/chosen port.
                vol.Required(CONF_PORT, default=suggested.get(CONF_PORT, DEFAULT_PORT)): vol.All(
                    vol.Coerce(int), vol.Range(min=1, max=65535)
                ),
                vol.Required(
                    CONF_UNIT_ID, default=suggested.get(CONF_UNIT_ID, DEFAULT_UNIT_ID)
                ): vol.All(
                    selector.NumberSelector(
                        selector.NumberSelectorConfig(min=1, max=255, step=1, mode="box")
                    ),
                    # The selector returns float even with step=1. Reject fractional
                    # addresses before converting to the integer required by Modbus.
                    vol.In(range(1, 256)),
                    vol.Coerce(int),
                ),
            }
        )
        return self.add_suggested_values_to_schema(schema, suggested)

    def _connection_form(self, step: str, errors: dict[str, str]) -> ConfigFlowResult:
        """Keep advertised logger details visible on initial display and retries."""
        placeholders = {}
        if step == "discovery_confirm" and self._discovery:
            # TXT strings are untrusted text, not Markdown supplied by the device.
            placeholders = {
                key: re.sub(r"([\\`*_\[\]<>])", r"\\\1", value)
                for key, value in {
                    "logger_sn": self._discovery.logger_sn,
                    "logger_model": self._discovery.logger_model,
                    "logger_firmware": self._discovery.logger_fw,
                }.items()
            }
        return self.async_show_form(
            step_id=step,
            data_schema=self._schema(self._data),
            errors=errors,
            description_placeholders=placeholders,
        )

    async def _validate(self, data: dict[str, Any], *, automatic=False) -> DeviceIdentity:
        if data.get(CONF_PROFILE) != PROFILE:
            raise UnsupportedDevice("Unsupported profile")
        identity = await async_probe(data)
        existing = self._existing_entry(identity.serial)
        if (
            automatic
            and existing
            and getattr(existing, "source", None) != "ignore"
            and data[CONF_UNIT_ID] != existing.data.get(CONF_UNIT_ID, data[CONF_UNIT_ID])
        ):
            # A new logger may lead to a manually configured inverter. Preserve
            # its saved address only after checking it on the new endpoint too.
            expected = identity.serial
            data[CONF_UNIT_ID] = existing.data[CONF_UNIT_ID]
            identity = await async_probe(data)
            if identity.serial != expected:
                raise IdentityMismatch("Saved unit ID resolves to a different inverter")
        profile = get_profile(data.get(CONF_PROFILE_ID, "sinexcel_v2"))
        data.update(profile_id=profile.id, profile_version=profile.version, serial=identity.serial)
        if self._discovery and (data[CONF_HOST], data[CONF_PORT]) == (
            self._discovery.host,
            self._discovery.port,
        ):
            data["logger"] = self._discovery.metadata()
        await self.async_set_unique_id(f"{profile.namespace}_{identity.serial}")
        if existing and getattr(existing, "source", None) != "ignore":
            updates = {
                CONF_HOST: data[CONF_HOST],
                CONF_PORT: data[CONF_PORT],
                CONF_UNIT_ID: data[CONF_UNIT_ID],
            }
            if "logger" in data:
                updates["logger"] = data["logger"]
            elif (existing.data[CONF_HOST], existing.data[CONF_PORT]) != (
                data[CONF_HOST],
                data[CONF_PORT],
            ):
                # A manually corrected endpoint has no verified logger binding.
                updates["logger"] = None
            merged = {**existing.data, **updates}
            if merged != existing.data:
                self.hass.config_entries.async_update_entry(existing, data=merged)
        # The integration's update listener owns reloads, not the flow as well.
        self._abort_if_unique_id_configured(reload_on_update=False)
        return identity

    def _logger_entry(self, logger_sn: str):
        candidates = [
            entry
            for entry in self._async_current_entries()
            if (entry.data.get("logger") or {}).get("sn") == logger_sn
            and entry.data.get(CONF_PROFILE_ID, "sinexcel_v2") == "sinexcel_v2"
        ]
        # A logger reused with a different inverter may have historical bindings.
        # Ambiguous metadata never decides which inverter to update.
        return candidates[0] if len(candidates) == 1 else None

    def _existing_entry(self, serial: str | None):
        """Entry for this serial under any profile (v2 stores the verified serial)."""
        if serial is None:
            return None
        for entry in self._async_current_entries():
            profile_id = entry.data.get(CONF_PROFILE_ID, "sinexcel_v2")
            try:
                namespace = get_profile(profile_id).namespace
            except ValueError:
                continue
            if entry.unique_id in (serial, f"{namespace}_{serial}"):
                return entry
        return None

    async def async_step_user(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        return await self._async_configure("user", user_input)

    async def async_step_reconfigure(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Change the address of an inverter already added; it must be the same inverter."""
        entry = self._get_reconfigure_entry()
        aecc = entry.data.get(CONF_SOURCE) == SOURCE_AECC_LOCAL
        errors = {}
        if user_input is not None:
            data = {**entry.data, **user_input, CONF_HOST: user_input[CONF_HOST].strip()}
            try:
                if not data[CONF_HOST]:
                    raise CannotConnect("No address")
                if aecc:
                    # This interface does not report the serial: a system summary is all
                    # there is to check.
                    if not await self._aecc_answers(data):
                        raise UnsupportedDevice("No system summary")
                elif (await async_probe(data)).serial != entry.data["serial"]:
                    raise IdentityMismatch("A different inverter answers there")
            except IdentityMismatch:
                errors["base"] = "different_inverter"
            except UnsupportedDevice:
                errors["base"] = "unsupported_device"
            except EnergyLibError:
                errors["base"] = "cannot_connect"
            else:
                if data[CONF_HOST] != entry.data[CONF_HOST] and "logger" in data:
                    # A corrected address has no verified logger binding.
                    data["logger"] = None
                self.hass.config_entries.async_update_entry(entry, data=data)
                if entry.state is not ConfigEntryState.LOADED:
                    # A loaded entry reloads through its update listener.
                    self.hass.config_entries.async_schedule_reload(entry.entry_id)
                return self.async_abort(reason="reconfigure_successful")
        schema = self._schema(user_input or entry.data)
        if aecc:
            schema = vol.Schema(
                {
                    key: check
                    for key, check in schema.schema.items()
                    if key in (CONF_HOST, CONF_PORT)
                }
            )
        return self.async_show_form(
            step_id="reconfigure",
            data_schema=self.add_suggested_values_to_schema(schema, user_input or entry.data),
            errors=errors,
        )

    async def _aecc_answers(self, data: dict[str, Any]) -> bool:
        """Whether a local-interface device at this address returns a system summary."""
        from .energylib_core.aecc_local import summary
        from .energylib_core.transport.aecc_local import AeccLocalClient

        client = AeccLocalClient(data[CONF_HOST], data[CONF_PORT])
        try:
            return summary(await client.energy_parameters()) is not None
        finally:
            await client.close()

    async def async_step_zeroconf(self, discovery_info: ZeroconfServiceInfo) -> ConfigFlowResult:
        if getattr(discovery_info, "type", None) == AECC_SERVICE:
            return await self._async_aecc_discovery(discovery_info)
        try:
            self._discovery = parse_discovery(
                discovery_info.host, discovery_info.port, discovery_info.properties
            )
        except (TypeError, ValueError):
            return self.async_abort(reason="unsupported_discovery")
        logger_sn = self._discovery.logger_sn
        self.context["energylib_logger_sn"] = logger_sn
        if self._async_in_progress(
            include_uninitialized=True, match_context={"energylib_logger_sn": logger_sn}
        ):
            return self.async_abort(reason="already_in_progress")
        # A device the user already added keeps the profile and unit ID the user
        # chose; the advertisement itself never selects a profile.
        existing = self._logger_entry(logger_sn)
        profile_id = (
            existing.data.get(CONF_PROFILE_ID, "sinexcel_v2") if existing else "sinexcel_v2"
        )
        self._data = {
            CONF_HOST: self._discovery.host,
            CONF_PORT: self._discovery.port,
            CONF_UNIT_ID: existing.data[CONF_UNIT_ID]
            if existing
            else (self._discovery.unit_id or DEFAULT_UNIT_ID),
            CONF_PROFILE: PROFILE,
            CONF_PROFILE_ID: profile_id,
        }
        self.context["title_placeholders"] = {"name": f"EnergyLIB · {logger_sn}"}
        errors = {}
        try:
            await self._validate(self._data, automatic=True)
        except IdentityMismatch:
            return self.async_abort(reason="identity_mismatch")
        except UnsupportedDevice:
            errors["base"] = "unsupported_device"
        except EnergyLibError:
            # Allow the user to adjust unit ID/port when the advertised endpoint
            # is not ready. No config entry is created on a failed probe.
            errors["base"] = "cannot_connect"
        if not errors and await self._only_inverter():
            # The verified identity is the home's only EnergyLIB inverter: add it
            # read-only. Repairs asks the user before any control is allowed.
            return self.async_create_entry(
                title="EnergyLIB",
                data=self._data,
                options={CONF_ALLOW_CONTROL: False, auto_add.CONF_AUTO_ADDED: True},
            )
        if not errors:
            # An inverter is offline and a new one appeared: ask in Repairs
            # whether it was replaced. The discovery card stays for "no, a new one".
            if not replace.async_offer(self.hass, self._data) and self._async_current_entries():
                self.hass.async_create_background_task(
                    replace.async_watch(self.hass, self.flow_id, dict(self._data)),
                    "energylib replacement check",
                )
        return self._connection_form("discovery_confirm", errors)

    async def _async_aecc_discovery(self, info: ZeroconfServiceInfo) -> ConfigFlowResult:
        """An AECC device announcing its local interface (`sxd-mdns-if…` over `_http._tcp`).

        AECC publishes no table of device types (its document shows an EMS of type
        131), so none is filtered here: a device is added after the user confirms
        and a read returns a system summary; control stays off until allowed in the options.
        """
        if not (info.name or "").lower().startswith(AECC_NAME_PREFIX):
            return self.async_abort(reason="unsupported_discovery")
        props = {
            str(k): (v.decode() if isinstance(v, bytes) else str(v))
            for k, v in (info.properties or {}).items()
            if v is not None
        }
        serial = props.get("s_sn", "").strip()
        try:
            device_type = int(props.get("s_type") or 0)
            port = int(props.get("s_port") or info.port or 0)
        except ValueError:
            return self.async_abort(reason="unsupported_discovery")
        if not serial or not 1 <= port <= 65535:
            return self.async_abort(reason="unsupported_discovery")
        await self.async_set_unique_id(f"aecc_{serial}")
        # A known device that moved: follow its new address (the entry reloads itself).
        self._abort_if_unique_id_configured(
            updates={CONF_HOST: info.host, CONF_PORT: port}, reload_on_update=False
        )
        self._data = self._aecc_data(info.host, port, serial, device_type)
        if await self._aecc_added_by_address():
            return self.async_abort(reason="already_configured")
        # Typing this address in instead takes the serial from here (_async_aecc_manual).
        self.context["energylib_aecc"] = dict(self._data)
        self.context["title_placeholders"] = {"name": f"EnergyLIB · {serial}"}
        return await self.async_step_aecc_confirm()

    async def async_step_aecc_confirm(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        errors = {}
        if user_input is not None:
            try:
                if not await self._aecc_answers(self._data):
                    errors["base"] = "unsupported_device"
                elif self._data["device_type"] == AECC_TS_TYPE:
                    # Recognised by this if its address is ever typed in as well.
                    self._data["inverter_serial"] = await self._aecc_inverter_serial(self._data)
            except EnergyLibError:
                errors["base"] = "cannot_connect"
            if not errors and await self._aecc_bind(self._data.get("inverter_serial")):
                return self.async_abort(reason="already_configured")
            if not errors:
                # Added without control; a Shenggerui inverter behind the EMS can be
                # controlled once the user switches "allow control" on in the options.
                return self.async_create_entry(
                    title="EnergyLIB", data=self._data, options={CONF_ALLOW_CONTROL: False}
                )
        return self.async_show_form(
            step_id="aecc_confirm",
            errors=errors,
            description_placeholders={
                # TXT strings are untrusted text, not Markdown supplied by the device.
                "serial": re.sub(r"([\\`*_\[\]<>])", r"\\\1", self._data["serial"]),
                "host": self._data[CONF_HOST],
                "port": str(self._data[CONF_PORT]),
            },
        )

    @staticmethod
    def _aecc_data(host, port, serial, device_type) -> dict[str, Any]:
        return {
            CONF_SOURCE: SOURCE_AECC_LOCAL,
            CONF_HOST: host,
            CONF_PORT: port,
            "serial": serial,
            "device_type": device_type,
            CONF_PROFILE_ID: AECC_PROFILE_ID,
            "profile_version": 1,
        }

    def _aecc_entries(self) -> list:
        return [
            entry
            for entry in self._async_current_entries()
            if entry.data.get(CONF_SOURCE) == SOURCE_AECC_LOCAL
        ]

    async def _aecc_inverter_serial(self, data: dict[str, Any]) -> str | None:
        """The serial of the inverter behind this address, None when it gives none."""
        from .energylib_core.aecc_local import read_inverter_serial
        from .energylib_core.transport.aecc_local import AeccLocalClient

        client = AeccLocalClient(data[CONF_HOST], data[CONF_PORT])
        try:
            return await read_inverter_serial(client)
        finally:
            await client.close()

    async def _aecc_added_by_address(self) -> bool:
        """Whether the announced device was already added by typing its address in.

        That entry carries the inverter's serial, the announcement the EMS's: the
        inverter is asked once, then the entry remembers the EMS serial too.
        """
        for entry in self._aecc_entries():
            if entry.data.get("ems_serial") == self._data["serial"]:
                self._aecc_follow(entry)
                return True
        unbound = [
            e for e in self._aecc_entries() if e.data.get("manual") and not e.data.get("ems_serial")
        ]
        if not unbound:
            return False
        serial = await self._aecc_inverter_serial(self._data)
        if serial is None:
            # It does not say: the same address is the same device.
            for entry in unbound:
                if entry.data[CONF_HOST] == self._data[CONF_HOST]:
                    self._aecc_follow(entry)
                    return True
        return await self._aecc_bind(serial)

    async def _aecc_bind(self, inverter_serial: str | None) -> bool:
        """Give the entry of this inverter the announced serial and address."""
        for entry in self._aecc_entries() if inverter_serial else []:
            if inverter_serial in (entry.data.get("inverter_serial"), entry.data["serial"]):
                if entry.data[CONF_HOST] != self._data[CONF_HOST] and await self._aecc_still_there(
                    entry.data
                ):
                    continue  # both answer: two devices that give the same serial
                self._aecc_follow(entry)
                return True
        return False

    def _aecc_follow(self, entry) -> None:
        data = {
            **entry.data,
            CONF_HOST: self._data[CONF_HOST],
            CONF_PORT: self._data[CONF_PORT],
            "ems_serial": self._data["serial"],
            "device_type": self._data["device_type"] or entry.data.get("device_type"),
        }
        if data != entry.data:
            self.hass.config_entries.async_update_entry(entry, data=data)

    async def _async_aecc_manual(self, host: str, port: int) -> ConfigFlowResult | None:
        """Add the AECC device at a typed address; None when none answers there."""
        from .energylib_core.aecc_local import identify
        from .energylib_core.transport.aecc_local import AeccLocalClient

        client = AeccLocalClient(host, port)
        try:
            serial, device_type = await identify(client)
        except EnergyLibError:
            return None
        finally:
            await client.close()
        for entry in self._aecc_entries():
            known = entry.data.get("inverter_serial")
            if serial and serial in (known, entry.data["serial"]):
                if (entry.data[CONF_HOST], entry.data[CONF_PORT]) != (
                    host,
                    port,
                ) and not await self._aecc_still_there(entry.data):
                    # The same inverter at a new address (not two with one serial).
                    self.hass.config_entries.async_update_entry(
                        entry, data={**entry.data, CONF_HOST: host, CONF_PORT: port}
                    )
                return self.async_abort(reason="already_configured")
            if entry.data[CONF_HOST] == host and not (serial and known):
                return self.async_abort(reason="already_configured")
        # Found on the network as well, and waiting to be confirmed: the same identity,
        # so Home Assistant drops that card once this one is added.
        found = next(
            (
                item
                for flow in self._async_in_progress(include_uninitialized=True)
                if (item := (flow.get("context") or {}).get("energylib_aecc"))
                and item[CONF_HOST] == host
            ),
            None,
        )
        if found:
            self._data = {**found, "inverter_serial": serial}
        elif serial:
            self._data = {
                **self._aecc_data(host, port, serial, device_type),
                "inverter_serial": serial,
                "manual": True,
            }
        else:
            # Without a serial it could not be told apart from another one later.
            return self._connection_form("user", {"base": "no_serial"})
        await self.async_set_unique_id(f"aecc_{self._data['serial']}", raise_on_progress=False)
        self._abort_if_unique_id_configured(reload_on_update=False)
        # As when it is found on the network: added to be read, control stays off.
        return self.async_create_entry(
            title="EnergyLIB", data=self._data, options={CONF_ALLOW_CONTROL: False}
        )

    @staticmethod
    async def _port_open(host: str, port: int) -> bool:
        try:
            # 4 s: the third attempt of a lossy Wi-Fi link leaves after 3.
            async with asyncio.timeout(4):
                _, writer = await asyncio.open_connection(host, port)
        except (OSError, TimeoutError, UnicodeError):  # UnicodeError: a name like "a..b"
            return False
        writer.close()
        return True

    async def _aecc_still_there(self, data: dict[str, Any]) -> bool:
        try:
            return await self._aecc_answers(data)
        except EnergyLibError:
            return False

    async def async_step_replace(self, info: dict[str, Any]) -> ConfigFlowResult:
        """Started by replace.async_replace after the user confirmed in Repairs."""
        data, options = info["data"], info["options"]
        # The new inverter's discovery card is still open; this flow takes over
        # and HA closes that card once the entry exists.
        await self.async_set_unique_id(replace.unique_id(data), raise_on_progress=False)
        self._abort_if_unique_id_configured(reload_on_update=False)
        return self.async_create_entry(title="EnergyLIB", data=data, options=options)

    async def _only_inverter(self) -> bool:
        """Whether this discovery may be added without asking (see auto_add)."""
        if self._async_current_entries(include_ignore=True):
            return False
        if not await auto_add.async_allowed(self.hass, self._data.get("serial", "")):
            return False
        # Other loggers on the network announce within seconds; let them show up.
        await asyncio.sleep(auto_add.SETTLE_SECONDS)
        others = [
            flow
            for flow in self._async_in_progress(include_uninitialized=True)
            if flow["flow_id"] != self.flow_id
        ]
        return not others and not self._async_current_entries(include_ignore=True)

    async def async_step_discovery_confirm(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        return await self._async_configure("discovery_confirm", user_input)

    async def _async_configure(
        self, step: str, user_input: dict[str, Any] | None
    ) -> ConfigFlowResult:
        errors = {}
        if user_input is not None:
            self._data = {
                **user_input,
                CONF_PROFILE_ID: self._data.get(CONF_PROFILE_ID, "sinexcel_v2"),
                CONF_PROFILE: PROFILE,
            }
            self._data[CONF_HOST] = self._data[CONF_HOST].strip()
            if not self._data[CONF_HOST]:
                return self._connection_form(step, {"base": "cannot_connect"})
            typed = self._data[CONF_HOST], self._data[CONF_PORT]
            # One address field for both kinds of device: whichever answers is added.
            # The all-in-one's port is looked at first: a logger that is not there takes
            # the Modbus client over 10 seconds to give up.
            if step == "user" and (
                typed[1] == AECC_PORT or await self._port_open(typed[0], AECC_PORT)
            ):
                if added := await self._async_aecc_manual(typed[0], AECC_PORT):
                    return added
            ports = [typed[1]]
            if step == "user" and typed[1] == DEFAULT_PORT:
                # The port was left as it is in the form, which is not the data logger's.
                usual, logger = await asyncio.gather(
                    self._port_open(typed[0], DEFAULT_PORT),
                    self._port_open(typed[0], LOGGER_PORT),
                )
                if logger:
                    ports = [DEFAULT_PORT, LOGGER_PORT] if usual else [LOGGER_PORT]
            for port in ports:
                self._data[CONF_PORT] = port
                try:
                    await self._validate(self._data)
                except IdentityMismatch:
                    errors["base"] = "identity_mismatch"
                except UnsupportedDevice:
                    errors["base"] = "unsupported_device"
                except EnergyLibError:
                    errors["base"] = "cannot_connect"
                else:
                    self._unreachable = ", ".join(replace.choices(self.hass).values())
                    if self._unreachable:
                        return await self.async_step_replace_or_add()
                    return await self.async_step_add_new()
            self._data[CONF_PORT] = typed[1]
            if (
                step == "user"
                and errors["base"] != "identity_mismatch"
                and typed[1] not in {AECC_PORT, *LOGGER_PORTS}
            ):
                # A port typed on purpose may be an all-in-one's that was changed.
                if added := await self._async_aecc_manual(*typed):
                    return added
        return self._connection_form(step, errors)

    async def async_step_replace_or_add(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Ask; HA also calls this when the dialog is opened again."""
        return self.async_show_menu(
            step_id="replace_or_add",
            menu_options=["replace_old", "add_new"],
            description_placeholders={
                "new": replace.default_name(self.hass, self._data["serial"]),
                "old": self._unreachable,
            },
        )

    async def async_step_add_new(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        # New devices start with control allowed; it can be turned off in the
        # options. Existing entries keep whatever they have stored.
        return self.async_create_entry(
            title="EnergyLIB", data=self._data, options={CONF_ALLOW_CONTROL: True}
        )

    async def async_step_replace_old(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """The new inverter takes the old one's place, with its history and options."""
        choices = replace.choices(self.hass)
        if not choices:
            return self.async_abort(reason="old_online")
        if user_input is None and (len(choices) > 1 or self._picking):
            # Opened again with one left: still the user's choice, never a guess.
            self._picking = True
            return self.async_show_form(
                step_id="replace_old",
                data_schema=vol.Schema({vol.Required("old"): vol.In(choices)}),
            )
        old_id = (user_input or {}).get("old") or next(iter(choices))
        old = self.hass.config_entries.async_get_entry(old_id) if old_id in choices else None
        if old is None:
            return self.async_abort(reason="old_online")
        new = await replace.async_replace(self.hass, old, self._data)
        return self.async_abort(reason="replaced" if new else "already_configured")
