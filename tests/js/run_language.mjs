// Only English and the user's language are downloaded; a file that cannot be read leaves
// the page in English and is asked for again later.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const folder = mkdtempSync(join(tmpdir(), "energylib-"));
process.on("exit", () => rmSync(folder, { recursive: true, force: true }));
cpSync(join(dirname(process.argv[2]), "translations"), join(folder, "translations"), { recursive: true });
cpSync(process.argv[2], join(folder, "page.mjs"));

const classes = new Map();
globalThis.window = globalThis;
globalThis.HTMLElement = class {};
globalThis.customElements = { get: (k) => classes.get(k), define: (k, v) => classes.set(k, v), whenDefined: () => Promise.resolve() };
let chosen = null;
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => chosen } });
Object.defineProperty(globalThis, "navigator", { configurable: true, value: { language: "pl-PL" } });
const warnings = [];
console.warn = (...args) => warnings.push(args[0]);
const page = async (name) => {
  classes.clear();
  await import(`${pathToFileURL(join(folder, "page.mjs")).href}?v=${name}`);
  await Promise.resolve();
  return window.energyLibDashboard;
};
const noDevice = (lang) => JSON.parse(readFileSync(join(folder, "translations", `${lang}.json`), "utf8")).dashboard.noDevice;
const shown = async (language) => (await classes.get("ll-strategy-dashboard-energylib")
  .generate({}, { locale: { language }, entities: {}, devices: {}, states: {} })).views[0].cards[0].content;

// The browser's language, then the one chosen in Home Assistant.
let api = await page("browser");
assert.deepEqual(Object.keys(api.TRANSLATIONS).sort(), ["en", "pl"]);
chosen = '"de"';
api = await page("chosen");
assert.deepEqual(Object.keys(api.TRANSLATIONS).sort(), ["de", "en"]);
assert.equal(await shown("de"), noDevice("de"));
// Another language on the page is there before the dashboard is built.
assert.equal(await shown("fr-CA"), noDevice("fr"));
assert.equal(await shown("zh-TW"), noDevice("zh-Hant"));
assert.equal(await shown("fi"), noDevice("en"));
assert.deepEqual(Object.keys(api.TRANSLATIONS).sort(), ["de", "en", "fr", "zh-Hant"]);
for (const lang of ["nb", "nn", "no"]) assert.equal(await shown(lang), noDevice("nb"));
// A card drawn before its language arrived is in English, then in that language.
const nl = { locale: { language: "nl" } };
assert.equal(api.translate(nl, "dashboard").noDevice, noDevice("en"));
await api.loadLanguage("nl");
assert.equal(api.translate(nl, "dashboard").noDevice, noDevice("nl"));

// One broken file: that language is in English, every other one works.
const file = join(folder, "translations", "de.json"), whole = readFileSync(file, "utf8");
writeFileSync(file, whole.slice(0, 500));
api = await page("broken");
assert.equal(await shown("de"), noDevice("en"));
assert.equal(await shown("it"), noDevice("it"));
assert.equal(warnings.length, 1); // not asked for again with every card
writeFileSync(file, whole);
const now = Date.now();
Date.now = () => now + 61000;
assert.equal(await shown("de"), noDevice("de"));

process.stdout.write(JSON.stringify({ result: "passed" }));
