#!/usr/bin/env node
// Black-box parity harness for the clean-room fx-991ES PLUS engine.
//
// Method (see README.md): the same physical key codes are pressed
// into two engines — the ROM oracle (the student's own firmware
// running in the ROM core, supplied locally, never committed) and
// the clean-room WASM — and the observable LCD frames (512-byte
// VRAM, 96x31 dots + indicator row) are compared dot for dot.
// Nothing here reads firmware internals: keys in, LCD out.
//
// Usage:
//   FX_ROM=/path/to/rom.bin node harness.mjs [options]
// Options:
//   --sequences <file>   TSV denominator (default sequences.tsv)
//   --round <n>          only run one round
//   --topic <name>       only run one topic
//   --id <id>            only run one sequence (implies --dump)
//   --dump               print ASCII ROM(+)/clean(-) diff per sequence
//   --json <file>        write the full report as JSON
//   --record <file>      append exact sequences as frame-corpus lines
//   --clean-wasm <file>  clean-room WASM (default: shipped asset)
//   --rom-core <file>    ROM core WASM (default: shipped asset)
//   --key-gap <n>        oracle instructions between keys (default 120000)
//   --ratchet <file>     fail if counts regress vs ratchet.json
//
// Classification per sequence, from a settle scan (both engines are
// sampled while time advances after the last key, so cursor blink
// phase cannot manufacture a diff):
//   exact       min dot diff 0 over the scan
//   blink       min dot diff <= 20 and a cursor toggles in the scan
//   ac-break    oracle LCD shows its AC Break screen (long compute
//               interrupted by this press path; pins no behaviour)
//   diff        settled mismatch, min dot diff <= 200
//   big         settled mismatch, min dot diff > 200
import { readFileSync, writeFileSync, appendFileSync, existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../../..");

// Physical key codes, shared with tests/manual_corpus.rs.
// S:x = SHIFT+x, A:x = ALPHA+x, #nnn = raw code.
export const KEY = {
  "0": 100, "1": 0, "2": 16, "3": 32, "4": 1, "5": 17, "6": 33,
  "7": 2, "8": 18, "9": 34, "=": 96, "+": 48, "-": 64, "*": 49,
  "/": 65, ".": 99, "(": 35, ")": 51, NEG: 4, EXP: 98, Ans: 97,
  SD: 67, "M+": 83, ENG: 19, CALC: 6, int: 22, frac: 5, sqrt: 21,
  sq: 37, pow: 53, log: 69, ln: 85, deg: 20, hyp: 36, sin: 52,
  cos: 68, tan: 84, xinv: 70, logbase: 86, AC: 66, DEL: 50,
  MODE: 71, left: 38, right: 55, up: 39, down: 54, RCL: 3,
  ON: 255, SHIFT: 7, ALPHA: 23,
  A: 4, B: 20, C: 36, D: 52, E: 68, F: 84, X: 51, Y: 67, e: 98,
  hexA: 4, hexB: 20, hexC: 36, hexD: 52, hexE: 68, hexF: 84,
};
export function codes(keys) {
  const out = [];
  for (const tok of keys.trim().split(/\s+/).filter(Boolean)) {
    if (tok.startsWith("S:")) out.push(7, ...codes(tok.slice(2)));
    else if (tok.startsWith("A:")) out.push(23, ...codes(tok.slice(2)));
    else if (tok in KEY) out.push(KEY[tok]);
    else if (/^#\d+$/.test(tok)) out.push(+tok.slice(1));
    else throw new Error(`unknown key token ${tok}`);
  }
  return out;
}

// The oracle's AC Break screen, recorded black-box (EQN quadratic
// solve, final "=" held through the settle gap). Only rows 18..31
// (the "AC Break" text) are matched; the rest of that frame carries
// the interrupted screen and varies by sequence.
const AC_BREAK_FRAME_B64 = "AAAAAAAAACAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQ4B4AAAgAAAAAAAAAAAAAKRARWOOJAAAAAAAAAAAAAEUAHmUQSgAAAAAAAAAAAAB9ABFB88wAAAAAAAAAAAAARRARQQRKAAAAAAAAAAAAAETgHkDjyQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAOEOOAAAOAAAAMAAAAAAAACCkQgADETljjhAAAAAAAAAhFAIAAxAFlBEQAAAAAAAAIfQCAAAQPRQfEAAAAAAAACEUQgADEUUUUBAAAAAAAAA5E44AAw49E444AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA4A44A4A4AgAAAAAAAAAAAIGCIMCMROeOAAAAAAAAAACDgiDgjEESEQAAAAAAAAAAh4Ig8IBdEhEAAAAAAAAAAIOCIOCMRRJRAAAAAAAAAADhjjjDjDzhjgAAAAAAAAAA=";
const acBreak = Buffer.from(AC_BREAK_FRAME_B64, "base64");
export function isAcBreak(frame) {
  let diff = 0;
  for (let row = 18; row < 32; row++)
    for (let i = 0; i < 16; i++) {
      let v = frame[row * 16 + i] ^ acBreak[row * 16 + i];
      while (v) { diff += v & 1; v >>= 1; }
    }
  return diff <= 4;
}

export function dotDiff(a, b) {
  let d = 0;
  for (let i = 0; i < 512; i++) {
    let v = a[i] ^ b[i];
    while (v) { d += v & 1; v >>= 1; }
  }
  return d;
}
export function asciiDiff(rom, clean) {
  const out = [];
  for (let r = 0; r < 32; r++) {
    let line = "";
    for (let x = 0; x < 96; x++) {
      const bit = 0x80 >> (x & 7);
      const on = rom[r * 16 + (x >> 3)] & bit;
      const o = clean[r * 16 + (x >> 3)] & bit;
      line += on && o ? "#" : on ? "+" : o ? "-" : ".";
    }
    if (/[#+ -]/.test(line.replaceAll(".", "")))
      out.push(`${String(r).padStart(2)} ${line}`);
  }
  return out.join("\n");
}
function toggles(frames) {
  let n = 0;
  for (let i = 0; i < 512; i++) {
    let seen = 0;
    for (const f of frames) seen |= f[i] === frames[0][i] ? 1 : 2;
    if (seen === 3) n++;
  }
  return n;
}

function shippedAsset(prefix) {
  const dir = join(REPO, "public/assets/calculator");
  const name = readdirSync(dir).find((f) => f.startsWith(prefix) && f.endsWith(".wasm"));
  if (!name) throw new Error(`no ${prefix}*.wasm under ${dir}`);
  return join(dir, name);
}
export function makeRunner({ romPath, romCorePath, cleanWasmPath, keyGap = 120000 }) {
  const romBytes = readFileSync(romPath);
  const romMod = new WebAssembly.Module(readFileSync(romCorePath));
  const cleanMod = new WebAssembly.Module(readFileSync(cleanWasmPath));
  const screen = (ex) =>
    new Uint8Array(ex.memory.buffer, ex.fx_screen_ptr(), ex.fx_screen_len()).slice();
  return function runSeq(keys, { settleSteps = 12, settleStep = 20000 } = {}) {
    const rom = new WebAssembly.Instance(romMod, {}).exports;
    new Uint8Array(rom.memory.buffer).set(romBytes, rom.fx_rom_ptr());
    rom.fx_init();
    rom.fx_run(1000000);
    const clean = new WebAssembly.Instance(cleanMod, {}).exports;
    clean.fx_init();
    let acBreakMid = false;
    for (const code of codes(keys)) {
      if (code === 255) { rom.fx_reset(); clean.fx_reset(); }
      else { rom.fx_press_code(code); clean.fx_press_code(code); }
      rom.fx_run(keyGap);
      clean.fx_run(keyGap);
      // A compute interrupted mid-sequence (then AC/paging) pins no
      // settled behaviour either; remember it for classification.
      if (isAcBreak(screen(rom))) acBreakMid = true;
    }
    const romFrames = [screen(rom)];
    const cleanFrames = [screen(clean)];
    for (let i = 0; i < settleSteps; i++) {
      rom.fx_run(settleStep);
      clean.fx_run(settleStep);
      romFrames.push(screen(rom));
      cleanFrames.push(screen(clean));
    }
    let min = Infinity, argmin = [0, 0];
    romFrames.forEach((rf, i) =>
      cleanFrames.forEach((cf, j) => {
        const d = dotDiff(rf, cf);
        if (d < min) { min = d; argmin = [i, j]; }
      }));
    const acBreakSeen = acBreakMid || romFrames.some(isAcBreak);
    const blinkToggles = Math.max(toggles(romFrames), toggles(cleanFrames));
    const cls = min === 0 ? "exact"
      : acBreakSeen ? "ac-break"
      : min <= 20 && blinkToggles > 0 ? "blink"
      : min <= 200 ? "diff" : "big";
    let resultText = "";
    if (clean.fx_result_len)
      resultText = new TextDecoder().decode(
        new Uint8Array(clean.memory.buffer, clean.fx_result_ptr(), clean.fx_result_len()));
    return {
      cls, min, finalDiff: dotDiff(romFrames[0], cleanFrames[0]),
      blinkToggles, acBreakSeen, resultText,
      rom: romFrames[argmin[0]], clean: cleanFrames[argmin[1]],
      romFinal: romFrames[0], cleanFinal: cleanFrames[0],
    };
  };
}

function parseArgs(argv) {
  const opts = { sequences: join(HERE, "sequences.tsv") };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dump") opts.dump = true;
    else if (a.startsWith("--")) opts[a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = argv[++i];
    else throw new Error(`unknown argument ${a}`);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const romPath = process.env.FX_ROM;
  if (!romPath || !existsSync(romPath)) {
    console.error("FX_ROM must point at your own firmware file (never committed).");
    process.exit(2);
  }
  const runSeq = makeRunner({
    romPath,
    romCorePath: opts.romCore || shippedAsset("fx991es-core-"),
    cleanWasmPath: opts.cleanWasm || shippedAsset("fx991es-cleanroom-"),
    keyGap: +(opts.keyGap || 120000),
  });
  let seqs = readFileSync(opts.sequences, "utf8").split("\n")
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => { const [round, topic, id, keys, note] = l.split("\t");
      return { round: +round, topic, id, keys, note }; });
  if (opts.round) seqs = seqs.filter((s) => s.round === +opts.round);
  if (opts.topic) seqs = seqs.filter((s) => s.topic === opts.topic);
  if (opts.id) { seqs = seqs.filter((s) => s.id === opts.id); opts.dump = true; }
  const report = [];
  const counts = {};
  const recorded = new Set();
  let recordedCount = 0;
  if (opts.record && existsSync(opts.record))
    for (const line of readFileSync(opts.record, "utf8").split("\n"))
      if (line && !line.startsWith("#")) recorded.add(line.split("\t")[3]);
  const t0 = Date.now();
  for (const s of seqs) {
    const r = runSeq(s.keys);
    counts[r.cls] = (counts[r.cls] || 0) + 1;
    report.push({ ...s, cls: r.cls, min: r.min, finalDiff: r.finalDiff,
      blinkToggles: r.blinkToggles, resultText: r.resultText });
    console.log(`${r.cls}\t${r.min}\t${r.finalDiff}\t${s.round}\t${s.topic}\t${s.id}\t${s.keys}\t[${r.resultText.replaceAll("\n", " / ")}]`);
    if (opts.dump) console.log("ROM(+) vs clean(-), #=both\n" + asciiDiff(r.rom, r.clean));
    // Record only final-frame exact sequences (the frame corpus
    // renders once after the last key, no settle scan), and skip
    // key sequences the corpus already pins.
    if (opts.record && r.finalDiff === 0) {
      const codeList = codes(s.keys).join(",");
      if (!recorded.has(codeList)) {
        recorded.add(codeList);
        const line = ["parity", `parity/${s.id}`, s.id,
          codeList, Buffer.from(r.romFinal).toString("base64").replace(/=+$/, "")].join("\t");
        appendFileSync(opts.record, line + "\n");
        recordedCount++;
      }
    }
  }
  const summary = { total: seqs.length, counts, ms: Date.now() - t0 };
  console.log(`TOTAL ${summary.total} ${JSON.stringify(counts)} ${summary.ms}ms`);
  if (opts.record) console.log(`recorded ${recordedCount} new exact frames`);
  if (opts.json) writeFileSync(opts.json, JSON.stringify({ summary, report }, null, 2));
  if (opts.ratchet) {
    const ratchet = JSON.parse(readFileSync(opts.ratchet, "utf8"));
    const exact = counts.exact || 0;
    const settled = (counts.diff || 0) + (counts.big || 0);
    let failed = false;
    if (seqs.length < ratchet.minTotal) { console.error(`ratchet: total ${seqs.length} < ${ratchet.minTotal}`); failed = true; }
    if (!opts.round && !opts.topic && !opts.id) {
      if (exact < ratchet.minExact) { console.error(`ratchet: exact ${exact} < ${ratchet.minExact}`); failed = true; }
      if (settled > ratchet.maxSettledDiffs) { console.error(`ratchet: settled diffs ${settled} > ${ratchet.maxSettledDiffs}`); failed = true; }
    }
    if (failed) process.exit(1);
    console.log("ratchet ok");
  }
}
if (import.meta.url === `file://${process.argv[1]}`) main();
