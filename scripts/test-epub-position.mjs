#!/usr/bin/env node
/**
 * A saved epub position must not land a student in a chapter they never read -
 * `npm run test:epub-position`.
 *
 * The position is an epubjs CFI, which is positional: it addresses a place in
 * the spine. A republished book keeps the file key, so the stored string can
 * outlive the book it was taken in. Two failure shapes, and only the first was
 * handled: a CFI that stops resolving (the reader falls back to page one), and
 * a CFI that still resolves but now points at different content - the quiet
 * one, where the student resumes somewhere unrelated and nothing explains it.
 *
 * The position therefore carries the section href it was taken in, and the
 * reader resumes only when that section is still in the book.
 */
import { runNpx } from "./lib/npx.mjs";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

const OUT = "out/.epub-position.cjs";
runNpx(["esbuild", "src/lib/osler/epub/position.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${OUT}`, "--log-level=error"]);
const { parseSavedEpubPosition, shouldResumePosition } = createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const check = (ok, msg) => { if (!ok) failures.push(msg); };

// ── parsing ────────────────────────────────────────────────────────────────
check(parseSavedEpubPosition(null) === null, "no stored value must mean no position");
check(parseSavedEpubPosition("") === null, "an empty value must mean no position");
check(parseSavedEpubPosition("not json") === null, "a corrupt value must mean no position, not a crash");
check(parseSavedEpubPosition(JSON.stringify({})) === null, "a record with no cfi is unusable");
check(parseSavedEpubPosition(JSON.stringify({ cfi: "" })) === null, "an empty cfi is unusable");
{
  const legacy = parseSavedEpubPosition(JSON.stringify({ cfi: "epubcfi(/6/4!/2/1:0)", updatedAt: 1 }));
  check(legacy?.cfi === "epubcfi(/6/4!/2/1:0)", "a cfi must survive parsing");
  check(legacy?.href === undefined, "a legacy record has no href");
  const modern = parseSavedEpubPosition(JSON.stringify({ cfi: "epubcfi(/6/4!/2/1:0)", href: "chapter3.xhtml", updatedAt: 2 }));
  check(modern?.href === "chapter3.xhtml", "the section href must survive parsing");
  check(modern?.percent === undefined, "a record written before the resume strip has no percent");
  check(modern?.chapter === undefined, "a record written before the resume strip has no chapter");
  // Resume-strip fields: percent is clamped, the chapter label is capped,
  // and junk from a synced payload is dropped rather than displayed.
  const strip = parseSavedEpubPosition(JSON.stringify({ cfi: "epubcfi(/6/4!/2/1:0)", percent: 42, chapter: "  Cardiology  ", updatedAt: 3 }));
  check(strip?.percent === 42, "the recorded percent must survive parsing");
  check(strip?.chapter === "Cardiology", "the recorded chapter label must survive parsing");
  check(parseSavedEpubPosition(JSON.stringify({ cfi: "x", percent: 140 }))?.percent === 100, "percent must clamp to 100");
  check(parseSavedEpubPosition(JSON.stringify({ cfi: "x", percent: -5 }))?.percent === 0, "percent must clamp to 0");
  check(parseSavedEpubPosition(JSON.stringify({ cfi: "x", percent: "42" }))?.percent === undefined, "a non-numeric percent must be dropped");
  check(parseSavedEpubPosition(JSON.stringify({ cfi: "x", chapter: "   " }))?.chapter === undefined, "a blank chapter label must be dropped");
  check((parseSavedEpubPosition(JSON.stringify({ cfi: "x", chapter: "y".repeat(500) }))?.chapter ?? "").length === 200, "the chapter label must be capped");
}

// ── resuming ───────────────────────────────────────────────────────────────
{
  const saved = { cfi: "epubcfi(/6/4!/2/1:0)", href: "chapter3.xhtml" };
  check(shouldResumePosition(saved, (href) => href === "chapter3.xhtml") === true, "a position in a section that still exists must resume");
  check(shouldResumePosition(saved, () => false) === false, "a position whose section is gone must NOT resume");
  check(
    shouldResumePosition(saved, (href) => href !== "chapter3.xhtml") === false,
    "a republished book with different sections must not resume the old cfi",
  );
  // A legacy record has no href to check, so it resumes on its cfi alone -
  // the pre-existing behaviour, kept so an upgrade does not lose places.
  check(shouldResumePosition({ cfi: "epubcfi(/6/4!/2/1:0)" }, () => false) === true, "a legacy record still resumes");
  check(shouldResumePosition(null, () => true) === false, "no record must not resume");
}

// ── the reader is wired to it ──────────────────────────────────────────────
const reader = readFileSync("src/components/osler/epub-reader.tsx", "utf8");
check(reader.includes("shouldResumePosition(saved, hasSection)"), "the reader must validate the position before resuming");
check(/const startCfi = resume && saved \? saved\.cfi : null;/.test(reader), "an unusable position must not be displayed");
check(/opened\.book\.spine\.get\(href\)/.test(reader), "the check must be against the book that just opened");
check(/library\.epub\.positionReset/.test(reader), "the reader must say when a saved place was dropped");
check(/settings\.set\(epubProgressKey\(fileKey\), ""\)/.test(reader), "a dropped position must be cleared, not retried on every open");
check(/\.\.\.\(href \? \{ href \} : \{\}\)/.test(reader), "the position must record its section href");
check(/\.\.\.\(percent !== null \? \{ percent \} : \{\}\)/.test(reader), "the position must record its percent for the resume strip");
check(/\.\.\.\(chapter \? \{ chapter \} : \{\}\)/.test(reader), "the position must record its chapter label for the resume strip");
// The chapter/percent recorded with a CFI must describe that CFI: computed
// in onRelocated from its own href/index, and cleared on a book switch so a
// previous book's chapter can never be written into the next book's record.
check(/activeChapterIndex\(chaptersRef\.current, href, index\)/.test(reader), "the chapter label must be resolved inside onRelocated");
check(!/pendingChapterRef\.current = \(chapterIndex/.test(reader), "the chapter label must not be mirrored from a previous render");
check(/pendingChapterRef\.current = "";/.test(reader), "a book switch must clear the pending chapter");
check(/pendingPercentRef\.current = null;/.test(reader), "a book switch must clear the pending percent");
{
  const strip = readFileSync("src/components/osler/next-action-strip.tsx", "utf8");
  check(strip.includes("aria-label={`${eyebrow}: ${title}`}"), "the strip section must name the book/video it resumes");
  check(strip.includes("[unicode-bidi:isolate]"), "the strip title must be bidi-isolated, not dir=auto on the paragraph");
  const library = readFileSync("src/components/osler/library.tsx", "utf8");
  check(/pos\.percent >= 100/.test(library), "a finished (100%) book must not surface as in progress");
}
for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  const text = readFileSync(dict, "utf8");
  check(text.includes('"library.epub.positionReset"'), `${dict} is missing library.epub.positionReset`);
  check(text.includes('"library.resume.continue"'), `${dict} is missing library.resume.continue`);
  check(text.includes('"videos.resume.at"'), `${dict} is missing videos.resume.at`);
}

if (failures.length) {
  console.error(`FAIL - ${failures.length} epub position problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("OK  - a saved position is resumed only while its section still exists");
