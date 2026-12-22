"""Why a command was refused, in the user's language.

The device library raises errors with a fixed English text. Home Assistant shows
an exception in the user's language when it carries a translation key, so each text
maps to a key under "exceptions" in the translations. The English text stays as the
message for logs.
"""

from homeassistant.exceptions import HomeAssistantError

from .const import DOMAIN
from .energylib_core.runtime import ControlError, PartialWrite

MESSAGE_KEYS = {
    "Stop remote control first": "stop_remote_first",
    "Stop remote control before editing TOU": "stop_remote_first",
    "Stop the active task before restoring native entities": "stop_remote_first",
    "An unowned remote session must first be stopped": "stop_remote_first",
    "Leave TOU before starting remote control": "leave_tou_first",
    "Enable remote charge/discharge before starting a task": "remote_access_off",
    "Remote entities are loading; wait for Home Assistant to finish enabling them": (
        "remote_loading"
    ),
    "Remote exit is unconfirmed; access remains enabled": "not_confirmed",
    "The device did not accept the remote request": "remote_rejected",
    "Set a positive target power within device limits before starting": "power_required",
    "Minimum SOC must not exceed backup SOC": "soc_order",
    "Backup SOC must not exceed maximum SOC": "soc_order",
    "Battery 2 minimum SOC must not exceed backup SOC": "soc_order",
    "Battery 2 backup SOC must not exceed maximum SOC": "soc_order",
    "Choose an EMS mode before setting the export limit": "choose_mode_first",
    "Cannot safely restore current mode": "choose_mode_first",
    "Unsupported control": "not_supported",
    "Unsupported mode": "not_supported",
    "Device does not expose the TOU registers": "not_supported",
    "This inverter has no mode outside the periods": "not_supported",
    "This inverter runs its plan every day": "plan_every_day",
    "Control is not enabled for this verified profile": "control_off",
    "This device is read-only": "control_off",
    "Inverter power state not confirmed": "power_not_confirmed",
    "TOU partially written; mode is not automatically reactivated": "plan_not_confirmed",
    "TOU read-back mismatch": "plan_not_confirmed",
    "Empty or unsupported cross-midnight period": "plan_time",
    "24:00 and invalid times are not supported": "plan_time",
    "Use HH:MM": "plan_time",
    "Periods overlap": "plan_overlap",
    "Choose weekdays": "plan_weekdays",
    "Too many periods": "plan_too_many",
    "Select one loaded EnergyLIB device": "select_device",
    "Device identity does not match runtime": "select_device",
}


def error_key(err: Exception) -> str:
    """The translation key for an error of the device library."""
    if key := MESSAGE_KEYS.get(str(err)):
        return key
    if isinstance(err, PartialWrite):
        return "not_confirmed"  # The device may or may not have applied it.
    if isinstance(err, (ControlError, ValueError)):
        return "value_not_allowed"  # Refused before anything was written.
    return "no_answer"


def translated(message: str) -> HomeAssistantError:
    """An error raised by the integration itself; `message` must have a key."""
    return HomeAssistantError(
        message, translation_domain=DOMAIN, translation_key=MESSAGE_KEYS[message]
    )


def service_error(err: Exception) -> HomeAssistantError:
    """An error of the device library, as Home Assistant shows it."""
    return HomeAssistantError(str(err), translation_domain=DOMAIN, translation_key=error_key(err))
