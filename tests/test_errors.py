"""Every refusal reaches the user in their language."""

import ast
import importlib
import json
import sys
import unittest
from pathlib import Path
from types import ModuleType
from unittest.mock import patch

from energylib_under_test.energylib_core.runtime import ControlError, PartialWrite
from energylib_under_test.energylib_core.transport.modbus_tcp import CannotConnect

COMPONENT = Path(__file__).parents[1] / "custom_components" / "energylib"


class HomeAssistantErrorDouble(Exception):
    def __init__(self, *args, translation_domain=None, translation_key=None):
        super().__init__(*args)
        self.translation_domain, self.translation_key = translation_domain, translation_key


def load_errors():
    modules = {n: ModuleType(n) for n in ("homeassistant", "homeassistant.exceptions")}
    modules["homeassistant.exceptions"].HomeAssistantError = HomeAssistantErrorDouble
    with patch.dict(sys.modules, modules):
        return importlib.import_module("energylib_under_test.errors")


def raised_texts(*names):
    """The literal texts given to these exceptions (or helpers) in the integration."""
    texts = set()
    for path in COMPONENT.rglob("*.py"):
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if (
                isinstance(node, ast.Call)
                and getattr(node.func, "id", None) in names
                and node.args
                and isinstance(node.args[0], ast.Constant)
            ):
                texts.add(node.args[0].value)
    return texts


class ErrorTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.errors = load_errors()

    def test_errors_carry_a_translation_and_keep_their_text(self):
        for err, key in (
            (ControlError("Stop remote control first"), "stop_remote_first"),
            (ControlError("Minimum SOC must not exceed backup SOC"), "soc_order"),
            (ControlError("Value outside limits"), "value_not_allowed"),
            (PartialWrite("Command failed; some parameters may have changed"), "not_confirmed"),
            (ValueError("Empty or unsupported cross-midnight period"), "plan_time"),
            (ValueError("Power outside device limits"), "value_not_allowed"),
            (CannotConnect("Modbus connection failed"), "no_answer"),
        ):
            with self.subTest(err=err):
                shown = self.errors.service_error(err)
                self.assertEqual(shown.translation_key, key)
                self.assertEqual(shown.translation_domain, "energylib")
                self.assertEqual(str(shown), str(err))

    def test_no_text_in_the_table_is_out_of_date(self):
        known = raised_texts("ControlError", "PartialWrite", "ValueError", "translated")
        # Built from the pairs in DeviceRuntime._check_soc_order.
        soc = {t for t in self.errors.MESSAGE_KEYS if "SOC must not exceed" in t}
        self.assertLessEqual(set(self.errors.MESSAGE_KEYS) - soc, known)
        self.assertLessEqual(raised_texts("translated"), set(self.errors.MESSAGE_KEYS))
        # Nothing reaches Home Assistant without a translation.
        self.assertEqual(raised_texts("HomeAssistantError"), set())

    def test_every_language_has_every_message(self):
        used = {
            *self.errors.MESSAGE_KEYS.values(),
            "not_confirmed",
            "value_not_allowed",
            "no_answer",
        }
        files = [COMPONENT / "strings.json", *(COMPONENT / "translations").glob("*.json")]
        self.assertEqual(len(files), 20)
        for path in files:
            with self.subTest(path=path.name):
                data = json.loads(path.read_text(encoding="utf-8"))
                self.assertEqual(set(data["exceptions"]), used)
                self.assertTrue(all(v["message"].strip() for v in data["exceptions"].values()))
                self.assertIn("reconfigure", data["config"]["step"])


if __name__ == "__main__":
    unittest.main()
