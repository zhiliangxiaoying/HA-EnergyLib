// EnergyLIB dashboard strategy: builds the EnergyLIB page from the user's own devices.
// Served by the integration at /energylib_static/; users add it from
// Settings > Dashboards > Add dashboard > EnergyLIB, or with
//   strategy:
//     type: custom:energylib
// Entities are found by device and translation key, never by entity ID, so
// renamed entities keep working. Controls appear only when they are enabled.

// The integration loads this file with ?v=<hash of this file and its translations>;
// the translation files reuse it so browsers fetch new text after an update.
const VERSION = new URL(import.meta.url).searchParams.get("v") || "dev";

// Custom grid-direction icons: export (→塔) vs import (←塔) have opposite arrows
// on the left of the tower so feed-in and grid-purchase are unambiguous at a glance.
const TOWER_RIGHT = "M11.39 5.45L9.61 4.55L10.87 2H19.34L20.61 4.55L18.83 5.44L18.11 4H12.11L11.39 5.45M21.73 8H17.2L16.41 5H13.81L13 8H8.5L7.21 10.55L9 11.44L9.73 10H20.5L21.21 11.45L23 10.56L21.73 8M20.88 22H18.81L18.57 21.1L15.11 15.9L11.64 21.1L11.41 22H9.34L12.23 11H14.3L13.94 12.35L15.11 14.1L16.27 12.35L15.92 11H18L20.88 22M14.5 15L13.61 13.65L12.43 18.13L14.5 15M17.79 18.12L16.61 13.64L15.71 15L17.79 18.12";
const ENERGYLIB_ICONS = {
  "grid-export": { path: `${TOWER_RIGHT}M9 16L5 12V15H1V17H5V20L9 16Z` },
  "grid-import": { path: `${TOWER_RIGHT}M1 16L5 12V15H9V17H5V20L1 16Z` },
};
if (typeof window !== "undefined") {
  window.customIcons = window.customIcons || {};
  window.customIcons.energylib = {
    getIcon: async (name) => ENERGYLIB_ICONS[name],
    getIconList: async () => Object.keys(ENERGYLIB_ICONS).map((name) => ({ name })),
  };
}

// Every visible string lives in translations/<language>.json. A missing key falls back to English; a language without a file
// shows English. Traditional Chinese (zh-Hant, zh-HK, zh-TW) has its own file;
// other Chinese uses Simplified. The 15 languages of the gateway (11-17) and Swedish,
// Norwegian, Danish and Korean (12-22).
const LANGUAGES = ["en", "zh-Hans", "zh-Hant", "de", "nl", "pl", "ja", "th", "fr", "es", "it", "ru", "vi", "ar", "ur", "sv", "nb", "da", "ko"];
// Only English and the user's language are downloaded. A file that cannot be read leaves
// the page in English instead of stopping it; it is asked for again a minute later.
const TRANSLATIONS = {};
const RETRY_MS = 60000;
const loading = {}, failedAt = {};

function loadLanguage(lang) {
  if (TRANSLATIONS[lang] || Date.now() - failedAt[lang] < RETRY_MS) return Promise.resolve();
  // Browsers may remember a failed import, so a later try needs its own address.
  const retry = failedAt[lang] ? `&retry=${Date.now()}` : "";
  const url = new URL(`./translations/${lang}.json?v=${encodeURIComponent(VERSION)}${retry}`, import.meta.url);
  loading[lang] ??= import(url.href, { with: { type: "json" } })
    .then((file) => { TRANSLATIONS[lang] = file.default; })
    .catch((error) => { failedAt[lang] = Date.now(); console.warn(`EnergyLIB: ${lang} text not loaded`, error); })
    .finally(() => { delete loading[lang]; });
  return loading[lang];
}

function language(hass) {
  const lang = hass?.locale?.language || hass?.language || "en";
  if (LANGUAGES.includes(lang)) return lang;
  if (lang.startsWith("zh")) return /hant|-tw|-hk|-mo/i.test(lang) ? "zh-Hant" : "zh-Hans";
  const base = lang.split("-")[0];
  if (base === "no" || base === "nn") return "nb"; // Norwegian has one file
  return LANGUAGES.includes(base) ? base : "en";
}

// English until the user's language has arrived; the next state change draws it.
function translate(hass, section) {
  const lang = language(hass);
  if (!TRANSLATIONS[lang]) loadLanguage(lang);
  return { ...TRANSLATIONS.en?.[section], ...TRANSLATIONS[lang]?.[section] };
}

// This file runs before the first card has a hass: the language Home Assistant shows, as
// far as it is known here. The dashboard strategy waits for the right one in any case.
function likelyLanguage() {
  let chosen = null;
  try { chosen = JSON.parse(localStorage.getItem("selectedLanguage")); } catch (e) { /* no storage */ }
  const shown = globalThis.document?.querySelector?.("home-assistant")?.hass;
  return language(shown?.language ? shown : { language: chosen || globalThis.navigator?.language });
}
await Promise.all([...new Set(["en", likelyLanguage()])].map(loadLanguage));

// Why a command failed, in the user's language: the integration's errors carry a
// translation key, whose words the backend has under "exceptions". Anything else keeps
// its own message.
async function errorText(hass, error) {
  const { translation_domain: domain, translation_key: key, translation_placeholders: values } = error || {};
  if (domain && key && hass?.loadBackendTranslation) {
    try {
      const localize = await hass.loadBackendTranslation("exceptions", domain);
      const text = localize(`component.${domain}.exceptions.${key}.message`, values);
      if (text) return text;
    } catch (e) { /* not loaded: the message as it came */ }
  }
  return error?.message || String(error);
}

const fillText = (text, values) => String(text || "").replace(/\{(\w+)\}/g, (all, k) => (values[k] !== undefined ? String(values[k]) : all));

// The phone's back button closes what is open over the page instead of leaving it.
// Returns a function for every other way of closing: it takes the extra history entry
// back, unless another page or dialog follows at once (stay = false).
function closeOnBack(close) {
  if (typeof history === "undefined" || !history.pushState) return () => {};
  let open = true;
  const stop = () => {
    open = false;
    window.removeEventListener("popstate", left);
    window.removeEventListener("location-changed", left);
  };
  const left = () => { if (open) { stop(); close(); } };
  history.pushState({ ...history.state, energylibSheet: true }, "");
  window.addEventListener("popstate", left);
  window.addEventListener("location-changed", left);
  return (stay = true) => {
    if (!open) return;
    stop();
    if (stay && history.state?.energylibSheet) history.back();
  };
}

// Map "domain.translation_key" -> entity_id for one device.
function deviceEntities(hass, deviceId) {
  const found = {};
  for (const e of Object.values(hass.entities)) {
    if (e.platform !== "energylib" || e.device_id !== deviceId || !e.translation_key) continue;
    found[`${e.entity_id.split(".")[0]}.${e.translation_key}`] = e.entity_id;
  }
  return found;
}

// No live reading at all, the offline banner's rule. Unknown without states.
function deviceOffline(hass, device) {
  const ent = deviceEntities(hass, device.id);
  const ids = ["solar_power", "load_power", "battery_power", "grid_power", "running_state"].map((k) => ent[`sensor.${k}`]).filter(Boolean);
  return Boolean(hass.states) && ids.length > 0 && ids.every((id) => (hass.states[id]?.state ?? "unavailable") === "unavailable");
}

// The battery's power now in kW (discharging positive), next to a forced charge or
// discharge. It is the power sensor's reading: as an attribute of the task it made
// Home Assistant record the task again with every change of power.
function batteryPowerKw(hass, taskEntity) {
  const device = hass.entities?.[taskEntity]?.device_id;
  const watts = device ? stateWatts(hass, deviceEntities(hass, device)["sensor.battery_power"]) : null;
  return watts === null ? null : watts / 1000;
}

// The first page is the one that opens: inverters online first, then by name.
function energyLibDevices(hass) {
  const ids = new Set(
    Object.values(hass.entities)
      .filter((e) => e.platform === "energylib" && e.device_id)
      .map((e) => e.device_id)
  );
  return [...ids]
    .map((id) => hass.devices[id])
    // Devices an EMS manages (smart plugs, water heaters) sit under it: no page of their own.
    .filter((device) => device && !device.via_device_id)
    .map((device) => ({ device, offline: deviceOffline(hass, device), name: device.name_by_user || device.name || "" }))
    .sort((a, b) => a.offline - b.offline || a.name.localeCompare(b.name))
    .map((item) => item.device);
}

// Pages only on phones and touch tablets (user decision 2026-11-19): a phone-width
// screen, or a touch screen narrower than 1366 px (three columns need about
// 1100 px beside HA's sidebar). A browser with a mouse keeps the columns at any
// width from 768 px, a narrow window included. The two lists are complements.
const NARROW = { condition: "screen", media_query: "(max-width: 767px), (max-width: 1365px) and (pointer: coarse)" };
const WIDE = { condition: "screen", media_query: "(min-width: 1366px), (min-width: 768px) and (pointer: fine)" };

// Whether HA's Energy page uses any of these statistics (its settings, or null).
function energyUses(prefs, ids) {
  const used = new Set((prefs?.energy_sources || []).flatMap((source) => [
    source.stat_energy_from, source.stat_energy_to,
    ...(source.flow_from || []).map((f) => f.stat_energy_from), ...(source.flow_to || []).map((f) => f.stat_energy_to),
  ]));
  return ids.some((id) => used.has(id));
}

// Node drill-down groups for solar, grid, battery and load sheets.
function buildHouseDetails(hass, device, t = translate(hass, "dashboard")) {
  const ent = deviceEntities(hass, device.id);
  const s = (key) => ent[`sensor.${key}`];
  const rows = (keys) => keys.map(([raw, icon]) => {
    const entity = raw.includes(".") ? ent[raw] : s(raw);
    const key = raw.includes(".") ? raw.split(".", 2)[1] : raw;
    return entity && { entity, icon, key };
  }).filter(Boolean);
  const detailOf = (title, icon, groups, hint) => {
    const list = groups.map(([sub, keys]) => ({ title: sub, rows: rows(keys) })).filter((g) => g.rows.length);
    return list.reduce((n, g) => n + g.rows.length, 0) > 1 ? { title, icon, groups: list, hint } : undefined;
  };
  return {
    solar: detailOf(t.solar, "mdi:solar-power-variant", [
      ["", [["solar_power", "mdi:solar-power-variant"], ["solar_energy", "mdi:counter"], ["inverter_temperature", "mdi:thermometer"]]],
      [t.detailStrings, ["pv1_power", "pv2_power", "pv3_power", "pv4_power"].map((k) => [k, "mdi:solar-panel"])],
    ], t.detailMore),
    grid: detailOf(t.grid, "mdi:transmission-tower", [
      ["", [["grid_power", "mdi:transmission-tower"], ["binary_sensor.meter_online", "mdi:meter-electric-outline"]]],
      [t.detailPhases, [["grid_voltage_a", "mdi:sine-wave"], ["grid_voltage_b", "mdi:sine-wave"], ["grid_voltage_c", "mdi:sine-wave"],
        ["grid_current_a", "mdi:current-ac"], ["grid_current_b", "mdi:current-ac"], ["grid_current_c", "mdi:current-ac"],
        ["grid_frequency", "mdi:sine-wave"]]],
      [t.detailEnergy, [["grid_import_energy", "energylib:grid-import"], ["grid_export_energy", "energylib:grid-export"]]],
    ], t.detailMore),
    battery: detailOf(t.batteryShort, "mdi:home-battery", [
      ["", [["battery_total_soc", "mdi:battery"], ["battery_power", "mdi:battery-charging"], ["battery_remaining_energy", "mdi:battery-high"],
        ["battery_capacity", "mdi:battery-check-outline"], ["battery_soh", "mdi:battery-heart-variant"]]],
      [t.detailPack, [["battery_voltage", "mdi:flash-triangle-outline"], ["battery_current", "mdi:current-dc"]]],
      [t.detailCells, [["battery_cell_voltage_max", "mdi:arrow-up-bold-outline"], ["battery_cell_voltage_min", "mdi:arrow-down-bold-outline"],
        ["battery_cell_temperature_max", "mdi:thermometer-high"], ["battery_cell_temperature_min", "mdi:thermometer-low"]]],
    ], t.detailMore),
    load: detailOf(t.load, "mdi:home-lightning-bolt-outline", [
      ["", [["load_power", "mdi:home-lightning-bolt-outline"], ["backup_load_power", "mdi:power-plug-battery-outline"], ["load_energy", "mdi:counter"]]],
    ], t.detailMore),
    inverter: detailOf(t.deviceInfo, "mdi:current-ac", [
      ["", [["running_state", "mdi:state-machine"], ["work_mode", "mdi:cog-transfer"], ["switch.inverter_power", "mdi:power"],
        ["inverter_temperature", "mdi:thermometer"], ["alarm_status", "mdi:alert-circle-outline"]]],
    ], t.detailMore),
  };
}

function buildView(hass, device, t, multiple, energyPrefs = null) {
  const ent = deviceEntities(hass, device.id);
  const s = (key) => ent[`sensor.${key}`];
  const name = (id) => hass.entities[id]?.name || undefined;
  const has = (...ids) => ids.every(Boolean);
  const heading = (text, icon, style = "title") => ({ type: "heading", heading: text, icon, heading_style: style });
  const tile = (entity, icon, color, extra = {}) =>
    entity && { type: "tile", entity, name: name(entity), icon, color, vertical: false, features_position: "bottom", ...extra };
  const stat = (entity, label, icon) =>
    entity && {
      type: "statistic",
      entity,
      name: label,
      icon,
      period: { calendar: { period: "day" } },
      stat_type: "change",
      grid_options: { columns: 6 },
    };
  const compact = (cards) => cards.filter(Boolean);
  // A heading and the cards under it, or nothing when none of the cards exist
  // (a source without energy counters, alarms or controls).
  const titled = (head, cards) => (cards.some(Boolean) ? [head, ...compact(cards)] : []);
  // A device reporting "battery disconnected" has no battery to chart. The
  // strategy is built when the page opens; the today card follows live.
  const noBattery = hass.states?.[s("alarm_status")]?.attributes?.battery_disconnected === true;
  const power = ["solar_power", "load_power", "battery_power", "grid_power"].map(s);

  // What a tap on a part of the house shows (12-04): its readings in a sheet. A part
  // with only its power reading opens HA's dialog of that reading instead.
  const houseDetails = buildHouseDetails(hass, device, t);

  // EV chargers are their own devices under this one (one for the inverter's charger,
  // one per charger an EMS manages): state and power on the live page, settings with
  // the controls. Advanced settings appear once enabled.
  const chargers = Object.values(hass.devices || {})
    .filter((d) => d.via_device_id === device.id)
    .map((d) => ({ ...deviceEntities(hass, d.id), title: d.name_by_user || d.name }))
    .filter((e) => e["sensor.ev_charger_status"] || e["sensor.ev_charge_power"]);
  const evPowerEntities = chargers.map((ev) => ev["sensor.ev_charge_power"]).filter(Boolean);
  const evStatusEntities = chargers.map((ev) => ev["sensor.ev_charger_status"]).filter(Boolean);
  if (chargers.length) {
    const evGroups = chargers.map((ev) => ({
      title: chargers.length > 1 ? ev.title : "",
      rows: [
        ["sensor.ev_charger_status", "mdi:ev-plug-type2", "ev_charger_status"],
        ["sensor.ev_charge_power", "mdi:ev-station", "ev_charge_power"],
        ["sensor.ev_session_energy", "mdi:battery-charging", "ev_session_energy"],
        ["sensor.ev_charger_energy", "mdi:counter", "ev_charger_energy"],
      ].map(([k, icon, key]) => ev[k] && { entity: ev[k], icon, key }).filter(Boolean),
    })).filter((g) => g.rows.length);
    if (evGroups.length) houseDetails.ev = { title: t.evCharger, icon: "mdi:ev-station", groups: evGroups, hint: t.detailMore };
  }

  // Live flow: the built-in house card. It shows a notice while a power value is missing.
  const flowCards = [heading(t.flow, "mdi:transit-connection-variant")];
  if (has(...power)) {
    const [solar, load, battery, grid] = power;
    flowCards.push({
      type: "custom:energylib-house-flow",
      solar_entity: solar,
      load_entity: load,
      battery_entity: battery,
      grid_entity: grid,
      soc_entity: s("battery_total_soc"),
      running_entity: s("running_state"),
      // The EMS mode beside the running state (11-23: from the today card, now gone); a tap opens the selector.
      mode_entity: s("work_mode"), mode_select_entity: ent["select.home_mode"],
      alarm_entity: s("alarm_status"),
      ...(ent["switch.inverter_power"] ? { switch_entity: ent["switch.inverter_power"] } : {}),
      ...(ent["number.backup_soc"] ? { backup_soc_entity: ent["number.backup_soc"] } : {}),
      ...(ent["number.min_soc"] ? { min_soc_entity: ent["number.min_soc"] } : {}),
      ...(ent["number.export_limit"] ? { export_limit_entity: ent["number.export_limit"] } : {}),
      ...(ent["switch.export_limit_enable"] ? { export_limit_enable_entity: ent["switch.export_limit_enable"] } : {}),
      ...(ent["binary_sensor.battery_heating"] || s("battery_heating")
        ? { battery_heating_entity: ent["binary_sensor.battery_heating"] || s("battery_heating") } : {}),
      ...(s("battery_cell_temperature_min") ? { battery_temp_min_entity: s("battery_cell_temperature_min") } : {}),
      ...(evPowerEntities.length ? { ev_power_entities: evPowerEntities } : {}),
      ...(evStatusEntities.length ? { ev_status_entities: evStatusEntities } : {}),
      details: houseDetails, device_name: device.name_by_user || device.name,
      device_path: `/config/devices/device/${device.id}`,
      text: {
        solar: t.solar, grid: t.grid, load: t.load, batteryShort: t.batteryShort, evCharger: t.evCharger,
        importing: t.importing, exporting: t.exporting, charging: t.charging, discharging: t.discharging, heating: t.heating,
        gridMissing: t.gridMissing, batteryMissing: t.batteryMissing, offGrid: t.offGrid,
        negativeLoad: t.negativeLoad, unavailable: t.flowMissing, standby: t.standby, aria: t.houseAria, toDiagram: t.toDiagram, toHouse: t.toHouse,
        segKind: t.segKind, segReason: t.segReason,
      },
    });
  }
  // The house shows every live reading, the running state and the battery; the
  // tiles are only for a device without all four power readings.
  if (!has(...power)) flowCards.push(
    ...compact([
      tile(s("running_state"), "mdi:power-plug", "green", { grid_options: { columns: 6 } }),
      tile(s("battery_total_soc"), "mdi:battery", "green", { name: t.soc, grid_options: { columns: 6 } }),
      tile(power[0], "mdi:solar-power", "amber", { grid_options: { columns: 6 } }),
      tile(power[1], "mdi:home-lightning-bolt", "blue", { grid_options: { columns: 6 } }),
      tile(power[2], "mdi:battery-charging", "green", { grid_options: { columns: 6 } }),
      tile(power[3], "mdi:transmission-tower", "purple", { grid_options: { columns: 6 } }),
    ])
  );

  // While every reading is unavailable, one banner on top says so.
  const banner = {
    type: "custom:energylib-offline",
    entities: compact([...power, s("running_state")]),
    text: { title: t.offlineTitle, since: t.offlineSince, long: t.offlineLong, help: t.offlineHelp },
  };
  // Today in one card: use, its rough sources, battery and grid in and out, PV.
  const today = s("load_energy") && {
    type: "custom:energylib-today",
    load_entity: s("load_energy"), solar_entity: s("solar_energy"),
    import_entity: s("grid_import_energy"), export_entity: s("grid_export_energy"),
    charge_entity: s("battery_charge_energy"), discharge_entity: s("battery_discharge_energy"),
    alarm_entity: s("alarm_status"),
    // The current mode (the sensor also names read-only modes); a tap opens the selector.
    mode_entity: s("work_mode"), mode_select_entity: ent["select.home_mode"],
    text: {
      todayUse: t.todayUse, sourceNote: t.sourceNote, charge: t.charge, discharge: t.discharge,
      importing: t.importing, exporting: t.exporting, todaySolar: t.todaySolar, selfUse: t.selfUse,
    },
  };

  // Today's battery charge and discharge are in the today card; without it
  // (no load counter) the two statistics stay at the top of the middle column.
  const batteryCards = today ? [] : titled(heading(t.battery, "mdi:home-battery"), [
    stat(s("battery_charge_energy"), t.todayCharge, "mdi:battery-arrow-up"),
    stat(s("battery_discharge_energy"), t.todayDischarge, "mdi:battery-arrow-down"),
  ]);

  // The controls are Home Assistant's own tiles (user decision 2026-11-19: one
  // design for every device). With the EMS selector the mode card replaces the
  // native selector tile; the settings stay tiles either way.
  // The SOC limits on one bar (12-04) instead of a slider each, when the device has
  // both the cut-off and the backup SOC; the highest SOC joins once enabled.
  const range = ent["number.min_soc"] && ent["number.backup_soc"] && {
    type: "custom:energylib-battery-range",
    min_entity: ent["number.min_soc"], backup_entity: ent["number.backup_soc"], max_entity: ent["number.max_soc"],
    soc_entity: s("battery_total_soc"),
    ...(s("work_mode") ? { mode_entity: s("work_mode") } : {}),
  };
  const tileControls = (skip = []) => [
    // Power on/off first. It has no toggle feature: tapping the icon asks for confirmation first.
    ["switch.inverter_power", "mdi:power", "green", []],
    // The one EMS selector: options are words in HA's language (also for Apple Home).
    ["select.home_mode", "mdi:cog-transfer", "light-blue", [{ type: "select-options" }]],
    ["number.backup_soc", "mdi:battery-lock", "cyan", [{ type: "numeric-input", style: "slider" }]],
    ["number.min_soc", "mdi:battery-low", "orange", [{ type: "numeric-input", style: "slider" }]],
    // The export limit's switch, then its power beside it: a pair (12-04).
    // Custom grid icons: energylib:grid-export = →塔 (export/feed-in),
    // energylib:grid-import = ←塔 (import/purchase).
    ["switch.export_limit_enable", "mdi:transmission-tower-off", "blue", [{ type: "toggle" }]],
    ["number.export_limit", "energylib:grid-export", "blue", [{ type: "custom:energylib-number-input" }]],
    ["switch.grid_charge", "mdi:battery-charging-wireless", "purple", [{ type: "toggle" }]],
    // Grid purchase limit sits beside grid charging (0 kW = unlimited).
    ["number.grid_import_limit", "energylib:grid-import", "deep-orange", [{ type: "custom:energylib-number-input", zero_label: t.importUnlimited }]],
    // Advanced battery limits start disabled; they appear once enabled on the device page.
    ["number.max_soc", "mdi:battery-arrow-up", "indigo", [{ type: "numeric-input", style: "slider" }]],
    ["number.max_charge_current", "mdi:current-dc", "light-green", [{ type: "numeric-input", style: "slider" }]],
    ["number.max_discharge_current", "mdi:current-dc", "deep-orange", [{ type: "numeric-input", style: "slider" }]],
  ].filter(([key]) => !skip.includes(key)).flatMap(([key, icon, color, features]) => {
    // Settings are half width, so two sit side by side on the phone pages as in a
    // section on the web (the mode selector stays full width).
    if (range && key === "number.backup_soc") return [range];
    if (range && ["number.min_soc", "number.max_soc"].includes(key)) return [];
    const card = tile(ent[key], icon, color, key === "switch.inverter_power"
      ? { icon_tap_action: { action: "toggle", confirmation: { text: t.powerConfirm } } }
      : { features, ...(key === "select.home_mode" ? {} : { grid_options: { columns: 6 } }) });
    if (!card) return [];
    const limitOn = ent["switch.export_limit_enable"];
    if (key === "number.export_limit" && limitOn) {
      // The power and its switch are two settings on the device (the power is written
      // alone). Say on the power what it does now (12-04, user): with the limit off it
      // has no effect (grey, still adjustable, kept for later); on at 0 kW nothing is
      // sold to the grid, which reads as "no limit" otherwise.
      const zero = ["0", "0.0"];
      return [
        { ...card, visibility: [{ condition: "state", entity: limitOn, state_not: ["off"] },
          { condition: "state", entity: card.entity, state_not: zero }] },
        { ...card, name: t.exportLimitIdle, color: "grey",
          visibility: [{ condition: "state", entity: limitOn, state: ["off"] }] },
        { ...card, name: t.exportNoFeed, color: "orange",
          visibility: [{ condition: "state", entity: limitOn, state_not: ["off"] },
            { condition: "state", entity: card.entity, state: zero }] },
      ];
    }
    if (key === "number.grid_import_limit") {
      // 0 kW disables grid-purchase limiting (not "zero import"); show grey "off" state.
      const zero = ["0", "0.0"];
      return [
        { ...card, visibility: [{ condition: "state", entity: card.entity, state_not: zero }] },
        { ...card, name: t.importLimitIdle, color: "grey",
          visibility: [{ condition: "state", entity: card.entity, state: zero }] },
      ];
    }
    if (key !== "select.home_mode" || !s("work_mode")) return [card];
    // Read-only modes are not selectable options. Display the authoritative
    // sensor while one is active instead of an "unknown" native selector.
    const readOnlyModes = ["dynamic_tariff", "remote", "voltage_regulation"];
    return [
      { type: "conditional", conditions: [{ condition: "state", entity: s("work_mode"), state_not: readOnlyModes }], card },
      { type: "conditional", conditions: [{ condition: "state", entity: s("work_mode"), state: readOnlyModes }], card: tile(s("work_mode"), icon, color) },
    ];
  });
  // The same order on every device: the power switch (it asks first), the mode
  // card (a tap writes), then the settings. Whether the inverter runs at all comes
  // before how it runs. A device with controls but no EMS mode yet (a local-interface device with a
  // register inverter) keeps the mode card's place, marked pending.
  const hasControls = ["switch.inverter_power", "number.min_soc", "number.backup_soc", "switch.grid_charge"].some((id) => ent[id]);
  const modeCard = ent["select.home_mode"] && s("work_mode")
    ? { type: "custom:energylib-mode", device_id: device.id, mode_entity: s("work_mode"), select_entity: ent["select.home_mode"] }
    : hasControls && !s("work_mode") && !ent["select.home_mode"] && { type: "custom:energylib-mode", device_id: device.id, pending: true };
  // Power on/off is a control: first, above the mode (12-04, user; it was under
  // "Maintenance" for a while). Separate state (left) and explicit action button
  // with inline confirmation (right) so on/off state is never misread as a button.
  const powerTile = ent["switch.inverter_power"]
    ? { type: "custom:energylib-power", entity: ent["switch.inverter_power"], grid_options: { columns: 12 } }
    : null;
  const controlCards = modeCard
    ? compact([powerTile, modeCard, ...tileControls(["switch.inverter_power", "select.home_mode"])])
    : compact([powerTile, ...tileControls(["switch.inverter_power"])]);
  // With more than one charger, each one's tiles sit under its own name.
  const byCharger = (ev) => (chargers.length > 1 ? [heading(ev.title, "mdi:ev-station", "subtitle")] : []);
  const evControlCards = titled(heading(t.evCharger, "mdi:ev-station"), chargers.flatMap((ev) => {
    const tiles = compact([
      ["switch.ev_charger_on", "mdi:ev-station", "green", [{ type: "toggle" }]],
      ["number.ev_charge_current", "mdi:current-ac", "light-green", [{ type: "numeric-input", style: "slider" }]],
      ["select.ev_charge_mode", "mdi:car-electric", "indigo", [{ type: "select-options" }]],
      ["switch.ev_green_priority", "mdi:leaf", "green", [{ type: "toggle" }]],
      ["switch.ev_plug_and_charge", "mdi:power-plug", "teal", [{ type: "toggle" }]],
      ["switch.ev_battery_charging", "mdi:home-battery", "cyan", [{ type: "toggle" }]],
      ["number.ev_grid_max_power", "energylib:grid-import", "purple", [{ type: "custom:energylib-number-input" }]],
    ].map(([key, icon, color, features]) => tile(ev[key], icon, color,
      { features, ...(key === "select.ev_charge_mode" ? {} : { grid_options: { columns: 6 } }) })));
    // A charger without settings (an EMS's charger is read only) adds nothing here.
    return tiles.length ? [...byCharger(ev), ...tiles] : [];
  }));
  const link = (name, icon, path) => ({ name, icon, path });
  // Day / week / month / year history comes only from HA's Energy page (one way,
  // user decision 2026-11-19): when it is set up with this inverter's counters, its
  // own cards (date selector with paging, usage by source, self-sufficiency and
  // solar self-use, the energy flow). Otherwise none, and for an admin a pointer
  // to set the page up.
  const energyIds = compact(["solar_energy", "grid_import_energy", "grid_export_energy", "battery_charge_energy", "battery_discharge_energy"].map(s));
  const usesEnergy = energyUses(energyPrefs, energyIds);
  const energySetup = !usesEnergy && hass.user?.is_admin && energyIds.length > 0
    && { type: "custom:energylib-links", links: [link(t.energySetup, "mdi:chart-bar", "/config/energy")] };
  // Manual charge / discharge: one line in the column, the operation in a sheet (12-04).
  const dispatch = s("remote_status") && {
    type: "custom:energylib-dispatch-entry", device_id: device.id,
    power_entity: ent["number.remote_target_power"], duration_entity: ent["number.remote_duration"],
    status_entity: s("remote_status"),
    control_status_entity: s("work_mode"),
    // State from the sensor (fixed keys); leaving TOU uses energylib.set_ems_mode.
    work_mode_entity: s("work_mode"),
    ems_entity: ent["select.home_mode"],
  };
  // The running status in one block right under the house (12-04, user: health, alarms
  // and records belong together; at the column's foot it took three screens to reach):
  // the health check; the alarm details only while there is something to say (any
  // state but "normal"); then the alarm records in a sheet and the device page. The
  // log of changes stays with the controls (user: you see what a change did).
  const health = { type: "custom:energylib-health", link_entities: compact([...power, s("running_state")]),
    alarm_entity: s("alarm_status"), meter_entity: ent["binary_sensor.meter_online"], running_entity: s("running_state") };
  // The current alarm's card, shown only while there is one.
  const alarmNow = s("alarm_status") && { type: "custom:energylib-alarms", entity: s("alarm_status"),
    visibility: [{ condition: "state", entity: s("alarm_status"), state_not: ["normal"] }] };
  // Past alarms (in a sheet) and the device page, always there.
  const statusLinks = { type: "custom:energylib-links", links: compact([
    // Hidden while the alarm card shows (12-04, user: two alarms in Maintenance); that card
    // has the past alarms too.
    s("alarm_status") && { name: t.alarmRecords, icon: "mdi:alert-circle-outline", sheet: "alarms", entity: s("alarm_status"), only_normal: true },
    link(t.deviceInfo, "mdi:devices", `/config/devices/device/${device.id}`),
  ]) };
  // Power cuts in the days HA keeps (12-04), from the running state's history.
  const outages = s("running_state") && { type: "custom:energylib-outages", entity: s("running_state") };
  const controlSection = compact([
    controlCards.some(Boolean) ? heading(t.controls, "mdi:tune") : tile(s("work_mode"), "mdi:cog-transfer", "indigo"),
    ...controlCards,
  ]);

  const dailyCards = titled(heading(t.today, "mdi:calendar-today"), [
    ...(today ? [today] : [
      stat(s("solar_energy"), t.todaySolar, "mdi:solar-power"),
      stat(s("grid_import_energy"), t.todayImport, "energylib:grid-import"),
      stat(s("grid_export_energy"), t.todayExport, "energylib:grid-export"),
    ]),
  ]);
  const historyCards = titled(heading(t.totals, "mdi:chart-box", "subtitle"), [
    ...[
      ["solar_energy", "mdi:solar-power", "amber"],
      ["load_energy", "mdi:home-lightning-bolt", "blue"],
      ["grid_import_energy", "energylib:grid-import", "purple"],
      ["grid_export_energy", "energylib:grid-export", "cyan"],
      ["battery_charge_energy", "mdi:battery-arrow-up", "green"],
      ["battery_discharge_energy", "mdi:battery-arrow-down", "teal"],
    ].map(([key, icon, color]) => tile(s(key), icon, color, { grid_options: { columns: 6 } })),
    ...chargers.flatMap((ev) => [
      tile(ev["sensor.ev_session_energy"], "mdi:battery-charging", "green", { grid_options: { columns: 6 } }),
      tile(ev["sensor.ev_charger_energy"], "mdi:ev-station", "green", { grid_options: { columns: 6 } }),
    ]),
  ]);
  const hasEnergyCounters = ["solar_energy", "load_energy", "grid_import_energy", "grid_export_energy"].some(s);
  const sankey = has(...power) && {
      type: "custom:energylib-sankey",
      solar_entity: power[0], load_entity: power[1],
      battery_entity: power[2], grid_entity: power[3],
      running_entity: s("running_state"), alarm_entity: s("alarm_status"),
      ...(hasEnergyCounters ? { energy_only: true } : {}),
      ...(s("solar_energy") ? { solar_energy_entity: s("solar_energy") } : {}),
      ...(s("load_energy") ? { load_energy_entity: s("load_energy") } : {}),
      ...(s("battery_charge_energy") ? { charge_energy_entity: s("battery_charge_energy") } : {}),
      ...(s("battery_discharge_energy") ? { discharge_energy_entity: s("battery_discharge_energy") } : {}),
      ...(s("grid_import_energy") ? { import_energy_entity: s("grid_import_energy") } : {}),
      ...(s("grid_export_energy") ? { export_energy_entity: s("grid_export_energy") } : {}),
    };
  const powerChart = has(...power) && {
      type: "history-graph",
      title: t.powerTrend,
      hours_to_show: 24,
      grid_options: { columns: "full" },
      entities: [
        { entity: power[0], name: t.solar },
        { entity: power[1], name: t.load },
        { entity: power[2], name: t.batteryShort },
        { entity: power[3], name: t.grid },
      ],
    };
  const socChart = s("battery_total_soc") && !noBattery && {
      type: "history-graph",
      title: t.socTrend,
      hours_to_show: 24,
      grid_options: { columns: "full" },
      entities: [{ entity: s("battery_total_soc"), name: "SOC" }],
    };
  const signs = { type: "markdown", content: `<ha-icon icon="mdi:information-outline"></ha-icon> ${t.signs}` };

  const tou = s("tou_schedule");
  // With the schedule sensor (on by default since 0.8.43, needs controls on): the
  // plan is edited on the page. Without it: a link to the integration's form.
  // The card carries its own title, so no section heading above it.
  // The work-mode sensor marks a source that has controls (on or off); without it
  // (a read-only source) there is no schedule, no control note and no change log.
  // A source without an EMS mode but with controls (a local-interface device with a register
  // inverter, its mode still to be defined) counts too.
  const controllable = Boolean(s("work_mode") || hasControls);
  // A model whose control registers are not all there: view only, whatever the options
  // say. While it is offline or HA is starting that is not known: nothing is said then.
  const supported = hass.states ? hass.states[s("work_mode")]?.attributes?.controls_supported : true;
  const viewOnly = !hasControls && supported !== true;
  const controlNote = !viewOnly ? t.controlsOff : supported === false && t.controlsUnsupported;
  const touCards = !controllable || viewOnly ? [] : tou
    ? [{ type: "custom:energylib-tou", device_id: device.id, entity: tou,
      ...(s("work_mode") ? { mode_entity: s("work_mode") } : {}),
      ...(ent["select.home_mode"] ? { select_entity: ent["select.home_mode"] } : {}),
      ...(ent["switch.grid_charge"] ? { grid_charge_entity: ent["switch.grid_charge"] } : {}),
      max_power_entities: compact([ent["number.remote_target_power"], ent["number.export_limit"]]) }]
    : [heading(t.tou, "mdi:calendar-clock"),
      { type: "custom:energylib-links", links: [link(t.touEdit, "mdi:calendar-edit", "/config/integrations/integration/energylib")] }];

  // One-tap link to HA's native Energy page (/energy) for week / month / year reports,
  // avoiding a duplicate today bar chart right beside our day-curve card.
  const energyCards = usesEnergy
    ? [{ type: "custom:energylib-links", links: [link(t.energyHeading, "mdi:chart-areaspline", "/energy")] }]
    : compact([energySetup]);

  // Unified 3-column Web = 3-tab Phone (1:1 correspondence, zero duplicate charts):
  // 1. Live: house flow + EV live + running status (health, alarms, outages, device links);
  // 2. Statistics: daily curve & periods + lifetime totals + battery 2 + link to HA Energy;
  // 3. Control: pure inverter & EV controls (power, mode, battery range, settings, TOU, dispatch).
  const controlCore = compact([...controlSection, ...evControlCards, ...touCards, dispatch || (!hasControls && controllable && controlNote && { type: "markdown", content: controlNote })]);
  const maintained = controlCore.length > 0;
  const statusCards = titled(heading(t.status, "mdi:information-outline"), [health, alarmNow, outages, statusLinks]);
  // Today's curve (11-23, after a reference app's energy page): one reading at a
  // time, picked with live tiles, its kWh for the day and its power from midnight,
  // with a date switch. Under the house on the phone and on the web.
  const energyOf = (pairs) => pairs.filter(([key]) => s(key)).map(([key, label]) => ({ entity: s(key), label }));
  const curveTabs = [
    { key: "grid", label: t.grid, icon: "mdi:transmission-tower", power: power[3], net: true,
      energy: energyOf([["grid_import_energy", t.importing], ["grid_export_energy", t.exporting]]) },
    { key: "solar", label: t.solar, icon: "mdi:solar-power-variant", power: power[0], energy: energyOf([["solar_energy", t.dayGenerated]]),
      exportEnergy: s("grid_export_energy") },
    { key: "load", label: t.dayHome, icon: "mdi:home-lightning-bolt-outline", power: power[1], energy: energyOf([["load_energy", t.dayUsed]]) },
    { key: "battery", label: t.batteryShort, icon: "mdi:home-battery", power: power[2],
      energy: energyOf([["battery_discharge_energy", t.discharge], ["battery_charge_energy", t.charge]]) },
  ].filter((tab) => tab.power);
  const curve = curveTabs.length > 0 && {
    type: "custom:energylib-day-curve", alarm_entity: s("alarm_status"), tabs: curveTabs,
    ...(s("battery_total_soc") ? { soc_entity: s("battery_total_soc") } : {}),
    ...(s("work_mode") ? { mode_entity: s("work_mode") } : {}),
    ...(ent["number.backup_soc"] ? { backup_soc_entity: ent["number.backup_soc"] } : {}),
    ...(ent["number.min_soc"] ? { min_soc_entity: ent["number.min_soc"] } : {}),
    ...(ent["number.export_limit"] ? { export_limit_entity: ent["number.export_limit"] } : {}),
    ...(ent["switch.export_limit_enable"] ? { export_limit_enable_entity: ent["switch.export_limit_enable"] } : {}),
    // The day's periods need the PV, home and grid readings; always pass battery when the
    // sensor exists so past days with a battery still show its curve and periods even if unplugged today.
    segments: has(power[0], power[1], power[3])
      ? { solar: power[0], load: power[1], battery: power[2], grid: power[3] } : undefined,
    text: {
      segTitle: t.segTitle, segTitleToday: t.segTitleToday, segNow: t.segNow, segNote: t.segNote,
      segKind: t.segKind, segLine: t.segLine, segSun: t.segSun, segReason: t.segReason, segMore: t.segMore, segLess: t.segLess,
      dayNet: t.dayNet, dayAria: t.dayAria, dayToday: t.dayToday, dayPrefix: t.dayPrefix, dayYesterday: t.dayYesterday, dayNoData: t.dayNoData,
      zoomReset: t.zoomReset, zoomOut: t.zoomOut, zoomIn: t.zoomIn,
      importing: t.importing, exporting: t.exporting, charging: t.charging, discharging: t.discharging,
      selfUse: t.selfUse, socLine: t.socLine, recapPast: t.recapPast,
    },
  };
  // One set of pages for the phone and the web (user decision 2026-11-23): the web
  // shows them side by side as columns, the phone one at a time under the bottom bar.
  // 1. now: the house, today's curve, today's energy and the totals, the battery
  //    level, the running state and alarms;
  // 2. statistics: the power split (Sankey), 24 h of power, HA's energy cards;
  // 3. control: mode and settings, schedule, manual dispatch;
  // 4. maintenance: health, alarms, device, power cuts, the log of what changed.
  //    Without controls there are no such pages and the log goes with "now".
  // On the web a heading sits above the house so the column tops line up; on the
  // phone the house is the top of the page, frameless and edge to edge.
  const house = flowCards.filter((card) => card.type !== "heading")
    .map((card) => (card.type === "custom:energylib-house-flow" ? { ...card, frameless: true } : card));
  // The live power split (Sankey) stays with "now", the running totals go to statistics (11-23,
  // user: the two were the wrong way round).
  // Today's curve carries today's kWh per reading; the today card repeated them (11-23, user:
  // removed; its self-use went to the curve's PV figures, its mode chip onto the house).
  // The 24 h battery level went to statistics, beside the 24 h power (12-04).
  const phoneNow = compact([...house, ...statusCards]);
  // Today's Sankey (with date flipper) sits at the top of Statistics, followed by
  // today's curve & periods (folded to latest 3 on phone, full on web), lifetime totals
  // (including EV charger energy when bound), and a link to HA Energy.
  const statsCards = compact([
    ...(hasEnergyCounters && sankey ? [sankey] : []),
    curve,
    ...(curve ? [] : dailyCards),
    ...(!curve && powerChart ? [powerChart, signs, socChart] : []),
    ...historyCards,
    ...batteryCards,
    ...energyCards,
  ]);
  const phoneStats = statsCards.map((card) => (card === curve ? { ...curve, fold: 3 } : card));
  const controlPage = maintained ? controlCore : [];
  // Web 3 equal columns side-by-side = Phone 3 bottom tabs (1:1 correspondence: Home | Statistics | Control).
  const offlineBannerSection = banner.entities.length ? [{
    type: "grid",
    column_span: 3,
    visibility: [WIDE, ...banner.entities.map((entity) => ({ condition: "state", entity, state: "unavailable" }))],
    cards: [{ ...banner, grid_options: { columns: "full" } }],
  }] : [];
  const wide = [
    compact([...flowCards, ...statusCards]),
    statsCards.length ? [heading(t.tabEnergy, "mdi:chart-bar"), ...statsCards] : [],
    controlPage,
  ].filter((cards) => cards.length);

  const deviceName = device.name_by_user || device.name;
  return {
    // No view icons: HA then shows the tab titles as text.
    // The brand in HA's top bar (user decision 2026-11-23), not a generic "Overview".
    title: multiple ? deviceName : "EnergyLIB",
    path: multiple ? device.id : "overview",
    type: "sections",
    max_columns: 3,
    sections: [
      ...offlineBannerSection,
      ...wide.map((cards) => ({ type: "grid", visibility: [WIDE], cards })),
      {
        type: "grid",
        visibility: [NARROW],
        // Across the whole width where HA has two columns (a tablet).
        column_span: 3,
        cards: [
          banner.entities.length
            ? { ...banner, visibility: banner.entities.map((entity) => ({ condition: "state", entity, state: "unavailable" })) }
            : banner,
          {
            type: "custom:energylib-tabs",
          // A page with nothing on it (a read-only source has no control page) is left out.
          tabs: [
            { title: t.tabNow, icon: "mdi:home", cards: phoneNow,
              dot: alarmNow ? alarmNow.visibility[0] : undefined },
            { title: t.tabEnergy, icon: "mdi:chart-bar", cards: phoneStats },
            // 3 phone tabs mirror the 3 web columns 1:1 (Home / Statistics / Control).
            { title: t.tabControl, icon: "mdi:tune",
              cards: controlPage.map((card) => (card.type === "custom:energylib-tou" ? { ...card, unfolded: true } : card)) },
          ].filter((tab) => tab.cards.length),
        }],
      },
    ],
  };
}

class EnergyLibDashboardStrategy extends HTMLElement {
  static async generate(config, hass) {
    const withTimeout = (promise, ms) => Promise.race([
      promise,
      new Promise((resolve) => setTimeout(() => resolve(null), ms)),
    ]);
    await withTimeout(loadLanguage(language(hass)), 5000);
    const t = translate(hass, "dashboard");
    const devices = energyLibDevices(hass);
    if (!devices.length) {
      return {
        title: "EnergyLIB",
        views: [{ title: "EnergyLIB", cards: [{ type: "markdown", content: t.noDevice }] }],
      };
    }
    // HA's Energy page settings: its cards are used where they cover this inverter.
    // Bounded with a short timeout so a reconnecting WS during HA restart never hangs the spinner.
    let energyPrefs = null;
    try {
      energyPrefs = hass.callWS
        ? await withTimeout(hass.callWS({ type: "energy/get_prefs" }), 2500)
        : null;
    } catch (e) { /* not set up, or not allowed: our own charts */ }
    return {
      title: "EnergyLIB",
      views: devices.map((device) => buildView(hass, device, t, devices.length > 1, energyPrefs)),
    };
  }
}

// Integration extra modules can run before the HA frontend installs its scoped
// custom-element registry; a definition made earlier is invisible to the
// frontend's lookup and the dashboard times out. Define once the app shell exists.
const STRATEGY_TAG = "ll-strategy-dashboard-energylib";
customElements.whenDefined("home-assistant").then(() => {
  if (!customElements.get(STRATEGY_TAG)) customElements.define(STRATEGY_TAG, EnergyLibDashboardStrategy);
  if (!customElements.get("energylib-alarms")) customElements.define("energylib-alarms", EnergyLibAlarmCard);
  if (!customElements.get("energylib-dispatch")) customElements.define("energylib-dispatch", EnergyLibDispatchCard);
  if (!customElements.get("energylib-power")) customElements.define("energylib-power", EnergyLibPowerCard);
  if (!customElements.get("energylib-mode")) customElements.define("energylib-mode", EnergyLibModeCard);
  if (!customElements.get("energylib-links")) customElements.define("energylib-links", EnergyLibLinksCard);
  if (!customElements.get("energylib-tou")) customElements.define("energylib-tou", EnergyLibTouCard);
  if (!customElements.get("energylib-tabs")) customElements.define("energylib-tabs", EnergyLibTabsCard);
  if (!customElements.get("energylib-remote-task")) customElements.define("energylib-remote-task", EnergyLibRemoteTaskCard);
  if (!customElements.get("energylib-flow")) customElements.define("energylib-flow", EnergyLibFlowCard);
  if (!customElements.get("energylib-house-flow")) customElements.define("energylib-house-flow", EnergyLibHouseFlowCard);
  if (!customElements.get("energylib-sankey")) customElements.define("energylib-sankey", EnergyLibSankeyCard);
  if (!customElements.get("energylib-offline")) customElements.define("energylib-offline", EnergyLibOfflineBanner);
  if (!customElements.get("energylib-today")) customElements.define("energylib-today", EnergyLibTodayCard);
  if (!customElements.get("energylib-day-curve")) customElements.define("energylib-day-curve", EnergyLibDayCurveCard);
  if (!customElements.get("energylib-battery-range")) customElements.define("energylib-battery-range", EnergyLibBatteryRangeCard);
  if (!customElements.get("energylib-health")) customElements.define("energylib-health", EnergyLibHealthCard);
  if (!customElements.get("energylib-sheet")) customElements.define("energylib-sheet", EnergyLibSheet);
  if (!customElements.get("energylib-detail-list")) customElements.define("energylib-detail-list", EnergyLibDetailList);
  if (!customElements.get("energylib-dispatch-entry")) customElements.define("energylib-dispatch-entry", EnergyLibDispatchEntry);
  if (!customElements.get("energylib-outages")) customElements.define("energylib-outages", EnergyLibOutageCard);
  if (!customElements.get("energylib-number-input")) customElements.define("energylib-number-input", EnergyLibNumberInputFeature);
});

if (typeof window !== "undefined") {
  window.customCardFeatures = window.customCardFeatures || [];
  if (!window.customCardFeatures.some((f) => f.type === "energylib-number-input")) {
    window.customCardFeatures.push({ type: "energylib-number-input", name: "EnergyLIB Number Input" });
  }
  // Recover automatically if an open browser tab stays stuck on <hass-loading-screen>
  // after Home Assistant restarts and reconnects its WebSocket.
  if (!window.__energylibReconnectGuard && typeof document !== "undefined" && typeof window.addEventListener === "function") {
    window.__energylibReconnectGuard = true;
    const RELOAD_KEY = "energylib.reconnectReloadAt";
    let wasDisconnected = false;
    let timer = null;
    const inspectSpinner = () => {
      const ha = document.querySelector("home-assistant");
      const main = ha?.shadowRoot?.querySelector("home-assistant-main");
      const resolver = main?.shadowRoot?.querySelector("partial-panel-resolver");
      if (!resolver) return { stuck: false, panel: null };
      if (resolver.querySelector("hass-loading-screen")) return { stuck: true, panel: null };
      const panel = resolver.querySelector("ha-panel-lovelace");
      if (panel?.shadowRoot?.querySelector("hass-loading-screen")) return { stuck: true, panel };
      return { stuck: false, panel };
    };
    const safeReload = () => {
      try {
        const last = Number(sessionStorage.getItem(RELOAD_KEY) || 0);
        if (Date.now() - last < 30000) return;
        sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
      } catch { /* storage unavailable */ }
      window.location?.reload?.();
    };
    const checkAndRecover = () => {
      const first = inspectSpinner();
      if (!first.stuck) return;
      if (first.panel && typeof first.panel._fetchConfig === "function") {
        try { first.panel._fetchConfig(false); } catch { /* fall through to reload */ }
      }
      timer = setTimeout(() => {
        if (inspectSpinner().stuck) safeReload();
      }, 3000);
    };
    window.addEventListener("connection-status", (ev) => {
      const status = ev?.detail;
      if (status === "disconnected") {
        wasDisconnected = true;
        if (timer) { clearTimeout(timer); timer = null; }
        return;
      }
      if (status !== "connected" || !wasDisconnected) return;
      wasDisconnected = false;
      if (timer) clearTimeout(timer);
      timer = setTimeout(checkAndRecover, 2500);
    });
    // Also recover if the page itself was opened mid-restart and got stuck on the spinner.
    setTimeout(() => {
      if (!wasDisconnected && inspectSpinner().stuck) checkAndRecover();
    }, 8000);
  }
}
window.customStrategies = window.customStrategies || [];
if (!window.customStrategies.some((s) => s.type === "energylib")) {
  window.customStrategies.push({
    type: "energylib",
    strategyType: "dashboard",
    name: "EnergyLIB",
    description: "Energy flow, battery, daily energy and controls for EnergyLIB inverters.",
    documentationURL: "https://github.com/zhiliangxiaoying/HA-EnergyLib",
  });
}

// Exposed for in-browser checks; not part of the HA strategy API.
window.energyLibDashboard = {
  buildView, buildHouseDetails, houseDetails: buildHouseDetails, deviceEntities, energyLibDevices, TRANSLATIONS, LANGUAGES, loadLanguage, language, translate, flowModel, balanceWatts, flowSplit, sankeyModel, sankeyEnergyModel, houseModel, todaySplit,
  houseKind, skyPhase, socFace, segKind, homeWeather, curvePoints, holdUntil, pointRuns, solarSelfUse, daySegments, outagePeriods, errorText, happeningText,
};

// Built-in live energy flow (no third-party card), laid out like HA's energy card:
// values inside the circles, one line per node-to-node flow with moving dots.
// Signs are the integration's: battery + = discharge, grid + = import.
// A card in a hidden section (the desktop columns on a phone, the phone pages on a
// wide screen) is still created and connected: periodic work checks this first.
function onScreen(el) {
  if (!el.isConnected) return false;
  return typeof el.checkVisibility === "function" ? el.checkVisibility() : el.offsetParent !== null;
}

// Calls back when a card comes on screen. A card fetches only while shown, and a hidden one
// (the phone pages on a wide window, the columns on a narrow one, a page not picked) used to
// wait for the next state change, which at night may not come for a long while: the
// curve stayed empty after the window was narrowed (12-04).
function watchShown(el, fn) {
  if (typeof IntersectionObserver !== "function") return null;
  const io = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) fn(); });
  io.observe(el);
  return io;
}

const FLOW_TOLERANCE_W = 30;
const FLOW_COLORS = { solar: "#f7b731", grid: "#5299ff", battery: "#b28aff", home: "#38d39f" };

function stateWatts(hass, entity) {
  const state = entity && hass.states[entity];
  const value = Number(state?.state);
  if (!state || state.state === "" || !Number.isFinite(value)) return null;
  return value * ({ W: 1, kW: 1000, MW: 1e6 }[state.attributes?.unit_of_measurement] ?? 1000);
}

// A few watts of meter mismatch (PV 1.58 kW vs battery charge 1.57 kW with a 0 W
// load) must not draw a flow the device does not report. Readings under the
// tolerance count as 0; a remaining imbalance within it is absorbed by one source
// or sink. Sensors and statistics keep the raw values.
function balanceWatts(raw) {
  const w = { ...raw };
  for (const k of ["solar", "battery", "grid"]) if (Math.abs(w[k]) < FLOW_TOLERANCE_W) w[k] = 0;
  const excess = w.solar + w.battery + w.grid - w.load;
  if (excess !== 0 && Math.abs(excess) <= FLOW_TOLERANCE_W) {
    // Too much supply: trim a source (PV, grid import, battery discharge).
    // Too much demand: trim a sink (grid export, battery charge).
    const pick = excess > 0
      ? ["solar", "grid", "battery"].find((k) => w[k] >= excess)
      : ["grid", "battery"].find((k) => w[k] <= excess);
    if (pick) w[pick] -= excess;
  }
  return w;
}

// Everything the card draws, from HA states only (also used by the tests).
function flowModel(hass, config) {
  const raw = {
    solar: stateWatts(hass, config.solar_entity),
    battery: stateWatts(hass, config.battery_entity),
    grid: stateWatts(hass, config.grid_entity),
    load: stateWatts(hass, config.load_entity),
  };
  if (Object.values(raw).some((v) => v === null)) return { ready: false };
  const alarm = hass.states[config.alarm_entity]?.attributes || {};
  const offGrid = hass.states[config.running_entity]?.state === "off_grid";
  const missing = { grid: offGrid || alarm.grid_disconnected === true, battery: alarm.battery_disconnected === true };
  // A home cannot feed power out: a negative reading is drawn as 0 W. Beyond the
  // tolerance one quiet line under the card names the raw reading.
  const negativeLoad = raw.load < -FLOW_TOLERANCE_W ? raw.load : null;
  const w = balanceWatts({ ...raw, load: Math.max(raw.load, 0) });
  if (missing.grid) w.grid = 0;
  if (missing.battery) w.battery = 0;
  const dir = (v, inward) => (v > 0 ? inward : v < 0 ? (inward === "in" ? "out" : "in") : null);
  const soc = Number(hass.states[config.soc_entity]?.state);
  return {
    ready: true,
    watts: w,
    missing,
    offGrid,
    negativeLoad,
    soc: Number.isFinite(soc) ? soc : null,
    // "in" = towards the inverter, "out" = away from it.
    flows: { solar: dir(w.solar, "in"), grid: dir(w.grid, "in"), battery: dir(w.battery, "in"), home: dir(w.load, "out") },
  };
}

// Split the balanced powers into node-to-node flows (W): PV serves the home first,
// then charges the battery, then exports; the battery serves the home before the
// grid does. Each path is drawn only when it carries power.
function flowSplit(w) {
  const charge = Math.max(-w.battery, 0), discharge = Math.max(w.battery, 0);
  const imported = Math.max(w.grid, 0), exported = Math.max(-w.grid, 0);
  const solar = Math.max(w.solar, 0), load = Math.max(w.load, 0);
  const solarHome = Math.min(solar, load);
  const solarBattery = Math.min(solar - solarHome, charge);
  const solarGrid = Math.min(solar - solarHome - solarBattery, exported);
  const batteryHome = Math.min(discharge, load - solarHome);
  const gridHome = Math.min(imported, load - solarHome - batteryHome);
  const batteryGrid = Math.min(discharge - batteryHome, exported - solarGrid);
  const gridBattery = Math.min(imported - gridHome, charge - solarBattery);
  const keep = (v) => (v >= FLOW_TOLERANCE_W ? v : 0);
  return {
    solarHome: keep(solarHome), solarBattery: keep(solarBattery), solarGrid: keep(solarGrid),
    batteryHome: keep(batteryHome), gridHome: keep(gridHome),
    batteryGrid: keep(batteryGrid), gridBattery: keep(gridBattery),
  };
}

function formatWatts(w) {
  const a = Math.abs(w);
  return a < 1000 ? `${Math.round(a)} W` : `${(a / 1000).toFixed(2)} kW`;
}

function formatKwh(kwh) {
  const v = Math.abs(kwh);
  return v >= 100 ? `${v.toFixed(0)} kWh` : v >= 10 ? `${v.toFixed(1)} kWh` : `${v.toFixed(2)} kWh`;
}

// Build cumulative kWh Sankey nodes from today/yesterday counter deltas.
function sankeyEnergyModel(totals) {
  if (!totals || typeof totals !== "object") return { ready: false, reason: "energyUnavailable" };
  const clean = (k) => (Number.isFinite(totals[k]) && totals[k] > 0.01 ? Number(totals[k]) : 0);
  const hasAny = ["solar", "load", "charge", "discharge", "import", "export"]
    .some((k) => Number.isFinite(totals[k]));
  if (!hasAny) return { ready: false, reason: "energyUnavailable" };
  const sources = [
    { key: "solar", color: FLOW_COLORS.solar, value: clean("solar") },
    { key: "discharging", color: FLOW_COLORS.battery, value: clean("discharge") },
    { key: "importing", color: FLOW_COLORS.grid, value: clean("import") },
  ].filter((node) => node.value > 0);
  const sinks = [
    { key: "load", color: FLOW_COLORS.home, value: clean("load") },
    { key: "charging", color: FLOW_COLORS.battery, value: clean("charge") },
    { key: "exporting", color: FLOW_COLORS.grid, value: clean("export") },
  ].filter((node) => node.value > 0);
  const sum = (nodes) => nodes.reduce((total, node) => total + node.value, 0);
  const diff = sum(sources) - sum(sinks);
  if (Math.abs(diff) >= 0.05) {
    (diff > 0 ? sinks : sources).push({ key: "difference", color: "#b58b53", value: Math.abs(diff) });
  }
  const total = sum(sources);
  return { ready: true, sources, sinks, total, difference: Math.abs(diff) >= 0.05 ? diff : 0, missing: {} };
}

// Keep the shared bus explicit: aggregate meters cannot identify which source
// supplies each sink. A labelled residual preserves mismatched measurements.
function sankeyModel(hass, config) {
  const model = flowModel(hass, config);
  if (!model.ready) return { ready: false, reason: "unavailable" };
  if (model.negativeLoad !== null || model.watts.solar < 0) {
    return { ready: false, reason: "invalid" };
  }
  const w = model.watts;
  const sources = [
    { key: "solar", color: FLOW_COLORS.solar, value: w.solar },
    { key: "discharging", color: FLOW_COLORS.battery, value: Math.max(w.battery, 0) },
    { key: "importing", color: FLOW_COLORS.grid, value: Math.max(w.grid, 0) },
  ].filter((node) => node.value > 0);
  const sinks = [
    { key: "load", color: FLOW_COLORS.home, value: w.load },
    { key: "charging", color: FLOW_COLORS.battery, value: Math.max(-w.battery, 0) },
    { key: "exporting", color: FLOW_COLORS.grid, value: Math.max(-w.grid, 0) },
  ].filter((node) => node.value > 0);
  const sum = (nodes) => nodes.reduce((total, node) => total + node.value, 0);
  // Leaving out flows of a few watts (balanceWatts) can itself unbalance the two sides:
  // only readings that do not add up on the device are a difference.
  const read = (id) => stateWatts(hass, id) || 0;
  const reported = read(config.solar_entity) + (model.missing.battery ? 0 : read(config.battery_entity))
    + (model.missing.grid ? 0 : read(config.grid_entity)) - read(config.load_entity);
  const difference = Math.abs(reported) > FLOW_TOLERANCE_W ? sum(sources) - sum(sinks) : 0;
  if (difference !== 0) {
    (difference > 0 ? sinks : sources).push({ key: "difference", color: "#b58b53", value: Math.abs(difference) });
  }
  // Every flow under the tolerance on one side: nothing to draw a split of.
  const total = sources.length && sinks.length ? Math.max(sum(sources), sum(sinks)) : 0;
  return { ready: true, sources, sinks, total, difference, missing: model.missing };
}

const SANKEY_MAX_DAYS = 90;

class EnergyLibSankeyCard extends HTMLElement {
  setConfig(config) {
    this.config = config;
    this.period = config?.energy_only && this.hasEnergyCounters() ? "today" : "live";
    this.dayOffset = 0;
    this._drawn = null;
    this._energyCache = {};
    this._loading = false;
    this._fetchSeq = 0;
    if (this.shadowRoot) { this._syncControls(); return; }
    const root = this.attachShadow({ mode: "open" });
    root.innerHTML = `<style>
      :host{display:block;min-width:0} ha-card{display:block;box-sizing:border-box;padding:16px;width:100%}
      .head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin:0 0 8px}
      .head-r{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
      h2{font-size:20px;font-weight:400;margin:0}
      .live-btn{border:1px solid transparent;border-radius:10px;padding:5px 10px;font:inherit;font-size:12px;cursor:pointer;
        background:color-mix(in srgb,var(--secondary-text-color) 14%,transparent);color:var(--secondary-text-color)}
      .live-btn[aria-pressed="true"]{background:var(--card-background-color,#1c1c1c);color:var(--primary-text-color);font-weight:600;
        border-color:color-mix(in srgb,var(--primary-color,#03a9f4) 45%,transparent)}
      .date{display:flex;align-items:center;gap:2px;border-radius:10px;background:color-mix(in srgb,var(--secondary-text-color) 14%,transparent)}
      .date button{display:flex;border:0;background:none;color:var(--primary-text-color);padding:5px 6px;cursor:pointer;border-radius:10px}
      .date button:disabled{opacity:.3;cursor:default}
      .date ha-icon{--mdc-icon-size:18px}
      .date .day-btn{font:inherit;font-size:13px;min-width:64px;justify-content:center;padding:5px 4px;white-space:nowrap}
      .date.dim .day-btn{color:var(--secondary-text-color)}
      @media (max-width:767px),(pointer:coarse){
        .live-btn,.date button{position:relative} .live-btn::after,.date button::after{content:"";position:absolute;inset:-8px -5px}}
      svg{display:block;width:100%;max-width:100%;height:auto} text{fill:var(--primary-text-color);font-family:inherit;font-size:18px}
      .value{fill:var(--secondary-text-color);font-size:16px} .note,.notice{font-size:12px;line-height:1.6;color:var(--secondary-text-color);overflow-wrap:anywhere}
      .notice{padding:24px 0;font-size:14px} [hidden]{display:none!important}
    </style><ha-card><div class="head"><h2></h2><div class="head-r">
      <button type="button" class="live-btn" id="live" aria-pressed="false" hidden></button>
      <div class="date" id="date" hidden>
        <button type="button" id="prev"><ha-icon icon="mdi:chevron-left"></ha-icon></button>
        <button type="button" class="day-btn" id="day"></button>
        <button type="button" id="next"><ha-icon icon="mdi:chevron-right"></ha-icon></button>
      </div>
    </div></div><div class="notice" role="status"></div>
      <svg viewBox="0 0 560 330" role="img"></svg><div class="note"></div></ha-card>`;
    root.getElementById("live")?.addEventListener?.("click", () => this.setPeriod("live"));
    root.getElementById("prev")?.addEventListener?.("click", () => this._shiftDay(-1));
    root.getElementById("next")?.addEventListener?.("click", () => this._shiftDay(1));
    root.getElementById("day")?.addEventListener?.("click", () => {
      if (this.period === "live") this._setDay(this.dayOffset);
      else if (this.dayOffset < 0) this._setDay(0);
    });
  }

  hasEnergyCounters() {
    const c = this.config || {};
    return Boolean(c.solar_energy_entity || c.load_energy_entity || c.import_energy_entity || c.export_energy_entity);
  }

  _cacheKey(offset = this.dayOffset) {
    return offset === 0 ? "today" : offset === -1 ? "yesterday" : `d${offset}`;
  }

  _dayLabel(offset, t) {
    const dText = this._hass ? translate(this._hass, "dashboard") : {};
    if (offset === 0) return dText.dayToday || t.tabToday || "Today";
    if (offset === -1) return dText.dayYesterday || t.tabYesterday || "Yesterday";
    const now = new Date();
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, 0, 0, 0, 0);
    try {
      return d.toLocaleDateString(this._hass ? language(this._hass) : undefined, { month: "short", day: "numeric" });
    } catch {
      return `${d.getMonth() + 1}/${d.getDate()}`;
    }
  }

  _syncControls() {
    const root = this.shadowRoot;
    if (!root) return;
    const canEnergy = this.hasEnergyCounters() && typeof this._hass?.callWS === "function";
    const energyOnly = Boolean(this.config?.energy_only && this.hasEnergyCounters());
    const t = this._hass ? translate(this._hass, "sankey") : {};
    const liveBtn = root.getElementById("live");
    const dateEl = root.getElementById("date");
    if (liveBtn) {
      liveBtn.hidden = !canEnergy || energyOnly;
      liveBtn.setAttribute("aria-pressed", String(this.period === "live"));
      liveBtn.textContent = t.tabLive || "Live";
    }
    if (dateEl) {
      dateEl.hidden = !canEnergy;
      dateEl.classList.toggle("dim", this.period === "live");
      root.getElementById("day").textContent = this._dayLabel(this.dayOffset, t);
      root.getElementById("prev").disabled = this.dayOffset <= -(SANKEY_MAX_DAYS - 1);
      root.getElementById("next").disabled = this.period !== "live" && this.dayOffset >= 0;
    }
  }

  _setDay(offset) {
    const next = Math.min(0, Math.max(-(SANKEY_MAX_DAYS - 1), offset));
    this.dayOffset = next;
    this.period = next === 0 ? "today" : next === -1 ? "yesterday" : `d${next}`;
    this._syncControls();
    this._render();
    this._fetchEnergy(next);
  }

  _shiftDay(delta) {
    if (this.period === "live") {
      this._setDay(delta < 0 ? -1 : 0);
      return;
    }
    this._setDay(this.dayOffset + delta);
  }

  setPeriod(period) {
    if (period === "live") {
      if (this.config?.energy_only && this.hasEnergyCounters()) return;
      if (this.period === "live") return;
      this.period = "live";
      this._syncControls();
      this._render();
      return;
    }
    if (period === "today") { this._setDay(0); return; }
    if (period === "yesterday") { this._setDay(-1); return; }
  }

  async _fetchEnergy(offset = this.dayOffset) {
    const hass = this._hass, c = this.config;
    if (!hass?.callWS || !c) return;
    const key = this._cacheKey(offset);
    const cached = this._energyCache[key];
    const ttl = offset === 0 ? 60000 : 10 * 60 * 1000;
    const seq = ++this._fetchSeq;
    if (cached && Date.now() - cached.at < ttl) {
      this._loading = false;
      this._render();
      return;
    }
    this._loading = true;
    this._render();
    const mapping = [
      ["solar", c.solar_energy_entity],
      ["load", c.load_energy_entity],
      ["charge", c.charge_energy_entity],
      ["discharge", c.discharge_energy_entity],
      ["import", c.import_energy_entity],
      ["export", c.export_energy_entity],
    ];
    let periodParam = { calendar: { period: "day" } };
    if (offset < 0) {
      const now = new Date();
      const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, 0, 0, 0, 0);
      const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset + 1, 0, 0, 0, 0);
      periodParam = { fixed_period: { start_time: start.toISOString(), end_time: end.toISOString() } };
    }
    const totals = {};
    try {
      await Promise.all(mapping.map(async ([k, id]) => {
        if (!id) return;
        try {
          const r = await hass.callWS({ type: "recorder/statistic_during_period", statistic_id: id, ...periodParam, types: ["change"] });
          if (Number.isFinite(r?.change)) totals[k] = Math.max(r.change, 0);
        } catch { /* counter missing statistics */ }
      }));
      this._energyCache[key] = { at: Date.now(), totals };
    } finally {
      if (this._fetchSeq === seq) this._loading = false;
      this._render();
    }
  }

  set hass(hass) {
    if (!this.config) return;
    this._hass = hass;
    if (this.period !== "live") {
      const key = this._cacheKey(this.dayOffset);
      const cached = this._energyCache[key];
      const stale = this.dayOffset === 0 ? 5 * 60 * 1000 : 30 * 60 * 1000;
      if (!this._loading && (!cached || Date.now() - cached.at >= stale)) this._fetchEnergy(this.dayOffset);
    }
    // Home Assistant hands over every change in the house, several a second: draw only
    // when a reading this card shows, or the language, is another one.
    const c = this.config, lang = language(hass);
    const shown = [c.solar_entity, c.load_entity, c.battery_entity, c.grid_entity, c.running_entity, c.alarm_entity]
      .map((id) => hass.states[id]);
    shown.push(lang, TRANSLATIONS[lang], typeof hass.callWS);
    if (this._drawn && shown.every((value, i) => value === this._drawn[i])) return;
    this._drawn = shown;
    this._syncControls();
    this._render();
  }

  _render() {
    const hass = this._hass;
    if (!hass || !this.config) return;
    const t = translate(hass, "sankey");
    const root = this.shadowRoot;
    const energyMode = this.period !== "live" && typeof hass.callWS === "function";
    const cacheKey = this._cacheKey(this.dayOffset);
    root.querySelector("h2").textContent = energyMode ? (t.titleEnergy || t.title) : t.title;
    const svg = root.querySelector("svg");
    const notice = root.querySelector(".notice");
    const note = root.querySelector(".note");

    if (energyMode && this._loading && !this._energyCache[cacheKey]) {
      svg.toggleAttribute("hidden", true);
      svg.replaceChildren();
      notice.hidden = false;
      notice.textContent = t.loading || t.unavailable;
      note.hidden = true;
      return;
    }

    const model = energyMode ? sankeyEnergyModel(this._energyCache[cacheKey]?.totals) : sankeyModel(hass, this.config);
    const fmt = energyMode ? formatKwh : formatWatts;
    const visible = model.ready && model.total > 0;
    // SVG does not implement the HTML hidden property consistently.
    svg.toggleAttribute("hidden", !visible);
    svg.replaceChildren();
    notice.hidden = visible;
    notice.textContent = !model.ready ? (t[model.reason] || t.unavailable) : (energyMode ? (t.energyIdle || t.idle) : t.idle);
    note.hidden = !visible;
    if (!visible) return;
    note.textContent = energyMode
      ? [t.energyNote || t.note, model.difference !== 0 ? t.imbalance : ""].filter(Boolean).join(" ")
      : [t.note, model.difference !== 0 ? t.imbalance : "",
        model.missing.grid ? t.gridMissing : "", model.missing.battery ? t.batteryMissing : ""].filter(Boolean).join(" ");
    const element = (tag, attributes, text) => {
      const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
      for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
      if (text !== undefined) node.textContent = text;
      return node;
    };
    const summary = [...model.sources, ...model.sinks]
      .map((node) => `${t[node.key]} ${fmt(node.value)}`).join(", ");
    const cardTitle = energyMode ? (t.titleEnergy || t.title) : t.title;
    svg.setAttribute("aria-label", `${cardTitle}. ${summary}`);
    svg.append(element("title", {}, `${cardTitle}. ${summary}`));
    const height = 200;
    const top = 65;
    // One linear scale for all ribbons. Nodes get spacing outside the bus.
    for (const [side, nodes] of [["source", model.sources], ["sink", model.sinks]]) {
      let busY = top;
      let nodeY = top - (nodes.length - 1) * 12;
      for (const item of nodes) {
        const size = item.value / model.total * height;
        const source = side === "source";
        const startX = source ? 166 : 284;
        const endX = source ? 276 : 394;
        const startY = source ? nodeY : busY;
        const endY = source ? busY : nodeY;
        const middleX = (startX + endX) / 2;
        const ribbon = element("path", {
          d: `M${startX} ${startY} C${middleX} ${startY} ${middleX} ${endY} ${endX} ${endY}`
            + ` V${endY + size} C${middleX} ${endY + size} ${middleX} ${startY + size} ${startX} ${startY + size} Z`,
          fill: item.color, "fill-opacity": "0.48",
        });
        ribbon.append(element("title", {}, `${t[item.key]} ${fmt(item.value)}`));
        svg.append(ribbon, element("rect", { x: source ? 158 : 394, y: nodeY, width: 8, height: size, fill: item.color }));
        const labelX = source ? 148 : 412;
        const align = source ? "end" : "start";
        const center = nodeY + size / 2;
        svg.append(element("text", { x: labelX, y: center - 3, "text-anchor": align }, t[item.key]),
          element("text", { x: labelX, y: center + 14, "text-anchor": align, class: "value" }, fmt(item.value)));
        busY += size;
        // Reserve label room even for tiny readings. The bus scale stays linear.
        nodeY += Math.max(size, 40) + 24;
      }
    }
    svg.append(element("rect", { x: 276, y: top, width: 8, height, fill: "var(--secondary-text-color)" }),
      element("text", { x: 280, y: 28, "text-anchor": "middle" }, t.bus));
    // Small branches can make the outside stacks taller than the shared bus.
    const extent = (nodes) => top - (nodes.length - 1) * 12
      + nodes.reduce((value, node) => value + Math.max(node.value / model.total * height, 40) + 24, 0);
    svg.setAttribute("viewBox", `0 0 560 ${Math.max(330, extent(model.sources), extent(model.sinks))}`);
  }

  getCardSize() { return 5; }
}

// 400 x 330 drawing, circles of radius 40, in the layout of HA's energy card.
const FLOW_NODES = ["solar", "grid", "home", "battery"];
const FLOW_CENTRES = { solar: [200, 62], grid: [62, 175], home: [338, 175], battery: [200, 288] };
// Path geometry runs from the first node to the second; "reverse" flows run back.
// a/b are the path's end points: each line fades from one node's colour to the other's.
const FLOW_PATHS = {
  solarGrid: { d: "M192,102 V130 Q192,170 152,170 H102", from: "solar", to: "grid", a: [192, 102], b: [102, 170] },
  solarHome: { d: "M208,102 V130 Q208,170 248,170 H298", from: "solar", to: "home", a: [208, 102], b: [298, 170] },
  solarBattery: { d: "M200,102 V248", from: "solar", to: "battery", a: [200, 102], b: [200, 248] },
  gridHome: { d: "M102,175 H298", from: "grid", to: "home", a: [102, 175], b: [298, 175] },
  batteryGrid: { d: "M192,248 V220 Q192,180 152,180 H102", from: "battery", to: "grid", a: [192, 248], b: [102, 180] },
  batteryHome: { d: "M208,248 V220 Q208,180 248,180 H298", from: "battery", to: "home", a: [208, 248], b: [298, 180] },
};
// Where a missing grid/battery gets the red cross on its main line.
const FLOW_CROSS = { grid: [150, 175], battery: [200, 224] };
const FLOW_ICONS = {
  solar: "mdi:solar-power-variant",
  grid: "mdi:transmission-tower",
  home: "mdi:home",
  battery: "mdi:battery-high",
};

class EnergyLibFlowCard extends HTMLElement {
  setConfig(config) {
    this.config = config;
    this.text = config.text || {};
    this.classList.toggle("embedded", config.embedded === true);
    if (this.shadowRoot) return;
    const root = this.attachShadow({ mode: "open" });
    const pos = ([x, y]) => `left:${x / 4}%;top:${(y / 330) * 100}%`;
    const gradient = ([id, p]) => `<linearGradient id="grad-${id}" gradientUnits="userSpaceOnUse"`
      + ` x1="${p.a[0]}" y1="${p.a[1]}" x2="${p.b[0]}" y2="${p.b[1]}">`
      + `<stop offset="0" stop-color="${FLOW_COLORS[p.from]}"/><stop offset="1" stop-color="${FLOW_COLORS[p.to]}"/>`
      + `</linearGradient>`;
    const path = ([id, p]) => `<path class="base" id="base-${id}" d="${p.d}"/>`
      + `<path class="line" id="line-${id}" d="${p.d}" stroke="url(#grad-${id})"/>`
      + `<circle class="dot" id="dot-${id}" r="4" fill="${FLOW_COLORS[p.from]}">`
      + `<animateMotion id="move-${id}" dur="2s" repeatCount="indefinite" calcMode="linear"`
      + ` keyPoints="0;1" keyTimes="0;1"><mpath href="#base-${id}"/></animateMotion></circle>`;
    const cross = ([id, [x, y]]) => `<g class="cross" id="cross-${id}" transform="translate(${x} ${y})">`
      + `<circle r="9"/><path d="M-3.5 -3.5 L3.5 3.5 M3.5 -3.5 L-3.5 3.5"/></g>`;
    const node = (id) => `<div class="node ${id}" id="node-${id}" style="${pos(FLOW_CENTRES[id])};--c:${FLOW_COLORS[id]}">`
      + `<div class="label" id="label-${id}"></div>`
      + `<div class="ring" id="ring-${id}"><div class="inner">${id === "battery"
        // Battery: an outline that fills with the charge level, the percentage inside.
        ? `<div class="batt" id="batt"><div class="fill" id="fill"></div><span id="soc"></span></div>`
        : `<ha-icon icon="${FLOW_ICONS[id]}"></ha-icon>`}`
      + `<div class="value" id="value-${id}"></div></div>`
      + `<div class="badge">✕</div></div></div>`;
    root.innerHTML = `<style>
      :host{display:block}
      ha-card{padding:16px 16px 8px}
      .head{display:flex;align-items:center;justify-content:space-between;gap:8px}
      .title{font-size:20px;line-height:1.3}
      .chip{font-size:12px;padding:2px 10px;border-radius:12px;background:rgba(229,57,53,.15);color:#e53935}
      .stage{position:relative;width:100%;max-width:420px;aspect-ratio:400/330;margin:28px auto 30px}
      svg{position:absolute;inset:0;width:100%;height:100%;overflow:visible}
      .base{fill:none;stroke:var(--divider-color,#555);stroke-width:1.5;opacity:.45}
      .base.missing{stroke-dasharray:4 5;opacity:.6}
      .line{fill:none;stroke-width:2.5;stroke-linecap:round;display:none}
      .line.on{display:inline}
      .dot{display:none}
      .dot.on{display:inline}
      .cross{display:none}
      .cross.on{display:inline}
      .cross circle{fill:#e53935}
      .cross path{stroke:#fff;stroke-width:2;stroke-linecap:round}
      .node{position:absolute;transform:translate(-50%,-50%);width:80px;height:80px;cursor:pointer}
      .label{position:absolute;left:50%;transform:translateX(-50%);top:84px;font-size:12px;white-space:nowrap;color:var(--secondary-text-color)}
      .node.solar .label{top:auto;bottom:84px}
      .ring{position:relative;width:80px;height:80px;border-radius:50%;box-sizing:border-box;border:3px solid var(--c);background:var(--card-background-color,#1c1c1c)}
      .ring.mix{border:none;padding:3px;background:var(--mix)}
      .node.active .ring{animation:glow 2.8s ease-in-out infinite}
      @keyframes glow{
        0%,100%{box-shadow:0 0 0 5px color-mix(in srgb,var(--c) 14%,transparent),0 0 18px 2px color-mix(in srgb,var(--c) 40%,transparent)}
        50%{box-shadow:0 0 0 8px color-mix(in srgb,var(--c) 10%,transparent),0 0 28px 6px color-mix(in srgb,var(--c) 55%,transparent)}
      }
      .inner{width:100%;height:100%;border-radius:50%;background:var(--card-background-color,#1c1c1c);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:1px}
      .inner ha-icon{--mdc-icon-size:24px;color:var(--c)}
      .value{font-size:12px;font-weight:400;line-height:1.2;white-space:nowrap;color:color-mix(in srgb,var(--c) 80%,var(--primary-text-color,#fff))}
      :host(.light) .value{color:color-mix(in srgb,var(--c) 45%,var(--primary-text-color,#141414))}
      .batt{position:relative;width:38px;height:18px;margin:0 3px 3px 0;box-sizing:border-box;border:1.5px solid var(--c);border-radius:4px;display:flex;align-items:center;justify-content:center}
      .batt::after{content:"";position:absolute;right:-4.5px;top:4px;width:3px;height:7px;border-radius:0 2px 2px 0;background:var(--c)}
      .fill{position:absolute;left:1.5px;top:1.5px;bottom:1.5px;width:0;border-radius:2px;background:color-mix(in srgb,var(--c) 40%,transparent)}
      .fill.low{background:rgba(229,57,53,.55)}
      .batt span{position:relative;font-size:11px;line-height:1;color:var(--primary-text-color)}
      .node.missing .batt{border-color:var(--disabled-text-color,#777)}
      .node.missing .batt::after{background:var(--disabled-text-color,#777)}
      .badge{display:none;position:absolute;right:-2px;top:-2px;width:20px;height:20px;border-radius:50%;background:#e53935;color:#fff;font-size:12px;line-height:20px;text-align:center}
      .node.missing .ring{border:2px dashed var(--disabled-text-color,#777);background:var(--card-background-color,#1c1c1c)}
      .node.missing ha-icon{color:var(--disabled-text-color,#777)}
      .node.missing .value{color:#e53935;font-size:11px}
      .node.missing .badge{display:block}
      .hint,.notice{font-size:12px;line-height:1.5;color:var(--secondary-text-color);padding-top:6px}
      .notice{font-size:13px;padding:0 0 8px;text-align:center}
      /* On a tablet the house is much larger than the circles: they grow with it. */
      :host(.embedded){container-type:inline-size}
      /* The circles' middle is at 175 of 330 and the card pads its top more: moved to the card's middle. */
      :host(.embedded) .stage{transform:translateY(calc(-3.03% - 3px))}
      @container (min-width:680px){:host(.embedded) .stage{zoom:1.3}}
      :host(.embedded) .hint,:host(.embedded) .notice{padding-left:calc(var(--chips-inset,16px) - 16px)}
    </style>
    <ha-card><div class="head"><div class="title" id="title"></div><div class="chip" id="chip" hidden></div></div>
      <div class="stage" id="stage"><svg viewBox="0 0 400 330">
        <defs>${Object.entries(FLOW_PATHS).map(gradient).join("")}</defs>
        ${Object.entries(FLOW_PATHS).map(path).join("")}${Object.entries(FLOW_CROSS).map(cross).join("")}</svg>
        ${FLOW_NODES.map(node).join("")}</div>
      <div class="notice" id="notice" hidden></div><div class="hint" id="hint" hidden></div></ha-card>`;
    this.$ = (id) => root.getElementById(id);
    const entity = { solar: "solar_entity", grid: "grid_entity", home: "load_entity", battery: "battery_entity" };
    for (const [id, key] of Object.entries(entity)) {
      this.$(`node-${id}`).addEventListener("click", () => this.dispatchEvent(
        new CustomEvent("hass-more-info", { detail: { entityId: this.config[key] }, bubbles: true, composed: true })
      ));
    }
  }

  set hass(hass) {
    inkTheme(this, hass);
    const t = this.text;
    const m = flowModel(hass, this.config);
    this.$("title").textContent = this.config.title || "";
    // The circles always show; without readings they read "--", nothing moves
    // and one line under them says why.
    this.$("notice").hidden = m.ready;
    this.$("chip").hidden = !m.ready || !m.offGrid || this.config.embedded === true;
    this.$("chip").textContent = t.offGrid || "";
    if (!m.ready) {
      this.$("notice").textContent = t.unavailable || "";
      this.$("hint").hidden = true;
      const label = { solar: t.solar, grid: t.grid, home: t.load, battery: t.batteryShort };
      for (const id of FLOW_NODES) {
        this.$(`node-${id}`).classList.remove("missing", "active");
        this.$(`value-${id}`).textContent = "--";
        this.$(`label-${id}`).textContent = label[id] || "";
      }
      this.$("soc").textContent = "";
      this.$("fill").style.width = "0";
      this.$("ring-home").classList.remove("mix");
      for (const id of Object.keys(FLOW_PATHS)) {
        this.$(`base-${id}`).classList.remove("missing");
        this.$(`line-${id}`).classList.remove("on");
        this.$(`dot-${id}`).classList.remove("on");
      }
      for (const id of Object.keys(FLOW_CROSS)) this.$(`cross-${id}`).classList.remove("on");
      return;
    }
    const w = m.watts;
    const split = flowSplit(w);
    const arrow = (v, plus, minus) => (v > 0 ? `${plus} ` : v < 0 ? `${minus} ` : "");
    const value = {
      solar: formatWatts(w.solar),
      grid: `${arrow(w.grid, "→", "←")}${formatWatts(w.grid)}`,
      home: formatWatts(w.load),
      battery: `${arrow(w.battery, "↑", "↓")}${formatWatts(w.battery)}`,
    };
    const label = {
      solar: t.solar,
      grid: m.missing.grid || !w.grid ? t.grid : w.grid > 0 ? t.importing : t.exporting,
      home: t.load,
      battery: m.missing.battery || !w.battery ? t.batteryShort : w.battery > 0 ? t.discharging : t.charging,
    };
    for (const id of FLOW_NODES) {
      const missing = Boolean(m.missing[id]);
      this.$(`node-${id}`).classList.toggle("missing", missing);
      // A node carrying power glows; an idle or missing one stays plain.
      const power = { solar: w.solar, grid: w.grid, home: w.load, battery: w.battery }[id];
      this.$(`node-${id}`).classList.toggle("active", !missing && power !== 0);
      this.$(`value-${id}`).textContent = missing ? (id === "grid" ? t.gridMissing : t.batteryMissing) : value[id];
      this.$(`label-${id}`).textContent = label[id] || "";
    }
    const soc = m.soc === null || m.missing.battery ? null : Math.min(Math.max(m.soc, 0), 100);
    this.$("soc").textContent = soc === null ? "" : `${Math.round(soc)}%`;
    this.$("fill").style.width = soc === null ? "0" : `calc((100% - 3px) * ${soc / 100})`;
    this.$("fill").classList.toggle("low", soc !== null && soc < 20);
    for (const [id, p] of Object.entries(FLOW_PATHS)) {
      // gridBattery shares the batteryGrid line and runs backwards.
      const forward = split[id] || 0;
      const backward = id === "batteryGrid" ? split.gridBattery : 0;
      const watts = forward || backward;
      const dead = Boolean(m.missing[p.from] || m.missing[p.to]);
      this.$(`base-${id}`).classList.toggle("missing", dead);
      const on = watts > 0 && !dead;
      const color = FLOW_COLORS[backward && !forward ? "grid" : p.from];
      const line = this.$(`line-${id}`), dot = this.$(`dot-${id}`), move = this.$(`move-${id}`);
      line.classList.toggle("on", on);
      dot.classList.toggle("on", on);
      dot.setAttribute("fill", color);
      move.setAttribute("keyPoints", backward && !forward ? "1;0" : "0;1");
      // More power, faster dots: about 3 s per pass at 100 W, 1 s from ~5 kW.
      const kw = watts / 1000;
      move.setAttribute("dur", `${Math.max(1, 3.2 - Math.log10(1 + kw * 10) * 1.2).toFixed(2)}s`);
    }
    for (const id of Object.keys(FLOW_CROSS)) this.$(`cross-${id}`).classList.toggle("on", Boolean(m.missing[id]));
    // The home ring shows where its power comes from, like HA's energy card.
    const ring = this.$("ring-home");
    const parts = [["solar", split.solarHome], ["battery", split.batteryHome], ["grid", split.gridHome]];
    const total = parts.reduce((sum, [, v]) => sum + v, 0);
    ring.classList.toggle("mix", total > 0);
    if (total > 0) {
      let at = 0;
      const stops = parts.filter(([, v]) => v > 0).map(([k, v]) => {
        const from = at;
        at += (v / total) * 100;
        return `${FLOW_COLORS[k]} ${from.toFixed(1)}% ${at.toFixed(1)}%`;
      });
      ring.style.setProperty("--mix", `conic-gradient(${stops.join(",")})`);
    }
    const hint = this.$("hint");
    hint.hidden = m.negativeLoad === null;
    if (m.negativeLoad !== null) {
      hint.textContent = (t.negativeLoad || "").replace("{value}", `-${Math.round(-m.negativeLoad)} W`);
    }
  }

  getCardSize() { return 6; }
  getGridOptions() { return { columns: 12, min_rows: 6 }; }
}

// House energy flow: a picture of a home with glowing pulses running along the
// cables in it, the three live readings above the roof and the battery state in
// front. The light and dark pictures (frontend/house/) are the same render of one scene;
// the routes below are in a 1170 x 906 frame over them and follow the cables drawn in it.
const HOUSE_W = 1170;
const HOUSE_H = 906;
const HOUSE_HUB = [726, 516]; // where the wall cable splits
// Each route is drawn from its first point to its last ("forward"). The grid
// cable has two pieces, above and below the box on the wall.
const HOUSE_ROUTES = {
  solar: [[[837, 395], [817, 427], [831, 450], [831, 498]]], // roof panels down to the inverter above the battery
  grid: [[[726, 424], [726, 437]], [[726, 470], HOUSE_HUB]], // grid entry, through the wall box, to the junction
  inverter: [[[797, 527], HOUSE_HUB]], // inverter out to the junction
  home: [[HOUSE_HUB, [680, 509]]], // junction into the house
};
const HOUSE_DASH = [[30, 0.25], [18, 0.45], [9, 0.8]]; // pulse tail layers: length (of 100), opacity
// Parts of the picture that show the live state (12-11, after a reference app whose
// house shows the battery level and lit panels), in the same 1170 x 906 frame:
// the PV array's outline, the battery cabinet's 3D front & right faces, the lit windows
// and the EV charger cable inside the garage.
const HOUSE_PV = [[695, 234], [995, 218], [905, 395], [608, 380]];
const HOUSE_BATTERY = {
  front: { tl: [787, 577], tr: [840, 587], br: [840, 661], bl: [787, 648] },
  side: { tl: [840, 587], tr: [858, 582], br: [858, 655], bl: [840, 661] },
};
const HOUSE_WINDOWS = [
  [[229, 279], [285, 279], [304, 339], [253, 341]], [[311, 281], [358, 281], [386, 337], [337, 339]], // skylights
  [[105, 306], [146, 306], [146, 390], [105, 390]], [[1016, 300], [1076, 300], [1076, 391], [1016, 391]], // gables
  [[518, 434], [645, 439], [645, 595], [518, 572]], // living room
  [[951, 469], [1039, 460], [1039, 628], [951, 643]], [[1054, 456], [1125, 448], [1125, 610], [1054, 623]], // dining room
];
const HOUSE_EV_CABLE = "M 447 510 Q 422 570 384 535";
const HOUSE_SOC_COLORS = { charging: "#38d39f", discharging: "#ff9f43", standby: "#4fd1c5", low: "#e53935" };
const HOUSE_SOC_LOW = 10; // % at or under which the cabinet shows red
const WEATHER_ICONS = {
  sunny: "mdi:weather-sunny", "clear-night": "mdi:weather-night", partlycloudy: "mdi:weather-partly-cloudy",
  cloudy: "mdi:weather-cloudy", rainy: "mdi:weather-rainy", pouring: "mdi:weather-pouring",
  snowy: "mdi:weather-snowy", "snowy-rainy": "mdi:weather-snowy-rainy", fog: "mdi:weather-fog",
  lightning: "mdi:weather-lightning", "lightning-rainy": "mdi:weather-lightning-rainy",
  windy: "mdi:weather-windy", "windy-variant": "mdi:weather-windy-variant", hail: "mdi:weather-hail",
};
const DIM_WEATHER = new Set(["cloudy", "rainy", "pouring", "snowy", "snowy-rainy", "fog", "lightning", "lightning-rainy", "hail"]);

// The one line over the house (12-11, after a reference app's status line): what the
// system does now, named like the day's periods, from the same balanced readings the
// cables are drawn from, so the line and the pulses never disagree.
function houseKind(m) {
  if (!m?.ready) return null;
  const w = m.watts;
  return segKind({ solar: Math.max(w.solar, 0) / 1000, battery: w.battery / 1000, grid: w.grid / 1000 }, FLOW_TOLERANCE_W / 1000);
}

// Day, dusk or night for the sky behind the house: HA's sun entity, else the clock.
function skyPhase(hass, now = new Date()) {
  const sun = hass?.states?.["sun.sun"];
  const elevation = Number(sun?.attributes?.elevation);
  if (sun && Number.isFinite(elevation)) return elevation > 6 ? "day" : elevation > -6 ? "dusk" : "night";
  if (sun?.state === "above_horizon") return "day";
  if (sun?.state === "below_horizon") return "night";
  const h = now.getHours();
  return h >= 8 && h < 17 ? "day" : (h >= 6 && h < 8) || (h >= 17 && h < 19) ? "dusk" : "night";
}

// First available HA weather entity, for the optional sky corner pill and panel dimness.
function homeWeather(hass) {
  for (const [id, st] of Object.entries(hass?.states || {})) {
    if (!id.startsWith("weather.") || !st || ["unavailable", "unknown"].includes(st.state)) continue;
    const temp = Number(st.attributes?.temperature);
    const unit = st.attributes?.temperature_unit || "°C";
    return {
      state: st.state,
      icon: WEATHER_ICONS[st.state] || "mdi:weather-partly-cloudy",
      temp: Number.isFinite(temp) ? `${Math.round(temp)}${unit}` : "",
      dim: DIM_WEATHER.has(st.state),
    };
  }
  return null;
}

// The cabinet's 3D front and right faces filled to the SOC: { front, side, edge }.
function socFace(soc) {
  const f = Math.min(Math.max(soc, 0), 100) / 100;
  const fill = ({ tl, tr, br, bl }) => {
    const l = [bl[0], bl[1] - (bl[1] - tl[1]) * f];
    const r = [br[0], br[1] - (br[1] - tr[1]) * f];
    return { poly: [l, r, br, bl], l, r };
  };
  const front = fill(HOUSE_BATTERY.front);
  const side = fill(HOUSE_BATTERY.side);
  return { front: front.poly, side: side.poly, edge: [front.l, front.r, side.r] };
}

function routeLength(points) {
  let length = 0;
  for (let i = 1; i < points.length; i++) {
    length += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
  }
  return length;
}

// What each cable carries, from the same balanced readings as the flow card.
// direction: 1 = forward along HOUSE_ROUTES, -1 = backward, 0 = idle.
function houseModel(hass, config) {
  const m = flowModel(hass, config);
  if (!m.ready) return m;
  const w = m.watts;
  const sign = (v) => (v >= FLOW_TOLERANCE_W ? 1 : v <= -FLOW_TOLERANCE_W ? -1 : 0);
  // AC side of the inverter: PV plus battery discharge (minus charge).
  const inverter = w.solar + w.battery;
  const routes = {
    solar: { direction: sign(w.solar) > 0 ? 1 : 0, watts: Math.max(w.solar, 0) },
    grid: { direction: m.missing.grid ? 0 : sign(w.grid), watts: Math.abs(w.grid) },
    inverter: { direction: sign(inverter), watts: Math.abs(inverter) },
    home: { direction: sign(w.load) > 0 ? 1 : 0, watts: w.load },
  };
  const battery = m.missing.battery ? "missing" : w.battery < 0 ? "charging" : w.battery > 0 ? "discharging" : "standby";
  const grid = m.missing.grid ? "missing" : w.grid > 0 ? "importing" : w.grid < 0 ? "exporting" : "grid";
  return { ...m, routes, battery, grid };
}

function splitWatts(w) {
  const a = Math.abs(w);
  return a < 1000 ? [String(Math.round(a)), "W"] : [(a / 1000).toFixed(2), "kW"];
}

const HOUSE_VIEW_KEY = "energylib.flowView";

const HOUSE_IMAGES = {
  dark: new URL(`./house/house-dark.webp?v=${encodeURIComponent(VERSION)}`, import.meta.url).href,
  light: new URL(`./house/house-light.webp?v=${encodeURIComponent(VERSION)}`, import.meta.url).href,
};

// "What's happening" (the line over the house): its chart and its words.
const WH_SPAN_MS = 2 * 3600 * 1000;
const WH_BACK_MAX = 11; // a day back
const WH_COLORS = { solar: "#f59e0b", load: "#10b981", battery: "#8b5cf6", grid: "#3b82f6" };

// What the system does now, by rules from the live readings (also used by the tests):
// {sun, flow, conclusion, alert: {title, guide, fault} | null}.
function happeningText(hass, config, { m, kind, kindText, reason }) {
  const h = translate(hass, "happening"), w = m.watts;
  const zh = language(hass).startsWith("zh");
  const alarms = hass.states[config.alarm_entity]?.attributes?.alarms || [];
  const names = alarms.map((a) => (zh ? a.name || a.name_en : a.name_en || a.name)).filter(Boolean);
  const fault = alarms.some((a) => a.severity === "fault");
  const gridOnly = alarms.length > 0 && alarms.every((a) => a.grid_side);
  const stopped = fault && kind === "idle";
  const switchedOff = kind === "idle" && hass.states[config.switch_entity]?.state === "off";
  const limitOn = hass.states[config.export_limit_enable_entity]?.state === "on";
  const limit = Number(hass.states[config.export_limit_entity]?.state);
  const limited = limitOn && limit > 0 && -w.grid >= limit * 920;
  const values = { solar: formatWatts(w.solar), load: formatWatts(w.load), battery: formatWatts(w.battery), grid: formatWatts(w.grid),
    kind: kindText, reason, limit, alarm: names[0] };
  const flow = stopped ? h.flowFault : { pv_charge: h.flowCharge, pv_export: h.flowExport, pv_sell: h.flowExport, battery: h.flowBattery }[kind] || h.flowOther;
  const conclusion = stopped ? h.endFault : switchedOff ? h.endOff : limited ? h.endLimit : reason ? h.endReason
    : kind === "idle" ? h.endIdle : h.endBalanced;
  const guide = gridOnly ? (fault ? h.guideGridFault : h.guideGridWarning)
    : alarms.some((a) => !a.grid_side && a.severity === "fault") ? h.guideFault : h.guideWarning;
  return {
    sun: w.solar <= FLOW_TOLERANCE_W ? (stopped || switchedOff ? "" : h.sunNone) : w.solar >= w.load ? h.sunStrong : h.sunWeak,
    flow: fillText(flow, values),
    conclusion: fillText(conclusion, values),
    alert: names.length ? { title: fillText(gridOnly ? h.alertGrid : h.alertDevice, { alarm: names.slice(0, 2).join(zh ? "、" : ", ") }), guide, fault } : null,
  };
}

class EnergyLibHouseFlowCard extends HTMLElement {
  setConfig(config) {
    this.config = config;
    this.text = config.text || {};
    this.speeds = {};
    this.classList.toggle("frameless", Boolean(config.frameless));
    this.classList.toggle("wide", Boolean(config.wide));
    if (this.diagram) this.diagram.setConfig({ ...config, title: "", embedded: true });
    if (this.shadowRoot) return;
    const root = this.attachShadow({ mode: "open" });
    const pts = (p) => p.map((q) => q.join(",")).join(" ");
    const anim = `<animate attributeName="stroke-dashoffset" dur="2s" repeatCount="indefinite"/>`;
    const piece = (p) => `<polyline class="tube" points="${pts(p)}"/>`
      + `<polyline class="halo" points="${pts(p)}" pathLength="100" stroke-dasharray="34 200" filter="url(#hf-glow)">${anim}</polyline>`
      + HOUSE_DASH.map(([len, alpha]) => `<polyline class="pulse" points="${pts(p)}" pathLength="100"`
        + ` stroke-dasharray="${len} 200" style="opacity:${alpha}">${anim}</polyline>`).join("")
      + `<polyline class="head" points="${pts(p)}" pathLength="100" stroke-dasharray="2.5 200">${anim}</polyline>`;
    const route = ([id, pieces]) => `<g class="route" id="route-${id}">${pieces.map(piece).join("")}</g>`;
    const metric = (id, left) => `<button class="metric" id="metric-${id}" style="left:${left}%">`
      + `<span class="num"><b id="num-${id}"></b><small id="unit-${id}"></small></span><span class="name" id="name-${id}"></span></button>`;
    const winPolys = HOUSE_WINDOWS.map((p) => `<polygon points="${pts(p)}"/>`).join("");
    root.innerHTML = `<style>
      :host{display:block;--flow-a:#1f9d86;--flow-b:#7ef2d6;--head:#fff;--sky:radial-gradient(ellipse 96% 64% at 62% 10%,rgba(54,136,232,.46),rgba(20,44,86,.30) 52%,transparent 82%)}
      :host(.sky-dusk){--sky:radial-gradient(ellipse 98% 62% at 56% 18%,rgba(242,134,74,.38),rgba(116,66,154,.30) 50%,transparent 82%)}
      :host(.sky-night){--sky:radial-gradient(ellipse 94% 60% at 50% 8%,rgba(38,82,164,.48),rgba(14,28,62,.32) 52%,transparent 82%)}
      :host(.light){--flow-a:#0b7f6e;--flow-b:#2ec2a6;--head:#f4fffc;--sky:linear-gradient(180deg,rgba(104,178,255,.46) 0%,rgba(176,218,255,.22) 52%,transparent 84%)}
      :host(.light.sky-dusk){--sky:linear-gradient(180deg,rgba(255,164,112,.42) 0%,rgba(188,146,222,.22) 52%,transparent 84%)}
      :host(.light.sky-night){--sky:linear-gradient(180deg,rgba(68,98,158,.36) 0%,rgba(114,138,186,.18) 52%,transparent 84%)}
      ha-card{overflow:hidden;position:relative;border-color:color-mix(in srgb,var(--divider-color,#fff) 14%,transparent)}
      :host(.frameless) ha-card{background:none;border:none;box-shadow:none;border-radius:0;
        margin:calc(-1 * var(--bleed-top,0px)) calc(-1 * var(--bleed-right,0px)) 0 calc(-1 * var(--bleed-left,0px))}
      /* Edge to edge on a phone: the picture's own dark backdrop fades into the page at
         the top and bottom, and the sides are the screen's edges. */
      :host(.frameless) .stage{max-width:none}
      :host(.frameless) img{-webkit-mask-image:linear-gradient(to bottom,transparent 0,#000 10%,#000 84%,transparent 100%);
        mask-image:linear-gradient(to bottom,transparent 0,#000 10%,#000 84%,transparent 100%)}
      :host(.wide) .stage{max-width:480px}
      :host(.wide) energylib-flow{max-width:480px;margin:0 auto}
      :host(.wide) img{-webkit-mask-image:linear-gradient(to right,transparent 0,#000 10%,#000 90%,transparent 100%);
        mask-image:linear-gradient(to right,transparent 0,#000 10%,#000 90%,transparent 100%)}
      .switch{position:absolute;left:8px;top:8px;z-index:3;width:36px;height:36px;padding:0;border:0;border-radius:50%;cursor:pointer;
        display:flex;align-items:center;justify-content:center;color:var(--secondary-text-color);
        background:color-mix(in srgb,var(--card-background-color,#1c1c1c) 65%,transparent);backdrop-filter:blur(6px)}
      .switch:hover{color:var(--primary-text-color)} .switch ha-icon{--mdc-icon-size:20px}
      .weather{position:absolute;right:10px;top:10px;z-index:3;display:flex;align-items:center;gap:4px;padding:4px 9px;border-radius:14px;
        font-size:12px;font-weight:500;color:var(--primary-text-color);
        background:color-mix(in srgb,var(--card-background-color,#1c1c1c) 55%,transparent);backdrop-filter:blur(6px)}
      .weather ha-icon{--mdc-icon-size:16px;color:#f7b731}
      .weather.cool ha-icon{color:#7ab8ff}
      /* One-line live summary above the house: clickable trigger for flagship "What's Happening" modal. */
      .hero-head{position:relative;z-index:2;display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:6px 8px;
        padding:12px 52px 2px;min-height:28px;text-align:center;border:0;background:none;width:100%;font:inherit;cursor:pointer;color:inherit}
      .hero-head:hover .status-cta{opacity:1}
      /* A row of its own: beside it the buttons ran under the weather. */
      .status-pill{display:inline-flex;align-items:center;gap:7px;max-width:100%;flex:0 0 100%;box-sizing:border-box;justify-content:center;padding:0 24px}
      .status-dot{width:8px;height:8px;border-radius:50%;flex:none;background:var(--sc,var(--secondary-text-color));
        box-shadow:0 0 8px color-mix(in srgb,var(--sc,transparent) 75%,transparent)}
      .status-text{font-size:clamp(15px,4.2cqw,18px);font-weight:600;letter-spacing:.01em;color:var(--primary-text-color);line-height:1.25}
      .status-reason{font-size:11px;font-weight:500;padding:2px 8px;border-radius:10px;color:var(--secondary-text-color);
        background:color-mix(in srgb,var(--secondary-text-color) 16%,transparent);white-space:nowrap}
      .status-cta{display:inline-flex;align-items:center;gap:3px;font-size:11.5px;font-weight:500;color:#7db4ff;opacity:.85;white-space:nowrap}
      :host(.light) .status-cta{color:#075985;opacity:1}
      /* Native EnergyLIB / Home Assistant adaptive "What's Happening" modal */
      .wh-backdrop{position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;padding:16px;
        background:rgba(15,23,42,.34);backdrop-filter:blur(8px)}
      .wh-modal{width:min(440px,100%);max-height:min(90dvh,800px);overflow-y:auto;border-radius:22px;padding:18px 18px 16px;
        color:var(--primary-text-color,#1e293b);
        scrollbar-width:thin;scrollbar-color:color-mix(in srgb,var(--secondary-text-color,#888) 32%,transparent) transparent;
        background:linear-gradient(180deg,color-mix(in srgb,var(--primary-color,#03a9f4) 7%,var(--card-background-color,#fff)) 0%,var(--card-background-color,#fff) 118px);
        border:1px solid color-mix(in srgb,var(--divider-color,#cbd5e1) 75%,transparent);
        box-shadow:0 20px 54px rgba(15,23,42,.18),0 4px 14px rgba(15,23,42,.06);display:flex;flex-direction:column;gap:12px}
      .wh-modal::-webkit-scrollbar{width:5px} .wh-modal::-webkit-scrollbar-thumb{background:color-mix(in srgb,var(--secondary-text-color,#888) 32%,transparent);border-radius:999px}
      .wh-head{display:flex;align-items:center;justify-content:space-between;gap:12px}
      .wh-head h3{margin:0;font-size:15.5px;font-weight:650;color:var(--primary-text-color,#1e293b);display:inline-flex;align-items:center;gap:7px}
      .wh-head h3::before{content:"";width:8px;height:8px;border-radius:50%;flex:none;background:var(--primary-color,#03a9f4)}
      .wh-close{width:30px;height:30px;border:0;border-radius:50%;cursor:pointer;
        background:color-mix(in srgb,var(--secondary-text-color,#64748b) 10%,transparent);color:var(--secondary-text-color,#64748b);
        font-size:19px;line-height:1;display:flex;align-items:center;justify-content:center}
      .wh-close:hover{background:color-mix(in srgb,var(--secondary-text-color,#64748b) 18%,transparent);color:var(--primary-text-color,#0f172a)}
      .wh-story{font-size:15.5px;line-height:1.65;font-weight:500;color:var(--primary-text-color,#1e293b);margin:2px 0 0}
      .wh-sun{color:var(--ink-primary,var(--primary-color,#0284c7));font-weight:600}
      .wh-disclaimer{font-size:11.5px;color:var(--secondary-text-color,#64748b);opacity:.78;margin-top:-4px}
      .wh-alert{border-radius:14px;padding:10px 12px;display:flex;flex-direction:column;gap:4px;
        border:1px solid color-mix(in srgb,#f59e0b 32%,transparent);
        background:color-mix(in srgb,#f59e0b 10%,var(--card-background-color,#fff))}
      .wh-alert.fault{border-color:color-mix(in srgb,#ef4444 34%,transparent);
        background:color-mix(in srgb,#ef4444 10%,var(--card-background-color,#fff))}
      .wh-alert-ttl{display:flex;align-items:center;gap:6px;font-size:13px;font-weight:650;color:#b45309}
      .wh-alert.fault .wh-alert-ttl{color:#dc2626}
      .wh-alert-dot{width:17px;height:17px;border-radius:50%;flex:none;display:inline-flex;align-items:center;justify-content:center;font-size:11px;font-weight:800;color:#fff;background:#f59e0b}
      .wh-alert.fault .wh-alert-dot{background:#ef4444}
      .wh-alert-body{font-size:12px;line-height:1.5;color:var(--secondary-text-color,#475569)}
      .wh-chart-box{border-radius:16px;padding:13px 14px 12px;
        background:color-mix(in srgb,var(--secondary-text-color,#64748b) 6%,var(--card-background-color,#fff));
        border:1px solid color-mix(in srgb,var(--divider-color,#cbd5e1) 60%,transparent)}
      .wh-chart-title{font-size:13px;font-weight:650;color:var(--primary-text-color,#1e293b);margin-bottom:2px}
      .wh-chart-sub{font-size:11.5px;color:var(--secondary-text-color,#64748b);margin-bottom:8px}
      .wh-chart{min-height:144px} .wh-chart svg{position:static;width:100%;height:144px;display:block;overflow:visible}
      .wh-chart text{font-size:9.5px;fill:var(--secondary-text-color,#64748b)}
      .wh-none{display:flex;align-items:center;justify-content:center;min-height:144px;font-size:13px;color:var(--secondary-text-color,#64748b)}
      .wh-legend{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}
      .wh-leg{display:inline-flex;align-items:center;gap:5px;font-size:11.5px;font-weight:500;color:var(--primary-text-color,#334155);
        padding:4px 10px;border-radius:999px;background:var(--card-background-color,#fff);
        border:1px solid color-mix(in srgb,var(--divider-color,#cbd5e1) 65%,transparent)}
      .wh-leg i{width:7px;height:7px;border-radius:50%;background:var(--c)}
      .wh-nav{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px;border-radius:999px;
        background:color-mix(in srgb,var(--secondary-text-color,#64748b) 9%,transparent)}
      .wh-nav button{width:30px;height:30px;border:0;border-radius:50%;cursor:pointer;
        background:var(--card-background-color,#fff);color:var(--primary-text-color,#1e293b);box-shadow:0 1px 3px rgba(0,0,0,.08);font-size:16px}
      .wh-nav button:disabled{opacity:.35;cursor:default;box-shadow:none}
      .wh-nav-mid{text-align:center} .wh-nav-mid b{display:block;font-size:13px;font-weight:650;color:var(--primary-text-color,#1e293b)} .wh-nav-mid span{font-size:11px;color:var(--secondary-text-color,#64748b)}
      /* Both views stay in the layout, one above the other: the card is always as tall as the
         taller one, so switching moves nothing, and the house spreads over that height. */
      #views{display:grid;position:relative} #house,#diagram{grid-area:1/1;align-self:center;min-width:0}
      #house{align-self:stretch;display:flex;flex-direction:column;background-image:var(--sky)}
      /* Opacity hides the whole layer at once: HA's ha-card inside the diagram fades its own
         visibility over 0.3 s, so visibility alone left both views showing on quick switches. */
      .under{visibility:hidden;opacity:0;pointer-events:none}
      energylib-flow{display:block;width:100%;--ha-card-border-width:0;--ha-card-box-shadow:none;--ha-card-background:transparent;--ha-card-border-radius:0}
      /* Running state, bottom left of the card in both views; a tap opens its history. */
      .chips{position:absolute;left:12px;bottom:12px;z-index:2;display:flex;gap:6px}
      /* Beside the circles there is room for one above the other only. */
      .chips.stacked{flex-direction:column;align-items:flex-start;max-width:36%}
      .chips.stacked .chip{max-width:100%;box-sizing:border-box} .chip i{flex:none}
      .chips.stacked span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .chip.mode i{background:#ff9f43} .chip.mode{color:var(--primary-text-color);background:color-mix(in srgb,var(--secondary-text-color) 20%,transparent)}
      .chip{display:flex;align-items:center;gap:6px;padding:3px 10px;border:0;border-radius:12px;
        font:inherit;font-size:12px;cursor:pointer;color:var(--c-ink,var(--c,var(--secondary-text-color)));background:color-mix(in srgb,var(--c,#888) 16%,transparent)}
      ${INK_CSS}
      .chip i{width:7px;height:7px;border-radius:50%;background:currentColor}
      @media (max-width:767px),(pointer:coarse){
        .chips:not(.stacked) .chip{position:relative} .chips:not(.stacked) .chip::after{content:"";position:absolute;inset:-10px -3px}}
      .stage{position:relative;flex:1 1 auto;width:100%;max-width:760px;margin:0 auto;display:flex;flex-direction:column;container-type:inline-size}
      /* Tighten top/bottom spacers so the house dominates the hero card on desktop and phone alike. */
      .stage::before{content:"";flex:0.4 0 0} .stage::after{content:"";flex:0.4 0 0}
      .pic{position:relative;flex:none;width:100%;aspect-ratio:${HOUSE_W}/${HOUSE_H}}
      img,svg{position:absolute;inset:0;width:100%;height:100%}
      img{object-fit:contain;user-select:none;pointer-events:none}
      .route{display:none} .route.on{display:inline}
      .route polyline,.route path{fill:none;stroke-linecap:round;stroke-linejoin:round}
      .tube{stroke:var(--flow-a);stroke-width:5;opacity:.45}
      .halo{stroke:var(--flow-b);stroke-width:18;opacity:.5}
      .pulse{stroke:var(--flow-b);stroke-width:6}
      .route .pulse:nth-of-type(3){stroke:var(--flow-a)}
      .head{stroke:var(--head);stroke-width:8}
      /* Live battery cabinet SOC volume fill */
      .bat-fx{opacity:0;transition:opacity .35s ease} .bat-fx.on{opacity:1}
      .bat-front{fill:var(--bat-c,#4fd1c5);fill-opacity:.68;transition:fill .35s ease}
      .bat-side{fill:var(--bat-c,#4fd1c5);fill-opacity:.44;transition:fill .35s ease}
      :host(.light) .bat-front{fill-opacity:.60} :host(.light) .bat-side{fill-opacity:.38}
      .bat-glow{fill:var(--bat-c,#4fd1c5);fill-opacity:0;transition:fill .35s ease,fill-opacity .35s ease}
      .bat-fx.active .bat-glow{fill-opacity:.45;animation:bat-breathe 2.8s ease-in-out infinite}
      .bat-edge{fill:none;stroke:#fff;stroke-opacity:.9;stroke-width:2.5;stroke-linecap:round;stroke-linejoin:round}
      .bat-leader{stroke:color-mix(in srgb,var(--primary-text-color) 28%,transparent);stroke-width:1.6;fill:none}
      .bat-anchor{fill:var(--bat-c,#4fd1c5)}
      @keyframes bat-breathe{0%,100%{fill-opacity:.22}50%{fill-opacity:.55}}
      /* Battery self-heating thermal aura + rising heat waves */
      .bat-heat{opacity:0;pointer-events:none;transition:opacity .45s ease}
      .bat-heat.on{opacity:1}
      .heat-aura{fill:url(#hf-heat-aura);animation:heat-breathe 2.4s ease-in-out infinite}
      .bat-heat:not(.on) .heat-aura,.bat-heat:not(.on) .heat-wave{animation:none}
      .heat-wave{fill:none;stroke:url(#hf-heat-wave);stroke-width:3.2;stroke-linecap:round;opacity:0;animation:heat-rise 2.4s ease-out infinite}
      .heat-wave.w2{animation-delay:.8s} .heat-wave.w3{animation-delay:1.6s}
      @keyframes heat-breathe{0%,100%{opacity:.55;transform:scale(.96);transform-box:fill-box;transform-origin:center}50%{opacity:1;transform:scale(1.06);transform-box:fill-box;transform-origin:center}}
      @keyframes heat-rise{0%{opacity:0;transform:translateY(20px)}22%{opacity:.88}78%{opacity:.55}100%{opacity:0;transform:translateY(-36px)}}
      /* PV panel solar shimmer */
      .pv-fx{opacity:0;transition:opacity .6s ease} .pv-fx.on{opacity:var(--pv-o,.85)}
      .pv-tint{fill:url(#hf-pv-grad)}
      .pv-sheen{fill:url(#hf-sheen-grad);transform-box:fill-box;animation:pv-sweep 5.6s ease-in-out infinite}
      .pv-fx:not(.on) .pv-sheen{animation:none}
      @keyframes pv-sweep{0%{transform:translateX(-460px)}55%,100%{transform:translateX(560px)}}
      /* Evening / night warm window glow when the home draws power */
      .win-fx{opacity:0;transition:opacity .8s ease} .win-fx.on{opacity:var(--win-o,.55)}
      .win-halo polygon{fill:#ffb347;fill-opacity:.42}
      .win-glass polygon{fill:#ffd685;fill-opacity:.26}
      :host(.light) .win-halo polygon{fill-opacity:.22} :host(.light) .win-glass polygon{fill-opacity:.14}
      /* EV cable pulse inside the garage */
      .ev-cable .tube{stroke:#28c78a;stroke-width:4;opacity:.45}
      .ev-cable .pulse{stroke:#7ef2d6;stroke-width:5}
      .ev-cable .head{stroke:#fff;stroke-width:6}
      /* Three equal columns about the card's middle, clear of the switch button. */
      .metric{position:absolute;top:1.5%;width:23.4%;height:15%;padding:0;border:0;background:none;color:inherit;
        font:inherit;text-align:center;cursor:pointer;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px}
      .metric + .metric{border-left:2px dashed color-mix(in srgb,var(--secondary-text-color) 40%,transparent)}
      .num{color:var(--primary-text-color);white-space:nowrap}
      .num b{font-size:clamp(17px,6cqw,30px);font-weight:600} .num small{font-size:12px;margin-left:2px;color:var(--secondary-text-color)}
      .name{font-size:13px;line-height:1.15;max-width:100%;color:var(--secondary-text-color)}
      .metric.missing .name{color:#e53935}
      .battery{position:absolute;left:66%;top:79%;padding:0;border:0;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer;
        display:flex;flex-direction:column;gap:2px;text-shadow:0 1px 3px color-mix(in srgb,var(--card-background-color,#000) 80%,transparent)}
      .battery .state-row{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}
      .battery .state,.ev .state{font-size:13px;color:var(--secondary-text-color)}
      .heat-pill{display:inline-flex;align-items:center;gap:4px;padding:1px 7px;border-radius:999px;font-size:11px;font-weight:600;line-height:1.4;
        color:#ff8a4c;background:rgba(255,107,53,.18);border:1px solid rgba(255,107,53,.35);white-space:nowrap}
      :host(.light) .heat-pill{color:#c2410c;background:rgba(255,107,53,.14);border-color:rgba(234,88,12,.35)}
      .heat-pill::before{content:"";width:5px;height:5px;border-radius:50%;background:#ff6b35;animation:bat-breathe 1.6s ease-in-out infinite}
      .battery.charging .state{color:${ink("#38d39f")}} .battery.discharging .state{color:${ink("#ff9f43")}}
      .ev.charging .state{color:${ink("#38d39f")}}
      .battery .line,.ev .line{display:flex;align-items:baseline;gap:10px;white-space:nowrap}
      .battery .soc{font-size:clamp(16px,5cqw,24px);font-weight:600;color:var(--primary-text-color)}
      .battery .pw,.ev .pw{font-size:clamp(14px,4.4cqw,20px);font-weight:600;color:var(--primary-text-color)}
      .battery small,.ev small{font-size:12px;font-weight:400;margin-left:1px;color:var(--secondary-text-color)}
      .battery.missing .state{color:#e53935}
      .ev{position:absolute;left:28%;top:71%;padding:0;border:0;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer;
        display:flex;flex-direction:column;gap:2px;text-shadow:0 1px 3px color-mix(in srgb,var(--card-background-color,#000) 80%,transparent)}
      .notice,.hint{font-size:12px;line-height:1.5;color:var(--secondary-text-color);padding:0 16px 10px}
      .notice{font-size:13px;padding:4px 16px 12px;text-align:center}
      /* The running chip sits bottom left of the card: text under the house starts
         to its right, so the two never overlap. */
      :host(.chip-on){--chips-inset:var(--chips-w,96px)}
      :host(.chip-on) .notice,:host(.chip-on) .hint{padding-left:var(--chips-inset)}
      [hidden]{display:none!important}
      @media (prefers-reduced-motion:reduce){.halo,.pulse,.head,.pv-sheen{display:none;animation:none}.bat-fx.active .bat-glow,.heat-aura,.heat-wave,.heat-pill::before{animation:none}.tube{opacity:.85}}
    </style>
    <ha-card><button class="switch" id="switch"><ha-icon id="switch-icon"></ha-icon></button>
      <div class="weather" id="weather" hidden><ha-icon id="weather-icon"></ha-icon><span id="weather-temp"></span></div>
      <div class="chips" id="chips"><button class="chip" id="chip" hidden><i></i><span id="chip-text"></span></button>
        <button class="chip mode" id="mode" hidden><i></i><span id="mode-text"></span></button></div>
      <div id="views"><div id="house">
        <button type="button" class="hero-head" id="hero-head" hidden><span class="status-pill"><i class="status-dot" id="status-dot"></i><span class="status-text" id="status-text"></span></span><span class="status-reason" id="status-reason" hidden></span><span class="status-cta" id="status-cta"></span></button>
        <div class="stage" id="stage">
        <div class="pic"><img id="img" alt="">
        <svg viewBox="0 0 ${HOUSE_W} ${HOUSE_H}" role="img"><title id="aria"></title>
          <defs>
            <filter id="hf-glow" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="6"/></filter>
            <filter id="hf-bat-glow" x="-60%" y="-60%" width="220%" height="220%"><feGaussianBlur stdDeviation="12"/></filter>
            <filter id="hf-win-glow" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="10"/></filter>
            <clipPath id="hf-pv-clip"><polygon points="${pts(HOUSE_PV)}"/></clipPath>
            <linearGradient id="hf-pv-grad" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stop-color="#ffd56b" stop-opacity=".24"/><stop offset="60%" stop-color="#7ef2d6" stop-opacity=".08"/><stop offset="100%" stop-color="#ffd56b" stop-opacity=".14"/>
            </linearGradient>
            <linearGradient id="hf-sheen-grad" x1="0" y1="0" x2="1" y2="0.25">
              <stop offset="0%" stop-color="#fff" stop-opacity="0"/><stop offset="50%" stop-color="#fff9db" stop-opacity=".34"/><stop offset="100%" stop-color="#fff" stop-opacity="0"/>
            </linearGradient>
            <radialGradient id="hf-heat-aura" cx="50%" cy="56%" r="55%">
              <stop offset="0%" stop-color="#ff6b35" stop-opacity=".62"/>
              <stop offset="52%" stop-color="#ff9f43" stop-opacity=".28"/>
              <stop offset="100%" stop-color="#ff6b35" stop-opacity="0"/>
            </radialGradient>
            <linearGradient id="hf-heat-wave" x1="0" y1="1" x2="0" y2="0">
              <stop offset="0%" stop-color="#ff5722" stop-opacity=".1"/>
              <stop offset="45%" stop-color="#ff8a4c" stop-opacity=".95"/>
              <stop offset="100%" stop-color="#ffd166" stop-opacity=".15"/>
            </linearGradient>
          </defs>
          <g class="win-fx" id="win-fx"><g class="win-halo" filter="url(#hf-win-glow)">${winPolys}</g><g class="win-glass">${winPolys}</g></g>
          <g class="pv-fx" id="pv-fx" clip-path="url(#hf-pv-clip)">
            <polygon class="pv-tint" points="${pts(HOUSE_PV)}"/>
            <rect class="pv-sheen" x="620" y="190" width="150" height="250" transform="skewX(-24)"/>
          </g>
          <g class="bat-fx" id="bat-fx">
            <polygon class="bat-glow" id="bat-glow" filter="url(#hf-bat-glow)"/>
            <polygon class="bat-front" id="bat-front"/>
            <polygon class="bat-side" id="bat-side"/>
            <polyline class="bat-edge" id="bat-edge"/>
            <line class="bat-leader" x1="814" y1="658" x2="814" y2="708"/>
            <circle class="bat-anchor" cx="814" cy="658" r="3"/>
          </g>
          <g class="bat-heat" id="bat-heat">
            <ellipse class="heat-aura" cx="820" cy="620" rx="68" ry="60"/>
            <path class="heat-wave w1" d="M 800 632 Q 794 614 801 598 Q 807 582 800 564"/>
            <path class="heat-wave w2" d="M 822 636 Q 816 618 823 600 Q 829 584 822 566"/>
            <path class="heat-wave w3" d="M 844 630 Q 839 612 845 596 Q 851 580 844 562"/>
          </g>
          <g class="route ev-cable" id="route-ev">
            <path class="tube" d="${HOUSE_EV_CABLE}"/>
            <path class="pulse" d="${HOUSE_EV_CABLE}" pathLength="100" stroke-dasharray="22 200">${anim}</path>
            <path class="head" d="${HOUSE_EV_CABLE}" pathLength="100" stroke-dasharray="4 200">${anim}</path>
          </g>
          <g id="routes">${Object.entries(HOUSE_ROUTES).map(route).join("")}</g></svg>
        <button class="ev" id="ev" hidden><span class="state" id="ev-state"></span>
          <span class="line"><span class="pw" id="ev-pw"></span></span></button>
        <button class="battery" id="battery"><span class="state-row"><span class="state" id="bat-state"></span><span class="heat-pill" id="bat-heat-pill" hidden></span></span>
          <span class="line"><span class="soc" id="bat-soc"></span><span class="pw" id="bat-pw"></span></span></button></div>
        ${metric("load", 14.9)}${metric("grid", 38.3)}${metric("solar", 61.7)}
      </div>
      <div class="notice" id="notice" hidden></div><div class="hint" id="hint" hidden></div></div>
      <div id="diagram" class="under"></div></div></ha-card>
      <div class="wh-backdrop" id="wh-backdrop" hidden><div class="wh-modal" id="wh-modal" role="dialog" aria-modal="true"></div></div>`;
    this.$ = (id) => root.getElementById(id);
    this._whOpen = false;
    this.$("hero-head").addEventListener("click", () => this.openWhatHappening());
    this.$("wh-backdrop").addEventListener("click", (e) => {
      if (e.target === this.$("wh-backdrop")) this.closeWhatHappening();
    });
    // House picture or the circle diagram: the viewer's choice, kept in this browser.
    let view = "house";
    try { view = localStorage.getItem(HOUSE_VIEW_KEY) === "diagram" ? "diagram" : "house"; } catch (e) { /* no storage */ }
    this.showView(view);
    this.$("switch").addEventListener("click", () => {
      const next = this.view === "house" ? "diagram" : "house";
      try { localStorage.setItem(HOUSE_VIEW_KEY, next); } catch (e) { /* no storage */ }
      this.showView(next);
    });
    const open = (key) => () => this.dispatchEvent(
      new CustomEvent("hass-more-info", { detail: { entityId: this.config[key] }, bubbles: true, composed: true })
    );
    // A part with more readings (12-04: PV strings, the grid's phases, the battery's
    // cells) opens them in a sheet over the page; one reading opens HA's own dialog.
    const detail = (node, key) => () => (this.config.details?.[node] ? this.openDetail(node) : open(key)());
    this.$("metric-load").addEventListener("click", detail("load", "load_entity"));
    this.$("metric-grid").addEventListener("click", detail("grid", "grid_entity"));
    this.$("metric-solar").addEventListener("click", detail("solar", "solar_entity"));
    this.$("battery").addEventListener("click", detail("battery", "battery_entity"));
    this.$("ev").addEventListener("click", () => (this.config.details?.ev ? this.openDetail("ev") : null));
    this.$("chip").addEventListener("click", open("running_entity"));
    this.$("mode").addEventListener("click", open(this.config.mode_select_entity ? "mode_select_entity" : "mode_entity"));
  }

  openDetail(node) {
    const d = this.config.details[node];
    const body = document.createElement("energylib-detail-list");
    // HA's own dialog replaces the sheet (never one dialog over the other).
    const more = (entityId) => {
      this.sheet?.close(false);
      this.dispatchEvent(new CustomEvent("hass-more-info", { detail: { entityId }, bubbles: true, composed: true }));
    };
    body.setConfig({
      groups: d.groups, hint: d.hint, device_name: this.config.device_name, more,
      device: this.config.device_path ? () => {
        this.sheet?.close(false);
        history.pushState({ from: `${location.pathname}${location.search}` }, "", this.config.device_path);
        window.dispatchEvent(new CustomEvent("location-changed", { detail: { replace: false } }));
      } : null,
    });
    this.sheet = EnergyLibSheet.open({ title: d.title, icon: d.icon, body, owner: this });
    this.sheet.hass = this._hass;
  }

  // Frameless on a phone: reach the screen edges past the page's side padding.
  // Only on a phone-width page; on a tablet the column stays centred.
  bleed() {
    if (!this.config?.frameless) return;
    this.style.removeProperty("--bleed-top");
    this.style.removeProperty("--bleed-left");
    this.style.removeProperty("--bleed-right");
    this.style.removeProperty("margin-top");
    const r = this.getBoundingClientRect();
    const right = window.innerWidth - r.right;
    if (!r.width || window.innerWidth >= 768 || r.left > 32 || right > 32) return;
    this.style.setProperty("--bleed-left", `${Math.max(r.left, 0)}px`);
    this.style.setProperty("--bleed-right", `${Math.max(right, 0)}px`);
    // Pull <ha-card> flush against HA's top .header bottom edge using closed-loop measurement.
    let cur = this, header = null, scrolled = (window.scrollY || 0) > 2;
    while (cur) {
      if (cur.scrollTop > 2) scrolled = true;
      if (cur.tagName === "HUI-ROOT") {
        header = cur.shadowRoot?.querySelector(".toolbar") || cur.shadowRoot?.querySelector(".header");
        break;
      }
      cur = cur.parentElement || cur.getRootNode?.()?.host;
    }
    if (!header && typeof document !== "undefined") {
      const hr = document.querySelector("home-assistant")
        ?.shadowRoot?.querySelector("home-assistant-main")
        ?.shadowRoot?.querySelector("partial-panel-resolver")
        ?.querySelector("ha-panel-lovelace")
        ?.shadowRoot?.querySelector("hui-root");
      header = hr?.shadowRoot?.querySelector(".toolbar") || hr?.shadowRoot?.querySelector(".header") || null;
    }
    const card = this.shadowRoot?.querySelector("ha-card") || this;
    if (header && !scrolled) {
      const hdrBot = header.getBoundingClientRect().bottom;
      const gap = Math.ceil(card.getBoundingClientRect().top - hdrBot);
      if (gap > 0 && gap <= 72) {
        this._bleedTop = gap;
        this.style.setProperty("--bleed-top", `${gap}px`);
        // Closed-loop check: if negative margin on ha-card didn't close the full gap, compensate.
        const rem = Math.ceil(card.getBoundingClientRect().top - hdrBot);
        if (rem > 0 && gap + rem <= 72) {
          this._bleedTop = gap + rem;
          this.style.setProperty("--bleed-top", `${this._bleedTop}px`);
          if (Math.ceil(card.getBoundingClientRect().top - hdrBot) > 0) {
            this.style.removeProperty("--bleed-top");
            this.style.marginTop = `-${gap}px`;
            this._bleedHost = gap;
          } else {
            this._bleedHost = 0;
          }
        } else {
          this._bleedHost = 0;
        }
      } else {
        this._bleedTop = 0;
        this._bleedHost = 0;
      }
    } else if (this._bleedHost > 0) {
      this.style.marginTop = `-${this._bleedHost}px`;
    } else if (this._bleedTop > 0) {
      this.style.setProperty("--bleed-top", `${this._bleedTop}px`);
    }
  }

  connectedCallback() {
    this.onResize = this.onResize || (() => this.bleed());
    window.addEventListener("resize", this.onResize);
    if (typeof ResizeObserver !== "undefined") {
      this._bleedRo = this._bleedRo || new ResizeObserver(() => this.bleed());
      this._bleedRo.observe(this);
    }
    requestAnimationFrame(() => this.bleed());
    this._bleedTimer = setTimeout(() => this.bleed(), 250);
  }

  disconnectedCallback() {
    window.removeEventListener("resize", this.onResize);
    this._bleedRo?.disconnect();
    if (this._bleedTimer) { clearTimeout(this._bleedTimer); this._bleedTimer = null; }
    this.closeWhatHappening(false);
  }

  showView(view) {
    this.view = view;
    const diagram = view === "diagram";
    if (!this.diagram) {
      // The circle card, inside this card, with the same entities and texts.
      this.diagram = document.createElement("energylib-flow");
      this.diagram.setConfig({ ...this.config, title: "", embedded: true });
      this.$("diagram").append(this.diagram);
      if (this._hass) this.diagram.hass = this._hass;
    }
    // Both views share one grid cell and keep their place in it.
    this.$("house").classList.toggle("under", diagram);
    this.$("diagram").classList.toggle("under", !diagram);
    this.$("chips").classList.toggle("stacked", diagram);
    this.$("switch-icon").setAttribute("icon", diagram ? "mdi:home-lightning-bolt-outline" : "mdi:chart-donut");
    const label = diagram ? this.text.toHouse : this.text.toDiagram;
    this.$("switch").setAttribute("aria-label", label || "");
    this.$("switch").title = label || "";
  }

  set hass(hass) {
    this._hass = hass;
    if (this.diagram) this.diagram.hass = hass;
    if (this.sheet) this.sheet.hass = hass;
    const t = this.text;
    const dark = Boolean(hass.themes?.darkMode);
    this.classList.toggle("light", !dark);
    const phase = skyPhase(hass);
    this.classList.toggle("sky-dusk", phase === "dusk");
    this.classList.toggle("sky-night", phase === "night");
    const weather = homeWeather(hass);
    this.$("weather").hidden = !weather;
    if (weather) {
      this.$("weather").classList.toggle("cool", weather.dim || weather.state === "clear-night");
      this.$("weather-icon").setAttribute("icon", weather.icon);
      this.$("weather-temp").textContent = weather.temp;
    }
    const src = HOUSE_IMAGES[dark ? "dark" : "light"];
    if (this.$("img").getAttribute("src") !== src) this.$("img").setAttribute("src", src);
    const m = houseModel(hass, this.config);
    // The house always shows; without readings the values read "--", nothing
    // flows and one line under the picture says why.
    this.$("notice").hidden = m.ready;
    // Running state in HA's words: green on grid, orange off grid, grey otherwise.
    const running = hass.states[this.config.running_entity];
    const runningKnown = running && !["unavailable", "unknown"].includes(running.state);
    this.$("chip").hidden = !m.ready || !runningKnown;
    // The EMS mode in HA's words beside it (the selector's own names).
    const mode = hass.states[this.config.mode_entity];
    const modeKnown = m.ready && mode && !["unavailable", "unknown"].includes(mode.state);
    this.$("mode").hidden = !modeKnown;
    if (modeKnown) {
      this.$("mode-text").textContent = hass.localize?.(`component.energylib.entity.select.home_mode.state.${mode.state}`)
        || (hass.formatEntityState ? hass.formatEntityState(mode) : mode.state);
    }
    this.classList.toggle("chip-on", !this.$("chip").hidden || modeKnown);
    const chipsKey = `${this.$("chip").hidden}|${this.$("chip-text").textContent}|${this.$("mode").hidden}|${this.$("mode-text").textContent}`;
    if (chipsKey !== this.chipsKey) {
      this.chipsKey = chipsKey;
      // Their width side by side, whichever way they stand now: the text wraps alike in both views.
      requestAnimationFrame(() => {
        const chips = [...this.$("chips").children].filter((c) => !c.hidden);
        const width = chips.reduce((sum, c) => sum + c.offsetWidth, 0) + 6 * Math.max(chips.length - 1, 0);
        this.style.setProperty("--chips-w", `${width + 24}px`);
      });
    }
    if (runningKnown) {
      this.$("chip-text").textContent = hass.formatEntityState ? hass.formatEntityState(running) : running.state;
      const color = { on_grid: "#38d39f", off_grid: "#ff9f43" }[running.state];
      if (color) { this.$("chip").style.setProperty("--c", color); this.$("chip").style.setProperty("--c-ink", ink(color)); }
      else { this.$("chip").style.removeProperty("--c"); this.$("chip").style.removeProperty("--c-ink"); }
    }
    if (!m.ready) {
      this.$("notice").textContent = t.unavailable || "";
      this.$("hint").hidden = true;
      for (const [id, name] of [["load", t.load], ["grid", t.grid], ["solar", t.solar]]) {
        this.$(`num-${id}`).textContent = "--";
        this.$(`unit-${id}`).textContent = "";
        this.$(`name-${id}`).textContent = name || "";
        this.$(`metric-${id}`).classList.remove("missing");
      }
      this.$("battery").classList.remove("missing");
      this.$("bat-state").textContent = t.batteryShort || "";
      this.$("bat-soc").textContent = "--";
      this.$("bat-pw").textContent = "";
      for (const id of Object.keys(HOUSE_ROUTES)) this.$(`route-${id}`).classList.remove("on");
      this.$("hero-head").hidden = true;
      this.$("bat-fx").classList.remove("on", "active");
      this.$("pv-fx").classList.remove("on");
      this.$("win-fx").classList.remove("on");
      this.$("route-ev").classList.remove("on");
      this.speeds = {};
      this.$("aria").textContent = `${t.aria || ""} ${t.unavailable || ""}`.trim();
      return;
    }
    const w = m.watts;
    const show = (id, watts, name, missing = false) => {
      const [num, unit] = splitWatts(watts);
      this.$(`num-${id}`).textContent = missing ? "--" : num;
      this.$(`unit-${id}`).textContent = missing ? "" : unit;
      this.$(`name-${id}`).textContent = name || "";
      this.$(`metric-${id}`).classList.toggle("missing", missing);
    };
    show("load", w.load, t.load);
    show("grid", w.grid, m.grid === "missing" ? t.gridMissing : t[m.grid], m.grid === "missing");
    show("solar", w.solar, t.solar);

    for (const k of ["missing", "charging", "discharging"]) this.$("battery").classList.toggle(k, m.battery === k);
    this.$("bat-state").textContent = m.battery === "missing" ? t.batteryMissing : t[m.battery] || "";
    const soc = m.soc === null || m.battery === "missing" ? null : Math.min(Math.max(m.soc, 0), 100);
    this.$("bat-soc").innerHTML = soc === null ? "" : `${Math.round(soc)}<small>%</small>`;
    const [num, unit] = splitWatts(w.battery);
    this.$("bat-pw").innerHTML = m.battery === "missing" ? "" : `${num}<small>${unit}</small>`;

    // 1) One-line status headline, derived from the same balanced power model as the cables.
    const kind = houseKind(m);
    const kindText = kind && (t.segKind?.[kind] || translate(hass, "dashboard").segKind?.[kind]);
    this.$("hero-head").hidden = !kindText;
    if (kindText) {
      this.$("status-text").textContent = kindText;
      this.$("status-dot").style.setProperty("--sc", SEG_KINDS[kind]?.color || "var(--secondary-text-color)");
      const reasons = t.segReason || translate(hass, "dashboard").segReason || {};
      const minSoc = this.config.min_soc_entity ? Number(hass.states[this.config.min_soc_entity]?.state) : NaN;
      const backupSoc = this.config.backup_soc_entity ? Number(hass.states[this.config.backup_soc_entity]?.state) : NaN;
      const floorSoc = Math.max(Number.isFinite(minSoc) ? minSoc : 0, Number.isFinite(backupSoc) ? backupSoc : 0);
      let reason = "";
      if (soc !== null && ["pv_export", "pv_sell", "pv"].includes(kind) && m.battery !== "charging" && soc >= 97) reason = reasons.bat_full || "";
      else if (soc !== null && kind === "grid" && m.battery !== "discharging" && floorSoc > 0 && soc <= floorSoc + 2) reason = reasons.bat_low || "";
      else if (modeKnown && mode.state === "backup" && m.battery !== "discharging") reason = reasons.mode_backup || "";
      else if (modeKnown && mode.state === "time_of_use" && ["grid_charge", "battery", "battery_export"].includes(kind)) reason = reasons.mode_tou || "";
      else if (modeKnown && mode.state === "remote" && ["grid_charge", "pv_charge", "battery", "battery_export"].includes(kind)) reason = reasons.mode_remote || "";
      this.$("status-reason").hidden = !reason;
      if (reason) this.$("status-reason").textContent = reason;
      this.$("status-cta").textContent = `✦ ${translate(hass, "happening").cta} ›`;
      this._lastModel = { m, kind, kindText, reason, soc };
    }

    // 2) Live 3D battery cabinet SOC fill + optional self-heating thermal effect.
    const heatRaw = this.config.battery_heating_entity ? String(hass.states[this.config.battery_heating_entity]?.state || "").toLowerCase() : "";
    const batHeating = m.battery !== "missing" && ["on", "heating", "true", "1"].includes(heatRaw);
    const batHeatFx = this.$("bat-heat");
    batHeatFx.classList.toggle("on", batHeating);
    const heatPill = this.$("bat-heat-pill");
    heatPill.hidden = !batHeating;
    if (batHeating) {
      const tMinState = this.config.battery_temp_min_entity ? hass.states[this.config.battery_temp_min_entity] : null;
      const tMinNum = tMinState ? Number(tMinState.state) : NaN;
      const tMinStr = Number.isFinite(tMinNum) ? ` · ${tMinNum.toFixed(1).replace(/\.0$/, "")}${tMinState.attributes?.unit_of_measurement || "°C"}` : "";
      heatPill.textContent = `${t.heating || translate(hass, "dashboard").heating || "Heating"}${tMinStr}`;
    }
    const batFx = this.$("bat-fx");
    const showBat = soc !== null && soc > 0;
    batFx.classList.toggle("on", showBat);
    batFx.classList.toggle("active", showBat && (m.battery === "charging" || m.battery === "discharging" || batHeating));
    if (showBat) {
      const lowLimit = this.config.min_soc_entity ? Number(hass.states[this.config.min_soc_entity]?.state) : NaN;
      const isLow = soc <= (Number.isFinite(lowLimit) ? Math.max(lowLimit, HOUSE_SOC_LOW) : HOUSE_SOC_LOW);
      const batColor = batHeating && m.battery === "standby"
        ? "#ff6b35"
        : isLow ? HOUSE_SOC_COLORS.low : (HOUSE_SOC_COLORS[m.battery] || HOUSE_SOC_COLORS.standby);
      batFx.style.setProperty("--bat-c", batColor);
      const face = socFace(Math.max(soc, 4));
      const ptStr = (p) => p.map((q) => q.map((n) => n.toFixed(1)).join(",")).join(" ");
      const frontStr = ptStr(face.front);
      this.$("bat-glow").setAttribute("points", frontStr);
      this.$("bat-front").setAttribute("points", frontStr);
      this.$("bat-side").setAttribute("points", ptStr(face.side));
      this.$("bat-edge").setAttribute("points", ptStr(face.edge));
    }

    // 3) State-reactive scene effects: PV solar shimmer, evening window warmth, EV cable pulse.
    const pvOn = m.routes.solar.direction > 0;
    const pvFx = this.$("pv-fx");
    pvFx.classList.toggle("on", pvOn);
    if (pvOn) {
      const pvStrength = Math.min(1, 0.4 + Math.log10(1 + w.solar / 1000) * 0.65) * (weather?.dim ? 0.55 : 1);
      pvFx.style.setProperty("--pv-o", pvStrength.toFixed(2));
    }
    const winOn = (phase === "night" || phase === "dusk") && w.load >= FLOW_TOLERANCE_W;
    const winFx = this.$("win-fx");
    winFx.classList.toggle("on", winOn);
    if (winOn) {
      const winStrength = Math.min(0.85, (phase === "night" ? 0.42 : 0.28) + Math.min(w.load / 3000, 1) * 0.35);
      winFx.style.setProperty("--win-o", winStrength.toFixed(2));
    }
    const evPowerIds = this.config.ev_power_entities || [];
    const evStatusIds = this.config.ev_status_entities || [];
    const hasEv = evPowerIds.length > 0 || evStatusIds.length > 0;
    const evWatts = evPowerIds.reduce((sum, id) => sum + Math.max(stateWatts(hass, id) || 0, 0), 0);
    const evEl = this.$("ev");
    evEl.hidden = !hasEv;
    if (hasEv) {
      const charging = evWatts >= FLOW_TOLERANCE_W;
      evEl.classList.toggle("charging", charging);
      const statusEntity = evStatusIds[0] && hass.states[evStatusIds[0]];
      const statusText = statusEntity && !["unknown", "unavailable"].includes(statusEntity.state) && hass.formatEntityState
        ? hass.formatEntityState(statusEntity) : (t.evCharger || "");
      this.$("ev-state").textContent = charging ? (t.charging || statusText) : (statusText || t.evCharger || "");
      const [evNum, evUnit] = splitWatts(evWatts);
      this.$("ev-pw").innerHTML = `${evNum}<small>${evUnit}</small>`;
    }
    const evRoute = this.$("route-ev");
    evRoute.classList.toggle("on", evWatts >= FLOW_TOLERANCE_W);
    if (evWatts >= FLOW_TOLERANCE_W) {
      const evDur = `${Math.max(0.9, 2.6 - Math.log10(1 + (evWatts / 1000) * 4) * 1.1).toFixed(2)}s`;
      if (this.speeds.ev !== evDur) {
        this.speeds.ev = evDur;
        for (const a of evRoute.querySelectorAll("animate")) {
          const len = Number(a.parentElement.getAttribute("stroke-dasharray").split(" ")[0]);
          a.setAttribute("values", `${len};${len - 122}`);
          a.setAttribute("dur", evDur);
        }
      }
    }

    for (const [id, r] of Object.entries(m.routes)) {
      const group = this.$(`route-${id}`);
      group.classList.toggle("on", r.direction !== 0);
      if (!r.direction) continue;
      // More power, faster pulses: about 1 s per 200 px at 5 kW, 3 s at 100 W.
      // A route's pieces share one speed, so the two grid pieces stay in step.
      const kw = r.watts / 1000;
      const perUnit = Math.max(1, 3.2 - Math.log10(1 + kw * 10) * 1.2) / 200;
      const length = HOUSE_ROUTES[id].reduce((sum, p) => sum + routeLength(p), 0);
      const dur = `${Math.max(0.8, length * perUnit).toFixed(2)}s`;
      const key = `${r.direction}:${dur}`;
      if (this.speeds[id] === key) continue; // rewriting a running animation restarts it
      this.speeds[id] = key;
      for (const a of group.querySelectorAll("animate")) {
        const len = Number(a.parentElement.getAttribute("stroke-dasharray").split(" ")[0]);
        // Every layer shares its leading edge, so the tail trails behind the head.
        // Forward: the dash end runs 0 -> 100 + tail; backward: its start runs 100 -> -tail.
        a.setAttribute("values", r.direction > 0 ? `${len};${len - 134}` : `-100;34`);
        a.setAttribute("dur", dur);
      }
    }
    const summary = [`${t.load} ${formatWatts(w.load)}`, `${m.grid === "missing" ? t.gridMissing : t[m.grid]} ${formatWatts(w.grid)}`,
      `${t.solar} ${formatWatts(w.solar)}`, `${m.battery === "missing" ? t.batteryMissing : t[m.battery]} ${formatWatts(w.battery)}`
      + (soc === null ? "" : ` ${Math.round(soc)}%`)];
    this.$("aria").textContent = `${t.aria || ""} ${summary.join(", ")}`.trim();
    const hint = this.$("hint");
    hint.hidden = m.negativeLoad === null;
    if (m.negativeLoad !== null) {
      hint.textContent = (t.negativeLoad || "").replace("{value}", `-${Math.round(-m.negativeLoad)} W`);
    }
  }

  openWhatHappening() {
    const info = this._lastModel;
    if (!info?.m?.ready || !this._hass || this._whOpen) return;
    this._whOpen = true;
    const h = translate(this._hass, "happening");
    const story = happeningText(this._hass, this.config, info);
    const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]);
    const w = info.m.watts, t = this.text;
    const legend = (key, name, watts) => `<span class="wh-leg" style="--c:${WH_COLORS[key]}"><i></i>${esc(name)} ${esc(formatWatts(watts))}</span>`;
    const alert = story.alert;
    const modal = this.$("wh-modal");
    modal.setAttribute("aria-label", h.title);
    modal.innerHTML = `<div class="wh-head"><h3>${esc(h.title)}</h3><button type="button" class="wh-close" id="wh-close" aria-label="×">×</button></div>
      <div class="wh-story"><span class="wh-sun">${esc(story.sun)}</span> ${esc(story.flow)} ${esc(story.conclusion)}</div>
      <div class="wh-disclaimer">${esc(h.note)}</div>
      ${alert ? `<div class="wh-alert ${alert.fault ? "fault" : ""}"><div class="wh-alert-ttl"><span class="wh-alert-dot">!</span><span>${esc(alert.title)}</span></div><div class="wh-alert-body">${esc(alert.guide)}</div></div>` : ""}
      <div class="wh-chart-box"><div class="wh-chart-title">${esc(info.kindText)}</div>
        <div class="wh-chart-sub">${esc(info.reason || "")}</div>
        <div class="wh-chart" id="wh-chart"></div>
        <div class="wh-legend">${legend("solar", t.solar, w.solar)}${legend("load", t.load, w.load)}
          ${info.m.battery !== "missing" ? legend("battery", t.batteryShort, w.battery) : ""}${legend("grid", t.grid, w.grid)}</div></div>
      <div class="wh-nav"><button type="button" id="wh-prev">‹</button><div class="wh-nav-mid"><b id="wh-span"></b></div><button type="button" id="wh-next">›</button></div>`;
    modal.querySelector("#wh-close").addEventListener("click", () => this.closeWhatHappening());
    modal.querySelector("#wh-prev").setAttribute("aria-label", h.earlier);
    modal.querySelector("#wh-next").setAttribute("aria-label", h.later);
    modal.querySelector("#wh-prev").addEventListener("click", () => this.drawHappening(this._whBack + 1));
    modal.querySelector("#wh-next").addEventListener("click", () => this.drawHappening(this._whBack - 1));
    this._onWhKey = (e) => { if (e.key === "Escape") this.closeWhatHappening(); };
    document.addEventListener("keydown", this._onWhKey);
    this.$("wh-backdrop").hidden = false;
    this._whRelease = closeOnBack(() => this.closeWhatHappening(false));
    this.drawHappening(0);
  }

  // The recorded power of two hours, `back` windows ago (0 = until now): real history,
  // or a line saying there is none.
  async drawHappening(back) {
    this._whBack = Math.min(Math.max(back, 0), WH_BACK_MAX);
    const at = this._whBack, hass = this._hass, c = this.config, t = this.text, h = translate(hass, "happening");
    const end = Date.now() - at * WH_SPAN_MS, start = end - WH_SPAN_MS;
    const lang = hass.locale?.language || undefined;
    const hm = (ms) => new Date(ms).toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit" });
    const modal = this.$("wh-modal"), box = modal.querySelector("#wh-chart");
    modal.querySelector("#wh-span").textContent = `${hm(start)}–${at ? hm(end) : h.now}`;
    modal.querySelector("#wh-prev").disabled = at >= WH_BACK_MAX;
    modal.querySelector("#wh-next").disabled = at === 0;
    const wanted = { solar: c.solar_entity, load: c.load_entity, battery: c.battery_entity, grid: c.grid_entity };
    let rows = null;
    try {
      rows = await hass.callWS({ type: "history/history_during_period", start_time: new Date(start).toISOString(),
        end_time: new Date(end).toISOString(), entity_ids: Object.values(wanted),
        minimal_response: true, no_attributes: true, significant_changes_only: false });
    } catch (e) { /* no recorder: said below */ }
    if (!this._whOpen || at !== this._whBack) return;
    const series = Object.entries(wanted).map(([key, id]) => {
      const points = curvePoints(rows?.[id], start, hass.states[id]?.attributes?.unit_of_measurement || "kW", false, WH_SPAN_MS);
      const last = points[points.length - 1];
      const held = last && !points.offline && last.t < WH_SPAN_MS - CURVE_BUCKET_MS;
      return { key, points: held ? holdUntil(points, WH_SPAN_MS, points.lastV) : points };
    }).filter((line) => line.points.length);
    if (!series.length) { box.innerHTML = `<div class="wh-none"></div>`; box.firstChild.textContent = h.noHistory; return; }
    const { min, max, step } = curveScale(series.flatMap((line) => line.points));
    const W = 380, H = 138, left = 30, right = 8, top = 14, bottom = 20;
    const x = (ms) => left + (ms / WH_SPAN_MS) * (W - left - right), y = (v) => top + ((max - v) / (max - min)) * (H - top - bottom);
    let grid = "";
    for (let v = min; v <= max + step / 2; v += step) {
      const value = Math.round(v * 100) / 100;
      grid += `<line x1="${left}" x2="${W - right}" y1="${y(value).toFixed(1)}" y2="${y(value).toFixed(1)}" stroke="var(--divider-color)" ${value === 0 ? "" : 'stroke-dasharray="2 3"'}/>`
        + `<text x="${left - 5}" y="${(y(value) + 3).toFixed(1)}" text-anchor="end">${value}</text>`;
    }
    const lines = series.map((line) => `<path d="${pointRuns(line.points).map((run) => run.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)} ${y(p.v).toFixed(1)}`).join(" ")).join(" ")}"`
      + ` fill="none" stroke="${WH_COLORS[line.key]}" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/>`).join("");
    box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${Object.keys(wanted).map((k) => (k === "battery" ? t.batteryShort : t[k])).join(", ")}: kW">`
      + `<text x="0" y="9">kW</text>${grid}${lines}<text x="${left}" y="${H - 4}">${hm(start)}</text><text x="${W - right}" y="${H - 4}" text-anchor="end">${hm(end)}</text></svg>`;
  }

  closeWhatHappening(stay = true) {
    if (!this._whOpen) return;
    this._whOpen = false;
    this.$("wh-backdrop").hidden = true;
    document.removeEventListener("keydown", this._onWhKey);
    this._whRelease?.(stay);
  }

  getCardSize() { return 6; }
  getGridOptions() { return { columns: 12, min_rows: 6 }; }
}

// One line on top while the inverter is offline, instead of a warning on every card.
class EnergyLibOfflineBanner extends HTMLElement {
  setConfig(config) {
    this.config = config;
    const root = this.shadowRoot || this.attachShadow({ mode: "open" });
    root.innerHTML = `<style>
      :host{display:block} :host([hidden]){display:none}
      .box{display:flex;gap:12px;align-items:flex-start;padding:12px 14px;border-radius:var(--ha-card-border-radius,12px);
        background:color-mix(in srgb,var(--warning-color,#ff9800) 14%,var(--card-background-color,#1c1c1c));
        border:1px solid color-mix(in srgb,var(--warning-color,#ff9800) 45%,transparent)}
      ha-icon{color:var(--warning-color,#ff9800);flex:none;margin-top:1px}
      b{display:block;font-size:15px} span{font-size:13px;color:var(--secondary-text-color);line-height:1.5}
    </style><div class="box" role="status"><ha-icon icon="mdi:lan-disconnect"></ha-icon>
      <div><b id="title"></b><span id="since"></span> <span id="help"></span></div></div>`;
    this.hidden = true;
  }

  set hass(hass) {
    const t = this.config.text || {};
    const ids = this.config.entities || [];
    const states = ids.map((id) => hass.states[id]);
    const offline = states.length > 0 && states.every((s) => !s || s.state === "unavailable");
    this.hidden = !offline;
    // HA asks hidden cards for no space: report it so the grid closes the gap.
    this.style.display = offline ? "" : "none";
    if (!offline) { this.lastSeen = undefined; return; }
    const root = this.shadowRoot;
    root.getElementById("title").textContent = t.title || "";
    root.getElementById("help").textContent = t.help || "";
    // "Last online": the last real reading in the recorded history of the first
    // power sensor (two days, values only). Statistics are no good here: they
    // carry the last value through hours HA itself was stopped.
    if (this.lastSeen === undefined && !this.looking && hass.callWS && ids[0]) {
      this.looking = true;
      const start = new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString();
      hass.callWS({ type: "history/history_during_period", start_time: start, entity_ids: [ids[0]],
        minimal_response: true, no_attributes: true, significant_changes_only: false })
        .then((r) => {
          const rows = (r?.[ids[0]] || []).filter((row) => Number.isFinite(Number(row.s)) && row.s !== "");
          const last = rows[rows.length - 1];
          this.lastSeen = last ? (last.lu ?? last.lc) * 1000 : null;
        })
        .catch(() => { this.lastSeen = null; })
        .finally(() => { this.looking = false; this.showSince(hass); });
    }
    this.showSince(hass);
  }

  showSince(hass) {
    const t = this.config.text || {};
    const lang = hass.locale?.language || hass.language || "en";
    const when = this.lastSeen ? new Date(this.lastSeen).toLocaleString(lang, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
    // null: looked, nothing in two days; undefined: still looking.
    const line = when ? (t.since || "").replace("{time}", when) : this.lastSeen === null ? t.long || "" : "";
    this.shadowRoot.getElementById("since").textContent = line ? `${line} ·` : "";
  }

  getCardSize() { return 1; }
  getGridOptions() { return { columns: 12 }; }
}

// Today in one card: how much the home used and roughly where it came from,
// with battery and grid in and out side by side. Values are today's change of
// the energy counters from HA's statistics, refreshed every five minutes.
const TODAY_KEYS = ["load", "solar", "import", "export", "charge", "discharge"];
const TODAY_COLORS = { solar: "#f7b731", battery: "#b28aff", grid: "#5299ff" };

// How much of the sun the home kept, in %, counted as Home Assistant's "self-consumed solar" gauge
// does. `hours`: [{solar, import, export, charge, discharge}] in kWh. Hour by hour the sun charges
// the battery first and is sold next; what leaves the battery is sun or bought power, whichever
// went in last; what is still in it counts for neither. null without any sun. Sun minus everything
// sold took battery power that was sold for sold sun (12-23).
function solarSelfUse(hours) {
  let kept = 0, sold = 0;
  const battery = []; // what is in it and where that came from; taken out last in, first out
  const sunIn = (kwh) => {
    let sun = 0;
    while (kwh > 0 && battery.length) {
      const top = battery[battery.length - 1], part = Math.min(kwh, top.kwh);
      if (top.sun) sun += part;
      kwh -= part;
      top.kwh -= part;
      if (top.kwh <= 0) battery.pop();
    }
    return sun;
  };
  for (const hour of hours || []) {
    const of = (key) => Math.max(Number(hour?.[key]) || 0, 0);
    const solar = of("solar"), bought = of("import"), exported = of("export"), charge = of("charge"), out = of("discharge");
    const used = Math.max(solar + bought + out - exported - charge, 0);
    const extra = Math.max(Math.min(charge, bought - used), 0); // bought beyond the use: into the battery
    const sunStored = Math.min(solar, charge - extra);
    const sunSold = Math.min(solar - sunStored, exported);
    const batterySold = Math.min(out, exported - sunSold);
    const gridStored = extra + Math.min(bought - extra, charge - extra - sunStored);
    const sunUsed = Math.min(used, solar - sunStored - sunSold);
    if (gridStored > 0) battery.push({ sun: false, kwh: gridStored });
    if (sunStored > 0) battery.push({ sun: true, kwh: sunStored });
    kept += sunUsed + sunIn(Math.min(out - batterySold, used - sunUsed));
    sold += sunSold + sunIn(batterySold);
  }
  return kept + sold > 0 ? Math.round((kept / (kept + sold)) * 100) : null;
}

// The day's hours for solarSelfUse, as far as HA has counted them; `entities`: {solar, import, ...}.
async function energyHours(hass, entities, start, end) {
  const ids = Object.entries(entities).filter(([, id]) => id);
  const r = await hass.callWS({ type: "recorder/statistics_during_period", start_time: start.toISOString(), end_time: end.toISOString(),
    statistic_ids: ids.map(([, id]) => id), period: "hour", types: ["change"], units: { energy: "kWh" } });
  const hours = new Map();
  for (const [key, id] of ids) {
    for (const row of r?.[id] || []) hours.set(row.start, { ...hours.get(row.start), [key]: row.change || 0 });
  }
  return [...hours.values()];
}

function todaySplit(v) {
  // Meters cannot say which source fed the home: grid import counts first,
  // then battery discharge, and solar covers the rest.
  const load = Math.max(v.load || 0, 0);
  const grid = Math.min(Math.max(v.import || 0, 0), load);
  const battery = Math.min(Math.max(v.discharge || 0, 0), load - grid);
  const solar = Math.max(Math.round((load - grid - battery) * 1000) / 1000, 0); // no 1e-16 leftovers
  // Before the first full hour with sun the day so far counts as one hour.
  return { load, solar, battery, grid, selfUse: solarSelfUse(v.hours) ?? solarSelfUse([v]) };
}

class EnergyLibTodayCard extends HTMLElement {
  setConfig(config) {
    this.config = config;
    const t = config.text || {};
    const root = this.shadowRoot || this.attachShadow({ mode: "open" });
    const pair = (id, icon, color, a, b) => `<button class="pair" id="${id}" style="--c:${color}">
        <div class="pair-body"><ha-icon icon="${icon}"></ha-icon>
          <div class="row"><b id="${id}-a">--</b><small>kWh</small></div><span>${a}</span>
          <div class="row"><b id="${id}-b">--</b><small>kWh</small></div><span>${b}</span></div>
        <div class="vbar"><i id="${id}-bar"></i></div></button>`;
    root.innerHTML = `<style>
      :host{display:block}
      ha-card{padding:14px 16px}
      .top{display:flex;align-items:center;gap:8px}
      .top ha-icon{color:#5299ff}
      .big{font-size:30px;font-weight:600;line-height:1} .unit{font-size:13px;color:var(--secondary-text-color)}
      .label{font-size:13px;color:var(--secondary-text-color);margin-left:auto}
      .bar{display:flex;height:8px;border-radius:4px;overflow:hidden;margin:14px 0 10px;background:var(--divider-color,#444)}
      .bar i{display:block;height:100%}
      .src{display:flex;justify-content:space-between;gap:8px;font-size:13px;color:var(--secondary-text-color)}
      .src span{display:flex;align-items:center;gap:4px;white-space:nowrap} .src b{color:var(--primary-text-color);font-size:15px}
      .src ha-icon{--mdc-icon-size:18px}
      .note{font-size:11px;color:var(--secondary-text-color);margin-top:6px;opacity:.8}
      .grid{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:8px}
      .pair{display:flex;justify-content:space-between;gap:8px;padding:12px 14px;border:0;border-radius:var(--ha-card-border-radius,12px);
        background:var(--ha-card-background,var(--card-background-color,#1c1c1c));color:inherit;font:inherit;text-align:left;cursor:pointer;
        box-shadow:var(--ha-card-box-shadow,none);border:var(--ha-card-border-width,1px) solid var(--ha-card-border-color,var(--divider-color,#e0e0e0))}
      .pair ha-icon{color:var(--c);--mdc-icon-size:22px}
      .pair .row{margin-top:8px} .pair b{font-size:22px;font-weight:600} .pair small{font-size:12px;color:var(--secondary-text-color);margin-left:2px}
      .pair span{display:block;font-size:12px;color:var(--secondary-text-color)}
      .pair.wide{grid-column:1/-1} .pair.wide ha-icon{display:block} .pair span span{display:inline}
      .vbar{width:6px;border-radius:3px;background:color-mix(in srgb,var(--c) 30%,transparent);display:flex;flex-direction:column;justify-content:flex-end;overflow:hidden}
      .vbar i{display:block;width:100%;background:var(--c);border-radius:3px;height:0}
      .wide .vbar{display:none}
      .skel b{color:transparent;background:var(--divider-color,#444);border-radius:4px}
      .mode{margin-left:auto;display:flex;align-items:center;gap:6px;padding:3px 10px;border:0;border-radius:12px;font:inherit;font-size:12px;
        cursor:pointer;color:var(--primary-text-color);background:color-mix(in srgb,var(--secondary-text-color) 18%,transparent);white-space:nowrap}
      .mode[hidden]{display:none}
      .mode i{width:7px;height:7px;border-radius:50%;background:#ff9f43}
      .top .label{margin-left:4px}
      /* No battery: no battery source, no battery pair; PV sits beside the grid. */
      :host(.nobattery) #battery,:host(.nobattery) #s-battery-row{display:none}
      :host(.nobattery) .pair.wide{grid-column:auto} :host(.nobattery) .pair.wide .vbar{display:none}
    </style>
    <ha-card class="skel" id="card"><div class="top"><ha-icon icon="mdi:home-lightning-bolt-outline"></ha-icon>
        <span class="big" id="load">--</span><span class="unit">kWh</span><span class="label">${t.todayUse || ""}</span>
        <button class="mode" id="mode" hidden><i></i><span id="mode-text"></span></button></div>
      <div class="bar" id="bar"></div>
      <div class="src">
        <span><ha-icon icon="mdi:solar-power-variant" style="color:${TODAY_COLORS.solar}"></ha-icon><b id="s-solar">--</b>kWh</span>
        <span><ha-icon icon="mdi:transmission-tower" style="color:${TODAY_COLORS.grid}"></ha-icon><b id="s-grid">--</b>kWh</span>
        <span id="s-battery-row"><ha-icon icon="mdi:home-battery" style="color:${TODAY_COLORS.battery}"></ha-icon><b id="s-battery">--</b>kWh</span>
      </div><div class="note">${t.sourceNote || ""}</div></ha-card>
    <div class="grid">
      ${pair("battery", "mdi:home-battery", TODAY_COLORS.battery, t.charge || "", t.discharge || "")}
      ${pair("gridpair", "mdi:transmission-tower", TODAY_COLORS.grid, t.importing || "", t.exporting || "")}
      <button class="pair wide" id="solarpair" style="--c:${TODAY_COLORS.solar}"><div class="pair-body">
        <ha-icon icon="mdi:solar-power-variant"></ha-icon><div class="row"><b id="solarpair-a">--</b><small>kWh</small></div>
        <span><span id="solar-name">${t.todaySolar || ""}</span> <span id="selfuse" style="display:inline"></span></span></div></button>
    </div>`;
    const open = (key) => () => this.config[key] && this.dispatchEvent(
      new CustomEvent("hass-more-info", { detail: { entityId: this.config[key] }, bubbles: true, composed: true }));
    root.getElementById("battery").addEventListener("click", open("charge_entity"));
    root.getElementById("gridpair").addEventListener("click", open("import_entity"));
    root.getElementById("solarpair").addEventListener("click", open("solar_entity"));
    root.getElementById("card").addEventListener("click", open("load_entity"));
    root.getElementById("mode").addEventListener("click", (e) => {
      e.stopPropagation(); // not the card's own tap (today's use)
      open(this.config.mode_select_entity ? "mode_select_entity" : "mode_entity")();
    });
  }

  connectedCallback() {
    this.timer = setInterval(() => this.refresh(), 5 * 60 * 1000);
    this.shownWatch = this.shownWatch || watchShown(this, () => { if (this._hass && this.stale) this.refresh(); });
    if (this._hass) this.refresh();
  }

  disconnectedCallback() { clearInterval(this.timer); this.shownWatch?.disconnect(); this.shownWatch = null; }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    if (this.stale && onScreen(this)) this.refresh();
    this.classList.toggle("nobattery", hass.states[this.config.alarm_entity]?.attributes?.battery_disconnected === true);
    const mode = hass.states[this.config.mode_entity];
    const known = mode && !["unavailable", "unknown"].includes(mode.state);
    const chip = this.shadowRoot.getElementById("mode");
    chip.hidden = !known;
    if (known) {
      this.shadowRoot.getElementById("mode-text").textContent = hass.localize?.(`component.energylib.entity.select.home_mode.state.${mode.state}`)
        || (hass.formatEntityState ? hass.formatEntityState(mode) : mode.state);
    }
    if (first) this.refresh();
  }

  async refresh() {
    const hass = this._hass;
    if (!hass?.callWS || this.loading) return;
    // Not on screen (the copy in a hidden section): fetch once it is shown.
    this.stale = !onScreen(this);
    if (this.stale) return;
    this.loading = true;
    try {
      const values = {};
      await Promise.all(TODAY_KEYS.map(async (key) => {
        const id = this.config[`${key}_entity`];
        if (!id) return;
        try {
          const r = await hass.callWS({ type: "recorder/statistic_during_period", statistic_id: id, calendar: { period: "day" }, types: ["change"] });
          if (Number.isFinite(r?.change)) values[key] = Math.max(r.change, 0);
        } catch (e) { /* no statistics yet */ }
      }).concat((async () => {
        const start = midnight(), end = new Date(start);
        end.setDate(end.getDate() + 1);
        const entities = Object.fromEntries(TODAY_KEYS.map((key) => [key, this.config[`${key}_entity`]]));
        try { values.hours = await energyHours(hass, entities, start, end); } catch (e) { /* the day's totals do */ }
      })()));
      this.render(values);
    } finally {
      this.loading = false;
    }
  }

  render(v) {
    const root = this.shadowRoot;
    const t = this.config.text || {};
    const fmt = (x) => (Number.isFinite(x) ? x.toFixed(1) : "--");
    const set = (id, x) => { root.getElementById(id).textContent = fmt(x); };
    root.getElementById("card").classList.remove("skel");
    const s = todaySplit(v);
    const known = Number.isFinite(v.load);
    set("load", known ? s.load : NaN);
    set("s-solar", known ? s.solar : NaN);
    set("s-grid", known ? s.grid : NaN);
    set("s-battery", known ? s.battery : NaN);
    root.getElementById("bar").innerHTML = known && s.load > 0
      ? ["solar", "battery", "grid"].map((k) => `<i style="width:${(s[k] / s.load) * 100}%;background:${TODAY_COLORS[k]}"></i>`).join("")
      : "";
    set("battery-a", v.charge); set("battery-b", v.discharge);
    set("gridpair-a", v.import); set("gridpair-b", v.export);
    set("solarpair-a", v.solar);
    const ratio = (a, b) => (a + b > 0 ? `${(a / (a + b)) * 100}%` : "0");
    root.getElementById("battery-bar").style.height = ratio(v.charge || 0, v.discharge || 0);
    root.getElementById("gridpair-bar").style.height = ratio(v.import || 0, v.export || 0);
    root.getElementById("selfuse").textContent = s.selfUse === null ? "" : `· ${(t.selfUse || "").replace("{value}", s.selfUse)}`;
  }

  getCardSize() { return 5; }
  getGridOptions() { return { columns: 12 }; }
}

// Today's curve (user request 2026-11-23, after a reference app's energy page): one
// reading at a time, picked with a segmented switch (grid, PV, home, battery),
// today's kWh for it on top and its power from midnight under it. Grid and battery
// keep the integration's signs: import and discharge above zero, export and charge
// below. Power comes from HA's recorded history; energy from long-term statistics.
// Coloured text: the bright flow colours are too pale to read on the light theme (12-22,
// contrast 1.6 to 2.4), so there the same hue is darker. Lines, icons and dots keep theirs.
const INK = { "#f7b731": "solar", "#5299ff": "grid", "#38d39f": "green", "#ff9f43": "orange", "#b28aff": "battery", "#26a69a": "soc" };
const ink = (color) => (INK[color] ? `var(--ink-${INK[color]},${color})` : color);
const INK_CSS = ":host(.light){--ink-solar:#8a5a00;--ink-grid:#1c62c4;--ink-green:#0a7650;--ink-orange:#b34a00;--ink-red:#b91c1c;--ink-battery:#7446c8;--ink-soc:#0b6b60;"
  + "--ink-primary:color-mix(in srgb,var(--primary-color,#009ac7) 72%,#000)}";
const inkTheme = (card, hass) => card.classList?.toggle?.("light", hass?.themes?.darkMode === false);

const CURVE_KEY = "energylib.curveTab";
const CURVE_SOC_KEY = "energylib.curveSoc";
const CURVE_SOC_COLOR = "#26a69a";
const CURVE_COLORS = { grid: ["#5299ff", "#38d39f"], solar: ["#f7b731", "#f7b731"], load: ["#38d39f", "#38d39f"], battery: ["#b28aff", "#b28aff"] };
// The two directions of a reading, in the colours the house uses for them: bought blue and
// sold green, discharging orange and charging green.
const CURVE_WAYS = { grid: ["#5299ff", "#38d39f"], battery: ["#ff9f43", "#38d39f"] };
const CURVE_W = 360;
// The unit has a line of its own above the top figure of the scale.
const CURVE_H = 157;
const CURVE_PAD = { left: 30, right: 8, top: 17, bottom: 20 };
const CURVE_BUCKET_MS = 5 * 60 * 1000;
const CURVE_DAY_MS = 24 * 3600 * 1000;
const CURVE_MIN_SPAN = 60 * 60 * 1000; // 1 h minimum zoom window
// Days the date switch goes back (HA keeps ten days of history by default).
const CURVE_DAYS = 10;

function midnight(now = new Date()) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d;
}

// History rows to time-weighted 5-minute averages in kW (or raw unit when raw=true):
// [{t: ms since midnight, v}] with `.lastV` carrying the actual final recorded state value
// so brief pulses followed by 0 W do not hold a stale bucket average across hours of standby.
// While the inverter was offline ("unavailable") there is no reading: no points, the first
// point after it is marked `gap`, and `.offline` says the rows end that way.
function curvePoints(rows, start, unit, raw = false, endMs = 24 * 3600 * 1000) {
  const scale = raw ? 1 : ({ W: 0.001, kW: 1, MW: 1000 }[unit] ?? 0.001);
  const samples = [];
  for (const row of rows || []) {
    const state = row.s ?? row.state;
    const value = state === "" || state === null || state === undefined ? NaN : Number(state);
    const when = row.lu !== undefined ? row.lu * 1000 : Date.parse(row.last_updated || row.last_changed);
    if (!Number.isFinite(when)) continue;
    samples.push({ t: Math.max(0, Math.min(endMs, when - start)), v: Number.isFinite(value) ? value * scale : null });
  }
  samples.sort((a, b) => a.t - b.t);
  const buckets = new Map();
  const addWeight = (key, v, w) => {
    const b = buckets.get(key) || { wsum: 0, w: 0 };
    b.wsum += v * w;
    b.w += w;
    buckets.set(key, b);
  };
  for (let i = 0; i < samples.length; i++) {
    const cur = samples[i];
    if (cur.v === null) continue;
    const nextT = i + 1 < samples.length
      ? samples[i + 1].t
      : Math.min(endMs, (Math.floor(cur.t / CURVE_BUCKET_MS) + 1) * CURVE_BUCKET_MS);
    if (nextT <= cur.t) {
      addWeight(Math.floor(cur.t / CURVE_BUCKET_MS), cur.v, 1);
      continue;
    }
    let pos = cur.t;
    while (pos < nextT) {
      const key = Math.floor(pos / CURVE_BUCKET_MS);
      const bEnd = Math.min(nextT, (key + 1) * CURVE_BUCKET_MS);
      addWeight(key, cur.v, bEnd - pos);
      pos = bEnd;
    }
  }
  const keys = [...buckets.keys()].sort((a, b) => a - b);
  // A reading fills its time until the next one, so a missing bucket is time offline.
  const pts = keys.map((key, i) => {
    const b = buckets.get(key);
    // w: how much of the 5 minutes there were readings for (ms).
    return { t: key * CURVE_BUCKET_MS + CURVE_BUCKET_MS / 2, v: b.w > 0 ? b.wsum / b.w : 0, w: b.w,
      ...(i && key - keys[i - 1] > 1 ? { gap: true } : {}) };
  });
  const last = samples[samples.length - 1];
  pts.lastV = last ? last.v : null;
  pts.offline = Boolean(last && last.v === null);
  return pts;
}

// Fritsch-Carlson monotone cubic Hermite spline: silky smooth SVG curves with zero overshoot
// (flat segments stay strictly horizontal and peaks/valleys never ring past data bounds).
function smoothSplinePath(coords) {
  const n = coords.length;
  if (!n) return "";
  if (n === 1) return `M${coords[0][0].toFixed(1)} ${coords[0][1].toFixed(1)}`;
  if (n === 2) {
    return `M${coords[0][0].toFixed(1)} ${coords[0][1].toFixed(1)} L${coords[1][0].toFixed(1)} ${coords[1][1].toFixed(1)}`;
  }
  const d = new Array(n - 1);
  for (let i = 0; i < n - 1; i++) {
    const dx = coords[i + 1][0] - coords[i][0];
    d[i] = dx > 1e-6 ? (coords[i + 1][1] - coords[i][1]) / dx : 0;
  }
  const m = new Array(n);
  m[0] = d[0];
  m[n - 1] = d[n - 2];
  for (let i = 1; i < n - 1; i++) {
    m[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2;
  }
  for (let i = 0; i < n - 1; i++) {
    if (Math.abs(d[i]) < 1e-9) {
      m[i] = 0;
      m[i + 1] = 0;
    } else {
      const a = m[i] / d[i];
      const b = m[i + 1] / d[i];
      const h = Math.hypot(a, b);
      if (h > 3) {
        const s = 3 / h;
        m[i] *= s;
        m[i + 1] *= s;
      }
    }
  }
  let out = `M${coords[0][0].toFixed(1)} ${coords[0][1].toFixed(1)}`;
  for (let i = 0; i < n - 1; i++) {
    const [x0, y0] = coords[i];
    const [x1, y1] = coords[i + 1];
    const dx = (x1 - x0) / 3;
    out += ` C${(x0 + dx).toFixed(1)} ${(y0 + m[i] * dx).toFixed(1)} ${(x1 - dx).toFixed(1)} ${(y1 - m[i + 1] * dx).toFixed(1)} ${x1.toFixed(1)} ${y1.toFixed(1)}`;
  }
  return out;
}

// Collapse quantized 1% SOC plateaus (<= 4h) to their midpoints so slow standby drain
// renders as a smooth trend instead of a jagged 1%-per-step staircase, while preserving
// genuinely long flat holds (e.g. 100% full all afternoon).
function smoothSocRun(run) {
  if (run.length <= 2) return run;
  const plateaus = [];
  let start = 0;
  for (let i = 1; i <= run.length; i++) {
    if (i === run.length || Math.abs(run[i].v - run[start].v) > 0.15) {
      const first = run[start], last = run[i - 1];
      let sum = 0;
      for (let j = start; j < i; j++) sum += run[j].v;
      plateaus.push({ t0: first.t, t1: last.t, v: sum / (i - start) });
      start = i;
    }
  }
  if (plateaus.length <= 1) return [run[0], run[run.length - 1]];
  const LONG_HOLD_MS = 4 * 3600 * 1000;
  const out = [{ t: run[0].t, v: run[0].v }];
  for (let i = 0; i < plateaus.length; i++) {
    const pl = plateaus[i];
    const dur = pl.t1 - pl.t0;
    if (dur > LONG_HOLD_MS) {
      if (pl.t0 > out[out.length - 1].t) out.push({ t: pl.t0, v: pl.v });
      if (pl.t1 > out[out.length - 1].t) out.push({ t: pl.t1, v: pl.v });
    } else if (i > 0 && i < plateaus.length - 1) {
      const mid = (pl.t0 + pl.t1) / 2;
      if (mid > out[out.length - 1].t) out.push({ t: mid, v: pl.v });
    }
  }
  const end = run[run.length - 1];
  if (end.t > out[out.length - 1].t) out.push({ t: end.t, v: end.v });
  return out;
}

// The points with the last reading `v` held until `end`. The last average may lie well
// above it (1.2 kW until 15:35, then 0): the line steps there right after that average,
// it does not slope down over the hours without a change.
function holdUntil(points, end, v) {
  const last = points[points.length - 1];
  const stepT = Math.min(end, last.t + CURVE_BUCKET_MS);
  return Math.abs(v - last.v) > 0.002 && stepT < end
    ? [...points, { t: stepT, v }, { t: end, v }]
    : [...points, { t: end, v }];
}

// The points in unbroken runs: a line stops where the inverter was offline.
function pointRuns(points) {
  return (points || []).reduce((runs, p) => {
    if (!runs.length || p.gap) runs.push([]);
    runs[runs.length - 1].push(p);
    return runs;
  }, []);
}

// A round axis step for the readings' range (kW).
function curveScale(points) {
  const values = points.map((p) => p.v);
  let max = Math.max(0, ...values);
  let min = Math.min(0, ...values);
  if (max - min < 0.5) max = min + 0.5;
  const raw = (max - min) / 3;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((s) => s >= raw);
  return { min: Math.floor(min / step) * step, max: Math.ceil(max / step) * step, step };
}

// The day in periods (12-04, after a reference app's AI analysis, but by rules, no
// model): what the system was doing, from the four power readings' history. Each
// 15 minutes gets one kind by its mean power (battery + = discharge, grid + = import,
// as the sensors report); runs of one kind become a period, and periods shorter
// than 30 minutes join a neighbour. Energy per period is the means times the
// time: an estimate ("about"), not the meters' counters.
const SEG_SLOT_MS = 15 * 60 * 1000;
const SEG_MIN_SLOTS = 2;
const SEG_MAX = 8;
// The phone shows the latest periods only, the earlier ones fold away (config "fold");
// the web shows them all (12-04, user: the first column was the short one).
const SEG_TH = 0.1; // kW under which a flow counts as none
const SEG_KINDS = {
  pv_charge: { from: "mdi:solar-power-variant", to: "mdi:home-battery", color: "#f7b731" },
  grid_charge: { from: "mdi:transmission-tower", to: "mdi:home-battery", color: "#5299ff" },
  battery: { from: "mdi:home-battery", to: "mdi:home-lightning-bolt-outline", color: "#b28aff" },
  battery_export: { from: "mdi:home-battery", to: "energylib:grid-export", color: "#b28aff" },
  pv_export: { from: "mdi:solar-power-variant", to: "energylib:grid-export", color: "#f7b731" },
  pv_sell: { from: "mdi:solar-power-variant", to: "energylib:grid-export", color: "#f7b731" },
  pv: { from: "mdi:solar-power-variant", to: "mdi:home-lightning-bolt-outline", color: "#f7b731" },
  grid: { from: "mdi:transmission-tower", to: "mdi:home-lightning-bolt-outline", color: "#5299ff" },
  idle: { from: "mdi:power-sleep", to: "", color: "var(--secondary-text-color)" },
};

// th: kW under which a flow counts as none (the live line over the house uses the
// flow card's tolerance, so it names what the cables show).
function segKind({ solar, battery, grid }, th = SEG_TH) {
  if (battery < -th) return grid > th && grid >= -battery * 0.5 ? "grid_charge" : "pv_charge";
  if (battery > th) return grid < -th ? "battery_export" : "battery";
  // What the home uses is the balance of the three; none: all of the sun is sold.
  if (solar > th && grid < -th) return solar + battery + grid > th ? "pv_export" : "pv_sell";
  if (solar > th) return grid > solar ? "grid" : "pv";
  return grid > th ? "grid" : "idle";
}

// Each reading per 15 minutes: {v: mean, ms: time it covers, from, to (ms since midnight)},
// or null while the inverter was offline or before the first reading. Readings from the
// history count only the time they cover (12-22: a first reading at 13:57 counted from
// 13:45), and a power that stopped changing holds its last value, not the last average
// (0 W since 15:44 went on as the 0.17 kW before it). A forecast has plain points.
function slotMeans(points, slots, until) {
  const out = new Array(slots).fill(null);
  let i = 0, held = null;
  if (points.lastV === undefined) {
    for (let slot = 0; slot < slots; slot++) {
      const from = slot * SEG_SLOT_MS, to = from + SEG_SLOT_MS;
      let sum = 0, n = 0;
      while (i < points.length && points[i].t < to) { sum += points[i].v; n++; i++; }
      if (n) held = sum / n;
      else if (i < points.length ? points[i].gap : points.offline) held = null;
      if (held !== null) out[slot] = { v: held, ms: SEG_SLOT_MS, from, to };
    }
    return out;
  }
  for (let from = 0; from < Math.min(until, slots * SEG_SLOT_MS); from += CURVE_BUCKET_MS) {
    const to = Math.min(from + CURVE_BUCKET_MS, until);
    let v = null, ms = to - from;
    if (i < points.length && points[i].t < from + CURVE_BUCKET_MS) {
      v = held = points[i].v;
      ms = Math.min(ms, points[i].w ?? ms);
      i++;
    } else if (i < points.length) v = points[i].gap ? null : held;
    else if (!points.offline && held !== null) v = points.lastV;
    if (v === null || ms <= 0) continue;
    const slot = Math.floor(from / SEG_SLOT_MS), m = out[slot];
    if (m) { m.v = (m.v * m.ms + v * ms) / (m.ms + ms); m.ms += ms; m.to = to; }
    else out[slot] = { v, ms, from, to };
  }
  return out;
}

// series: {solar, load, battery, grid, soc?} -> 5-minute points ({t, v}) of one day;
// until: ms since midnight to stop at (now for today). Returns
// [{kind, start, end (ms since midnight), pv, load, charge, discharge, imported, exported (kWh), sun, socEnd}].
function daySegments(series, until = 24 * 3600 * 1000) {
  const slots = Math.max(0, Math.min(96, Math.ceil(until / SEG_SLOT_MS)));
  const names = ["solar", "load", "battery", "grid"];
  const means = {};
  for (const name of [...names, ...(series.soc ? ["soc"] : [])]) means[name] = slotMeans(series[name] || [], slots, until);
  // A device without a battery reading has none.
  if (!series.battery) means.battery = means.solar.map((m) => m && { ...m, v: 0 });
  const kinds = [];
  for (let slot = 0; slot < slots; slot++) {
    const all = names.map((n) => means[n][slot]);
    if (all.some((m) => !m)) { kinds.push(null); continue; }
    const v = Object.fromEntries(names.map((n, i) => [n, all[i].v]));
    v.solar = Math.max(v.solar, 0);
    v.h = Math.min(...all.map((m) => m.ms)) / 3600000;
    v.from = Math.max(...all.map((m) => m.from));
    v.to = Math.min(...all.map((m) => m.to));
    if (means.soc) v.soc = means.soc[slot]?.v ?? null;
    kinds.push({ kind: segKind(v), ...v });
  }
  let runs = [];
  for (let slot = 0; slot < kinds.length; slot++) {
    const k = kinds[slot];
    if (!k) continue;
    const last = runs[runs.length - 1];
    if (last && last.kind === k.kind && last.endSlot === slot) { last.endSlot = slot + 1; last.slots.push(k); }
    else runs.push({ kind: k.kind, startSlot: slot, endSlot: slot + 1, slots: [k] });
  }
  // Short periods join a neighbour (the one before, or after for the first), then
  // neighbours of one kind merge; the shortest join until at most SEG_MAX remain.
  const merge = (list) => list.reduce((out, r) => {
    const last = out[out.length - 1];
    if (last && last.kind === r.kind && last.endSlot === r.startSlot) { last.endSlot = r.endSlot; last.slots.push(...r.slots); }
    else out.push(r);
    return out;
  }, []);
  const absorb = (list, i) => {
    const r = list[i];
    const into = i > 0 && list[i - 1].endSlot === r.startSlot ? list[i - 1]
      : list[i + 1]?.startSlot === r.endSlot ? list[i + 1] : null;
    if (!into) return false;
    into.startSlot = Math.min(into.startSlot, r.startSlot); into.endSlot = Math.max(into.endSlot, r.endSlot);
    into.slots = into.endSlot === r.endSlot ? [...into.slots, ...r.slots] : [...r.slots, ...into.slots]; // in time order
    list.splice(i, 1);
    return true;
  };
  for (let changed = true; changed;) {
    changed = false;
    runs = merge(runs);
    // The last period of today is still running: it is not "short".
    const i = runs.findIndex((r, j) => r.endSlot - r.startSlot < SEG_MIN_SLOTS && !(j === runs.length - 1 && until < 24 * 3600 * 1000));
    if (i >= 0 && runs.length > 1 && absorb(runs, i)) changed = true;
  }
  while (runs.length > SEG_MAX) {
    const shortest = runs.reduce((a, r, i) => (r.endSlot - r.startSlot < runs[a].endSlot - runs[a].startSlot ? i : a), 0);
    if (!absorb(runs, shortest)) break;
    runs = merge(runs);
  }
  const total = (list, f) => list.reduce((sum, v) => sum + Math.max(f(v), 0) * v.h, 0);
  return runs.map((r) => {
    const pv = total(r.slots, (v) => v.solar), load = total(r.slots, (v) => v.load);
    const hours = r.slots.reduce((sum, v) => sum + v.h, 0);
    return {
      kind: r.kind, start: r.slots[0].from, end: Math.min(r.slots[r.slots.length - 1].to, until),
      pv, load,
      charge: total(r.slots, (v) => -v.battery), discharge: total(r.slots, (v) => v.battery),
      imported: total(r.slots, (v) => v.grid), exported: total(r.slots, (v) => -v.grid),
      socEnd: r.slots[r.slots.length - 1]?.soc ?? null,
      // The sun in this period: none, less than the home used, or enough.
      sun: pv / hours < SEG_TH ? "night" : pv >= load ? "strong" : "weak",
    };
  });
}

class EnergyLibDayCurveCard extends HTMLElement {
  setConfig(config) {
    this.config = config;
    this.tabs = (config.tabs || []).filter((tab) => tab.power);
    // Several readings at once (12-04, user): a tap adds or removes one, one always stays.
    // Kept per browser as "solar,load" (an older single key reads the same way).
    let saved = "";
    let socSaved = "";
    let segsSaved = "";
    try {
      saved = localStorage.getItem(CURVE_KEY) || "";
      socSaved = localStorage.getItem(CURVE_SOC_KEY) || "";
      segsSaved = localStorage.getItem("energylib.segsCollapsed") || "";
    } catch (e) { /* no storage */ }
    const picked = saved.split(",").filter((key) => this.tabs.some((tab) => tab.key === key));
    this.keys = picked.length ? picked : [this.tabs[0]?.key].filter(Boolean);
    this.socOn = socSaved !== "0";
    this.segsCollapsed = segsSaved ? segsSaved !== "0" : (this.config.segs_collapsed !== false);
    this.seen = {};
    // 0 = today, -1 = yesterday, ... (HA keeps about ten days of history by default).
    this.offset = 0;
    this.tileSignature = null; // the tiles are rebuilt below: fill them again
    this.history = {};
    this.energy = {};
    this.hours = {};
    this.forecast = null;
    this.forecastAt = 0;
    this.viewStart = 0;
    this.viewEnd = CURVE_DAY_MS;
    this._ptrs = new Map();
    this._drag = null;
    this._pinch = null;
    this._lastRight = CURVE_PAD.right;
    const root = this.shadowRoot || this.attachShadow({ mode: "open" });
    root.innerHTML = `<style>
      :host{display:block}
      [hidden]{display:none!important}
      ha-card{padding:12px 14px 10px}
      /* Two wide tiles a row, as in the reference app (user 11-23): the icon, then the name over
         one line of small text, "今日 2.0 kWh · 卖电". An odd last tile keeps its half width (user 11-23). A tap
         adds that reading's day below or takes it away (12-04). */
      .tiles{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
      .tile{display:flex;align-items:center;gap:10px;min-width:0;padding:10px 12px;border-radius:12px;cursor:pointer;font:inherit;text-align:left;color:inherit;
        border:1px solid transparent;background:color-mix(in srgb,var(--secondary-text-color) 12%,transparent)}
      .tile[aria-pressed="true"]{border-color:var(--c);background:color-mix(in srgb,var(--c) 14%,transparent)}
      .tile ha-icon{color:var(--c);--mdc-icon-size:24px;flex:none}
      .tile div{display:flex;flex-direction:column;gap:2px;min-width:0}
      /* The figure always shows. On a narrow tile with long words the unit goes first (it
         wraps out of the line's height, as the day beside the name does), then the word is
         shortened. */
      .tile > div > b,.live .fig{display:flex;flex-wrap:wrap;align-items:baseline;column-gap:4px;overflow:hidden}
      .tile > div > b{font-size:14px;line-height:19px;height:19px;font-weight:600;column-gap:6px}
      .tile u{text-decoration:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}
      .tile em{font-style:normal;font-weight:400;font-size:12px;color:var(--secondary-text-color);white-space:nowrap}
      .live{display:flex;flex-direction:column;gap:1px;min-width:0;font-size:12px;color:var(--secondary-text-color)}
      .live > span{display:flex;column-gap:4px;line-height:17px;height:17px;white-space:nowrap}
      .live i{font-style:normal;flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis}
      .live .fig{flex:1 0 min-content;height:17px} .live b{font-weight:600;color:var(--primary-text-color)} .live small{font-size:11px}
      .tile > div{flex:1;min-width:0}
      /* The day's shape runs along the tile's foot, behind the text: beside it there was no
         room left for the figure on a phone. */
      .tile{position:relative;overflow:hidden} .tile > ha-icon,.tile > div{position:relative;z-index:1}
      .tile .spark{position:absolute;left:0;right:0;bottom:0;width:100%;height:12px;opacity:.4;pointer-events:none}
      .exp-line{stroke:#fb923c;stroke-width:1.4;stroke-dasharray:5 3;opacity:.88}
      .exp-lbl{font-size:9.5px;fill:#fb923c;font-weight:600}
      :host(.nobattery) .tile[data-key="battery"]{display:none}
      ${INK_CSS}
      .head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:14px 0 6px}
      .head h3{margin:0;font-size:16px;font-weight:600;display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
      .head-r{display:flex;align-items:center;gap:6px;flex:none}
      .fbadge{font-size:11px;font-weight:500;padding:1px 7px;border-radius:999px;
        background:color-mix(in srgb,var(--primary-color,#38bdf8) 18%,transparent);
        color:var(--ink-primary,var(--primary-color,#38bdf8))}
      .soc-btn{display:inline-flex;align-items:center;gap:4px;border:1px solid transparent;border-radius:999px;
        padding:3px 8px;font:inherit;font-size:11px;font-weight:600;cursor:pointer;color:var(--secondary-text-color);
        background:color-mix(in srgb,var(--secondary-text-color) 12%,transparent)}
      .soc-btn i{width:7px;height:7px;border-radius:50%;background:${CURVE_SOC_COLOR};opacity:.45}
      .soc-btn[aria-pressed="true"]{border-color:color-mix(in srgb,${CURVE_SOC_COLOR} 55%,transparent);
        background:color-mix(in srgb,${CURVE_SOC_COLOR} 14%,transparent);color:var(--primary-text-color)}
      .soc-btn[aria-pressed="true"] i{opacity:1}
      .date{display:flex;align-items:center;gap:2px;border-radius:10px;background:color-mix(in srgb,var(--secondary-text-color) 14%,transparent)}
      .date button{display:flex;border:0;background:none;color:var(--primary-text-color);padding:5px 6px;cursor:pointer;border-radius:10px}
      .date button:disabled{opacity:.3;cursor:default}
      .date ha-icon{--mdc-icon-size:18px}
      .date span{font-size:13px;min-width:64px;text-align:center;white-space:nowrap}
      .sum{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 10px;margin:0 0 4px;min-height:44px}
      .recap{font-size:12px;line-height:1.45;color:var(--secondary-text-color);padding:6px 9px;margin:2px 0 6px;border-radius:8px;
        background:color-mix(in srgb,var(--secondary-text-color) 9%,transparent)}
      .fnote{font-size:12px;color:var(--secondary-text-color);margin:2px 0 6px}
      .item{display:flex;flex-direction:column}
      .item b{font-size:20px;font-weight:600;line-height:1.1} .item b small{font-size:12px;font-weight:400;margin-left:2px}
      .item span{font-size:12px;color:var(--secondary-text-color)}
      .op{font-size:16px;color:var(--secondary-text-color);align-self:center}
      /* A finger needs about 44 px: these answer around themselves too, looking the same (12-22). */
      @media (max-width:767px),(pointer:coarse){
        .soc-btn,.date button{position:relative} .soc-btn::after,.date button::after{content:"";position:absolute}
        .soc-btn::after{inset:-11px -3px} .date button::after{inset:-8px -7px}
        .zoom-btns button{padding:4px 7px}}
      .zoom-bar{display:flex;align-items:center;justify-content:flex-end;gap:6px;margin:2px 0 -2px;min-height:22px}
      .zoom-range{margin-right:auto;font-size:11px;font-weight:500;font-variant-numeric:tabular-nums;
        padding:1px 7px;border-radius:999px;color:var(--ink-primary,var(--primary-color));
        background:color-mix(in srgb,var(--primary-color,#38bdf8) 14%,transparent)}
      .zoom-btns{display:flex;align-items:center;gap:2px}
      .zoom-btns button{display:flex;align-items:center;justify-content:center;border:0;border-radius:7px;padding:3px 5px;
        background:color-mix(in srgb,var(--secondary-text-color) 11%,transparent);color:var(--secondary-text-color);cursor:pointer}
      .zoom-btns button:hover:not(:disabled){color:var(--primary-text-color);background:color-mix(in srgb,var(--secondary-text-color) 20%,transparent)}
      .zoom-btns button:disabled{opacity:.3;cursor:default}
      .zoom-btns ha-icon{--mdc-icon-size:16px}
      svg{display:block;width:100%;height:auto;touch-action:pan-y;user-select:none;-webkit-user-select:none}
      svg.zoomed{cursor:grab;touch-action:none}
      svg.zoomed.panning{cursor:grabbing}
      .axis{font-size:10px;fill:var(--secondary-text-color)}
      .gridline{stroke:var(--divider-color,#444);stroke-dasharray:2 3}
      .zero{stroke:var(--secondary-text-color);opacity:.5}
      .tip{font-size:11px;fill:var(--primary-text-color)}
      .empty{font-size:12px;fill:var(--secondary-text-color)}
      .segs{margin-top:10px;border-top:1px solid var(--divider-color);padding-top:8px}
      .seg-head{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;padding:2px 0;border:0;
        background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
      .seg-head-l{display:flex;align-items:baseline;gap:6px;min-width:0}
      .seg-head h4{margin:0;font-size:14px;font-weight:600}
      .seg-cnt{font-size:12px;font-weight:500;color:var(--secondary-text-color)}
      .seg-head ha-icon{flex:none;color:var(--secondary-text-color);--mdc-icon-size:20px}
      .seg-body{margin-top:6px}
      .seg{display:grid;grid-template-columns:34px 1fr;gap:2px 10px;padding:7px 0}
      .seg + .seg{border-top:1px dashed color-mix(in srgb,var(--divider-color) 70%,transparent)}
      .seg .ic{display:flex;flex-direction:column;align-items:center;grid-row:span 3;color:var(--c)}
      .seg .ic ha-icon{--mdc-icon-size:18px} .seg .ic i{font-style:normal;font-size:10px;line-height:8px;opacity:.7}
      .seg .t{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:14px;font-weight:600}
      .seg .t small{font-weight:400;color:var(--secondary-text-color);font-variant-numeric:tabular-nums}
      .seg .line{font-size:12px;color:var(--secondary-text-color);line-height:1.5}
      .seg .line b{color:var(--primary-text-color);font-weight:600}
      .chips{display:flex;gap:4px;flex-wrap:wrap;margin-top:2px}
      .chip{font-size:11px;padding:1px 7px;border-radius:9px;background:color-mix(in srgb,var(--secondary-text-color) 15%,transparent);color:var(--secondary-text-color)}
      .chip.now{background:color-mix(in srgb,#38d39f 22%,transparent);color:${ink("#38d39f")};font-weight:600}
      .segmore{display:flex;align-items:center;gap:4px;margin:0 0 2px 44px;padding:4px 0;border:0;background:none;cursor:pointer;
        font:inherit;font-size:12px;color:var(--ink-primary,var(--primary-color))} .segmore ha-icon{--mdc-icon-size:16px}
      .segnote{font-size:11px;color:var(--secondary-text-color);margin-top:4px}
    </style>
    <ha-card><div class="tiles" role="group">${this.tabs.map((tab) => `<button class="tile" aria-pressed="false" data-key="${tab.key}"
        style="--c:${(CURVE_COLORS[tab.key] || CURVE_COLORS.load)[0]}"><ha-icon icon="${tab.icon}"></ha-icon>
        <div><b><u>${tab.label}</u><em id="way-${tab.key}"></em></b><div class="live" id="live-${tab.key}">--</div></div>
        <svg class="spark" id="spark-${tab.key}" viewBox="0 0 60 22" preserveAspectRatio="none" aria-hidden="true"></svg></button>`).join("")}</div>
      <div class="head"><h3 id="title"></h3>
        <div class="head-r"><button class="soc-btn" id="soc-btn" aria-pressed="true" hidden><i></i><span id="soc-lbl"></span></button>
        <div class="date"><button id="prev"><ha-icon icon="mdi:chevron-left"></ha-icon></button><span id="day"></span>
          <button id="next"><ha-icon icon="mdi:chevron-right"></ha-icon></button></div></div></div>
      <div class="sum" id="sum"></div>
      <div class="recap" id="recap" hidden></div>
      <div class="zoom-bar" id="zoom-bar">
        <span class="zoom-range" id="zoom-range" hidden></span>
        <div class="zoom-btns">
          <button id="zoom-reset" type="button" hidden><ha-icon icon="mdi:restore"></ha-icon></button>
          <button id="zoom-out" type="button" disabled><ha-icon icon="mdi:magnify-minus-outline"></ha-icon></button>
          <button id="zoom-in" type="button"><ha-icon icon="mdi:magnify-plus-outline"></ha-icon></button>
        </div>
      </div>
      <svg id="svg" viewBox="0 0 ${CURVE_W} ${CURVE_H}" role="img"><title id="aria"></title></svg>
      <div class="fnote" id="fnote" hidden></div>
      <div class="segs" id="segs" hidden></div></ha-card>`;
    root.querySelectorAll(".tile").forEach((b) => b.addEventListener("click", () => this.toggle(b.dataset.key)));
    root.getElementById("soc-btn").addEventListener("click", () => this.toggleSoc());
    root.getElementById("prev").addEventListener("click", () => this.go(-1));
    root.getElementById("next").addEventListener("click", () => this.go(1));
    root.getElementById("zoom-in").addEventListener("click", () => this.zoomBy(0.5, 0.5));
    root.getElementById("zoom-out").addEventListener("click", () => this.zoomBy(2, 0.5));
    root.getElementById("zoom-reset").addEventListener("click", () => this.resetZoom());
    const svg = root.getElementById("svg");
    svg.addEventListener("wheel", (e) => {
      if (!e.deltaY) return;
      if (e.deltaY > 0 && !this.isZoomed()) return;
      e.preventDefault?.();
      const { fracAt } = this.plotMetrics(svg);
      this.zoomBy(e.deltaY < 0 ? 0.78 : 1 / 0.78, fracAt(e.clientX));
    }, { passive: false });
    svg.addEventListener("dblclick", (e) => {
      if (this.isZoomed()) { this.resetZoom(); return; }
      const { fracAt } = this.plotMetrics(svg);
      this.zoomBy(1 / 3, fracAt(e.clientX));
    });
    svg.addEventListener("pointerdown", (e) => {
      if (e.button !== undefined && e.button !== 0 && e.pointerType === "mouse") return;
      const pid = e.pointerId ?? 0;
      this._ptrs.set(pid, { x: e.clientX, y: e.clientY });
      if (this._ptrs.size === 2) {
        this._drag = null;
        svg.classList?.remove("panning");
        const [a, b] = [...this._ptrs.values()];
        const dist = Math.max(10, Math.hypot(b.x - a.x, b.y - a.y));
        const midX = (a.x + b.x) / 2;
        const { fracAt, plotPxW } = this.plotMetrics(svg);
        this._pinch = { dist, midX, anchorFrac: Math.max(0, Math.min(1, fracAt(midX))),
          start: this.viewStart, end: this.viewEnd, plotPxW };
        this.tip = null;
        this.draw();
        return;
      }
      if (this.isZoomed()) {
        const { plotPxW } = this.plotMetrics(svg);
        this._drag = { id: pid, x: e.clientX, start: this.viewStart, end: this.viewEnd, plotPxW, moved: false };
        try { svg.setPointerCapture?.(pid); } catch (_) { /* ignore */ }
      } else {
        this.pointAt(e);
      }
    });
    svg.addEventListener("pointermove", (e) => {
      const pid = e.pointerId ?? 0;
      if (this._ptrs.has(pid)) this._ptrs.set(pid, { x: e.clientX, y: e.clientY });
      if (this._pinch && this._ptrs.size >= 2) {
        const [a, b] = [...this._ptrs.values()];
        const dist = Math.max(10, Math.hypot(b.x - a.x, b.y - a.y));
        const midX = (a.x + b.x) / 2;
        const p = this._pinch;
        const origSpan = p.end - p.start;
        const nextSpan = Math.max(CURVE_MIN_SPAN, Math.min(CURVE_DAY_MS, origSpan * (p.dist / dist)));
        const anchorMs = p.start + p.anchorFrac * origSpan;
        const dxFrac = p.plotPxW > 0 ? (midX - p.midX) / p.plotPxW : 0;
        const nextStart = anchorMs - (p.anchorFrac + dxFrac) * nextSpan;
        this.tip = null;
        this.setView(nextStart, nextStart + nextSpan);
        return;
      }
      if (this._drag && this._drag.id === pid) {
        const dx = e.clientX - this._drag.x;
        if (!this._drag.moved && Math.abs(dx) > 4) {
          this._drag.moved = true;
          svg.classList?.add("panning");
        }
        if (this._drag.moved && this._drag.plotPxW > 0) {
          const span = this._drag.end - this._drag.start;
          const shiftMs = -(dx / this._drag.plotPxW) * span;
          this.tip = null;
          this.setView(this._drag.start + shiftMs, this._drag.end + shiftMs);
        }
        return;
      }
      this.pointAt(e);
    });
    const endPointer = (e) => {
      const pid = e.pointerId ?? 0;
      this._ptrs.delete(pid);
      if (this._ptrs.size < 2) this._pinch = null;
      if (this._drag && this._drag.id === pid) {
        const wasMoved = this._drag.moved;
        this._drag = null;
        svg.classList?.remove("panning");
        try { svg.releasePointerCapture?.(pid); } catch (_) { /* ignore */ }
        if (!wasMoved && e.type === "pointerup") this.pointAt(e);
      }
    };
    svg.addEventListener("pointerup", endPointer);
    svg.addEventListener("pointercancel", endPointer);
    svg.addEventListener("pointerleave", () => {
      if (this._drag || this._pinch) return;
      this.tip = null;
      this.draw();
    });
    svg.addEventListener("touchmove", (e) => {
      if (e.touches && (e.touches.length >= 2 || (this.isZoomed() && this._drag))) e.preventDefault?.();
    }, { passive: false });
    this.mark();
    this.syncZoomUi();
  }

  toggle(key) {
    const on = this.keys.includes(key);
    if (on && this.shown().length < 2) return; // one reading always stays
    const next = on ? this.keys.filter((k) => k !== key) : [...this.keys, key];
    // In the tiles' order, whatever order they were tapped in.
    this.keys = this.tabs.map((tab) => tab.key).filter((k) => next.includes(k));
    try { localStorage.setItem(CURVE_KEY, this.keys.join(",")); } catch (e) { /* no storage */ }
    this.tip = null;
    this.refresh();
  }

  toggleSoc() {
    this.socOn = !this.socOn;
    try { localStorage.setItem(CURVE_SOC_KEY, this.socOn ? "1" : "0"); } catch (e) { /* no storage */ }
    this.draw();
  }

  hasSocOverlay(day) {
    if (!this.config?.soc_entity) return false;
    if (this.offset === 1) return Boolean(this.forecast?.has_battery && this.forecastSeriesFor("soc").length);
    return !this.classList.contains("nobattery") || this.hasBatteryOn(day);
  }

  forecastHook() {
    return typeof globalThis !== "undefined" ? globalThis.ENERGYLIB_FORECAST_HOOK : null;
  }

  forecastWs() {
    if (this.config?.forecast === false) return null;
    return this.config?.forecast_ws || this.forecastHook()?.ws || null;
  }

  curveText() {
    const hookText = this.forecastHook()?.text?.(this._hass) || {};
    return { ...hookText, ...(this.config?.text || {}) };
  }

  hasTomorrow() {
    // Tomorrow forecast tab disabled on curve card (2026-12-09).
    return false;
  }

  forecastDay() {
    if (!this.forecastWs() || !this.forecast?.available) return null;
    return this.forecast.days?.[String(this.offset)] || null;
  }

  forecastTotalsFor(tab) {
    const f = this.forecastDay()?.totals;
    if (!f) return null;
    if (tab.key === "grid") return [f.grid_import, f.grid_export];
    if (tab.key === "solar") return [f.solar];
    if (tab.key === "load") return [f.load];
    if (tab.key === "battery") return [f.bat_discharge, f.bat_charge];
    return null;
  }

  forecastSeriesFor(key) {
    const raw = this.forecastDay()?.points?.[key];
    if (!Array.isArray(raw) || !raw.length) return [];
    return raw.map(([t, v]) => ({ t, v, forecast: true }));
  }

  go(step) {
    const maxOff = this.hasTomorrow() ? 1 : 0;
    this.offset = Math.min(maxOff, Math.max(-CURVE_DAYS + 1, this.offset + step));
    this.resetZoom(false);
    this.syncBattery();
    this.refresh();
  }

  isZoomed() {
    return (this.viewEnd - this.viewStart) < CURVE_DAY_MS - 1000;
  }

  plotMetrics(svg) {
    const rect = svg.getBoundingClientRect();
    const left = CURVE_PAD.left;
    const right = this._lastRight ?? CURVE_PAD.right;
    const plotW = CURVE_W - left - right;
    const scale = rect.width ? rect.width / CURVE_W : 1;
    const plotPxLeft = rect.left + left * scale;
    const plotPxW = plotW * scale;
    const fracAt = (clientX) => (plotPxW > 0 ? Math.max(0, Math.min(1, (clientX - plotPxLeft) / plotPxW)) : 0.5);
    return { rect, plotPxLeft, plotPxW, fracAt };
  }

  setView(start, end, redraw = true) {
    const span = Math.max(CURVE_MIN_SPAN, Math.min(CURVE_DAY_MS, end - start));
    const s = Math.max(0, Math.min(CURVE_DAY_MS - span, start));
    const e = s + span;
    if (Math.abs(s - this.viewStart) < 1000 && Math.abs(e - this.viewEnd) < 1000) return false;
    this.viewStart = s;
    this.viewEnd = e;
    this.syncZoomUi();
    if (redraw) this.draw();
    return true;
  }

  zoomBy(factor, anchorFrac = 0.5) {
    const span = this.viewEnd - this.viewStart;
    const nextSpan = Math.max(CURVE_MIN_SPAN, Math.min(CURVE_DAY_MS, span * factor));
    const f = Math.max(0, Math.min(1, anchorFrac));
    const anchor = this.viewStart + f * span;
    this.tip = null;
    this.setView(anchor - f * nextSpan, anchor - f * nextSpan + nextSpan);
  }

  resetZoom(redraw = true) {
    this.viewStart = 0;
    this.viewEnd = CURVE_DAY_MS;
    this.tip = null;
    this.syncZoomUi();
    if (redraw) this.draw();
  }

  syncZoomUi() {
    const root = this.shadowRoot;
    if (!root) return;
    const zoomed = this.isZoomed();
    const atMin = (this.viewEnd - this.viewStart) <= CURVE_MIN_SPAN + 1000;
    const svg = root.getElementById("svg");
    svg?.classList?.toggle("zoomed", zoomed);
    if (!zoomed) svg?.classList?.remove("panning");
    const outBtn = root.getElementById("zoom-out");
    const inBtn = root.getElementById("zoom-in");
    const resetBtn = root.getElementById("zoom-reset");
    const rangeEl = root.getElementById("zoom-range");
    const t = this.config?.text || {};
    if (resetBtn) {
      resetBtn.hidden = !zoomed;
      const lbl = t.zoomReset || "Reset zoom";
      resetBtn.setAttribute?.("aria-label", lbl);
      resetBtn.setAttribute?.("title", lbl);
    }
    if (outBtn) {
      outBtn.disabled = !zoomed;
      const lbl = t.zoomOut || "Zoom out";
      outBtn.setAttribute?.("aria-label", lbl);
      outBtn.setAttribute?.("title", lbl);
    }
    if (inBtn) {
      inBtn.disabled = atMin;
      const lbl = t.zoomIn || "Zoom in";
      inBtn.setAttribute?.("aria-label", lbl);
      inBtn.setAttribute?.("title", lbl);
    }
    if (rangeEl) {
      rangeEl.hidden = !zoomed;
      if (zoomed) {
        const fmtHm = (ms) => {
          const m = Math.round(ms / 60000);
          return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}`;
        };
        rangeEl.textContent = `${fmtHm(this.viewStart)}–${fmtHm(this.viewEnd)}`;
      }
    }
  }

  connectedCallback() {
    this.timer = setInterval(() => {
      // Past days do not change; today's figures are fetched again.
      const today = midnight().getTime();
      for (const id of Object.keys(this.history)) if (this.history[id].day === today) delete this.history[id];
      for (const id of Object.keys(this.energy)) if (id.endsWith(`@${today}`)) delete this.energy[id];
      delete this.hours[today];
      this.refresh();
    }, 5 * 60 * 1000);
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      this._onForecastHook = () => { this.tileSignature = null; this.tiles(); this.refresh(); };
      window.addEventListener("energylib-forecast-hook", this._onForecastHook);
    }
    // The phone pages set hass before putting the card on screen: fetch once it is
    // laid out, and whenever it comes on screen still unfetched, instead of waiting for
    // the next state change.
    requestAnimationFrame(() => { if (this._hass) this.refresh(); });
    this.shownWatch = this.shownWatch || watchShown(this, () => { if (this._hass && this.stale) this.refresh(); });
  }

  disconnectedCallback() {
    clearInterval(this.timer);
    if (this._onForecastHook && typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("energylib-forecast-hook", this._onForecastHook);
    }
    this.shownWatch?.disconnect(); this.shownWatch = null;
  }

  // True if the viewed day recorded any battery charge/discharge or power flow.
  hasBatteryOn(day) {
    if (this.offset === 1) return Boolean(this.forecast?.has_battery);
    const bat = this.tabs.find((tab) => tab.key === "battery");
    if (!bat) return false;
    if (bat.energy.some((e) => {
      const v = this.energy[`${e.entity}@${day}`];
      return Number.isFinite(v) && Math.abs(v) >= .05;
    })) return true;
    const h = this.history[bat.power];
    return Boolean(h && h.day === day && h.points?.some((p) => Math.abs(p.v) >= .03));
  }

  // Hide the battery tile only when disconnected right now AND the viewed day has no battery activity.
  // Switching to yesterday (or earlier today before unplugging) automatically reveals the battery tab!
  syncBattery() {
    const disconnected = this._hass?.states?.[this.config.alarm_entity]?.attributes?.battery_disconnected === true;
    const day = this.dayStart().getTime();
    this.classList.toggle("nobattery", disconnected && !this.hasBatteryOn(day));
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    inkTheme(this, hass);
    this.syncBattery();
    this.tiles();
    // After a failed fetch, try again at most every 15 s (not on every state change while HA
    // is still starting).
    if (first || (this.stale && !(this.retryAt > Date.now()) && onScreen(this))) this.refresh();
    else this.live();
  }

  // The day's energy on each tile (11-23, user: the live watts are on top of the house; the
  // tiles carry the day's kWh, as in the reference app): PV generated, home used, and for the
  // grid and the battery both directions. Follows the date switch.
  tiles() {
    const t = this.curveText();
    const start = this.dayStart(), day = start.getTime();
    // Which day the figures are for, beside the name (user 11-23: "今日"): 今日 / 昨天 / 明天 / the date.
    let when = t.dayPrefix || t.dayToday || "";
    if (this.offset === 1) when = t.dayForecastShort;
    else if (this.offset === -1) when = t.dayYesterday || "";
    else if (this.offset < -1) {
      try { when = start.toLocaleDateString(this._hass?.locale?.language || undefined, { month: "short", day: "numeric" }); } catch (e) { when = ""; }
    }
    const valsOf = (tab) => (this.offset === 1
      ? (this.forecastTotalsFor(tab) || tab.energy.map(() => NaN))
      : tab.energy.map((e) => this.energy[`${e.entity}@${day}`]));
    const signature = JSON.stringify([when, this.offset, this.tabs.map((tab) => valsOf(tab))]);
    if (signature === this.tileSignature) return;
    this.tileSignature = signature;
    const part = (tag, text) => { const el = document.createElement(tag); el.textContent = text; return el; };
    for (const tab of this.tabs) {
      const node = this.shadowRoot.getElementById(`live-${tab.key}`);
      if (!node) continue;
      this.shadowRoot.getElementById(`way-${tab.key}`).textContent = when;
      const values = valsOf(tab);
      // Bought and sold, discharged and charged each on a line of their own: the day's
      // balance ("bought 1.2") read as the opposite of the live "selling" above it (12-22).
      node.replaceChildren(...tab.energy.map((e, i) => {
        const line = part("span", "");
        const label = part("i", e.label || "");
        const way = CURVE_WAYS[tab.key];
        if (way) label.style.color = ink(way[i]);
        const figure = part("span", "");
        figure.className = "fig";
        figure.append(part("b", Number.isFinite(values[i]) ? Math.max(values[i], 0).toFixed(1) : "--"), part("small", "kWh"));
        line.title = e.label || "";
        line.append(label, figure);
        return line;
      }));
    }
    this.drawSparks(day);
  }

  drawSparks(day) {
    const dayMs = 24 * 3600 * 1000;
    const nowMs = this.offset === 0 ? Math.max(CURVE_BUCKET_MS, Math.min(dayMs, Date.now() - day)) : dayMs;
    for (const tab of this.tabs) {
      const sp = this.shadowRoot?.getElementById(`spark-${tab.key}`);
      if (!sp) continue;
      const h = this.history[tab.power];
      let pts = h && h.day === day ? h.points : null;
      if (!pts || !pts.length) { sp.innerHTML = ""; continue; }
      if (pts.length === 1 && !pts.offline) {
        const endT = Math.max(pts[0].t + CURVE_BUCKET_MS, nowMs);
        pts = [pts[0], { t: endT, v: pts[0].v }];
      }
      const vals = pts.map((p) => Math.abs(p.v));
      const max = Math.max(0.2, ...vals);
      const col = (CURVE_COLORS[tab.key] || CURVE_COLORS.load)[0];
      sp.innerHTML = pointRuns(pts).map((run) => {
        const coords = run.map((p) => {
          const px = ((Math.min(Math.max(p.t, 0), dayMs) / dayMs) * 58 + 1).toFixed(1);
          const py = (20 - (Math.abs(p.v) / max) * 17).toFixed(1);
          return `${px},${py}`;
        });
        const firstX = coords[0].split(",")[0];
        const lastX = coords[coords.length - 1].split(",")[0];
        return `<polygon points="${firstX},21 ${coords.join(" ")} ${lastX},21" fill="${col}" fill-opacity="0.18"/>`
          + `<polyline points="${coords.join(" ")}" fill="none" stroke="${col}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>`;
      }).join("");
    }
  }

  // The readings shown, in the tiles' order; without a battery its tile is hidden, so it is
  // left out, and with nothing left the first reading shows.
  shown() {
    const hidden = this.classList.contains("nobattery") ? "battery" : null;
    const list = this.tabs.filter((tab) => this.keys.includes(tab.key) && tab.key !== hidden);
    return list.length ? list : this.tabs.filter((tab) => tab.key !== hidden).slice(0, 1);
  }

  dayStart() {
    const d = midnight();
    d.setDate(d.getDate() + this.offset);
    return d;
  }

  mark() {
    const keys = this.shown().map((tab) => tab.key);
    this.shadowRoot.querySelectorAll(".tile")
      .forEach((b) => b.setAttribute("aria-pressed", String(keys.includes(b.dataset.key))));
  }

  async refresh() {
    const hass = this._hass;
    const shown = this.shown();
    this.mark();
    if (!hass?.callWS || !shown.length) return;
    this.stale = !onScreen(this);
    if (this.stale) return;
    this.draw();
    if (this.loading) { this.again = true; return; }
    const start = this.dayStart();
    const end = new Date(start);
    end.setDate(end.getDate() + 1);
    const day = start.getTime();
    const today = this.offset === 0;
    const tomorrow = this.offset === 1;
    const localJobs = [];
    const forecastWs = this.forecastWs();
    // Never let slow external Open-Meteo / 28-day forecast computation block local today/past history paint.
    if (forecastWs && !this._fcLoading && (!this.forecast || Date.now() - this.forecastAt > 5 * 60 * 1000)) {
      this._fcLoading = true;
      const fcJob = hass.callWS({ type: forecastWs })
        .then((r) => {
          this.forecast = r?.available ? r : null;
          this.forecastAt = Date.now();
          if (this._hass) {
            this.syncBattery();
            this.mark();
            this.tiles();
            this.draw();
          }
        })
        .catch(() => { this.forecastAt = Date.now() - 4 * 60 * 1000; })
        .finally(() => { this._fcLoading = false; });
      if (tomorrow) localJobs.push(fcJob);
    }
    // Past & today fetch real recorder history & statistics first for instant paint.
    if (!tomorrow) {
      // The shown readings, the battery power (to detect historical battery days even if unplugged today),
      // and every power reading needed for the day's periods (one request).
      const socEnt = this.config.soc_entity;
      const wanted = [...new Set([...this.tabs.map((tab) => tab.power), socEnt, ...Object.values(this.config.segments || {})].filter(Boolean))]
        .filter((id) => !this.history[id] || this.history[id].day !== day);
      if (wanted.length) {
        localJobs.push(hass.callWS({
          type: "history/history_during_period", start_time: start.toISOString(), end_time: end.toISOString(), entity_ids: wanted,
          minimal_response: true, no_attributes: true, significant_changes_only: false,
        }).then((r) => {
          for (const id of wanted) {
            const unit = hass.states[id]?.attributes?.unit_of_measurement;
            const isSoc = id === socEnt;
            this.history[id] = { day, points: curvePoints(r?.[id], day, unit, isSoc) };
          }
        // A failed fetch (HA still starting: "unknown command") is not cached as an
        // empty day; the next update tries again.
        }).catch(() => { for (const id of wanted) delete this.history[id]; this.stale = true; this.retryAt = Date.now() + 15000; }));
      }
      for (const id of [...new Set(this.tabs.flatMap((x) => [...x.energy.map((e) => e.entity), x.exportEnergy].filter(Boolean)))]) {
        const key = `${id}@${day}`;
        if (this.energy[key] !== undefined) continue;
        const period = today ? { calendar: { period: "day" } }
          : { fixed_period: { start_time: start.toISOString(), end_time: end.toISOString() } };
        localJobs.push(hass.callWS({ type: "recorder/statistic_during_period", statistic_id: id, ...period, types: ["change"] })
          .then((r) => { this.energy[key] = Number.isFinite(r?.change) ? Math.max(r.change, 0) : null; })
          .catch(() => { delete this.energy[key]; this.stale = true; this.retryAt = Date.now() + 15000; }));
      }
      const counters = this.counters();
      if (counters.solar && counters.export && !this.hours[day]) {
        localJobs.push(energyHours(hass, counters, start, end)
          .then((hours) => { this.hours[day] = hours; })
          .catch(() => { this.hours[day] = []; })); // the day's totals do
      }
    }
    if (!localJobs.length) { this.syncBattery(); this.mark(); this.tiles(); this.draw(); return; }
    this.loading = true;
    try { await Promise.all(localJobs); } finally { this.loading = false; }
    this.syncBattery();
    this.mark();
    this.tiles();
    this.draw();
    // Another reading or day was picked meanwhile.
    if (this.again) { this.again = false; this.refresh(); }
  }

  // The day's energy counters by name, for solarSelfUse.
  counters() {
    const tab = (key) => (this.config.tabs || []).find((item) => item.key === key);
    const [bought, sold] = tab("grid")?.energy || [], [out, into] = tab("battery")?.energy || [];
    const solar = tab("solar");
    return { solar: solar?.energy[0]?.entity, import: bought?.entity, export: solar?.exportEnergy || sold?.entity,
      charge: into?.entity, discharge: out?.entity };
  }

  // The live readings extend today's curves between history fetches.
  live() {
    if (this.offset !== 0 || !onScreen(this)) return;
    let changed = false;
    let wokeFromStandby = false;
    for (const tab of this.shown()) {
      const h = this.history[tab.power];
      // Only when this reading changed (hass updates on every entity in HA).
      const state = this._hass.states[tab.power];
      if (!h || h.day !== midnight().getTime() || state === this.seen[tab.power]) continue;
      this.seen[tab.power] = state;
      const w = stateWatts(this._hass, tab.power);
      if (w === null) {
        // Offline now: the line ends here until readings come back.
        if (!h.points.offline) { h.points.offline = true; changed = true; }
        continue;
      }
      const t = Date.now() - h.day;
      const last = h.points[h.points.length - 1];
      const prevV = last ? last.v : 0;
      const curKw = w / 1000;
      if (Math.abs(prevV) <= 0.003 && Math.abs(curKw) > 0.03) wokeFromStandby = true;
      const fPts = this.forecast?.days?.["0"]?.points?.[tab.key];
      if (fPts?.length && Math.abs(curKw - fPts[0][1]) > 0.08) wokeFromStandby = true;
      if (last && Math.floor(last.t / CURVE_BUCKET_MS) === Math.floor(t / CURVE_BUCKET_MS)) {
        last.n = (last.n || 1) + 1;
        last.v += (w / 1000 - last.v) / last.n; // running mean of the 5 minutes so far
      } else {
        h.points.push({ t: Math.floor(t / CURVE_BUCKET_MS) * CURVE_BUCKET_MS + CURVE_BUCKET_MS / 2, v: w / 1000, n: 1,
          ...(h.points.offline ? { gap: true } : {}) });
      }
      h.points.offline = false;
      h.points.lastV = curKw;
      changed = true;
    }
    const socEnt = this.config?.soc_entity;
    const hSoc = socEnt && this.history[socEnt];
    const socSt = socEnt && this._hass.states[socEnt];
    if (hSoc && hSoc.day === midnight().getTime() && socSt && socSt !== this.seen[socEnt]) {
      this.seen[socEnt] = socSt;
      const pct = socSt.state === "" ? NaN : Number(socSt.state);
      if (Number.isFinite(pct) && pct >= 0 && pct <= 100) {
        const t = Date.now() - hSoc.day;
        const last = hSoc.points[hSoc.points.length - 1];
        if (last && Math.floor(last.t / CURVE_BUCKET_MS) === Math.floor(t / CURVE_BUCKET_MS)) {
          last.n = (last.n || 1) + 1;
          last.v += (pct - last.v) / last.n;
        } else {
          hSoc.points.push({ t: Math.floor(t / CURVE_BUCKET_MS) * CURVE_BUCKET_MS + CURVE_BUCKET_MS / 2, v: pct, n: 1,
            ...(hSoc.points.offline ? { gap: true } : {}) });
        }
        hSoc.points.offline = false;
        changed = true;
      } else hSoc.points.offline = true;
    }
    if (wokeFromStandby && this.forecastWs() && Date.now() - this.forecastAt > 15 * 1000) {
      this.forecastAt = 0;
      this.refresh();
    } else if (changed) {
      this.draw();
    }
  }

  pointAt(e) {
    const svg = this.shadowRoot.getElementById("svg");
    const rect = svg.getBoundingClientRect();
    if (!rect.width) return;
    this.tip = ((e.clientX - rect.left) / rect.width) * CURVE_W;
    this.draw();
  }

  draw() {
    const root = this.shadowRoot;
    const shown = this.shown();
    const t = this.curveText();
    if (!shown.length) return;
    const multi = shown.length > 1;
    const start = this.dayStart();
    const day = start.getTime();
    // Title and the day: yesterday, today, tomorrow (when forecast available), or date in HA's language.
    const esc = (v) => String(v ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]);
    const tomorrow = this.offset === 1;
    const fDay = this.forecastDay();
    const titleEl = root.getElementById("title");
    const baseTitle = shown.map((tab) => tab.label).join(" · ");
    if (tomorrow) {
      const wKey = this.forecast?.weather;
      const wLabel = wKey ? (t.weatherConds?.[wKey] || "") : "";
      const badge = wLabel ? `${t.dayForecastBadge} · ${wLabel}` : t.dayForecastBadge;
      titleEl.innerHTML = `${esc(baseTitle)}<span class="fbadge">${esc(badge)}</span>`;
    } else {
      titleEl.textContent = baseTitle;
    }
    const socBtn = root.getElementById("soc-btn");
    const hasSoc = this.hasSocOverlay(day);
    socBtn.hidden = !hasSoc;
    if (hasSoc) {
      socBtn.setAttribute("aria-pressed", String(this.socOn));
      const socVal = this.offset === 0 && this.config.soc_entity ? Number(this._hass?.states?.[this.config.soc_entity]?.state) : NaN;
      const socLbl = t.socLine || "SOC";
      root.getElementById("soc-lbl").textContent = Number.isFinite(socVal) ? `${socLbl} ${Math.round(socVal)}%` : socLbl;
    }
    // The forecast service stops today's forecast while the inverter reads all zero (standby):
    // say so, or the curve just looks broken (12-07).
    const fnote = root.getElementById("fnote");
    const paused = this.offset === 0 && Boolean(this.forecastWs() && this.forecast?.today_paused && t.dayForecastPaused);
    fnote.hidden = !paused;
    fnote.textContent = paused ? t.dayForecastPaused : "";
    const lang = this._hass?.locale?.language || this._hass?.language || undefined;
    let dayText;
    try { dayText = start.toLocaleDateString(lang, { month: "short", day: "numeric" }); } catch (e) { dayText = start.toDateString(); }
    root.getElementById("day").textContent = tomorrow ? (t.dayTomorrow)
      : this.offset === 0 ? (t.dayToday || dayText)
      : this.offset === -1 ? (t.dayYesterday || dayText) : dayText;
    root.getElementById("next").disabled = this.offset >= (this.hasTomorrow() ? 1 : 0);
    root.getElementById("prev").disabled = this.offset <= -CURVE_DAYS + 1;
    const kwh = (id, tabKey = null, idx = 0) => {
      if (tomorrow && tabKey) {
        const vals = this.forecastTotalsFor({ key: tabKey });
        return vals ? vals[idx] : NaN;
      }
      return this.energy[`${id}@${day}`];
    };
    const fmt = (x) => (Number.isFinite(x) ? x.toFixed(1) : "--");
    const item = (value, label, color) => `<div class="item"><b style="color:${ink(color)}">${fmt(value)}<small>kWh</small></b><span>${label}</span></div>`;
    const colorsOf = (tab) => CURVE_COLORS[tab.key] || CURVE_COLORS.load;
    const [up, down] = CURVE_WAYS[shown[0].key] || colorsOf(shown[0]);
    if (multi) {
      // Several readings: each one's day in its line's colour, as on its tile (both
      // directions of the grid and the battery).
      root.getElementById("sum").innerHTML = shown.map((tab) => {
        const v = tomorrow ? (this.forecastTotalsFor(tab) || []) : tab.energy.map((e) => kwh(e.entity));
        return tab.energy.map((e, i) => item(v[i], esc(tab.energy.length > 1 ? `${tab.label} · ${e.label}` : tab.label), colorsOf(tab)[0])).join("");
      }).join("");
    } else {
      // One reading: its figure, or in, out and their difference.
      const tab = shown[0];
      const e = tab.energy;
      const v0 = kwh(e[0]?.entity, tab.key, 0);
      const v1 = kwh(e[1]?.entity, tab.key, 1);
      const expVal = tomorrow ? fDay?.totals?.grid_export : kwh(tab.exportEnergy);
      const dayTotals = () => (tomorrow ? { solar: v0, export: expVal, import: fDay?.totals?.grid_import, charge: fDay?.totals?.bat_charge, discharge: fDay?.totals?.bat_discharge }
        : Object.fromEntries(Object.entries(this.counters()).map(([key, id]) => [key, kwh(id)])));
      let extraHtml = "";
      if (!tomorrow && fDay) {
        if (tab.key === "solar" && fDay.remaining?.solar >= 0.1 && Number.isFinite(fDay.totals?.solar)) {
          extraHtml += `<div class="item"><b style="color:${ink(up)};opacity:.78">${fmt(fDay.totals.solar)}<small>kWh</small></b><span>${esc(t.dayEstTotal)}</span></div>`;
        } else if (tab.key === "load" && fDay.remaining?.load >= 0.1 && Number.isFinite(fDay.totals?.load)) {
          extraHtml += `<div class="item"><b style="color:${ink(up)};opacity:.78">${fmt(fDay.totals.load)}<small>kWh</small></b><span>${esc(t.dayEstTotal)}</span></div>`;
        } else if (tab.key === "battery" && fDay.full_at) {
          extraHtml += `<div class="item"><b style="color:${ink(up)};opacity:.85">${esc(fDay.full_at)}</b><span>${esc(t.dayEstFull)}</span></div>`;
        }
      } else if (tomorrow && tab.key === "battery" && fDay?.full_at) {
        extraHtml += `<div class="item"><b style="color:${ink(up)};opacity:.85">${esc(fDay.full_at)}</b><span>${esc(t.dayEstFull)}</span></div>`;
      }
      root.getElementById("sum").innerHTML = tab.net && e.length === 2
        ? item(v0, e[0].label, up) + `<span class="op">−</span>` + item(v1, e[1].label, down)
          + `<span class="op">=</span>` + item(Number.isFinite(v0) && Number.isFinite(v1)
            ? v0 - v1 : NaN, t.dayNet || "Net", "var(--primary-text-color)") + extraHtml
        : e.map((x, i) => item(i ? v1 : v0, x.label, i ? down : up)).join("")
          // PV: how much of it stayed at home, from the today card (11-23).
          + (tab.exportEnergy && Number.isFinite(v0) && v0 > 0 && Number.isFinite(expVal)
            ? `<div class="item"><b>${(tomorrow ? null : solarSelfUse(this.hours[day])) ?? solarSelfUse([dayTotals()])}<small>%</small></b>`
              + `<span>${(t.selfUse || "").replace(/\s*\{value\}\s*%?\s*/, " ").trim()}</span></div>` : "")
          + extraHtml;
    }
    this.drawRecap(day, fDay, tomorrow);

    const svg = root.getElementById("svg");
    const ns = "http://www.w3.org/2000/svg";
    const el = (tag, attrs, text) => {
      const node = document.createElementNS(ns, tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
      if (text !== undefined) node.textContent = text;
      return node;
    };
    // A past day: the last reading held until midnight; today: held until now so
    // an unchanged standby period (0 W since 0:00) stays a flat solid line to now.
    const dayMs = 24 * 3600 * 1000;
    const nowMs = this.offset === 0 ? Math.max(0, Math.min(dayMs, Date.now() - day)) : dayMs;
    const series = shown.map((tab) => {
      if (tomorrow) {
        const fPts = this.forecastSeriesFor(tab.key);
        return { tab, points: [], fPoints: fPts, color: colorsOf(tab)[0] };
      }
      const h = this.history[tab.power];
      let points = h && h.day === day ? h.points : null;
      // Offline at the end (or right now): the line stops at the last reading.
      if (points?.length && !points.offline && !(this.offset === 0 && stateWatts(this._hass, tab.power) === null)) {
        const liveW = this.offset === 0 ? stateWatts(this._hass, tab.power) : null;
        const holdV = liveW !== null ? liveW / 1000 : (Number.isFinite(points.lastV) ? points.lastV : points[points.length - 1].v);
        const lastPt = points[points.length - 1];
        if (this.offset < 0 && lastPt.t < dayMs - CURVE_BUCKET_MS) {
          points = holdUntil(points, dayMs - CURVE_BUCKET_MS / 2, holdV);
        } else if (this.offset === 0 && lastPt.t < nowMs - CURVE_BUCKET_MS) {
          points = holdUntil(points, nowMs, holdV);
        }
      }
      let fPoints = [];
      if (this.offset === 0 && fDay) {
        const rawF = this.forecastSeriesFor(tab.key);
        const lastReal = points?.length ? points[points.length - 1] : null;
        const cutT = lastReal ? lastReal.t : (this.forecast?.now_ms ?? nowMs);
        const tail = rawF.filter((p) => p.t > cutT);
        fPoints = lastReal && tail.length ? [{ t: lastReal.t, v: lastReal.v, forecast: true }, ...tail] : tail;
      }
      return { tab, points, fPoints, color: colorsOf(tab)[0] };
    });
    svg.replaceChildren(el("title", { id: "aria" }, `${shown.map((tab) => tab.label).join(", ")}: ${t.dayAria || ""}`));
    this.drawSparks(day);
    this.periods(day);
    const socEnt = this.config?.soc_entity;
    const showSoc = hasSoc && this.socOn;
    let socReal = [], socForecast = [];
    if (showSoc) {
      if (tomorrow) {
        socForecast = this.forecastSeriesFor("soc");
      } else {
        const hs = socEnt && this.history[socEnt];
        if (hs && hs.day === day) socReal = hs.points || [];
        if (this.offset === 0 && socReal.length && !socReal.offline && socReal[socReal.length - 1].t < nowMs - CURVE_BUCKET_MS) {
          socReal = [...socReal, { t: nowMs, v: socReal[socReal.length - 1].v }];
        }
        if (this.offset === 0 && fDay) {
          const rawS = this.forecastSeriesFor("soc");
          const lastS = socReal.length ? socReal[socReal.length - 1] : null;
          const cutS = lastS ? lastS.t : (this.forecast?.now_ms ?? nowMs);
          const tailS = rawS.filter((p) => p.t > cutS);
          socForecast = lastS && tailS.length ? [{ t: lastS.t, v: lastS.v, forecast: true }, ...tailS] : tailS;
        }
      }
    }
    const drawSoc = showSoc && (socReal.length + socForecast.length > 0);
    const { left, top, bottom } = CURVE_PAD;
    const right = drawSoc ? 28 : CURVE_PAD.right;
    this._lastRight = right;
    const plotW = CURVE_W - left - right;
    const plotH = CURVE_H - top - bottom;
    const vStart = this.viewStart ?? 0;
    const vEnd = this.viewEnd ?? dayMs;
    const vSpan = Math.max(1, vEnd - vStart);
    const zoomed = this.isZoomed();
    const x = (ms) => left + ((ms - vStart) / vSpan) * plotW;
    const tickStep = vSpan > 12 * 3600000 ? 6 * 3600000
      : vSpan > 6 * 3600000 ? 2 * 3600000
      : vSpan > 3 * 3600000 ? 3600000
      : vSpan > 1.5 * 3600000 ? 1800000
      : 900000;
    const firstTick = Math.ceil(vStart / tickStep) * tickStep;
    let lastLabelX = -1e9;
    for (let ms = firstTick; ms <= vEnd + 1; ms += tickStep) {
      const px = x(ms);
      if (px - lastLabelX < 34) continue;
      const mins = Math.round(ms / 60000);
      const lbl = `${Math.floor(mins / 60)}:${String(mins % 60).padStart(2, "0")}`;
      const anchor = px - left < 16 ? "start" : (left + plotW - px < 16 ? "end" : "middle");
      svg.append(el("text", { x: px, y: CURVE_H - 5, class: "axis", "text-anchor": anchor }, lbl));
      lastLabelX = px;
    }
    if (!tomorrow && series.some((sr) => !sr.points)) return; // still loading
    const drawn = series.filter((sr) => (sr.points?.length || 0) + (sr.fPoints?.length || 0) > 0);
    if (!drawn.length && !drawSoc) {
      svg.append(el("text", { x: CURVE_W / 2, y: CURVE_H / 2, class: "empty", "text-anchor": "middle" }, t.dayNoData || "--"));
      return;
    }
    // Optional export power limit reference line on the grid curve (negative kW = export).
    const expLimitKw = (() => {
      if (!this.config?.export_limit_entity || !shown.some((tab) => tab.key === "grid")) return null;
      const enId = this.config.export_limit_enable_entity;
      if (enId && this._hass?.states?.[enId]?.state !== "on") return null;
      const v = Number(this._hass?.states?.[this.config.export_limit_entity]?.state);
      return Number.isFinite(v) && v > 0 ? v : null;
    })();
    // One scale for all real + forecast lines shown (rescale to visible time window when zoomed).
    const visibleSlice = (pts) => {
      if (!pts?.length) return [];
      if (!zoomed) return pts;
      let lo = 0, hi = pts.length - 1;
      while (lo < pts.length && pts[lo].t < vStart) lo++;
      while (hi >= 0 && pts[hi].t > vEnd) hi--;
      const a = Math.max(0, lo - 1), b = Math.min(pts.length - 1, hi + 1);
      return a <= b ? pts.slice(a, b + 1) : [];
    };
    const visPts = drawn.flatMap((sr) => [...visibleSlice(sr.points), ...visibleSlice(sr.fPoints)]);
    const scalePts = visPts.length ? visPts : drawn.flatMap((sr) => [...(sr.points || []), ...(sr.fPoints || [])]);
    if (expLimitKw !== null && scalePts.some((p) => p.v <= -expLimitKw * 0.5)) {
      scalePts.push({ t: 0, v: -expLimitKw });
    }
    const { min, max, step } = curveScale(scalePts);
    const y = (v) => top + ((max - v) / (max - min)) * plotH;
    for (let v = min; v <= max + step / 2; v += step) {
      const value = Math.round(v * 100) / 100;
      svg.append(el("line", { x1: left, x2: CURVE_W - right, y1: y(value), y2: y(value), class: value === 0 ? "zero" : "gridline" }),
        el("text", { x: left - 4, y: y(value) + 3, class: "axis", "text-anchor": "end" }, String(value)));
    }
    svg.append(el("text", { x: left - 4, y: 8, class: "axis", "text-anchor": "end" }, "kW"));
    if (expLimitKw !== null && -expLimitKw >= min && -expLimitKw <= max) {
      const ly = y(-expLimitKw);
      svg.append(
        el("line", { x1: left, x2: CURVE_W - right, y1: ly, y2: ly, class: "exp-line" }),
        el("text", { x: CURVE_W - right - 2, y: ly - 3, class: "exp-lbl", "text-anchor": "end" },
          fillText(translate(this._hass, "happening").limitLine, { limit: expLimitKw })),
      );
    }
    // History keeps changes only: between two readings the last value held, so the line
    // stays level until just before the next one (no slope over the night). Render each
    // continuous run with a monotone cubic Hermite spline (silky smooth, zero overshoot).
    const lineOf = (points, smooth = false) => pointRuns(points).map((run) => {
      const coords = [];
      for (let i = 0; i < run.length; i++) {
        const p = run[i], prev = run[i - 1];
        if (!smooth && prev && p.t - prev.t > 2 * CURVE_BUCKET_MS) {
          coords.push([x(p.t - CURVE_BUCKET_MS), y(prev.v)]);
        }
        coords.push([x(p.t), y(p.v)]);
      }
      return smoothSplinePath(coords);
    }).join(" ");
    const id = `c${Math.random().toString(36).slice(2, 8)}`;
    const defs = el("defs", {});
    const plotClip = el("clipPath", { id: `${id}-plot` });
    plotClip.append(el("rect", { x: left, y: top - 4, width: plotW, height: plotH + 8 }));
    defs.append(plotClip);
    if (!multi && drawn.length) {
      // Above zero in one colour, below in the other (import / export, discharge / charge).
      const points = drawn[0].points || [];
      const fPoints = drawn[0].fPoints || [];
      const clip = (name, y1, y2) => {
        const c = el("clipPath", { id: `${id}-${name}` });
        c.append(el("rect", { x: left, y: y1, width: plotW, height: Math.max(y2 - y1, 0) }));
        defs.append(c);
      };
      clip("up", 0, y(0));
      clip("down", y(0), CURVE_H);
      const grad = (name, color, flip, op = 0.45) => {
        const g = el("linearGradient", { id: `${id}-${name}g`, x1: 0, x2: 0, y1: flip ? 1 : 0, y2: flip ? 0 : 1 });
        g.append(el("stop", { offset: 0, "stop-color": color, "stop-opacity": op }), el("stop", { offset: 1, "stop-color": color, "stop-opacity": 0.02 }));
        defs.append(g);
      };
      grad("up", up, false, 0.45);
      grad("down", down, true, 0.45);
      grad("fup", up, false, 0.18);
      grad("fdown", down, true, 0.18);
      svg.append(defs);
      if (points.length) {
        const line = lineOf(points);
        const area = pointRuns(points).map((run) => `${lineOf(run)} L${x(run[run.length - 1].t).toFixed(1)} ${y(0)} L${x(run[0].t).toFixed(1)} ${y(0)} Z`).join(" ");
        for (const [name, color] of [["up", up], ["down", down]]) {
          const g = el("g", { "clip-path": `url(#${id}-${name})` });
          g.append(el("path", { d: area, fill: `url(#${id}-${name}g)` }),
            el("path", { d: line, fill: "none", stroke: color, "stroke-width": 1.8, "stroke-linecap": "round", "stroke-linejoin": "round" }));
          svg.append(g);
        }
      }
      if (fPoints.length > 1) {
        const fLine = lineOf(fPoints, true);
        const fArea = `${fLine} L${x(fPoints[fPoints.length - 1].t).toFixed(1)} ${y(0)} L${x(fPoints[0].t).toFixed(1)} ${y(0)} Z`;
        for (const [name, gname, color] of [["up", "fup", up], ["down", "fdown", down]]) {
          const g = el("g", { "clip-path": `url(#${id}-${name})` });
          g.append(el("path", { d: fArea, fill: `url(#${id}-${gname}g)` }),
            el("path", { d: fLine, fill: "none", stroke: color, "stroke-width": 1.6, "stroke-dasharray": "4 3", "stroke-opacity": 0.82, "stroke-linecap": "round", "stroke-linejoin": "round" }));
          svg.append(g);
        }
      }
    } else {
      svg.append(defs);
      // Several readings: a line each in its tile's colour, no fill (one would hide another).
      for (const sr of drawn) {
        if (sr.points?.length) {
          svg.append(el("path", { d: lineOf(sr.points), fill: "none", stroke: sr.color, "stroke-width": 1.6, "stroke-linecap": "round", "stroke-linejoin": "round", "clip-path": `url(#${id}-plot)` }));
        }
        if (sr.fPoints?.length > 1) {
          svg.append(el("path", { d: lineOf(sr.fPoints, true), fill: "none", stroke: sr.color, "stroke-width": 1.5, "stroke-dasharray": "4 3", "stroke-opacity": 0.8, "stroke-linecap": "round", "stroke-linejoin": "round", "clip-path": `url(#${id}-plot)` }));
        }
      }
    }
    const dotColor = (sr, v) => (multi ? sr.color : (v < 0 ? down : up));
    if (this.offset === 0) {
      for (const sr of drawn) {
        if (!sr.points?.length) continue;
        const last = sr.points[sr.points.length - 1];
        if (last.t < vStart || last.t > vEnd) continue;
        svg.append(el("circle", { cx: x(last.t), cy: y(last.v), r: 3.5, fill: dotColor(sr, last.v), stroke: "var(--card-background-color,#1c1c1c)", "stroke-width": 1.5 }));
      }
    }
    const ySoc = (pct) => top + ((100 - Math.max(0, Math.min(100, pct))) / 100) * plotH;
    if (drawSoc) {
      for (const pct of [0, 50, 100]) {
        svg.append(el("text", { x: CURVE_W - right + 4, y: ySoc(pct) + 3, class: "axis", style: `fill:${ink(CURVE_SOC_COLOR)}` }, `${pct}%`));
      }
      const socLineOf = (pts) => pointRuns(pts).map((run) => smoothSplinePath(smoothSocRun(run).map((p) => [x(p.t), ySoc(p.v)]))).join(" ");
      if (socReal.length > 1) {
        svg.append(el("path", { d: socLineOf(socReal), fill: "none", stroke: CURVE_SOC_COLOR, "stroke-width": 1.8, "stroke-opacity": 0.92, "stroke-linecap": "round", "stroke-linejoin": "round", "clip-path": `url(#${id}-plot)` }));
      }
      if (socForecast.length > 1) {
        svg.append(el("path", { d: socLineOf(socForecast), fill: "none", stroke: CURVE_SOC_COLOR, "stroke-width": 1.6, "stroke-dasharray": "3 3", "stroke-opacity": 0.8, "stroke-linecap": "round", "stroke-linejoin": "round", "clip-path": `url(#${id}-plot)` }));
      }
      if (this.offset === 0 && socReal.length) {
        const lastS = socReal[socReal.length - 1];
        if (lastS.t >= vStart && lastS.t <= vEnd) {
          svg.append(el("circle", { cx: x(lastS.t), cy: ySoc(lastS.v), r: 3, fill: CURVE_SOC_COLOR, stroke: "var(--card-background-color,#1c1c1c)", "stroke-width": 1.2 }));
        }
      }
    }
    // Tap or hover: the readings at that time (spans both real history and dashed forecast!).
    if (this.tip !== null && this.tip !== undefined && (drawn.length || drawSoc)) {
      const ms = Math.max(vStart, Math.min(vEnd, vStart + ((this.tip - left) / plotW) * vSpan));
      const pickNear = (all) => {
        const inView = zoomed ? all.filter((p) => p.t >= vStart && p.t <= vEnd) : all;
        const pool = inView.length ? inView : all;
        return pool.reduce((a, b) => (Math.abs(b.t - ms) < Math.abs(a.t - ms) ? b : a));
      };
      const near = drawn.map((sr) => ({ sr, p: pickNear([...(sr.points || []), ...(sr.fPoints || [])]) }));
      const allSoc = drawSoc ? [...socReal, ...socForecast] : [];
      const nearSoc = allSoc.length ? pickNear(allSoc) : null;
      const refPt = near[0]?.p || nearSoc;
      const at = refPt.t;
      const isFc = Boolean(refPt.forecast);
      const px = x(at);
      if (px >= left - 2 && px <= left + plotW + 2) {
        const hm = `${Math.floor(at / 3600000)}:${String(Math.floor((at % 3600000) / 60000)).padStart(2, "0")}`;
        const hmLabel = isFc ? `${hm} ${t.dayForecastShort}` : hm;
        svg.append(el("line", { x1: px, x2: px, y1: top, y2: top + plotH, stroke: "var(--secondary-text-color)", "stroke-width": 1, ...(isFc ? { "stroke-dasharray": "2 2" } : {}) }));
        for (const { sr, p } of near) {
          const cx = x(p.t);
          if (cx >= left - 2 && cx <= left + plotW + 2) svg.append(el("circle", { cx, cy: y(p.v), r: 3.5, fill: dotColor(sr, p.v) }));
        }
        if (nearSoc) {
          const cx = x(nearSoc.t);
          if (cx >= left - 2 && cx <= left + plotW + 2) svg.append(el("circle", { cx, cy: ySoc(nearSoc.v), r: 3.2, fill: CURVE_SOC_COLOR }));
        }
        if (!multi && near.length) {
          const socText = nearSoc ? `  ·  ${t.socLine || "SOC"} ${Math.round(nearSoc.v)}%` : "";
          svg.append(el("text", { x: Math.min(Math.max(px, left + 54), CURVE_W - right - 54), y: top + 8, class: "tip", "text-anchor": "middle" },
            `${hmLabel}  ${near[0].p.v.toFixed(2)} kW${socText}`));
        } else {
          // The time, then one line per reading in its colour, beside the cursor.
          const onLeft = px > left + plotW / 2;
          const tx = onLeft ? px - 6 : px + 6;
          const anchor = onLeft ? "end" : "start";
          const lines = [
            [hmLabel, "var(--primary-text-color)"],
            ...near.map(({ sr, p }) => [`${sr.tab.label} ${p.v.toFixed(2)} kW`, sr.color]),
            ...(nearSoc ? [[`${t.socLine || "SOC"} ${Math.round(nearSoc.v)}%`, CURVE_SOC_COLOR]] : []),
          ];
          const box = el("rect", { x: onLeft ? tx - 98 : tx - 3, y: top, width: 101, height: lines.length * 11 + 4, rx: 4,
            fill: "var(--card-background-color,#1c1c1c)", "fill-opacity": 0.85 });
          svg.append(box);
          lines.forEach(([text, color], i) => svg.append(el("text", { x: tx, y: top + 11 + i * 11, class: "tip", "text-anchor": anchor, style: `fill:${ink(color)}` }, text)));
        }
      }
    }
  }

  drawRecap(day, fDay, tomorrow) {
    const box = this.shadowRoot.getElementById("recap");
    if (!box) return;
    const t = this.curveText();
    const fill = (tpl, vars) => String(tpl || "").replace(/\{(\w+)\}/g, (_, k) => (vars[k] !== undefined ? String(vars[k]) : ""));
    const valOf = (tabKey, idx = 0) => {
      const tab = this.tabs.find((x) => x.key === tabKey);
      const eid = tab?.energy?.[idx]?.entity;
      return eid ? this.energy[`${eid}@${day}`] : undefined;
    };
    let text = "";
    if (tomorrow && fDay?.totals && t.recapTomorrow) {
      const ft = fDay.totals;
      text = fill(t.recapTomorrow, { solar: ft.solar.toFixed(1), load: ft.load.toFixed(1) });
      if (ft.grid_import >= 0.5 && t.recapTomorrowGrid) {
        text += fill(t.recapTomorrowGrid, { imp: ft.grid_import.toFixed(1) });
      } else if (ft.solar >= ft.load * 0.9 && this.forecast?.has_battery && t.recapTomorrowSurplus) {
        text += t.recapTomorrowSurplus;
      }
    } else if (this.offset === 0 && fDay?.totals && !this.forecast?.today_paused && (t.recapToday || t.recapTodayEst)) {
      const load = valOf("load", 0), imp = valOf("grid", 0);
      const selfUse = Number.isFinite(load) && load > 0.1 && Number.isFinite(imp)
        ? Math.round(Math.max(0, Math.min(100, (1 - Math.max(imp, 0) / load) * 100)))
        : null;
      const ft = fDay.totals;
      text = selfUse !== null && t.recapToday
        ? fill(t.recapToday, { selfUse, estSolar: ft.solar.toFixed(1), estLoad: ft.load.toFixed(1) })
        : fill(t.recapTodayEst, { estSolar: ft.solar.toFixed(1), estLoad: ft.load.toFixed(1) });
      if (fDay.full_at && t.recapTodayFull) text += fill(t.recapTodayFull, { full: fDay.full_at });
    } else if (t.recapPast) {
      const load = valOf("load", 0), imp = valOf("grid", 0), exp = valOf("grid", 1);
      if (Number.isFinite(load) && load > 0.1 && Number.isFinite(imp)) {
        const selfUse = Math.round(Math.max(0, Math.min(100, (1 - Math.max(imp, 0) / load) * 100)));
        text = fill(t.recapPast, {
          selfUse,
          imp: Math.max(imp, 0).toFixed(1),
          exp: (Number.isFinite(exp) ? Math.max(exp, 0) : 0).toFixed(1),
        });
      }
    }
    box.hidden = !text;
    box.textContent = text;
  }

  // The day's periods under the curve (12-04): one line each, the latest at the bottom.
  periods(day) {
    const box = this.shadowRoot.getElementById("segs");
    const ids = this.config.segments;
    const t = this.curveText();
    const tomorrow = this.offset === 1;
    const series = {};
    if (tomorrow) {
      const fDay = this.forecastDay();
      if (!fDay?.points) { box.hidden = true; return; }
      for (const name of ["solar", "load", "battery", "grid", "soc"]) {
        const pts = this.forecastSeriesFor(name);
        if (pts.length) series[name] = pts;
      }
    } else {
      for (const [name, id] of Object.entries(ids || {})) {
        const h = id && this.history[id];
        if (h && h.day === day) series[name] = h.points;
      }
      const hs = this.config.soc_entity && this.history[this.config.soc_entity];
      if (hs && hs.day === day) series.soc = hs.points;
    }
    if (!ids || !["solar", "load", "grid"].every((n) => series[n]?.length)) { box.hidden = true; return; }
    const today = this.offset === 0;
    const until = today ? Date.now() - day : 24 * 3600 * 1000;
    const list = daySegments(series, until);
    box.hidden = !list.length;
    if (!list.length) return;
    const hm = (ms) => `${String(Math.floor(ms / 3600000)).padStart(2, "0")}:${String(Math.floor((ms % 3600000) / 60000)).padStart(2, "0")}`;
    const kwh = (v) => `<b>${v.toFixed(1)}</b> kWh`;
    const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]);
    const lines = t.segLine || {}, names = t.segKind || {}, sun = t.segSun || {}, reasons = t.segReason || {};
    const states = this._hass?.states || {};
    const liveMode = this.config.mode_entity ? states[this.config.mode_entity]?.state : null;
    const liveSoc = this.config.soc_entity ? Number(states[this.config.soc_entity]?.state) : NaN;
    const floorSoc = Math.max(
      this.config.backup_soc_entity ? (Number(states[this.config.backup_soc_entity]?.state) || 0) : 0,
      this.config.min_soc_entity ? (Number(states[this.config.min_soc_entity]?.state) || 0) : 0,
    );
    const hasBat = Boolean(this.config.soc_entity && !this.classList.contains("nobattery"));
    // With "fold" (the phone, 12-04): the latest periods only, the earlier ones unfold above.
    const fold = Number(this.config.fold) || 0;
    const hidden = this.segOpen || !fold ? 0 : Math.max(0, list.length - fold);
    const rows = list.map((p, i) => {
      if (i < hidden) return "";
      const kind = SEG_KINDS[p.kind];
      // Offline for a while: the last period is over, not "now".
      const now = today && i === list.length - 1 && p.end >= until - SEG_SLOT_MS;
      const line = esc(lines[p.kind] || "").replace(/\{(pv|load|charge|discharge|imported|exported)\}/g, (_, k) => kwh(p[k]));
      const reasonChips = [];
      const segSoc = now && Number.isFinite(liveSoc) ? liveSoc : p.socEnd;
      if (hasBat && Number.isFinite(segSoc)) {
        if (["pv_export", "pv_sell", "pv"].includes(p.kind) && p.charge < 0.05 && segSoc >= 97 && reasons.bat_full) {
          reasonChips.push(reasons.bat_full);
        } else if (p.kind === "grid" && p.discharge < 0.05 && (now || tomorrow) && floorSoc > 0 && segSoc <= floorSoc + 2 && reasons.bat_low) {
          reasonChips.push(reasons.bat_low);
        }
      }
      if (now && liveMode) {
        if (liveMode === "backup" && p.discharge < 0.05 && reasons.mode_backup) reasonChips.push(reasons.mode_backup);
        else if (liveMode === "time_of_use" && ["grid_charge", "battery", "battery_export"].includes(p.kind) && reasons.mode_tou) reasonChips.push(reasons.mode_tou);
        else if (liveMode === "remote" && ["grid_charge", "pv_charge", "battery", "battery_export"].includes(p.kind) && reasons.mode_remote) reasonChips.push(reasons.mode_remote);
      }
      return `<div class="seg" style="--c:${kind.color}">
        <div class="ic"><ha-icon icon="${kind.from}"></ha-icon>${kind.to ? `<i>⋮</i><ha-icon icon="${kind.to}"></ha-icon>` : ""}</div>
        <div class="t">${esc(names[p.kind] || p.kind)} <small>${hm(p.start)}–${now ? esc(t.segNow) : hm(p.end)}</small></div>
        ${line ? `<div class="line">${line}</div>` : ""}
        <div class="chips">${now ? `<span class="chip now">${esc(t.segNow)}</span>` : ""}<span class="chip">${esc(sun[p.sun] || "")}</span>${reasonChips.map((r) => `<span class="chip">${esc(r)}</span>`).join("")}</div></div>`;
    }).join("");
    const more = fold && list.length > fold
      ? `<button class="segmore" data-act="segs" aria-expanded="${Boolean(this.segOpen)}">`
        + `${esc(this.segOpen ? t.segLess || "" : (t.segMore || "").replace("{n}", hidden))}`
        + `<ha-icon icon="mdi:chevron-${this.segOpen ? "up" : "down"}"></ha-icon></button>` : "";
    const heading = tomorrow ? (t.segTitleTomorrow) : (today ? t.segTitleToday : t.segTitle);
    const note = tomorrow ? (t.segNoteForecast) : t.segNote;
    const collapsed = Boolean(this.segsCollapsed);
    const head = `<button type="button" class="seg-head" data-act="seg-toggle" aria-expanded="${!collapsed}">`
      + `<span class="seg-head-l"><h4>${esc(heading)}</h4><span class="seg-cnt">· ${list.length}</span></span>`
      + `<ha-icon icon="mdi:chevron-${collapsed ? "right" : "down"}"></ha-icon></button>`;
    box.innerHTML = collapsed ? head : `${head}<div class="seg-body">${more}${rows}<div class="segnote">${esc(note)}</div></div>`;
    box.onclick = (e) => {
      const path = e.composedPath();
      if (path.some((n) => n.dataset?.act === "seg-toggle")) {
        this.segsCollapsed = !this.segsCollapsed;
        try { localStorage.setItem("energylib.segsCollapsed", this.segsCollapsed ? "1" : "0"); } catch (err) { /* no storage */ }
        this.periods(day);
        return;
      }
      if (!path.some((n) => n.dataset?.act === "segs")) return;
      this.segOpen = !this.segOpen;
      this.periods(day);
    };
  }

  getCardSize() { return 5; }
  getGridOptions() { return { columns: 12 }; }
}

// The battery's SOC limits on one bar (12-04, after a reference app's battery level
// settings): discharge cut-off, backup SOC and (when enabled) the highest SOC as
// handles on one track, with the battery level now. Dragging keeps their order
// (the backend refuses a cut-off above the backup SOC); a released handle writes its
// number entity through number.set_value, which the backend checks and reads back.
const RANGE_KEYS = ["min", "backup", "max"];
const RANGE_COLORS = { min: "#ff9f43", backup: "#26a69a", max: "#4fc3f7" };

class EnergyLibBatteryRangeCard extends HTMLElement {
  setConfig(config) {
    this.config = config;
    this.draft = {};       // key -> value being dragged or typed, not yet written
    this.message = "";
    this.failed = false;
    this.queue = Promise.resolve();
    const root = this.shadowRoot || this.attachShadow({ mode: "open" });
    root.innerHTML = `<style>
      :host{display:block} ha-card{padding:16px 16px 14px}
      .head{display:flex;align-items:center;gap:8px} .head h3{margin:0;font-size:16px;font-weight:600}
      .head .now{margin-left:auto;font-size:13px;color:var(--secondary-text-color)} .head .now b{color:var(--primary-text-color);font-size:15px}
      .wrap{position:relative;margin:18px 10px 4px;height:34px}
      .track{position:absolute;inset:0;border-radius:10px;overflow:hidden;background:color-mix(in srgb,var(--secondary-text-color) 16%,transparent)}
      .zone{position:absolute;top:0;bottom:0}
      .zone.reserve{background:color-mix(in srgb,${RANGE_COLORS.backup} 38%,transparent)}
      .zone.daily{background:color-mix(in srgb,#38d39f 45%,transparent)}
      .zone.daily.paused{opacity:.42}
      .zone span{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);font-size:11px;white-space:nowrap;color:var(--primary-text-color);opacity:.85}
      .soc{position:absolute;top:-6px;bottom:-6px;width:2px;margin-left:-1px;background:var(--primary-text-color);border-radius:1px;pointer-events:none}
      .knob{position:absolute;top:50%;width:22px;height:22px;margin:-11px 0 0 -11px;border-radius:50%;border:3px solid var(--card-background-color,#1c1c1c);
        box-shadow:0 1px 4px rgba(0,0,0,.4);padding:0;cursor:grab;outline-offset:2px;touch-action:none}
      .knob::after{content:"";position:absolute;inset:-12px;border-radius:50%} /* room for a finger */
      .knob:disabled{cursor:default;opacity:.5}
      .legend{display:grid;grid-template-columns:repeat(auto-fit,minmax(96px,1fr));gap:6px;margin-top:12px}
      .legend div{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--secondary-text-color);white-space:nowrap}
      .legend b{color:var(--primary-text-color);font-weight:600}
      .dot{width:10px;height:10px;border-radius:50%;flex:none}
      .desc{font-size:13px;color:var(--secondary-text-color);margin:10px 2px 0;line-height:1.5}
      .mode-hint{display:flex;align-items:center;gap:6px;margin-top:8px;padding:7px 10px;border-radius:9px;font-size:12.5px;line-height:1.45;
        color:var(--primary-text-color);background:var(--secondary-background-color)}
      .mode-hint ha-icon{--mdc-icon-size:16px;color:var(--secondary-text-color);flex:none}
      .msg{font-size:13px;margin-top:6px;color:var(--secondary-text-color)} .msg.err{color:var(--error-color,#d32f2f)}
      [hidden]{display:none!important}
    </style><ha-card>
      <div class="head"><ha-icon icon="mdi:battery-sync-outline"></ha-icon><h3 id="title"></h3><span class="now" id="now"></span></div>
      <div class="wrap" id="wrap"><div class="track"><div class="zone reserve" id="reserve"><span id="reserve-label"></span></div>
        <div class="zone daily" id="daily"><span id="daily-label"></span></div></div>
        <div class="soc" id="soc"></div>
        ${RANGE_KEYS.map((k) => `<button class="knob" id="knob-${k}" data-key="${k}" role="slider" style="background:${RANGE_COLORS[k]}"></button>`).join("")}</div>
      <div class="legend" id="legend"></div>
      <div class="desc" id="desc"></div>
      <div class="mode-hint" id="mode-hint" hidden><ha-icon icon="mdi:information-outline"></ha-icon><span id="mode-hint-text"></span></div>
      <div class="msg" id="msg" role="status" hidden></div>
    </ha-card>`;
    const wrap = root.getElementById("wrap");
    wrap.addEventListener("pointerdown", (e) => this.grab(e));
    wrap.addEventListener("pointermove", (e) => this.drag(e));
    wrap.addEventListener("pointerup", () => this.release());
    wrap.addEventListener("pointercancel", () => this.abandon());
    root.querySelectorAll(".knob").forEach((k) => k.addEventListener("keydown", (e) => this.key(e, k.dataset.key)));
  }

  get texts() { return translate(this._hass, "dashboard"); }

  entity(key) { return this.config[`${key}_entity`]; }

  // The handles this device has: min and backup always, max once its entity is enabled.
  keys() {
    return RANGE_KEYS.filter((k) => this.entity(k) && this._hass?.states[this.entity(k)]);
  }

  value(key) {
    if (this.draft[key] !== undefined) return this.draft[key];
    const v = Number(this._hass?.states[this.entity(key)]?.state);
    return Number.isFinite(v) ? v : null;
  }

  // Lowest and highest value a handle may take: its entity's range, and its neighbours.
  bounds(key) {
    const a = this._hass.states[this.entity(key)]?.attributes || {};
    let lo = Number.isFinite(Number(a.min)) ? Number(a.min) : 0;
    let hi = Number.isFinite(Number(a.max)) ? Number(a.max) : 100;
    const keys = this.keys(), i = keys.indexOf(key);
    const below = i > 0 ? this.value(keys[i - 1]) : null, above = i < keys.length - 1 ? this.value(keys[i + 1]) : null;
    if (below !== null) lo = Math.max(lo, below);
    if (above !== null) hi = Math.min(hi, above);
    return { lo, hi, step: Number(a.step) > 0 ? Number(a.step) : 1 };
  }

  set(key, raw) {
    const { lo, hi, step } = this.bounds(key);
    const v = Math.min(hi, Math.max(lo, Math.round(raw / step) * step));
    this.limited = raw < lo - step / 2 || raw > hi + step / 2;
    this.draft[key] = v;
    this.render();
  }

  disabled() {
    return this.busy || this.keys().some((k) => ["unknown", "unavailable"].includes(this._hass.states[this.entity(k)]?.state));
  }

  percentAt(e) {
    const rect = this.shadowRoot.getElementById("wrap").getBoundingClientRect();
    return rect.width ? ((e.clientX - rect.left) / rect.width) * 100 : null;
  }

  // Only a handle moves a limit: these settings go to the inverter, so a touch on the bar
  // (scrolling the page with a thumb) must not change them.
  grab(e) {
    if (this.disabled()) return;
    const at = this.percentAt(e);
    const key = e.composedPath().find((n) => n.dataset?.key)?.dataset.key;
    if (at === null || !key) return;
    this.active = key;
    this.grabbedAt = at - this.value(key); // the finger is rarely on the handle's middle
    e.currentTarget.setPointerCapture?.(e.pointerId);
  }

  drag(e) {
    if (!this.active) return;
    const at = this.percentAt(e);
    if (at !== null) this.set(this.active, at - this.grabbedAt);
  }

  // The system took the gesture over (a scroll, a call): nothing is written.
  abandon() {
    if (!this.active) return;
    delete this.draft[this.active];
    this.active = null; this.limited = false;
    this.render();
  }

  release() {
    if (!this.active) return;
    const key = this.active;
    this.active = null;
    this.commit(key);
  }

  key(e, key) {
    const step = this.bounds(key).step;
    const delta = { ArrowLeft: -step, ArrowDown: -step, ArrowRight: step, ArrowUp: step }[e.key];
    if (!delta || this.disabled()) return;
    e.preventDefault();
    this.set(key, this.value(key) + delta);
    clearTimeout(this.typing);
    this.typing = setTimeout(() => this.commit(key), 700);
  }

  commit(key) {
    const target = this.draft[key];
    const current = Number(this._hass.states[this.entity(key)]?.state);
    if (target === undefined || target === current) { delete this.draft[key]; this.limited = false; this.render(); return; }
    this.queue = this.queue.then(() => this.write(key, target));
  }

  async write(key, value) {
    const t = this.texts;
    this.busy = true; this.failed = false; this.message = t.applying; this.render();
    try {
      await this._hass.callService("number", "set_value", { entity_id: this.entity(key), value });
      this.message = t.applied;
    } catch (error) {
      // Back to the device's value, with the reason.
      this.message = await errorText(this._hass, error);
      this.failed = true;
    } finally {
      delete this.draft[key];
      this.busy = false; this.limited = false;
      this.render();
    }
  }

  set hass(hass) {
    this._hass = hass;
    const ids = [...RANGE_KEYS.map((k) => this.entity(k)), this.config.soc_entity, this.config.mode_entity].filter(Boolean);
    const key = ids.map((id) => hass.states[id]).concat(hass.locale?.language);
    if (this._key && key.every((v, i) => v === this._key[i])) return;
    this._key = key;
    this.render();
  }

  render() {
    if (!this._hass || !this.config) return;
    const t = this.texts, root = this.shadowRoot, hass = this._hass;
    const $ = (id) => root.getElementById(id);
    const keys = this.keys();
    const pct = (v) => `${Math.min(100, Math.max(0, v))}%`;
    const fmt = (v) => (v === null ? "--" : `${Math.round(v)}%`);
    const name = { min: t.rangeMin, backup: t.rangeBackup, max: t.rangeMax };
    $("title").textContent = t.rangeTitle;
    const soc = Number(hass.states[this.config.soc_entity]?.state);
    $("now").innerHTML = Number.isFinite(soc) ? `${t.rangeNow} <b>${Math.round(soc)}%</b>` : "";
    $("soc").hidden = !Number.isFinite(soc);
    if (Number.isFinite(soc)) $("soc").style.left = pct(soc);
    const min = this.value("min"), backup = this.value("backup");
    const max = keys.includes("max") ? this.value("max") : 100;
    const zone = (id, from, to, label) => {
      const el = $(id);
      el.hidden = from === null || to === null || to <= from;
      if (el.hidden) return;
      el.style.left = pct(from); el.style.width = pct(to - from);
      // The zone's name only where it fits.
      $(`${id}-label`).textContent = to - from >= 14 ? label : "";
    };
    zone("reserve", min, backup, t.rangeReserve);
    zone("daily", backup, max, t.rangeDaily);
    const off = this.disabled();
    for (const k of RANGE_KEYS) {
      const knob = $(`knob-${k}`), v = this.value(k);
      knob.hidden = !keys.includes(k) || v === null;
      if (knob.hidden) continue;
      knob.style.left = pct(v);
      knob.disabled = off;
      knob.title = `${name[k]} ${fmt(v)}`;
      knob.setAttribute("aria-label", name[k]);
      knob.setAttribute("aria-valuenow", String(v));
      const { lo, hi } = this.bounds(k);
      knob.setAttribute("aria-valuemin", String(lo)); knob.setAttribute("aria-valuemax", String(hi));
    }
    $("legend").innerHTML = keys.map((k) => `<div><span class="dot" style="background:${RANGE_COLORS[k]}"></span>${name[k]} <b>${fmt(this.value(k))}</b></div>`).join("");
    const fill = (text) => (text || "").replace("{min}", Math.round(min ?? 0)).replace("{backup}", Math.round(backup ?? 0)).replace("{max}", Math.round(max));
    // Without the device's values there is nothing to explain (it read "stops at 0%").
    $("desc").hidden = min === null || backup === null;
    $("desc").textContent = this.limited ? t.rangeOrder : fill(t.rangeDesc) + (keys.includes("max") ? fill(t.rangeDescMax) : "");
    const mode = this.config.mode_entity && hass.states[this.config.mode_entity]?.state;
    const paused = ["backup", "pv_charge_priority", "remote"].includes(mode);
    $("daily").classList.toggle("paused", paused);
    const modeHint = mode === "backup" ? fill(t.rangeModeBackup)
      : mode === "pv_charge_priority" ? (t.rangeModePvPriority || "")
      : mode === "remote" ? (t.rangeModeRemote || "") : "";
    $("mode-hint").hidden = !modeHint || min === null;
    if (modeHint) $("mode-hint-text").textContent = modeHint;
    $("msg").hidden = !this.message;
    $("msg").textContent = this.message;
    $("msg").classList.toggle("err", this.failed);
  }

  getCardSize() { return 4; }
  getGridOptions() { return { columns: 12 }; }
}

// Health check (12-04, after a reference app's diagnosis report): one line each for
// the link to the inverter, its meter, the grid and the device itself, and who deals
// with a problem. A grid problem (outage, voltage or frequency out of range) is not
// a reason to call the installer; a device fault is. Lines without data are left out.
// The alarm card below keeps the details.
class EnergyLibHealthCard extends HTMLElement {
  setConfig(config) { this.config = config; }
  getCardSize() { return 3; }
  disconnectedCallback() {
    if (this._diagTimer) { clearInterval(this._diagTimer); this._diagTimer = null; this._diagStep = Infinity; }
  }

  // The check reads the inverter again (not only what the page already shows), then
  // goes through the lines one by one.
  async diagnose() {
    if (this._diagBusy) return;
    if (this._diagTimer) { clearInterval(this._diagTimer); this._diagTimer = null; }
    this._diagOpen = this._diagBusy = true;
    this._diagStep = 0;
    this.render();
    try {
      await this._hass.callService("homeassistant", "update_entity", { entity_id: this.config.link_entities || [] }, undefined, false);
    } catch (e) { /* the inverter does not answer: its line says so */ }
    this._diagBusy = false;
    this._diagAt = Date.now();
    if (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) this._diagStep = Infinity;
    else if (this.isConnected) {
      this._diagTimer = setInterval(() => {
        this._diagStep += 1;
        if (this._diagStep >= this.rows().length) { clearInterval(this._diagTimer); this._diagTimer = null; }
        this.render();
      }, 300);
    }
    this.render();
  }

  set hass(hass) {
    if (!this.config) return;
    this._hass = hass; // also for the check's button, when nothing here changed
    inkTheme(this, hass);
    const c = this.config;
    const ids = [...(c.link_entities || []), c.alarm_entity, c.meter_entity, c.running_entity].filter(Boolean);
    const key = ids.map((id) => hass.states[id]).concat(hass.locale?.language);
    if (this._key && key.every((v, i) => v === this._key[i])) return;
    this._key = key;
    this.render();
  }

  rows() {
    const hass = this._hass, c = this.config, t = translate(hass, "dashboard");
    const bad = (id) => !hass.states[id] || ["unknown", "unavailable"].includes(hass.states[id].state);
    const zh = language(hass).startsWith("zh");
    const rows = [];
    const links = c.link_entities || [];
    const offline = links.length > 0 && links.every(bad);
    rows.push(offline
      ? { icon: "mdi:lan-disconnect", name: t.healthLink, level: "bad", text: t.healthOffline, help: t.healthLinkHelp }
      : { icon: "mdi:lan-connect", name: t.healthLink, level: "ok", text: t.healthOnline });
    // While the inverter is offline nothing else it reported is current.
    if (offline) return rows;
    const meter = c.meter_entity && hass.states[c.meter_entity];
    if (meter && !bad(c.meter_entity)) {
      rows.push(meter.state === "on"
        ? { icon: "mdi:meter-electric-outline", name: t.healthMeter, level: "ok", text: t.healthOnline }
        : { icon: "mdi:meter-electric-outline", name: t.healthMeter, level: "warn", text: t.healthOffline, help: t.healthMeterHelp });
    }
    const alarm = hass.states[c.alarm_entity];
    const attrs = alarm?.attributes || {};
    const active = attrs.alarms || [];
    const gridSide = active.filter((a) => a.grid_side);
    const deviceSide = active.filter((a) => !a.grid_side);
    const label = (a) => (zh ? a.name : a.name_en || a.name);
    const running = hass.states[c.running_entity]?.state;
    const gridDown = running === "off_grid" || attrs.grid_disconnected === true;
    if (gridDown || gridSide.length) {
      rows.push({ icon: "mdi:transmission-tower-off", name: t.healthGrid, level: "warn",
        text: gridDown ? t.healthGridOff : gridSide.map(label).join(zh ? "、" : ", "), help: t.healthGridHelp });
    } else if (attrs.grid_disconnected === false || running === "on_grid") {
      rows.push({ icon: "mdi:transmission-tower", name: t.healthGrid, level: "ok", text: t.healthGridOk });
    }
    if (alarm && !bad(c.alarm_entity) && attrs.valid_sources !== false) {
      const faults = deviceSide.filter((a) => a.severity === "fault").length;
      const warnings = deviceSide.filter((a) => a.severity === "warning").length;
      const fill = (text, n) => (text || "").replace("{count}", n);
      if (faults) rows.push({ icon: "mdi:alert-octagon-outline", name: t.healthDevice, level: "bad",
        text: [fill(t.healthFault, faults), warnings ? fill(t.healthWarning, warnings) : ""].filter(Boolean).join(" · "), help: t.healthFaultHelp });
      else if (warnings) rows.push({ icon: "mdi:alert-outline", name: t.healthDevice, level: "warn", text: fill(t.healthWarning, warnings), help: t.healthWarnHelp });
      else if (attrs.battery_disconnected === true) rows.push({ icon: "mdi:battery-off-outline", name: t.healthDevice, level: "warn", text: t.batteryMissing, help: t.healthBatteryHelp });
      else if (attrs.complete === true) rows.push({ icon: "mdi:check-decagram-outline", name: t.healthDevice, level: "ok", text: t.healthDeviceOk });
    }
    return rows;
  }

  render() {
    const t = translate(this._hass, "dashboard");
    const d = translate(this._hass, "diagnosis");
    const rows = this.rows();
    const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]);
    const worst = rows.some((r) => r.level === "bad") ? "bad" : rows.some((r) => r.level === "warn") ? "warn" : "ok";
    const okCount = rows.filter((r) => r.level === "ok").length;
    const noteCount = rows.length - okCount;
    const diagDone = Boolean(this._diagOpen && !this._diagBusy && this._diagStep >= rows.length);
    const starSvg = `<svg viewBox="0 0 24 24" fill="currentColor" style="width:12px;height:12px" aria-hidden="true"><path d="M12 2l2.2 6.8L21 11l-6.8 2.2L12 20l-2.2-6.8L3 11l6.8-2.2L12 2z"/></svg>`;
    const badRow = rows.find((r) => r.level === "bad"), warnRow = rows.find((r) => r.level === "warn");
    const diagConclusion = badRow ? (badRow.name === t.healthLink ? d.endOffline : d.endFault)
      : warnRow ? (warnRow.name === t.healthGrid ? d.endGrid : d.endNote) : d.endOk;
    const diagTime = () => new Date(this._diagAt).toLocaleTimeString(this._hass.locale?.language || undefined, { hour: "2-digit", minute: "2-digit" });
    const root = this.shadowRoot || this.attachShadow({ mode: "open" });
    root.innerHTML = `<style>
      :host{display:block} ha-card{padding:14px 16px 10px}
      .head{display:flex;align-items:center;gap:8px;margin-bottom:6px} .head h3{margin:0;font-size:16px;font-weight:600;flex:1}
      .sum{font-size:13px;font-weight:600}
      .btn-diag{display:inline-flex;align-items:center;gap:4px;border:0;border-radius:999px;padding:4px 11px;font:inherit;font-size:12px;font-weight:600;
        cursor:pointer;color:#fff;background:linear-gradient(135deg,#2563eb,#0ea5e9)}
      .btn-diag:hover{opacity:.9} .btn-diag:disabled{opacity:.6;cursor:default}
      @media (max-width:767px),(pointer:coarse){
        .btn-diag{position:relative} .btn-diag::after{content:"";position:absolute;inset:-9px -6px}}
      .btn-mini{border:1px solid var(--divider-color);border-radius:8px;padding:3px 9px;background:var(--secondary-background-color);
        color:var(--primary-text-color);font:inherit;font-size:12px;cursor:pointer}
      .diag-wrap{margin:10px 0 8px;display:flex;flex-direction:column;gap:10px}
      .diag-card{border-radius:16px;padding:14px 15px;background:color-mix(in srgb,var(--secondary-text-color) 9%,var(--card-background-color,#1c1e24));
        display:flex;flex-direction:column;gap:10px}
      .diag-top{display:flex;align-items:center;gap:9px}
      .diag-orb{width:22px;height:22px;flex:none;display:grid;grid-template-columns:1fr 1fr;gap:3px;padding:3px}
      .diag-orb i{border-radius:50%;display:block} .diag-orb.spin{animation:dspin 1.1s linear infinite}
      .diag-top b{display:block;font-size:13.5px} .diag-top span{font-size:11.5px;color:var(--secondary-text-color)}
      .diag-step{display:flex;align-items:center;gap:8px;font-size:12.5px;opacity:.38;transition:opacity .2s ease}
      .diag-step.done,.diag-step.checking{opacity:1}
      .diag-chk{width:17px;height:17px;border-radius:50%;flex:none;display:flex;align-items:center;justify-content:center;font-size:10px;font-weight:700;
        background:color-mix(in srgb,var(--secondary-text-color) 18%,transparent);color:var(--primary-text-color)}
      .diag-step.done.lvl-ok .diag-chk{background:rgba(16,185,129,.18);color:var(--ink-green,#34d399)}
      .diag-step.done.lvl-warn .diag-chk{background:rgba(245,158,11,.20);color:var(--ink-orange,#fbbf24)}
      .diag-step.done.lvl-bad .diag-chk{background:rgba(239,68,68,.20);color:var(--ink-red,#f87171)}
      .diag-step.checking .diag-chk{border:1.8px solid color-mix(in srgb,#60a5fa 30%,transparent);border-top-color:#60a5fa;background:transparent;animation:dspin .7s linear infinite}
      .rep-kpis{display:grid;grid-template-columns:1fr 1fr;gap:8px}
      .rep-kpi{border-radius:12px;padding:10px;text-align:center;background:color-mix(in srgb,var(--secondary-text-color) 11%,transparent)}
      .rep-kpi strong{display:block;font-size:22px;font-weight:700} .rep-kpi span{font-size:11.5px;color:var(--secondary-text-color)}
      .rep-kpi.ok strong{color:var(--ink-green,#10b981)} .rep-kpi.warn strong{color:var(--ink-orange,#f59e0b)} .rep-kpi.bad strong{color:var(--ink-red,#ef4444)}
      .rep-concl{padding-top:8px;border-top:1px solid color-mix(in srgb,var(--divider-color) 55%,transparent);font-size:12.5px;line-height:1.55;color:var(--secondary-text-color)}
      .rep-concl b{display:inline-flex;align-items:center;gap:5px;color:var(--primary-text-color);margin-bottom:4px}
      .rep-concl svg{color:#3b82f6}
      @keyframes dspin{to{transform:rotate(360deg)}}
      @media (prefers-reduced-motion:reduce){.diag-orb.spin,.diag-step.checking .diag-chk{animation:none}}
      /* The names' column is as wide as the longest one ("Verbindung"), the same for every line. */
      .rows{display:grid;grid-template-columns:28px fit-content(40%) 1fr;column-gap:8px}
      .row{grid-column:1/-1;display:grid;grid-template-columns:28px fit-content(40%) 1fr;grid-template-columns:subgrid;
        align-items:start;row-gap:4px;column-gap:8px;padding:8px 0;border-top:1px solid var(--divider-color)}
      .row:first-of-type{border-top:0}
      .row ha-icon{--mdc-icon-size:22px;color:var(--secondary-text-color)}
      .name{font-size:13px;color:var(--secondary-text-color);line-height:22px}
      .state{font-size:14px;font-weight:600;line-height:22px;display:flex;align-items:center;gap:6px}
      .state::before{content:"";width:8px;height:8px;border-radius:50%;flex:none;background:var(--l)}
      .help{grid-column:3;font-size:12px;color:var(--secondary-text-color);line-height:1.45;margin-top:-2px}
      .ok{--l:#38d39f} .warn{--l:#ff9f43} .bad{--l:var(--error-color,#db4437)}
      ${INK_CSS}
      .sum.ok{color:${ink("#38d39f")}} .sum.warn{color:${ink("#ff9f43")}} .sum.bad{color:var(--error-color,#db4437)}
    </style><ha-card>
      <div class="head"><ha-icon icon="mdi:stethoscope"></ha-icon><h3>${esc(t.healthTitle)}</h3>
        <span class="sum ${worst}">${esc({ ok: t.healthAllOk, warn: t.healthSomeWarn, bad: t.healthSomeBad }[worst])}</span>
        <button type="button" class="btn-diag" id="diag-btn" ${this._diagOpen && !diagDone ? "disabled" : ""}>${starSvg}<span>${esc(d.button)}</span></button></div>
      ${this._diagOpen ? `<div class="diag-wrap"><div class="diag-card"><div class="diag-top">
        <span class="diag-orb ${diagDone ? "" : "spin"}"><i style="background:#38bdf8"></i><i style="background:#34d399"></i><i style="background:#fbbf24"></i><i style="background:#a78bfa"></i></span>
        <div><b>${esc(diagDone ? fillText(d.done, { time: diagTime() }) : d.running)}</b>
          <span>${esc(diagDone ? fillText(d.count, { total: rows.length, note: noteCount }) : this._diagBusy ? "" : `${Math.min(this._diagStep + 1, rows.length)} / ${rows.length}`)}</span></div></div>
        ${rows.map((r, i) => {
          const st = this._diagBusy ? "" : i < this._diagStep ? "done" : i === this._diagStep && !diagDone ? "checking" : "";
          const glyph = st === "done" ? (r.level === "ok" ? "✓" : "!") : "";
          return `<div class="diag-step ${st} lvl-${r.level}"><span class="diag-chk">${glyph}</span><span>${esc(r.name)}${st === "done" ? ` · ${esc(r.text)}` : ""}</span></div>`;
        }).join("")}</div>
        ${diagDone ? `<div class="diag-card"><div class="rep-kpis">
          <div class="rep-kpi ok"><strong>${okCount}</strong><span>${esc(d.normal)}</span></div>
          <div class="rep-kpi ${worst}"><strong>${noteCount}</strong><span>${esc(d.note)}</span></div></div>
          <div class="rep-concl"><b>${starSvg}${esc(d.conclusion)}</b><div>${esc(diagConclusion)}</div></div>
          <div style="text-align:right"><button type="button" class="btn-mini" id="diag-close">${esc(d.close)}</button></div></div>` : ""}</div>` : ""}
      <div class="rows">${rows.map((r) => `<div class="row ${r.level}"><ha-icon icon="${r.icon}"></ha-icon><span class="name">${esc(r.name)}</span>
        <span class="state">${esc(r.text)}</span>${r.help ? `<span class="help">${esc(r.help)}</span>` : ""}</div>`).join("")}</div>
    </ha-card>`;
    root.getElementById("diag-btn")?.addEventListener("click", () => this.diagnose());
    root.getElementById("diag-close")?.addEventListener("click", () => {
      if (this._diagTimer) { clearInterval(this._diagTimer); this._diagTimer = null; }
      this._diagOpen = false;
      this.render();
    });
  }
}

// A sheet over the page (12-04, after a reference app's drawers): details or an operation
// open over the page instead of a jump to another page. Centred on a wide screen, from
// the bottom on a phone. It sits on <body> (HA's theme variables are on <html>), so its
// content gets hass from the card that opened it. Esc, the backdrop, X or the phone's
// back button close it.
class EnergyLibSheet extends HTMLElement {
  static open({ title, icon, body, owner }) {
    document.querySelectorAll("energylib-sheet").forEach((s) => s.close(false));
    const sheet = document.createElement("energylib-sheet");
    sheet.show(title, icon, body, owner);
    sheet.opener = document.activeElement;
    document.body.append(sheet);
    sheet.release = closeOnBack(() => sheet.close(false));
    sheet.shadowRoot.getElementById("x").focus?.();
    return sheet;
  }

  show(title, icon, body, owner) {
    this.owner = owner;
    this.body = body;
    const root = this.attachShadow({ mode: "open" });
    root.innerHTML = `<style>
      :host{position:fixed;inset:0;z-index:200;display:flex;align-items:center;justify-content:center;font-family:var(--paper-font-body1_-_font-family,inherit)}
      .back{position:absolute;inset:0;background:rgba(0,0,0,.55);animation:fade .15s ease-out}
      .panel{position:relative;width:min(460px,calc(100vw - 32px));max-height:calc(100vh - 64px);display:flex;flex-direction:column;
        background:var(--card-background-color,#1c1c1c);color:var(--primary-text-color);border-radius:20px;overflow:hidden;
        box-shadow:0 12px 40px rgba(0,0,0,.45);animation:rise .18s ease-out}
      .head{display:flex;align-items:center;gap:10px;padding:14px 12px 10px 20px;border-bottom:1px solid var(--divider-color)}
      .head h2{flex:1;margin:0;font-size:18px;font-weight:500} .head ha-icon{color:var(--secondary-text-color)}
      .x{width:40px;height:40px;border:0;border-radius:50%;background:none;color:var(--primary-text-color);cursor:pointer;display:flex;align-items:center;justify-content:center}
      .x:hover{background:color-mix(in srgb,var(--primary-text-color) 8%,transparent)}
      .content{overflow:auto;padding:4px 0 8px;--ha-card-background:transparent;--ha-card-border-width:0;--ha-card-border-color:transparent;--ha-card-box-shadow:none}
      @media (max-width:600px){:host{align-items:flex-end}.panel{width:100vw;max-height:88vh;border-radius:20px 20px 0 0}}
      @keyframes fade{from{opacity:0}} @keyframes rise{from{transform:translateY(16px);opacity:0}}
    </style><div class="back" id="back"></div>
    <div class="panel" role="dialog" aria-modal="true" aria-labelledby="t">
      <div class="head">${icon ? `<ha-icon icon="${icon}"></ha-icon>` : ""}<h2 id="t"></h2>
        <button class="x" id="x"><ha-icon icon="mdi:close"></ha-icon></button></div>
      <div class="content" id="content"></div></div>`;
    root.getElementById("t").textContent = title || "";
    root.getElementById("x").setAttribute("aria-label", "×");
    root.getElementById("content").append(body);
    const openedAt = Date.now();
    root.getElementById("back").addEventListener("click", () => {
      if (Date.now() - openedAt < 350) return;
      this.close();
    });
    root.getElementById("x").addEventListener("click", () => this.close());
    this.onKey = (e) => { if (e.key === "Escape") this.close(); };
    window.addEventListener("keydown", this.onKey);
  }

  set hass(hass) { if (this.body) this.body.hass = hass; }

  // stay = false: another page or HA's own dialog follows at once.
  close(stay = true) {
    window.removeEventListener("keydown", this.onKey);
    this.release?.(stay);
    this.remove();
    if (stay) this.opener?.focus?.();
    if (this.owner?.sheet === this) this.owner.sheet = null;
  }
}

// What a sheet opened from the house shows: the readings of one part (PV strings, the
// battery's cells, the grid's phases), each with its value; a tap opens HA's own
// history of that reading. Only the readings enabled in HA are listed.
class EnergyLibDetailList extends HTMLElement {
  setConfig(config) {
    this.config = config;
    this._enabling = new Set();
    this._enabledPending = new Set();
    this._enableError = "";
    const root = this.shadowRoot || this.attachShadow({ mode: "open" });
    root.innerHTML = `<style>
      :host{display:block}
      .row{display:flex;align-items:center;gap:14px;width:100%;padding:10px 20px;border:0;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer;box-sizing:border-box}
      .row:hover{background:color-mix(in srgb,var(--primary-text-color) 6%,transparent)}
      .row.off{cursor:default;opacity:.76}
      .row.off:hover{background:none}
      .row ha-icon{color:var(--secondary-text-color);--mdc-icon-size:22px;flex:none}
      .row .n{flex:1;font-size:14px;min-width:0} .row .v{font-size:14px;font-weight:500;white-space:nowrap;font-variant-numeric:tabular-nums}
      .row.main .v{font-size:18px}
      .off-tag{font-size:12px;color:var(--secondary-text-color);white-space:nowrap}
      .en-btn{border:1px solid var(--primary-color);border-radius:8px;padding:3px 10px;background:color-mix(in srgb,var(--primary-color) 12%,transparent);
        color:var(--primary-color);font:inherit;font-size:12px;font-weight:600;cursor:pointer;white-space:nowrap}
      .en-btn:disabled{opacity:.5;cursor:default}
      .sub{padding:12px 20px 2px;font-size:12px;color:var(--secondary-text-color)}
      .hint{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;padding:8px 20px 4px;font-size:12px;line-height:1.5;color:var(--secondary-text-color)}
      .msg{padding:4px 20px 0;font-size:12px;color:var(--secondary-text-color)} .msg.err{color:var(--error-color,#d32f2f)}
      .all{display:flex;align-items:center;gap:10px;margin:6px 12px 0;padding:10px 8px;border:0;border-top:1px solid var(--divider-color);background:none;
        color:var(--primary-color);font:inherit;font-size:14px;cursor:pointer;width:calc(100% - 24px)}
      .all span{flex:1;text-align:left}
      [hidden]{display:none!important}
    </style><div id="list"></div><div class="hint" id="hint" hidden><span id="hint-text"></span><button type="button" class="en-btn" id="enable-all" hidden></button></div>
    <div class="msg" id="detail-msg" hidden></div>
    <button class="all" id="all"><ha-icon icon="mdi:devices"></ha-icon><span id="all-text"></span><ha-icon icon="mdi:chevron-right"></ha-icon></button>`;
    root.getElementById("list").addEventListener("click", (e) => {
      const btn = e.composedPath().find((n) => n.dataset?.enable);
      if (btn) { this.enableEntities([btn.dataset.enable]); return; }
      const row = e.composedPath().find((n) => n.dataset?.entity);
      if (row) this.config.more?.(row.dataset.entity);
    });
    root.getElementById("enable-all").addEventListener("click", () => {
      if (this._missingIds?.length) this.enableEntities(this._missingIds);
    });
    root.getElementById("all").addEventListener("click", () => this.config.device?.());
  }

  set hass(hass) {
    this._hass = hass;
    for (const id of [...this._enabledPending]) {
      if (hass.states[id]) this._enabledPending.delete(id);
    }
    const key = (this.config.groups || []).flatMap((g) => g.rows.map((r) => hass.states[r.entity])).concat(hass.locale?.language, this._enabling.size, this._enabledPending.size, this._enableError);
    if (this._key && key.length === this._key.length && key.every((v, i) => v === this._key[i])) return;
    this._key = key;
    this.render();
  }

  async enableEntities(entityIds) {
    const hass = this._hass;
    const ids = entityIds.filter((id) => !hass.states[id] && !this._enabling.has(id));
    if (!ids.length || !hass?.user?.is_admin || typeof hass.callWS !== "function") return;
    ids.forEach((id) => this._enabling.add(id));
    this._enableError = "";
    this.render();
    try {
      for (const entity_id of ids) {
        await hass.callWS({ type: "config/entity_registry/update", entity_id, disabled_by: null });
        this._enabledPending.add(entity_id);
      }
    } catch (error) {
      this._enableError = await errorText(hass, error);
    } finally {
      ids.forEach((id) => this._enabling.delete(id));
      this.render();
    }
  }

  render() {
    const hass = this._hass, c = this.config, t = translate(hass, "dashboard");
    const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]);
    const isAdmin = Boolean(hass?.user?.is_admin && typeof hass?.callWS === "function");
    const value = (s) => {
      if (UNKNOWN_STATES.includes(s.state)) return "--";
      if (hass.formatEntityState) return hass.formatEntityState(s);
      const unit = s.attributes?.unit_of_measurement;
      return unit ? `${s.state} ${unit}` : s.state;
    };
    const label = (row, s) => {
      const domain = row.entity.split(".")[0];
      const key = row.key || hass.entities?.[row.entity]?.translation_key;
      const localized = key ? hass.localize?.(`component.energylib.entity.${domain}.${key}.name`) : "";
      const name = hass.entities?.[row.entity]?.name || s?.attributes?.friendly_name || localized || key || row.entity;
      const device = c.device_name;
      return device && name.startsWith(`${device} `) ? name.slice(device.length + 1) : name;
    };
    const missingIds = [];
    const html = (c.groups || []).map((g, gi) => {
      const live = g.rows.filter((r) => hass.states[r.entity]);
      const disabled = g.rows.filter((r) => !hass.states[r.entity]);
      disabled.forEach((r) => missingIds.push(r.entity));
      if (!live.length && !disabled.length) return "";
      return (g.title ? `<div class="sub">${esc(g.title)}</div>` : "")
        + live.map((r, i) => {
          const s = hass.states[r.entity];
          return `<button class="row${gi === 0 && i === 0 ? " main" : ""}" data-entity="${esc(r.entity)}"><ha-icon icon="${esc(r.icon || s.attributes?.icon || "mdi:chart-line")}"></ha-icon>`
            + `<span class="n">${esc(label(r, s))}</span><span class="v">${esc(value(s))}</span></button>`;
        }).join("")
        + disabled.map((r) => {
          const busy = this._enabling.has(r.entity);
          const pending = this._enabledPending.has(r.entity);
          const action = !isAdmin ? `<span class="off-tag">${esc(t.detailOff)}</span>`
            : pending ? `<span class="off-tag">${esc(t.detailEnabledWait)}</span>`
            : `<button type="button" class="en-btn" data-enable="${esc(r.entity)}" ${busy ? "disabled" : ""}>${esc(busy ? t.detailEnabling : t.detailEnable)}</button>`;
          return `<div class="row off"><ha-icon icon="${esc(r.icon || "mdi:chart-line")}"></ha-icon><span class="n">${esc(label(r, null))}</span>${action}</div>`;
        }).join("");
    }).join("");
    this._missingIds = missingIds;
    this.shadowRoot.getElementById("list").innerHTML = html;
    const hint = this.shadowRoot.getElementById("hint");
    hint.hidden = !(c.hint && missingIds.length);
    this.shadowRoot.getElementById("hint-text").textContent = c.hint || "";
    const enAll = this.shadowRoot.getElementById("enable-all");
    const actionable = missingIds.filter((id) => !this._enabledPending.has(id));
    enAll.hidden = !(isAdmin && actionable.length > 1);
    enAll.disabled = this._enabling.size > 0;
    enAll.textContent = this._enabling.size > 0 ? (t.detailEnabling || "") : (t.detailEnableAll || "");
    const msg = this.shadowRoot.getElementById("detail-msg");
    const msgText = this._enableError || (this._enabledPending.size > 0 ? t.detailEnabledWait : "");
    msg.hidden = !msgText;
    msg.textContent = msgText || "";
    msg.classList.toggle("err", Boolean(this._enableError));
    this.shadowRoot.getElementById("all-text").textContent = t.detailAll || "";
    this.shadowRoot.getElementById("all").hidden = !c.device;
  }
}

// Manual charge / discharge as one line in the control column (12-04): what runs now and
// a button; the full operation (direction, power, duration, start and stop) opens in a
// sheet, so the column stays short when nothing runs.
class EnergyLibDispatchEntry extends HTMLElement {
  setConfig(config) {
    this.config = config;
    const root = this.shadowRoot || this.attachShadow({ mode: "open" });
    root.innerHTML = `<style>
      :host{display:block} ha-card{display:flex;align-items:center;gap:12px;padding:12px 12px 12px 16px}
      .ic{width:40px;height:40px;border-radius:20px;display:flex;align-items:center;justify-content:center;flex:none;
        color:var(--c,#b28aff);background:color-mix(in srgb,var(--c,#b28aff) 18%,transparent)}
      .txt{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
      .txt b{font-size:15px;font-weight:500} .txt span{font-size:12px;color:var(--secondary-text-color);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .txt span.run{color:var(--c);font-weight:600} .txt span.warn{color:var(--warning-color,#e67e22)}
      button{font:inherit;font-size:14px;padding:9px 16px;border-radius:10px;cursor:pointer;border:0;background:var(--primary-color);color:var(--text-primary-color,#fff);font-weight:500;white-space:nowrap}
      button:disabled{opacity:.45;cursor:default}
    </style><ha-card><div class="ic" id="ic"><ha-icon icon="mdi:battery-sync-outline"></ha-icon></div>
      <div class="txt"><b id="title"></b><span id="line"></span></div><button id="open"></button></ha-card>`;
    root.getElementById("open").addEventListener("click", () => this.openSheet());
  }

  openSheet() {
    const t = translate(this._hass, "dispatch");
    const body = document.createElement("energylib-dispatch");
    body.setConfig({ ...this.config, embedded: true });
    this.sheet = EnergyLibSheet.open({ title: t.title, icon: "mdi:battery-sync-outline", body, owner: this });
    this.sheet.hass = this._hass;
  }

  connectedCallback() { if (!this.timer) this.timer = setInterval(() => { if (onScreen(this)) this.render(); }, 1000); }
  disconnectedCallback() { clearInterval(this.timer); this.timer = null; }

  set hass(hass) {
    this._hass = hass;
    if (this.sheet) this.sheet.hass = hass;
    this.render();
  }

  render() {
    if (!this._hass || !this.config) return;
    const t = translate(this._hass, "dispatch"), d = translate(this._hass, "dashboard");
    const state = this._hass.states[this.config.status_entity];
    const status = state?.state;
    const attrs = state?.attributes || {};
    const running = ["charging", "discharging", "holding"].includes(status);
    const touBlocked = !running && ["idle", "stopped", "completed"].includes(status)
      && this._hass.states[this.config.work_mode_entity]?.state === "time_of_use";
    const $ = (id) => this.shadowRoot.getElementById(id);
    $("title").textContent = t.title;
    let line = t[status] || t.unknown;
    const end = attrs.end_time ? Date.parse(attrs.end_time) : NaN;
    if (running && Number.isFinite(end)) {
      const s = Math.max(0, Math.ceil((end - Date.now()) / 1000));
      line += ` · ${(d.dispatchLeft || "{time}").replace("{time}", `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`)}`;
    } else if (touBlocked && t.tou) line = t.tou;
    else if (["idle", "stopped", "completed"].includes(status)) line = d.dispatchIdle || line;
    $("line").textContent = line;
    $("line").classList.toggle("run", running);
    $("line").classList.toggle("warn", touBlocked);
    this.style.setProperty("--c", status === "discharging" ? "#ff9f43" : "#38d39f");
    $("ic").style.setProperty("--c", running ? (status === "discharging" ? "#ff9f43" : "#38d39f") : touBlocked ? "#e67e22" : "#b28aff");
    $("open").textContent = running ? d.dispatchView : d.dispatchOpen;
  }

  getCardSize() { return 1; }
  getGridOptions() { return { columns: 12 }; }
}

// Power cuts (12-04, after a reference app's backup event centre): each time the
// inverter ran off grid in the days HA keeps (ten by default), when and how long, from
// the running state's history. Says so when there was none.
const OUTAGE_DAYS = 10;

function outagePeriods(rows, until = Date.now()) {
  const out = [];
  let start = null;
  for (const row of rows || []) {
    const state = row.s ?? row.state;
    const when = row.lu !== undefined ? row.lu * 1000 : Date.parse(row.last_changed || row.last_updated);
    if (!Number.isFinite(when)) continue;
    if (state === "off_grid" && start === null) start = when;
    else if (state !== "off_grid" && start !== null && !UNKNOWN_STATES.includes(state)) { out.push({ start, end: when }); start = null; }
  }
  if (start !== null) out.push({ start, end: until, ongoing: true });
  return out;
}

class EnergyLibOutageCard extends HTMLElement {
  setConfig(config) {
    this.config = config;
    this.periods = null;
    let saved = "";
    try { saved = localStorage.getItem("energylib.outagesCollapsed") || ""; } catch (e) { /* no storage */ }
    if (this._collapsed === undefined) {
      this._collapsed = saved ? saved !== "0" : (config?.collapsed !== false);
    }
    const root = this.shadowRoot || this.attachShadow({ mode: "open" });
    root.innerHTML = `<style>
      :host{display:block} [hidden]{display:none!important}
      ha-card{padding:14px 16px 12px;container-type:inline-size}
      .head{display:flex;align-items:center;gap:8px;width:100%;padding:0;border:0;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
      .head-l{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 10px;flex:1;min-width:0}
      .head h3{margin:0;font-size:16px;font-weight:600;line-height:1.35}
      .head .summary{font-size:12.5px;font-weight:600;color:var(--secondary-text-color)}
      .head small{font-size:12px;color:var(--secondary-text-color);flex:none}
      .head .chev{flex:none;color:var(--secondary-text-color);--mdc-icon-size:20px}
      .sum{display:flex;gap:22px;margin:12px 2px 4px}
      .sum div{display:flex;flex-direction:column} .sum b{font-size:22px;font-weight:600;line-height:1.1} .sum b small{font-size:12px;font-weight:400;margin-left:2px}
      .sum span{font-size:12px;color:var(--secondary-text-color);white-space:nowrap} .sum b{white-space:nowrap}
      /* A phone: the three figures still on one line. */
      @container (max-width:380px){.sum{gap:14px}.sum b{font-size:17px}}
      .none{display:flex;align-items:center;gap:10px;margin-top:10px;font-size:14px;color:var(--secondary-text-color)}
      .none ha-icon{color:#38d39f} .none.unsure ha-icon{color:var(--secondary-text-color)}
      .row{display:flex;align-items:center;gap:10px;padding:8px 2px;border-top:1px solid var(--divider-color);font-size:13px}
      .row:first-of-type{margin-top:8px}
      .row ha-icon{--mdc-icon-size:18px;color:#ff9f43} .row .when{flex:1;font-variant-numeric:tabular-nums} .row b{font-weight:600}
      .row .on{font-size:11px;padding:1px 7px;border-radius:9px;color:#ff9f43;background:color-mix(in srgb,#ff9f43 18%,transparent)}
    </style><ha-card><button type="button" id="head" class="head" aria-expanded="false"><ha-icon icon="mdi:transmission-tower-off"></ha-icon><span class="head-l"><h3 id="title"></h3><span id="summary" class="summary"></span></span><small id="range"></small><ha-icon id="chev" class="chev" icon="mdi:chevron-right"></ha-icon></button>
      <div id="body"></div></ha-card>`;
    root.getElementById("head")?.addEventListener("click", () => {
      this._collapsed = !this._collapsed;
      try { localStorage.setItem("energylib.outagesCollapsed", this._collapsed ? "1" : "0"); } catch (e) { /* no storage */ }
      this.render();
    });
  }

  connectedCallback() {
    this.timer = setInterval(() => this.fetch(), 10 * 60 * 1000);
    requestAnimationFrame(() => this.fetch());
  }
  disconnectedCallback() { clearInterval(this.timer); }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    const state = hass.states[this.config.entity];
    // A change of the running state (going off grid or back) is fetched at once.
    if (first || (state !== this.seen && this.seen !== undefined)) this.fetch();
    this.seen = state;
    this.render();
  }

  async fetch() {
    const hass = this._hass;
    if (!hass?.callWS || this.loading) return;
    this.loading = true;
    const start = new Date(Date.now() - OUTAGE_DAYS * 86400000);
    try {
      const r = await hass.callWS({ type: "history/history_during_period", start_time: start.toISOString(), entity_ids: [this.config.entity],
        minimal_response: true, no_attributes: true, significant_changes_only: false });
      const rows = r?.[this.config.entity] || [];
      const known = (row) => !UNKNOWN_STATES.includes(row.s ?? row.state);
      this.coverage = { known: rows.some(known), missing: !rows.every(known) };
      this.periods = outagePeriods(rows);
    } catch (e) { /* HA still starting: the next update tries again */ } finally { this.loading = false; }
    this.render();
  }

  render() {
    if (!this._hass) return;
    const t = translate(this._hass, "dashboard"), $ = (id) => this.shadowRoot.getElementById(id);
    const lang = this._hass.locale?.language || this._hass.language || undefined;
    const collapsed = Boolean(this._collapsed);
    $("title").textContent = t.outageTitle || "";
    $("range").textContent = (t.outageRange || "").replace("{days}", OUTAGE_DAYS);
    $("head")?.setAttribute("aria-expanded", String(!collapsed));
    $("chev")?.setAttribute("icon", collapsed ? "mdi:chevron-right" : "mdi:chevron-down");
    $("body").hidden = collapsed;
    const list = this.periods;
    if (!list) {
      if ($("summary")) $("summary").textContent = "";
      $("body").innerHTML = "";
      return;
    }
    const dur = (ms) => {
      const m = Math.max(1, Math.round(ms / 60000));
      return m < 60 ? (t.outageMin || "{m} min").replace("{m}", m)
        : (t.outageHour || "{h} h {m} min").replace("{h}", Math.floor(m / 60)).replace("{m}", m % 60);
    };
    const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]);
    if (!list.length) {
      // "No outage" only for the time there are records of.
      const c = this.coverage || {};
      const [icon, text] = !c.known ? ["mdi:help-circle-outline", t.outageNoData]
        : c.missing ? ["mdi:check-circle-outline", t.outageNonePart] : ["mdi:check-circle-outline", t.outageNone];
      if ($("summary")) {
        $("summary").hidden = !collapsed;
        $("summary").textContent = text || "";
      }
      $("body").innerHTML = `<div class="none${c.known ? "" : " unsure"}"><ha-icon icon="${icon}"></ha-icon>${esc(text)}</div>`;
      return;
    }
    const total = list.reduce((s, p) => s + p.end - p.start, 0);
    const longest = Math.max(...list.map((p) => p.end - p.start));
    const countText = (t.outageTimes || "{n}").replace("{n}", list.length);
    if ($("summary")) {
      $("summary").hidden = !collapsed;
      $("summary").textContent = `${countText} · ${dur(total)}`;
    }
    const when = (ms) => {
      try { return new Date(ms).toLocaleString(lang, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }); } catch (e) { return new Date(ms).toLocaleString(); }
    };
    const item = (label, value) => `<div><b>${esc(value)}</b><span>${esc(label)}</span></div>`;
    $("body").innerHTML = `<div class="sum">${item(t.outageCount, countText)}${item(t.outageTotal, dur(total))}${item(t.outageLongest, dur(longest))}</div>`
      + list.slice(-5).reverse().map((p) => `<div class="row"><ha-icon icon="mdi:flash-off"></ha-icon><span class="when">${esc(when(p.start))}</span>`
        + (p.ongoing ? `<span class="on">${esc(t.outageNow)}</span>` : "") + `<b>${esc(dur(p.end - p.start))}</b></div>`).join("");
  }

  getCardSize() { return this._collapsed ? 1 : 3; }
  getGridOptions() { return { columns: 12 }; }
}

class EnergyLibAlarmCard extends HTMLElement {
  setConfig(config) {
    this.config = config;
    if (this._collapsed === undefined) this._collapsed = Boolean(config?.collapsed);
  }
  getCardSize() { return this._collapsed ? 1 : 5; }
  set hass(hass) {
    if (!this.config) return;
    const state = hass.states[this.config.entity];
    const lang = hass.locale?.language || hass.language || "en";
    // HA replaces a state object only when that entity changes: skip the rebuild
    // on every unrelated update, which also collapsed sections the user opened.
    if (state === this._state && lang === this._lang && this._renderedCollapsed === this._collapsed) return;
    this._state = state; this._lang = lang; this._renderedCollapsed = this._collapsed;
    const opened = new Set([...this.querySelectorAll("details[open]")].map((d) => d.dataset.key));
    const labels = translate(hass, "alarms");
    // The device reports alarm names in Chinese and English only.
    const zh = language(hass).startsWith("zh");
    const attrs = state?.attributes || {};
    const active = attrs.alarms || [];
    const complete = attrs.complete === true && !["unknown", "unavailable"].includes(state?.state);
    const card = document.createElement("ha-card");
    const body = document.createElement("div");
    // The sizes of the cards beside it (it had the browser's own, a step larger).
    body.style.cssText = "padding:14px 16px;font-size:13px;line-height:1.6;overflow-wrap:anywhere";
    const add = (parent, tag, value) => {
      const node = document.createElement(tag); node.textContent = value; parent.append(node); return node;
    };
    const status = !state || !attrs.valid_sources || (state.state === "unavailable" && attrs.complete)
      ? labels.offline : !complete ? labels.partial : attrs.unknown_count ? labels.unrecognized
      : active.length ? labels.abnormal : labels.normal;
    // Active alarms as counts ("Warning 1 · Notice 4") instead of a second heading.
    const count = (sev) => active.filter((a) => a.severity === sev).length;
    const counts = ["fault", "warning", "info", "unknown"].filter((sev) => count(sev)).map((sev) => `${labels[sev]} ${count(sev)}`);
    const summaryText = complete && !active.length ? labels.allClear
      : active.length && complete && !attrs.unknown_count ? counts.join(" · ") : status;
    const content = document.createElement("div");
    if (!this.config.embedded) {
      const head = document.createElement("button");
      head.type = "button";
      head.setAttribute("aria-expanded", String(!this._collapsed));
      head.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;padding:0;border:0;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer";
      const left = document.createElement("div");
      left.style.cssText = "display:flex;align-items:baseline;flex-wrap:wrap;gap:6px 10px;min-width:0";
      add(left, "span", labels.title).style.cssText = "font-size:16px;font-weight:600;line-height:1.35";
      add(left, "span", summaryText).style.cssText = "font-size:12.5px;font-weight:600;color:var(--secondary-text-color)";
      const chev = document.createElement("ha-icon");
      chev.setAttribute("icon", this._collapsed ? "mdi:chevron-right" : "mdi:chevron-down");
      chev.style.cssText = "flex:none;color:var(--secondary-text-color);--mdc-icon-size:20px";
      head.append(left, chev);
      head.addEventListener("click", () => {
        this._collapsed = !this._collapsed;
        content.hidden = this._collapsed;
        head.setAttribute("aria-expanded", String(!this._collapsed));
        chev.setAttribute("icon", this._collapsed ? "mdi:chevron-right" : "mdi:chevron-down");
        this._renderedCollapsed = this._collapsed;
      });
      body.append(head);
      content.hidden = Boolean(this._collapsed);
      content.style.cssText = "margin-top:8px";
    } else {
      add(content, "strong", summaryText);
    }
    const time = (value) => value ? new Date(value).toLocaleString(language(hass)) : "—";
    const item = (parent, alarm, history = false) => {
      const block = document.createElement("div");
      block.style.cssText = "border-left:3px solid var(--divider-color);padding:6px 10px;margin:8px 0";
      add(block, "strong", `${labels[alarm.severity] || labels.unknown} · ${zh ? alarm.name : alarm.name_en || alarm.name}`);
      const technical = document.createElement("details");
      technical.dataset.key = `${history ? "h" : "a"}:${alarm.alarm_id}:${alarm.first_seen}`;
      technical.open = opened.has(technical.dataset.key);
      add(technical, "summary", `${labels.first}: ${time(alarm.first_seen)}`);
      add(technical, "div", `FC${String(alarm.function).padStart(2, "0")} · Unit ${alarm.source} · 0x${alarm.code}`);
      add(technical, "div", `${labels.last}: ${time(alarm.last_seen)}`);
      block.append(technical);
      if (alarm.stale || !complete) add(block, "small", labels.stale);
      if (history) add(block, "div", alarm.cleared_at ? `${labels.cleared}: ${time(alarm.cleared_at)}` : labels.pending);
      parent.append(block);
    };
    // Faults and warnings open; notices folded under one line.
    active.filter((a) => a.severity !== "info").forEach((alarm) => item(content, alarm));
    const notices = active.filter((a) => a.severity === "info");
    if (notices.length) {
      const fold = document.createElement("details");
      fold.dataset.key = "notices";
      fold.open = opened.has("notices");
      add(fold, "summary", `${labels.info} · ${notices.length}`);
      notices.forEach((alarm) => item(fold, alarm));
      content.append(fold);
    }
    const details = document.createElement("details");
    details.dataset.key = "history";
    // In the alarm-records sheet the history is what was asked for: open from the start.
    details.open = opened.has("history") || (this.config.embedded && !this._shownOnce);
    this._shownOnce = true;
    add(details, "summary", `${labels.history} · ${(attrs.history || []).length}`);
    const records = document.createElement("div");
    records.style.cssText = "max-height:400px;overflow:auto";
    (attrs.history || []).forEach((alarm) => item(records, alarm, true));
    details.append(records); add(details, "p", labels.note).style.cssText = "color:var(--secondary-text-color);font-size:12px";
    content.append(details); body.append(content); card.append(body); this.replaceChildren(card);
  }
}

class EnergyLibRemoteTaskCard extends HTMLElement {
  setConfig(config) { this.config = config; }
  getCardSize() { return 3; }
  set hass(hass) { this._hass = hass; this.render(); }
  connectedCallback() {
    this.timer = setInterval(() => { if (onScreen(this)) this.render(); }, 1000);
    this.render();
  }
  disconnectedCallback() { clearInterval(this.timer); this.timer = null; }
  render() {
    if (!this.config || !this._hass) return;
    const names = translate(this._hass, "remoteTask");
    const state = this._hass.states[this.config.entity];
    const attrs = state?.attributes || {};
    const status = state?.state || "unavailable";
    const card = document.createElement("ha-card");
    const body = document.createElement("div"); body.style.cssText = "padding:16px;line-height:1.8";
    const add = (tag, text) => { const el = document.createElement(tag); el.textContent = text; body.append(el); };
    add("strong", names[status] || status);
    const power = (value) => typeof value === "number" && Number.isFinite(value) ? `${value.toFixed(2)} kW` : "—";
    add("div", `${names.target}: ${power(attrs.target_power_kw)}`);
    add("div", `${names.actual}: ${power(batteryPowerKw(this._hass, this.config.entity))}`);
    if (attrs.end_time) {
      const end = Date.parse(attrs.end_time);
      if (Number.isFinite(end)) {
        add("div", `${names.endsAt}: ${new Date(end).toLocaleString(language(this._hass))}`);
        const seconds = Math.max(0, Math.ceil((end - Date.now()) / 1000));
        add("div", seconds > 0
          ? `${names.remaining}: ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
          : names.waitingExit);
      }
    }
    card.append(body); this.replaceChildren(card);
  }
}

// The EMS mode, as in the app: a row of mode icons (the current one marked)
// and one line on what the picked mode does. A tap writes at once; the backend
// serializes, writes and reads back. The battery/grid settings are Home
// Assistant's own tiles below this card (one design for every device). The modes
// follow what the device offers, so another device profile shows its own.
const MODE_ICONS = {
  self_consumption: "mdi:home-lightning-bolt-outline", time_of_use: "mdi:clock-outline", backup: "mdi:battery-lock",
  pv_charge_priority: "mdi:solar-power-variant", feed_in_priority: "energylib:grid-export", peak_shaving: "mdi:chart-bell-curve",
  dynamic_tariff: "mdi:currency-usd", other: "mdi:cog-outline",
};
// Set by other functions (manual dispatch, the tariff app, grid support): not a choice here.
const LOCKED_MODES = ["dynamic_tariff", "remote", "voltage_regulation"];
const UNKNOWN_STATES = ["unknown", "unavailable"];

class EnergyLibPowerCard extends HTMLElement {
  setConfig(config) {
    this.config = config;
    this.busy = false;
    this.confirming = false;
    this.message = "";
    this.failed = false;
    this._lastState = null;
    this.root = this.shadowRoot || this.attachShadow({ mode: "open" });
    if (this.wired) return;
    this.wired = true;
    this.root.addEventListener("click", (e) => this.onClick(e));
  }

  set hass(hass) {
    this._hass = hass;
    const entity = hass.states[this.config.entity];
    const nextState = entity?.state ?? null;
    const key = [entity, hass.locale?.language];
    if (this._key && key.every((v, i) => v === this._key[i])) return;
    if (this._lastState !== null && nextState !== this._lastState) {
      this.confirming = false;
    }
    this._lastState = nextState;
    this._key = key;
    this.render();
  }

  get texts() { return translate(this._hass, "dashboard"); }

  onClick(e) {
    const btn = e.composedPath().find((n) => n.dataset && n.dataset.action);
    if (!btn || this.busy) return;
    const entity = this._hass?.states[this.config.entity];
    const offline = !entity || UNKNOWN_STATES.includes(entity.state);
    if (offline) return;
    const action = btn.dataset.action;
    if (action === "ask") {
      this.confirming = true;
      this.message = "";
      this.failed = false;
      this.render();
    } else if (action === "cancel") {
      this.confirming = false;
      this.render();
    } else if (action === "confirm") {
      this.apply();
    }
  }

  async apply() {
    const hass = this._hass, t = this.texts, c = this.config;
    const entity = hass?.states[c.entity];
    if (!entity || UNKNOWN_STATES.includes(entity.state) || this.busy) return;
    const turnOff = entity.state === "on";
    this.busy = true;
    this.confirming = false;
    this.message = t.applying;
    this.failed = false;
    this.render();
    try {
      await hass.callService("switch", turnOff ? "turn_off" : "turn_on", { entity_id: c.entity });
      this.message = t.applied;
      this.failed = false;
    } catch (error) {
      this.message = await errorText(hass, error);
      this.failed = true;
    } finally {
      this.busy = false;
      this._key = null;
      this.render();
    }
  }

  render() {
    if (!this.config || !this._hass || !this.root) return;
    const hass = this._hass, t = this.texts, c = this.config;
    const entity = hass.states[c.entity];
    const offline = !entity || UNKNOWN_STATES.includes(entity.state);
    const isOn = !offline && entity.state === "on";
    const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]);
    const stateLabel = offline ? t.healthOffline : isOn ? t.powerOnState : t.powerOffState;
    const btnLabel = offline ? t.powerUnavailable : isOn ? t.powerTurnOff : t.powerTurnOn;
    const btnCls = offline ? "act off" : isOn ? "act danger" : "act safe";
    const confirmText = isOn ? t.powerConfirmOff : t.powerConfirmOn;
    const confirmBtn = isOn ? t.powerConfirmOffBtn : t.powerConfirmOnBtn;
    const confirmCls = isOn ? "confirm danger" : "confirm safe";
    this.root.innerHTML = `<style>
      :host{display:block} ha-card{padding:12px 16px}
      .row{display:flex;align-items:center;gap:10px}
      .dot{width:10px;height:10px;border-radius:50%;flex:none;background:var(--secondary-text-color);opacity:.45}
      .dot.on{background:var(--success-color,#2ecc71);opacity:1;box-shadow:0 0 0 4px rgba(46,204,113,.16)}
      .info{min-width:0;flex:1}
      .title{font-size:14px;font-weight:600;color:var(--primary-text-color);line-height:1.3}
      .state{font-size:12px;margin-top:2px;color:var(--secondary-text-color);line-height:1.3}
      .state.on{color:var(--success-color,#2ecc71)}
      .act{display:inline-flex;align-items:center;gap:5px;min-height:36px;padding:0 14px;border-radius:10px;font:inherit;font-size:13px;font-weight:600;cursor:pointer;white-space:nowrap;
        transition:background .15s,border-color .15s}
      .act ha-icon{--mdc-icon-size:17px}
      .act.danger{color:var(--error-color,#ef5350);background:rgba(239,83,80,.1);border:1.5px solid rgba(239,83,80,.45)}
      .act.safe{color:var(--success-color,#2ecc71);background:rgba(46,204,113,.1);border:1.5px solid rgba(46,204,113,.45)}
      .act.off,.act:disabled{opacity:.5;cursor:default;color:var(--secondary-text-color);background:var(--secondary-background-color);border:1.5px solid transparent}
      .ask{margin-top:12px;padding:10px 12px;border-radius:10px;background:var(--secondary-background-color);border:1px solid var(--divider-color,rgba(148,163,184,.2))}
      .ask-text{font-size:13px;color:var(--primary-text-color);line-height:1.45}
      .ask-btns{display:flex;justify-content:flex-end;gap:8px;margin-top:10px}
      .ask-btns button{min-height:34px;padding:0 14px;border-radius:8px;font:inherit;font-size:13px;font-weight:600;cursor:pointer}
      .cancel{background:transparent;color:var(--secondary-text-color);border:1px solid var(--divider-color,rgba(148,163,184,.35))}
      .confirm{border:none;color:#fff}
      .confirm.danger{background:var(--error-color,#d32f2f)}
      .confirm.safe{background:var(--success-color,#2e7d32)}
      .msg{font-size:13px;margin-top:8px;color:var(--secondary-text-color)} .msg.err{color:var(--error-color,#d32f2f)}
      [hidden]{display:none!important}
    </style><ha-card>
      <div class="row">
        <span class="dot${isOn ? " on" : ""}" aria-hidden="true"></span>
        <div class="info">
          <div class="title">${esc(t.powerTitle)}</div>
          <div class="state${isOn ? " on" : ""}" id="state">${esc(stateLabel)}</div>
        </div>
        <button class="${btnCls}" id="action" data-action="ask" ${offline || this.busy || this.confirming ? "disabled" : ""}><ha-icon icon="mdi:power"></ha-icon><span>${esc(btnLabel)}</span></button>
      </div>
      <div class="ask" id="confirm-box" ${this.confirming && !offline && !this.busy ? "" : "hidden"}>
        <div class="ask-text">${esc(confirmText)}</div>
        <div class="ask-btns">
          <button class="cancel" data-action="cancel">${esc(t.cancel)}</button>
          <button class="${confirmCls}" data-action="confirm">${esc(confirmBtn)}</button>
        </div>
      </div>
      <div class="msg${this.failed ? " err" : ""}" id="msg" role="status" ${this.message ? "" : "hidden"}>${esc(this.message)}</div>
    </ha-card>`;
  }

  getCardSize() { return 1; }
  getGridOptions() { return { columns: 12 }; }
}

class EnergyLibModeCard extends HTMLElement {
  // The word the selector uses for a standard mode key: its own translation (the
  // backend builds the options from it), else the mode sensor's word.
  static modeWord(hass, config, key) {
    const own = hass.localize?.(`component.energylib.entity.select.home_mode.state.${key}`);
    if (own) return own;
    const sensor = hass.states[config.mode_entity];
    return sensor && hass.formatEntityState ? hass.formatEntityState(sensor, key) : undefined;
  }

  // Exactly the modes the selector offers, in its order: [{id, label, key}]. The
  // options are words in HA's language; matching them to the standard keys gives the
  // icon, the line and set_ems_mode. An option without a standard key (another
  // profile's own mode, or words in another language) is still offered and written
  // by its word.
  static modes(hass, config) {
    const offered = hass.states[config.select_entity]?.attributes?.options;
    if (!Array.isArray(offered)) return [];
    const keys = hass.states[config.mode_entity]?.attributes?.options || Object.keys(MODE_ICONS);
    return offered.map((label) => {
      const key = keys.find((k) => EnergyLibModeCard.modeWord(hass, config, k) === label);
      return { id: key || `option:${label}`, label, key };
    });
  }

  // The offered mode the device is in now (null when it is in none of them).
  static currentId(hass, config, modes) {
    const key = hass.states[config.mode_entity]?.state;
    const label = hass.states[config.select_entity]?.state;
    return (modes.find((m) => m.key && m.key === key) || modes.find((m) => m.label === label))?.id ?? null;
  }

  setConfig(config) {
    this.config = config;
    this.picked = null;  // the mode being written
    this.busy = false;
    this.message = "";
    this.queue = Promise.resolve();
    this.root = this.shadowRoot || this.attachShadow({ mode: "open" });
    if (this.wired) return;
    this.wired = true;
    this.root.addEventListener("click", (e) => this.onClick(e));
  }

  set hass(hass) {
    this._hass = hass;
    // Redraw only when one of the card's own entities changed (a pending card has none).
    const key = [this.config.mode_entity, this.config.select_entity].map((id) => hass.states[id]).concat(hass.locale?.language);
    if (this._key && key.every((v, i) => v === this._key[i])) return;
    this._key = key;
    this.render();
  }

  get texts() { return translate(this._hass, "dashboard"); }

  onClick(e) {
    const el = e.composedPath().find((n) => n.dataset && n.dataset.mode);
    if (!el || this.busy) return;
    this.message = "";
    this.picked = el.dataset.mode;
    this.render();
    this.queue = this.queue.then(() => this.write());
  }

  async write() {
    const hass = this._hass, t = this.texts, c = this.config;
    const modes = EnergyLibModeCard.modes(hass, c);
    const mode = modes.find((m) => m.id === this.picked);
    if (!mode || mode.id === EnergyLibModeCard.currentId(hass, c, modes)) { this.picked = null; this.render(); return; }
    this.busy = true;
    this.message = t.applying;
    this.render();
    try {
      if (mode.key) {
        await hass.callService("energylib", "set_ems_mode", { device_id: c.device_id, mode: mode.key });
      } else {
        await hass.callService("select", "select_option", { entity_id: c.select_entity, option: mode.label });
      }
      this.message = t.applied;
      this.failed = false;
    } catch (error) {
      // Show the device's mode again, with the reason.
      this.message = await errorText(hass, error);
      this.failed = true;
    } finally {
      this.picked = null;
      this.busy = false;
      this._key = null;
      this.render();
    }
  }

  render() {
    if (!this.config || !this._hass || !this.root) return;
    const hass = this._hass, t = this.texts, c = this.config;
    const sensor = hass.states[c.mode_entity];
    const offline = !sensor || UNKNOWN_STATES.includes(sensor.state);
    const locked = LOCKED_MODES.includes(sensor?.state);
    const nowName = sensor && EnergyLibModeCard.modeWord(hass, c, sensor.state) || sensor?.state;
    const list = EnergyLibModeCard.modes(hass, c);
    const current = EnergyLibModeCard.currentId(hass, c, list);
    const picked = this.picked || current;
    const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]);
    const modes = list.map((m) => `<button class="mode${m.id === picked ? " picked" : ""}" data-mode="${esc(m.id)}"
        ${offline || locked || this.busy ? "disabled" : ""} aria-pressed="${m.id === picked}"><span class="ic"><ha-icon icon="${MODE_ICONS[m.key] || MODE_ICONS.other}"></ha-icon>${m.id === current ? '<i class="dot"></i>' : ""}</span>
        <span>${esc(m.label)}</span></button>`).join("");
    const pickedKey = list.find((m) => m.id === picked)?.key;
    const desc = c.pending ? t.modePending
      : locked ? (t.modeLocked || "").replace("{mode}", nowName) : (pickedKey && (t.modeDesc || {})[pickedKey]) || "";
    const now = c.pending ? t.pending : offline ? "--" : nowName;
    this.root.innerHTML = `<style>
      :host{display:block} ha-card{padding:16px}
      .head{display:flex;align-items:center;gap:8px;margin-bottom:12px} .head h3{margin:0;font-size:16px;font-weight:600}
      .head .now{margin-left:auto;font-size:13px;color:var(--secondary-text-color)}
      .modes{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}
      .mode{display:flex;flex-direction:column;align-items:center;gap:4px;padding:8px 4px;border-radius:12px;cursor:pointer;font:inherit;font-size:12px;
        color:var(--primary-text-color);background:var(--secondary-background-color);border:1.5px solid transparent;text-align:center;line-height:1.3}
      .mode.picked{border-color:var(--primary-color);background:color-mix(in srgb,var(--primary-color) 12%,var(--secondary-background-color))}
      .mode:disabled{opacity:.5;cursor:default}
      .ic{position:relative;display:flex} .ic ha-icon{--mdc-icon-size:26px}
      .dot{position:absolute;right:-5px;top:-2px;width:8px;height:8px;border-radius:50%;background:#38d39f}
      .desc{font-size:13px;color:var(--secondary-text-color);margin:8px 2px 0;line-height:1.5;min-height:1.5em}
      .msg{font-size:13px;margin-top:8px;color:var(--secondary-text-color)} .msg.err{color:var(--error-color,#d32f2f)}
      [hidden]{display:none!important}
    </style><ha-card>
      <div class="head"><ha-icon icon="mdi:cog-transfer"></ha-icon><h3>${esc(t.mode)}</h3><span class="now">${esc(now)}</span></div>
      ${c.pending ? "" : `<div class="modes" role="group" aria-label="${esc(t.mode)}">${modes}</div>`}
      <div class="desc" id="desc">${esc(desc)}</div>
      <div class="msg${this.failed ? " err" : ""}" id="msg" role="status" ${this.message ? "" : "hidden"}>${esc(this.message)}</div>
    </ha-card>`;
  }

  getCardSize() { return 4; }
  getGridOptions() { return { columns: 12 }; }
}

// The time-of-use plan, edited on the page as in the app: one row per period,
// "+ Add period", the weekdays and the mode outside the periods. Changes are a
// draft until "Save to device" writes the whole plan once (user decision 2026-11-19),
// through energylib.set_tou_schedule: the same backend path as the integration's own form
// (checked, written, read back; validity dates kept; the EMS mode is left as it
// is, so switching to the schedule stays a choice in the mode card).
// The checks here only explain mistakes early; the backend decides.
const TOU_DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const TOU_OUTSIDE = ["self_consumption", "backup", "pv_charge_priority", "feed_in_priority"];
const TOU_MAX_PER_TYPE = 6;

function touMinutes(value) {
  const m = /^(\d\d):(\d\d)$/.exec(value || "");
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

class EnergyLibTouCard extends HTMLElement {
  // The plan as the sensor reports it (empty when not read yet).
  static plan(hass, config) {
    const a = hass.states[config.entity]?.attributes || {};
    return {
      periods: (a.periods || []).map((p) => ({ type: p.type, start: p.start, end: p.end, power: Number(p.power) })),
      weekdays: a.weekdays ? [...a.weekdays] : [...TOU_DAYS],
      outside_mode: a.outside_mode,
    };
  }

  // Why a period cannot go into the plan (a text key), or null. `skip` is the
  // index of the period being edited.
  static problem(plan, period, skip, maxPower, maxPerType = TOU_MAX_PER_TYPE, crossMidnight = false) {
    const start = touMinutes(period.start), end = touMinutes(period.end);
    if (start === null || end === null || end === start || (end < start && !crossMidnight)) return "errTime";
    const power = Number(period.power);
    if (!Number.isFinite(power) || power < 0 || (Number.isFinite(maxPower) && power > maxPower)) return "errPower";
    const others = plan.periods.filter((_, i) => i !== skip);
    // A period across midnight is two spans of the day.
    const spans = (p) => {
      const a = touMinutes(p.start), b = touMinutes(p.end);
      return b > a ? [[a, b]] : [[a, 1440], [0, b]];
    };
    const mine = spans(period);
    if (others.some((o) => spans(o).some(([a, b]) => mine.some(([c, d]) => c < b && a < d)))) return "errOverlap";
    if (others.filter((o) => o.type === period.type).length >= maxPerType) return "errCount";
    return null;
  }

  static same(a, b) {
    const norm = (p) => JSON.stringify({ periods: p.periods, weekdays: [...p.weekdays].sort(), outside_mode: p.outside_mode ?? null });
    return norm(a) === norm(b);
  }

  setConfig(config) {
    this.config = config;
    this.draft = null; // the edited plan, written by "Save to device"
    this.form = null; // the period being added or edited: {index, type, start, end, power}
    this.queue = Promise.resolve();
    this.root = this.shadowRoot || this.attachShadow({ mode: "open" });
    if (this.wired) return;
    this.wired = true;
    this.root.addEventListener("click", (e) => this.onClick(e));
    this.root.addEventListener("input", (e) => this.onInput(e));
    this.root.addEventListener("change", (e) => this.onInput(e));
  }

  set hass(hass) {
    this._hass = hass;
    const key = [this.config.entity, this.config.mode_entity, this.config.select_entity, this.config.grid_charge_entity]
      .map((id) => hass.states[id]).concat(hass.locale?.language);
    if (this._key && key.every((v, i) => v === this._key[i])) return;
    this._key = key;
    // The saved plan shows until the sensor reports the plan again (equal or, if
    // the device normalised a value, as the device has it), or for 6 minutes at
    // most (the sensor reads the plan every 5).
    if (this.saved && (hass.states[this.config.entity] !== this.savedFrom || Date.now() - this.savedAt > 360000
      || EnergyLibTouCard.same(EnergyLibTouCard.plan(hass, this.config), this.saved))) this.saved = null;
    // Typing in the period form is not interrupted by state updates.
    if (!this.form) this.render();
  }

  get texts() { return translate(this._hass, "dashboard"); }
  get shown() { return this.draft || this.saved || EnergyLibTouCard.plan(this._hass, this.config); }
  // The rated power: the maximum of the first of these numbers that is live (the
  // remote target power is disabled while remote access is off; the export limit
  // has the same range).
  get maxPower() {
    for (const id of this.config.max_power_entities || []) {
      const max = Number(this._hass.states[id]?.attributes?.max);
      if (Number.isFinite(max) && max > 0) return max;
    }
    return NaN;
  }

  // What this model's plan offers (the sensor says; other models have it all).
  get caps() {
    const a = this._hass?.states[this.config.entity]?.attributes || {};
    return {
      power: a.power_supported !== false,
      days: a.weekdays_supported !== false,
      perType: Number(a.max_per_type) || TOU_MAX_PER_TYPE,
      crossMidnight: a.cross_midnight === true,
    };
  }

  edit() {
    if (!this.draft) this.draft = JSON.parse(JSON.stringify(this.shown));
    return this.draft;
  }

  // Something differs from the plan on the device.
  get dirty() {
    return !!this.draft && !EnergyLibTouCard.same(this.draft, this.saved || EnergyLibTouCard.plan(this._hass, this.config));
  }

  onClick(e) {
    const el = e.composedPath().find((n) => n.dataset && Object.keys(n.dataset).length);
    if (!el || this.busy) return;
    const d = el.dataset;
    if (d.action === "fold") {
      this.open = !this.open;
    } else if (d.action === "add") {
      this.form = { index: -1, type: "charge", start: "", end: "", power: "" };
    } else if (d.action === "edit") {
      const p = this.shown.periods[Number(d.index)];
      this.form = { index: Number(d.index), ...p };
    } else if (d.action === "delete") {
      this.edit().periods.splice(Number(d.index), 1);
    } else if (d.action === "type" && this.form) {
      this.form.type = d.type;
    } else if (d.action === "ok" && this.form) {
      const caps = this.caps;
      const plan = this.shown, period = { type: this.form.type, start: this.form.start, end: this.form.end, power: caps.power ? Number(this.form.power) : 0 };
      const problem = EnergyLibTouCard.problem(plan, period, this.form.index, caps.power ? this.maxPower : NaN, caps.perType, caps.crossMidnight);
      if (problem) { this.formError = problem; this.render(); return; }
      const draft = this.edit();
      if (this.form.index >= 0) draft.periods[this.form.index] = period; else draft.periods.push(period);
      draft.periods.sort((a, b) => touMinutes(a.start) - touMinutes(b.start));
      this.form = null;
    } else if (d.action === "close") {
      this.form = null;
    } else if (d.day) {
      const days = this.edit().weekdays;
      const i = days.indexOf(d.day);
      if (i >= 0) days.splice(i, 1); else days.push(d.day);
    } else if (d.action === "save") {
      this.save();
      return;
    } else if (d.action === "activate-tou") {
      this.activateTou();
      return;
    } else if (d.action === "enable-grid-charge") {
      this.enableGridCharge();
      return;
    } else if (d.action === "cancel") {
      this.draft = null; this.form = null;
    } else {
      return;
    }
    this.formError = null;
    this.message = "";
    this.render();
  }

  onInput(e) {
    const el = e.composedPath?.()[0] || e.target;
    if (el?.dataset?.field && this.form) this.form[el.dataset.field] = el.value;
    if (el?.dataset?.outside !== undefined && e.type === "change") {
      this.edit().outside_mode = el.value;
      this.message = "";
      this.render();
    }
  }

  // Write the whole edited plan once (one write at a time).
  save() {
    if (!this.dirty) return this.queue;
    this.queue = this.queue.then(() => this.write());
    return this.queue;
  }

  async write() {
    const hass = this._hass, t = this.texts, plan = this.draft;
    if (!plan) return;
    if (!plan.weekdays.length) { this.message = t.errDays; this.failed = true; this.render(); return; }
    this.busy = true; this.message = t.applying; this.failed = false; this.render();
    const data = {
      device_id: this.config.device_id,
      periods: plan.periods.map((p) => ({ type: p.type, start: p.start, end: p.end, power: Number(p.power) })),
      weekdays: TOU_DAYS.filter((d) => plan.weekdays.includes(d)),
    };
    if (plan.outside_mode) data.outside_mode = plan.outside_mode;
    try {
      await hass.callService("energylib", "set_tou_schedule", data);
      this.saved = { periods: data.periods, weekdays: data.weekdays, outside_mode: plan.outside_mode };
      this.savedFrom = hass.states[this.config.entity];
      this.savedAt = Date.now();
      this.draft = null;
      this.message = t.applied;
    } catch (error) {
      // Keep the draft so it can be corrected and saved again.
      this.message = await errorText(hass, error);
      this.failed = true;
    } finally {
      this.busy = false; this._key = null; this.render();
    }
  }

  modeWord(key) {
    return (this.config.mode_entity && EnergyLibModeCard.modeWord(this._hass, this.config, key))
      || this._hass.localize?.(`component.energylib.entity.select.home_mode.state.${key}`)
      || key;
  }

  activateTou() {
    this.queue = this.queue.then(async () => {
      const hass = this._hass, t = this.texts, c = this.config;
      const touOption = EnergyLibModeCard.modes(hass, c).find((m) => m.key === "time_of_use");
      if (!touOption && !c.device_id) return;
      this.busy = true; this.message = t.applying; this.failed = false; this.render();
      try {
        if (c.device_id && (!c.select_entity || touOption?.key)) {
          await hass.callService("energylib", "set_ems_mode", { device_id: c.device_id, mode: "time_of_use" });
        } else if (c.select_entity && touOption) {
          await hass.callService("select", "select_option", { entity_id: c.select_entity, option: touOption.label });
        }
        this.message = t.applied;
      } catch (error) {
        this.message = await errorText(hass, error);
        this.failed = true;
      } finally {
        this.busy = false; this._key = null; this.render();
      }
    });
    return this.queue;
  }

  enableGridCharge() {
    if (!this.config.grid_charge_entity) return this.queue;
    this.queue = this.queue.then(async () => {
      const hass = this._hass, t = this.texts;
      this.busy = true; this.message = t.applying; this.failed = false; this.render();
      try {
        await hass.callService("switch", "turn_on", { entity_id: this.config.grid_charge_entity });
        this.message = t.applied;
      } catch (error) {
        this.message = await errorText(hass, error);
        this.failed = true;
      } finally {
        this.busy = false; this._key = null; this.render();
      }
    });
    return this.queue;
  }

  render() {
    if (!this.config || !this._hass || !this.root) return;
    const hass = this._hass, t = this.texts, c = this.config;
    const sensor = hass.states[c.entity];
    const modeSensor = c.mode_entity ? hass.states[c.mode_entity] : null;
    const modeState = modeSensor && !UNKNOWN_STATES.includes(modeSensor.state) ? modeSensor.state : null;
    const offline = !sensor || ["unknown", "unavailable"].includes(sensor.state);
    const remote = sensor?.state === "remote" || modeState === "remote";
    const locked = offline || remote || this.busy;
    const plan = this.shown;
    const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]);
    const kind = (type) => (type === "charge" ? t.charge : t.discharge);
    const caps = this.caps;
    const rows = plan.periods.map((p, i) => `<div class="period ${p.type}">
        <button class="body" data-action="edit" data-index="${i}" ${locked ? "disabled" : ""}>
          <span class="kind">${esc(kind(p.type))}</span><b>${esc(p.start)}–${esc(p.end)}</b>${caps.power ? `<span class="pw">${esc(Number(p.power).toFixed(1))} kW</span>` : ""}</button>
        <button class="del" data-action="delete" data-index="${i}" ${locked ? "disabled" : ""} aria-label="${esc(t.touDelete)}">✕</button></div>`).join("");
    const f = this.form;
    const form = f ? `<div class="form">
        <div class="types"><button data-action="type" data-type="charge" aria-pressed="${f.type === "charge"}">${esc(t.charge)}</button>
          <button data-action="type" data-type="discharge" aria-pressed="${f.type === "discharge"}">${esc(t.discharge)}</button></div>
        <div class="fields"><label>${esc(t.touStart)}<input type="time" step="60" data-field="start" value="${esc(f.start)}"></label>
          <label>${esc(t.touEnd)}<input type="time" step="60" data-field="end" value="${esc(f.end)}"></label>
          ${caps.power ? `<label class="wide">${esc(t.touPower)}<span class="kw"><input type="number" min="0" step="0.1" ${Number.isFinite(this.maxPower) ? `max="${this.maxPower}"` : ""}
            inputmode="decimal" data-field="power" value="${esc(f.power)}"><small>kW</small></span></label>` : ""}</div>
        <div class="err" ${this.formError ? "" : "hidden"}>${esc((t[this.formError] || "").replace("{max}", this.maxPower).replaceAll("{count}", caps.perType))}</div>
        <div class="row-actions"><button class="ok" data-action="ok">${esc(t.touOk)}</button><button class="plain" data-action="close">${esc(t.cancel)}</button></div>
      </div>` : "";
    const days = TOU_DAYS.map((d) => `<button class="day" data-day="${d}" aria-pressed="${plan.weekdays.includes(d)}" ${locked ? "disabled" : ""}>${esc((t.weekdays || {})[d] || d)}</button>`).join("");
    const outside = plan.outside_mode !== undefined ? `<label class="outside">${esc(t.touOutside)}
        <select data-outside ${locked ? "disabled" : ""}>${TOU_OUTSIDE.map((m) => `<option value="${m}" ${m === plan.outside_mode ? "selected" : ""}>${esc(this.modeWord(m))}</option>`).join("")}</select></label>` : "";
    const modeLocked = modeState ? LOCKED_MODES.includes(modeState) : false;
    const inactive = !offline && !remote && (sensor?.state === "inactive" || (modeState !== null && modeState !== "time_of_use"));
    const touOption = EnergyLibModeCard.modes(hass, c).find((m) => m.key === "time_of_use");
    const canActivate = inactive && !modeLocked && (Boolean(touOption) || (!c.select_entity && Boolean(c.device_id)));
    const standbyText = !inactive ? "" : modeLocked ? (t.touModeLocked || "").replace("{mode}", this.modeWord(modeState))
      : modeState ? (t.touStandby || "").replace("{mode}", this.modeWord(modeState)) : (t.touInactive || "");
    const gridChargeOff = !offline && plan.periods.some((p) => p.type === "charge") && c.grid_charge_entity && hass.states[c.grid_charge_entity]?.state === "off";
    const unreadable = sensor?.attributes?.readable === false;
    const hints = [
      unreadable ? `<div class="hint warn"><ha-icon icon="mdi:alert-outline"></ha-icon><span>${esc(t.touUnreadable)}</span></div>` : "",
      remote && t.touRemote ? `<div class="hint lock"><ha-icon icon="mdi:lock-outline"></ha-icon><span>${esc(t.touRemote)}</span></div>` : "",
      inactive && standbyText ? `<div class="hint"><ha-icon icon="mdi:pause-circle-outline"></ha-icon><span>${esc(standbyText)}</span>${canActivate ? `<button type="button" class="hint-btn" data-action="activate-tou" ${this.busy ? "disabled" : ""}>${esc(t.touActivate)}</button>` : ""}</div>` : "",
      gridChargeOff && t.touGridChargeOff ? `<div class="hint warn"><ha-icon icon="mdi:alert-outline"></ha-icon><span>${esc(t.touGridChargeOff)}</span><button type="button" class="hint-btn" data-action="enable-grid-charge" ${this.busy ? "disabled" : ""}>${esc(t.touEnableGridCharge)}</button></div>` : "",
    ].filter(Boolean).join("");
    // While the plan is not in use (another EMS mode) only the title line shows; a
    // tap opens it. Never folded with unsaved edits, nor on the phone's control page
    // ("unfolded", 12-04, user: the page has the room).
    const foldable = (sensor?.state === "inactive" || (modeState !== null && !remote && modeState !== "time_of_use")) && !unreadable && !this.config.unfolded;
    const folded = foldable && !this.open && !this.draft && !this.form;
    const summary = plan.periods.length ? ` · ${plan.periods.length}` : "";
    this.root.innerHTML = `<style>
      :host{display:block} ha-card{padding:16px}
      .head{display:flex;align-items:center;gap:8px;margin-bottom:10px;width:100%;padding:0;border:0;background:none;font:inherit;
        color:var(--primary-text-color);text-align:left} .head h3{margin:0;font-size:16px;font-weight:600}
      button.head{cursor:pointer} .folded .head{margin-bottom:0}
      .head .now{margin-left:auto;font-size:13px;color:var(--secondary-text-color)}
      .chev{--mdc-icon-size:20px;color:var(--secondary-text-color);transition:transform .2s} .open .chev{transform:rotate(180deg)}
      .period{display:flex;align-items:center;gap:6px;margin-bottom:6px}
      .body{flex:1;display:flex;align-items:center;gap:10px;padding:10px 12px;border-radius:10px;border:0;cursor:pointer;font:inherit;text-align:left;
        color:var(--primary-text-color);background:var(--secondary-background-color)}
      .body b{font-size:17px;font-weight:600;font-variant-numeric:tabular-nums} .body .pw{margin-left:auto;color:var(--secondary-text-color);font-size:13px}
      .kind{font-size:12px;padding:2px 8px;border-radius:10px;color:#fff;background:#38d39f} .discharge .kind{background:#ff9f43}
      .del{width:32px;height:32px;border-radius:50%;border:0;cursor:pointer;color:var(--secondary-text-color);background:none;font-size:14px}
      .empty{font-size:13px;color:var(--secondary-text-color);padding:6px 2px 10px}
      .add{width:100%;min-height:40px;border-radius:10px;border:1px dashed var(--divider-color);background:none;cursor:pointer;font:inherit;color:var(--primary-color)}
      .form{border:1px solid var(--divider-color);border-radius:12px;padding:12px;margin:4px 0 8px}
      .types{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:10px}
      .types button,.day{min-height:34px;border-radius:9px;border:1px solid var(--divider-color);cursor:pointer;font:inherit;font-size:13px;
        color:var(--primary-text-color);background:var(--secondary-background-color)}
      [aria-pressed="true"]{background:var(--primary-color)!important;color:var(--text-primary-color,#fff)!important;border-color:var(--primary-color)!important}
      /* Start and end side by side, power on its own row: three in a row overlap on a
         phone (a time input has a minimum width). 16 px text: iOS zooms the page into
         smaller inputs. */
      .fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px} .fields .wide{grid-column:1/-1}
      label{font-size:12px;color:var(--secondary-text-color);display:flex;flex-direction:column;gap:4px;min-width:0}
      input,select{font:inherit;font-size:16px;min-height:42px;box-sizing:border-box;width:100%;min-width:0;border-radius:10px;padding:6px 10px;
        border:1px solid var(--divider-color);background:var(--card-background-color);color:var(--primary-text-color)}
      input[type=time]{appearance:none;-webkit-appearance:none}
      .kw{display:flex;align-items:center;gap:4px}
      .err{color:var(--error-color,#d32f2f);font-size:13px;margin-top:8px}
      .row-actions,.actions{display:flex;gap:8px;margin-top:10px} .actions{margin-top:14px}
      .ok,.save{flex:1;min-height:38px;border:0;border-radius:10px;font:inherit;font-weight:600;cursor:pointer;color:var(--text-primary-color,#fff);background:var(--primary-color)}
      .plain{min-height:38px;padding:0 14px;border-radius:10px;font:inherit;cursor:pointer;color:var(--primary-text-color);background:none;border:1px solid var(--divider-color)}
      h4{margin:14px 0 6px;font-size:13px;font-weight:500;color:var(--secondary-text-color)}
      .days{display:grid;grid-template-columns:repeat(7,1fr);gap:4px} .day{min-height:30px;padding:0}
      .outside{margin-top:12px}
      button:disabled{opacity:.5;cursor:default}
      .hint{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 10px;border-radius:10px;font-size:12.5px;line-height:1.45;margin-bottom:10px;color:var(--primary-text-color);background:var(--secondary-background-color)}
      .hint ha-icon{--mdc-icon-size:18px;color:var(--secondary-text-color);flex:none}
      .hint span{flex:1;min-width:160px}
      .hint.warn{background:color-mix(in srgb,#ff9f43 14%,var(--secondary-background-color))} .hint.warn ha-icon,.hint.lock ha-icon{color:var(--warning-color,#e67e22)}
      .hint-btn{min-height:30px;padding:4px 10px;border-radius:8px;border:1px solid var(--primary-color);background:color-mix(in srgb,var(--primary-color) 12%,transparent);color:var(--primary-color);font:inherit;font-size:12px;font-weight:600;cursor:pointer;white-space:nowrap}
      .msg{font-size:13px;margin-top:8px;color:var(--secondary-text-color)} .msg.err{color:var(--error-color,#d32f2f)}
      [hidden]{display:none!important}
    </style><ha-card class="${folded ? "folded" : foldable ? "open" : ""}">
      <${foldable ? `button type="button" data-action="fold" aria-expanded="${!folded}"` : "div"} class="head"><ha-icon icon="mdi:calendar-clock"></ha-icon><h3>${esc(t.tou)}</h3>
        <span class="now">${sensor && hass.formatEntityState ? esc(hass.formatEntityState(sensor)) : ""}${esc(summary)}</span>
        ${foldable ? `<ha-icon class="chev" icon="mdi:chevron-down"></ha-icon>` : ""}</${foldable ? "button" : "div"}>
      ${folded ? "" : `${hints}${rows || `<div class="empty">${esc(t.noPeriods)}</div>`}
      ${form || `<button class="add" data-action="add" ${locked ? "disabled" : ""}>+ ${esc(t.touAdd)}</button>`}
      ${caps.days ? `<h4>${esc(t.activeDays)}</h4><div class="days">${days}</div>` : ""}
      ${outside}
      <div class="actions" ${this.dirty ? "" : "hidden"}>
        <button class="save" data-action="save" ${this.busy || this.form ? "disabled" : ""}>${esc(this.busy ? t.applying : t.touSave)}</button>
        <button class="plain" data-action="cancel" ${this.busy ? "disabled" : ""}>${esc(t.touUndo)}</button></div>
      <div class="msg${this.failed ? " err" : ""}" role="status" ${this.message ? "" : "hidden"}>${esc(this.message)}</div>`}
    </ha-card>`;
  }

  getCardSize() { return 6; }
  getGridOptions() { return { columns: 12 }; }
}

// On a phone the three desktop columns become three pages under one switch bar
// (user decision 2026-11-19): the same cards, one topic at a time. The cards are
// HA's own (made with its card helpers) laid out on the same 12-column grid as a
// section, so half-width tiles still sit side by side. The page shown last is
// remembered in this browser.
const TABS_KEY = "energylib.mobileTab";

class EnergyLibTabsCard extends HTMLElement {
  setConfig(config) {
    this.config = config;
    this.pages = null;
    const desktop = Boolean(config.desktop);
    this.classList.toggle("desktop", desktop);
    // Another page using this card (the gateway's home page) remembers its own.
    this.memoryKey = config.memory ? `${TABS_KEY}.${config.memory}` : TABS_KEY;
    let saved = 0;
    try { saved = Number(localStorage.getItem(this.memoryKey)) || 0; } catch (e) { /* no storage */ }
    this.index = Math.min(Math.max(saved, 0), (config.tabs || []).length - 1);
    const root = this.shadowRoot || this.attachShadow({ mode: "open" });
    const esc = (v) => String(v ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]);
    root.innerHTML = `<style>
      :host{display:block;width:100%;max-width:760px;margin:0 auto}
      :host(.desktop){max-width:1320px}
      /* HA's own variable also carries what its Android app reports; env() alone is 0 there. */
      /* Bottom navigation like a phone app (user decision 2026-11-23): the top of the
         screen goes to the house. Fixed to the screen bottom, across this card's width
         (set from script, so HA's sidebar on a tablet stays clear). */
      .bar{position:fixed;left:var(--bar-left,0);width:var(--bar-width,100%);bottom:0;z-index:5;display:grid;box-sizing:border-box;
        grid-template-columns:repeat(${(config.tabs || []).length || 1},1fr);gap:4px;padding:4px 8px calc(4px + var(--safe-area-inset-bottom,env(safe-area-inset-bottom,0px)));
        background:color-mix(in srgb,var(--card-background-color,#1c1c1c) 94%,transparent);backdrop-filter:blur(8px);
        border-top:1px solid var(--divider-color,#333)}
      .tab{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;min-height:48px;min-width:0;padding:0 2px;border:0;border-radius:10px;cursor:pointer;
        font:inherit;font-size:12px;font-weight:500;color:var(--secondary-text-color);background:none;transition:background .15s,color .15s}
      .tab .tl{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .tab ha-icon{--mdc-icon-size:22px}
      .tab[aria-selected="true"]{color:var(--ink-primary,var(--primary-color))}
      ${INK_CSS}
      .tab .ico{position:relative;display:inline-flex}
      .tab .dot{position:absolute;top:-1px;right:-4px;width:8px;height:8px;border-radius:50%;
        background:var(--error-color,#db4437);box-shadow:0 0 0 2px var(--card-background-color,#1c1c1c)}
      .tab .dot[hidden]{display:none}
      .page{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:8px;
        padding-bottom:calc(72px + var(--safe-area-inset-bottom,env(safe-area-inset-bottom,0px)))}
      /* Desktop top pill switcher + balanced 2-column panes per tab. */
      :host(.desktop) .bar{position:static;left:auto;bottom:auto;width:fit-content;min-width:320px;margin:0 auto 16px;padding:4px;
        border-radius:999px;border:1px solid color-mix(in srgb,var(--divider-color,#444) 65%,transparent);
        background:color-mix(in srgb,var(--card-background-color,#1c1c1c) 90%,transparent);box-shadow:0 2px 10px rgba(0,0,0,.14)}
      :host(.desktop) .tab{flex-direction:row;gap:7px;min-height:38px;padding:0 22px;border-radius:999px;font-size:14px}
      :host(.desktop) .tab:hover{color:var(--primary-text-color)}
      :host(.desktop) .tab ha-icon{--mdc-icon-size:18px}
      :host(.desktop) .tab[aria-selected="true"]{background:color-mix(in srgb,var(--primary-color,#03a9f4) 16%,transparent);font-weight:600}
      :host(.desktop) .page{padding-bottom:16px}
      :host(.desktop) .page.split-2-1{display:grid;grid-template-columns:minmax(0,2fr) minmax(0,1fr);gap:16px;align-items:start}
      :host(.desktop) .page.split-1-1{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px;align-items:start}
      :host(.desktop) .page.single{max-width:760px;margin:0 auto}
      :host(.desktop) .col{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:8px;align-content:start;min-width:0}
      .bar[hidden]{display:none}
      .cell{grid-column:span 12;min-width:0} .cell[hidden]{display:none}
      .cell.half{grid-column:span 6}
    </style>
    <div class="bar" role="tablist">${(config.tabs || []).map((tab, i) => `<button class="tab" role="tab" data-i="${i}"
      aria-selected="${i === this.index}"><span class="ico"><ha-icon icon="${esc(tab.icon)}"></ha-icon><span class="dot" hidden></span></span><span class="tl">${esc(tab.title)}</span></button>`).join("")}</div>
    <div class="page" id="page" role="tabpanel"></div>`;
    root.querySelectorAll(".tab").forEach((b) => b.addEventListener("click", () => this.show(Number(b.dataset.i))));
    // A single page needs no navigation.
    root.querySelector(".bar").hidden = (config.tabs || []).length < 2;
    if (root.querySelector(".bar").hidden) root.getElementById("page").style.paddingBottom = "0";
  }

  // The fixed bar spans the page column, not HA's sidebar.
  place() {
    const rect = this.getBoundingClientRect();
    if (!rect.width) return;
    this.style.setProperty("--bar-left", `${rect.left}px`);
    this.style.setProperty("--bar-width", `${rect.width}px`);
  }

  connectedCallback() {
    this.resizer = this.resizer || new ResizeObserver(() => this.place());
    this.resizer.observe(this);
    this.onResize = this.onResize || (() => this.place());
    window.addEventListener("resize", this.onResize);
    this.place();
  }

  disconnectedCallback() {
    this.resizer?.disconnect();
    window.removeEventListener("resize", this.onResize);
  }

  async build() {
    const helpers = await window.loadCardHelpers();
    // A card asking to be rebuilt (its type loaded late) is replaced in place, and
    // the new one can ask again.
    const make = (card) => {
      const el = helpers.createCardElement(card);
      el.addEventListener("ll-rebuild", (e) => {
        e.stopPropagation();
        const fresh = make(card);
        fresh.hass = this._hass;
        el.replaceWith(fresh);
      });
      return el;
    };
    this.pages = (this.config.tabs || []).map((tab) => tab.cards.map((card) => {
      const { tab_col: tabCol, ...cleanCard } = card;
      const cell = document.createElement("div");
      cell.className = Number(cleanCard.grid_options?.columns) === 6 ? "cell half" : "cell";
      cell.append(make(cleanCard));
      return { cell, card: cleanCard, tabCol };
    }));
    this.show(this.index);
  }

  set hass(hass) {
    this._hass = hass;
    inkTheme(this, hass);
    if (!this.started) {
      this.started = true;
      this.build();
      this.dots();
      return;
    }
    // Only the page on screen gets updates; the others catch up when shown.
    for (const p of this.pages?.[this.index] || []) this.update(p);
    this.dots();
  }

  // One "state" condition, as HA's sections apply them on the web.
  holds(c) {
    if (c.condition !== "state") return true;
    const v = this._hass?.states[c.entity]?.state;
    return c.state !== undefined ? [].concat(c.state).includes(v) : ![].concat(c.state_not).includes(v);
  }

  // A page whose button has a dot (a current alarm on the maintenance page) shows it while
  // its condition holds.
  dots() {
    (this.config.tabs || []).forEach((tab, i) => {
      const dot = this.shadowRoot?.querySelector(`.tab[data-i="${i}"] .dot`);
      if (dot) dot.hidden = !(tab.dot && this._hass?.states[tab.dot.entity] && this.holds(tab.dot));
    });
  }

  update({ cell, card }) {
    cell.firstElementChild.hass = this._hass;
    cell.hidden = Boolean(cell.firstElementChild.hidden) || !(card.visibility || []).every((c) => this.holds(c));
  }

  show(index) {
    this.index = index;
    try { localStorage.setItem(this.memoryKey, String(index)); } catch (e) { /* no storage */ }
    this.shadowRoot.querySelectorAll(".tab").forEach((b) => b.setAttribute("aria-selected", String(Number(b.dataset.i) === index)));
    if (!this.pages) return;
    const page = this.pages[index] || [];
    for (const p of page) this.update(p);
    const pageEl = this.shadowRoot.getElementById("page");
    const tab = (this.config.tabs || [])[index] || {};
    const right = page.filter((p) => p.tabCol === 1);
    if (this.config.desktop && tab.split && right.length) {
      const left = page.filter((p) => p.tabCol !== 1);
      pageEl.className = `page ${tab.split === "2+1" ? "split-2-1" : "split-1-1"}`;
      const colA = document.createElement("div"); colA.className = "col"; colA.append(...left.map((p) => p.cell));
      const colB = document.createElement("div"); colB.className = "col"; colB.append(...right.map((p) => p.cell));
      pageEl.replaceChildren(colA, colB);
    } else {
      pageEl.className = this.config.desktop ? "page single" : "page";
      pageEl.replaceChildren(...page.map((p) => p.cell));
    }
    window.scrollTo?.({ top: 0 });
  }

  getCardSize() { return 12; }
  getGridOptions() { return { columns: "full" }; }
}

// A few rows that open another page of Home Assistant (in place of big buttons).
class EnergyLibLinksCard extends HTMLElement {
  setConfig(config) {
    this.config = config;
    const root = this.shadowRoot || this.attachShadow({ mode: "open" });
    const esc = (v) => String(v ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]);
    root.innerHTML = `<style>
      :host{display:block} ha-card{padding:4px 0}
      a{display:flex;align-items:center;gap:12px;padding:10px 16px;color:var(--primary-text-color);text-decoration:none;font-size:14px}
      a:hover{background:color-mix(in srgb,var(--primary-text-color) 6%,transparent)}
      a ha-icon{color:var(--secondary-text-color)} a span{flex:1} a .go{--mdc-icon-size:18px}
      a small{color:var(--secondary-text-color);font-size:13px} a[hidden]{display:none}
    </style><ha-card>${(config.links || []).map((l, i) => `<a href="${esc(l.path || "#")}" data-i="${i}"><ha-icon icon="${esc(l.icon)}"></ha-icon>`
      + `<span>${esc(l.name)}</span><small id="detail-${i}"></small><ha-icon class="go" icon="mdi:chevron-right"></ha-icon></a>`).join("")}</ha-card>`;
    root.querySelectorAll?.("a").forEach((a) => a.addEventListener("click", (e) => {
      e.preventDefault();
      const row = config.links[Number(a.dataset.i)];
      if (row?.sheet) { this.openSheet(row); return; }
      // HA 2026.12 back buttons check history.state?.from to call history.back() instead of replacing with /config.
      history.pushState({ from: `${location.pathname}${location.search}` }, "", a.getAttribute("href"));
      window.dispatchEvent(new CustomEvent("location-changed", { detail: { replace: false } }));
    }));
  }
  // A row with "sheet" opens its card over the page (12-04): the alarm records.
  openSheet(row) {
    const body = document.createElement("energylib-alarms");
    body.setConfig({ entity: row.entity, embedded: true });
    this.sheet = EnergyLibSheet.open({ title: row.name, icon: row.icon, body, owner: this });
    this.sheet.hass = this._hass;
  }
  set hass(hass) {
    this._hass = hass;
    if (this.sheet) this.sheet.hass = hass;
    const t = translate(hass, "dashboard");
    (this.config?.links || []).forEach((row, i) => {
      if (row.sheet !== "alarms") return;
      const rowEl = this.shadowRoot.querySelector?.(`a[data-i="${i}"]`);
      if (rowEl && row.only_normal) rowEl.hidden = hass.states[row.entity]?.state !== "normal";
      const n = (hass.states[row.entity]?.attributes?.history || []).length;
      const el = this.shadowRoot.getElementById?.(`detail-${i}`);
      if (el) el.textContent = (t.recordCount || "{n}").replace("{n}", n);
    });
  }
  getCardSize() { return (this.config?.links || []).length; }
  getGridOptions() { return { columns: 12 }; }
}

// One everyday operation card. Native entities remain available for automation;
// users do not need to assemble them or visit the entity registry.
const DISPATCH_PRESETS = [30, 60, 90, 120];

class EnergyLibDispatchCard extends HTMLElement {
  setConfig(config) {
    this.config = config;
    this.direction = "charge";
    this.queue = Promise.resolve();
    this.root = this.shadowRoot || this.attachShadow({ mode: "open" });
    this.root.innerHTML = `
      <style>
        :host{display:block}ha-card{padding:20px;color:var(--primary-text-color)}
        h3{margin:0 0 16px;font-size:20px}p{margin:10px 0;color:var(--secondary-text-color);line-height:1.5}
        .fields,.actions{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:16px}
        .direction{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-bottom:16px}
        button,input{font:inherit;box-sizing:border-box;border-radius:10px;min-height:48px}
        button{cursor:pointer;border:1px solid var(--divider-color);background:var(--secondary-background-color);color:var(--primary-text-color);padding:10px 14px}
        button[aria-pressed="true"]{background:var(--primary-color);color:var(--text-primary-color,#fff);border-color:var(--primary-color)}
        button:disabled{opacity:.45;cursor:default}label{font-size:14px;display:block}
        .input{display:flex;align-items:center;gap:8px;margin-top:8px}input{width:100%;min-width:0;border:1px solid var(--divider-color);background:var(--card-background-color);color:var(--primary-text-color);padding:10px}
        input:disabled{opacity:.5;cursor:default}
        .unit{min-width:32px;color:var(--secondary-text-color)}
        .actions{grid-template-columns:1fr;margin-bottom:0}.actions.running{grid-template-columns:1fr 1fr}
        #start{background:var(--primary-color);color:var(--text-primary-color,#fff);border:0;font-weight:600}
        #stop{color:var(--error-color,#d32f2f);border-color:var(--error-color,#d32f2f);font-weight:600}
        .result{border-radius:10px;padding:14px;background:var(--secondary-background-color);margin-bottom:16px;line-height:1.7}
        #remaining{font-size:24px;font-weight:600;font-variant-numeric:tabular-nums}
        #error{color:var(--error-color,#d32f2f)}small{color:var(--secondary-text-color)}
        .access{display:flex;align-items:center;justify-content:space-between;gap:12px}
        #access{display:inline-flex;align-items:center;gap:8px;min-height:32px;padding:4px 12px 4px 4px;border-radius:16px;flex:none}
        #access::before{content:"";width:24px;height:24px;border-radius:50%;background:var(--disabled-color,#888)}
        #access[aria-checked="true"]{background:color-mix(in srgb,var(--primary-color) 18%,var(--secondary-background-color));border-color:var(--primary-color)}
        #access[aria-checked="true"]::before{background:var(--primary-color)}
        .presets{display:flex;gap:6px;margin-top:8px;flex-wrap:wrap}
        .presets button{min-height:32px;padding:4px 10px;font-size:13px;border-radius:16px}
        :host(.embedded) ha-card{background:none;border:0;box-shadow:none;padding:8px 20px 20px}
        :host(.embedded) h3{display:none}
        [hidden]{display:none!important}
      </style>
      <ha-card>
        <h3 id="title"></h3>
        <div class="access"><span id="access-label"></span> <button id="access" type="button" role="switch" aria-checked="false"></button></div>
        <p id="access-note"></p>
        <div id="operation" hidden>
        <div class="direction" role="group" id="direction">
          <button id="charge" type="button" aria-pressed="true"></button>
          <button id="discharge" type="button" aria-pressed="false"></button>
          <button id="hold" type="button" aria-pressed="false"></button>
        </div>
        <div class="fields">
          <label><span id="power-label"></span><div class="input"><input id="power" type="number" min="0" step="0.1" inputmode="decimal" required><span class="unit">kW</span></div></label>
          <label><span id="duration-label"></span><div class="input"><input id="duration" type="number" min="1" max="1440" step="1" inputmode="numeric" required><span class="unit" id="minutes"></span></div>
            <div class="presets" id="presets">${DISPATCH_PRESETS.map((m) => `<button type="button" id="preset-${m}" aria-pressed="false"></button>`).join("")}</div></label>
        </div>
        <div class="result" aria-live="polite"><strong id="status"></strong><div id="remaining"></div><div id="target"></div><div id="actual"></div><small id="end"></small></div>
        <p id="note"></p><p id="warning" role="status"></p><button id="leave-tou" type="button" hidden></button><p id="error" role="alert" hidden></p>
        <div class="actions" id="actions"><button id="start" type="button"></button><button id="stop" type="button" hidden></button></div>
        </div>
        <p id="access-error" role="alert" hidden></p>
      </ha-card>`;
    this.el = (id) => this.root.getElementById(id);
    ["charge", "discharge", "hold"].forEach((direction) => {
      this.el(direction).onclick = () => {
        if (direction === "hold" && this.direction !== "hold") {
          const cur = this.el("power").value;
          if (cur && Number(cur) !== 0) this.savedPower = cur;
          this.el("power").value = "0";
        } else if (direction !== "hold" && this.direction === "hold" && this.savedPower) {
          this.el("power").value = this.savedPower;
        }
        this.direction = direction;
        this.el("error").hidden = true;
        this.render();
      };
    });
    this.classList?.toggle("embedded", Boolean(config.embedded));
    // Common durations in one tap (12-04); any other is typed in minutes.
    DISPATCH_PRESETS.forEach((m) => {
      this.el(`preset-${m}`).onclick = () => { this.el("duration").value = String(m); this.el("duration").oninput(); };
    });
    ["power", "duration"].forEach((id) => {
      this.el(id).oninput = () => {
        this.dirty = true;
        clearTimeout(this.saveTimer);
        this.saveTimer = setTimeout(() => this.saveOnly(), 600);
        this.render();
      };
    });
    this.el("start").onclick = () => this.start();
    this.el("stop").onclick = () => this.stop();
    this.el("leave-tou").onclick = () => this.leaveTou();
    this.el("access").onclick = () => this.toggleAccess();
  }
  set hass(hass) { this._hass = hass; this.render(); }
  connectedCallback() { if (!this.timer) this.timer = setInterval(() => { if (onScreen(this)) this.render(); }, 1000); }
  disconnectedCallback() { clearInterval(this.timer); clearTimeout(this.saveTimer); this.timer = null; }
  getCardSize() { return 6; }
  get texts() {
    return translate(this._hass, "dispatch");
  }
  snapshot(allowZero = false) {
    const hold = this.direction === "hold";
    const power = hold ? 0 : Number(this.el("power").value), minutes = Number(this.el("duration").value);
    const limit = Number(this.settings.max_power_kw);
    if (!Number.isFinite(power) || !Number.isFinite(minutes) || power < 0 || (!hold && !allowZero && power === 0) || !Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw new Error(this.texts.invalid);
    if (!Number.isFinite(limit) || limit <= 0 || power > limit) throw new Error(`${this.texts.powerLimit}${Number.isFinite(limit) ? ` (${limit} kW)` : ""}`);
    return { power, minutes, direction: this.direction };
  }
  async saveValues(snapshot) {
    await this._hass.callService("energylib", "set_remote_parameters", {
      device_id: this.config.device_id, power_kw: snapshot.power, duration_minutes: snapshot.minutes,
    });
  }
  get settings() {
    const states = this._hass.states;
    return states[this.config.status_entity]?.attributes.settings || {
      power_kw: states[this.config.power_entity]?.state,
      duration_minutes: states[this.config.duration_entity]?.state,
      max_power_kw: states[this.config.power_entity]?.attributes.max,
    };
  }
  showError(error, id = "error") {
    this.shownError = error;
    this.el(id).textContent = error.message || String(error); this.el(id).hidden = false;
    errorText(this._hass, error).then((text) => { if (this.shownError === error) this.el(id).textContent = text; });
  }
  saveOnly() {
    if (this.busy || !this.accessEnabled) return;
    let snapshot;
    try { snapshot = this.snapshot(true); } catch (error) { this.showError(error); return; }
    this.queue = this.queue.catch(() => {}).then(() => this.saveValues(snapshot)).catch((error) => this.showError(error));
  }
  async start() {
    if (this.busy || this.controlsDisabled || !this.accessEnabled || this._hass.states[this.config.status_entity]?.attributes.entities_ready === false) return;
    let snapshot;
    try { snapshot = this.snapshot(); } catch (error) { this.showError(error); return; }
    clearTimeout(this.saveTimer); this.busy = true; this.el("error").hidden = true; this.render();
    try {
      this.queue = this.queue.catch(() => {}).then(async () => {
        await this.saveValues(snapshot);
        // Explicit signed power/duration make this click independent of another
        // client's later draft edits. The backend still gates/serializes/readbacks.
        await this._hass.callService("energylib", "set_battery_power", {
          device_id: this.config.device_id,
          power_kw: snapshot.direction === "hold" ? 0 : snapshot.direction === "charge" ? -snapshot.power : snapshot.power,
          duration: snapshot.minutes * 60,
        });
      });
      await this.queue;
    } catch (error) { this.showError(error); }
    finally { this.busy = false; this.render(); }
  }
  async stop() {
    if (this.busy) return;
    clearTimeout(this.saveTimer); this.busy = true; this.el("error").hidden = true; this.render();
    try {
      this.queue = this.queue.catch(() => {}).then(() => this._hass.callService("energylib", "stop_battery_power", { device_id: this.config.device_id }));
      await this.queue;
    } catch (error) { this.showError(error); }
    finally { this.busy = false; this.render(); }
  }
  async leaveTou() {
    if (this.busy || !this.accessEnabled || !this.config.ems_entity) return;
    this.busy = true; this.el("error").hidden = true; this.render();
    try {
      await this._hass.callService("energylib", "set_ems_mode", { device_id: this.config.device_id, mode: "self_consumption" });
    } catch (error) { this.showError(error); }
    finally { this.busy = false; this.render(); }
  }
  get accessState() {
    const value = this._hass?.states[this.config.status_entity]?.attributes.remote_access_enabled;
    return typeof value === "boolean" ? value : null;
  }
  get accessEnabled() { return this.accessState === true; }
  get controlsDisabled() {
    return this._hass?.states[this.config.control_status_entity]?.attributes.control_access_enabled === false;
  }
  async toggleAccess() {
    if (this.busy || this.controlsDisabled || this.accessState === null) return;
    this.busy = true; clearTimeout(this.saveTimer); this.el("access-error").hidden = true; this.render();
    try {
      await this.queue.catch(() => {});
      await this._hass.callService("energylib", "set_remote_access", { device_id: this.config.device_id, enabled: !this.accessEnabled });
    } catch (error) {
      this.showError(error, "access-error");
    } finally { this.busy = false; this.render(); }
  }
  render() {
    if (!this.config || !this._hass || !this.root) return;
    const t = this.texts, states = this._hass.states;
    const state = states[this.config.status_entity], attrs = state?.attributes || {};
    const status = state?.state || "unknown";
    const accessKnown = this.accessState !== null && state && !["unknown", "unavailable"].includes(state.state);
    const syncing = this.accessEnabled && attrs.entities_ready === false;
    this.el("operation").hidden = this.controlsDisabled || !this.accessEnabled;
    this.el("access-label").textContent = t.access;
    this.el("access").textContent = this.busy ? t.busy : this.accessEnabled ? t.disable : t.enable;
    this.el("access").setAttribute("aria-checked", String(this.accessEnabled));
    this.el("access").setAttribute("aria-label", t.access);
    this.el("access").disabled = this.busy || this.controlsDisabled || !accessKnown;
    this.el("access-note").textContent = this.controlsDisabled ? t.controlsOff : !accessKnown ? t.unavailable : syncing ? t.syncing : this.accessEnabled ? t.onNote : t.offNote;
    const running = ["charging", "discharging", "holding"].includes(status);
    const stoppable = running || status === "unconfirmed";
    const settings = this.settings;
    const available = state && !["unknown", "unavailable"].includes(state.state)
      && [settings.power_kw, settings.duration_minutes, settings.max_power_kw].every((v) => v !== undefined && v !== null && v !== "" && Number.isFinite(Number(v)));
    if (!this.initialized && available) {
      if (status === "holding") this.direction = "hold";
      else if (status === "discharging") this.direction = "discharge";
      this.el("power").value = this.direction === "hold" ? "0" : settings.power_kw;
      this.el("duration").value = settings.duration_minutes; this.initialized = true;
    }
    this.el("power").max = settings.max_power_kw ?? "";
    this.el("power").disabled = this.direction === "hold";
    if (this.direction === "hold") this.el("power").value = "0";
    const text = (id, value) => { this.el(id).textContent = value; };
    text("title", t.title); text("charge", t.charge); text("discharge", t.discharge); text("hold", t.hold);
    this.el("direction").setAttribute("aria-label", t.title);
    this.el("charge").setAttribute("aria-pressed", String(this.direction === "charge"));
    this.el("discharge").setAttribute("aria-pressed", String(this.direction === "discharge"));
    this.el("hold").setAttribute("aria-pressed", String(this.direction === "hold"));
    text("power-label", t.power); text("duration-label", t.duration); text("minutes", t.minutes);
    DISPATCH_PRESETS.forEach((m) => {
      const b = this.el(`preset-${m}`);
      b.textContent = `${m} ${t.minutes}`;
      b.setAttribute("aria-pressed", String(Number(this.el("duration").value) === m));
    });
    this.el("power").setAttribute("aria-label", `${t.power} kW`); this.el("duration").setAttribute("aria-label", `${t.duration} ${t.minutes}`);
    text("status", t[status] || t.unknown);
    text("note", running ? t.runningNote : t.note);
    const tou = states[this.config.work_mode_entity]?.state === "time_of_use";
    text("warning", !available ? t.unavailable : tou ? t.tou : "");
    this.el("leave-tou").hidden = !tou || !this.config.ems_entity;
    this.el("leave-tou").disabled = this.busy; text("leave-tou", t.leaveTou);
    let valid = false; try { this.snapshot(); valid = true; } catch { /* inline constraints; no command */ }
    this.el("start").disabled = this.busy || this.controlsDisabled || !this.accessEnabled || syncing || !available || !valid || tou;
    text("start", this.busy ? t.busy : running ? t.update : this.direction === "hold" ? t.startHold : this.direction === "charge" ? t.startCharge : t.startDischarge);
    this.el("stop").disabled = this.busy; this.el("stop").hidden = !stoppable; text("stop", t.stop);
    this.el("actions").classList.toggle("running", stoppable);
    const formatPower = (value) => typeof value === "number" && Number.isFinite(value) ? `${Math.abs(value).toFixed(2)} kW` : "—";
    const targetKind = attrs.target_power_kw < 0 ? "charge" : attrs.target_power_kw > 0 ? "discharge" : "hold";
    text("target", attrs.target_power_kw == null ? "" : `${t.target}: ${t[targetKind]} ${formatPower(attrs.target_power_kw)}`);
    const actual = batteryPowerKw(this._hass, this.config.status_entity);
    const actualDirection = actual < 0 ? t.charge : actual > 0 ? t.discharge : "";
    text("actual", `${t.actual}: ${actualDirection} ${formatPower(actual)}`);
    const end = attrs.end_time ? Date.parse(attrs.end_time) : NaN;
    const remaining = Number.isFinite(end) ? Math.max(0, Math.ceil((end - Date.now()) / 1000)) : 0;
    text("remaining", running && Number.isFinite(end) ? remaining ? `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, "0")}` : t.pending : "");
    text("end", `${t.until}: ${Number.isFinite(end) && stoppable ? new Date(end).toLocaleString() : stoppable ? t.noEnd : ["idle", "stopped", "completed"].includes(status) ? t.noTask : t.unknown}`);
  }
}

// Editable numeric stepper feature for HA native tile cards: keeps the exact
// look of ha-control-number-buttons (- value +) while letting the user click
// the center value to type an exact number directly.
class EnergyLibNumberInputFeature extends HTMLElement {
  setConfig(config) {
    this._config = config || {};
    this._editing = false;
    if (this.shadowRoot) return;
    const root = this.attachShadow({ mode: "open" });
    root.innerHTML = `<style>
      :host { display: block; width: 100%; }
      .bar {
        display: flex; align-items: center; width: 100%; box-sizing: border-box;
        height: var(--feature-height, 42px); border-radius: var(--feature-border-radius, 12px);
        background: color-mix(in srgb, var(--secondary-text-color) 14%, transparent);
        border: 1px solid transparent; overflow: hidden;
        transition: border-color .15s ease, background .15s ease;
      }
      .bar:focus-within {
        border-color: var(--primary-color, #03a9f4);
        background: color-mix(in srgb, var(--secondary-text-color) 20%, transparent);
      }
      .bar.disabled { opacity: .45; pointer-events: none; }
      button.step {
        flex: 0 0 42px; height: 100%; border: 0; background: none; padding: 0;
        color: var(--primary-text-color); font: inherit; font-size: 20px; line-height: 1;
        cursor: pointer; display: flex; align-items: center; justify-content: center;
        user-select: none; transition: background .12s ease;
      }
      button.step:hover:not(:disabled) {
        background: color-mix(in srgb, var(--primary-text-color) 10%, transparent);
      }
      button.step:disabled { opacity: .3; cursor: default; }
      .mid {
        flex: 1 1 0; min-width: 0; height: 100%; padding: 0 4px; cursor: text;
        display: flex; align-items: center; justify-content: center; gap: 3px;
      }
      input {
        border: 0; outline: none; background: transparent; padding: 0; margin: 0;
        color: var(--primary-text-color); font: inherit; font-size: 14px; font-weight: 500;
        text-align: right; font-variant-numeric: tabular-nums; min-width: 2.4ch; max-width: 100%;
      }
      .mid.no-unit input { text-align: center; }
      .mid.zero input { color: var(--secondary-text-color); font-size: 13px; }
      .unit { font-size: 13px; color: var(--secondary-text-color); user-select: none; white-space: nowrap; }
    </style>
    <div class="bar" id="bar">
      <button type="button" class="step" id="dec" aria-label="-">−</button>
      <div class="mid" id="mid">
        <input id="val" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" />
        <span class="unit" id="unit"></span>
      </div>
      <button type="button" class="step" id="inc" aria-label="+">+</button>
    </div>`;
    const bar = root.getElementById("bar");
    const inp = root.getElementById("val");
    const stop = (e) => e.stopPropagation();
    bar.addEventListener("click", stop);
    bar.addEventListener("pointerdown", stop);
    root.getElementById("dec").addEventListener("click", () => this._nudge(-1));
    root.getElementById("inc").addEventListener("click", () => this._nudge(1));
    root.getElementById("mid").addEventListener("click", (e) => {
      if (e.target !== inp) { inp.focus(); inp.select(); }
    });
    inp.addEventListener("focus", () => {
      this._editing = true;
      const { obj } = this._entity();
      if (this._config?.zero_label && obj) {
        const m = this._meta(obj);
        if (m.cur === 0) {
          root.getElementById("mid").classList.remove("zero", "no-unit");
          const unitEl = root.getElementById("unit");
          if (unitEl) unitEl.hidden = !m.unit;
          inp.value = "0";
          this._resizeInput();
        }
      }
      inp.select();
    });
    inp.addEventListener("input", () => this._resizeInput());
    inp.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") { e.preventDefault(); this._commit(); inp.blur(); }
      else if (e.key === "Escape") { e.preventDefault(); this._editing = false; this._render(); inp.blur(); }
      else if (e.key === "ArrowUp") { e.preventDefault(); this._nudge(1); }
      else if (e.key === "ArrowDown") { e.preventDefault(); this._nudge(-1); }
    });
    inp.addEventListener("blur", () => {
      if (this._editing) this._commit();
    });
  }

  set hass(hass) { this._hass = hass; this._render(); }
  set context(ctx) { this._context = ctx; this._render(); }
  set stateObj(obj) { this._stateObj = obj; this._render(); }

  _entity() {
    const id = this._context?.entity_id || this._stateObj?.entity_id || this._config?.entity;
    const obj = (id && this._hass?.states?.[id]) || this._stateObj || null;
    return { id, obj };
  }

  _meta(obj) {
    const a = obj?.attributes || {};
    const step = Number(a.step) > 0 ? Number(a.step) : 1;
    const stepStr = String(step);
    const decimals = stepStr.includes(".") ? stepStr.split(".")[1].length : 0;
    const min = Number.isFinite(Number(a.min)) ? Number(a.min) : -Infinity;
    const max = Number.isFinite(Number(a.max)) ? Number(a.max) : Infinity;
    const cur = Number(obj?.state);
    return { step, decimals, min, max, cur, unit: a.unit_of_measurement || "" };
  }

  _fmt(val, decimals) {
    if (!Number.isFinite(val)) return "";
    return decimals > 0 ? Number(val.toFixed(decimals)).toString() : String(Math.round(val));
  }

  _clamp(val, { min, max, decimals }) {
    const clamped = Math.min(max, Math.max(min, val));
    const factor = 10 ** decimals;
    return Math.round(clamped * factor) / factor;
  }

  _resizeInput() {
    const inp = this.shadowRoot?.getElementById("val");
    if (!inp) return;
    const cols = [...inp.value].reduce((n, ch) => n + (/[^\x00-\xff]/.test(ch) ? 2 : 1), 0);
    inp.style.width = `${Math.max(2.4, cols + 0.6)}ch`;
  }

  _write(value) {
    const { id, obj } = this._entity();
    if (!id || !obj || !this._hass?.callService) return;
    const m = this._meta(obj);
    const next = this._clamp(value, m);
    if (!Number.isFinite(next)) return;
    const domain = id.split(".")[0];
    this._hass.callService(domain, "set_value", { entity_id: id, value: next });
  }

  _nudge(dir) {
    const { obj } = this._entity();
    if (!obj) return;
    const m = this._meta(obj);
    if (!Number.isFinite(m.cur)) return;
    this._editing = false;
    const next = this._clamp(m.cur + dir * m.step, m);
    const root = this.shadowRoot;
    const inp = root?.getElementById("val");
    const mid = root?.getElementById("mid");
    const unitEl = root?.getElementById("unit");
    const showZero = Boolean(this._config?.zero_label && next === 0);
    if (unitEl) unitEl.hidden = !m.unit || showZero;
    if (mid) {
      mid.classList.toggle("no-unit", !m.unit || showZero);
      mid.classList.toggle("zero", showZero);
    }
    if (inp) {
      inp.value = showZero ? this._config.zero_label : this._fmt(next, m.decimals);
      this._resizeInput();
    }
    if (next !== m.cur) this._write(next);
  }

  _commit() {
    this._editing = false;
    const { obj } = this._entity();
    const inp = this.shadowRoot?.getElementById("val");
    if (!obj || !inp) return;
    const raw = inp.value.trim().replace(",", ".");
    const m = this._meta(obj);
    const parsed = raw ? Number(raw) : NaN;
    if (!Number.isFinite(parsed)) { this._render(); return; }
    const next = this._clamp(parsed, m);
    if (next !== m.cur) {
      inp.value = this._config?.zero_label && next === 0 ? this._config.zero_label : this._fmt(next, m.decimals);
      this._resizeInput();
      this._write(next);
    } else {
      this._render();
    }
  }

  _render() {
    const root = this.shadowRoot;
    if (!root) return;
    const { obj } = this._entity();
    const bar = root.getElementById("bar");
    const mid = root.getElementById("mid");
    const inp = root.getElementById("val");
    const unitEl = root.getElementById("unit");
    const dec = root.getElementById("dec");
    const inc = root.getElementById("inc");
    const unavailable = !obj || ["unavailable", "unknown"].includes(obj.state);
    bar.classList.toggle("disabled", unavailable);
    const m = this._meta(obj);
    const showZero = Boolean(!unavailable && !this._editing && this._config?.zero_label && m.cur === 0);
    unitEl.textContent = m.unit;
    unitEl.hidden = !m.unit || showZero;
    mid.classList.toggle("no-unit", !m.unit || showZero);
    mid.classList.toggle("zero", showZero);
    if (!this._editing) {
      inp.value = unavailable ? "—" : showZero ? this._config.zero_label : this._fmt(m.cur, m.decimals);
      this._resizeInput();
    }
    inp.disabled = unavailable;
    dec.disabled = unavailable || (Number.isFinite(m.cur) && m.cur <= m.min);
    inc.disabled = unavailable || (Number.isFinite(m.cur) && m.cur >= m.max);
  }
}
