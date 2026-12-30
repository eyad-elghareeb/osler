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
 * focus ring around the body and the body artwork has no grey wedges
 * outside the LCD frame corners.
 */
const CLAIM = "runs: the bundled calculator settings, synthetic firmware inspection, key data, copy extraction and display frame stabilizer for the inputs asserted below; reads: the calculator surface source carries no focus ring around the body, the body artwork has no grey wedges outside the LCD frame corners, is served under a versioned URL so cached old artwork cannot persist, and a body-colour backing hides the frame corners, and the cover reference renders only on the full page with no bundled or hotlinked cover photo";
import { runNpx } from "./lib/npx.mjs";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { PNG } from "pngjs";

const OUT = "out/.calculator.cjs";
import { mkdirSync, writeFileSync } from "node:fs";
mkdirSync("out", { recursive: true });
writeFileSync("out/.calculator-entry.ts",
  "export * from '../plugins/calculator/src/calculator';\n" +
  "export * from '../plugins/calculator/src/calculator-copy';\n");
runNpx([
  "esbuild", "out/.calculator-entry.ts", "--bundle", "--platform=node",
  "--format=cjs", `--outfile=${OUT}`, "--log-level=error",
]);
const C = createRequire(import.meta.url)(`../${OUT}`);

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

// Copy extraction from synthetic RAM (layouts verified on real firmware).
const ramWith = (result, expression, display = "") => {
  const ram = new Uint8Array(3584);
  ram[0xfe] = 0x03; // result shown
  ram[0x100] = 0xaa; // S<->D state: decode the register
  ram.set(result, 0x140);
  for (let i = 0; i < expression.length; i += 1) ram[0x154 + i] = expression.charCodeAt(i);
  for (let i = 0; i < display.length; i += 1) ram[0x398 + i] = display.charCodeAt(i);
  return { ramView: () => ram };
};
// 1+2=3, 7×8=56, 1/3, -0.001, 1e20, exact-form refusal, zero.
eq(C.calculatorCopyText(ramWith([0x03,0,0,0,0,0,0,0,0x00,0x01], "1+2"), "expression"), "1+2 = 3", "1+2 copy");
eq(C.calculatorCopyText(ramWith([0x05,0x60,0,0,0,0,0,0,0x01,0x01], "7" + String.fromCharCode(0x4e) + "8"), "expression"), "7×8 = 56", "7x8 copy");
eq(C.calculatorCopyText(ramWith([0x03,0x33,0x33,0x33,0x33,0x33,0x33,0x33,0x99,0x00], ""), "result"),
   "0.333333333333333", "1/3 copy");
eq(C.calculatorCopyText(ramWith([0x01,0,0,0,0,0,0,0,0x97,0x05], ""), "result"), "-0.001", "negative small copy");
eq(C.calculatorCopyText(ramWith([0x01,0,0,0,0,0,0,0,0x20,0x01], ""), "result"), "1e20", "large copy");
eq(C.calculatorCopyText(ramWith([0x80,0,0,0x01,0,0x02,0x01,0x01,0x01,0], ""), "result"), "√2", "exact surd copy");
eq(C.calculatorCopyText(ramWith([0x03,0,0,0,0,0,0,0,0,0x01], "1+2"), "expression"), "1+2 = 3", "gated copy");
const editing = ramWith([0x03,0,0,0,0,0,0,0,0,0x01], "2+3");
editing.ramView()[0xfe] = 0x01;
eq(C.calculatorCopyText(editing, "expression"), null, "stale result refused while editing");
eq(C.calculatorCopyText(ramWith(new Array(10).fill(0), "0"), "result"), "0", "zero copy");
eq(C.calculatorCopyText({ ramView: () => null }, "result"), null, "no engine, no copy");

// The body itself is the surface: focusing it for keyboard entry must not
// paint a blue frame around the artwork.
const surface = readFileSync("plugins/calculator/src/surface.tsx", "utf8");
if (/focused\s*&&\s*"ring-|ring-primary\/50/.test(surface)) {
  failures.push("calculator surface paints a focus ring around the body");
}
// The global :focus-visible outline must exempt the calculator
// surface too: it auto-focuses for keyboard entry and the outline
// outranked outline-none, painting a blue frame around the body on
// desktop.
const globals = readFileSync("src/app/globals.css", "utf8");
if (!surface.includes("osler-calculator-surface") ||
    !globals.includes(":not(.osler-calculator-surface)")) {
  failures.push("global focus outline is not exempted for the calculator surface");
}
// Corners clip to the artwork silhouette, and the page carries a
// floating button that opens the draggable widget.
if (!surface.includes("overflow-hidden") || !surface.includes('borderRadius: "11.3% / 7.3%"')) {
  failures.push("calculator surface top corners do not match the bottom radius");
}
// The LCD black frame is repainted in CSS over the artwork frame so
// no pale wedge can show outside its rounded corners on device.
if (!surface.includes('left: "7.6642%"') || !surface.includes('borderRadius: "2.55cqw"')) {
  failures.push("calculator LCD frame is not repainted over the artwork");
}
if (!surface.includes('background: "#20242a"')) {
  failures.push("calculator LCD frame has no body-colour backing; cached artwork wedges can show through its corners");
}
const calcLogic = readFileSync("plugins/calculator/src/calculator.ts", "utf8");
if (!calcLogic.includes('CALCULATOR_BODY_URL = "/assets/calculator/body-v2.png"')) {
  failures.push("calculator body artwork URL is not versioned; devices keep the cached old artwork");
}
const pluginPage = readFileSync("plugins/_host/plugin-page.tsx", "utf8");
if (!pluginPage.includes("openCalculatorWidget()") || !pluginPage.includes('t("sciCalc.float")')) {
  failures.push("calculator page has no floating button opening the widget");
}
// The float button lives in the top-end pill cluster beside copy, in
// the same pill style — not as a separate labelled bottom button, so
// the bottom band is only the safe-area gutter.
if (!pluginPage.includes("CALCULATOR_PILL_BUTTON") || pluginPage.includes("bottom-[calc(1rem")) {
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
if (!pluginPage.includes("CalculatorCoverReference") || !pluginPage.includes('t("sciCalc.cover")')) {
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
// steady dots are not held over it. Only a rapidly toggling dot (the
// text cursor) is held steady; a slow blink is not.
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
  // Cursor: one dot toggling every few ms stays presented through its
  // off phases once the rapid toggling is established.
  const cursorOn = new Uint8Array(frameB); cursorOn[100] = 0x80;
  let now = 2000;
  for (let i = 0; i < 8; i += 1) {
    stab.update(cursorOn, now); now += 4;
    stab.update(frameB, now); now += 4;
  }
  eq(stab.disp[100], 0x80, "rapidly toggling cursor held steady");
  // Slow blink: transitions far apart are a genuine off, not held.
  const blink = new C.CalculatorDisplayStabilizer();
  const blinkOn = new Uint8Array(512); blinkOn[100] = 0x80;
  blink.update(blinkOn, 1000);
  blink.update(new Uint8Array(512), 2000);
  eq(blink.disp[100], 0, "slowly blinking dot not held");
  blink.reset();
  eq(blink.disp[100], 0, "reset clears the presented frame");
}

// Artwork corners: the LCD frame's rounded corners must sit on the
// body colour, not on the neutral-grey square fill the artwork once
// carried outside the black frame (grey wedges at all four corners),
// and the body's own outer corners stay transparent.
{
  const body = PNG.sync.read(readFileSync("public/assets/calculator/body-v2.png"));
  eq(body.width, C.CALCULATOR_BODY.width, "body artwork width");
  eq(body.height, C.CALCULATOR_BODY.height, "body artwork height");
  let wedges = 0;
  for (const [x0, x1, y0, y1] of [[42, 63, 44, 65], [485, 505, 44, 65], [42, 63, 227, 248], [485, 505, 227, 248]]) {
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        const i = (y * body.width + x) * 4;
        const [r, g, b, a] = [body.data[i], body.data[i + 1], body.data[i + 2], body.data[i + 3]];
        if (a > 200 && r === g && g === b && r > 20) wedges += 1;
      }
    }
  }
  eq(wedges, 0, "no grey wedges outside the LCD frame corners");
  for (const [x, y] of [[0, 0], [body.width - 1, 0], [0, body.height - 1], [body.width - 1, body.height - 1]]) {
    eq(body.data[(y * body.width + x) * 4 + 3], 0, `body outer corner ${x},${y} transparent`);
  }
}

if (failures.length) {
  console.error(`FAIL - ${CLAIM}`);
  for (const failure of failures) console.error(`       ${failure}`);
  process.exit(1);
}
console.log(`OK  - ${CLAIM}`);