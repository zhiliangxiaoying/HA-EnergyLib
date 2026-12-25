// The inverter power card: separates current power state (left) from the
// explicit power-off / power-on button (right) with inline confirmation.
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

class Root {
  constructor() { this.listeners = {}; this.html = ""; }
  set innerHTML(html) { this.html = html; }
  get innerHTML() { return this.html; }
  addEventListener(type, fn) { this.listeners[type] = fn; }
}
globalThis.HTMLElement = class { attachShadow() { return this.shadowRoot = new Root(); } };
globalThis.window = globalThis;
const classes = new Map();
globalThis.customElements = { get: (k) => classes.get(k), define: (k, v) => classes.set(k, v), whenDefined: () => Promise.resolve() };
globalThis.setTimeout = () => 1; globalThis.clearTimeout = () => {};
globalThis.setInterval = () => 1; globalThis.clearInterval = () => {};
globalThis.fetch = undefined;
await import(pathToFileURL(process.argv[2]).href); await Promise.resolve();
await Promise.all(window.energyLibDashboard.LANGUAGES.map(window.energyLibDashboard.loadLanguage));
const Card = classes.get("energylib-power");

const calls = [];
const makeHass = (state, language = "zh-Hans") => ({
  locale: { language },
  states: state === null ? {} : { "switch.power": { state, attributes: {} } },
  async callService(domain, service, data) { calls.push([domain, service, data]); },
});

const card = new Card();
card.setConfig({ entity: "switch.power" });
card.hass = makeHass("on");
const click = (dataset) => card.onClick({ composedPath: () => (dataset ? [{ dataset }] : [{}]) });

// Powered on: shows "已开机" state + explicit "关机" button, confirm strip hidden.
let html = card.shadowRoot.innerHTML;
assert.match(html, /逆变器电源/);
assert.match(html, /id="state">已开机</);
assert.match(html, /id="action"[^>]*>.*关机</);
assert.match(html, /id="confirm-box" hidden/);

// Clicking blank card area does nothing.
click(null);
assert.equal(calls.length, 0);
assert.equal(card.confirming, false);

// Clicking "关机" opens confirmation without calling any service yet.
click({ action: "ask" });
assert.equal(calls.length, 0);
assert.equal(card.confirming, true);
assert.match(card.shadowRoot.innerHTML, /确认关机/);
assert.doesNotMatch(card.shadowRoot.innerHTML, /id="confirm-box" hidden/);

// Clicking "取消" closes confirmation without calling any service.
click({ action: "cancel" });
assert.equal(calls.length, 0);
assert.equal(card.confirming, false);

// Confirming power off invokes switch.turn_off.
click({ action: "ask" });
click({ action: "confirm" });
await Promise.resolve(); await Promise.resolve();
assert.deepEqual(calls, [["switch", "turn_off", { entity_id: "switch.power" }]]);
assert.equal(card.confirming, false);

// Powered off: shows "已关机" + "开机" button; confirming calls switch.turn_on.
calls.length = 0;
card.hass = makeHass("off");
html = card.shadowRoot.innerHTML;
assert.match(html, /id="state">已关机</);
assert.match(html, /id="action"[^>]*>.*开机</);
click({ action: "ask" });
assert.match(card.shadowRoot.innerHTML, /确认开机/);
click({ action: "confirm" });
await Promise.resolve(); await Promise.resolve();
assert.deepEqual(calls, [["switch", "turn_on", { entity_id: "switch.power" }]]);

// External state change while confirming cancels the stale confirmation.
click({ action: "ask" });
assert.equal(card.confirming, true);
card.hass = makeHass("on");
assert.equal(card.confirming, false);

// Unavailable: button disabled, clicks ignored.
calls.length = 0;
card.hass = makeHass("unavailable");
html = card.shadowRoot.innerHTML;
assert.match(html, /id="state">离线</);
assert.match(html, /id="action"[^>]*disabled>.*不可用</);
click({ action: "ask" });
click({ action: "confirm" });
assert.equal(calls.length, 0);

// English locale check.
card.hass = makeHass("on", "en");
html = card.shadowRoot.innerHTML;
assert.match(html, /Inverter power/);
assert.match(html, /id="state">Powered on</);
assert.match(html, /id="action"[^>]*>.*Power off</);

process.stdout.write(JSON.stringify({ result: "passed" }));
