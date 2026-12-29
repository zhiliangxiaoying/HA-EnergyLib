"""Dashboard strategy: served by the integration, generated from device entities."""

import json
import re
import shutil
import subprocess
import unittest
from pathlib import Path

from energylib_under_test.energylib_core.model.points import (
    BINARY_KINDS,
    BUTTONS,
    CHARGER_POINT_KEYS,
    CONTROLS,
    DRAFTS,
    MEASUREMENTS,
)

ROOT = Path(__file__).resolve().parents[1]
COMPONENT = ROOT / "custom_components" / "energylib"
STRATEGY = COMPONENT / "frontend" / "energylib-dashboard.js"
NODE = shutil.which("node")


def fake_hass(devices, language, controls=True):
    """Entities named like HA would, keyed only by device and translation key."""
    entities, registry_devices = {}, {}
    for device in devices:
        registry_devices[device] = {"id": device, "name": f"EnergyLIB {device}"}
        keys = [
            ("binary_sensor" if p.kind in BINARY_KINDS else "sensor", p.key)
            for p in MEASUREMENTS.values()
            if p.key
            not in {"active_alarms", "fault_count", "warning_count", "any_fault", "any_warning"}
            and (controls or p.key not in ("remote_status", "remote_end_time"))
        ]
        if controls:
            # The EMS mode has one worded selector (translation key home_mode).
            keys += [
                ("select", "home_mode") if c.key == "work_mode" else (c.platform, c.key)
                for c in CONTROLS + DRAFTS
            ]
            keys += [("button", key) for key in BUTTONS]
            keys += [("switch", "allow_remote_control")]
        # The EV charger is its own device under the inverter.
        charger = f"{device}_charger"
        registry_devices[charger] = {
            "id": charger,
            "name": "EV charger 1234",
            "via_device_id": device,
        }
        for domain, key in keys:
            entity_id = f"{domain}.{device}_renamed_{key}"
            entities[entity_id] = {
                "entity_id": entity_id,
                "platform": "energylib",
                "device_id": charger if key in CHARGER_POINT_KEYS else device,
                "translation_key": key,
                "name": key,
            }
    return {"entities": entities, "devices": registry_devices, "language": language}


def two_with(*online):
    """Two inverters; those not named are offline, with their alarm history still there."""
    hass = fake_hass(["dev1", "dev2"], "en")
    hass["states"] = {
        entity_id: {
            "state": "100"
            if entity["device_id"] in online or entity["translation_key"] == "alarm_status"
            else "unavailable",
            "attributes": {},
        }
        for entity_id, entity in hass["entities"].items()
    }
    return hass


def view_only(supported=False, state="self_consumption"):
    """A model without all control registers: its mode is read, nothing can be set."""
    hass = fake_hass(["dev1"], "en", controls=False)
    hass["entities"].pop("sensor.dev1_renamed_tou_schedule")
    hass["states"] = {
        "sensor.dev1_renamed_work_mode": {
            "state": state,
            "attributes": {} if supported is None else {"controls_supported": supported},
        }
    }
    return hass


def with_accessory():
    """One EMS with a smart plug it manages: the plug is a device under it."""
    hass = fake_hass(["dev1"], "en")
    hass["devices"]["plug1"] = {"id": "plug1", "name": "Smart plug DC40", "via_device_id": "dev1"}
    hass["entities"]["sensor.plug_power"] = {
        "entity_id": "sensor.plug_power",
        "platform": "energylib",
        "device_id": "plug1",
        "translation_key": "plug_power",
        "name": "Power",
    }
    return hass


def two_chargers():
    """An EMS with two read-only chargers (no settings) under it."""
    hass = fake_hass(["dev1"], "en", controls=False)
    hass["devices"]["dev1_charger"]["name"] = "EV charger C594"
    hass["devices"]["dev1_charger2"] = {
        "id": "dev1_charger2",
        "name": "EV charger 0002",
        "via_device_id": "dev1",
    }
    for key in ("ev_charger_status", "ev_charge_power"):
        hass["entities"][f"sensor.second_{key}"] = {
            "entity_id": f"sensor.second_{key}",
            "platform": "energylib",
            "device_id": "dev1_charger2",
            "translation_key": key,
            "name": None,
        }
    return hass


def referenced(value):
    """Every entity ID a generated config points at."""
    found = set()
    if isinstance(value, dict):
        for key, child in value.items():
            if (key in ("entity", "state_of_charge") or key.endswith("_entity")) and isinstance(
                child, str
            ):
                found.add(child)
            elif (key == "entities" or key.endswith("_entities")) and isinstance(child, list):
                found.update(c for c in child if isinstance(c, str))
            found |= referenced(child)
    elif isinstance(value, list):
        for child in value:
            found |= referenced(child)
    return found


def text(value):
    return json.dumps(value, ensure_ascii=False)


@unittest.skipUnless(NODE, "node is required to execute the dashboard strategy")
class StrategyOutputTests(unittest.TestCase):
    def test_sankey_measurement_states_and_rendering(self):
        result = subprocess.run(
            [NODE, str(ROOT / "tests/js/run_sankey.mjs"), str(STRATEGY)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=30,
            check=True,
        )
        self.assertEqual(json.loads(result.stdout)["result"], "passed")

    def test_native_device_rendering_is_not_patched(self):
        result = subprocess.run(
            [NODE, str(ROOT / "tests/js/run_ems_priority.mjs"), str(STRATEGY)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=30,
            check=True,
        )
        self.assertEqual(json.loads(result.stdout)["result"], "passed")

    def test_schedule_card_saves_on_request(self):
        result = subprocess.run(
            [NODE, str(ROOT / "tests/js/run_tou.mjs"), str(STRATEGY)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=30,
            check=True,
        )
        self.assertEqual(json.loads(result.stdout)["result"], "passed")

    def test_mode_card_writes_on_tap(self):
        result = subprocess.run(
            [NODE, str(ROOT / "tests/js/run_mode.mjs"), str(STRATEGY)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=30,
            check=True,
        )
        self.assertEqual(json.loads(result.stdout)["result"], "passed")

    def test_power_card_separates_state_and_confirm_action(self):
        result = subprocess.run(
            [NODE, str(ROOT / "tests/js/run_power.mjs"), str(STRATEGY)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=30,
            check=True,
        )
        self.assertEqual(json.loads(result.stdout)["result"], "passed")

    def test_day_curve_shows_several_readings(self):
        result = subprocess.run(
            [NODE, str(ROOT / "tests/js/run_day_curve.mjs"), str(STRATEGY)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=30,
            check=True,
        )
        self.assertEqual(json.loads(result.stdout)["result"], "passed")

    def test_offline_time_errors_and_touches(self):
        result = subprocess.run(
            [NODE, str(ROOT / "tests/js/run_honest_display.mjs"), str(STRATEGY)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_only_the_language_in_use_is_downloaded(self):
        result = subprocess.run(
            [NODE, str(ROOT / "tests/js/run_language.mjs"), str(STRATEGY)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_a_running_inverter_is_not_red(self):
        source = STRATEGY.read_text(encoding="utf-8")
        self.assertEqual(source.count('"mdi:power", "green"'), 1)
        self.assertIn(".dot.on{background:var(--success-color,#2ecc71)", source)
        self.assertNotIn('"mdi:power", "red"', source)

    def test_words_are_in_the_translation_files(self):
        """No sentence chosen by "is it Chinese" in the code: 13 languages fell back to English."""
        source = STRATEGY.read_text(encoding="utf-8")
        code = re.sub(r"//.*|/\*(?s:.*?)\*/", "", source)
        self.assertEqual(re.findall(r'"[^"]*[\u4e00-\u9fff][^"]*"', code), [])
        # Only the alarm names, which the inverter reports in Chinese and English.
        for line in code.splitlines():
            if "zh ?" in line:
                self.assertRegex(line, r"name_en|gridSide\.map\(label\)|alertDevice")

    def test_dispatch_card_events_and_feedback(self):
        result = subprocess.run(
            [NODE, str(ROOT / "tests/js/run_dispatch.mjs"), str(STRATEGY)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=30,
            check=True,
        )
        self.assertEqual(json.loads(result.stdout)["result"], "passed")

    @classmethod
    def setUpClass(cls):
        scenarios = [
            {"name": "full_zh", "flow": True, "hass": fake_hass(["dev1"], "zh-Hans")},
            {"name": "read_only_en", "flow": False, "hass": fake_hass(["dev1"], "en", False)},
            {"name": "view_only", "flow": False, "hass": view_only()},
            {"name": "controls_off", "flow": False, "hass": view_only(True)},
            {"name": "mode_offline", "flow": False, "hass": view_only(None, "unavailable")},
            {"name": "ha_starting", "flow": False, "hass": {**view_only(), "states": {}}},
            {"name": "empty", "flow": False, "hass": fake_hass([], "en")},
            {"name": "two", "flow": True, "hass": fake_hass(["dev1", "dev2"], "en")},
            {"name": "first_offline", "flow": True, "hass": two_with("dev2")},
            {"name": "both_offline", "flow": True, "hass": two_with()},
            {"name": "accessory", "flow": True, "hass": with_accessory()},
            {"name": "two_chargers", "flow": True, "hass": two_chargers()},
        ]
        remote_only = fake_hass(["dev1"], "en")
        legacy_keys = {c.key for c in CONTROLS} | {"home_mode"}
        remote_only["entities"] = {
            key: value
            for key, value in remote_only["entities"].items()
            if not (
                key.split(".")[0] in ("select", "number", "switch")
                and value["translation_key"] in legacy_keys
            )
        }
        scenarios.append({"name": "remote_only", "flow": False, "hass": remote_only})
        combined = fake_hass(["dev1"], "zh-Hans")
        combined["entities"] = {
            key: value
            for key, value in combined["entities"].items()
            if value["translation_key"]
            not in {
                "remote_target_power",
                "remote_duration",
                "start_charge",
                "start_discharge",
                "stop_remote",
                "allow_remote_control",
                "remote_end_time",
            }
        }
        scenarios.append({"name": "combined", "flow": False, "hass": combined})
        gateway = fake_hass(["dev1"], "zh-Hans")
        gateway["panels"] = {"energylib-assistant": {"url_path": "energylib-assistant"}}
        gateway["user"] = {"is_admin": True}
        scenarios.append({"name": "gateway_admin", "flow": False, "hass": gateway})
        member = json.loads(json.dumps(gateway))
        member["user"] = {"is_admin": False}
        scenarios.append({"name": "gateway_member", "flow": False, "hass": member})
        no_battery = fake_hass(["dev1"], "zh-Hans")
        no_battery["states"] = {
            "sensor.dev1_renamed_alarm_status": {
                "state": "warning",
                "attributes": {"battery_disconnected": True},
            }
        }
        scenarios.append({"name": "no_battery", "flow": False, "hass": no_battery})
        # HA's Energy page set up with this inverter's solar and grid counters.
        energy_prefs = {
            "energy_sources": [
                {"type": "solar", "stat_energy_from": "sensor.dev1_renamed_solar_energy"},
                {
                    "type": "grid",
                    "flow_from": [{"stat_energy_from": "sensor.dev1_renamed_grid_import_energy"}],
                },
            ]
        }
        scenarios.append(
            {
                "name": "energy_zh",
                "flow": False,
                "hass": fake_hass(["dev1"], "zh-Hans"),
                "energyPrefs": energy_prefs,
            }
        )
        other_meter = {
            "energy_sources": [{"type": "solar", "stat_energy_from": "sensor.other_meter"}]
        }
        scenarios.append(
            {
                "name": "energy_other",
                "flow": False,
                "hass": fake_hass(["dev1"], "zh-Hans"),
                "energyPrefs": other_meter,
            }
        )
        # A read-only source with power and battery level only (AECC's local interface).
        aecc = fake_hass(["dev1"], "zh-Hans")
        aecc_keys = {
            "solar_power",
            "battery_power",
            "grid_power",
            "load_power",
            "battery_total_soc",
            "backup_load_power",
        }
        aecc["entities"] = {
            k: v for k, v in aecc["entities"].items() if v["translation_key"] in aecc_keys
        }
        scenarios.append({"name": "aecc", "flow": False, "hass": aecc})
        # AECC with a Shenggerui inverter's registers: counters, still no controls.
        counted = fake_hass(["dev1"], "zh-Hans")
        counted_keys = aecc_keys | {
            "solar_energy",
            "battery_charge_energy",
            "battery_discharge_energy",
            "load_energy",
            "grid_import_energy",
            "grid_export_energy",
            "running_state",
        }
        counted["entities"] = {
            k: v for k, v in counted["entities"].items() if v["translation_key"] in counted_keys
        }
        scenarios.append({"name": "aecc_counters", "flow": False, "hass": counted})
        # The same with Shenggerui controls allowed: no EMS mode (pending), no remote task.
        ruled = fake_hass(["dev1"], "zh-Hans")
        ruled_keys = counted_keys | {
            "inverter_power",
            "min_soc",
            "backup_soc",
            "grid_charge",
            "tou_schedule",
            "alarm_status",
        }
        ruled["entities"] = {
            k: v for k, v in ruled["entities"].items() if v["translation_key"] in ruled_keys
        }
        scenarios.append({"name": "aecc_controls", "flow": False, "hass": ruled})
        no_mode = fake_hass(["dev1"], "zh-Hans")
        no_mode["entities"] = {
            k: v for k, v in no_mode["entities"].items() if v["translation_key"] != "work_mode"
        }
        scenarios.append({"name": "no_mode_sensor", "flow": False, "hass": no_mode})
        scenarios.append(
            {
                "name": "energy_error",
                "flow": False,
                "hass": fake_hass(["dev1"], "zh-Hans"),
                "energyPrefs": "error",
            }
        )
        cls.hass = {s["name"]: s["hass"] for s in scenarios}
        run = subprocess.run(
            [NODE, str(ROOT / "tests" / "js" / "run_strategy.mjs"), str(STRATEGY)],
            input=json.dumps({"scenarios": scenarios}),
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=60,
            check=True,
        )
        cls.out = json.loads(run.stdout)

    def test_registered_in_dashboard_picker(self):
        self.assertEqual(
            [s["type"] for s in self.out["registered"] if s["strategyType"] == "dashboard"],
            ["energylib"],
        )

    def test_every_default_entity_and_control_is_on_the_page(self):
        refs = referenced(self.out["full_zh"])
        self.assertTrue(refs <= set(self.hass["full_zh"]["entities"]), refs)
        expected = {
            f"{'binary_sensor' if p.kind in BINARY_KINDS else 'sensor'}.dev1_renamed_{p.key}"
            for p in MEASUREMENTS.values()
            if p.enabled
        }
        expected |= {
            f"{c.platform}.dev1_renamed_{'home_mode' if c.key == 'work_mode' else c.key}"
            for c in CONTROLS + DRAFTS
            if c.key not in ("remote_power", "remote_control")
        }
        expected.add("sensor.dev1_renamed_tou_schedule")
        expected.add("sensor.dev1_renamed_remote_status")
        # Read-only mode also supplies the explicit control-permission status.
        self.assertEqual(expected - refs, set())
        # The energy flow is built in: no third-party card is needed.
        self.assertIn("custom:energylib-house-flow", text(self.out["full_zh"]))
        self.assertNotIn("power-flow-card-plus", text(self.out["full_zh"]))
        # The plan is edited on the page (no Jinja template reading its attributes).
        self.assertIn("custom:energylib-tou", text(self.out["full_zh"]))
        self.assertNotIn("s.attributes", text(self.out["full_zh"]))
        self.assertIn("实时能流", text(self.out["full_zh"]))

    def test_flow_card_gets_entities_and_texts(self):
        cards = self.out["full_zh"]["views"][0]["sections"][1]["cards"]
        flow = next(c for c in cards if c.get("type") == "custom:energylib-house-flow")
        self.assertEqual(flow["load_entity"], "sensor.dev1_renamed_load_power")
        self.assertEqual(flow["solar_entity"], "sensor.dev1_renamed_solar_power")
        self.assertEqual(flow["battery_entity"], "sensor.dev1_renamed_battery_power")
        self.assertEqual(flow["grid_entity"], "sensor.dev1_renamed_grid_power")
        # Grid/battery presence comes from the running state and the alarm sensor.
        self.assertEqual(flow["running_entity"], "sensor.dev1_renamed_running_state")
        self.assertEqual(flow["alarm_entity"], "sensor.dev1_renamed_alarm_status")
        self.assertEqual(flow["soc_entity"], "sensor.dev1_renamed_battery_total_soc")
        # The house card switches to the circle diagram; both labels come along.
        self.assertEqual(
            (flow["text"]["toDiagram"], flow["text"]["toHouse"]), ("切换为简图", "切换为房屋图")
        )
        self.assertEqual(flow["text"]["gridMissing"], "电网断开")
        self.assertEqual(flow["text"]["batteryMissing"], "电池未接入")
        # A negative home load is drawn as 0 W with a one-line hint naming the reading.
        self.assertIn("{value}", flow["text"]["negativeLoad"])

    def test_flow_guard_pauses_invalid_load_and_recovers(self):
        result = subprocess.run(
            [NODE, str(ROOT / "tests/js/run_flow_guard.mjs"), str(STRATEGY)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=30,
            check=True,
        )
        self.assertEqual(json.loads(result.stdout)["result"], "passed")

    def test_a_model_without_controls_is_not_told_to_allow_them(self):
        page = text(self.out["view_only"])
        self.assertIn("can only be viewed", page)
        self.assertNotIn("Allow control", page)
        self.assertNotIn("mdi:calendar-edit", page)  # no link to a plan it does not have
        self.assertIn("sensor.dev1_renamed_work_mode", page)
        # Offline: not known whether it has controls, so nothing is claimed.
        for scenario in ("mode_offline", "ha_starting"):
            page = text(self.out[scenario])
            for words in ("can only be viewed", "Allow control", "mdi:calendar-edit"):
                self.assertNotIn(words, page)
        # A model with controls that are switched off is told how to allow them.
        page = text(self.out["controls_off"])
        self.assertIn("Allow control", page)
        self.assertIn("mdi:calendar-edit", page)

    def test_read_only_device_gets_no_controls_and_no_missing_card(self):
        page = self.out["read_only_en"]
        refs = referenced(page)
        self.assertFalse(
            {r for r in refs if r.split(".")[0] in ("select", "number", "switch", "button")}
        )
        self.assertIn("sensor.dev1_renamed_work_mode", refs)
        self.assertIn("custom:energylib-house-flow", text(page))
        self.assertIn("Allow control", text(page))
        self.assertIn("Live energy flow", text(page))
        self.assertNotIn("null", text(page))

    def test_new_remote_operations_exclude_legacy_immediate_controls(self):
        status = self.out["full_zh"]["views"][0]["sections"][3]
        refs = referenced(status)
        self.assertNotIn("number.dev1_renamed_remote_power", refs)
        self.assertNotIn("switch.dev1_renamed_remote_control", refs)
        self.assertIn("number.dev1_renamed_remote_duration", refs)
        self.assertNotIn("button.dev1_renamed_stop_remote", refs)
        # One line in the column; the operation opens in a sheet (12-04).
        self.assertIn('"custom:energylib-dispatch-entry"', text(status))
        self.assertNotIn("Controls are off", text(self.out["remote_only"]))
        self.assertIn('"custom:energylib-dispatch-entry"', text(self.out["remote_only"]))

    def test_mode_card_then_the_settings_as_ha_tiles(self):
        # Read-only modes (manual dispatch, tariff, grid support) lock the choice in
        # the card itself (tests/js/run_mode.mjs).
        cards = self.out["full_zh"]["views"][0]["sections"][3]["cards"]
        mode = next(c for c in cards if c["type"] == "custom:energylib-mode")
        self.assertEqual(mode["mode_entity"], "sensor.dev1_renamed_work_mode")
        self.assertEqual(mode["select_entity"], "select.dev1_renamed_home_mode")
        self.assertNotIn("number_entities", mode)
        # Power on/off first (a control, 12-04, user), then the mode card, then the
        # settings as HA's own tiles with a slider or a toggle: one design for every
        # device (user decision 2026-11-19). The SOC limits share one bar (12-04). The
        # power switch asks before it acts.
        power = next(c for c in cards if c.get("entity") == "switch.dev1_renamed_inverter_power")
        self.assertEqual(power["type"], "custom:energylib-power")
        self.assertEqual(cards[cards.index(power) - 1]["type"], "heading")
        self.assertEqual(cards.index(mode), cards.index(power) + 1)
        start = cards.index(mode) + 1
        tiles = {c["entity"]: c for c in cards[start:] if c["type"] == "tile"}
        bar = next(c for c in cards if c["type"] == "custom:energylib-battery-range")
        self.assertEqual(bar["min_entity"], "number.dev1_renamed_min_soc")
        self.assertEqual(bar["backup_entity"], "number.dev1_renamed_backup_soc")
        self.assertEqual(bar["mode_entity"], "sensor.dev1_renamed_work_mode")
        tou = next(c for c in cards if c["type"] == "custom:energylib-tou")
        self.assertEqual(tou["mode_entity"], "sensor.dev1_renamed_work_mode")
        self.assertEqual(tou["select_entity"], "select.dev1_renamed_home_mode")
        self.assertEqual(tou["grid_charge_entity"], "switch.dev1_renamed_grid_charge")
        self.assertNotIn("number.dev1_renamed_backup_soc", tiles)
        self.assertNotIn("number.dev1_renamed_min_soc", tiles)
        self.assertEqual(tiles["switch.dev1_renamed_grid_charge"]["features"], [{"type": "toggle"}])
        # Settings are half width: side by side on the phone pages as in a section.
        for key in (
            "switch.dev1_renamed_grid_charge",
            "switch.dev1_renamed_export_limit_enable",
            "number.dev1_renamed_export_limit",
        ):
            self.assertEqual(tiles[key]["grid_options"], {"columns": 6})
        self.assertIn("number.dev1_renamed_export_limit", tiles)
        # The export limit: its switch, then the power, which says what it does now
        # (12-04): as set while on, grey "off" while off, "no export" at 0 kW.
        limit = [c for c in cards if c.get("entity") == "number.dev1_renamed_export_limit"]
        switch = "switch.dev1_renamed_export_limit_enable"
        self.assertEqual(cards.index(limit[0]) - 1, cards.index(tiles[switch]))
        self.assertEqual([c["name"] for c in limit[1:]], ["出口限制未生效", "禁止卖电"])
        self.assertEqual([c["color"] for c in limit], ["blue", "grey", "orange"])
        zero = ["0", "0.0"]
        self.assertEqual(
            [c["visibility"] for c in limit],
            [
                [
                    {"condition": "state", "entity": switch, "state_not": ["off"]},
                    {"condition": "state", "entity": limit[0]["entity"], "state_not": zero},
                ],
                [{"condition": "state", "entity": switch, "state": ["off"]}],
                [
                    {"condition": "state", "entity": switch, "state_not": ["off"]},
                    {"condition": "state", "entity": limit[0]["entity"], "state": zero},
                ],
            ],
        )
        self.assertTrue(all(c["features"] == limit[0]["features"] for c in limit))
        # No second mode selector beside the card (the EV charge mode is its own setting).
        self.assertEqual(
            [
                c["entity"]
                for c in cards
                if c["type"] == "tile" and c["entity"].startswith("select.")
            ],
            ["select.dev1_renamed_ev_charge_mode"],
        )

    def test_no_device_explains_what_to_do(self):
        self.assertIn("No EnergyLIB device found", text(self.out["empty"]))

    def test_combined_form_does_not_require_native_parameter_or_button_entities(self):
        page = self.out["combined"]
        self.assertIn("custom:energylib-dispatch", text(page))
        self.assertTrue(referenced(page) <= set(self.hass["combined"]["entities"]))
        self.assertNotIn("number.dev1_renamed_remote_duration", referenced(page))

    def test_no_add_devices_entry_even_with_the_gateway(self):
        # The inverter integration also runs on users' own Home Assistant: its page
        # links to nothing outside it, not even the gateway's quick setup.
        for name in ("gateway_admin", "gateway_member", "full_zh"):
            self.assertNotIn("添加设备", text(self.out[name]))
            self.assertNotIn("energylib-assistant", text(self.out[name]))
        banner_cards = self.out["gateway_admin"]["views"][0]["sections"][0]["cards"]
        flow_cards = self.out["gateway_admin"]["views"][0]["sections"][1]["cards"]
        self.assertEqual(banner_cards[0]["type"], "custom:energylib-offline")
        self.assertEqual(flow_cards[0]["heading"], "实时能流")

    def test_one_overview_per_device(self):
        views = self.out["two"]["views"]
        self.assertEqual([v["path"] for v in views], ["dev1", "dev2"])
        for view in views:
            self.assertTrue(all(f".{view['path']}_" in r for r in referenced(view)))

    def test_an_inverter_that_is_online_comes_first(self):
        for scenario, order in (
            ("first_offline", ["dev2", "dev1"]),
            ("both_offline", ["dev1", "dev2"]),
        ):
            views = self.out[scenario]["views"]
            self.assertEqual([v["path"] for v in views], order, scenario)

    def test_each_charger_under_its_own_name(self):
        page = self.out["two_chargers"]
        self.assertIn("sensor.second_ev_charge_power", referenced(page))
        names = text(page)
        self.assertIn("EV charger C594", names)
        self.assertIn("EV charger 0002", names)

    def test_devices_under_an_ems_get_no_page(self):
        views = self.out["accessory"]["views"]
        self.assertEqual([v["path"] for v in views], ["overview"])

    def test_overview_columns_are_balanced(self):
        sections = self.out["full_zh"]["views"][0]["sections"]
        # Full-width offline banner + 3 equal web columns (Home | Statistics | Control) + phone 3-tab bar.
        self.assertEqual(len(sections), 5)
        offline_sec, flow, energy, right, phone = sections
        self.assertEqual(offline_sec.get("column_span"), 3)
        self.assertFalse(any(s.get("column_span") for s in (flow, energy, right)))

        def headings(sec):
            return [c["heading"] for c in sec["cards"] if c["type"] == "heading"]

        self.assertEqual(headings(flow), ["实时能流", "运行状态"])
        self.assertEqual(headings(energy), ["统计", "累计电量"])
        self.assertEqual(headings(right), ["运行控制", "充电桩"])
        house = flow["cards"][1]
        self.assertEqual(house["ev_power_entities"], ["sensor.dev1_renamed_ev_charge_power"])
        self.assertEqual(house["ev_status_entities"], ["sensor.dev1_renamed_ev_charger_status"])
        self.assertEqual(
            [r["entity"] for r in house["details"]["ev"]["groups"][0]["rows"]],
            [
                f"sensor.dev1_renamed_ev_{key}"
                for key in ("charger_status", "charge_power", "session_energy", "charger_energy")
            ],
        )
        ev_controls = [c["entity"] for c in right["cards"] if "_ev_" in c.get("entity", "")]
        self.assertEqual(ev_controls[0], "switch.dev1_renamed_ev_charger_on")
        self.assertEqual(len(ev_controls), 7)
        self.assertIn("custom:energylib-tou", [c["type"] for c in right["cards"]])
        flow_types = [c["type"] for c in flow["cards"]]
        self.assertEqual(flow_types[:2], ["heading", "custom:energylib-house-flow"])
        self.assertEqual(
            flow_types[-5:],
            [
                "heading",
                "custom:energylib-health",
                "custom:energylib-alarms",
                "custom:energylib-outages",
                "custom:energylib-links",
            ],
        )
        self.assertNotIn("custom:energylib-sankey", flow_types)
        energy_types = [c["type"] for c in energy["cards"]]
        right_types = [c["type"] for c in right["cards"]]
        alarms = flow["cards"][flow_types.index("custom:energylib-alarms")]
        self.assertEqual(
            alarms["visibility"],
            [{"condition": "state", "entity": alarms["entity"], "state_not": ["normal"]}],
        )
        rows = flow["cards"][
            flow_types.index("custom:energylib-links", flow_types.index("custom:energylib-health"))
        ]["links"]
        self.assertEqual([r.get("sheet") for r in rows], ["alarms", None])
        self.assertEqual(rows[0]["name"], "告警记录")
        self.assertTrue(rows[0]["only_normal"])
        self.assertTrue(rows[1]["path"].startswith("/config/devices/device/"))
        house = flow["cards"][1]
        self.assertEqual(house["running_entity"], "sensor.dev1_renamed_running_state")
        self.assertNotIn("frameless", house)
        self.assertEqual(len(offline_sec["cards"][0]["entities"]), 5)
        tiles = [c["entity"] for c in energy["cards"] if c["type"] == "tile"]
        self.assertTrue(tiles and all(e.endswith("_energy") for e in tiles), tiles)
        self.assertIn("sensor.dev1_renamed_ev_session_energy", tiles)
        self.assertIn("sensor.dev1_renamed_ev_charger_energy", tiles)
        self.assertNotIn("custom:energylib-today", flow_types)
        self.assertEqual(house["mode_entity"], "sensor.dev1_renamed_work_mode")
        self.assertEqual(house["mode_select_entity"], "select.dev1_renamed_home_mode")
        sankey = energy["cards"][1]
        self.assertEqual(sankey["type"], "custom:energylib-sankey")
        self.assertTrue(sankey["energy_only"])
        curve = energy["cards"][2]
        self.assertNotIn("fold", curve)
        self.assertNotIn("forecast", curve)
        self.assertNotIn(
            "forecast", self.out["gateway_admin"]["views"][0]["sections"][2]["cards"][2]
        )
        self.assertEqual(curve["soc_entity"], "sensor.dev1_renamed_battery_total_soc")
        self.assertEqual(curve["mode_entity"], "sensor.dev1_renamed_work_mode")
        self.assertEqual(curve["backup_soc_entity"], "number.dev1_renamed_backup_soc")
        self.assertEqual(curve["min_soc_entity"], "number.dev1_renamed_min_soc")
        self.assertEqual(curve["text"]["segReason"]["bat_full"], "电池已满")
        self.assertIn("{selfUse}", curve["text"]["recapPast"])
        solar = next(tab for tab in curve["tabs"] if tab["key"] == "solar")
        self.assertEqual(solar["exportEnergy"], "sensor.dev1_renamed_grid_export_energy")
        self.assertEqual(curve["text"]["selfUse"], "自用 {value}%")
        self.assertEqual(
            energy_types[:4],
            ["heading", "custom:energylib-sankey", "custom:energylib-day-curve", "heading"],
        )
        self.assertEqual(energy["cards"][3]["heading"], "累计电量")
        self.assertEqual(energy_types[4], "tile")
        self.assertNotIn("history-graph", energy_types)
        self.assertNotIn("statistics-graph", energy_types)
        self.assertEqual(right_types[1:3], ["custom:energylib-power", "custom:energylib-mode"])
        self.assertEqual(right["cards"][1]["entity"], "switch.dev1_renamed_inverter_power")
        self.assertEqual(right_types[-1], "custom:energylib-dispatch-entry")
        self.assertNotIn("logbook", right_types)
        self.assertNotIn("logbook", energy_types)
        for section in (flow, energy):
            self.assertFalse(
                any(
                    c["type"]
                    in ("button", "custom:energylib-dispatch", "custom:energylib-dispatch-entry")
                    for c in section["cards"]
                )
            )
            self.assertFalse(
                any(
                    c.get("entity", "").split(".")[0] in ("number", "switch", "select")
                    for c in section["cards"]
                    if c["type"] == "tile"
                )
            )

    def test_energy_page_cards_when_it_covers_this_inverter(self):
        energy = self.out["energy_zh"]["views"][0]["sections"][2]
        types = [c["type"] for c in energy["cards"]]
        self.assertEqual(
            types[:4],
            ["heading", "custom:energylib-sankey", "custom:energylib-day-curve", "heading"],
        )
        self.assertEqual(types[-1], "custom:energylib-links")
        self.assertEqual(energy["cards"][-1]["links"][0]["path"], "/energy")
        self.assertEqual(energy["cards"][-1]["links"][0]["name"], "能源统计")
        self.assertNotIn("history-graph", types)
        self.assertNotIn("energy-sankey", types)
        self.assertNotIn("energy-usage-graph", types)
        self.assertNotIn("statistics-graph", types)
        phone = self.out["energy_zh"]["views"][0]["sections"][-1]
        self.assertEqual([c["type"] for c in phone["cards"][-1]["tabs"][1]["cards"]], types[1:])
        for name in ("energy_other", "energy_error"):
            with self.subTest(name=name):
                cards = self.out[name]["views"][0]["sections"][2]["cards"]
                self.assertFalse(
                    any(
                        c["type"] == "custom:energylib-links"
                        and c["links"][0].get("path") == "/energy"
                        for c in cards
                    )
                )

    def test_read_only_source_with_counters_uses_two_columns(self):
        _offline, live, stats, _phone = self.out["aecc_counters"]["views"][0]["sections"]
        live_types = [c["type"] for c in live["cards"]]
        self.assertIn("custom:energylib-house-flow", live_types)
        self.assertIn("custom:energylib-health", live_types)
        self.assertNotIn("custom:energylib-today", live_types)
        self.assertNotIn("logbook", live_types)
        stat_types = [c["type"] for c in stats["cards"]]
        self.assertEqual(
            stat_types[:4],
            ["heading", "custom:energylib-sankey", "custom:energylib-day-curve", "heading"],
        )
        self.assertIn("tile", stat_types)
        self.assertNotIn("history-graph", stat_types)
        self.assertNotIn("statistics-graph", stat_types)
        page = text(self.out["aecc_counters"]["views"][0])
        self.assertNotIn("custom:energylib-tou", page)
        self.assertNotIn("custom:energylib-mode", page)
        tabs = _phone["cards"][-1]["tabs"]
        self.assertEqual(len(tabs), 2)
        self.assertNotIn("logbook", [c["type"] for c in tabs[0]["cards"]])
        self.assertEqual(
            [{k: v for k, v in c.items() if k != "fold"} for c in tabs[1]["cards"]],
            stats["cards"][1:],
        )

    def test_a_disabled_mode_sensor_keeps_the_selector(self):
        page = text(self.out["no_mode_sensor"]["views"][0]["sections"][3])
        self.assertIn("select.dev1_renamed_home_mode", page)
        self.assertNotIn('"pending"', page)

    def test_controls_without_a_mode_get_the_control_column(self):
        view = self.out["aecc_controls"]["views"][0]
        _offline, live, energy, control, phone = view["sections"]
        page = text(control)
        self.assertIn("custom:energylib-tou", page)
        self.assertIn("switch.dev1_renamed_inverter_power", page)
        self.assertIn("number.dev1_renamed_min_soc", page)
        types = [c["type"] for c in control["cards"]]
        power, mode = control["cards"][1:3]
        self.assertEqual(types[:3], ["heading", "custom:energylib-power", "custom:energylib-mode"])
        self.assertEqual(power["entity"], "switch.dev1_renamed_inverter_power")
        self.assertEqual(power["grid_options"], {"columns": 12})
        self.assertTrue(mode["pending"])
        self.assertNotIn("select_entity", mode)
        self.assertIn(types[3], ("tile", "custom:energylib-battery-range"))
        live_types = [c["type"] for c in live["cards"]]
        upkeep = live["cards"][live_types.index("custom:energylib-health") - 1 :]
        self.assertEqual(upkeep[0]["heading"], "运行状态")
        self.assertEqual(upkeep[2]["type"], "custom:energylib-alarms")
        self.assertNotIn("switch.dev1_renamed_inverter_power", text(upkeep))
        self.assertNotIn("custom:energylib-dispatch", text(view))
        self.assertNotIn("集成选项", page)
        self.assertEqual(len(phone["cards"][-1]["tabs"]), 3)

    def test_read_only_source_shows_no_empty_or_misleading_cards(self):
        view = self.out["aecc"]["views"][0]
        _offline, live, stats, phone = view["sections"]
        for section in (live, stats):
            cards = section["cards"]
            for i, card in enumerate(cards):
                if card["type"] == "heading":
                    self.assertTrue(i + 1 < len(cards) and cards[i + 1]["type"] != "heading", card)
                if card["type"] in ("statistics-graph", "history-graph", "logbook"):
                    self.assertTrue(card["entities"], card)
        flow = next(c for c in live["cards"] if c["type"] == "custom:energylib-house-flow")
        self.assertEqual(flow["solar_entity"], "sensor.dev1_renamed_solar_power")
        self.assertEqual(
            [c["type"] for c in live["cards"]][:4],
            ["heading", "custom:energylib-house-flow", "heading", "custom:energylib-health"],
        )
        self.assertIn("运行状态", [c.get("heading") for c in live["cards"]])
        self.assertEqual(
            [c["type"] for c in stats["cards"]],
            ["heading", "custom:energylib-day-curve"],
        )
        self.assertNotIn("markdown", [c["type"] for c in live["cards"]])
        self.assertNotIn("custom:energylib-sankey", text(view))
        self.assertNotIn("custom:energylib-today", text(view))
        self.assertNotIn("statistics-graph", text(view))
        page = text(view)
        self.assertNotIn("custom:energylib-tou", page)
        self.assertNotIn("/config/integrations/integration/energylib", page)
        self.assertNotIn("logbook", page)
        self.assertNotIn("控制未开启", page)
        tabs = phone["cards"][1]["tabs"]
        self.assertEqual([t["title"] for t in tabs], ["首页", "统计"])
        self.assertIn("custom:energylib-day-curve", [c["type"] for c in tabs[1]["cards"]])
        self.assertEqual(
            [{k: v for k, v in c.items() if k != "fold"} for c in tabs[1]["cards"]],
            stats["cards"][1:],
        )

    def test_admin_without_energy_page_gets_a_pointer_to_set_it_up(self):
        energy = self.out["gateway_admin"]["views"][0]["sections"][2]
        setup_links = [
            r
            for c in energy["cards"]
            if c["type"] == "custom:energylib-links"
            for r in c["links"]
            if r.get("path") == "/config/energy"
        ]
        self.assertEqual([r["path"] for r in setup_links], ["/config/energy"])
        self.assertEqual(
            setup_links[0]["name"], "在能源面板中添加本逆变器，可按日 / 周 / 月 / 年查看统计"
        )
        member = self.out["gateway_member"]["views"][0]["sections"][2]
        self.assertNotIn('"/config/energy"', text(member))

    def test_phone_gets_the_columns_as_pages(self):
        offline_sec, flow, energy, right, phone = self.out["full_zh"]["views"][0]["sections"]
        # Web keeps 3 side-by-side columns (Home | Statistics | Control); Phone shows the exact same 3 as bottom tabs.
        wide = [
            {
                "condition": "screen",
                "media_query": "(min-width: 1366px), (min-width: 768px) and (pointer: fine)",
            }
        ]
        narrow = [
            {
                "condition": "screen",
                "media_query": "(max-width: 767px), (max-width: 1365px) and (pointer: coarse)",
            }
        ]
        self.assertTrue(all(s["visibility"] == wide for s in (flow, energy, right)))
        self.assertEqual(offline_sec["visibility"][0], wide[0])
        self.assertEqual(phone["visibility"], narrow)
        self.assertEqual(phone["column_span"], 3)
        banner, tabs = phone["cards"]
        self.assertEqual(banner["entities"], offline_sec["cards"][0]["entities"])
        self.assertEqual(tabs["type"], "custom:energylib-tabs")
        self.assertEqual([t["title"] for t in tabs["tabs"]], ["首页", "统计", "控制"])
        now, stats, control = (tab["cards"] for tab in tabs["tabs"])
        self.assertEqual(
            tabs["tabs"][0]["dot"],
            {
                "condition": "state",
                "entity": "sensor.dev1_renamed_alarm_status",
                "state_not": ["normal"],
            },
        )
        self.assertNotIn("dot", tabs["tabs"][1])
        self.assertNotIn("dot", tabs["tabs"][2])
        now_types = [c["type"] for c in now]
        self.assertEqual(now_types[0], "custom:energylib-house-flow")
        self.assertEqual(
            now_types[-5:],
            [
                "heading",
                "custom:energylib-health",
                "custom:energylib-alarms",
                "custom:energylib-outages",
                "custom:energylib-links",
            ],
        )
        self.assertNotIn("custom:energylib-sankey", now_types)
        self.assertTrue(now[0]["frameless"])
        self.assertNotIn("frameless", flow["cards"][1])
        self.assertNotIn("custom:energylib-today", now_types)
        self.assertIn("tile", [c["type"] for c in stats])
        self.assertEqual(stats[0]["type"], "custom:energylib-sankey")
        self.assertTrue(stats[0]["energy_only"])
        curve = stats[1]
        self.assertEqual(curve["type"], "custom:energylib-day-curve")
        self.assertEqual(curve["fold"], 3)
        self.assertEqual(
            [tab["key"] for tab in curve["tabs"]], ["grid", "solar", "load", "battery"]
        )
        grid = curve["tabs"][0]
        self.assertTrue(grid["net"])
        self.assertEqual([e["label"] for e in grid["energy"]], ["买电", "卖电"])
        self.assertEqual(grid["icon"], "mdi:transmission-tower")
        self.assertEqual(curve["text"]["dayToday"], "今天")
        self.assertEqual(curve["tabs"][2]["label"], "家庭")
        self.assertEqual(curve["text"]["dayNet"], "净值")
        self.assertNotIn("history-graph", [c["type"] for c in stats])
        self.assertNotIn("custom:energylib-today", text(stats))
        control_types = [c["type"] for c in control]
        self.assertEqual(control_types[-1], "custom:energylib-dispatch-entry")
        self.assertNotIn("logbook", control_types)
        tou = next(c for c in control if c["type"] == "custom:energylib-tou")
        self.assertTrue(tou["unfolded"])
        self.assertNotIn(
            "unfolded", next(c for c in right["cards"] if c["type"] == "custom:energylib-tou")
        )
        self.assertEqual(
            [{k: v for k, v in c.items() if k != "unfolded"} for c in control],
            right["cards"],
        )
        self.assertEqual(
            [{k: v for k, v in c.items() if k != "fold"} for c in stats],
            energy["cards"][1:],
        )
        self.assertEqual(flow["cards"][0]["type"], "heading")

    def test_no_battery_hides_the_soc_chart(self):
        sections = self.out["no_battery"]["views"][0]["sections"]
        titles = [c.get("title") for sec in sections for c in sec["cards"]]
        self.assertNotIn("电池电量 · 24 小时", titles)
        self.assertNotIn("24 小时功率趋势", titles)

    def test_single_device_has_only_the_overview(self):
        self.assertEqual(
            [(v["path"], v["title"]) for v in self.out["full_zh"]["views"]],
            [("overview", "EnergyLIB")],
        )
        # Text tabs: a view icon would replace the title in the tab bar.
        self.assertFalse([v for v in self.out["full_zh"]["views"] if "icon" in v])


class StrategyServingTests(unittest.TestCase):
    def test_served_file_exists_and_is_self_contained(self):
        source = STRATEGY.read_text(encoding="utf-8")
        self.assertIn('STRATEGY_TAG = "ll-strategy-dashboard-energylib"', source)
        # Defined only after the HA app shell, so the frontend's registry sees it.
        self.assertIn('customElements.whenDefined("home-assistant")', source)
        # Entities are found by translation key, never by a fixed entity ID.
        self.assertIsNone(re.search(r"[a-z_]+\.energylib_\w+", source))
        # The only import is the versioned translation files next to the strategy.
        self.assertEqual(source.count("import("), 1)
        self.assertIn(
            "./translations/${lang}.json?v=${encodeURIComponent(VERSION)}${retry}", source
        )
        self.assertEqual(
            sorted(p.name for p in STRATEGY.parent.iterdir()),
            [STRATEGY.name, "house", "translations"],
        )
        # The house flow card's pictures, versioned like the translations.
        self.assertEqual(
            sorted(p.name for p in (STRATEGY.parent / "house").iterdir()),
            ["house-dark.webp", "house-light.webp"],
        )
        self.assertIn("./house/house-dark.webp?v=${encodeURIComponent(VERSION)}", source)
        self.assertIn(
            'FRONTEND_DIR / "house"',
            dashboard := (COMPONENT / "dashboard.py").read_text(encoding="utf-8"),
        )
        dashboard = (COMPONENT / "dashboard.py").read_text(encoding="utf-8")
        self.assertIn(f'STRATEGY_FILE = "{STRATEGY.name}"', dashboard)

    def test_frontend_translations_share_keys_and_match_the_language_list(self):
        folder = STRATEGY.parent / "translations"
        files = {p.stem: json.loads(p.read_text(encoding="utf-8")) for p in folder.glob("*.json")}
        source = STRATEGY.read_text(encoding="utf-8")
        listed = re.search(r"const LANGUAGES = \[(.*?)\];", source).group(1)
        self.assertEqual(sorted(re.findall(r'"([^"]+)"', listed)), sorted(files))

        def keys(data, prefix=""):
            out = set()
            for key, value in data.items():
                out |= keys(value, f"{prefix}{key}.") if isinstance(value, dict) else {prefix + key}
            return out

        english = keys(files["en"])
        for lang, data in files.items():
            with self.subTest(lang=lang):
                self.assertEqual(keys(data), english)
                # Placeholders survive translation.
                self.assertIn("{value}", data["dashboard"]["negativeLoad"])

    def test_the_page_does_not_wait_for_the_inverter(self):
        """A restart with the inverter offline used to take the page off the sidebar."""
        init = (COMPONENT / "__init__.py").read_text(encoding="utf-8")
        setup = init[init.index("async def async_setup_entry") : init.index("def _update_entity")]
        for call in ("await async_register_panel(hass)", "async_register_services(hass)"):
            self.assertEqual(setup.count(call), 1)
            self.assertLess(setup.index(call), setup.index("device.initialize("))

    def test_content_hash_covers_the_translation_files(self):
        dashboard = (COMPONENT / "dashboard.py").read_text(encoding="utf-8")
        self.assertIn('FRONTEND_DIR / "translations"', dashboard)

    def test_frontend_is_an_optional_dependency(self):
        manifest = json.loads((COMPONENT / "manifest.json").read_text(encoding="utf-8"))
        loaded_first = set(manifest.get("after_dependencies", [])) | set(manifest["dependencies"])
        self.assertLessEqual({"frontend", "http"}, loaded_first)
