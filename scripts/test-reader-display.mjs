#!/usr/bin/env node
/**
 * Reader display preferences: `npm run test:reader-display`.
 *
 * `osler-reader-display` in localStorage outlives schema changes and can be
 * edited by hand, and the reader multiplies two of its fields straight into
 * CSS (`fontSize: (zoom / 100) * fontSize`). An unvalidated value therefore
 * renders the article as `NaNpx`/`0px` text with an undefined line height, and
 * the display menu shows no selected option. These assertions pin the
 * validation: defaults for missing/garbage content, clamping to the stepper
 * bounds, and a save/load round trip through a fake localStorage.
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const OUT = "out/.reader-display.cjs";
execFileSync(
  "npx",
  ["esbuild", "src/lib/osler/reader-display.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${OUT}`, "--log-level=error"],
  { stdio: "inherit" },
);

const S = createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (cond, label) => {
  if (!cond) failures.push(label);
};

/* ── Defaults ─────────────────────────────────────────────────────── */
eq(S.parseDisplayPrefs(null), S.DEFAULT_DISPLAY, "no stored value yields the defaults");
eq(S.parseDisplayPrefs(""), S.DEFAULT_DISPLAY, "an empty string yields the defaults");
eq(S.parseDisplayPrefs("not json"), S.DEFAULT_DISPLAY, "malformed JSON yields the defaults");
eq(S.parseDisplayPrefs("null"), S.DEFAULT_DISPLAY, "stored null yields the defaults");
eq(S.parseDisplayPrefs('"a string"'), S.DEFAULT_DISPLAY, "a stored string yields the defaults");
eq(S.parseDisplayPrefs("[1,2]"), S.DEFAULT_DISPLAY, "a stored array yields the defaults");
eq(S.parseDisplayPrefs("{}"), S.DEFAULT_DISPLAY, "an empty object yields the defaults");

/* ── Partial records merge onto the defaults ──────────────────────── */
eq(S.parseDisplayPrefs('{"fontSize":18}').fontSize, 18, "a stored text size is kept");
eq(S.parseDisplayPrefs('{"fontSize":18}').zoom, 100, "missing fields keep the default zoom");
eq(S.parseDisplayPrefs('{"width":"wide"}').width, "wide", "a stored reading width is kept");

/* ── Clamping to the stepper bounds ───────────────────────────────── */
eq(S.normalizeDisplayPrefs({ fontSize: 4 }).fontSize, S.FONT_SIZE_MIN, "a too-small text size clamps up to the minimum");
eq(S.normalizeDisplayPrefs({ fontSize: 96 }).fontSize, S.FONT_SIZE_MAX, "a too-large text size clamps down to the maximum");
eq(S.normalizeDisplayPrefs({ zoom: 0 }).zoom, S.ZOOM_MIN, "a zero zoom cannot blank the article");
eq(S.normalizeDisplayPrefs({ zoom: -40 }).zoom, S.ZOOM_MIN, "a negative zoom clamps up");
eq(S.normalizeDisplayPrefs({ zoom: 900 }).zoom, S.ZOOM_MAX, "an absurd zoom clamps down");
eq(S.normalizeDisplayPrefs({ fontSize: "18" }).fontSize, S.DEFAULT_DISPLAY.fontSize, "a stringified text size falls back to the default");
eq(S.normalizeDisplayPrefs({ fontSize: null }).fontSize, S.DEFAULT_DISPLAY.fontSize, "a null text size falls back to the default");
eq(S.normalizeDisplayPrefs({ zoom: NaN }).zoom, S.DEFAULT_DISPLAY.zoom, "NaN zoom falls back to the default");
eq(S.normalizeDisplayPrefs({ zoom: Infinity }).zoom, S.DEFAULT_DISPLAY.zoom, "infinite zoom falls back to the default");
eq(S.normalizeDisplayPrefs({ fontSize: 17.6 }).fontSize, 18, "a fractional text size rounds to a whole pixel");

/* ── Enum fields reject unknown values ────────────────────────────── */
eq(S.normalizeDisplayPrefs({ lineSpacing: "wide" }).lineSpacing, "cozy", "an unknown line spacing falls back to the default");
eq(S.normalizeDisplayPrefs({ fontFamily: "mono" }).fontFamily, "serif", "an unknown typeface falls back to the default");
eq(S.normalizeDisplayPrefs({ width: "narrow" }).width, "normal", "an unknown reading width falls back to the default");
eq(S.normalizeDisplayPrefs({ lineSpacing: "relaxed" }).lineSpacing, "relaxed", "a known line spacing is kept");
eq(S.normalizeDisplayPrefs({ fontFamily: "sans" }).fontFamily, "sans", "a known typeface is kept");

/* Every enum value must have a line height, or the reader renders without one. */
for (const value of S.LINE_SPACINGS) {
  ok(typeof S.LINE_HEIGHTS[value] === "number" && S.LINE_HEIGHTS[value] > 1, `line spacing "${value}" has a line height`);
}
/* Every normalized value must resolve to a real line height. */
ok(S.LINE_HEIGHTS[S.normalizeDisplayPrefs({ lineSpacing: "garbage" }).lineSpacing] > 1, "a rejected line spacing still resolves to a line height");

/* ── Load / save round trip through localStorage ──────────────────── */
const store = new Map();
globalThis.window = {
  localStorage: {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  },
};

eq(S.loadDisplayPrefs(), S.DEFAULT_DISPLAY, "an empty localStorage loads the defaults");

S.saveDisplayPrefs({ fontSize: 19, zoom: 130, fontFamily: "sans", lineSpacing: "relaxed", width: "wide" });
eq(S.loadDisplayPrefs(), { fontSize: 19, zoom: 130, fontFamily: "sans", lineSpacing: "relaxed", width: "wide" }, "a saved bundle loads back unchanged");

S.saveDisplayPrefs({ fontSize: 999, zoom: 1, fontFamily: "mono", lineSpacing: "huge", width: "?" });
const clamped = S.loadDisplayPrefs();
eq(clamped.fontSize, S.FONT_SIZE_MAX, "save clamps a bad text size before it is stored");
eq(clamped.zoom, S.ZOOM_MIN, "save clamps a bad zoom before it is stored");
eq(clamped.fontFamily, "serif", "save rejects an unknown typeface");
eq(clamped.lineSpacing, "cozy", "save rejects an unknown line spacing");
eq(clamped.width, "normal", "save rejects an unknown reading width");

store.set(S.DISPLAY_STORAGE_KEY, '{"fontSize":0,"zoom":0,"lineSpacing":"nope"}');
const recovered = S.loadDisplayPrefs();
eq(recovered.fontSize, S.FONT_SIZE_MIN, "a corrupted stored bundle recovers a usable text size");
eq(recovered.zoom, S.ZOOM_MIN, "a corrupted stored bundle recovers a usable zoom");
ok(Number.isFinite((recovered.zoom / 100) * recovered.fontSize), "the reader's font-size arithmetic stays finite after recovery");

/* A storage that throws (private mode) must not break the reader. */
globalThis.window = {
  localStorage: {
    getItem: () => { throw new Error("denied"); },
    setItem: () => { throw new Error("denied"); },
  },
};
eq(S.loadDisplayPrefs(), S.DEFAULT_DISPLAY, "a throwing localStorage loads the defaults");
S.saveDisplayPrefs({ ...S.DEFAULT_DISPLAY });

/* No window at all (SSR) must not throw. */
delete globalThis.window;
eq(S.loadDisplayPrefs(), S.DEFAULT_DISPLAY, "SSR without a window loads the defaults");
S.saveDisplayPrefs({ ...S.DEFAULT_DISPLAY });

if (failures.length) {
  console.error(`test:reader-display FAILED (${failures.length})`);
  for (const f of failures) console.error(" - " + f);
  process.exit(1);
}
console.log("test:reader-display ok: defaults, clamping, enum fallbacks, save/load round trip");
