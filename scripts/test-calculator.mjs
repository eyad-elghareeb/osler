#!/usr/bin/env node
/**
 * Scientific calculator plugin logic - `npm run test:calculator`.
 *
 * CLAIM: runs: the bundled calculator.ts settings clamping, firmware
 * inspection (synthetic images only — never a real ROM) and key data,
 * plus calculator-copy.ts BCD/expression extraction from synthetic RAM,
 * return the values asserted below; reads: the calculator surface source
 * carries no focus ring around the body.
 */
const CLAIM = "runs: the bundled calculator settings, synthetic firmware inspection, key data and copy extraction for the inputs asserted below; reads: the calculator surface source carries no focus ring around the body";
import { runNpx } from "./lib/npx.mjs";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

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
// Corners clip to the artwork silhouette, and the page carries a
// floating button that opens the draggable widget.
if (!surface.includes("overflow-hidden") || !surface.includes("9.3% 9.3% 11.3% 11.3% / 3.5% 3.5% 7.3% 7.3%")) {
  failures.push("calculator surface does not clip to the artwork corner silhouette");
}
const pluginPage = readFileSync("plugins/_host/plugin-page.tsx", "utf8");
if (!pluginPage.includes("openCalculatorWidget()") || !pluginPage.includes('t("sciCalc.float")')) {
  failures.push("calculator page has no floating button opening the widget");
}
if (!pluginPage.includes("pt-14") || !pluginPage.includes("pb-[calc(4.75rem+var(--osler-bottom-inset,0px))]")) {
  failures.push("calculator page chrome bands missing; frame can overlap pills/floating button");
}

if (failures.length) {
  console.error(`FAIL - ${CLAIM}`);
  for (const failure of failures) console.error(`       ${failure}`);
  process.exit(1);
}
console.log(`OK  - ${CLAIM}`);
