#!/usr/bin/env node
/**
 * My Content model — `npm run test:my-content`.
 *
 * CLAIM: runs: the bundled plugins/my-content/src/model.ts validation,
 * sanitisation (every markdown destination stripped), image header
 * pixel caps, export round-trip/oversize, SRS due logic and
 * native-content conversion for the inputs asserted below (including
 * malicious import fixtures: prototype pollution, remote/SVG/
 * mismatched/oversized-pixel images, HTML); reads: the page header
 * stacks its actions on phones.
 */
const CLAIM = "runs: the bundled my-content model.ts validation, destination stripping, image header pixel caps, export round-trip/oversize, SRS due logic, native-content conversion, folder-name identity and image alt/caption cleaning for the inputs asserted below; reads: the page header stacks its actions on phones, folder deletion confirms, errors localize, tap targets, stable sub keys, inline editor folder creation and editable image text";
import { runNpx } from "../../../scripts/lib/npx.mjs";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

const OUT = "out/.my-content-model.cjs";
runNpx([
  "esbuild", "plugins/my-content/src/model.ts", "--bundle", "--platform=node",
  "--format=cjs", `--outfile=${OUT}`, "--log-level=error",
  "--alias:@/lib/osler/markdown-sanitize=./src/lib/osler/markdown-sanitize.ts",
]);
const M = createRequire(import.meta.url)(`../../../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  if (actual !== expected) failures.push(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
};
const ok = (cond, label) => { if (!cond) failures.push(label); };

// 1x1 transparent PNG.
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=";
const pngDataUrl = `data:image/png;base64,${PNG_B64}`;

/* ── Happy path: every question type + article validates ─────────────── */
const doc = {
  format: "osler-my-content",
  version: 1,
  folders: [{ name: "Cardiology" }],
  questions: [
    {
      type: "mcq", title: "MI marker", stem: "Most specific marker?",
      options: ["CK-MB", "Troponin I", "Myoglobin"], correct: 1,
      explanation: "Troponin.", folder: "Cardiology", tags: ["cardio", "Cardio"],
      difficulty: 3, images: [{ data: pngDataUrl, alt: "ECG" }],
    },
    {
      type: "multi", stem: "Pick two", options: ["a", "b", "c"], correct: [0, 2],
      scoring: "partial",
    },
    {
      type: "written", prompt: "Discuss shock", modelAnswer: "Types…",
      rubric: [{ criterion: "Types", points: 2 }, "Management"],
    },
    {
      type: "emq", theme: "Chest pain", instruction: "Choose one",
      options: ["MI", "PE", "GERD", "Pneumothorax"],
      stems: [
        { stem: "Crushing pain", correct: 0 },
        { stem: "Pleuritic + tachycardia", correct: 1 },
      ],
    },
    {
      type: "passage", passage: "A 60-year-old man…",
      questions: [
        { stem: "Diagnosis?", options: ["A", "B"], correct: 0 },
        { stem: "Next steps?", options: ["A", "B", "C"], correct: [0, 2] },
      ],
    },
  ],
  articles: [{ title: "Notes", body: "# Shock\n\nText.", folder: "New Folder" }],
};
const verdict = M.validateImport(doc, 1000);
ok(verdict.ok, `valid import refused: ${verdict.errors.join("; ")}`);
eq(verdict.items.length, 6, "item count");
eq(verdict.folders.length, 2, "unknown folder name created");
eq(verdict.items[0].tags.length, 1, "tags deduped case-insensitively");
eq(verdict.items[0].images[0].mime, "image/png", "image mime sniffed");
ok(verdict.items.every((i) => i.id === ""), "imported ids are blank for regeneration");

/* ── Malicious / invalid imports are refused atomically ──────────────── */
const bad = (mutate, label) => {
  const copy = JSON.parse(JSON.stringify(doc));
  mutate(copy);
  const v = M.validateImport(copy, 1000);
  ok(!v.ok && v.errors.length > 0, `${label} must be refused`);
};
bad((d) => { d.questions[0].correct = 9; }, "correct out of range");
bad((d) => { d.questions[0].correct = [0, 1]; }, "mcq with two correct");
bad((d) => { d.questions[0].options = ["only"]; }, "one option");
bad((d) => { d.questions[0].type = "flashcard"; }, "unknown type");
bad((d) => { d.questions[0].images = [{ data: "https://evil.example/x.png" }]; }, "remote image");
bad((d) => { d.questions[0].images = [{ data: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" }]; }, "SVG image");
bad((d) => { d.questions[0].images = [{ data: `data:image/jpeg;base64,${PNG_B64}` }]; }, "mime/bytes mismatch");
bad((d) => { d.questions = Array.from({ length: M.CAPS.importItems + 1 }, () => d.questions[0]); }, "item cap");
bad((d) => { d.format = "something-else"; }, "wrong format");
bad((d) => { d.version = 2; }, "wrong version");
const proto = JSON.parse('{"questions":[{"stem":"x","options":["a","b"],"correct":0,"__proto__":{"polluted":true}}]}');
ok(!M.validateImport(proto, 1000).ok, "__proto__ field refused");
eq({}.polluted, undefined, "prototype not polluted");
ok(!M.validateImport(null).ok, "null refused");
ok(!M.validateImport({}).ok, "empty object refused");

/* ── Text sanitisation ───────────────────────────────────────────────── */
const dirty = M.validateImport({
  questions: [{
    stem: 'Hi <script>alert(1)</script> ![x](https://evil.example/a.png) [click](https://evil.example) [bad](javascript:alert(1)) \u202Ertl',
    options: ["<b>a</b>", "b"], correct: 0,
  }],
}, 1000);
ok(dirty.ok, `dirty-but-valid import refused: ${dirty.errors.join("; ")}`);
const stem = dirty.items[0].stem;
ok(!stem.includes("<script") && !stem.includes("evil.example") && !stem.includes("javascript:"), `stem sanitised: ${stem}`);
ok(!stem.includes("\u202E"), "bidi override stripped");
/* The rest of the invisible/format set identity names refuse (soft
 * hyphen, CGJ, Hangul filler, deprecated format, braille blank) must
 * not survive import either; ZWNJ/ZWJ are orthography/emoji and stay. */
eq(M.cleanText("a\u00ADb\u034Fc\u3164d\u206Ae\u2800f", 100), "abcdef", "invisible format marks stripped");
eq(M.cleanText("می\u200Cخواهم \u{1F468}\u200D\u{1F469}", 100), "می\u200Cخواهم \u{1F468}\u200D\u{1F469}", "ZWNJ/ZWJ orthography kept");
eq(dirty.items[0].options[0], "a", "option HTML stripped");

/* Every markdown destination form, not just the inline one: reference
 * images/links, entity- or escape-obfuscated schemes, nested brackets in
 * the label, and same-origin/relative destinations all rendered as a live
 * remote <img>/<a> through the GFM pipeline (a tracking pixel / phishing
 * link in a shared import file) while cleanText's regexes only knew
 * `![x](https://…)`. Local content makes no network requests, so every
 * image is dropped and every link keeps only its label. */
for (const [input, expected, label] of [
  ["![x][r]\n\n[r]: https://evil.example/a.png", "", "reference image dropped with its definition"],
  ["[click][r]\n\n[r]: https://evil.example/phish", "click", "reference link unwrapped"],
  ["[click][]\n\n[click]: https://evil.example/phish", "click", "collapsed reference link unwrapped"],
  ["[click]\n\n[click]: https://evil.example/phish", "click", "shortcut reference link unwrapped"],
  ["![x]\n\n[x]: https://evil.example/a.png", "", "shortcut reference image dropped"],
  ["![x](&#104;ttps://evil.example/a.png)", "", "entity-obfuscated image dropped"],
  ["[click](https:\\/\\/evil.example/phish)", "click", "escape-obfuscated link unwrapped"],
  ["![a [b] c](https://evil.example/a.png)", "", "nested-bracket image dropped"],
  ["[a [b]](https://evil.example/phish)", "a [b]", "nested-bracket link unwrapped"],
  ["[![x](https://evil.example/a.png)](https://evil.example/phish)", "", "image inside link dropped"],
  ["![x](/v1/exams/abc/assets/secret.png)", "", "same-origin image dropped"],
  ["![x](images/other-pack.png)", "", "relative image dropped"],
  ["[click](/admin/users)", "click", "same-origin link unwrapped"],
  ["[click](mailto:a@evil.example)", "click", "mailto link unwrapped"],
  ["[click](https://evil.example \"title (x)\") end", "click end", "titled link unwrapped whole"],
  ["<img src=https://evil.example/a.png", "", "unterminated HTML tag dropped"],
  ["see [1] and [the note]", "see [1] and [the note]", "undefined shortcut brackets stay literal"],
  ["`[click](https://evil.example)`", "`[click](https://evil.example)`", "code span stays literal"],
  ["note [^1]\n\n[^1]: a footnote", "note [^1]\n\n[^1]: a footnote", "footnote definition kept"],
]) {
  eq(M.cleanText(input, 20_000), expected, label);
}

/* Image dimensions are read from the header BEFORE any decode: a small
 * file can declare a 16384x16384 canvas (~1 GiB decoded) and the old
 * check ran only after createImageBitmap had already allocated it. */
const pngHeader = (w, h) => {
  const b = new Uint8Array(24);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(b.buffer);
  view.setUint32(16, w); view.setUint32(20, h);
  return b;
};
eq(JSON.stringify(M.imageDimensions(pngHeader(800, 600), "image/png")), '{"width":800,"height":600}', "PNG IHDR dimensions");
eq(M.imageDimensions(pngHeader(16384, 16384), "image/png")?.width, 16384, "PNG bomb header read");
ok(M.imageTooLarge(pngHeader(16384, 16384), "image/png"), "16384x16384 refused before decode");
ok(!M.imageTooLarge(pngHeader(4032, 3024), "image/png"), "phone photo dimensions allowed");
eq(M.imageDimensions(new Uint8Array([0x89, 0x50]), "image/png"), null, "truncated header has no dimensions");
ok(M.imageTooLarge(new Uint8Array([0x89, 0x50]), "image/png"), "unreadable dimensions refused");
const gifHeader = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x40, 0x01, 0xc8, 0x00]);
eq(JSON.stringify(M.imageDimensions(gifHeader, "image/gif")), '{"width":320,"height":200}', "GIF header dimensions");
// JPEG: SOI, APP0 segment, SOF0 segment carrying height then width.
const jpegHeader = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
  0xff, 0xc0, 0x00, 0x0b, 0x08, 0x02, 0x58, 0x03, 0x20, 0x01, 0x01, 0x11, 0x00,
]);
eq(JSON.stringify(M.imageDimensions(jpegHeader, "image/jpeg")), '{"width":800,"height":600}', "JPEG SOF dimensions");
// WebP VP8X: canvas size stored as (width-1, height-1) 24-bit LE at 24/27.
const webpHeader = new Uint8Array(30);
webpHeader.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x58]);
webpHeader.set([0x1f, 0x03, 0x00, 0x57, 0x02, 0x00], 24);
eq(JSON.stringify(M.imageDimensions(webpHeader, "image/webp")), '{"width":800,"height":600}', "WebP VP8X dimensions");

/* ── Export strips ids and round-trips ───────────────────────────────── */
const folders = [{ id: "folder-1", name: "Cardiology", createdAt: 1, updatedAt: 1 }];
const stored = verdict.items.map((item, i) => ({
  ...item,
  id: `item-${i}`,
  folderId: item.folderId === "Cardiology" ? "folder-1" : null,
  images: item.images.map((img, j) => ({ id: `img-${i}-${j}`, alt: img.alt, mime: img.mime, bytes: img.bytes })),
  explanationImages: [],
  subs: item.subs?.map((s, j) => ({ ...s, id: `sub-${j}`, images: [] })),
}));
const exported = M.exportDocument(folders, stored, () => pngDataUrl);
const exportedJson = JSON.stringify(exported);
ok(!exportedJson.includes("item-0") && !exportedJson.includes("folder-1") && !exportedJson.includes("img-0"),
  "export contains no internal ids");
const roundTrip = M.validateImport(JSON.parse(exportedJson), 2000);
ok(roundTrip.ok, `export does not round-trip: ${roundTrip.errors.join("; ")}`);
eq(roundTrip.items.length, 6, "round-trip item count");

/* ── Native content conversion ───────────────────────────────────────── */
const content = M.itemsToContent(stored, folders, () => pngDataUrl, "My Content");
eq(content.type, "mixed", "content type");
eq(content.questions.length, 2, "mcq+multi questions");
eq(content.prompts.length, 1, "written prompt");
eq(content.emqs.length, 1, "emq set");
eq(content.passages.length, 1, "passage");
eq(content.emqs[0].stems[0].id, "item-3:sub-0", "emq stem pool id");
eq(content.questions[0].chapter, "Cardiology", "folder becomes chapter");
ok(!("tags" in content.questions[0]) || !content.questions[0].tags?.length,
  "tags never stamped on pool content (progress sync privacy)");
eq(M.poolIdsOf(stored[3]).join(","), "item-3:sub-0,item-3:sub-1", "poolIdsOf emq");
eq(M.poolIdsOf(stored[0]).join(","), "item-0", "poolIdsOf mcq");


/* ── Every markdown destination is stripped, labels stay ───────────── */
const destinations = [
  "![alt](/relative/img.png)",
  "![alt](img.png)",
  "[label](<https://evil.example/x>)",
  "[label](&#104;ttps://evil.example)",
  "[label](https&#58;//evil.example)",
  "[label](../relative/page.md)",
  "https://bare.example/x",
  "https&#58;//bare-entity.example/x",
  "www.bare.example",
  "<https://autolink.example>",
  "[![alt](img.png)](https://wrap.example)",
];
for (const input of destinations) {
  const out = M.cleanText(input, 1000);
  ok(!/evil\.example|bare|autolink|wrap\.example|img\.png|page\.md|https?|www\./.test(out),
    `destination stripped: ${input} -> ${out}`);
}
eq(M.cleanText("[keep me](https://evil.example)", 1000), "keep me", "link label kept");
eq(M.cleanText("![alt text](/x.png)", 1000), "", "image dropped whole");
const refDef = M.cleanText("see [a][x]\n\n[x]: https://evil.example \"title\"\nnext", 1000);
ok(!refDef.includes("evil.example") && refDef.includes("next"), `reference definition stripped: ${refDef}`);
const refNextLine = M.cleanText("[a][x]\n\n[x]:\n  /relative/path", 1000);
ok(!refNextLine.includes("/relative/path"), `next-line reference destination stripped: ${refNextLine}`);
eq(M.cleanFolderName("  Cardio\u202E  <b>notes</b> [x](https://evil.example) "), "Cardio notes x",
  "folder name cleaned (bidi/HTML/destination)");

/* ── Image header dimensions gate decode (pixel cap) ───────────────── */
const pngHeaderCap = (w, h) => {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
  const view = new DataView(bytes.buffer);
  view.setUint32(16, w); view.setUint32(20, h);
  return bytes;
};
eq(M.imageDimensions(pngHeaderCap(640, 480), "image/png")?.width, 640, "PNG header width");
ok(M.imageWithinPixelCap(pngHeaderCap(640, 480), "image/png"), "small PNG within cap");
ok(!M.imageWithinPixelCap(pngHeaderCap(100000, 100000), "image/png"), "gigapixel PNG refused from header");
ok(!M.imageWithinPixelCap(pngHeaderCap(9000, 10), "image/png"), "over-dimension PNG refused");
ok(!M.imageWithinPixelCap(new Uint8Array([0x89, 0x50]), "image/png"), "truncated header refused (fail closed)");
const gifCap = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x40, 0x01, 0xc8, 0x00]);
eq(M.imageDimensions(gifCap, "image/gif")?.height, 200, "GIF header height");
const jpegCap = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, ...Array(14).fill(0),
  0xff, 0xc0, 0x00, 0x11, 0x08, 0x04, 0x38, 0x07, 0x80, ...Array(15).fill(0)]);
eq(M.imageDimensions(jpegCap, "image/jpeg")?.width, 1920, "JPEG SOF width");
eq(M.imageDimensions(jpegCap, "image/jpeg")?.height, 1080, "JPEG SOF height");
const webpCap = new Uint8Array(30);
webpCap.set([0x52, 0x49, 0x46, 0x46], 0); webpCap.set([0x57, 0x45, 0x42, 0x50], 8);
webpCap.set([0x56, 0x50, 0x38, 0x58], 12); // VP8X
webpCap[24] = 0xff; webpCap[25] = 0x03; webpCap[27] = 0x57; webpCap[28] = 0x02; // 1024-1, 600-1
eq(M.imageDimensions(webpCap, "image/webp")?.width, 1024, "WebP VP8X width");
eq(M.imageDimensions(webpCap, "image/webp")?.height, 600, "WebP VP8X height");
// A gigapixel claim inside an import is refused atomically.
const hugePng = Buffer.from(pngHeaderCap(100000, 100000)).toString("base64");
bad((d) => { d.questions[0].images = [{ data: `data:image/png;base64,${hugePng}` }]; },
  "gigapixel image import");

/* ── Export oversize + render-time re-clean ─────────────────────────── */
ok(!M.exportExceedsImportCaps(10, 2, 3, 1024), "small export re-importable");
ok(M.exportExceedsImportCaps(M.CAPS.importItems + 1, 0, 0, 0), "item-count export oversize");
ok(M.exportExceedsImportCaps(0, 0, M.CAPS.importImages + 1, 0), "image-count export oversize");
ok(M.exportExceedsImportCaps(0, 0, 0, M.CAPS.importFileBytes + 1), "byte-size export oversize");
const legacy = [{
  ...stored[0], stem: "Old ![x](https://evil.example/a.png) [y](/rel) https://bare.example",
  options: ["[a](https://evil.example)", "b"], explanation: "see www.evil.example",
}];
const legacyContent = M.itemsToContent(legacy, folders, () => null, "My Content");
ok(!/evil\.example|bare\.example/.test(JSON.stringify(legacyContent)),
  "stored destinations re-cleaned at render conversion");

/* ── SRS due logic ───────────────────────────────────────────────────── */
const now = 10 * 24 * 60 * 60 * 1000;
ok(!M.isDue(null, now), "never-attempted question is new, not due");
ok(!M.isDue({ attempts: 0, flagged: true }, now), "flagged but never attempted is not due");
ok(M.isDue({ attempts: 1, correct: false, timestamp: now }, now), "wrong due now");
ok(M.isDue({ attempts: 3, correct: true, flagged: true, timestamp: now }, now), "flagged due now");
ok(!M.isDue({ attempts: 1, correct: true, correctCount: 1, timestamp: now }, now), "just-correct not due");
ok(M.isDue({ attempts: 1, correct: true, correctCount: 1, timestamp: now - 2 * 86400000 }, now),
  "correct 2 days ago due (1-day interval)");
ok(!M.isDue({ attempts: 9, correct: true, correctCount: 9, timestamp: now - 30 * 86400000 }, now),
  "long correct run stretches interval");

/* ── QC edge cases: malformed shapes, duplicates, large ─────────────── */
// Present-but-malformed lists refuse the file instead of importing the
// other list alone (partial import by stealth).
ok(!M.validateImport({ questions: "nope", articles: [{ title: "t", body: "b" }] }).ok,
  "questions as string refused even with valid articles");
ok(!M.validateImport({ questions: [{ stem: "q", options: ["a", "b"], correct: 0 }], articles: 42 }).ok,
  "articles as number refused even with valid questions");
ok(!M.validateImport({ questions: [], articles: [] }).ok, "both lists empty refused");
ok(!M.validateImport({ folders: [{ name: "x" }] }).ok, "folders-only file refused");
ok(!M.validateImport({ questions: [null] }).ok, "null question refused");
ok(!M.validateImport({ questions: [{ stem: "q", options: "ab", correct: 0 }] }).ok,
  "options as string refused");
ok(!M.validateImport({ questions: [{ stem: "q", options: ["a", "b"], correct: "0" }] }).ok,
  "correct as string refused");
ok(!M.validateImport({ questions: [{ stem: "   ", options: ["a", "b"], correct: 0 }] }).ok,
  "whitespace-only stem refused");
ok(!M.validateImport({ articles: [{ title: "t", body: "  " }] }).ok,
  "whitespace-only article body refused");
// Item cap is on the total across both lists.
const manyQ = Array.from({ length: M.CAPS.importItems }, () => (
  { stem: "q", options: ["a", "b"], correct: 0 }
));
ok(!M.validateImport({ questions: manyQ, articles: [{ title: "t", body: "b" }] }).ok,
  "2000 questions + 1 article exceeds the total cap");
ok(M.validateImport({ questions: manyQ.slice(0, M.CAPS.importItems - 1),
  articles: [{ title: "t", body: "b" }] }).ok, "exactly at the total cap imports");
// Duplicate folders: case variants are one folder, and references by
// duplicate id or differently-cased name land in it.
const dupFolders = M.validateImport({
  folders: [
    { id: "f1", name: "Cardiology" }, { id: "f2", name: "cardiology" },
    { name: "CARDIOLOGY" }, { name: "Neurology" },
  ],
  questions: [
    { stem: "a", options: ["x", "y"], correct: 0, folder: "cArDiOlOgY" },
    { stem: "b", options: ["x", "y"], correct: 0, folderId: "f2" },
    { stem: "c", options: ["x", "y"], correct: 0, folder: "neurology" },
    { stem: "d", options: ["x", "y"], correct: 0, folderId: "   " },
  ],
});
ok(dupFolders.ok, `duplicate-folder import refused: ${dupFolders.errors.join("; ")}`);
eq(dupFolders.folders.length, 2, "case-variant folders deduped");
eq(dupFolders.items[0].folderId, dupFolders.items[1].folderId,
  "name-ref and duplicate-id-ref resolve to the same folder");
ok(dupFolders.items[2].folderId, "unknown-cased folder name resolves");
eq(dupFolders.items[3].folderId, null, "whitespace folderId is unfiled, not an empty folder");
// Duplicate tags/correct indices collapse; duplicate options stay
// allowed (a quality flag in native content, not a hard refusal).
const dupBits = M.validateImport({
  questions: [{
    stem: "q", options: ["a", "a", "b"], correct: [2, 2], type: "multi",
    tags: ["Cardio", "cardio", " CARDIO "],
  }],
});
ok(dupBits.ok, `duplicate-bits import refused: ${dupBits.errors.join("; ")}`);
eq(dupBits.items[0].correct.join(","), "2", "duplicate correct indices deduped");
eq(dupBits.items[0].tags.length, 1, "duplicate tags deduped case-insensitively");

/* ── Export round-trip keeps EMQ/passage explanations ───────────────── */
const explItems = [
  {
    id: "e1", kind: "question", qtype: "emq", title: "E", stem: "Theme",
    emqTheme: "Theme", options: ["a", "b", "c"], explanation: "EMQ-EXPL",
    subs: [{ id: "s1", stem: "s", options: ["a", "b", "c"], correct: [0], explanation: "sub", images: [] }],
    folderId: null, tags: [], images: [], explanationImages: [], createdAt: 1, updatedAt: 1,
  },
  {
    id: "p1", kind: "question", qtype: "passage", title: "P", stem: "Pass",
    passage: "Pass text", explanation: "PASS-EXPL",
    subs: [{ id: "s2", stem: "s", options: ["a", "b"], correct: [1], explanation: "", images: [] }],
    folderId: null, tags: [], images: [], explanationImages: [], createdAt: 1, updatedAt: 1,
  },
];
const explExport = M.exportDocument([], explItems, () => null);
eq(explExport.questions[0].explanation, "EMQ-EXPL", "emq explanation exported");
eq(explExport.questions[1].explanation, "PASS-EXPL", "passage explanation exported");
const explRoundTrip = M.validateImport(JSON.parse(JSON.stringify(explExport)), 3000);
ok(explRoundTrip.ok, `explanation export does not round-trip: ${explRoundTrip.errors.join("; ")}`);
eq(explRoundTrip.items[0].explanation, "EMQ-EXPL", "emq explanation round-trips");
eq(explRoundTrip.items[1].explanation, "PASS-EXPL", "passage explanation round-trips");

/* ── Native conversion: no image list shadows another ───────────────── */
const imgRef = (id) => ({ id, mime: "image/png", bytes: 3 });
const imgItems = [
  {
    id: "w1", kind: "question", qtype: "written", title: "W", stem: "Discuss",
    modelAnswer: "m", difficulty: 4, folderId: null, tags: [],
    images: [imgRef("wi")], explanationImages: [imgRef("we")], createdAt: 1, updatedAt: 1,
  },
  {
    ...explItems[0], images: [imgRef("ei")], explanationImages: [imgRef("ee")],
    subs: [{ ...explItems[0].subs[0], images: [imgRef("es")] }],
  },
  {
    ...explItems[1], images: [imgRef("pi")], explanationImages: [imgRef("pe")],
    subs: [{ ...explItems[1].subs[0], images: [imgRef("ps")] }],
  },
];
const imgContent = M.itemsToContent(imgItems, [], (image) => `data:,${image.id}`, "T");
eq(imgContent.prompts[0].images[0].src, "data:,wi", "written prompt keeps its images");
eq(imgContent.prompts[0].explanationImages[0].src, "data:,we",
  "written prompt keeps explanation images");
eq(imgContent.prompts[0].difficulty, 4, "written prompt keeps difficulty");
eq(imgContent.emqs[0].stems[0].images.map((i) => i.src).join(","),
  "data:,ei,data:,es", "emq parent+stem images merge");
eq(imgContent.emqs[0].stems[0].explanationImages[0].src, "data:,ee",
  "emq explanation images reach stems");
eq(imgContent.passages[0].images, undefined,
  "passage-level images do not shadow sub-question images");
eq(imgContent.passages[0].questions[0].images.map((i) => i.src).join(","),
  "data:,pi,data:,ps", "passage parent+sub images merge");
eq(imgContent.passages[0].questions[0].explanationImages[0].src, "data:,pe",
  "passage explanation images reach sub-questions");

/* ── Manual editor option compaction remaps correct ─────────────────── */
eq(JSON.stringify(M.compactOptions(["", "A", "B"], [1])),
  JSON.stringify({ options: ["A", "B"], correct: [0] }),
  "blank above the answer remaps correct");
eq(JSON.stringify(M.compactOptions(["A", "", "B", ""], [0, 2])),
  JSON.stringify({ options: ["A", "B"], correct: [0, 1] }),
  "multi correct remaps around blanks");
eq(M.compactOptions(["", "A", "B"], [0]).correct.length, 0,
  "correct on a blank row drops out (validation then refuses)");

/* ── Search text covers the whole item ──────────────────────────────── */
const haystack = M.searchTextOf({
  ...explItems[1], body: undefined, tags: ["renal"],
  subs: [{ id: "s", stem: "unique-sub-word", options: ["opt-word"], correct: [0],
    explanation: "expl-word", images: [] }],
}, "Nephrology");
for (const word of ["unique-sub-word", "opt-word", "expl-word", "renal", "nephrology", "pass text"]) {
  ok(haystack.includes(word), `search text includes ${word}`);
}

/* ── Launch specs: filters compose, unknown starts nothing ──────────── */
eq(M.buildLaunchSpec({ mode: "due" }), "due", "bare mode spec");
eq(M.parseLaunchSpec("bogus"), null, "unknown spec refused");
eq(M.parseLaunchSpec(""), null, "empty spec refused");
eq(M.parseLaunchSpec("item:"), null, "item spec without id refused");
eq(M.parseLaunchSpec("folder:f1").folderId, "f1", "legacy folder spec parses");
eq(M.parseLaunchSpec("tag:a:b").tag, "a:b", "legacy tag spec keeps colons");
const combined = M.parseLaunchSpec(M.buildLaunchSpec(
  { mode: "wrong", folderId: "folder-1", tag: "a:b c" },
));
eq(combined.mode, "wrong", "combined spec mode");
eq(combined.folderId, "folder-1", "combined spec folder");
eq(combined.tag, "a:b c", "combined spec tag with colon/space round-trips");
eq(M.parseLaunchSpec("sel:bogus:x:y"), null, "combined spec with bad mode refused");

/* ── Polish security round: folder identity, export re-clean,
      corrupted-record tolerance, account/stats seams ─────────────── */
// Two folder refs differing only past the 80-char name cap are one folder.
const longRef = M.validateImport({
  questions: [
    { stem: "a", options: ["x", "y"], correct: 0, folderId: `${"A".repeat(90)}1` },
    { stem: "b", options: ["x", "y"], correct: 0, folderId: `${"A".repeat(90)}2` },
  ],
});
ok(longRef.ok, `long folder refs refused: ${longRef.errors.join("; ")}`);
eq(longRef.folders.length, 1, "refs cleaning to one name create one folder");
eq(longRef.items[0].folderId, longRef.items[1].folderId,
  "both long refs land in the same folder");
ok(longRef.items[0].folderId.length <= 200, "folder placeholder is bounded");
ok(!M.validateImport({
  folders: [{ id: "x".repeat(201), name: "Cardio" }],
  questions: [{ stem: "a", options: ["x", "y"], correct: 0 }],
}).ok, "over-long declared folder id refused");
// Export re-cleans legacy text and tolerates malformed stored fields.
const legacyExport = M.exportDocument(
  [{ id: "f1", name: "<b>Cardio</b> [x](https://evil.example)", createdAt: 1, updatedAt: 1 }],
  [{
    id: "q1", kind: "question", qtype: "mcq",
    title: "T <script>alert(1)</script>", stem: "See ![x](https://evil.example/a.png) and a@evil.example",
    options: ["[a](https://evil.example)", "b"], correct: [0],
    explanation: "www.evil.example", folderId: "f1",
    tags: ["ok", "ok"], images: [null, { id: "i1", alt: "<b>ecg</b>", mime: "image/png", bytes: 3 }],
    explanationImages: "nope", subs: null, createdAt: 1, updatedAt: 1,
  }, null, { id: "bad", kind: "other" }],
  () => pngDataUrl,
);
const legacyJson = JSON.stringify(legacyExport);
ok(!legacyJson.includes("evil.example") && !legacyJson.includes("<script"),
  `export re-cleans destinations/HTML: ${legacyJson}`);
eq(legacyExport.questions.length, 1, "malformed stored items dropped from export");
// Corrupted records: accounting/search/conversion degrade, never throw.
const circular = { id: "c1", kind: "question", qtype: "emq", title: "t", stem: "s",
  options: null, correct: null, tags: null, images: [null], explanationImages: null,
  subs: [null, { id: "s1", stem: "x", options: null, correct: null, explanation: null, images: null }],
  folderId: null, createdAt: 1, updatedAt: 1 };
circular.self = circular;
ok(Number.isFinite(M.itemBytes(circular)), "itemBytes survives a circular record");
ok(M.searchTextOf(circular).includes("my content"), "searchTextOf survives a malformed record");
eq(M.poolIdsOf(circular).join(","), "c1:s1", "poolIdsOf skips malformed subs");
const circularContent = M.itemsToContent([circular, null], null, () => null, "T");
eq(circularContent.emqs.length, 1, "itemsToContent survives malformed records");
// Structural seams that unit inputs cannot reach (IndexedDB, account
// switches, network): pin the guards in source so a refactor cannot
// silently drop them.
const read = (path) => readFileSync(path, "utf8");
const dbSource = read("plugins/my-content/src/db.ts");
ok(dbSource.includes("expectedUserId !== userId"),
  "enabled flag write is bound to the account it was learned for");
ok(dbSource.includes("age < -60_000"), "future enabled-flag stamp expires");
ok(dbSource.includes("import is missing an image blob"),
  "import refuses dangling image refs");
ok(dbSource.includes("if (referenced.has(id))"),
  "import stores only referenced blobs");
ok(dbSource.includes("referencedElsewhere"),
  "shared image blobs survive deleting one referencing item");
const launchSource = read("plugins/my-content/src/launch.ts");
ok((launchSource.match(/currentCloudUserId\(\) !== userId/g) ?? []).length >= 2
  && launchSource.includes("currentCloudUserId() === userId"),
  "launch/load/pool re-check the account after awaits");
const searchSource = read("src/lib/osler/search.ts");
ok(searchSource.includes("generation === indexGeneration"),
  "stale search build cannot repopulate the cache after a clear");
const statsSource = read("src/lib/osler/question-stats.ts");
eq((statsSource.match(/uid === "osler\.my-content"/g) ?? []).length, 2,
  "peer stats seam refuses My Content on both queue and fetch");

// Article with 4 images + 4 explanation images: merged for display,
// split back on export so the backup re-imports within per-list caps.
const articleDoc = M.exportDocument([], [{
  id: "a1", kind: "article", title: "T", stem: "T", body: "Body",
  folderId: null, tags: [], createdAt: 1, updatedAt: 1,
  images: [1, 2, 3, 4].map((n) => ({ id: `i${n}`, mime: "image/png", bytes: 3 })),
  explanationImages: [5, 6, 7, 8].map((n) => ({ id: `i${n}`, mime: "image/png", bytes: 3 })),
}], () => pngDataUrl);
eq(articleDoc.articles[0].images.length, 4, "article export images within cap");
eq(articleDoc.articles[0].explanationImages.length, 4, "article export overflow split");
const articleRoundTrip = M.validateImport(articleDoc);
ok(articleRoundTrip.ok, `article backup does not round-trip: ${articleRoundTrip.errors.join("; ")}`);
eq(articleRoundTrip.items[0].images.length, 8, "article images merge back on import");
eq(articleRoundTrip.items[0].explanationImages.length, 0, "article explanation images merged");

// Four header actions beside the title squeezed it to one word per
// line and clipped Import on a 390px phone (reviewer screenshot,
// 2027-01-02): the header must stack actions below the title there.
ok(read("plugins/my-content/src/page.tsx").includes("stackActions"),
  "page header stacks actions on phones");

// Folder deletion is destructive-adjacent (items unfile): it confirms
// first like item deletion, never fires from the chip's X directly.
// Editor save errors localize like import errors, and the small
// chip/icon controls carry the coarse-pointer tap target.
const pageSource = read("plugins/my-content/src/page.tsx");
ok(pageSource.includes("confirmDeleteFolder") && pageSource.includes('tr("myContent.deleteFolder"'),
  "folder deletion confirms before unfiling its items");
ok((pageSource.match(/localizeError\(error\.message/g) ?? []).length >= 2,
  "import and editor errors both localize, never raw English in Arabic UI");
ok((pageSource.match(/osler-touch-target/g) ?? []).length >= 5,
  "tag chips and compact icon buttons carry 44px coarse tap targets");
ok(pageSource.includes("key={sub.id}"),
  "editor sub cards key by stable sub id, not position");

/* ── Polish round: editor/page regressions ─────────────────────────── */
eq(JSON.stringify(M.parseTagsInput("قلب، صدر, cardio؛ pharma")),
  JSON.stringify(["قلب", "صدر", "cardio", "pharma"]),
  "manual tags split on Arabic and English separators");
eq(M.manualImageLimit(8), 8, "merged article images stay editable");
eq(M.manualImageLimit(0), M.CAPS.imagesPerItem, "new items keep the per-item cap");
const polishSource = read("plugins/my-content/src/page.tsx");
ok(polishSource.includes("figcaption") && polishSource.includes("caption: image.caption"),
  "article reader shows image captions, not just alt text");
ok(polishSource.includes("keptExplanationImages")
  && polishSource.includes("images: entry.images.filter"),
  "explanation and sub-question images are removable in the editor");
ok(polishSource.includes("new Set(imageIds).size"),
  "export re-import warning counts unique images, not references");
ok(polishSource.includes("shownItems") && polishSource.includes("myContent.showMore"),
  "library renders a page of cards with show-more, not every card");
ok(polishSource.includes("progressById"),
  "card progress is computed once per library load, not per count");

/* ── Editor polish (#1213): inline folder identity + image text ────── */
// One identity rule for page field, import and the editor's inline
// new-folder option: cleaned name, case-insensitively.
const folderList = [
  { id: "f1", name: "Cardiology", createdAt: 1, updatedAt: 1 },
  { id: "f2", name: "  Neuro   Notes ", createdAt: 1, updatedAt: 1 },
];
eq(M.findFolderByName(folderList, " cardiology ")?.id, "f1",
  "inline folder reuses a case/space twin instead of creating one");
eq(M.findFolderByName(folderList, "neuro notes")?.id, "f2",
  "stored folder names match after the same cleaning");
eq(M.findFolderByName(folderList, "Renal"), null, "unknown folder name creates");
eq(M.findFolderByName(folderList, "   "), null, "blank folder name resolves to nothing");
eq(M.findFolderByName(folderList, "<b></b>"), null,
  "markup-only folder name resolves to nothing");
// Alt/caption editing cleans exactly like import: destinations and
// HTML out, cap applied, blank means absent, identity untouched.
const ref = { id: "i1", mime: "image/png", bytes: 42, alt: "old", caption: "old" };
const edited = M.withImageText(ref, "ECG [x](https://evil.example)", "<b>Lead</b> II");
eq(edited.alt, "ECG x", "edited alt strips markdown destinations");
eq(edited.caption, "Lead II", "edited caption strips HTML");
eq(edited.id, "i1", "image identity survives text edit");
eq(edited.bytes, 42, "image bytes survive text edit");
const cleared = M.withImageText(ref, "  ", "");
ok(!("alt" in cleared) && !("caption" in cleared),
  "blanked alt/caption are omitted, not stored empty");
eq(M.cleanImageText("a".repeat(M.CAPS.imageTextChars + 50)).length,
  M.CAPS.imageTextChars, "image text cap is the shared CAPS value");
// Edited text round-trips through export/import like imported text.
const textDoc = M.exportDocument([], [{
  id: "a1", kind: "article", title: "T", stem: "T", body: "Body",
  folderId: null, tags: [], createdAt: 1, updatedAt: 1, explanationImages: [],
  images: [{ ...edited }],
}], () => pngDataUrl);
eq(textDoc.articles[0].images[0].alt, "ECG x", "edited alt exports");
eq(textDoc.articles[0].images[0].caption, "Lead II", "edited caption exports");
const textRoundTrip = M.validateImport(textDoc);
ok(textRoundTrip.ok, `edited-text backup refused: ${textRoundTrip.errors.join("; ")}`);
eq(textRoundTrip.items[0].images[0].caption, "Lead II",
  "edited caption survives export/import round-trip");
// Structural seams: the editor offers the inline option, resolves it
// through the atomic db helper, and every image list is text-editable.
ok(polishSource.includes("NEW_FOLDER_VALUE")
  && polishSource.includes("resolveOrCreateMyFolder(newFolderName)"),
  "editor creates a folder inline through the atomic resolver");
ok((polishSource.match(/imageTextFields\(/g) ?? []).length >= 4,
  "kept, explanation, sub-question and picked images all edit alt/caption");
ok(dbSource.includes("export async function resolveOrCreateMyFolder")
  && dbSource.includes("findFolderByName(Array.isArray(all)"),
  "folder resolution checks twins inside the transaction");
/* ── QC polish round: duplicate import, preview, correct picker ───── */
// Re-importing the same file must fingerprint identically to the
// stored items, so the page can skip exact duplicates instead of
// doubling the library; any student-visible change breaks the match.
const firstPass = M.validateImport(doc, 1000);
const storedShape = firstPass.items.map((item, i) => ({
  ...item,
  id: `stored-${i}`,
  folderId: item.folderId ? "folder-1" : null,
  images: item.images.map((image, j) => ({ id: `img-${i}-${j}`, alt: image.alt, caption: image.caption, mime: image.mime, bytes: 999 })),
  explanationImages: item.explanationImages.map((image, j) => ({ id: `eimg-${i}-${j}`, alt: image.alt, caption: image.caption, mime: image.mime, bytes: 999 })),
  subs: item.subs?.map((sub, j) => ({
    ...sub, id: `sub-${i}-${j}`,
    images: sub.images.map((image, k) => ({ id: `simg-${i}-${j}-${k}`, alt: image.alt, caption: image.caption, mime: image.mime, bytes: 999 })),
  })),
}));
const folderNameOf = (item) => item.folderId
  ? (firstPass.folders.find((f) => f.importKey === item.folderId)?.name ?? "Cardiology")
  : null;
firstPass.items.forEach((pending, i) => {
  eq(M.itemFingerprint(pending, folderNameOf(pending)),
    M.itemFingerprint(storedShape[i], pending.folderId ? folderNameOf(pending) : null),
    `duplicate fingerprint stable across storage for item ${i + 1}`);
});
const tweaked = { ...firstPass.items[0], correct: [0] };
ok(M.itemFingerprint(tweaked, "Cardiology")
  !== M.itemFingerprint(firstPass.items[0], "Cardiology"),
  "a changed correct answer is not a duplicate");
ok(M.itemFingerprint(firstPass.items[0], "Other")
  !== M.itemFingerprint(firstPass.items[0], "Cardiology"),
  "the same question filed elsewhere is not a duplicate");
eq(M.itemFingerprint(firstPass.items[0], "  cardiology "),
  M.itemFingerprint(firstPass.items[0], "Cardiology"),
  "folder identity in the fingerprint is the cleaned name, like everywhere else");
eq(M.previewText("# Shock\n\n**Four** types: `cardio`\n- one\n> quoted"),
  "Shock Four types: cardio one quoted",
  "card preview strips markdown syntax");
eq(M.previewText(undefined), "", "preview of nothing is empty");
const qcSource = read("plugins/my-content/src/page.tsx");
ok(qcSource.includes("itemFingerprint") && qcSource.includes("skippedDuplicates"),
  "import skips exact duplicates and reports the count");
ok(!qcSource.includes("correctIndex"),
  "editor picks the correct option, never a 0-based index");
ok(qcSource.includes("scrollIntoView") && qcSource.includes("my-content-item-"),
  "search deep link scrolls the highlighted card into view");
ok(qcSource.includes("previewText(item.kind"),
  "card preview is plain text, not raw markdown");
ok(qcSource.includes('correctText.split(",").filter(Boolean).map(Number)'),
  "an emptied correct set checks nothing (\"\".split is [0] unfiltered)");

if (failures.length) {
  console.error(`test-my-content: ${failures.length} failure(s)`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`test-my-content: ok (${CLAIM})`);
