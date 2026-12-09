/**
 * Pure-function check of the flashcard → note-text transform against REAL card
 * content from the live osler-mu61 instance.
 *
 * This exists because the local fixture and production author images
 * differently. The fixture uses `image` / `backImage` FIELDS; every sampled live
 * pack inlines raw HTML `<img src="paste-….jpg">` into `back` / `extra` and uses
 * zero markdown images. A browser check written against the fixture alone
 * passes while the production shape goes unhandled — so the fixture's shape is
 * tested here too, and the live shape is fetched rather than paraphrased.
 *
 * Run:  node osler-note-text.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const TS = (await import("esbuild")).default ?? (await import("esbuild"));
await TS.build({
  entryPoints: ["src/lib/osler/flashcard-note-text.ts", "src/lib/osler/flashcard-card.ts"],
  bundle: true,
  format: "cjs",
  platform: "node",
  outdir: ".nt-build",
  external: ["react"],
  logLevel: "silent",
});
const N = require(path.resolve(".nt-build/flashcard-note-text.js"));
const C = require(path.resolve(".nt-build/flashcard-card.js"));

const fails = [];
const log = (ok, m) => { console.log(`${ok ? "PASS" : "FAIL"}  ${m}`); if (!ok) fails.push(m); };
const IMG_ONLY = "[image card]";

// ── Live content, fetched through the MCP mirror's exported samples ────────
// Two real cards, verbatim from content-files/flashcard/ent/ear/1-anatomy…/cards.json
const LIVE_BASIC = {
  id: "sem9-1703931754573",
  front: "What's the Length of **External Auditory Canal** in adults ?",
  back: '24 mm\n\n<img src="paste-37c758c07304a5190a2ec010fc1c401480816db0.jpg">',
};
const LIVE_CLOZE = {
  id: "sem9-1703931826230",
  type: "cloze",
  text: "The Auricle is composed of a sheet of {{c1::Fibro-elastic cartilage}}",
  extra: '\n*The covering skin is **closely adherent** to the perichondrium on the lateral surface*\n\n<img src="paste-708256da7f2d7f30ea469c14b3217256f2f96b1c.jpg">',
};
const LIVE_MULTI_IMG = {
  id: "sem9-1703932762839",
  front: "Mention Parts of** Tympanic Membrane**",
  back: '1. The larger part: pars tensa\n\n2. The smaller uppermost part: pars flaccida\n\n<img src="paste-2712d2cbb32b7c0248d2cb0bc97b2448755f313a.jpg"><img src="paste-7e3c5f30abd0fc2c7e283ecf5c550098d5c4cb63.jpg">',
};

const noHtml = (s, label) =>
  log(!/<[a-z/][^>]*>/i.test(s), `${label}: no raw HTML tag (${JSON.stringify(s.slice(0, 70))})`);

console.log("── live basic card ──");
const b1 = N.cardNoteBody(LIVE_BASIC, IMG_ONLY);
console.log("   body:", JSON.stringify(b1));
log(b1.includes("24 mm"), "live basic: the answer text survives");
log(b1.includes("---"), "live basic: front and back are separated by a rule");
noHtml(b1, "live basic");
log(/Length of External Auditory Canal in adults/.test(N.cardNoteTitle(LIVE_BASIC)), "live basic: title drops markdown bold");
log(!N.hasOnlyImages(LIVE_BASIC), "live basic: has text, so not image-only");

console.log("── live cloze card ──");
const b2 = N.cardNoteBody(LIVE_CLOZE, IMG_ONLY);
console.log("   body:", JSON.stringify(b2));
log(b2.includes("Fibro-elastic cartilage"), "live cloze: the deletion is filled in as prose");
log(!b2.includes("{{"), "live cloze: no template syntax left");
log(b2.includes("closely adherent"), "live cloze: `extra` is kept (it is where the elaboration lives)");
noHtml(b2, "live cloze");

console.log("── live card with two inline images ──");
const b3 = N.cardNoteBody(LIVE_MULTI_IMG, IMG_ONLY);
console.log("   body:", JSON.stringify(b3));
noHtml(b3, "live multi-img");
log(b3.includes("pars tensa") && b3.includes("pars flaccida"), "live multi-img: both text parts survive");

console.log("── fixture shape (image FIELDS, markdown image) ──");
const f1 = N.cardNoteBody({ id: "f1", front: "Look", back: "![Sample ECG tracing](sample-ecg.svg)" }, IMG_ONLY);
console.log("   body:", JSON.stringify(f1));
log(f1.endsWith("Sample ECG tracing") && !f1.includes("!["), `markdown alt text is kept, not the markup (${JSON.stringify(f1)})`);
log(f1.startsWith("Look"), "the front is still there too");
// Genuinely textless cards: no front, image as an attachment or inline HTML.
const f2 = N.cardNoteBody({ id: "f2", front: "", image: { src: "x.png", alt: "" } }, IMG_ONLY);
log(f2 === IMG_ONLY, `an image-only card says so instead of making a blank note (${JSON.stringify(f2)})`);
log(N.hasOnlyImages({ id: "f3", front: "", image: { src: "x.png" } }), "attached image with no text reads as image-only");
log(N.hasOnlyImages({ id: "f3b", front: "", back: '<img src="x.jpg">' }), "inline HTML image with no text also reads as image-only");
log(!N.hasOnlyImages({ id: "f3c", front: "Q?", back: '<img src="x.jpg">' }), "an inline image does NOT make a card with text image-only");
log(!N.hasOnlyImages({ id: "f4", front: "", image: { src: "x.png", alt: "An ECG" } }), "an image WITH alt is not image-only");
log(f2 !== "" , "an image-only card never yields an empty note");
const f3 = N.cardNoteBody({ id: "f5", type: "cloze", text: "A {{c1::b}} B {{c2::d}}" }, IMG_ONLY);
log(!f3.includes("{{") && f3.includes("b") && f3.includes("d"), `multi-blank cloze fills every deletion (${JSON.stringify(f3)})`);

console.log("── expandCards: the de-dup unit count ──");
const units = C.expandCards([LIVE_BASIC, LIVE_CLOZE, { id: "m", type: "cloze", text: "{{c1::x}} and {{c2::y}}" }]);
log(units.length === 4, `2 basic + 1 single-blank cloze + 1 double-blank = 4 units (${units.length})`);
log(units.map((u) => u.reviewId).join(",").includes("m::c1,m::c2"), "a cloze's units carry per-index review ids");
log(new Set(units.map((u) => u.reviewId)).size === units.length, "review ids are unique");
const bare = C.expandCards([{ id: "b", type: "cloze", text: "no deletions here" }]);
log(bare.length === 1 && bare[0].clozeIdx === null, "a cloze card with no deletions still yields one basic unit");
log(C.expandCards([LIVE_CLOZE, LIVE_CLOZE, LIVE_CLOZE]).every((u) => u.clozeIdx === 1), "cloze detection is not defeated by repeated .test() calls (no /g lastIndex)");

console.log("── stripImages directly ──");
log(N.stripImages('a<br>b') === "a<br>b", "non-image HTML is left alone (not our business to strip)");
log(N.stripImages("<picture><img src='x'></picture>text") === "text", "a <picture> wrapper goes whole");
log(N.stripImages("x\n\n\n\ny") === "x\n\ny", "runs of blank lines collapse rather than leaving a hole");

fs.rmSync(".nt-build", { recursive: true, force: true });
console.log(`\n${fails.length === 0 ? "ALL CHECKS PASSED" : `${fails.length} FAILURE(S)`}`);
process.exit(fails.length === 0 ? 0 : 1);
