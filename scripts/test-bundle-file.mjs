#!/usr/bin/env node
/**
 * A MingMing bundle file parses in the browser, honestly -
 * `npm run test:bundle-file`.
 *
 * The admin upload takes the file as it comes: a zipped bundle
 * (manifest.json + the SQLite database the manifest names), the bare
 * database, the manifest and database side by side, or a JSON export in
 * the bundle's own table shape. The SQLite read is ours (no wasm shipped
 * to every admin), so this guard builds real SQLite files with
 * node:sqlite - interior b-tree pages, overflow pages, Arabic text,
 * NULLs - and checks the parser returns exactly the rows that went in,
 * and refuses malformed files by name instead of guessing.
 */
const CLAIM = "runs: the bundle-file parser over real SQLite fixtures (zip, bare db, manifest+db, JSON rows), checking overflow/interior pages, refused rows and malformed-file refusals";
import { runNpx } from "./lib/npx.mjs";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import JSZip from "jszip";

const OUT = "out/.bundle-file.mjs";
runNpx(["esbuild", "src/lib/osler/banks/bundle-file.ts", "--bundle", "--platform=node", "--format=esm", `--outfile=${OUT}`, "--log-level=error"]);
const { parseBundleFiles, BundleFileError, BUNDLE_FILE_LIMITS } = await import(`../${OUT}`);

const failures = [];
const check = (ok, msg) => { if (!ok) failures.push(msg); };
const expectCode = async (promise, code, msg) => {
  try {
    await promise;
    failures.push(`${msg}: expected refusal ${code}, got success`);
  } catch (err) {
    check(err instanceof BundleFileError && err.code === code, `${msg}: expected ${code}, got ${err?.code ?? err}`);
  }
};

// ── a real bundle database, shaped like the ones he sent ───────────────────
const dir = mkdtempSync(join(tmpdir(), "osler-bundle-file-"));
const dbPath = join(dir, "drillmed_General.db");
const db = new DatabaseSync(dbPath);
db.exec(`
  CREATE TABLE Questions (id INTEGER PRIMARY KEY, question TEXT, explanation TEXT, corrAns INTEGER,
    subId INTEGER, sysId INTEGER, pplTaken INTEGER, corrTaken INTEGER, title TEXT,
    questionType INTEGER, questionFormatType INTEGER, mediaName TEXT, otherMedias TEXT, parentQId INTEGER);
  CREATE TABLE Answers (id INTEGER PRIMARY KEY, qId INTEGER, answerId INTEGER, answerText TEXT, correctPercentage REAL);
  CREATE TABLE QuestionMeta (qId INTEGER, source TEXT, originalId TEXT, examType TEXT, difficulty TEXT,
    subjectName TEXT, systemName TEXT, topic TEXT, hash TEXT, contentHash TEXT, extraJson TEXT);
  CREATE TABLE Subjects (id INTEGER PRIMARY KEY, name TEXT);
  CREATE TABLE Systems (id INTEGER PRIMARY KEY, name TEXT);
  CREATE TABLE Tests (id INTEGER PRIMARY KEY, name TEXT);
`);
const longStem = `Long stem ${"x".repeat(9000)} end`; // forces overflow pages
const insQ = db.prepare("INSERT INTO Questions (id, question, explanation, corrAns, subId, pplTaken, corrTaken) VALUES (?, ?, ?, ?, ?, 0, 0)");
insQ.run(1, "Most common bone tumor in adolescents at diaphysis:", "Ewing sarcoma", 2, 1);
insQ.run(2, "ما هو العصب المسؤول عن الإحساس؟", null, 1, 1);
insQ.run(3, longStem, "because", 1, 1);
insQ.run(652, "   ", null, 1, 1); // the broken row shape: refused, named
insQ.run(653, "No marker", null, 0, 1);
for (let i = 1000; i < 1600; i += 1) insQ.run(i, `Filler question ${i} with enough text to spread the b-tree over interior pages ${"y".repeat(120)}`, null, 1, 1);
const insA = db.prepare("INSERT INTO Answers (qId, answerId, answerText, correctPercentage) VALUES (?, ?, ?, 0)");
for (const qid of [1, 2, 3, 652, 653]) for (let a = 1; a <= 4; a += 1) insA.run(qid, a, `Option ${a} for ${qid}`);
for (let i = 1000; i < 1600; i += 1) { insA.run(i, 1, "Yes"); insA.run(i, 2, "No"); }
db.prepare("INSERT INTO QuestionMeta (qId, originalId, difficulty, subjectName, contentHash) VALUES (1, 'orig-1', 'medium', 'Pathology', 'hash-1')").run();
db.prepare("INSERT INTO Subjects (id, name) VALUES (1, 'Pathology')").run();
db.prepare("INSERT INTO Systems (id, name) VALUES (1, 'General')").run();
db.prepare("INSERT INTO Tests (id, name) VALUES (1, 'reader state, not content')").run();
db.close();
const dbBytes = new Uint8Array(readFileSync(dbPath));
const manifest = {
  manifestVersion: 1, resourceId: "drillmed_General", displayName: "DrillMed General",
  publisher: "DrillMed", version: "X (2025)", primaryDb: "drillmed_General.db",
};

// ── the zipped bundle, as sent ──────────────────────────────────────────────
{
  const zip = new JSZip();
  zip.file("drillmed_General/manifest.json", JSON.stringify(manifest));
  zip.file("drillmed_General/drillmed_General.db", dbBytes);
  zip.file("drillmed_General/media/pic1.png", new Uint8Array([1, 2, 3]));
  zip.file("drillmed_General/icon.png", new Uint8Array([4]));
  const bytes = new Uint8Array(await zip.generateAsync({ type: "uint8array" }));
  const parsed = await parseBundleFiles([{ name: "drillmed_General.zip", bytes }]);
  check(parsed.format === "bundle-zip", `zip format, got ${parsed.format}`);
  check(parsed.label === "drillmed_General", `label is the resourceId, got ${parsed.label}`);
  check(parsed.platform === "DrillMed", `platform is the publisher, got ${parsed.platform}`);
  check(parsed.counts.inFile === 605, `605 questions in file, got ${parsed.counts.inFile}`);
  check(parsed.counts.mapped === 603, `603 mapped, got ${parsed.counts.mapped}`);
  check(parsed.counts.media === 1, `one media file counted, got ${parsed.counts.media}`);
  check(parsed.refused.some((r) => r.id === "652" && r.reason === "empty_stem"), "the broken row is refused by id and reason");
  check(parsed.refused.some((r) => r.id === "653" && r.reason === "no_correct_answer"), "the markerless row is refused by id and reason");
  const q1 = parsed.questions.find((q) => q.id === "1");
  check(q1?.correct?.[0] === 1, "corrAns 2 lands on option index 1");
  check(q1?.difficulty === "medium" && q1?.originalId === "orig-1" && q1?.contentHash === "hash-1", "meta identity and difficulty ride along");
  check(q1?.pplTaken === null, "a zero count is absent, not a measurement");
  const q2 = parsed.questions.find((q) => q.id === "2");
  check(q2?.stem?.includes("العصب"), "Arabic text survives the SQLite read");
  const q3 = parsed.questions.find((q) => q.id === "3");
  check(q3?.stem === longStem, "an overflow-page stem reads back whole");
  check(parsed.absent?.passRate === true, "absent pass rate is reported, not zeroed");
}

// ── the bare database, and manifest + database side by side ────────────────
{
  const bare = await parseBundleFiles([{ name: "drillmed_General.db", bytes: dbBytes }]);
  check(bare.format === "bundle-db" && bare.counts.mapped === 603, "a bare .db parses");
  check(bare.label === "drillmed_General", `a bare .db takes its label from the file name, got ${bare.label}`);
  const pair = await parseBundleFiles([
    { name: "manifest.json", bytes: new TextEncoder().encode(JSON.stringify(manifest)) },
    { name: "drillmed_General.db", bytes: dbBytes },
  ]);
  check(pair.format === "bundle-db" && pair.label === "drillmed_General" && pair.platform === "DrillMed", "manifest + db side by side parses with the manifest identity");
}

// ── JSON in the bundle's own table shape, and plain questions JSON ─────────
{
  const rowsJson = JSON.stringify({
    manifest,
    questions: [{ id: 7, question: "Stem seven", corrAns: 1 }],
    answers: [
      { id: 1, qId: 7, answerId: 1, answerText: "A", correctPercentage: 0 },
      { id: 2, qId: 7, answerId: 2, answerText: "B", correctPercentage: 0 },
    ],
    meta: [{ qId: 7, difficulty: "easy" }],
  });
  const parsed = await parseBundleFiles([{ name: "export.json", bytes: new TextEncoder().encode(rowsJson) }]);
  check(parsed.format === "bundle-json" && parsed.questions[0]?.stem === "Stem seven" && parsed.questions[0]?.difficulty === "easy", "bundle-rows JSON maps through the same mapper");

  const plain = await parseBundleFiles([{
    name: "questions.json",
    bytes: new TextEncoder().encode(JSON.stringify({ label: "mine", questions: [{ id: "a", stem: "S", options: ["x", "y"], correct: [0] }] })),
  }]);
  check(plain.format === "questions-json" && plain.label === "mine" && plain.counts.mapped === 1, "plain questions JSON is accepted as compatible data");
}

// ── malformed files are refused by name, never guessed at ──────────────────
await expectCode(parseBundleFiles([{ name: "x.db", bytes: new TextEncoder().encode("not a database at all") }]), "not_sqlite", "a text file renamed .db");
await expectCode(parseBundleFiles([{ name: "x.db", bytes: dbBytes.slice(0, 200) }]), "truncated", "a truncated database");
{
  const zip = new JSZip();
  zip.file("readme.txt", "hello");
  const bytes = new Uint8Array(await zip.generateAsync({ type: "uint8array" }));
  await expectCode(parseBundleFiles([{ name: "x.zip", bytes }]), "no_database", "a zip with no bundle database");
}
await expectCode(
  parseBundleFiles([{ name: "manifest.json", bytes: new TextEncoder().encode(JSON.stringify(manifest)) }]),
  "no_database",
  "a manifest alone",
);
await expectCode(
  parseBundleFiles([{ name: "x.json", bytes: new TextEncoder().encode("{nope") }]),
  "invalid_json",
  "broken JSON",
);
await expectCode(
  parseBundleFiles([{ name: "x.json", bytes: new TextEncoder().encode(JSON.stringify({ hello: 1 })) }]),
  "unknown_json",
  "JSON in no known shape",
);
await expectCode(
  parseBundleFiles([{ name: "big.db", bytes: new Uint8Array(BUNDLE_FILE_LIMITS.maxFileBytes + 1) }]),
  "too_large",
  "a file over the size limit",
);
await expectCode(parseBundleFiles([]), "no_file", "no file at all");

// ── a zip whose directory lies about inflated size is refused ─────────────
// Declared sizes are attacker-controlled: patch the central directory to
// declare a tiny database/manifest while the deflate stream still
// inflates to the real bytes. Budgeting on the declaration alone (the
// old JSZip reader) would inflate the whole thing in the admin's tab.
function patchDeclaredSize(bytes, entryName, declared) {
  const out = new Uint8Array(bytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  for (let i = 0; i + 46 <= out.length; i += 1) {
    if (view.getUint32(i, true) !== 0x02014b50) continue;
    const nameLen = view.getUint16(i + 28, true);
    const name = new TextDecoder().decode(out.subarray(i + 46, i + 46 + nameLen));
    if (name === entryName) view.setUint32(i + 24, declared, true);
  }
  return out;
}
{
  const zip = new JSZip();
  zip.file("bundle/manifest.json", JSON.stringify(manifest));
  zip.file("bundle/drillmed_General.db", dbBytes);
  const honest = new Uint8Array(await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" }));
  const lyingDb = patchDeclaredSize(honest, "bundle/drillmed_General.db", 10);
  await expectCode(
    parseBundleFiles([{ name: "lying.zip", bytes: lyingDb }]),
    "corrupt",
    "a database inflating past its declared size",
  );
  const lyingManifest = patchDeclaredSize(honest, "bundle/manifest.json", 10);
  await expectCode(
    parseBundleFiles([{ name: "lying.zip", bytes: lyingManifest }]),
    "corrupt",
    "a manifest inflating past its declared size",
  );
  // Declaring MORE than the stream holds is a lie too (exact match).
  const inflatedClaim = patchDeclaredSize(honest, "bundle/drillmed_General.db", dbBytes.length + 1000);
  await expectCode(
    parseBundleFiles([{ name: "lying.zip", bytes: inflatedClaim }]),
    "corrupt",
    "a database inflating short of its declared size",
  );
}

if (failures.length) {
  console.error(`FAIL - ${failures.length} bundle-file problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("OK  - a bundle file parses as sent, and malformed files are refused by name");
