"""Shared HA device identity and default-disabled control behavior."""

from homeassistant.helpers.device_registry import DeviceInfo
from homeassistant.helpers.update_coordinator import CoordinatorEntity

from .const import DOMAIN
from .replace import default_name

# The word in front of the inverter's firmware version, by HA system language.
INVERTER_LABELS = {
    "zh": "逆变器",
    "de": "Wechselrichter",
    "nl": "Omvormer",
    "pl": "Falownik",
    "ja": "インバーター",
    "th": "อินเวอร์เตอร์",
    "ur": "انورٹر",
    "sv": "Växelriktare",
    "nb": "Vekselretter",
    "ko": "인버터",
}


class EnergyLibEntity(CoordinatorEntity):
    _attr_has_entity_name = True

    def __init__(self, coordinator, key):
        super().__init__(coordinator)
        self.key = key
        runtime = coordinator.device
        # Device registry fields are shared by all users, so use HA's system
        # language rather than a particular browser's locale.
        language = coordinator.hass.config.language.lower().split("-")[0]
        label = INVERTER_LABELS.get(language, "Inverter")
        self._attr_unique_id = f"{runtime.unique_id}_{key}"
        from .energylib_core.model.points import CHARGER_POINT_KEYS

        if key in CHARGER_POINT_KEYS:
            # The inverter's EV charger is its own device under the inverter.
            serial = getattr(runtime.profile, "charger_serial", None)
            self._attr_device_info = DeviceInfo(
                identifiers={(DOMAIN, f"{runtime.unique_id}_charger")},
                translation_key="charger" if serial else "charger_unnamed",
                translation_placeholders={"serial": serial[-4:]} if serial else None,
                serial_number=serial,
                via_device=(DOMAIN, runtime.unique_id),
            )
            return
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, runtime.unique_id)},
            name=default_name(coordinator.hass, runtime.identity.serial),
            manufacturer=runtime.profile.manufacturer,
            # Not every source reports a firmware version (AECC's local interface does not).
            sw_version=f"{label} {runtime.identity.arm_firmware_display}"
            if runtime.identity.arm_firmware_display
            else None,
        )


class EnergyLibControl(EnergyLibEntity):
    # These basic controls are created only after integration-wide opt-in.
    # Remote permission, drafts and action buttons have their own disabled defaults.
    _attr_entity_registry_enabled_default = True

    @property
    def available(self):
        runtime = self.coordinator.device
        return (
            super().available
            and runtime.allow_control
            and runtime.profile.controls_supported
            and runtime.controls.get(self.key) is not None
        )

    @property
    def control_value(self):
        return self.coordinator.device.controls.get(self.key)

    @property
    def extra_state_attributes(self):
        runtime = self.coordinator.device
        result = {"last_command": runtime.last_command}
        second = self.key + "_2"
        if second in runtime.controls:
            result["battery_2_value"] = runtime.controls[second]
            result["batteries_match"] = runtime.controls[second] == self.control_value
        return result


class EnergyLibAccessoryEntity(CoordinatorEntity):
    """A reading of a device the EMS manages (smart plug, water heater).

    Each accessory is its own device under the EMS, named by its kind and the
    last 4 characters of its serial number.
    """

    _attr_has_entity_name = True

    def __init__(self, coordinator, kind, serial, point):
        super().__init__(coordinator)
        runtime = coordinator.device
        self.kind, self.serial, self.point = kind, serial, point
        self._attr_unique_id = f"{runtime.unique_id}_{kind}_{serial}_{point.key}"
        self._attr_translation_key = point.key
        self._attr_entity_registry_enabled_default = point.enabled
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, f"{runtime.unique_id}_{kind}_{serial}")},
            translation_key=kind,
            translation_placeholders={"serial": serial[-4:]},
            serial_number=serial,
            via_device=(DOMAIN, runtime.unique_id),
        )

    @property
    def _item(self):
        return self.coordinator.device.accessories.get((self.kind, self.serial)) or {}

    @property
    def accessory_value(self):
        return (self._item.get("values") or {}).get(self.point.key)

    @property
    def available(self):
        return super().available and self.accessory_value is not None

    @property
    def extra_state_attributes(self):
        return self._item.get("attributes")


def accessory_points(coordinator, binary):
    """(kind, serial, point) for every accessory reading of this platform."""
    from .energylib_core.model.points import ACCESSORY_POINTS

    device = coordinator.device
    return [
        (kind, serial, point)
        for kind, serial in getattr(device, "accessory_list", list)()
        for point in ACCESSORY_POINTS.get(kind, ())
        if (point.kind == "power_state") == binary
    ]


def controls_for(coordinator, platform):
    from .energylib_core.model.points import CONTROLS

    device = coordinator.device
    if not device.allow_control or not device.profile.controls_supported:
        return []
    return [
        c
        for c in CONTROLS
        if c.platform == platform
        and c.key in device.profile.control_keys
        and c.key not in ("remote_power", "remote_control")
    ]
