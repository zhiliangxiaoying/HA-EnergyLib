"""Sinexcel V001B031 profile: reads plus opt-in controls on documented registers.

Device power signs (battery + = charging, grid + = feed-in, confirmed) are flipped to
the standard convention via DEVICE_SIGN.
Control registers are taken from the protocol. Points the protocol leaves open
are implemented as stated assumptions (see the internal protocol questions) and are
not hardware-verified:
  - heartbeat: the EMS writes 1.0 to 0xC068 periodically (Q3);
  - running state: 3 bits from 0x1001, least significant bit first;
  - TOU: the mode is set to self-consumption while blocks are written, there is
    no separate master switch (Q5); effective dates are U32 local-as-UTC stamps;
  - rated power for limits comes from 0x2008 (U16, value / 100);
  - power on/off: writing 1.0 to 0x3C42 / 0x3C44 is a one-shot command and the
    FC02 DCAC state bit 0x1011 (1 = on) confirms it (Q17);
  - EV charger: present when 0x31BE (enable) reads 1 and its power answers; the
    3-bit plug state 0x2030-0x2032 is read LSB first like 0x1001.
Controls are offered only when the device answers every control register, and
HA still requires the user's explicit "allow control" option.
"""

import asyncio
import contextlib
import copy
import math
import struct
from datetime import date, datetime, timezone

from ..legacy import (
    DeviceIdentity,
    EnergyLibDevice,
    UnsupportedDevice,
    decode_float,
    decode_serial,
    decode_u32,
)
from ..model.points import CONTROLS, RUNNING_STATES, RegisterMapping
from ..model.tou import OUTSIDE_MODES, WEEKDAYS, TouLimits, TouPeriod, TouSchedule, minute
from ..planner import ReadBlock, plan_reads
from ..transport.energylib_push import skip_logger_push
from ..transport.modbus_tcp import (
    UNSUPPORTED_CODES,
    DeviceException,
    EnergyLibError,
    InvalidResponse,
)
from .sinexcel_alarms import GRID_ALARM_BIT, describe_alarm

Mapping = RegisterMapping

# V001B031 0x300C device code -> standard work-mode name.
WORK_MODE_CODES = {
    0: "self_consumption",
    1: "time_of_use",
    2: "dynamic_tariff",
    3: "backup",
    4: "remote",
    5: "pv_charge_priority",
    6: "feed_in_priority",
    7: "voltage_regulation",
    8: "peak_shaving",
}
EXPORT_LIMIT_ENABLE = 0x3002
IMPORT_LIMIT_ENABLE = 0x31CA  # 0 disable, 1 enable (PDF p82)
# Manual charge/discharge decision (0 stop, 1 charge, 2 discharge) and non-negative
# power setpoint [0, 50] kW paired with work mode 0x300C = 4. Verified on ARM V8.13
# (2026-12-29): exact read-back, no EEPROM wear, works with 0xC068-0xC06C watchdog.
REMOTE_DECISION = 0x304A
REMOTE_POWER = 0x304C
BMS_ONLINE = 0xB000  # 0 offline, 1 online
# Monitor alarm bitmask (PDF p140 & p230, U32 big-endian):
# bit 10 = Battery 1 heating, bit 11 = Battery 2 heating.
MONITOR_ALARMS = 0xC052
BATTERY_HEATING_MASK = (1 << 10) | (1 << 11)
CONTROL_ADDRESSES = {
    "work_mode": 0x300C,
    "backup_soc": 0x314A,
    "min_soc": 0x3046,
    "grid_charge": 0x322A,
    "export_limit": 0x3004,
    "export_limit_enable": EXPORT_LIMIT_ENABLE,
    "remote_control": REMOTE_DECISION,
    "remote_power": REMOTE_POWER,
}
# Advanced limits (PDF p68/p72/p81-82): offered per key only when readable.
ADVANCED_CONTROL_ADDRESSES = {
    "max_soc": 0x31B6,  # [50, 101] %
    "max_charge_current": 0x3040,  # [0, 300] A
    "max_discharge_current": 0x3042,  # [0, 300] A
    "grid_import_limit": 0x31CC,  # [0, 0xFFFFFF] kW; enabled by 0x31CA
}
# Battery 2 copies, written together with battery 1 when battery 2 is enabled.
BATTERY_2_ADDRESSES = {
    "min_soc": 0x30B8,
    "backup_soc": 0x314C,
    "max_soc": 0x31B8,
    "max_charge_current": 0x30B2,
    "max_discharge_current": 0x30B4,
}
# EV charger component (PDF ch. 11, pp177-194, and host settings p81-82). The
# inverter's 0x31BE enables it; 0x398A is the charger type (1 EU single phase
# 7 kW, 2 CN single phase 7 kW, 3 EU three phase 22 kW), and B/C phase values
# apply to type 3 only. Multi-bit FC02 fields are read LSB first, like 0x1001.
CHARGER_ENABLE, CHARGER_TYPE, CHARGER_THREE_PHASE_TYPE = 0x31BE, 0x398A, 3
CHARGER_POWER = 0x400C  # W
CHARGER_SERIAL = (0x3900, 12)  # ASCII, 24 bytes: names the charger's device
CHARGER_ALARM_BITS = (0x2000, 0x12)  # FC02 0x2000-0x2011: 8 protections, 8 reserved, 2 warnings
CHARGER_STATUS = (0x2030, 12)  # FC02 0x2030-0x203B: plug state (3 bits) ... charging
CHARGER_METER_ONLINE = 0x203A
CHARGER_ANALOG = {
    "ev_charger_voltage_a": 0x4000,
    "ev_charger_voltage_b": 0x4002,
    "ev_charger_voltage_c": 0x4004,
    "ev_charger_current_a": 0x4006,
    "ev_charger_current_b": 0x4008,
    "ev_charger_current_c": 0x400A,
    "ev_charger_energy": 0x400E,  # kWh
    "ev_session_energy": 0x4052,  # kWh
}
CHARGER_SESSION_DURATION = 0x4050  # U32 seconds
CHARGER_PLUG_STATES = ("idle", "waiting_for_vehicle", "connected")
# Writable charger settings: key -> (address, encoding).
CHARGER_CONTROLS = {
    "ev_charger_on": (0x392A, "u32"),  # 0 off, 1 on
    "ev_charge_current": (0x3924, "float"),  # [6, 32] A
    "ev_charge_mode": (0x31C0, "float"),  # 0 ECO, 1 FAST, 2 SMART, 3 GREEN
    "ev_green_priority": (0x39BC, "u32"),
    "ev_plug_and_charge": (0x3992, "u32"),
    "ev_battery_charging": (0x31C6, "float"),  # "电池充电使能" (host settings)
    "ev_grid_max_power": (0x39BE, "float"),  # kW, 0 = off
}
CHARGE_MODE_CODES = {0: "eco", 1: "fast", 2: "smart", 3: "green"}
HEARTBEAT, HEARTBEAT_TIMEOUT, ESCAPE_MODE = 0xC068, 0xC06A, 0xC06C
# Power on/off commands (PDF p108, "general settings") and the DCAC state bit
# (FC02, 0 = off, 1 = on) that confirms them.
POWER_ON, POWER_OFF, DCAC_STATE = 0x3C42, 0x3C44, 0x1011
POWER_CONFIRM_S, POWER_POLL_S = 20, 1
OUTSIDE_MODE = 0x314E
RATED_POWER = 0x2008
PROTOCOL_MAX_KW = 50.0  # 0x3004 / 0xC648 / TOU power ranges in V001B031
SCHEDULE_BLOCKS = ((0xC014, 48), (0xC0B4, 6), (0xC0BA, 24))
# Device sign conventions, flipped to the standard (grid + = import, battery + = discharge).
# Confirmed for Sinexcel 2026-10-19: battery power + = charging (0x1272), grid power
# + = feed-in/export (0x1276). Battery 2 power and both battery currents are
# assumed to follow the battery convention (Q2 follow-up).
DEVICE_SIGN = {
    "battery_power": -1.0,
    "grid_power": -1.0,
    "battery_2_power": -1.0,
    "battery_current": -1.0,
    "battery_2_current": -1.0,
}
# Validity ends are stored as the last second of a day: the real device normalised a
# written 2099-12-31 00:00 to 23:59:59 (and its own windows end at 23:59:59).
FAR_FUTURE = int(datetime(2099, 12, 31, 23, 59, 59, tzinfo=timezone.utc).timestamp())
REMOTE_TIMEOUT_S, REMOTE_ESCAPE = 60, 1  # escape 1 = self-consumption
# Vendor "Working Mode" note: peak shaving (0x300C = 8) exists on 30/50 kW models only.
PEAK_SHAVING_MIN_KW = 30
REMOTE_MODE_CODE = 4  # 0x300C manual control mode (paired with 0x304A/0x304C)
# Explicit level parameters only. Heartbeats, remote decision/mode entry and TOU table
# blocks retain single-send semantics until their repeated-write behavior is verified.
RETRY_SAFE_ADDRESSES = frozenset(
    {v for k, v in CONTROL_ADDRESSES.items() if k != "remote_control"}
    | set(ADVANCED_CONTROL_ADDRESSES.values())
    | set(BATTERY_2_ADDRESSES.values())
    | {EXPORT_LIMIT_ENABLE, IMPORT_LIMIT_ENABLE, HEARTBEAT_TIMEOUT, ESCAPE_MODE}
)


def floats(values):
    return list(struct.unpack(f">{len(values) * 2}H", struct.pack(f">{len(values)}f", *values)))


def u32_words(value):
    return [value >> 16 & 0xFFFF, value & 0xFFFF]


def local_date_stamp(day: date) -> int:
    """V001B031 dates: local calendar date expressed as a UTC timestamp."""
    return int(datetime(day.year, day.month, day.day, tzinfo=timezone.utc).timestamp())


def encode_schedule(schedule, today: date):
    times, powers = [0.0] * 24, [0.0] * 12
    for kind, offset in (("charge", 0), ("discharge", 2)):
        for i, p in enumerate(p for p in schedule.periods if p.type == kind):
            for j, text in enumerate((p.start, p.end)):
                m = minute(text)
                times[i * 4 + offset + j] = m // 60 * 100 + m % 60
            powers[i * 2 + offset // 2] = p.power
    # Bit 0 = Sunday ... bit 6 = Saturday.
    mask = sum(1 << ((WEEKDAYS.index(day) + 1) % 7) for day in schedule.weekdays)
    start = (
        int(schedule.valid_from.timestamp())
        if schedule.valid_from is not None
        else local_date_stamp(today)
    )
    end = int(schedule.valid_until.timestamp()) if schedule.valid_until is not None else FAR_FUTURE
    if not 0 <= start <= end <= 0xFFFFFFFF:
        raise ValueError("Invalid device validity range")
    meta = u32_words(mask) + u32_words(start) + u32_words(end)
    return floats(times), meta, floats(powers)


def _device_time(value):
    """HHMM as "HH:MM"; the end of the day (2400) is the midnight that follows."""
    if not math.isfinite(value) or not value.is_integer():
        raise ValueError("Invalid device time")
    hours, minutes = divmod(int(value), 100)
    if (hours, minutes) == (24, 0):
        hours = 0
    if not 0 <= hours < 24 or not 0 <= minutes < 60:
        raise ValueError("Invalid device time")
    return f"{hours:02}:{minutes:02}"


def decode_schedule(blocks, outside_mode):
    """The plan as the device holds it, also one HA would not write itself.

    The manufacturer's app may store a period across midnight, no weekday or a power
    above the rating. Those are shown as they are; `TouSchedule.parse` stays strict
    for plans written from here. Only a plan that cannot be shown at all raises.
    """
    time_words, meta, power_words = blocks
    times = struct.unpack(">24f", struct.pack(">48H", *time_words))
    powers = struct.unpack(">12f", struct.pack(">24H", *power_words))
    periods = []
    for i in range(6):
        for kind, offset in (("charge", 0), ("discharge", 2)):
            a, b = times[i * 4 + offset : i * 4 + offset + 2]
            if a == b:
                continue
            start, end = _device_time(a), _device_time(b)
            power = powers[i * 2 + offset // 2]
            # 00:00-24:00 has no "HH:MM" form of its own.
            if start == end or not math.isfinite(power) or power < 0:
                raise ValueError("Invalid device period")
            periods.append(TouPeriod(kind, start, end, power))
    if meta[0] != 0 or meta[1] & ~0x7F:
        raise ValueError("Invalid weekday mask")
    days = [d for i, d in enumerate(WEEKDAYS) if meta[1] & (1 << ((i + 1) % 7))]
    if outside_mode is None or not outside_mode.is_integer() or not 0 <= outside_mode < 4:
        raise ValueError("Invalid outside mode")
    return TouSchedule(
        tuple(sorted(periods, key=lambda p: (p.start, p.type))),
        tuple(days),
        OUTSIDE_MODES[int(outside_mode)],
        datetime.fromtimestamp(meta[2] << 16 | meta[3], timezone.utc),
        datetime.fromtimestamp(meta[4] << 16 | meta[5], timezone.utc),
    )


class SinexcelProfile:
    def describe_alarm(self, function, unit, address):
        return describe_alarm(self.id, function, unit, address)

    id = "sinexcel_v2"
    version = 1
    namespace = "energylib"
    manufacturer = "EnergyLIB"
    device_name = "EnergyLIB"
    register_limit = 2
    bit_limit = 202
    power_direction_verified = True  # Vendor convention confirmed; see DEVICE_SIGN.
    controls_hw_verified = False  # Implemented from the protocol, not yet on hardware.
    work_mode_codes = WORK_MODE_CODES
    # FC02 codes meaning a link is missing: "grid disconnected", "battery 1 disconnected".
    link_alarms = {"grid": frozenset({"110C"}), "battery": frozenset({"1058"})}
    # Grid voltage abnormal, grid frequency abnormal, islanding protection, grid
    # disconnected: problems of the grid, not of the inverter. Phase sequence and
    # missing phase (104A, 104B) are wiring, for the installer, so not listed.
    grid_side_alarms = frozenset({"1048", "1049", "1057", "110C"})

    def __init__(self):
        self.capabilities = set()
        self.mappings = {}
        self.single_battery_confirmed = False
        self._missing_answers_3 = False
        self.controls_supported = False
        self.control_keys = frozenset()
        self.power_control = False
        self.max_power_kw = None
        self.tou_limits = None
        self._flow_block_enabled = True
        self.control_addresses = dict(CONTROL_ADDRESSES)
        self.charger_controls = {}  # Offered EV charger settings: key -> (address, encoding).
        self.charger_serial = None
        # The device's own watchdog settings, kept from the first remote start until
        # the session is left (a renewal must not record our own 60 s / escape 1).
        self._saved_watchdog = None

    def plan_reads(self, mappings):
        """Keep the four adjacent live powers in one response when all are due."""
        mappings = set(mappings)
        flow = tuple(
            sorted(
                (
                    m
                    for m in mappings
                    if m.function == 3
                    and m.count == 2
                    and m.address in (0x1270, 0x1272, 0x1274, 0x1276)
                ),
                key=lambda m: m.address,
            )
        )
        if (
            self._flow_block_enabled
            and len(flow) == 4
            and len({m.unit for m in flow}) == 1
            and len({m.address for m in flow}) == 4
        ):
            blocks = plan_reads(
                mappings - set(flow), register_limit=self.register_limit, bit_limit=self.bit_limit
            )
            blocks.append(ReadBlock(3, flow[0].unit, 0x1270, 8, flow))
            return sorted(blocks, key=lambda b: (b.function, b.unit, b.address))
        return plan_reads(mappings, register_limit=self.register_limit, bit_limit=self.bit_limit)

    def can_fallback_read(self, block, code):
        """A definitive unsupported flow block disables batching until re-probe."""
        if block.function == 3 and block.address == 0x1270 and block.count == 8:
            if code in (*UNSUPPORTED_CODES, 11):
                self._flow_block_enabled = False
                return True
            return False
        # 3 may also mean a wrong quantity: only trust it on a model seen using it.
        return code in (1, 2, 11) or (code == 3 and self._missing_answers_3)

    async def identify(self, client) -> DeviceIdentity:
        client.unsolicited_filter = skip_logger_push
        return await EnergyLibDevice(client).identify()

    async def read_discrete_inputs(self, client, address, count, *, unit_id=None):
        """Align FC02 starts for the observed firmware, preserving logical bit addresses.

        This is a device quirk, not a Modbus restriction on odd quantities. Read
        one leading bit for an odd start and discard it. Split large requests at
        even boundaries to keep every wire request inside the profile block limit.
        """
        if (
            type(address) is not int
            or type(count) is not int
            or not 0 <= address < 65536
            or not 1 <= count <= 2000
            or address + count > 65536
        ):
            raise ValueError("Invalid bit range")
        limit = min(self.bit_limit, 2000) & ~1
        if limit < 2:
            raise ValueError("FC02 block limit cannot support even-address reads")
        offset = address & 1
        start, remaining = address - offset, count + offset
        bits = []
        while remaining:
            size = min(remaining, limit)
            bits.extend(await client.read_discrete_inputs(start, size, unit_id=unit_id))
            start += size
            remaining -= size
        return bits[offset : offset + count]

    async def _readable(self, client, blocks):
        try:
            for address, count in blocks:
                await client.read_holding_registers(address, count)
        except DeviceException as err:
            if err.code not in UNSUPPORTED_CODES:
                raise
            return False
        return True

    async def configure(self, client, identity):
        """Probe on a copy and switch over at once.

        The 10-minute re-probe runs between polls, but entities and the pre-lock
        command checks read this profile at any time; they must never see the
        emptied capabilities or control keys of a probe in progress. A probe
        that fails keeps the previous configuration.
        """
        staged = copy.copy(self)
        await staged._probe(client, identity)
        self.__dict__.update(staged.__dict__)

    async def _probe(self, client, identity):
        self._flow_block_enabled = True
        self.capabilities = {"battery"}
        if identity.machine_type == 0:
            self.capabilities.add("three_phase")
        self._missing_answers_3 = False
        probes = {}
        for key, address in (
            ("pv_count", 0xC05E),
            ("battery_2", 0x3036),
            ("battery_2_voltage", 0x1216),
            ("total_soc", 0xC644),
            ("port_use", 0xC264),
            ("bms", BMS_ONLINE),
            ("meter", 0xA000),
        ):
            try:
                probes[key] = decode_float(
                    await client.read_holding_registers(address, 2), kind="capability"
                )
            except DeviceException as err:
                if err.code not in UNSUPPORTED_CODES:
                    raise
                self._missing_answers_3 |= err.code == 3
                probes[key] = None
        count = probes["pv_count"]
        if count is not None and count.is_integer() and 0 <= count <= 10:
            self.capabilities.update(f"pv{i}" for i in range(1, min(int(count), 4) + 1))
        if probes["battery_2"] == 1:
            self.capabilities.add("battery_2")  # its settings are written along
            # Enabled in the settings, it may still not be there: 0 V then, no readings.
            if probes["battery_2_voltage"] != 0:
                self.capabilities.add("battery_2_present")
        self.single_battery_confirmed = probes["battery_2"] == 0 or probes["battery_2_voltage"] == 0
        if probes["bms"] == 1:
            self.capabilities.add("bms")
            # Prefer BMS-reported cabinet installed kWh (0xB15C); when 0 (e.g. a BMS that
            # omits kWh), fall back to configured battery capacity (0x303E Ah * 0x3044 V / 1000)
            # when a real battery is connected (never floating-noise 0.5 V on an empty channel).
            try:
                capacity = decode_float(
                    await client.read_holding_registers(0xB15C, 2), kind="capability"
                )
            except DeviceException as err:
                if err.code not in UNSUPPORTED_CODES:
                    raise
                capacity = None
            if capacity is not None and capacity > 0:
                self._capacity_from_settings = False
                self._capacity_include_battery_2 = False
                self._capacity_nominal_v1 = None
                self.capabilities.update({"bms_capacity", "bms_remaining_energy"})
            else:
                (
                    self._capacity_from_settings,
                    self._capacity_include_battery_2,
                    self._capacity_nominal_v1,
                ) = await self._probe_settings_capacity(client, probes)
                if self._capacity_from_settings:
                    self.capabilities.add("bms_capacity")
        if probes["meter"] is not None:
            self.capabilities.add("meter")
        if probes["port_use"] in (1, 2):
            self.capabilities.add("generator")
        elif probes["port_use"] == 4:
            self.capabilities.add("ac_couple")
        try:
            await client.read_holding_registers(MONITOR_ALARMS, 2)
        except DeviceException as err:
            if err.code not in UNSUPPORTED_CODES:
                raise
            self._missing_answers_3 |= err.code == 3
        else:
            self.capabilities.add("battery_heating")
        await self._probe_charger(client)
        await self._configure_controls(client)
        addresses = {
            "battery_soc": 0x1212,
            "battery_total_soc": 0xC644,
            "grid_import_energy": 0x1240,
            "grid_export_energy": 0x1242,
            "solar_energy": 0x125C,
            "battery_charge_energy": 0x125E,
            "battery_discharge_energy": 0x1260,
            "load_energy": 0x1262,
            "solar_energy_today": 0x1264,
            "grid_import_energy_today": 0x1266,
            "grid_export_energy_today": 0x1268,
            "battery_charge_energy_today": 0x126A,
            "battery_discharge_energy_today": 0x126C,
            "load_energy_today": 0x126E,
            "solar_power": 0x1270,
            "battery_power": 0x1272,
            "load_power": 0x1274,
            "grid_power": 0x1276,
            "work_mode": 0x300C,
            "grid_voltage_a": 0x1000,
            "grid_voltage_b": 0x1002,
            "grid_voltage_c": 0x1004,
            "grid_frequency": 0x1012,
            "grid_current_a": 0x1014,
            "grid_current_b": 0x1016,
            "grid_current_c": 0x1018,
            "battery_voltage": 0x120C,
            "battery_current": 0x120E,
            "battery_soh": 0xB108,
            # Battery cabinet 1 (PDF p122-p126); BMS capability only.
            "battery_cell_voltage_max": 0xB10A,
            "battery_cell_voltage_min": 0xB10C,
            "battery_cell_temperature_max": 0xB112,
            "battery_cell_temperature_min": 0xB114,
            "bms_charge_current_limit": 0xB11A,
            "bms_discharge_current_limit": 0xB11C,
            "battery_capacity": 0xB15C,  # installed total, kWh
            "battery_remaining_energy": 0xB15E,  # remaining total, kWh
            "battery_2_soc": 0x121C,
            "battery_2_power": 0x121A,
            "battery_2_voltage": 0x1216,  # PDF p99: battery 2 voltage (V)
            "battery_2_current": 0x1218,  # PDF p99: battery 2 current (A)
            "pv1_voltage": 0x1200,
            "pv1_current": 0x1202,
            "pv1_power": 0x1204,
            "pv2_voltage": 0x1206,
            "pv2_current": 0x1208,
            "pv2_power": 0x120A,
            "pv3_voltage": 0x127C,
            "pv3_current": 0x127E,
            "pv3_power": 0x1280,
            "pv4_voltage": 0x1282,
            "pv4_current": 0x1284,
            "pv4_power": 0x1286,
            "backup_load_power": 0x1278,
            "generator_power": 0x128C,
            "ac_couple_power": 0x12A4,
            "meter_online": 0xA000,  # 0 offline, 1 online
            "bms_online": BMS_ONLINE,  # no entity; tells an unknown charge from 0 %
        }
        self.mappings = {
            k: (Mapping(k, a, unit=client.unit_id, scale=DEVICE_SIGN.get(k, 1.0)),)
            for k, a in addresses.items()
        }
        self.mappings["inverter_temperature"] = tuple(
            Mapping(f"temperature_{i}", 0x10DE + i * 2, unit=client.unit_id) for i in range(5)
        )
        if getattr(self, "_capacity_from_settings", False):
            cap_maps = [
                Mapping("battery_1_ah", 0x303E, unit=client.unit_id),
                Mapping("battery_1_nominal_v", 0x3044, unit=client.unit_id),
            ]
            if getattr(self, "_capacity_include_battery_2", False):
                cap_maps += [
                    Mapping("battery_2_ah", 0x30B0, unit=client.unit_id),
                    Mapping("battery_2_nominal_v", 0x30B6, unit=client.unit_id),
                ]
            self.mappings["battery_capacity"] = tuple(cap_maps)
        if "battery_heating" in self.capabilities:
            self.mappings["battery_heating"] = (
                Mapping("battery_heating", MONITOR_ALARMS, unit=client.unit_id, encoding="u32"),
            )
        if "charger" in self.capabilities:
            unit = client.unit_id
            self.mappings["ev_charge_power"] = (
                Mapping("ev_charge_power", CHARGER_POWER, unit=unit, scale=0.001),  # W -> kW
            )
            self.mappings.update(
                {k: (Mapping(k, a, unit=unit),) for k, a in CHARGER_ANALOG.items()}
            )
            self.mappings["ev_session_duration"] = (
                Mapping("ev_session_duration", CHARGER_SESSION_DURATION, unit=unit, encoding="u32"),
            )
            if "charger_status" in self.capabilities:
                self.mappings["ev_charger_status"] = (
                    Mapping("ev_charger_status", *CHARGER_STATUS, 2, unit, "bits"),
                )
                self.mappings["ev_charger_meter_online"] = (
                    Mapping("ev_charger_meter_online", CHARGER_METER_ONLINE, 1, 2, unit, "bits"),
                )
        if client.unit_id == 1:
            alarm_sources = tuple(Mapping(f"alarms_{u}", 0x1048, 202, 2, u, "bits") for u in (1, 2))
            if "charger_alarms" in self.capabilities:
                alarm_sources += (Mapping("alarms_charger", *CHARGER_ALARM_BITS, 2, 1, "bits"),)
            # The grid summary bit sits outside the alarm table. Only a device that
            # answers it gets the source, so an unsupported address never leaves the
            # alarm status permanently incomplete. (BMS communication is already in
            # the table at 0x1110/0x1111.)
            try:
                await self.read_discrete_inputs(client, GRID_ALARM_BIT, 1)
            except DeviceException as err:
                if err.code not in UNSUPPORTED_CODES:
                    raise
            else:
                alarm_sources += (Mapping("alarm_grid", GRID_ALARM_BIT, 1, 2, 1, "bits"),)
            self.mappings.update(
                {
                    "running_state": (Mapping("running_state", 0x1001, 3, 2, encoding="bits"),),
                    "active_alarms": alarm_sources,
                }
            )

    async def _probe_charger(self, client):
        """An EV charger counts when the inverter enables it and its power answers.

        The charger's status bits and alarms are separate capabilities, so a
        firmware that answers the readings but not FC02 still gets the readings.
        """

        async def answers(read, *args):
            try:
                return await read(*args)
            except DeviceException as err:
                if err.code not in UNSUPPORTED_CODES:
                    raise
                return None

        self.charger_serial = None
        enable = await answers(client.read_holding_registers, CHARGER_ENABLE, 2)
        if enable is None or decode_float(enable, kind="capability") != 1:
            return
        if await answers(client.read_holding_registers, CHARGER_POWER, 2) is None:
            return
        self.capabilities.add("charger")
        words = await answers(client.read_holding_registers, *CHARGER_SERIAL)
        if words is not None:
            try:
                self.charger_serial = decode_serial(words)
            except UnsupportedDevice:
                pass  # no usable serial: the device is just named "EV charger"
        kind = await answers(client.read_holding_registers, CHARGER_TYPE, 2)
        if kind is not None and decode_u32(kind) == CHARGER_THREE_PHASE_TYPE:
            self.capabilities.add("charger_three_phase")
        if await answers(self.read_discrete_inputs, client, *CHARGER_STATUS) is not None:
            self.capabilities.add("charger_status")
        if client.unit_id == 1 and (
            await answers(self.read_discrete_inputs, client, *CHARGER_ALARM_BITS) is not None
        ):
            self.capabilities.add("charger_alarms")

    async def _configure_controls(self, client):
        """Offer controls only for a device that answers every control register."""
        self.controls_supported, self.control_keys = False, frozenset()
        self.max_power_kw = self.tou_limits = None
        self.power_control = False
        self.charger_controls = {}
        if client.unit_id != 1:  # V001B031 writes go to slave 1 only.
            return
        try:
            rated = (await client.read_holding_registers(RATED_POWER, 1))[0] / 100
        except DeviceException as err:
            if err.code not in UNSUPPORTED_CODES:
                raise
            rated = 0
        if rated > 0:
            self.max_power_kw = min(rated, PROTOCOL_MAX_KW)
        registers = [
            *CONTROL_ADDRESSES.values(),
            EXPORT_LIMIT_ENABLE,
            HEARTBEAT,
            HEARTBEAT_TIMEOUT,
            ESCAPE_MODE,
        ]
        if "battery_2" in self.capabilities:
            registers += [0x30B8, 0x314C]
        self.control_addresses = dict(CONTROL_ADDRESSES)
        if self.max_power_kw and await self._readable(client, [(a, 2) for a in registers]):
            self.controls_supported = True
            for key, address in ADVANCED_CONTROL_ADDRESSES.items():
                blocks = [(address, 2)]
                if key == "grid_import_limit":
                    blocks.append((IMPORT_LIMIT_ENABLE, 2))
                if key in BATTERY_2_ADDRESSES and "battery_2" in self.capabilities:
                    blocks.append((BATTERY_2_ADDRESSES[key], 2))
                if await self._readable(client, blocks):
                    self.control_addresses[key] = address
            # Power on/off is offered when the bit that confirms it can be read.
            try:
                await self.read_discrete_inputs(client, DCAC_STATE, 1)
            except DeviceException as err:
                if err.code not in UNSUPPORTED_CODES:
                    raise
                self.power_control = False
            else:
                self.power_control = True
            # Each EV charger setting is offered when it answers.
            if "charger" in self.capabilities:
                for key, (address, encoding) in CHARGER_CONTROLS.items():
                    if await self._readable(client, [(address, 2)]):
                        self.charger_controls[key] = (address, encoding)
            self.control_keys = frozenset(
                c.key
                for c in CONTROLS
                if c.key in self.control_addresses
                or c.key in self.charger_controls
                or (c.key == "inverter_power" and self.power_control)
            )
            self.capabilities.update("ctrl_" + key for key in self.control_keys)
            if await self._readable(client, [*SCHEDULE_BLOCKS, (OUTSIDE_MODE, 2)]):
                self.tou_limits = TouLimits(max_power_kw=self.max_power_kw)
                self.capabilities.add("ctrl_tou")

    def decode_enum(self, key, raw):
        if key == "work_mode":
            if raw is None or not raw.is_integer():
                return None
            return self.work_mode_codes.get(int(raw), "other")
        if key == "running_state":
            # Assumption (unconfirmed): 0x1001 is the least significant bit.
            code = sum(int(bit) << i for i, bit in enumerate(raw))
            return RUNNING_STATES[code] if code < 4 else "other"
        if key == "ev_charger_status":
            # Bits 0x2030-0x2032: plug state; 0x203B (the last bit): charging.
            if raw[-1]:
                return "charging"
            code = sum(int(bit) << i for i, bit in enumerate(raw[:3]))
            return CHARGER_PLUG_STATES[code] if code < len(CHARGER_PLUG_STATES) else "other"
        if key == "ev_charge_mode":
            if raw is None or not raw.is_integer():
                return None
            return CHARGE_MODE_CODES.get(int(raw))
        return None

    async def _probe_settings_capacity(self, client, probes):
        """Fallback capacity probe when 0xB15C reads 0: 0x303E (Ah) * nominal V.

        Sinexcel 0x3044 often holds the inverter class default (48.0 V) even for 16S LFP
        packs (51.2 V). When BMS cabinet voltage (0xB100) and cell voltages (0xB10A/0xB10C)
        are present for a lithium pack (0x303C == 0), infer the exact series count so 15S
        (48.0 V) and 16S (51.2 V) LFP packs compute accurate kWh.
        """

        async def read_f(address):
            try:
                return decode_float(
                    await client.read_holding_registers(address, 2), kind="capability"
                )
            except DeviceException as err:
                if err.code not in UNSUPPORTED_CODES:
                    raise
                return None

        ah1, v1 = await read_f(0x303E), await read_f(0x3044)
        if not (ah1 and v1 and ah1 > 0 and v1 >= 10.0):
            return False, False, None
        # Confirm battery 1 is actually connected (voltage >= 10 V or BMS remaining Ah > 0).
        v1_live, rem1 = await read_f(0x120C), await read_f(0xB158)
        if not ((v1_live is not None and v1_live >= 10.0) or (rem1 is not None and rem1 > 0)):
            return False, False, None

        nominal_v1 = None
        bat_type = await read_f(0x303C)
        if bat_type in (None, 0.0):
            v_pack = await read_f(0xB100)
            v_max, v_min = await read_f(0xB10A), await read_f(0xB10C)
            if (
                v_pack is not None
                and v_pack >= 10.0
                and v_max is not None
                and v_min is not None
                and 2.0 <= v_min <= v_max <= 4.5
            ):
                cell_avg = (v_max + v_min) / 2.0
                ratio = v_pack / cell_avg
                cells = round(ratio)
                if cells >= 4 and abs(ratio - cells) <= 0.25:
                    v_chg = await read_f(0xB11E)
                    # LFP charge cutoff <= 3.85 V/cell (typical 3.60 V -> 3.2 V nominal);
                    # NMC/ternary > 3.85 V/cell (typical 4.20 V -> 3.65 V nominal).
                    cell_nom = 3.65 if (v_chg is not None and v_chg / cells > 3.85) else 3.2
                    inferred = round(cells * cell_nom, 2)
                    if 0.85 * v1 <= inferred <= 1.25 * v1:
                        nominal_v1 = inferred

        include_b2 = False
        b2_v = probes.get("battery_2_voltage")
        if "battery_2_present" in self.capabilities and b2_v is not None and b2_v >= 10.0:
            ah2, v2 = await read_f(0x30B0), await read_f(0x30B6)
            include_b2 = bool(ah2 and v2 and ah2 > 0 and v2 >= 10.0)
        return True, include_b2, nominal_v1

    def decode_value(self, key, values):
        if key == "battery_capacity" and getattr(self, "_capacity_from_settings", False):
            if any(v is None for v in values) or len(values) % 2 != 0:
                return None
            nominal_v1 = getattr(self, "_capacity_nominal_v1", None)
            total = 0.0
            for i in range(0, len(values), 2):
                ah, v = values[i], values[i + 1]
                if i == 0 and nominal_v1 is not None:
                    v = nominal_v1
                if ah > 0 and v >= 10.0:
                    total += ah * v / 1000.0
            return round(total, 1) if total > 0 else None
        return max(values) if all(v is not None for v in values) else None

    def decode_binary(self, key, raw):
        if key == "battery_heating":
            if raw is None or not raw.is_integer():
                return None
            return bool(int(raw) & BATTERY_HEATING_MASK)
        return None

    def _decode_charger_control(self, key, words, encoding):
        """A charger setting's state, or None when the device value is not one we know."""
        raw = decode_u32(words) if encoding == "u32" else decode_float(words, kind="control")
        if raw is None:
            return None
        if key == "ev_charge_mode":
            return self.decode_enum(key, raw)
        definition = next(c for c in CONTROLS if c.key == key)
        if definition.platform == "switch" and raw not in (0, 1):
            return None
        return raw

    def control_read_keys(self, key, *, preflight=False):
        """Read related state on demand; normal edits have no preflight reads."""
        if preflight:
            return set()
        if key == "work_mode":
            return {"work_mode", "remote_control"}
        if key in ("min_soc", "backup_soc"):
            keys = {"min_soc", "backup_soc"}
            if "battery_2" in self.capabilities:
                keys.update({"min_soc_2", "backup_soc_2"})
            return keys
        if key in BATTERY_2_ADDRESSES and "battery_2" in self.capabilities:
            return {key, key + "_2"}
        return {key}

    async def read_controls(self, client, keys=None, *, strict=True):
        """Control states from the device.

        `strict` (before and after a command): any value that is not understood fails
        the read. Otherwise only that control is left out, so its entity becomes
        unavailable while every other reading goes on.
        """
        result = {}
        addresses = dict(self.control_addresses)
        if "battery_2" in self.capabilities:
            addresses.update(
                {k + "_2": a for k, a in BATTERY_2_ADDRESSES.items() if k in addresses}
            )
        power = "inverter_power" in self.control_keys and (keys is None or "inverter_power" in keys)
        if keys is not None:
            keys = set(keys) - {"inverter_power"}
        if keys is not None and not keys <= addresses.keys() | self.charger_controls.keys():
            raise InvalidResponse("Unsupported control read")
        # Charger settings first: one the device reports an unknown value for is left
        # out (its entity becomes unavailable) instead of failing every inverter control.
        for key, (address, encoding) in self.charger_controls.items():
            if keys is not None and key not in keys:
                continue
            words = await client.read_holding_registers(address, 2)
            value = self._decode_charger_control(key, words, encoding)
            if value is not None:
                result[key] = value
        want_mode = keys is None or "work_mode" in keys or "remote_control" in keys
        want_remote_power = keys is None or "remote_power" in keys
        mode_raw = None
        if want_mode:
            try:
                words = await client.read_holding_registers(addresses["work_mode"], 2)
            except DeviceException as err:
                if strict or err.code not in UNSUPPORTED_CODES:
                    raise
            else:
                mode_raw = decode_float(words, kind="control")
                if keys is None or "work_mode" in keys:
                    result["work_mode"] = self.decode_enum("work_mode", mode_raw)
                if keys is None or "remote_control" in keys:
                    result["remote_control"] = (
                        float(mode_raw == REMOTE_MODE_CODE)
                        if mode_raw is not None and mode_raw.is_integer()
                        else None
                    )
        if want_remote_power:
            try:
                dec_words = await client.read_holding_registers(REMOTE_DECISION, 2)
                pow_words = await client.read_holding_registers(REMOTE_POWER, 2)
            except DeviceException as err:
                if strict or err.code not in UNSUPPORTED_CODES:
                    raise
            else:
                decision = decode_float(dec_words, kind="control")
                magnitude = decode_float(pow_words, kind="control")
                if decision == 0 and magnitude is not None:
                    result["remote_power"] = 0.0
                elif decision == 1 and magnitude is not None:
                    result["remote_power"] = -abs(magnitude)
                elif decision == 2 and magnitude is not None:
                    result["remote_power"] = abs(magnitude)
                else:
                    result["remote_power"] = None
        for key, address in addresses.items():
            if key in ("work_mode", "remote_control", "remote_power"):
                continue
            if keys is not None and key not in keys:
                continue
            try:
                words = await client.read_holding_registers(address, 2)
            except DeviceException as err:
                # A definitive answer about this one register; the link is fine.
                if strict or err.code not in UNSUPPORTED_CODES:
                    raise
                continue
            raw = decode_float(
                words, kind="soc" if key in ("min_soc_2", "backup_soc_2") else "control"
            )
            result[key] = raw
        if power:
            bit = (await self.read_discrete_inputs(client, DCAC_STATE, 1))[0]
            result["inverter_power"] = float(bool(bit))
        if strict and any(v is None for v in result.values()):
            raise InvalidResponse("Control state is incomplete")
        result = {k: v for k, v in result.items() if v is not None}
        if "export_limit_enable" in result:
            result["export_limit_enable"] = float(result["export_limit_enable"] != 0)
        if "grid_import_limit" in result:
            try:
                en_words = await client.read_holding_registers(IMPORT_LIMIT_ENABLE, 2)
            except DeviceException as err:
                if strict or err.code not in UNSUPPORTED_CODES:
                    raise
                del result["grid_import_limit"]
            else:
                enabled = decode_float(en_words, kind="control")
                if enabled == 0:
                    result["grid_import_limit"] = 0.0
                elif enabled != 1:
                    if strict:
                        raise InvalidResponse("Invalid switch state")
                    del result["grid_import_limit"]
        for key in ("grid_charge", "remote_control"):
            if key in result and result[key] not in (0, 1):
                if strict:
                    raise InvalidResponse("Invalid switch state")
                del result[key]
        return result

    @staticmethod
    def fresh_validity(today: date):
        """Validity written when the device's own window has already expired."""
        start = datetime.fromtimestamp(local_date_stamp(today), timezone.utc)
        return start, datetime.fromtimestamp(FAR_FUTURE, timezone.utc)

    async def read_schedule(self, client):
        blocks = [await client.read_holding_registers(a, n) for a, n in SCHEDULE_BLOCKS]
        outside = decode_float(await client.read_holding_registers(OUTSIDE_MODE, 2), kind="control")
        return decode_schedule(blocks, outside)

    def control_values(self, key, value):
        if key == "work_mode":
            codes = {name: code for code, name in self.work_mode_codes.items()}
            if value not in codes:
                raise InvalidResponse("Mode has no device code in this profile")
            return float(codes[value])
        if key == "ev_charge_mode":
            codes = {name: code for code, name in CHARGE_MODE_CODES.items()}
            if value not in codes:
                raise InvalidResponse("Charge mode has no device code in this profile")
            return float(codes[value])
        return float(value)

    async def write_u32(self, client, address, value):
        if not value.is_integer() or not 0 <= value <= 0xFFFFFFFF:
            raise InvalidResponse("U32 value out of range")
        words = u32_words(int(value))
        await client.write_registers(address, words, retry_safe=False)
        actual = await client.read_holding_registers(address, 2)
        if actual != words:
            raise InvalidResponse("Write read-back differs")
        return decode_u32(actual)

    async def write_float(self, client, address, value):
        words = floats([value])
        await client.write_registers(address, words, retry_safe=address in RETRY_SAFE_ADDRESSES)
        actual = await client.read_holding_registers(address, 2)
        if actual != words:
            raise InvalidResponse("Write read-back differs")
        return decode_float(actual, kind="control")

    async def validate_write_retry(self, client, address, words, *, remote_owned=False):
        """Recheck a fixed level target against newly probed capabilities/state."""
        if not self.controls_supported or address not in RETRY_SAFE_ADDRESSES:
            raise InvalidResponse("Parameter is not eligible for write retry")
        value = decode_float(list(words), kind="control")
        if value is None:
            raise InvalidResponse("Invalid parameter retry value")
        if address in BATTERY_2_ADDRESSES.values() and "battery_2" not in self.capabilities:
            raise InvalidResponse("Battery 2 is no longer available")
        key = next((k for k, a in self.control_addresses.items() if a == address), None)
        if key is None:
            # A battery 2 copy shares its battery 1 key's range.
            key = next((k for k, a in BATTERY_2_ADDRESSES.items() if a == address), None)
        if key is not None and key not in self.control_keys:
            raise InvalidResponse("Parameter is no longer offered by the device")
        if key is not None:
            definition = next(c for c in CONTROLS if c.key == key)
            if definition.options:
                if self.decode_enum(key, value) not in definition.options:
                    raise InvalidResponse("Unsupported retry mode")
            else:
                low, high = definition.limits(self.max_power_kw)
                if not low <= value <= high:
                    raise InvalidResponse("Retry target exceeds current device limits")
                if definition.platform == "switch" and value not in (0, 1):
                    raise InvalidResponse("Invalid switch retry value")
        if address in (0x3046, 0x30B8, 0x314A, 0x314C):
            other = {0x3046: 0x314A, 0x30B8: 0x314C, 0x314A: 0x3046, 0x314C: 0x30B8}[address]
            bound = decode_float(await client.read_holding_registers(other, 2), kind="soc")
            if (
                bound is None
                or not 0 <= value <= 100
                or (value > bound if address in (0x3046, 0x30B8) else value < bound)
            ):
                raise InvalidResponse("Retry target conflicts with current battery SOC limits")
        if key == "work_mode":
            mode = decode_float(await client.read_holding_registers(0x300C, 2), kind="control")
            if mode == REMOTE_MODE_CODE and not remote_owned:
                raise InvalidResponse("Remote session prevents mode write retry")
        if address in (REMOTE_POWER, HEARTBEAT_TIMEOUT, ESCAPE_MODE):
            mode = decode_float(await client.read_holding_registers(0x300C, 2), kind="control")
            if (
                mode is None
                or not mode.is_integer()
                or int(mode) not in self.work_mode_codes
                or self.decode_enum("work_mode", mode) == "time_of_use"
            ):
                raise InvalidResponse("Current mode prevents remote parameter retry")
            if mode == REMOTE_MODE_CODE and not remote_owned:
                raise InvalidResponse("Unowned remote session prevents parameter retry")
        if address == EXPORT_LIMIT_ENABLE and value not in (0, 1):
            raise InvalidResponse("Invalid export-enable retry value")
        if address == IMPORT_LIMIT_ENABLE and (
            "grid_import_limit" not in self.control_keys or value not in (0, 1)
        ):
            raise InvalidResponse("Invalid import-enable retry value")
        if address in (HEARTBEAT_TIMEOUT, ESCAPE_MODE):
            expected = REMOTE_TIMEOUT_S if address == HEARTBEAT_TIMEOUT else REMOTE_ESCAPE
            if value != expected:
                raise InvalidResponse("Unsupported remote retry parameter")

    async def switch_power(self, client, on):
        """One-shot on/off command, confirmed by the DCAC state bit (Q17).

        The command registers are not read back; an inverter already in the
        target state gets no write.
        """

        async def running():
            return bool((await self.read_discrete_inputs(client, DCAC_STATE, 1))[0])

        if await running() == on:
            return float(on)
        await client.write_registers(POWER_ON if on else POWER_OFF, floats([1.0]))
        for _ in range(POWER_CONFIRM_S // POWER_POLL_S):
            if await running() == on:
                return float(on)
            await asyncio.sleep(POWER_POLL_S)
        raise InvalidResponse("Inverter power state not confirmed")

    async def apply_control(self, client, key, value):
        if key == "inverter_power":
            return {key: await self.switch_power(client, bool(value))}
        if key == "grid_import_limit":
            limit = self.control_values(key, value)
            if limit > 0:
                confirmed_limit = await self.write_float(client, self.control_addresses[key], limit)
                await self.write_float(client, IMPORT_LIMIT_ENABLE, 1.0)
                return {key: confirmed_limit}
            await self.write_float(client, IMPORT_LIMIT_ENABLE, 0.0)
            return {key: 0.0}
        if key in self.charger_controls:
            # Charger settings are single-send (not retry-safe) with exact read-back.
            address, encoding = self.charger_controls[key]
            value = self.control_values(key, value)
            if encoding == "u32":
                words = u32_words(int(value))
                await self.write_u32(client, address, value)
            else:
                words = floats([value])
                await client.write_registers(address, words, retry_safe=False)
                if await client.read_holding_registers(address, 2) != words:
                    raise InvalidResponse("Write read-back differs")
            confirmed = self._decode_charger_control(key, words, encoding)
            if confirmed is None:
                raise InvalidResponse("Charger setting read-back is not a known value")
            return {key: confirmed}
        changes = [(key, self.control_addresses[key], self.control_values(key, value))]
        if key in BATTERY_2_ADDRESSES and "battery_2" in self.capabilities:
            changes.append((key + "_2", BATTERY_2_ADDRESSES[key], float(value)))
        confirmed = {}
        for name, address, value in changes:
            raw = await self.write_float(client, address, value)
            confirmed[name] = self.decode_enum(name, raw) if name == "work_mode" else raw
        return confirmed

    async def write_schedule(self, client, schedule):
        blocks = encode_schedule(schedule, datetime.now().date())
        # Assumption (Q5): no TOU master switch; leave TOU mode while writing so a
        # half-written table is never executed. The caller restores the mode.
        await self.write_float(client, CONTROL_ADDRESSES["work_mode"], 0.0)
        for (address, _), words in zip(SCHEDULE_BLOCKS, blocks):
            await client.write_registers(address, words)
            if await client.read_holding_registers(address, len(words)) != words:
                raise InvalidResponse("TOU block read-back mismatch")
        await self.write_float(client, OUTSIDE_MODE, OUTSIDE_MODES.index(schedule.outside_mode))

    @staticmethod
    def schedules_equal(first, second):
        return (
            first.weekdays == second.weekdays
            and first.outside_mode == second.outside_mode
            and first.valid_from == second.valid_from
            and first.valid_until == second.valid_until
            and len(first.periods) == len(second.periods)
            and all(
                a.type == b.type
                and a.start == b.start
                and a.end == b.end
                and math.isclose(a.power, b.power, rel_tol=1e-6, abs_tol=1e-6)
                for a, b in zip(first.periods, second.periods)
            )
        )

    def work_mode_offered(self, mode):
        """Modes a user may select; smaller models only report peak shaving."""
        return mode != "peak_shaving" or (self.max_power_kw or 0) >= PEAK_SHAVING_MIN_KW

    async def _write_single_float(self, client, address, value):
        """Write a single-send float register (never retried) and verify read-back."""
        words = floats([value])
        await client.write_registers(address, words, retry_safe=False)
        actual = await client.read_holding_registers(address, 2)
        if actual != words:
            raise InvalidResponse("Write read-back differs")
        return decode_float(actual, kind="control")

    async def enter_remote(self, client, power, restore_mode="self_consumption"):
        """Enter manual mode (0x300C = 4) and apply decision (0x304A) + power (0x304C).

        Verified on ARM V8.13 (2026-12-29): 0x304A (0 stop, 1 charge, 2 discharge) and
        0x304C ([0, 50] kW) execute live charge/discharge/pause with exact read-back,
        do not write EEPROM, and work with the independent 0xC068-0xC06C watchdog.
        """
        if self._saved_watchdog is None:
            self._saved_watchdog = {
                a: await client.read_holding_registers(a, 2)
                for a in (HEARTBEAT_TIMEOUT, ESCAPE_MODE)
            }
        decision = 1.0 if power < 0 else 2.0 if power > 0 else 0.0
        magnitude = abs(float(power))
        try:
            for address, value in (
                (HEARTBEAT_TIMEOUT, REMOTE_TIMEOUT_S),
                (ESCAPE_MODE, REMOTE_ESCAPE),
            ):
                await self.write_float(client, address, value)
            await client.write_registers(HEARTBEAT, floats([1.0]))
            await self._write_single_float(client, CONTROL_ADDRESSES["work_mode"], REMOTE_MODE_CODE)
            if decision == 0.0:
                await self._write_single_float(client, REMOTE_DECISION, 0.0)
                await self.write_float(client, REMOTE_POWER, 0.0)
            else:
                await self.write_float(client, REMOTE_POWER, magnitude)
                await self._write_single_float(client, REMOTE_DECISION, decision)
        except EnergyLibError:
            # Undo a refused start: leave manual mode if it was entered, then give
            # the device back its own watchdog settings. If the exit cannot be
            # confirmed the session may be active and the watchdog stays as written.
            with contextlib.suppress(EnergyLibError):
                mode = await client.read_holding_registers(CONTROL_ADDRESSES["work_mode"], 2)
                if decode_float(mode, kind="control") == REMOTE_MODE_CODE:
                    await self.leave_remote(client, restore_mode)
                else:
                    await self._restore_watchdog(client)
            raise

    async def _restore_watchdog(self, client):
        """Give the device back its watchdog settings once no session is active.

        Verified on hardware (2026-10-26): the watchdog stays armed after manual
        control is off, so 60 s after the last heartbeat it forced self-consumption
        over a mode chosen meanwhile. Unknown originals (e.g. after a restart) with
        our own settings still in place get escape 0, "keep running".
        """
        saved, self._saved_watchdog = self._saved_watchdog, None
        if saved is not None:
            for address, words in saved.items():
                await client.write_registers(address, words)
            return
        timeout, escape = [
            decode_float(await client.read_holding_registers(a, 2), kind="control")
            for a in (HEARTBEAT_TIMEOUT, ESCAPE_MODE)
        ]
        if timeout == REMOTE_TIMEOUT_S and escape == REMOTE_ESCAPE:
            await self.write_float(client, ESCAPE_MODE, 0)

    async def heartbeat(self, client, value):
        # Writing 1.0 (Alive) to 0xC068 refreshes the independent EMS watchdog.
        words = floats([1.0])
        await client.write_registers(HEARTBEAT, words)
        if await client.read_holding_registers(HEARTBEAT, 2) == words:
            return
        # Firmware may consume the Alive flag at once (it reads 0 at rest); then the
        # still-active manual mode (0x300C = 4) is evidence that keepalive was accepted.
        mode = await client.read_holding_registers(CONTROL_ADDRESSES["work_mode"], 2)
        if decode_float(mode, kind="control") != REMOTE_MODE_CODE:
            raise InvalidResponse("Heartbeat not confirmed")

    async def leave_remote(self, client, restore_mode="self_consumption"):
        """Clear decision & setpoint (0x304A/0x304C), leave manual mode, restore mode."""
        owned = self._saved_watchdog is not None
        await self._write_single_float(client, REMOTE_DECISION, 0.0)
        with contextlib.suppress(EnergyLibError):
            await client.write_registers(REMOTE_POWER, floats([0.0]))
        mode = decode_float(
            await client.read_holding_registers(CONTROL_ADDRESSES["work_mode"], 2), kind="control"
        )
        if mode == REMOTE_MODE_CODE or (owned and mode == 0):
            code = self.control_values("work_mode", restore_mode)
            if mode != code:
                await self.write_float(client, CONTROL_ADDRESSES["work_mode"], code)
        await self._restore_watchdog(client)
