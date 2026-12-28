import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

// Minimal DOM for exercising the actual card's rendering and update path.
class Element {
  constructor() {
    this.children = [];
    this.attributes = {};
    this._classes = new Set();
    this.classList = {
      toggle: (name, force) => {
        if (force === undefined) {
          if (this._classes.has(name)) this._classes.delete(name);
          else this._classes.add(name);
        } else if (force) this._classes.add(name);
        else this._classes.delete(name);
      },
      contains: (name) => this._classes.has(name),
    };
  }
  setAttribute(key, value) { this.attributes[key] = String(value); }
  toggleAttribute(key, enabled) {
    if (enabled) this.attributes[key] = "";
    else delete this.attributes[key];
  }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren() { this.children = []; }
}
const defined = new Map();
globalThis.HTMLElement = class {
  attachShadow() {
    const elements = new Map();
    const get = (key) => {
      if (!elements.has(key)) elements.set(key, new Element());
      return elements.get(key);
    };
    this.shadowRoot = {
      innerHTML: "",
      querySelector: get,
      getElementById: (id) => get(`#${id}`),
      querySelectorAll: () => [],
    };
    return this.shadowRoot;
  }
};
globalThis.window = globalThis;
globalThis.document = { createElementNS: () => new Element() };
globalThis.customElements = {
  get: (name) => defined.get(name),
  define: (name, cls) => defined.set(name, cls),
  whenDefined: () => Promise.resolve(),
};
await import(pathToFileURL(process.argv[2]).href);
await window.energyLibDashboard.loadLanguage("zh-Hans");
await Promise.resolve();
const { sankeyModel, buildView, translate } = window.energyLibDashboard;
const config = {
  solar_entity: "sensor.pv", battery_entity: "sensor.bat",
  grid_entity: "sensor.grid", load_entity: "sensor.load",
  running_entity: "sensor.run", alarm_entity: "sensor.alarm",
};
const state = (value) => ({ state: String(value), attributes: { unit_of_measurement: "kW" } });
const hass = (solar, battery, grid, load) => ({ language: "zh-Hans", states: {
  "sensor.pv": state(solar), "sensor.bat": state(battery),
  "sensor.grid": state(grid), "sensor.load": state(load),
} });
const values = (nodes) => Object.fromEntries(nodes.map((node) => [node.key, node.value]));
let model = sankeyModel(hass(3, -2, 0, 1), config);
assert.deepEqual(values(model.sources), { solar: 3000 });
assert.deepEqual(values(model.sinks), { load: 1000, charging: 2000 });
model = sankeyModel(hass(0, 1, 2, 3), config);
assert.deepEqual(values(model.sources), { discharging: 1000, importing: 2000 });
model = sankeyModel(hass(3, 0, -2, 1), config);
assert.deepEqual(values(model.sinks), { load: 1000, exporting: 2000 });
model = sankeyModel(hass(0, -2, 3, 1), config);
assert.deepEqual(values(model.sources), { importing: 3000 });
assert.deepEqual(values(model.sinks), { load: 1000, charging: 2000 });
for (const [solar, load, side] of [[2, 1, "sinks"], [1, 2, "sources"]]) {
  model = sankeyModel(hass(solar, 0, 0, load), config);
  assert.equal(values(model[side]).difference, 1000);
  assert.equal(model.sources.reduce((s, n) => s + n.value, 0), model.sinks.reduce((s, n) => s + n.value, 0));
}
// Readings that add up are no "difference", also when a few watts of one are left out.
for (const [battery, grid, load] of [[0.84, 0.02, 0.86], [0.5, 0.025, 0.525]]) {
  model = sankeyModel(hass(0, battery, grid, load), config);
  assert.equal(model.difference, 0);
  assert.deepEqual([model.sources, model.sinks].map((nodes) => nodes.map((n) => n.key)), [["discharging"], ["load"]]);
  assert.ok(Math.abs(model.total - load * 1000) < 1e-6); // the larger side: nothing drawn past the bus
}
// 80 W that the device does not account for still show.
assert.equal(Math.round(values(sankeyModel(hass(0, 0.5, 0, 0.58), config).sources).difference), 80);
// Only flows under the tolerance on one side: nothing to split.
assert.equal(sankeyModel(hass(0.02, 0, 0.02, 0.04), config).total, 0);
for (const invalid of ["unknown", "unavailable", "", "NaN"]) {
  assert.equal(sankeyModel(hass(invalid, 0, 0, 0), config).ready, false);
}
assert.equal(sankeyModel(hass(0, 0, 0, -0.1), config).reason, "invalid");
assert.equal(sankeyModel(hass(-1, 0, 0, 0), config).reason, "invalid");
assert.equal(sankeyModel(hass(0, 0, 0, 0), config).total, 0);
const offline = hass(1, 0, 2, 1);
offline.states["sensor.run"] = { state: "off_grid" };
assert.equal(sankeyModel(offline, config).sources.some((n) => n.key === "importing"), false);

const Card = defined.get("energylib-sankey");
assert.ok(Card);
const card = new Card();
card.setConfig(config);
card.hass = hass(3, -2, 0, 1);
const svg = card.shadowRoot.querySelector("svg");
assert.match(svg.attributes["aria-label"], /电池充电/);
assert.equal(svg.children.filter((n) => n.attributes["fill-opacity"]).length, 3);
assert.ok(!JSON.stringify(svg.children).includes("NaN"));
card.hass = hass("unavailable", 0, 0, 0);
assert.equal(svg.children.length, 0, "failed reads must clear the previous ribbons");
assert.ok("hidden" in svg.attributes);
card.hass = { ...hass(0, 1, 2, 3), language: "en" };
assert.ok(!("hidden" in svg.attributes));
assert.match(svg.attributes["aria-label"], /Discharging/);

// Home Assistant hands over every change in the house: drawn again only for a reading
// shown here, the language, or a new configuration.
let draws = 0;
const render = card._render;
card._render = function () { draws += 1; render.call(this); };
const next = (states, more) => { card.hass = { ...card._hass, ...more, states: { ...card._hass.states, ...states } }; };
next({ "light.kitchen": state(1) });
next({ "sensor.outside": state(21) });
assert.equal(draws, 0);
next({ "sensor.pv": state(1.5) });
assert.equal(draws, 1);
assert.match(svg.attributes["aria-label"], /1\.50 kW/);
next({ "sensor.run": { state: "off_grid" } });
next({ "sensor.alarm": { state: "normal", attributes: {} } });
assert.equal(draws, 3);
next({}, { language: "zh-Hans" });
assert.equal(draws, 4);
assert.match(svg.attributes["aria-label"], /光伏/);
card.setConfig(config);
next({});
assert.equal(draws, 5);

// Strategy uses this device's renamed entities: live house flow in Col 1,
// daily curve in Col 2 (Statistics) with zero duplicate Sankey.
const registry = { ...hass(0, 0, 0, 0), entities: {}, devices: {} };
for (const [key, id] of Object.entries({ solar_power: "sensor.pv", battery_power: "sensor.bat", grid_power: "sensor.grid", load_power: "sensor.load" })) {
  registry.entities[id] = { platform: "energylib", device_id: "dev", entity_id: id, translation_key: key };
}
const view = buildView(registry, { id: "dev", name: "Inverter" }, translate(registry, "dashboard"), false);
assert.equal(view.sections[0].column_span, 3);
assert.ok(view.sections[1].cards.some((c) => c.type === "custom:energylib-house-flow"));
assert.equal(view.sections[2].cards[1].type, "custom:energylib-day-curve");
assert.equal(JSON.stringify(view.sections).includes("custom:energylib-sankey"), false);

// Energy period switching ("live" / "today" / "yesterday") via device energy counters.
const { sankeyEnergyModel } = globalThis.window.energyLibDashboard;
assert.deepEqual(sankeyEnergyModel({}), { ready: false, reason: "energyUnavailable" });
const energyModel = sankeyEnergyModel({ solar: 12.4, load: 8.1, charge: 4.5, discharge: 2.0, import: 1.2, export: 2.8 });
assert.equal(energyModel.ready, true);
assert.equal(values(energyModel.sources).solar, 12.4);
assert.ok(Math.abs(values(energyModel.sinks).difference - 0.2) < 1e-6);
const balancedEnergy = sankeyEnergyModel({ solar: 10, load: 10 });
assert.equal(balancedEnergy.difference, 0);
assert.equal(balancedEnergy.sinks.some((n) => n.key === "difference"), false);

const energyCard = new Card();
energyCard.setConfig({
  ...config,
  solar_energy_entity: "sensor.pv_e",
  load_energy_entity: "sensor.load_e",
  charge_energy_entity: "sensor.chg_e",
  discharge_energy_entity: "sensor.dis_e",
  import_energy_entity: "sensor.imp_e",
  export_energy_entity: "sensor.exp_e",
});
const wsCalls = [];
const wsData = {
  "sensor.pv_e": 12.4,
  "sensor.load_e": 8.1,
  "sensor.chg_e": 4.5,
  "sensor.dis_e": 2.0,
  "sensor.imp_e": 1.2,
  "sensor.exp_e": 2.8,
};
energyCard.hass = {
  ...hass(3, -2, 0, 1),
  async callWS(msg) {
    wsCalls.push(msg);
    return { change: wsData[msg.statistic_id] ?? 0 };
  },
};
assert.equal(energyCard.shadowRoot.getElementById("date").hidden, false);
assert.equal(energyCard.shadowRoot.getElementById("live").hidden, false);
assert.equal(energyCard.shadowRoot.querySelector("h2").textContent, "实时功率分配 · 桑基图");

energyCard.setPeriod("today");
// State updates while the counters load must not fetch them again.
energyCard.hass = { ...energyCard._hass, states: { ...energyCard._hass.states } };
energyCard.hass = { ...energyCard._hass, states: { ...energyCard._hass.states } };
await new Promise((r) => setTimeout(r, 10));
assert.equal(wsCalls.length, 6);
assert.ok(wsCalls.every((m) => m.type === "recorder/statistic_during_period" && m.calendar?.period === "day"));
assert.equal(energyCard.shadowRoot.querySelector("h2").textContent, "电量流向 · 桑基图");
assert.equal(energyCard.shadowRoot.getElementById("day").textContent, "今天");
assert.equal(energyCard.shadowRoot.getElementById("next").disabled, true);
const energySvg = energyCard.shadowRoot.querySelector("svg");
assert.match(energySvg.attributes["aria-label"], /12\.4 kWh/);
assert.match(energyCard.shadowRoot.querySelector(".note").textContent, /计量差额/);

wsCalls.length = 0;
wsData["sensor.load_e"] = 9.25;
energyCard.setPeriod("yesterday");
await new Promise((r) => setTimeout(r, 10));
assert.equal(wsCalls.length, 6);
assert.ok(wsCalls.every((m) => m.fixed_period?.start_time && m.fixed_period?.end_time));
assert.equal(energyCard.shadowRoot.getElementById("day").textContent, "昨天");
assert.equal(energyCard.shadowRoot.getElementById("next").disabled, false);
assert.match(energySvg.attributes["aria-label"], /9\.25 kWh/);

// Flipping further back to 2 days ago fetches that specific local-midnight window.
wsCalls.length = 0;
wsData["sensor.load_e"] = 7.5;
energyCard._shiftDay(-1);
await new Promise((r) => setTimeout(r, 10));
assert.equal(energyCard.dayOffset, -2);
assert.equal(wsCalls.length, 6);
assert.ok(wsCalls.every((m) => m.fixed_period?.start_time && m.fixed_period?.end_time));
assert.match(energySvg.attributes["aria-label"], /7\.50 kWh/);

energyCard.setPeriod("live");
assert.equal(energyCard.shadowRoot.querySelector("h2").textContent, "实时功率分配 · 桑基图");
assert.match(energySvg.attributes["aria-label"], /3\.00 kW/);

// energy_only defaults to "today", hides the "live" button, and refuses switching to "live".
const energyOnlyCard = new Card();
energyOnlyCard.setConfig({
  ...config,
  energy_only: true,
  solar_energy_entity: "sensor.pv_e",
  load_energy_entity: "sensor.load_e",
});
energyOnlyCard.hass = {
  ...hass(3, -2, 0, 1),
  async callWS(msg) {
    return { change: wsData[msg.statistic_id] ?? 0 };
  },
};
await new Promise((r) => setTimeout(r, 10));
assert.equal(energyOnlyCard.period, "today");
assert.equal(energyOnlyCard.shadowRoot.getElementById("live").hidden, true);
assert.equal(energyOnlyCard.shadowRoot.getElementById("date").hidden, false);
assert.equal(energyOnlyCard.shadowRoot.querySelector("h2").textContent, "电量流向 · 桑基图");
energyOnlyCard.setPeriod("live");
assert.equal(energyOnlyCard.period, "today");

process.stdout.write(JSON.stringify({ result: "passed" }));
