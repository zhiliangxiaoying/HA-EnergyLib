// The schedule card: the plan from the sensor, the early checks, and that the whole
// edited plan is written once on "Save to device" through energylib.set_tou_schedule
// (the backend still checks and reads back).
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

class Root {
  constructor() { this.html = ""; }
  set innerHTML(html) { this.html = html; }
  get innerHTML() { return this.html; }
  getElementById() { return null; }
  addEventListener() {}
}
globalThis.HTMLElement = class { attachShadow() { return this.shadowRoot = new Root(); } };
globalThis.window = globalThis;
const classes = new Map();
globalThis.customElements = { get: (key) => classes.get(key), define: (key, value) => classes.set(key, value), whenDefined: () => Promise.resolve() };
globalThis.setTimeout = () => 1; globalThis.clearTimeout = () => {};
globalThis.setInterval = () => 1; globalThis.clearInterval = () => {};
await import(pathToFileURL(process.argv[2]).href); await Promise.resolve();
await Promise.all(window.energyLibDashboard.LANGUAGES.map(window.energyLibDashboard.loadLanguage));
const Card = classes.get("energylib-tou");

// The remote target power is disabled (no state): the export limit gives the rated power.
const config = { device_id: "dev", entity: "sensor.tou", max_power_entities: ["number.remote_power", "number.export_limit"] };
const calls = [];
const hass = {
  language: "zh-Hans",
  states: {
    "sensor.tou": { state: "inactive", attributes: {
      periods: [{ type: "charge", start: "02:00", end: "05:00", power: 3 }],
      weekdays: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], outside_mode: "self_consumption",
      valid_from: "2026-01-01T00:00:00+00:00",
    } },
    "number.export_limit": { state: "2", attributes: { max: 5 } },
  },
  localize: (key) => ({ self_consumption: "自发自用", backup: "电池备电" })[key.split(".").pop()] || "",
  formatEntityState: () => "未启用",
  async callService(domain, service, data) { calls.push([domain, service, data]); },
};

// Early checks.
const plan = Card.plan(hass, config);
const p = (type, start, end, power) => ({ type, start, end, power });
assert.equal(Card.problem(plan, p("discharge", "18:00", "21:00", 2), -1, 5), null);
assert.equal(Card.problem(plan, p("charge", "23:00", "01:00", 2), -1, 5), "errTime"); // across midnight
assert.equal(Card.problem(plan, p("charge", "06:00", "06:00", 2), -1, 5), "errTime");
assert.equal(Card.problem(plan, p("charge", "06:00", "07:00", 6), -1, 5), "errPower");
assert.equal(Card.problem(plan, p("discharge", "04:00", "06:00", 2), -1, 5), "errOverlap");
assert.equal(Card.problem(plan, p("charge", "01:00", "06:00", 2), 0, 5), null); // editing itself

const card = new Card(); card.setConfig(config); card.hass = hass;
let html = card.shadowRoot.innerHTML;
const click = (data) => card.onClick({ composedPath: () => [{ dataset: data }] });
// Not in use (another EMS mode): only the title line, a tap opens the plan.
assert.match(html, /class="folded"/);
assert.match(html, /aria-expanded="false"/);
assert.doesNotMatch(html, /02:00–05:00/);
click({ action: "fold" });
html = card.shadowRoot.innerHTML;
assert.match(html, /aria-expanded="true"/);
assert.match(html, /02:00–05:00/);
assert.match(html, /\+ 添加时段/);
assert.match(html, /<option value="self_consumption" selected>自发自用/);
assert.match(html, /class="actions" hidden/); // nothing changed: no Save button

// Power above the rated 5 kW is refused on the page.
assert.equal(card.maxPower, 5);
click({ action: "add" });
Object.assign(card.form, { type: "charge", start: "06:00", end: "07:00", power: "999" });
click({ action: "ok" });
assert.match(card.shadowRoot.innerHTML, /功率要在 0～5 kW 之间/);
click({ action: "close" });

// Add a period: a mistake is explained and nothing is written.
click({ action: "add" });
Object.assign(card.form, { type: "discharge", start: "04:00", end: "06:00", power: "2" });
click({ action: "ok" });
assert.match(card.shadowRoot.innerHTML, /和已有时段重叠/);
assert.equal(calls.length, 0);
// Corrected, then more changes: still a draft, nothing written.
click({ action: "type", type: "discharge" });
Object.assign(card.form, { start: "18:00", end: "21:00", power: "2" });
click({ action: "ok" });
click({ day: "sat" }); click({ day: "sun" });
card.onInput({ type: "change", composedPath: () => [{ dataset: { outside: "" }, value: "backup" }] });
click({ action: "delete", index: "0" });
assert.equal(calls.length, 0);
html = card.shadowRoot.innerHTML;
assert.match(html, /18:00–21:00/);
assert.doesNotMatch(html, /02:00–05:00/);
assert.match(html, /保存到设备/);
assert.match(html, /撤销修改/);

// Undo: back to the device's plan.
click({ action: "cancel" });
assert.match(card.shadowRoot.innerHTML, /02:00–05:00/);
assert.match(card.shadowRoot.innerHTML, /class="actions" hidden/);

// Edit again and save: one write with the whole plan; the backend keeps the
// device's validity dates.
click({ action: "add" });
Object.assign(card.form, { type: "discharge", start: "18:00", end: "21:00", power: "2" });
click({ action: "ok" });
click({ day: "sat" }); click({ day: "sun" });
click({ action: "save" });
await card.queue;
assert.deepEqual(calls, [["energylib", "set_tou_schedule", {
  device_id: "dev",
  periods: [{ type: "charge", start: "02:00", end: "05:00", power: 3 }, { type: "discharge", start: "18:00", end: "21:00", power: 2 }],
  weekdays: ["mon", "tue", "wed", "thu", "fri"],
  outside_mode: "self_consumption",
}]]);
// The saved plan shows until the sensor reads it back.
assert.match(card.shadowRoot.innerHTML, /18:00–21:00/);
assert.match(card.shadowRoot.innerHTML, /已写入设备/);
assert.match(card.shadowRoot.innerHTML, /class="actions" hidden/);
hass.states["sensor.tou"] = { state: "inactive", attributes: { ...hass.states["sensor.tou"].attributes, periods: calls[0][2].periods, weekdays: calls[0][2].weekdays } };
card.hass = { ...hass };
assert.equal(card.saved, null);

// The device may normalise a value (2.55 kW kept as 2.6): the next report from
// the sensor replaces the saved plan, equal or not.
click({ action: "add" });
Object.assign(card.form, { type: "charge", start: "22:00", end: "23:00", power: "2.55" });
click({ action: "ok" });
click({ action: "save" });
await card.queue;
assert.match(card.shadowRoot.innerHTML, /2\.5|2\.6/);
const normalised = calls.at(-1)[2].periods.map((p) => (p.start === "22:00" ? { ...p, power: 2.6 } : p));
hass.states["sensor.tou"] = { state: "inactive", attributes: { ...hass.states["sensor.tou"].attributes, periods: normalised } };
card.hass = { ...hass, states: { ...hass.states } };
assert.equal(card.saved, null);
assert.match(card.shadowRoot.innerHTML, /2\.6 kW/);

// A failed save keeps the draft (to correct and save again), with the reason.
calls.length = 0;
hass.callService = async (domain, service, data) => { calls.push([domain, service, data]); throw new Error("Stop remote control before editing TOU"); };
card.hass = { ...hass, states: { ...hass.states } };
click({ action: "delete", index: "0" });
click({ action: "save" });
await card.queue;
assert.equal(calls.length, 1);
assert.equal(calls[0][2].periods.length, 2); // three periods, one deleted
html = card.shadowRoot.innerHTML;
assert.doesNotMatch(html, /02:00–05:00/);
assert.match(html, /msg err[^>]*>Stop remote control/);
assert.match(html, /保存到设备/);

// Manual control running: nothing can be changed, and the card says why.
hass.states["sensor.tou"] = { ...hass.states["sensor.tou"], state: "remote" };
card.draft = null; card.message = ""; card.hass = { ...hass, states: { ...hass.states } };
html = card.shadowRoot.innerHTML;
assert.match(html, /手动控制进行中/);
assert.match(html, /class="add" data-action="add" disabled/);

// A model whose periods have no power and no weekdays (Shenggerui, 3 per kind).
const plain = new Card(); plain.setConfig(config);
const plainHass = { ...hass, states: { ...hass.states, "sensor.tou": { state: "outside_period", attributes: {
  periods: [{ type: "charge", start: "01:00", end: "05:00", power: 0 }],
  weekdays: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"],
  power_supported: false, weekdays_supported: false, max_per_type: 3, cross_midnight: true,
} } } };
plain.hass = plainHass;
html = plain.shadowRoot.innerHTML;
assert.doesNotMatch(html, /kW/);
assert.doesNotMatch(html, /class="days"/);
const plainClick = (data) => plain.onClick({ composedPath: () => [{ dataset: data }] });
plainClick({ action: "add" });
assert.doesNotMatch(plain.shadowRoot.innerHTML, /data-field="power"/);
Object.assign(plain.form, { type: "charge", start: "06:00", end: "07:00" });
plainClick({ action: "ok" });
assert.equal(plain.formError, null);
assert.equal(plain.draft.periods[1].power, 0);
for (const [start, end] of [["08:00", "09:00"], ["10:00", "11:00"]]) {
  plainClick({ action: "add" }); Object.assign(plain.form, { type: "charge", start, end }); plainClick({ action: "ok" });
}
assert.equal(plain.formError, "errCount"); // a fourth charge period
assert.equal(Card.problem(plain.shown, { type: "discharge", start: "22:00", end: "06:00", power: 0 }, -1, NaN, 3, true), "errOverlap");
assert.equal(Card.problem({ periods: [] }, { type: "discharge", start: "22:00", end: "06:00", power: 0 }, -1, NaN, 3, true), null);
assert.equal(Card.problem({ periods: [] }, { type: "discharge", start: "22:00", end: "06:00", power: 0 }, -1, NaN, 3), "errTime");
assert.match(plain.shadowRoot.innerHTML, /各最多 3 段/);
// This model runs a period across midnight; it must not overlap one in the morning.
plainClick({ action: "close" });

// Mode-aware conflict hints: standby mode, grid-charge off, locked mode, battery range & dispatch entry.
const modeCardCfg = {
  device_id: "dev",
  entity: "sensor.tou",
  mode_entity: "sensor.mode",
  select_entity: "select.ems",
  grid_charge_entity: "switch.grid_charge",
  unfolded: true,
};
const modeCalls = [];
const modeHass = {
  language: "zh-Hans",
  states: {
    "sensor.tou": { state: "inactive", attributes: { periods: [{ type: "charge", start: "02:00", end: "05:00", power: 3 }], weekdays: ["mon"] } },
    "sensor.mode": { state: "self_consumption", attributes: {} },
    "select.ems": { state: "自发自用", attributes: { options: ["自发自用", "定时充放电", "电池备电"] } },
    "switch.grid_charge": { state: "off", attributes: {} },
  },
  localize: (key) => ({ self_consumption: "自发自用", time_of_use: "定时充放电", backup: "电池备电", dynamic_tariff: "动态电价" })[key.split(".").pop()] || "",
  formatEntityState: (s, v) => ({ self_consumption: "自发自用", time_of_use: "定时充放电", backup: "电池备电", dynamic_tariff: "动态电价", inactive: "未启用" })[v ?? s.state] || "",
  async callService(domain, service, data) { modeCalls.push([domain, service, data]); },
};
const hinted = new Card(); hinted.setConfig(modeCardCfg); hinted.hass = modeHass;
html = hinted.shadowRoot.innerHTML;
assert.match(html, /当前为“自发自用”模式/);
assert.match(html, /data-action="activate-tou"/);
assert.match(html, /“允许电网充电”已关闭/);
assert.match(html, /data-action="enable-grid-charge"/);

hinted.onClick({ composedPath: () => [{ dataset: { action: "activate-tou" } }] });
await hinted.queue;
assert.deepEqual(modeCalls, [["energylib", "set_ems_mode", { device_id: "dev", mode: "time_of_use" }]]);

modeCalls.length = 0;
hinted.onClick({ composedPath: () => [{ dataset: { action: "enable-grid-charge" } }] });
await hinted.queue;
assert.deepEqual(modeCalls, [["switch", "turn_on", { entity_id: "switch.grid_charge" }]]);

// Locked mode (e.g. dynamic tariff) hides quick switch button and explains pause.
modeHass.states["sensor.mode"] = { state: "dynamic_tariff", attributes: {} };
hinted.hass = { ...modeHass, states: { ...modeHass.states } };
html = hinted.shadowRoot.innerHTML;
assert.match(html, /当前由“动态电价”控制/);
assert.doesNotMatch(html, /data-action="activate-tou"/);

// Battery range card shows backup / pv_charge_priority / remote hints cleanly.
const RangeCard = classes.get("energylib-battery-range");
const rangeNodes = new Map();
const rangeRoot = {
  set innerHTML(h) {
    for (const [, id] of h.matchAll(/id="([^"]+)"/g)) {
      rangeNodes.set(id, { id, hidden: false, style: {}, textContent: "", innerHTML: "", disabled: false, attributes: {}, setAttribute(k, v) { this.attributes[k] = v; }, addEventListener() {}, classList: { classes: new Set(), toggle(c, on) { if (on) this.classes.add(c); else this.classes.delete(c); } } });
    }
  },
  getElementById(id) { return rangeNodes.get(id) || null; },
  querySelectorAll() { return []; },
};
const origAttach = globalThis.HTMLElement.prototype.attachShadow;
globalThis.HTMLElement.prototype.attachShadow = function () { return this.shadowRoot = rangeRoot; };
const rangeCard = new RangeCard();
rangeCard.setConfig({ min_entity: "number.min", backup_entity: "number.backup", soc_entity: "sensor.soc", mode_entity: "sensor.mode" });
rangeCard.hass = {
  language: "zh-Hans",
  states: {
    "number.min": { state: "10", attributes: { min: 0, max: 100 } },
    "number.backup": { state: "30", attributes: { min: 0, max: 100 } },
    "sensor.soc": { state: "60", attributes: {} },
    "sensor.mode": { state: "backup", attributes: {} },
  },
};
assert.equal(rangeNodes.get("mode-hint").hidden, false);
assert.match(rangeNodes.get("mode-hint-text").textContent, /电池备电.*10%/);
assert.equal(rangeNodes.get("daily").classList.classes.has("paused"), true);
rangeCard.hass = { ...rangeCard._hass, states: { ...rangeCard._hass.states, "sensor.mode": { state: "self_consumption", attributes: {} } } };
assert.equal(rangeNodes.get("mode-hint").hidden, true);
assert.equal(rangeNodes.get("daily").classList.classes.has("paused"), false);

// Dispatch entry warns inline when EMS mode is time_of_use.
const entryNodes = new Map();
const entryRoot = {
  set innerHTML(h) {
    for (const [, id] of h.matchAll(/id="([^"]+)"/g)) {
      entryNodes.set(id, { id, style: { setProperty() {} }, textContent: "", addEventListener() {}, classList: { classes: new Set(), toggle(c, on) { if (on) this.classes.add(c); else this.classes.delete(c); } } });
    }
  },
  getElementById(id) { return entryNodes.get(id) || null; },
};
globalThis.HTMLElement.prototype.attachShadow = function () { return this.shadowRoot = entryRoot; };
const DispatchEntry = classes.get("energylib-dispatch-entry");
const entryCard = new DispatchEntry();
entryCard.style = { setProperty() {} };
entryCard.setConfig({ device_id: "dev", status_entity: "sensor.task", work_mode_entity: "sensor.mode" });
entryCard.hass = {
  language: "zh-Hans",
  states: { "sensor.task": { state: "idle", attributes: {} }, "sensor.mode": { state: "time_of_use", attributes: {} } },
};
assert.match(entryNodes.get("line").textContent, /定时充放电/);
assert.equal(entryNodes.get("line").classList.classes.has("warn"), true);

// Detail list shows disabled strings/cells and lets admins enable them in one click.
const detailNodes = new Map();
const detailListeners = {};
const detailRoot = {
  set innerHTML(h) {
    for (const [, id] of h.matchAll(/id="([^"]+)"/g)) {
      detailNodes.set(id, { id, hidden: false, disabled: false, textContent: "", innerHTML: "", addEventListener(t, fn) { detailListeners[id] = detailListeners[id] || {}; detailListeners[id][t] = fn; }, classList: { classes: new Set(), toggle(c, on) { if (on) this.classes.add(c); else this.classes.delete(c); } } });
    }
  },
  getElementById(id) { return detailNodes.get(id) || null; },
};
globalThis.HTMLElement.prototype.attachShadow = function () { return this.shadowRoot = detailRoot; };
const DetailList = classes.get("energylib-detail-list");
const wsCalls = [];
const detailCard = new DetailList();
const detHass = {
  language: "zh-Hans",
  user: { is_admin: true },
  entities: {
    "sensor.inv_solar": { entity_id: "sensor.inv_solar", platform: "energylib", device_id: "d1", translation_key: "solar_power", name: "光伏功率" },
    "sensor.inv_pv1": { entity_id: "sensor.inv_pv1", platform: "energylib", device_id: "d1", translation_key: "pv1_power", name: "PV1 功率" },
    "sensor.inv_pv2": { entity_id: "sensor.inv_pv2", platform: "energylib", device_id: "d1", translation_key: "pv2_power", name: "PV2 功率" },
  },
  states: {
    "sensor.inv_solar": { state: "3.2", attributes: { unit_of_measurement: "kW" } },
  },
  callWS: async (msg) => { wsCalls.push(msg); return {}; },
};
const built = window.energyLibDashboard.houseDetails(detHass, { id: "d1", name: "EnergyLIB" });
assert.equal(built.solar.groups[1].rows.length, 2);
detailCard.setConfig({ groups: built.solar.groups, hint: "部分读数未启用，可在设备页打开。", device_name: "EnergyLIB", device: () => {} });
detailCard.hass = detHass;
assert.match(detailNodes.get("list").innerHTML, /data-enable="sensor\.inv_pv1"/);
assert.match(detailNodes.get("list").innerHTML, /PV2 功率/);
assert.equal(detailNodes.get("hint").hidden, false);
assert.equal(detailNodes.get("enable-all").hidden, false);
await detailCard.enableEntities(["sensor.inv_pv1", "sensor.inv_pv2"]);
assert.deepEqual(wsCalls, [
  { type: "config/entity_registry/update", entity_id: "sensor.inv_pv1", disabled_by: null },
  { type: "config/entity_registry/update", entity_id: "sensor.inv_pv2", disabled_by: null },
]);
assert.match(detailNodes.get("detail-msg").textContent, /已发送开启请求/);
detailHassLive: {
  const nextStates = { ...detHass.states, "sensor.inv_pv1": { state: "1.6", attributes: { unit_of_measurement: "kW" } } };
  detailCard.hass = { ...detHass, states: nextStates };
  assert.doesNotMatch(detailNodes.get("list").innerHTML, /data-enable="sensor\.inv_pv1"/);
}
globalThis.HTMLElement.prototype.attachShadow = origAttach;

process.stdout.write(JSON.stringify({ result: "passed" }));
