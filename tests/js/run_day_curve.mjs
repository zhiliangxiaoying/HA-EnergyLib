// Today's curve with several readings at once (12-04): a tap adds or removes a reading,
// one always stays, the choice is kept, and each reading gets its own line.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

class Node {
  constructor(tag = "div", attrs = {}) {
    this.tagName = tag; this.attrs = { ...attrs }; this.children = []; this.listeners = {};
    this.textContent = ""; this.hidden = false; this.disabled = false; this.style = {};
    this.dataset = {}; this._html = "";
  }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  getAttribute(key) { return this.attrs[key]; }
  addEventListener(type, fn) { this.listeners[type] = fn; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = [...nodes]; }
  set innerHTML(html) { this._html = html; }
  get innerHTML() { return this._html; }
  getBoundingClientRect() { return { left: 0, width: 360 }; }
}

class Root {
  set innerHTML(html) {
    this.nodes = new Map([...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => [id, new Node()]));
    this.tiles = [...html.matchAll(/class="tile" aria-pressed="false" data-key="([a-z]+)"/g)].map(([, key]) => {
      const node = new Node("button"); node.dataset.key = key; return node;
    });
  }
  getElementById(id) { return this.nodes.get(id); }
  querySelectorAll(sel) { return sel === ".tile" ? this.tiles : []; }
  querySelector() { return new Node(); }
}

globalThis.HTMLElement = class {
  constructor() {
    const set = new Set();
    this.classList = { toggle: (c, on) => (on ? set.add(c) : set.delete(c)), contains: (c) => set.has(c) };
    this.isConnected = true;
  }
  attachShadow() { return this.shadowRoot = new Root(); }
  checkVisibility() { return true; }
};
globalThis.window = globalThis;
globalThis.document = { createElementNS: (ns, tag) => new Node(tag), createElement: (tag) => new Node(tag) };
const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };
globalThis.requestAnimationFrame = () => 1;
const classes = new Map();
globalThis.customElements = { get: (key) => classes.get(key), define: (key, value) => classes.set(key, value), whenDefined: () => Promise.resolve() };
globalThis.setTimeout = () => 1; globalThis.clearTimeout = () => {};
globalThis.setInterval = () => 1; globalThis.clearInterval = () => {};
await import(pathToFileURL(process.argv[2]).href); await Promise.resolve();
await Promise.all(window.energyLibDashboard.LANGUAGES.map(window.energyLibDashboard.loadLanguage));
const Card = classes.get("energylib-day-curve");

const config = {
  alarm_entity: "sensor.alarm",
  tabs: [
    { key: "grid", label: "电网", power: "sensor.grid", net: true,
      energy: [{ entity: "sensor.grid_in", label: "买电" }, { entity: "sensor.grid_out", label: "卖电" }] },
    { key: "solar", label: "光伏", power: "sensor.solar", energy: [{ entity: "sensor.solar_e", label: "发电" }] },
    { key: "load", label: "家庭", power: "sensor.load", energy: [{ entity: "sensor.load_e", label: "用电" }] },
  ],
  text: { importing: "买电", exporting: "卖电", dayToday: "今天", dayNet: "净值" },
};
const now = Date.now() / 1000;
const dayStartSec = new Date().setHours(0, 0, 0, 0) / 1000;
const luEarlier = Math.max(dayStartSec + 60, now - 3600);
const luRecent = Math.max(dayStartSec + 600, now - 60);
const kwh = { "sensor.grid_in": 1, "sensor.grid_out": 6, "sensor.solar_e": 7, "sensor.load_e": 2 };
const hass = {
  language: "zh-Hans",
  states: Object.fromEntries(["sensor.grid", "sensor.solar", "sensor.load"].map((id) => [id, { state: "500", attributes: { unit_of_measurement: "W" } }])),
  async callWS(msg) {
    if (msg.type === "history/history_during_period") {
      return Object.fromEntries(msg.entity_ids.map((id) => [id, [{ s: "800", lu: luEarlier }, { s: "1200", lu: luRecent }]]));
    }
    return { change: kwh[msg.statistic_id] };
  },
};
const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); await new Promise((r) => setImmediate(r)); };
const lines = (card) => card.shadowRoot.getElementById("svg").children
  .flatMap((n) => (n.tagName === "g" ? n.children : [n]))
  .filter((n) => n.tagName === "path" && n.attrs.fill === "none").map((n) => n.attrs.stroke);

// An older single choice still reads.
store.set("energylib.curveTab", "solar");
const card = new Card(); card.setConfig(config); card.hass = hass; await settle();
assert.deepEqual(card.keys, ["solar"]);
assert.equal(card.shadowRoot.getElementById("title").textContent, "光伏");
assert.deepEqual(lines(card), ["#f7b731", "#f7b731"]); // one reading: the split-colour line, as before

// A tap adds a reading: two lines in the tiles' colours, both days' figures, kept per browser.
card.toggle("load"); await settle();
assert.deepEqual(card.keys, ["solar", "load"]);
assert.equal(store.get("energylib.curveTab"), "solar,load");
assert.equal(card.shadowRoot.getElementById("title").textContent, "光伏 · 家庭");
assert.deepEqual(lines(card), ["#f7b731", "#38d39f"]);
const sum = card.shadowRoot.getElementById("sum").innerHTML;
assert.match(sum, /7\.0<small>kWh<\/small><\/b><span>光伏<\/span>/);
assert.match(sum, /2\.0<small>kWh<\/small><\/b><span>家庭<\/span>/);
assert.deepEqual(card.shadowRoot.tiles.map((b) => b.attrs["aria-pressed"]), ["false", "true", "true"]);

// The tiles' order, whatever the tapping order; the grid shows what was bought and what was sold.
card.toggle("grid"); await settle();
assert.deepEqual(card.keys, ["grid", "solar", "load"]);
assert.match(card.shadowRoot.getElementById("sum").innerHTML, /1\.0<small>kWh<\/small><\/b><span>电网 · 买电<\/span>.*6\.0<small>kWh<\/small><\/b><span>电网 · 卖电<\/span>/);
// So does its tile, never only the balance (it read "sold 5.0"); the day is beside the name.
const tile = (key) => card.shadowRoot.getElementById(`live-${key}`).children.map((l) => [l.children[0], ...l.children[1].children].map((n) => n.textContent).join(" "));
assert.deepEqual(tile("grid"), ["买电 1.0 kWh", "卖电 6.0 kWh"]);
assert.deepEqual(tile("solar"), ["发电 7.0 kWh"]);
assert.equal(card.shadowRoot.getElementById("way-grid").textContent, "今天");
assert.equal(lines(card).length, 3);

// A tap removes a reading; the last one stays.
card.toggle("grid"); card.toggle("solar"); card.toggle("load"); await settle();
assert.deepEqual(card.keys, ["load"]);
assert.equal(store.get("energylib.curveTab"), "load");

// A new card reads the saved choice.
store.set("energylib.curveTab", "grid,load");
const again = new Card(); again.setConfig(config);
assert.deepEqual(again.keys, ["grid", "load"]);

// Per-day historical battery visibility: when disconnected today (0 kWh) the battery tile hides,
// but switching to yesterday with recorded battery activity automatically reveals it!
const batConfig = {
  ...config,
  tabs: [
    ...config.tabs,
    { key: "battery", label: "储能电池", power: "sensor.bat",
      energy: [{ entity: "sensor.bat_out", label: "放电" }, { entity: "sensor.bat_in", label: "充电" }] },
  ],
};
const batHass = {
  language: "zh-Hans",
  states: {
    ...hass.states,
    "sensor.bat": { state: "0", attributes: { unit_of_measurement: "W" } },
    "sensor.alarm": { state: "warning", attributes: { battery_disconnected: true } },
  },
  async callWS(msg) {
    if (msg.type === "history/history_during_period") {
      const isYesterday = new Date(msg.start_time).getDate() !== new Date().getDate();
      return Object.fromEntries(msg.entity_ids.map((id) => [
        id,
        id === "sensor.bat"
          ? (isYesterday ? [{ s: "900", lu: new Date(msg.start_time).getTime() / 1000 + 3600 }] : [{ s: "0", lu: now - 60 }])
          : [{ s: "800", lu: new Date(msg.start_time).getTime() / 1000 + 3600 }],
      ]));
    }
    if (msg.statistic_id === "sensor.bat_out") return { change: msg.fixed_period ? 2.4 : 0 };
    if (msg.statistic_id === "sensor.bat_in") return { change: msg.fixed_period ? 1.8 : 0 };
    return { change: kwh[msg.statistic_id] ?? 0 };
  },
};
const batCard = new Card(); batCard.setConfig(batConfig); batCard.hass = batHass; await settle();
assert.equal(batCard.classList.contains("nobattery"), true, "disconnected today with 0 battery hides tile");
batCard.go(-1); await settle();
assert.equal(batCard.classList.contains("nobattery"), false, "yesterday with battery history reveals tile");
// Discharging orange and charging green, as on the house.
assert.deepEqual(batCard.shadowRoot.getElementById("live-battery").children.map((l) => [l.children[0].textContent, l.children[1].children[0].textContent, l.children[0].style.color]),
  [["放电", "2.4", "var(--ink-orange,#ff9f43)"], ["充电", "1.8", "var(--ink-green,#38d39f)"]]);
batCard.go(1); await settle();
assert.equal(batCard.classList.contains("nobattery"), true, "returning to disconnected today hides tile again");

// Today & Tomorrow forecast: dashed continuation today + '>' unlocks Tomorrow (offset = +1).
const fcConfig = {
  ...batConfig,
  forecast_ws: "mock/energy_forecast",
  soc_entity: "sensor.soc",
  mode_entity: "sensor.mode",
  backup_soc_entity: "number.backup_soc",
  min_soc_entity: "number.min_soc",
  segments: { solar: "sensor.solar", load: "sensor.load", battery: "sensor.bat", grid: "sensor.grid" },
  text: {
    ...batConfig.text,
    dayTomorrow: "明天",
    dayForecastShort: "预计",
    dayForecastBadge: "趋势预测",
    dayEstTotal: "预计全天",
    segTitleTomorrow: "明天预计时段",
    segKind: { pv_export: "光伏供家，余电上网", pv: "光伏供家", grid: "电网供家", idle: "待机" },
    segLine: { pv_export: "光伏约 {pv}，上网约 {exported}", pv: "光伏约 {pv}，家里用电约 {load}", grid: "", idle: "" },
    segSun: { strong: "光伏充足", weak: "光伏不足", night: "无光伏" },
    segReason: { bat_full: "电池已满", bat_low: "接近备电下限", mode_backup: "备电模式保留", mode_tou: "分时计划时段", mode_remote: "远程调度" },
    socLine: "SOC",
    recapPast: "自给率 {selfUse}% · 电网购电 {imp} kWh · 上网 {exp} kWh",
    recapToday: "今日自用 {selfUse}% · 预计全天发电 {estSolar} kWh · 用电 {estLoad} kWh",
    recapTodayEst: "预计全天：发电 {estSolar} kWh · 用电 {estLoad} kWh",
    recapTodayFull: " · 约 {full} 充满",
    recapTomorrow: "明日预计光伏 {solar} kWh · 用电 {load} kWh",
    recapTomorrowSurplus: " · 光伏充足，余电可充入电池",
    recapTomorrowGrid: " · 光伏偏少，预计需电网补充约 {imp} kWh",
    weatherConds: { partlycloudy: "多云" },
  },
};
const fcPoints = (fn) => Array.from({ length: 96 }, (_, i) => [i * 900000 + 450000, fn(i)]);
const fcHass = {
  ...hass,
  states: {
    ...hass.states,
    "sensor.bat": { state: "0", attributes: { unit_of_measurement: "W" } },
    "sensor.soc": { state: "82", attributes: { unit_of_measurement: "%" } },
    "sensor.mode": { state: "self_consumption", attributes: {} },
    "number.backup_soc": { state: "20", attributes: {} },
    "number.min_soc": { state: "10", attributes: {} },
  },
  async callWS(msg) {
    if (msg.type === "history/history_during_period") {
      return Object.fromEntries(msg.entity_ids.map((id) => [
        id,
        id === "sensor.soc"
          ? [{ s: "60", lu: luEarlier }, { s: "82", lu: luRecent }]
          : [{ s: "800", lu: luEarlier }, { s: "1200", lu: luRecent }],
      ]));
    }
    if (msg.type === "mock/energy_forecast") {
      return {
        available: true,
        source: "open_meteo",
        weather: "partlycloudy",
        has_battery: true,
        now_ms: 12 * 3600 * 1000,
        days: {
          "0": {
            totals: { solar: 11.4, load: 4.2, grid_import: 0.6, grid_export: 7.8, bat_charge: 0, bat_discharge: 0 },
            remaining: { solar: 4.4, load: 2.2 },
            full_at: "14:15",
            points: {
              solar: fcPoints((i) => (i >= 48 && i < 68 ? 2.2 : 0)),
              load: fcPoints(() => 0.4),
              battery: fcPoints(() => 0),
              grid: fcPoints((i) => (i >= 48 && i < 68 ? -1.8 : 0.4)),
              soc: fcPoints((i) => (i >= 48 && i < 68 ? 98 : 80)),
            },
          },
          "1": {
            totals: { solar: 13.6, load: 4.8, grid_import: 0.8, grid_export: 9.6, bat_charge: 2.0, bat_discharge: 1.5 },
            remaining: { solar: 13.6, load: 4.8 },
            full_at: "13:30",
            points: {
              solar: fcPoints((i) => (i >= 32 && i < 64 ? 2.5 : 0)),
              load: fcPoints(() => 0.4),
              battery: fcPoints(() => 0),
              grid: fcPoints((i) => (i >= 32 && i < 64 ? -2.1 : 0.4)),
              soc: fcPoints((i) => (i >= 32 && i < 64 ? 99 : 20)),
            },
          },
        },
      };
    }
    return hass.callWS(msg);
  },
};
store.set("energylib.curveTab", "solar");
const fcCard = new Card(); fcCard.setConfig(fcConfig); fcCard.hass = fcHass; await settle();
// Tomorrow tab is intentionally hidden on the curve card (6d281db), while today's forecast recap & estimate remain active.
assert.equal(fcCard.shadowRoot.getElementById("next").disabled, true, "next button stays disabled on today while tomorrow tab is hidden");
assert.match(fcCard.shadowRoot.getElementById("sum").innerHTML, /预计全天/);
assert.equal(fcCard.shadowRoot.getElementById("recap").hidden, false, "today shows one-line recap");
assert.match(fcCard.shadowRoot.getElementById("recap").textContent, /11\.4 kWh.*14:15/);
assert.equal(fcCard.shadowRoot.getElementById("soc-btn").hidden, false, "SOC toggle shown when battery present");
assert.match(fcCard.shadowRoot.getElementById("soc-lbl").textContent, /82%/);
assert.ok(lines(fcCard).includes("#26a69a"), "today renders SOC overlay line");
fcCard.toggleSoc();
assert.ok(!lines(fcCard).includes("#26a69a"), "toggling SOC hides SOC overlay line");
fcCard.toggleSoc();
assert.ok(lines(fcCard).includes("#26a69a"), "toggling SOC again restores SOC overlay line");
fcCard.go(-1); await settle();
assert.match(fcCard.shadowRoot.getElementById("recap").textContent, /自给率 50% · 电网购电 1\.0 kWh/);
fcCard.go(2); await settle();
assert.equal(fcCard.offset, 0, "go(+2) clamps at today when tomorrow tab is hidden");
assert.equal(fcCard.shadowRoot.getElementById("day").textContent, "今天");
assert.match(fcCard.shadowRoot.getElementById("sum").innerHTML, /11\.4/);

// Segments section ("今天的时段") defaults to collapsed and toggles cleanly via its header button.
{
  const segsBox = fcCard.shadowRoot.getElementById("segs");
  assert.equal(segsBox.hidden, false);
  assert.match(segsBox.innerHTML, /data-act="seg-toggle" aria-expanded="false"/);
  assert.doesNotMatch(segsBox.innerHTML, /class="seg-body"/);
  segsBox.onclick({ composedPath: () => [{ dataset: { act: "seg-toggle" } }] });
  assert.match(segsBox.innerHTML, /data-act="seg-toggle" aria-expanded="true"/);
  assert.match(segsBox.innerHTML, /class="seg-body"/);
  assert.equal(store.get("energylib.segsCollapsed"), "0");
  segsBox.onclick({ composedPath: () => [{ dataset: { act: "seg-toggle" } }] });
  assert.match(segsBox.innerHTML, /data-act="seg-toggle" aria-expanded="false"/);
  assert.equal(store.get("energylib.segsCollapsed"), "1");
}

// One reading with no power history but a SOC history: the SOC line still draws, no crash.
const socOnlyHass = {
  ...fcHass,
  async callWS(msg) {
    if (msg.type === "history/history_during_period") {
      return Object.fromEntries(msg.entity_ids.map((id) => [
        id, id === "sensor.soc" ? [{ s: "60", lu: luEarlier }, { s: "82", lu: luRecent }] : [],
      ]));
    }
    return fcHass.callWS(msg);
  },
};
store.set("energylib.curveTab", "solar");
const socOnly = new Card(); socOnly.setConfig({ ...fcConfig, forecast: false }); socOnly.hass = socOnlyHass; await settle();
assert.ok(lines(socOnly).includes("#26a69a"), "SOC line drawn without power history");

// External forecast hook injection: standalone config (no forecast_ws) picks up global hook automatically.
globalThis.ENERGYLIB_FORECAST_HOOK = {
  ws: "mock/energy_forecast",
  text: () => ({
    dayTomorrow: "明天",
    dayForecastShort: "预计",
    dayForecastBadge: "趋势预测",
    dayEstTotal: "预计全天",
    segTitleTomorrow: "明天预计时段",
    recapTomorrow: "明日预计光伏 {solar} kWh · 用电 {load} kWh",
    weatherConds: { partlycloudy: "多云" },
  }),
};
const hookCard = new Card();
hookCard.setConfig({ ...batConfig, segments: fcConfig.segments, text: { ...batConfig.text, segKind: fcConfig.text.segKind, segLine: fcConfig.text.segLine, segSun: fcConfig.text.segSun } });
hookCard.hass = fcHass;
await settle();
assert.equal(hookCard.forecastWs(), "mock/energy_forecast", "external hook supplies forecast WS without coupling");
assert.equal(hookCard.forecast?.available, true, "external hook populates live forecast payload");
assert.match(hookCard.shadowRoot.getElementById("sum").innerHTML, /预计全天/);
assert.equal(hookCard.hasTomorrow(), false, "tomorrow tab remains hidden even when hook is present");
delete globalThis.ENERGYLIB_FORECAST_HOOK;

// The light theme gets darker text colours; dark, or a theme HA does not name, keeps the bright ones.
const inked = new Card(); inked.setConfig(config);
inked.hass = { ...hass, themes: { darkMode: false } };
assert.equal(inked.classList.contains("light"), true);
inked.hass = { ...hass, themes: { darkMode: true } };
assert.equal(inked.classList.contains("light"), false);
{
  const source = readFileSync(new URL("../../custom_components/energylib/frontend/energylib-dashboard.js", import.meta.url), "utf8");
  // The unit stands above the top figure of the scale, not on it (10 px letters).
  const top = Number(source.match(/CURVE_PAD = \{[^}]*top: (\d+)/)[1]);
  const unit = Number(source.match(/y: (\d+), class: "axis", "text-anchor": "end" \}, "kW"/)[1]);
  assert.ok(top + 3 - unit >= 10, `unit at ${unit}, top figure at ${top + 3}`);
  // Charging and discharging beside the house, and the check-up's counts: 1.3 to 1.9 before (12-23).
  assert.match(source, /\.battery\.charging \.state\{color:\$\{ink\(/);
  assert.doesNotMatch(source, /\.(rep-kpi|diag-step)[^{}]*\{[^{}]*[;{]color:#/);
  const lum = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
    .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  const inks = [...source.matchAll(/--ink-([a-z]+):(#[0-9a-f]{6})/g)];
  assert.ok(inks.length >= 7);
  for (const [, name, hex] of inks) {
    const ratio = 1.05 / (lum(hex) + 0.05);
    assert.ok(ratio >= 4.5, `${name} ${hex}: ${ratio.toFixed(2)}`);
  }
}

// The bottom tabs: each page using this card remembers its own (12-22).
const Tabs = classes.get("energylib-tabs");
const tabsOf = (extra) => { const c = new Tabs(); c.setConfig({ tabs: [{}, {}, {}, {}], ...extra }); return c; };
store.delete("energylib.mobileTab");
tabsOf({ memory: "home" }).show(2);
assert.equal(tabsOf({}).index, 0, "the energy page is not moved by the home page");
tabsOf({}).show(3);
assert.equal(tabsOf({ memory: "home" }).index, 2, "nor the home page by the energy page");
assert.equal(tabsOf({}).index, 3);

// Negative statistic deltas (e.g. counter dip/reset) clamp to 0 on both tiles and the summary row,
// so bought/sold never read negative or invent a fake net balance (seen on 6 kW real device, 12-24).
{
  store.set("energylib.curveTab", "grid");
  const dipCard = new Card(); dipCard.setConfig(config);
  dipCard.hass = {
    ...hass,
    async callWS(msg) {
      if (msg.type === "history/history_during_period") return Object.fromEntries(msg.entity_ids.map((id) => [id, []]));
      if (msg.statistic_id === "sensor.grid_in") return { change: -1.2 };
      if (msg.statistic_id === "sensor.grid_out") return { change: -31.8 };
      return { change: 0 };
    },
  };
  await settle();
  const dipTile = dipCard.shadowRoot.getElementById("live-grid").children.map((l) => [l.children[0], ...l.children[1].children].map((n) => n.textContent).join(" "));
  assert.deepEqual(dipTile, ["买电 0.0 kWh", "卖电 0.0 kWh"]);
  const dipSum = dipCard.shadowRoot.getElementById("sum").innerHTML;
  assert.doesNotMatch(dipSum, /-\d+\.\d+<small>kWh<\/small>/);
  assert.match(dipSum, /0\.0<small>kWh<\/small><\/b><span>买电<\/span>.*0\.0<small>kWh<\/small><\/b><span>卖电<\/span>.*0\.0<small>kWh<\/small><\/b><span>净值<\/span>/);
}

// Time-axis zoom, pan, pinch, wheel, and reset on EnergyLibDayCurveCard.
{
  store.set("energylib.curveTab", "solar");
  const zCard = new Card(); zCard.setConfig(config); zCard.hass = hass; await settle();
  const zSvg = zCard.shadowRoot.getElementById("svg");
  const xTicks = () => zSvg.children
    .filter((n) => n.tagName === "text" && n.attrs.class === "axis" && n.textContent.includes(":"))
    .map((n) => n.textContent);
  assert.equal(zCard.isZoomed(), false);
  assert.deepEqual(xTicks(), ["0:00", "6:00", "12:00", "18:00", "24:00"]);
  assert.equal(zCard.shadowRoot.getElementById("zoom-out").disabled, true);
  assert.equal(zCard.shadowRoot.getElementById("zoom-reset").hidden, true);
  assert.equal(zCard.shadowRoot.getElementById("zoom-range").hidden, true);

  // Zoom in 2x (centered on noon -> 6:00-18:00)
  zCard.shadowRoot.getElementById("zoom-in").listeners.click();
  assert.equal(zCard.isZoomed(), true);
  assert.equal(zCard.shadowRoot.getElementById("zoom-range").textContent, "6:00–18:00");
  assert.equal(zCard.shadowRoot.getElementById("zoom-out").disabled, false);
  assert.equal(zCard.shadowRoot.getElementById("zoom-reset").hidden, false);
  assert.ok(xTicks().includes("8:00") && xTicks().includes("10:00"), `2h ticks expected, got ${xTicks()}`);

  // Drag left to pan right (toward later hours)
  const startBefore = zCard.viewStart;
  zSvg.listeners.pointerdown({ pointerId: 1, button: 0, pointerType: "mouse", clientX: 200, clientY: 80 });
  zSvg.listeners.pointermove({ pointerId: 1, clientX: 140, clientY: 80 });
  zSvg.listeners.pointerup({ pointerId: 1, type: "pointerup", clientX: 140, clientY: 80 });
  assert.ok(zCard.viewStart > startBefore, "dragging left pans forward in time");

  // Wheel zoom in & double-click reset
  const spanBefore = zCard.viewEnd - zCard.viewStart;
  let prevented = false;
  zSvg.listeners.wheel({ deltaY: -100, clientX: 180, preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.ok((zCard.viewEnd - zCard.viewStart) < spanBefore, "wheel up zooms in");

  // Double-click while zoomed resets to 0:00-24:00
  zSvg.listeners.dblclick({ clientX: 180 });
  assert.equal(zCard.isZoomed(), false);
  assert.deepEqual(xTicks(), ["0:00", "6:00", "12:00", "18:00", "24:00"]);

  // Wheel down at 1x does NOT hijack page scroll
  let preventedAt1x = false;
  zSvg.listeners.wheel({ deltaY: 100, clientX: 180, preventDefault: () => { preventedAt1x = true; } });
  assert.equal(preventedAt1x, false);

  // Two-finger pinch zoom in
  zSvg.listeners.pointerdown({ pointerId: 10, clientX: 150, clientY: 80 });
  zSvg.listeners.pointerdown({ pointerId: 11, clientX: 210, clientY: 80 });
  zSvg.listeners.pointermove({ pointerId: 11, clientX: 270, clientY: 80 });
  assert.equal(zCard.isZoomed(), true, "spreading 2 fingers zooms in");
  zSvg.listeners.pointerup({ pointerId: 10, type: "pointerup" });
  zSvg.listeners.pointerup({ pointerId: 11, type: "pointerup" });

  // Reset button restores full day
  zCard.shadowRoot.getElementById("zoom-reset").listeners.click();
  assert.equal(zCard.isZoomed(), false);
}

console.log(JSON.stringify({ result: "passed" }));
