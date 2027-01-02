#!/usr/bin/env node
/**
 * Scientific calculator plugin logic - `npm run test:calculator`.
 *
 * CLAIM: runs: the bundled calculator.ts settings clamping, firmware
 * inspection (synthetic images only — never a real ROM) and key data,
 * plus calculator-copy.ts BCD/expression extraction from synthetic RAM,
 * return the values asserted below, and the display stabilizer swaps
 * frames directly (no old/new overlap) while holding a rapidly
 * toggling cursor; reads: the calculator surface source carries no
 * focus ring around the body, the body is SVG redrawn from the original artwork with every legend as outlined paths (no <text>) and
 * yellow COPY above =, both WASM cores carry their
 * SHA-256 prefix in their filenames, and loading a ROM selects and
 * persists the ROM engine with no accept filter on the file input.
 */
const CLAIM = "runs: the bundled calculator settings, synthetic firmware inspection, key data, copy extraction, plugin copy lookup and display frame stabilizer for the inputs asserted below; reads: the calculator surface source carries no focus ring around the body, the body is SVG redrawn from the original artwork (no embedded raster image, no <text> elements, no font dependency) with yellow COPY printed above = as outlined paths, is served under a versioned URL so cached old artwork cannot persist, both WASM cores are served under content-hashed filenames matching their SHA-256 so cached old cores cannot persist and loading a ROM selects and persists the ROM engine with no iOS-hostile accept filter on the firmware input, the cover reference renders only on the full page with no bundled or hotlinked cover photo, and no calculator code, strings, assets or tests remain outside plugins/calculator/ beyond the documented host connection points";
import { runNpx } from "../../../scripts/lib/npx.mjs";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

const OUT = "out/.calculator.cjs";
import { mkdirSync, writeFileSync } from "node:fs";
mkdirSync("out", { recursive: true });
writeFileSync("out/.calculator-entry.ts",
  "export * from '../plugins/calculator/src/calculator';\n" +
  "export * from '../plugins/calculator/src/calculator-copy';\n" +
  "export * from '../plugins/calculator/src/strings';\n");
runNpx([
  "esbuild", "out/.calculator-entry.ts", "--bundle", "--platform=node",
  "--format=cjs", `--outfile=${OUT}`, "--log-level=error",
]);
const C = createRequire(import.meta.url)(`../../../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  if (actual !== expected) failures.push(`${label}: expected ${expected}, got ${actual}`);
};

// Settings: defaults, string select round-trip, garbage fallback.
eq(C.calculatorSettings({}).speed, 32, "default speed 32x");
eq(C.calculatorSettings({ speed: "8" }).speed, 8, "string speed parses");
eq(C.calculatorSettings({ speed: 3 }).speed, 32, "unknown speed falls back");
eq(C.calculatorSettings({ haptic: false }).haptic, false, "haptic off respected");
eq(C.calculatorSettings({ copyFormat: "expression" }).copyFormat, "expression", "copy format");
eq(C.calculatorSettings({ copyFormat: "x" }).copyFormat, "result", "copy format fallback");
eq(C.calculatorSettings({}).engine, "wasm", "WASM engine is the default");
eq(C.calculatorSettings({ engine: "rom" }).engine, "rom", "ROM engine opt-in");
eq(C.calculatorSettings({ engine: "x" }).engine, "wasm", "unknown engine falls back to WASM");
eq(C.calculatorSettings({}).darkMode, false, "dark mode off by default");
eq(C.calculatorSettings({ darkMode: true }).darkMode, true, "dark mode opt-in");
eq(C.calculatorSettings({ darkMode: "yes" }).darkMode, false, "dark mode garbage falls back");
if (C.CALCULATOR_LCD_COLORS.dark.paper === C.CALCULATOR_LCD_COLORS.light.paper || C.CALCULATOR_LCD_COLORS.dark.ink === C.CALCULATOR_LCD_COLORS.light.ink) failures.push("dark LCD palette is not reversed");

// Firmware inspection on synthetic images.
const synthetic = (stamp) => {
  const rom = new Uint8Array(C.FIRMWARE_SIZE);
  for (let i = 0; i < stamp.length; i += 1) rom[0x1fff4 + i] = stamp.charCodeAt(i);
  return rom;
};
eq(C.inspectFirmware(synthetic("CY-847A")).ok, true, "2nd edition stamp accepted");
eq(C.inspectFirmware(synthetic("CY-847A")).info.code, 2, "2nd edition model code");
eq(C.inspectFirmware(synthetic("LY727XA")).info.code, 1, "Ver.4 model code");
eq(C.inspectFirmware(new Uint8Array(100)).reason, "size", "wrong size refused");
eq(C.inspectFirmware(synthetic("XXXXXXX")).reason, "stamp", "unknown stamp refused");

// Key data sanity: 50 hit areas inside the body, unique labels.
eq(C.CALCULATOR_KEYS.length, 50, "50 key hit areas");
eq(new Set(C.CALCULATOR_KEYS.map((k) => k[5])).size, 50, "unique key labels");
for (const [, x, y, w, h, label] of C.CALCULATOR_KEYS) {
  if (x < 0 || y < 0 || x + w > C.CALCULATOR_BODY.width || y + h > C.CALCULATOR_BODY.height) {
    failures.push(`key ${label} escapes the body`);
  }
}

// Copy extraction from the clean-room core result text.
eq(C.calculatorCopyText({ resultText: () => "3" }, "result"), "3", "result copy");
eq(C.calculatorCopyText({ resultText: () => "1/3" }, "result"), "1/3", "exact copy");
eq(C.calculatorCopyText({ resultText: () => "" }, "result"), null, "no result, no copy");
if (!C.CALCULATOR_WASM_URL.includes("cleanroom")) failures.push("calculator does not load the clean-room core");
if (!C.CALCULATOR_ROM_WASM_URL.includes("fx991es-core")) failures.push("ROM engine core URL missing");
// Both cores are served under content-hashed filenames: /assets/* is
// day-fresh/week-stale in _headers and stale-while-revalidate in the
// service worker, so an unversioned URL keeps serving the old core
// to devices that cached it (stale MODE menu/fractions on device
// while the server WASM was current). The hash in the name must be
// the file's real SHA-256 prefix, so rebuilding a core without
// renaming it (and its URL) fails here instead of on a student's
// device. The old unversioned files must not come back either.
for (const [url, label] of [
  [C.CALCULATOR_WASM_URL, "clean-room"],
  [C.CALCULATOR_ROM_WASM_URL, "ROM"],
]) {
  const match = /^\/assets\/calculator\/(fx991es-(?:cleanroom|core)-([0-9a-f]{12})\.wasm)$/.exec(url);
  if (!match) {
    failures.push(`${label} core URL is not content-hashed: ${url}`);
    continue;
  }
  const path = `plugins/calculator/assets/${match[1]}`;
  if (!existsSync(path)) {
    failures.push(`${label} core file missing at ${path}`);
    continue;
  }
  const digest = createHash("sha256").update(readFileSync(path)).digest("hex");
  if (!digest.startsWith(match[2])) {
    failures.push(`${label} core filename hash ${match[2]} != file SHA-256 ${digest.slice(0, 12)}; rename the artifact and its URL`);
  }
}
for (const stale of ["fx991es-cleanroom.wasm", "fx991es-core.wasm"]) {
  if (existsSync(`plugins/calculator/assets/${stale}`)) {
    failures.push(`unversioned calculator core ${stale} is back; it would be cached stale for a week`);
  }
}
// Loading a ROM selects + persists the ROM engine (the generic
// settings select only stages until Save, so load-then-pick without
// Save silently kept the clean-room engine), and the firmware file
// input carries no accept filter for iOS Safari to grey the .bin out.
const calcSettings = readFileSync("plugins/calculator/src/settings.tsx", "utf8");
if (!calcSettings.includes('savePluginSettings(CALCULATOR_PLUGIN_ID, { engine: "rom" })') ||
    !calcSettings.includes('calculatorEngine().setEngine("rom")')) {
  failures.push("loading a ROM does not select and persist the ROM engine");
}
if (!calcSettings.includes('savePluginSettings(CALCULATOR_PLUGIN_ID, { engine: "wasm" })') ||
    !calcSettings.includes('calculatorEngine().setEngine("wasm")')) {
  failures.push("removing the ROM does not switch back to the clean-room engine");
}
if (/accept=/.test(calcSettings)) {
  failures.push("firmware file input has an accept filter; iOS Safari greys out .bin files it does not recognise");
}
// One Open button in the settings modal: the host must not repeat the
// calculator/Upsilon widget actions beside their own settings section.
const pluginsSection = readFileSync("src/components/osler/settings/plugins-section.tsx", "utf8");
if (!pluginsSection.includes('a.kind === "page" || a.kind === "widget"')) {
  failures.push("settings modal repeats calculator widget open buttons");
}
const manifest = JSON.parse(readFileSync("plugins/calculator/manifest.json", "utf8"));
const engineSetting = manifest.contributes.settings.find((x) => x.key === "engine");
if (engineSetting?.default !== "wasm") failures.push("manifest engine default is not wasm");

// The body itself is the surface: focusing it for keyboard entry must not
// paint a blue frame around the artwork.
const surface = readFileSync("plugins/calculator/src/surface.tsx", "utf8");
if (/focused\s*&&\s*"ring-|ring-primary\/50/.test(surface)) {
  failures.push("calculator surface paints a focus ring around the body");
}
// The global :focus-visible outline must not frame the calculator
// surface: it auto-focuses for keyboard entry and the outline
// outranked outline-none, painting a blue frame around the body on
// desktop. The surface opts out through the host's generic
// focus-visible:outline-none guard — no calculator-specific rule may
// live in globals.css (plugin code stays in the plugin folder).
const globals = readFileSync("src/app/globals.css", "utf8");
if (!surface.includes("osler-calculator-surface") ||
    !surface.includes("focus-visible:outline-none") ||
    globals.includes("osler-calculator")) {
  failures.push("calculator surface does not opt out of the global focus outline generically");
}
// Corners clip to the artwork silhouette, and the page carries a
// floating button that opens the draggable widget.
if (!surface.includes("overflow-hidden") || !surface.includes('borderRadius: "11.3% / 7.3%"')) {
  failures.push("calculator surface top corners do not match the bottom radius");
}
// Annunciator strip as printed on the real display: exact label
// order, black-box row-0 bits (scroll triangles and Disp included),
// S/A/D/R/G boxed, fixed measured positions — never equal slots.
eq(C.CALCULATOR_STATUS.map(([label]) => label).join(" "),
  "S A M STO RCL STAT CMPLX MAT VCT D R G FIX SCI Math \u25bc \u25b2 Disp",
  "annunciator strip label order");
eq(C.CALCULATOR_STATUS.map(([, byte, mask]) => `${byte}:${mask}`).join(" "),
  "0:16 0:4 1:16 1:2 2:64 3:64 4:128 5:64 5:2 7:32 7:2 8:16 8:1 9:32 10:64 10:8 11:128 11:16",
  "annunciator strip row-0 bits");
eq(C.CALCULATOR_STATUS.filter(([, , , , , kind]) => kind === "box").map(([label]) => label).join(""),
  "SADRG", "boxed annunciators");
if (surface.includes("CALCULATOR_STATUS.length") && surface.includes("slot")) {
  failures.push("annunciator strip regressed to equal slots");
}
// LCD dots must paint in ink explicitly: a face with no annunciator
// lit (MODE 0 QR check) never enters the strip loop, so an inherited
// fillStyle is still the paper colour and the screen renders empty.
if (!surface.includes("ctx.fillStyle = colors.ink;\n      ctx.fill(dots);")) {
  failures.push("LCD dots do not set ink before painting; no-annunciator faces render empty");
}
const calcLogic = readFileSync("plugins/calculator/src/calculator.ts", "utf8");
if (!calcLogic.includes('CALCULATOR_BODY_URL = "/assets/calculator/body-v8.svg"')) {
  failures.push("calculator body is not the versioned SVG; devices keep the cached raster artwork");
}
const pluginPage = readFileSync("plugins/calculator/src/page.tsx", "utf8");
if (!pluginPage.includes("openCalculatorWidget()") || !pluginPage.includes('tc("sciCalc.float")')) {
  failures.push("calculator page has no floating button opening the widget");
}
// The float button lives in the top-end pill cluster beside copy, in
// the same pill style — not as a separate labelled bottom button, so
// the bottom band is only the safe-area gutter.
if (!pluginPage.includes("PLUGIN_PAGE_PILL_BUTTON") || pluginPage.includes("bottom-[calc(1rem")) {
  failures.push("calculator float button is not a pill beside the copy button");
}
if (!pluginPage.includes("pt-14") || !pluginPage.includes("pb-[calc(0.5rem+var(--osler-bottom-inset,0px))]")) {
  failures.push("calculator page chrome bands missing; frame can overlap pills");
}
// The cover reference (constants/conversions/quick keys from inside
// the sliding cover) belongs to the full page only: the floating
// widget must not grow it, and the retailer cover photo Eyad
// supplied is never bundled or hotlinked — facts only, own layout.
const coverReference = readFileSync("plugins/calculator/src/cover-reference.tsx", "utf8");
const widget = readFileSync("plugins/calculator/src/widget.tsx", "utf8");
if (!pluginPage.includes("CalculatorCoverReference") || !pluginPage.includes('tc("sciCalc.cover")')) {
  failures.push("calculator page has no cover-reference toggle/panel");
}
if (widget.includes("CoverReference") || widget.includes("sciCalc.cover")) {
  failures.push("floating widget carries the cover reference; it is full-page only");
}
if (/joyroombd|https?:\/\//.test(coverReference)) {
  failures.push("cover reference bundles or hotlinks an external cover image");
}

// Frame swap is atomic: a wholesale switch (SHIFT+9 clear menu) must
// present only the new frame in the same update — the old frame's
// steady dots are not held over it. A rapidly toggling dot (the text
// cursor, whose raw phase aliases at speed) is presented through a
// regular wall-clock blink gate; a slow blink is not gated.
{
  const stab = new C.CalculatorDisplayStabilizer();
  const frameA = new Uint8Array(512); frameA[16] = 0xff; frameA[17] = 0xf0;
  const frameB = new Uint8Array(512); frameB[64] = 0x0f; frameB[65] = 0xff;
  stab.update(frameA, 1000);
  eq(stab.disp[16], 0xff, "frame A presented");
  stab.update(frameA, 1016);
  stab.update(frameB, 1032);
  eq(stab.disp[16], 0, "frame A dots gone in the swap update, no overlap");
  eq(stab.disp[17], 0, "frame A second byte gone in the swap update");
  eq(stab.disp[64], 0x0f, "frame B presented in the swap update");
  // Cursor: one dot toggling every few ms (the aliased raw phase at
  // speed) is held through its sampled off phases inside the blink
  // gate's on-phase.
  const cursorOn = new Uint8Array(frameB); cursorOn[100] = 0x80;
  let now = 2000;
  for (let i = 0; i < 8; i += 1) {
    stab.update(cursorOn, now); now += 4;
    stab.update(frameB, now); now += 4;
  }
  eq(stab.disp[100], 0x80, "rapidly toggling cursor held in blink on-phase");
  // Blink timing is exact and regular: 500 ms on, 500 ms off from the
  // key press, however jittered the frame times and sampled raw
  // phases are. Feed alternating raw phases at irregular intervals
  // and check the presented dot against wall time alone.
  eq(C.CALCULATOR_BLINK_HALF_PERIOD_MS, 500, "blink half-period is 500ms (2Hz toggle)");
  const gate = new C.CalculatorDisplayStabilizer();
  gate.noteKey(10000);
  const jitter = [16, 33, 8, 50, 16, 16, 41, 12, 27, 16, 60, 9];
  let t = 10000;
  let rawPhase = false;
  let transitions = [];
  let prevPresented = 0;
  while (t < 13000) {
    rawPhase = !rawPhase;
    gate.update(rawPhase ? cursorOn : frameB, t);
    const presented = gate.disp[100];
    // Once rapid toggling is established (first ~100 ms), the
    // presented phase is a pure function of wall time.
    if (t >= 10100) {
      const expectOn = Math.floor((t - 10000) / 500) % 2 === 0;
      eq(presented, expectOn ? 0x80 : 0, `blink phase at ${t}ms`);
      if (presented !== prevPresented) transitions.push(t);
    }
    prevPresented = presented;
    t += jitter[transitions.length % jitter.length] + (t % 7);
  }
  // Transitions land on the first sampled tick at/after each exact
  // 500 ms boundary — never early, never a frame-phase late.
  for (const boundary of [10500, 11000, 11500, 12000, 12500]) {
    if (!transitions.some((x) => x >= boundary && x < boundary + 70)) {
      failures.push(`no blink transition at ${boundary}ms boundary (got ${transitions.join(",")})`);
    }
  }
  // Aliased samples: once rapid toggling is established, a sampled
  // raw off-phase lasting the rest of the gate on-phase must not
  // delay or shorten it (the 30 fps video case: presented phase is
  // wall time alone, no lit sample or hold required).
  const aliased = new C.CalculatorDisplayStabilizer();
  aliased.noteKey(30000);
  for (let i = 0; i < 8; i += 1) {
    aliased.update(i % 2 ? frameB : cursorOn, 30000 + i * 16);
  }
  aliased.update(frameB, 30200); // raw sampled off, gate on-phase
  eq(aliased.disp[100], 0x80, "aliased raw off does not hide cursor in on-phase");
  aliased.update(frameB, 30516); // gate off-phase
  eq(aliased.disp[100], 0, "gate off-phase hides cursor");
  // The clean-room clock samples VRAM between execution slices so
  // rapid toggling is observable inside every display frame.
  if (!calcLogic.includes("Math.min(budget, 10000)")) {
    failures.push("clean-room clock does not slice fx_run; cursor phase aliases per frame");
  }
  // Both clocks cap a frame at the same 12ms deadline and drop the
  // accumulator past it: at 32x after a 120ms stall the clean-room
  // budget alone is ~115 slices plus a VRAM scan each, which must
  // not run to completion inside one frame. Two deadline sites
  // (ROM + clean-room) and three accumulator drops (both deadlines
  // plus stopClock).
  const deadlines = calcLogic.split("performance.now() + 12").length - 1;
  const accDrops = calcLogic.split("this.acc = 0;").length - 1;
  if (deadlines !== 2 || accDrops !== 3) {
    failures.push(`calculator clocks lost the shared frame deadline (deadlines=${deadlines}, accDrops=${accDrops})`);
  }
  // A key press restarts the blink in its on-phase.
  gate.noteKey(12700);
  gate.update(cursorOn, 12716);
  eq(gate.disp[100], 0x80, "key press restarts blink on-phase");
  // A dot that toggled rapidly then settled is steady content again:
  // the gate stops blinking it once the toggling is stale.
  const settled = new C.CalculatorDisplayStabilizer();
  settled.noteKey(20000);
  for (let i = 0; i < 8; i += 1) {
    settled.update(i % 2 ? frameB : cursorOn, 20000 + i * 16);
  }
  settled.update(cursorOn, 20600); // blink off-phase, toggling stale
  eq(settled.disp[100], 0x80, "settled dot not blinked by the gate");
  // Slow blink: transitions far apart are a genuine off, not held.
  const blink = new C.CalculatorDisplayStabilizer();
  const blinkOn = new Uint8Array(512); blinkOn[100] = 0x80;
  blink.update(blinkOn, 1000);
  blink.update(new Uint8Array(512), 2000);
  eq(blink.disp[100], 0, "slowly blinking dot not held");
  blink.reset();
  eq(blink.disp[100], 0, "reset clears the presented frame");
  // Cursor render optimisation: unchanged presented frame reports no
  // change so the clock/surface skip repainting; a real change does.
  const opt = new C.CalculatorDisplayStabilizer();
  eq(opt.update(frameA, 3000), true, "first frame is a change");
  eq(opt.update(frameA, 3016), false, "identical frame is not a change");
  eq(opt.update(frameB, 3032), true, "swapped frame is a change");
  // Double cursor (Eyad): a key that moves the cursor must not
  // leave the old position gated on beside the new one. The old
  // dots stop toggling but stayed classified rapid for the recency
  // window, and the gate (restarted on by the key) presented them
  // for up to 250 ms on almost every press, at every speed/fps.
  {
    const move = new C.CalculatorDisplayStabilizer();
    const at = (byte) => { const f = new Uint8Array(512); f[byte] = 0xff; return f; };
    const blank = new Uint8Array(512);
    move.noteKey(40000);
    for (let i = 0; i < 8; i += 1) move.update(i % 2 ? blank : at(100), 40000 + i * 8);
    eq(move.disp[100], 0xff, "cursor gated on before the move");
    // Key lands: glyph appears at the old cell, cursor now at 101.
    move.noteKey(41000);
    const moved = at(101); moved[100] = 0x18; // typed glyph, steady
    move.update(moved, 41000);
    eq(move.disp[100], 0x18, "vacated cursor position is steady glyph in the press update, no ghost");
    eq(move.disp[101], 0xff, "new cursor presented in the press update");
    // Slices after the press: new cursor toggles raw, old cell steady.
    for (let i = 0; i < 8; i += 1) {
      const f = i % 2 ? (() => { const g = new Uint8Array(512); g[100] = 0x18; return g; })() : moved;
      move.update(f, 41008 + i * 8);
      eq(move.disp[100], 0x18, `no ghost cursor beside the new one (slice ${i})`);
    }
    eq(move.disp[101], 0xff, "new cursor gated on after toggling");
    // Gate off-phase hides the new cursor; the ghost stays dead.
    const off = new Uint8Array(512); off[100] = 0x18;
    move.update(off, 41516);
    eq(move.disp[101], 0, "gate off-phase hides moved cursor");
    eq(move.disp[100], 0x18, "vacated cell stays steady in gate off-phase");
    // Template-slot move (fraction numerator -> denominator, out of
    // a radicand): the cursor lands on dots the template already
    // lit, or in a small slot whose canonical phase is off, so no
    // steady dot changes at all — the immediate key alone must
    // still kill the old slot's cursor in that update.
    const slot = new C.CalculatorDisplayStabilizer();
    slot.noteKey(50000, true);
    for (let i = 0; i < 8; i += 1) slot.update(i % 2 ? blank : at(100), 50000 + i * 8);
    slot.noteKey(51000, true);
    slot.update(blank, 51000); // old cursor off, new small cursor canonical-off
    eq(slot.disp[100], 0, "old template-slot cursor dies with no steady change");
    slot.update(blank, 51008);
    eq(slot.disp[100], 0, "old template-slot cursor stays dead");
    // ROM queue: the key is noted at press time but delivered
    // inside the clock later. Blink toggles while it waits must not
    // consume the pending reset or ungate the still-current cursor;
    // the delivery update (steady content changes) kills the ghost.
    const rom = new C.CalculatorDisplayStabilizer();
    rom.noteKey(80000);
    for (let i = 0; i < 8; i += 1) rom.update(i % 2 ? blank : at(100), 80000 + i * 8);
    rom.noteKey(80100); // queued, not yet delivered (within recency)
    rom.update(blank, 80108); // raw cursor sampled off while waiting
    eq(rom.disp[100], 0xff, "queued ROM key does not ungate the current cursor");
    const delivered = at(101); delivered[100] = 0x18;
    rom.update(delivered, 80116); // delivery moves the cursor
    eq(rom.disp[100], 0x18, "ROM delivery update kills the vacated cursor");
    // Cursor disappears (= result, menu): no gated ghost on the
    // new screen, even though the old dots are still rapid-classified.
    const gone = new C.CalculatorDisplayStabilizer();
    gone.noteKey(60000);
    for (let i = 0; i < 8; i += 1) gone.update(i % 2 ? blank : at(100), 60000 + i * 8);
    gone.noteKey(61000);
    gone.update(at(200), 61000); // result screen, no cursor
    eq(gone.disp[100], 0, "no ghost cursor on the result screen");
    gone.update(at(200), 61100);
    eq(gone.disp[100], 0, "ghost does not return inside the recency window");
    // A lone status indicator without a key (scroll arrow, mode
    // bit) must not ungate a cursor that did not move.
    const ind = new C.CalculatorDisplayStabilizer();
    ind.noteKey(70000);
    for (let i = 0; i < 8; i += 1) ind.update(i % 2 ? blank : at(100), 70000 + i * 8);
    const withInd = at(100); withInd[0] = 0x10;
    ind.update(withInd, 70100); // raw cursor on + indicator
    const indOff = new Uint8Array(512); indOff[0] = 0x10;
    ind.update(indOff, 70108); // raw cursor sampled off, gate on
    eq(ind.disp[100], 0xff, "status indicator does not ungate the cursor");
  }
}

// Floating widget is clean (Eyad): no X/copy/insert buttons on the
// body — SHIFT+AC plays the power-off fade and closes, SHIFT+= copies. The page pills (CalculatorActionButtons) stay.
{
  const surface = readFileSync("plugins/calculator/src/surface.tsx", "utf8");
  if (surface.includes("sciCalc.close") || /\bX\b.*lucide|lucide.*\bX\b/.test(surface)) {
    failures.push("floating calculator still carries an X close button");
  }
  if (!surface.includes("poweringOff") || !surface.includes("code === 66")) {
    failures.push("SHIFT+AC power-off close is not hooked");
  }
  if (!surface.includes("shiftEqualsCopy") || !surface.includes("copyCalculatorResult")) {
    failures.push("SHIFT+= copy is not hooked");
  }
  // The SHIFT+AC power-off timer is stored and cleared on unmount,
  // and presses are ignored while it runs: an unstored timer would
  // survive an Escape-close + reopen inside the fade window, then
  // toggle SHIFT on the shared engine and close the fresh widget.
  if (
    !surface.includes("powerOffTimer.current = window.setTimeout")
    || !surface.includes("window.clearTimeout(powerOffTimer.current)")
    || !surface.includes("if (poweringOffRef.current) return;")
  ) {
    failures.push("SHIFT+AC power-off timer is not stored/cleared or presses are not ignored while powering off");
  }
  // No dead chrome prop on the surface or at its call sites: the
  // body is the whole window on both the page and the widget.
  if (surface.includes("_chrome") || surface.includes("chrome?:")) {
    failures.push("CalculatorSurface still carries the dead chrome prop");
  }
  if (pluginPage.includes('chrome="none"') || widget.includes('chrome="')) {
    failures.push("a CalculatorSurface call site still passes the dead chrome prop");
  }
}

// Body artwork is real vector SVG redrawn from the old PNG: same
// 548x1041 geometry as the hit areas, clean key shapes, and every
// legend (including Osler's yellow COPY above = for SHIFT+=) as
// outlined paths. Eyad's rule: text is paths, never <text> elements,
// so there is no font dependency and nothing renders differently
// per device.
{
  const body = readFileSync("plugins/calculator/assets/body-v8.svg", "utf8");
  if (!body.includes(`viewBox="0 0 ${C.CALCULATOR_BODY.width} ${C.CALCULATOR_BODY.height}"`)) {
    failures.push("calculator SVG viewBox does not match the key hit-area geometry");
  }
  if (/<image\b|(?:href|xlink:href)=["']https?:/i.test(body)) {
    failures.push("calculator SVG embeds or references raster/external artwork");
  }
  if (/<text\b|font-family/i.test(body)) {
    failures.push("calculator SVG carries <text> or a font dependency; legends must be outlined paths");
  }
  const generator = readFileSync(
    "plugins/calculator/scripts/generate-body-svg.py", "utf8");
  if (!generator.includes('legend("COPY", YELLOW, 458, 904')) {
    failures.push("yellow COPY is not printed above the equals key");
  }
  // Eyad's rule: a function the engine implements keeps its printed
  // legend, even when a reference photo omits it (PreAns was removed
  // that way once). Removing one of these needs the function gone too.
  for (const working of [
    'legend("PreAns", PINK, 389, 904', 'legend("GCD", PINK, 383, 744',
    'legend("LCM", PINK, 476.5, 744', 'legend("Int", PINK, 387, 824',
    'legend("Intg", PINK, 479, 824', 'legend("FACT", YELLOW, 143, 523',
    '("VERIFY", 273.5, 50, 246, 301)', 'legend("STAT/DIST", YELLOW, 90.5, 824',
    'legend("÷R", PINK, 101.5, 456',
  ]) {
    if (!generator.includes(working)) {
      failures.push(`working-function legend missing from body generator: ${working}`);
    }
  }
  // The first function row has four keys, not six: the middle slots
  // are the D-pad down lobe (Eyad caught two extra buttons there).
  if (!generator.includes("if row == 0 and col in (2, 3):")) {
    failures.push("generator draws the two extra buttons under the down arrow again");
  }
  for (const stale of ["body.png", "body-v2.png", "body-v3.svg", "body-v4.svg", "body-v5.svg", "body-v6.svg", "body-v7.svg"]) {
    if (existsSync(`plugins/calculator/assets/${stale}`)) {
      failures.push(`raster calculator body ${stale} is back beside the SVG`);
    }
  }
}

// Plugin-folder boundary (Eyad): ALL calculator code, page shape/UI,
// assets, crates, strings and tests live in plugins/calculator/; core
// keeps only universal connection points (host dispatch registry,
// widget/settings mounts, cache/CSP rules, script entries). Nothing
// calculator-specific may drift back out.
{
  for (const gone of [
    "crates/fx991es-cleanroom", "crates/fx991es-core",
    "src/components/osler/calculator.tsx", "src/lib/osler/calc-engine.ts",
    "scripts/test-calculator.mjs", "scripts/test-calc-engine.mjs",
  ]) {
    if (existsSync(gone)) failures.push(`${gone} is back outside plugins/calculator/`);
  }
  for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
    if (/"(?:sciCalc|calculator)\./.test(readFileSync(dict, "utf8"))) {
      failures.push(`${dict} carries calculator strings; they live in plugins/calculator/src/strings.ts`);
    }
  }
  const hostPage = readFileSync("plugins/_host/plugin-page.tsx", "utf8");
  if (hostPage.includes("calculator/src") || hostPage.includes("CALCULATOR_")) {
    failures.push("host plugin-page hardcodes the calculator; dispatch goes through first-party-pages registry");
  }
  // Consent honesty: the optional ROM alone is 131,072 bytes in
  // IndexedDB, so a 0-byte quota on the consent screen was false.
  if (!(manifest.storageQuotaBytes >= 131072)) {
    failures.push(`manifest storageQuotaBytes ${manifest.storageQuotaBytes} understates the stored ROM`);
  }
  // Served assets are a build-time copy of the plugin folder's assets.
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  for (const chain of ["build", "dev"]) {
    if (!pkg.scripts[chain].includes("plugins/calculator/scripts/copy-assets.mjs")) {
      failures.push(`package.json ${chain} does not copy calculator assets from the plugin folder`);
    }
  }
  // Offline install snapshot must expire even with a future stamp:
  // a clock-skewed/corrupted `at` must not make a revoked or
  // kill-switched install immortal offline.
  if (!readFileSync("plugins/calculator/src/install.ts", "utf8").includes("age < -60_000")) {
    failures.push("install snapshot does not reject future stamps");
  }
  if (!readFileSync(".gitignore", "utf8").includes("public/assets/calculator/")) {
    failures.push("public/assets/calculator copy is not gitignored");
  }
  // Plugin copy: both languages, interpolation, Arabic bidi isolation.
  eq(C.calculatorCopy("en", "sciCalc.title"), "Scientific calculator", "en copy");
  if (!C.calculatorCopy("ar", "sciCalc.title").includes("حاسبة")) failures.push("ar copy missing");
  const loaded = C.calculatorCopy("ar", "sciCalc.firmwareLoaded", { model: "fx-991ES PLUS C", build: "v5" });
  if (!loaded.includes("\u2066fx-991ES PLUS C\u2069")) failures.push("ar copy does not bidi-isolate substitutions");
  if (!C.calculatorCopy("en", "sciCalc.cleanRoomHelp").includes("loaded once")) {
    failures.push("offline copy overclaims first-load offline use");
  }
}

if (failures.length) {
  console.error(`FAIL - ${CLAIM}`);
  for (const failure of failures) console.error(`       ${failure}`);
  process.exit(1);
}
console.log(`OK  - ${CLAIM}`);