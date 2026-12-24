"""Optional switch adapters, including local remote-operation permission."""

from homeassistant.components.switch import SwitchDeviceClass, SwitchEntity
from homeassistant.const import EntityCategory

from .energylib_core.model.points import ACCESSORY_POINTS
from .entity import EnergyLibAccessoryEntity, EnergyLibControl, EnergyLibEntity, controls_for

PARALLEL_UPDATES = 0


async def async_setup_entry(hass, entry, async_add_entities):
    c = entry.runtime_data
    async_add_entities(EnergyLibSwitch(c, d) for d in controls_for(c, "switch"))
    if (
        c.device.allow_control
        and c.device.profile.controls_supported
        and getattr(c.device.profile, "remote_supported", True)
    ):
        async_add_entities([EnergyLibRemoteAccess(c, "allow_remote_control")])
    if c.device.allow_control:
        async_add_entities(
            EnergyLibAccessorySwitch(c, kind, serial, point)
            for kind, serial in getattr(c.device, "accessory_switches", list)()
            for point in ACCESSORY_POINTS.get(kind, ())
            if point.kind == "power_state"
        )


class EnergyLibRemoteAccess(EnergyLibEntity, SwitchEntity):
    """Local permission, independent of the inverter's active control mode."""

    _attr_entity_category = EntityCategory.CONFIG
    _attr_entity_registry_enabled_default = False
    _attr_translation_key = "allow_remote_control"
    _attr_icon = "mdi:battery-lock"

    @property
    def available(self):
        return (
            self.coordinator.device.allow_control
            and self.coordinator.device.profile.controls_supported
        )

    @property
    def is_on(self):
        return self.coordinator.remote_enabled

    async def async_turn_on(self, **kwargs):
        await self.coordinator.async_set_remote_enabled(True)

    async def async_turn_off(self, **kwargs):
        await self.coordinator.async_set_remote_enabled(False)


class EnergyLibSwitch(EnergyLibControl, SwitchEntity):
    _attr_entity_category = EntityCategory.CONFIG

    def __init__(self, coordinator, definition):
        super().__init__(coordinator, definition.key)
        self._attr_translation_key = definition.key
        if definition.key in ("inverter_power", "ev_charger_on"):
            self._attr_icon = (
                "mdi:power" if definition.key == "inverter_power" else "mdi:ev-station"
            )
            # A main control, not a setting: HomeKit bridges then include it
            # with the switch domain instead of by entity ID.
            self._attr_entity_category = None
        if definition.advanced:
            self._attr_entity_registry_enabled_default = False

    @property
    def is_on(self):
        return bool(self.control_value)

    async def async_turn_on(self, **kwargs):
        await self.coordinator.async_command(self.key, True)

    async def async_turn_off(self, **kwargs):
        await self.coordinator.async_command(self.key, False)


class EnergyLibAccessorySwitch(EnergyLibAccessoryEntity, SwitchEntity):
    """Switch an EMS-managed smart plug or water heater on or off."""

    def __init__(self, coordinator, kind, serial, point):
        super().__init__(coordinator, kind, serial, point)
        self._attr_unique_id = f"{coordinator.device.unique_id}_{kind}_{serial}_{kind}_switch"
        self._attr_translation_key = f"{kind}_switch"
        self._attr_device_class = (
            SwitchDeviceClass.OUTLET if kind == "plug" else SwitchDeviceClass.SWITCH
        )

    @property
    def available(self):
        return super().available and self.coordinator.device.allow_control

    @property
    def is_on(self):
        return bool(self.accessory_value)

    async def async_turn_on(self, **kwargs):
        await self.coordinator.async_command(
            "accessory_switch", True, kind=self.kind, serial=self.serial
        )

    async def async_turn_off(self, **kwargs):
        await self.coordinator.async_command(
            "accessory_switch", False, kind=self.kind, serial=self.serial
        )
