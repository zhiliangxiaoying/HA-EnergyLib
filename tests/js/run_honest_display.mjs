// The page never shows a reading it does not have, never writes on a stray touch, and
// says why a command failed in the user's language.
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

class Node {
  constructor(id = "") {
    this.id = id; this.listeners = {}; this.dataset = id.startsWith("knob-") ? { key: id.slice(5) } : {};
    this.style = {}; this.hidden = false; this.textContent = ""; this.innerHTML = ""; this.attrs = {};
    this.classList = { toggle() {}, add() {}, remove() {}, contains: () => false };
  }
  addEventListener(type, fn) { this.listeners[type] = fn; }
  setAttribute(k, v) { this.attrs[k] = v; }
  setPointerCapture() {}
  getBoundingClientRect() { return { left: 0, width: 100 }; }
}
class Root {
  set innerHTML(html) {
    this.nodes = new Map([...html.replaceAll("${k}", "min").matchAll(/id="([^"]+)"/g)].map(([, id]) => [id, new Node(id)]));
  }
  getElementById(id) { return this.nodes.get(id); }
  querySelectorAll(sel) { return sel === ".knob" ? [...this.nodes.values()].filter((n) => n.id.startsWith("knob-")) : []; }
  querySelector() { return null; }
}
globalThis.HTMLElement = class {
  constructor() { this.classList = { toggle() {}, contains: () => false }; this.isConnected = true; }
  attachShadow() { return this.shadowRoot = new Root(); }
};
globalThis.window = globalThis;
const classes = new Map();
globalThis.customElements = { get: (k) => classes.get(k), define: (k, v) => classes.set(k, v), whenDefined: () => Promise.resolve() };
globalThis.requestAnimationFrame = () => 1;
await import(pathToFileURL(process.argv[2]).href); await Promise.resolve();
await Promise.all(window.energyLibDashboard.LANGUAGES.map(window.energyLibDashboard.loadLanguage));
const { curvePoints, holdUntil, solarSelfUse, todaySplit, pointRuns, daySegments, errorText, happeningText, houseModel, TRANSLATIONS } = window.energyLibDashboard;

// ---- Offline from 10:00 to 18:00: no points, two runs, no energy made up.
const H = 3600e3;
const row = (hour, s) => ({ s: String(s), lu: hour * 3600 });
const day = (before, after) => [row(0, before), row(10, "unavailable"), row(18, after), row(20, after)];
const load = curvePoints(day(3, 0.5), 0, "kW");
assert.equal(load.filter((p) => p.t > 10 * H && p.t < 18 * H).length, 0);
assert.equal(load.offline, false);
assert.deepEqual(pointRuns(load).map((run) => run[0].v), [3, 0.5]);
assert.equal(load.filter((p) => p.gap).length, 1);
// A reading that did not change is not a gap.
const steady = curvePoints([row(0, 1), row(12, 1)], 0, "kW");
assert.equal(pointRuns(steady).length, 1);
assert.equal(steady.length, 145);
// Offline at the end, or all day.
const ended = curvePoints([row(0, 2), row(6, "unavailable")], 0, "kW");
assert.equal(ended.offline, true);
assert.equal(ended.lastV, null);
assert.equal(curvePoints([row(0, "unknown")], 0, "kW").length, 0);
const zero = curvePoints(day(0, 0), 0, "kW");
const segments = daySegments({ solar: zero, load, battery: zero, grid: load }, 20 * H);
assert.deepEqual(segments.map((s) => [s.start / H, s.end / H]), [[0, 10], [18, 20]]);
assert.ok(Math.abs(segments.reduce((sum, s) => sum + s.load, 0) - 31) < 0.01);
// Offline since 6:00 and still so at 20:00: the day's periods end at 6:00.
const flat = curvePoints([row(0, 0), row(6, "unavailable")], 0, "kW");
assert.deepEqual(daySegments({ solar: flat, load: ended, battery: flat, grid: ended }, 20 * H).map((s) => s.end / H), [6]);

// Sun sold with nothing used at home is its own kind of period.
const level = (v) => curvePoints([row(0, v), row(20, v)], 0, "kW");
assert.deepEqual(daySegments({ solar: level(1), load: level(0), battery: level(0), grid: level(-1) }, 20 * H).map((s) => s.kind), ["pv_sell"]);
assert.deepEqual(daySegments({ solar: level(1), load: level(0.5), battery: level(0), grid: level(-0.5) }, 20 * H).map((s) => s.kind), ["pv_export"]);
// The first reading at 13:57, the sun gone at 15:44 and nothing recorded since (0 W does not
// change): only the covered time counts, and standby starts when the power stopped (12-22).
const at = (h, m, s) => ({ s: String(s), lu: h * 3600 + m * 60 });
const sun = (sign) => curvePoints([at(13, 57, sign), at(15, 0, sign * 0.5), at(15, 44, 0)], 0, "kW");
const still = curvePoints([at(13, 57, 0)], 0, "kW");
const afternoon = daySegments({ solar: sun(1), load: still, battery: still, grid: sun(-1) }, 16.75 * H);
assert.deepEqual(afternoon.map((s) => [s.kind, s.start / 60e3, s.end / 60e3]), [["pv_sell", 13 * 60 + 55, 15 * 60 + 45], ["idle", 15 * 60 + 45, 16 * 60 + 45]]);
assert.ok(Math.abs(afternoon[0].exported - (63 + 22) / 60) < 0.001, String(afternoon[0].exported));
assert.equal(afternoon[1].exported, 0);
// A forecast has points only, each for its whole quarter of an hour.
const plan = (v) => Array.from({ length: 96 }, (_, i) => ({ t: (i + 0.5) * H / 4, v }));
assert.equal(daySegments({ solar: plan(1), load: plan(0), battery: plan(0), grid: plan(-1) })[0].exported, 24);
for (const [language, words] of Object.entries(TRANSLATIONS)) {
  assert.ok(words.dashboard.segKind.pv_sell && words.dashboard.segLine.pv_sell.includes("{exported}"), language);
}

// ---- Errors in the user's words; anything else keeps its own message.
const localized = { loadBackendTranslation: async (category, domain) => {
  assert.deepEqual([category, domain], ["exceptions", "energylib"]);
  return (key) => (key === "component.energylib.exceptions.soc_order.message" ? "顺序不对" : "");
} };
const refused = { message: "Minimum SOC must not exceed backup SOC", translation_domain: "energylib", translation_key: "soc_order" };
assert.equal(await errorText(localized, refused), "顺序不对");
assert.equal(await errorText({}, refused), refused.message);
assert.equal(await errorText(localized, { ...refused, translation_key: "other" }), refused.message);
assert.equal(await errorText(localized, new Error("boom")), "boom");

// ---- The battery limits: only a handle, only when released, nothing when interrupted.
const number = (state) => ({ state, attributes: { min: 0, max: 100, step: 1 } });
const calls = [];
const hass = { locale: { language: "de" }, states: { "number.min": number("10"), "number.bk": number("30"), "sensor.soc": { state: "60" } },
  callService: async (...args) => { calls.push(args); } };
const range = new (classes.get("energylib-battery-range"))();
range.setConfig({ min_entity: "number.min", backup_entity: "number.bk", soc_entity: "sensor.soc" });
range.hass = hass;
const wrap = range.shadowRoot.getElementById("wrap"), knob = range.shadowRoot.getElementById("knob-backup");
const touch = async (type, x, on = wrap) => {
  wrap.listeners[type]({ clientX: x, pointerId: 1, currentTarget: wrap, composedPath: () => [on, wrap] });
  await new Promise((r) => setTimeout(r, 0));
};
await touch("pointerdown", 50); await touch("pointermove", 55); await touch("pointerup", 55);
assert.deepEqual(calls, []); // a touch on the bar
await touch("pointerdown", 31, knob); await touch("pointerup", 31, knob);
assert.deepEqual(calls, []); // a touch on the handle without moving it
await touch("pointerdown", 31, knob); await touch("pointermove", 51, knob); await touch("pointercancel", 51, knob);
assert.deepEqual(calls, []); // the system took the gesture over
assert.equal(range.value("backup"), 30);
await touch("pointerdown", 31, knob); await touch("pointermove", 51, knob); await touch("pointerup", 51, knob);
assert.deepEqual(calls, [["number", "set_value", { entity_id: "number.bk", value: 50 }]]); // moved by 20
// Without the device's values nothing is explained ("stops at 0%").
range.hass = { ...hass, states: { "number.min": { state: "unavailable", attributes: {} }, "number.bk": { state: "unavailable", attributes: {} } } };
assert.equal(range.shadowRoot.getElementById("desc").hidden, true);

// ---- Power cuts: "none" only for time with records.
const outage = async (rows) => {
  const card = new (classes.get("energylib-outages"))();
  card.setConfig({ entity: "sensor.run" });
  card._hass = { locale: { language: "en" }, callWS: async () => ({ "sensor.run": rows }), states: {} };
  await card.fetch();
  return card.shadowRoot.getElementById("body").innerHTML;
};
const text = TRANSLATIONS.en.dashboard;
assert.ok((await outage([])).includes(text.outageNoData));
assert.ok((await outage([row(0, "unavailable")])).includes(text.outageNoData));
assert.ok((await outage([row(0, "on_grid")])).includes(text.outageNone));
assert.ok((await outage([row(0, "on_grid"), row(5, "unavailable")])).includes(text.outageNonePart));
// Outage card defaults to collapsed with inline summary and toggles cleanly on header click.
{
  const card = new (classes.get("energylib-outages"))();
  card.setConfig({ entity: "sensor.run" });
  card._hass = { locale: { language: "en" }, callWS: async () => ({ "sensor.run": [row(0, "off_grid"), row(600, "on_grid")] }), states: {} };
  await card.fetch();
  assert.equal(card.shadowRoot.getElementById("body").hidden, true);
  assert.match(card.shadowRoot.getElementById("summary").textContent, /1/);
  card.shadowRoot.getElementById("head").listeners.click();
  assert.equal(card.shadowRoot.getElementById("body").hidden, false);
  assert.equal(card.shadowRoot.getElementById("summary").hidden, true);
}

// ---- "What's happening" in words, in every language.
const kw = (state) => ({ state, attributes: { unit_of_measurement: "kW" } });
const config = { solar_entity: "s", battery_entity: "b", grid_entity: "g", load_entity: "l", alarm_entity: "a", switch_entity: "sw",
  export_limit_entity: "lim", export_limit_enable_entity: "limOn" };
const story = (language, [s, b, g, l], extra = {}, kind = "idle", reason = "") => {
  const h = { language, states: { s: kw(s), b: kw(b), g: kw(g), l: kw(l), a: { state: "normal", attributes: {} }, ...extra } };
  return happeningText(h, config, { m: houseModel(h, config), kind, kindText: "KIND", reason });
};
for (const language of Object.keys(TRANSLATIONS)) {
  const out = story(language, ["2", "-1.5", "0", "0.5"], {}, "pv_charge");
  assert.match(out.flow, /2\.00 kW/); assert.match(out.flow, /500 W/); assert.match(out.flow, /1\.50 kW/);
  assert.doesNotMatch(Object.values(out).join(" "), /[{}]|undefined/);
}
const en = TRANSLATIONS.en.happening;
assert.equal(story("en", ["0", "0", "0", "0"]).conclusion, en.endIdle);
assert.equal(story("en", ["0", "0", "0", "0"], { sw: { state: "off" } }).conclusion, en.endOff); // it does not wake by itself
assert.equal(story("en", ["3", "0", "-2", "1"], { lim: { state: "2" }, limOn: { state: "on" } }, "pv_export").conclusion, en.endLimit.replace("{limit}", "2"));
const alarm = (grid_side) => ({ a: { state: "abnormal", attributes: { alarms: [{ name: "过压", name_en: "Overvoltage", severity: "fault", grid_side }] } } });
assert.deepEqual(story("de", ["0", "0", "0.2", "0.2"], alarm(true)).alert,
  { title: TRANSLATIONS.de.happening.alertGrid.replace("{alarm}", "Overvoltage"), guide: TRANSLATIONS.de.happening.guideGridFault, fault: true });
assert.equal(story("en", ["0", "0", "0.2", "0.2"], alarm(false)).conclusion, en.endFault);

// The last reading is held as a step, not as a slope over the hours without a change (12-23).
{
  const H = 3600e3, line = [{ t: 0, v: 1.2 }, { t: H, v: 1.2 }];
  const held = holdUntil(line, 5 * H, 0);
  assert.deepEqual(held.slice(0, 2), line);
  assert.equal(held.length, 4);
  assert.ok(held[2].t > H && held[2].t < H + 20 * 60e3 && held[2].v === 0);
  assert.deepEqual(held[3], { t: 5 * H, v: 0 });
  assert.deepEqual(holdUntil(line, 5 * H, 1.2), [...line, { t: 5 * H, v: 1.2 }]);
  assert.equal(line.length, 2); // the card's own points stay as they are
}

// The sun kept at home is counted as Home Assistant's gauge counts it: with the test box's own
// readings of 12-23 that gauge showed 9.85 %.
{
  const day = [
    { solar: 0.1266, export: 0.1267 },
    { solar: 0.0925, import: 0.009, export: 0.6062, charge: 0.0088, discharge: 0.5374 },
    { solar: 0.0031, import: 0.057, export: 0.0287, charge: 0.0506, discharge: 0.0654 },
    { solar: 0.1219, import: 0.0835, export: 0.0339, charge: 0.2153, discharge: 0.055 },
    { import: 0.0025, charge: 0.0109, discharge: 0.0145 },
    { import: 0.655, charge: 0.6364, discharge: 0.0046 },
  ];
  assert.equal(solarSelfUse(day), 10);
  assert.equal(solarSelfUse([]), null);
  assert.equal(solarSelfUse([{ solar: 4, export: 1 }]), 75);
  assert.equal(solarSelfUse([{ solar: 5, charge: 4 }, { discharge: 4, export: 3 }]), 40);
  assert.equal(solarSelfUse([{ solar: 5, charge: 4 }, { import: 3, charge: 3 }, { discharge: 3, export: 3 }]), 100);
  assert.equal(todaySplit({ load: 1, solar: 4, export: 1, hours: day }).selfUse, 10);
  assert.equal(todaySplit({ load: 3, solar: 4, export: 1 }).selfUse, 75);
}
