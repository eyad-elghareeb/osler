/**
 * Exam-mode settings gating comes from ONE list (src/lib/osler/exam-settings.ts).
 * Run: npm run test:exam-settings
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const esbuild = (await import("esbuild")).default ?? (await import("esbuild"));
let failures = 0;
const check = (n, c, d) => { if (c) console.log(`  ok   ${n}`); else { failures++; console.log(`  FAIL ${n}${d ? " :: " + d : ""}`); } };
const read = (f) => fs.readFileSync(f, "utf8");

const DIR = ".exam-settings-build";
let m;
try {
  await esbuild.build({ entryPoints: ["src/lib/osler/exam-settings.ts"], bundle: true, format: "cjs", platform: "node", outdir: DIR, logLevel: "silent" });
  m = require(path.resolve(DIR, "exam-settings.js"));
} finally { fs.rmSync(DIR, { recursive: true, force: true }); }

const L = m.EXAM_LOCKED_SETTINGS;
check("list locks the timer low-time warning", L.includes("timerWarnSec"));
check("list still locks interfaceMode, autoSubmit, autoAdvance, allowRetry, confirmFinish, showTimer",
  ["interfaceMode", "autoSubmit", "autoAdvance", "allowRetry", "confirmFinish", "showTimer"].every((k) => L.includes(k)));
check("every locked key has a reason", L.every((k) => typeof m.EXAM_LOCKED_REASONS[k] === "string" && m.EXAM_LOCKED_REASONS[k].length > 10));
check("scrolling is not locked (not asked for)", !m.settingLockedDuringExam("scrolling"));

const defaults = { fontSize: 17, autoSubmit: true, autoAdvance: false, allowRetry: false, confirmFinish: true, timerWarnSec: 300, interfaceMode: "osler", scrolling: true, textAffectsChoices: false };
check("resetPatch exists", typeof m.resetPatch === "function");
if (typeof m.resetPatch === "function") {
  const exam = m.resetPatch(defaults, true);
  check("exam reset omits every locked key", L.every((k) => !(k in exam)), Object.keys(exam).join(","));
  check("exam reset still resets the unlocked keys", exam.fontSize === 17 && exam.scrolling === true && exam.textAffectsChoices === false);
  check("normal reset returns every default", JSON.stringify(m.resetPatch(defaults, false)) === JSON.stringify(defaults));
}
const T = { mode: "timed" };
check("sessionIsExamMode: running timed attempt", m.sessionIsExamMode(T) === true);
check("sessionIsExamMode: review, completed, tutor, null are not exam mode",
  !m.sessionIsExamMode({ mode: "timed", isReview: true }) && !m.sessionIsExamMode({ mode: "timed", completedAt: 1 }) && !m.sessionIsExamMode({ mode: "tutor" }) && !m.sessionIsExamMode(null));

// Wiring: the three places read the one list.
const panel = read("src/components/osler/quiz-settings-panel.tsx");
const uw = read("src/components/osler/qbank/urworld/urworld-view.tsx");
const studio = read("src/components/osler/qbank-studio/index.tsx");
check("panel imports the shared list", /from "@\/lib\/osler\/exam-settings"/.test(panel));
check("panel has no bare `!examMode &&` gates left", !/\{!examMode &&/.test(panel));
for (const k of ["interfaceMode", "autoSubmit", "autoAdvance", "allowRetry", "confirmFinish", "timerWarnSec"]) {
  check(`panel gates ${k} through the list`, new RegExp(`locked\\("${k}"\\)`).test(panel));
}
check("panel reset keeps locked keys in exam mode", /reset\(examMode\)/.test(panel));
check("urworld modal imports the shared list", /from "@\/lib\/osler\/exam-settings"/.test(uw));
check("urworld modal has no hardcoded settingsLocked expression", !/const settingsLocked = isTimed/.test(uw));
for (const k of ["interfaceMode", "showTimer", "autoSubmit", "autoAdvance"]) {
  check(`urworld gates ${k} through the list`, new RegExp(`settingLocked\\("${k}"\\)`).test(uw));
}
check("studio derives examMode from sessionIsExamMode", /examMode=\{sessionIsExamMode\(session\)\}/.test(studio));
console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
