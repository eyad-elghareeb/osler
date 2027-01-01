#!/usr/bin/env node
/**
 * Drawing-page scene logic - `npm run test:excalidraw`.
 *
 * CLAIM: runs: the bundled excalidraw-scene.ts sanitizer, chunking,
 * assembly and quota helpers, plus notes-merge kind handling, for the
 * inputs asserted below (including a malicious scene fixture).
 */
const CLAIM = "runs: the bundled excalidraw-scene.ts sanitizer, chunking, assembly and quota helpers plus notes-merge kind handling for the inputs asserted below";
import { runNpx } from "../../../scripts/lib/npx.mjs";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

const OUT = "out/.excalidraw-scene.cjs";
runNpx([
  "esbuild", "plugins/excalidraw/src/scene.ts", "--bundle", "--platform=node",
  "--format=cjs", `--outfile=${OUT}`, "--log-level=error",
]);
const S = createRequire(import.meta.url)(`../../../${OUT}`);
const OUT2 = "out/.notes-merge-excalidraw.cjs";
runNpx([
  "esbuild", "src/lib/osler/notes-merge.ts", "--bundle", "--platform=node",
  "--format=cjs", `--outfile=${OUT2}`, "--log-level=error",
]);
const M = createRequire(import.meta.url)(`../../../${OUT2}`);

const failures = [];
const eq = (actual, expected, label) => {
  if (actual !== expected) failures.push(`${label}: expected ${expected}, got ${actual}`);
};
const ok = (cond, label) => { if (!cond) failures.push(label); };

const base = (over) => ({
  id: "a", type: "rectangle", x: 0, y: 0, width: 100, height: 50, angle: 0,
  strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid",
  strokeWidth: 2, strokeStyle: "solid", roughness: 1, opacity: 100,
  groupIds: [], frameId: null, roundness: { type: 3 }, seed: 1, version: 1,
  versionNonce: 2, isDeleted: false, boundElements: null, updated: 1,
  link: null, locked: false, ...over,
});

/* ── Malicious fixture: nothing dangerous survives ─────────────────── */
const malicious = [
  base({ id: "ok-rect" }),
  base({ id: "img", type: "image", fileId: "f1", status: "saved" }),
  base({ id: "emb", type: "embeddable", link: "https://www.youtube.com/embed/x" }),
  base({ id: "magic", type: "magicframe", customData: { generationData: { html: "<script>alert(1)</script>" } } }),
  base({ id: "frame1", type: "iframe" }),
  base({ id: "linked", link: "javascript:alert(1)", customData: { html: "<img src=x onerror=alert(1)>" } }),
  base({ id: "__proto__" }),
  base({ id: "constructor" }),
  base({ id: "gone", isDeleted: true }),
  base({ id: "inf", x: 1e999, width: Infinity, strokeColor: "url(javascript:alert(1))" }),
  base({ id: "txt", type: "text", text: "سلام", originalText: "سلام", fontSize: 20, fontFamily: 5, containerId: "missing" }),
];
const clean = S.sanitizeScene(malicious, "red; background:url(evil)");
const types = clean.elements.map((e) => e.type).join(",");
eq(types, "rectangle,rectangle,rectangle,text", `allowlist types (${types})`);
ok(clean.elements.every((e) => e.link === null), "links dropped");
ok(clean.elements.every((e) => !("customData" in e) && !("fileId" in e)), "customData/fileId dropped");
eq(clean.viewBackgroundColor, "#ffffff", "crafted background refused");
const inf = clean.elements.find((e) => e.id === "inf");
ok(Number.isFinite(inf.x) && Number.isFinite(inf.width), "Infinity coords bounded");
eq(inf.strokeColor, "#1e1e1e", "crafted color refused");
eq(clean.elements.find((e) => e.id === "txt").containerId, null, "dangling container dropped");
ok(!JSON.stringify(clean).includes("javascript:") && !JSON.stringify(clean).includes("<script"), "no payload text survives");

/* ── Caps ──────────────────────────────────────────────────────────── */
const manyPoints = S.sanitizeScene([base({
  id: "stroke", type: "freedraw",
  points: Array.from({ length: 50000 }, (_, i) => [i, i]),
})]);
ok(manyPoints.elements[0].points.length <= S.SCENE_MAX_POINTS_PER_ELEMENT, "points per element capped");
const many = S.sanitizeScene(Array.from({ length: 5000 }, (_, i) => base({ id: `e${i}` })));
eq(many.elements.length, S.SCENE_MAX_ELEMENTS, "element count capped");
const dup = S.sanitizeScene([base({ id: "x" }), base({ id: "x" })]);
eq(dup.elements.length, 1, "duplicate ids deduped");

/* ── Chunking: >64 KiB scene, every value under the server cap ────── */
const bigElements = [];
for (let i = 0; i < 400; i += 1) {
  bigElements.push(base({
    id: `stroke-${i}`, type: "freedraw",
    points: Array.from({ length: 120 }, (_, j) => [j * 1.5, (j % 17) * 2.25]),
    pressures: [], simulatePressure: true,
  }));
}
const big = S.sanitizeScene(bigElements);
const chunks = S.chunkScene(big.elements);
ok(chunks.length > 1, `big scene chunked (${chunks.length} chunks)`);
ok(chunks.every((c) => c.bytes <= S.SCENE_MAX_VALUE_BYTES), "every chunk value under 64 KiB encoded");
const totalBytes = chunks.reduce((sum, c) => sum + c.bytes, 0);
ok(totalBytes > 64 * 1024, `scene exceeds one value (${totalBytes} bytes)`);

/* ── Round-trip + integrity ────────────────────────────────────────── */
const generation = {
  chunks: chunks.map((c) => c.hash),
  hash: S.elementsHash(big.elements),
  viewBackgroundColor: big.viewBackgroundColor,
};
const assembled = S.assembleScene(generation, chunks.map((c) => c.text));
ok(assembled && assembled.elements.length === big.elements.length, "round-trip element count");
eq(S.elementsHash(assembled.elements), generation.hash, "round-trip hash");
eq(S.assembleScene(generation, chunks.map((c, i) => (i === 0 ? null : c.text))), null, "missing chunk refuses");
eq(S.assembleScene(generation, chunks.map((c, i) => (i === 0 ? "[]" : c.text))), null, "tampered chunk refuses");

/* ── Near-quota scene still chunks safely ──────────────────────────── */
const nearQuota = [];
for (let i = 0; i < 1600; i += 1) {
  nearQuota.push(base({
    id: `s${i}`, type: "freedraw",
    points: Array.from({ length: 90 }, (_, j) => [j, j % 13]),
    pressures: [], simulatePressure: true,
  }));
}
const near = S.sanitizeScene(nearQuota);
const nearChunks = S.chunkScene(near.elements);
ok(nearChunks.every((c) => c.bytes <= S.SCENE_MAX_VALUE_BYTES), "near-quota chunks under cap");
ok(nearChunks.length <= 64, `near-quota chunk count bounded (${nearChunks.length})`);

/* ── Meta / index parsing (untrusted) ──────────────────────────────── */
eq(S.parseSceneMeta({ v: 1, chunks: ["nope"], hash: "0".repeat(16) }), null, "bad chunk hash refuses meta");
const meta = S.parseSceneMeta({
  v: 1, gen: 3, chunks: generation.chunks, hash: generation.hash,
  elements: 400, bytes: totalBytes, viewBackgroundColor: "#fff", updatedAt: 5,
  prev: { gen: 2, chunks: [], hash: S.elementsHash([]), elements: 0, viewBackgroundColor: "#ffffff" },
});
ok(meta && meta.gen === 3 && meta.prev.gen === 2, "meta parses with previous generation");
const index = S.parseSceneIndex({ pages: { a: 100, "__proto__": 999, b: "x", c: -5 } });
eq(S.sceneIndexTotal(index), 100, "index ignores proto/garbage entries");
eq(S.quotaState(S.SCENE_QUOTA_BYTES), "full", "quota full at cap");
eq(S.quotaState(S.SCENE_QUOTA_BYTES * 0.85), "near", "quota near at 85%");
eq(S.quotaState(1024), "ok", "quota ok when small");
eq(S.sceneMetaKey("n1"), "scene:n1:meta", "meta key shape");
ok(S.sceneChunkKey("n1", "abc").startsWith("scene:n1:c:"), "chunk key shape");

/* ── Export file: sanitized, no files ──────────────────────────────── */
const fileText = S.sceneFileText(clean);
const parsedFile = JSON.parse(fileText);
eq(parsedFile.type, "excalidraw", "export type");
eq(Object.keys(parsedFile.files).length, 0, "export files empty");

/* ── Note kind through merge/normalize ─────────────────────────────── */
const drawingNote = {
  id: "d1", kind: "drawing", title: "Sketch", body: "", tags: [],
  folderId: "f1", createdAt: 1, updatedAt: 2,
};
eq(M.normalizeNoteRecord(drawingNote).kind, "drawing", "drawing kind survives normalize");
eq(M.normalizeNoteRecord({ ...drawingNote, kind: "hologram" }).kind, undefined, "unknown kind reads as text");
eq(M.normalizeNoteRecord({ ...drawingNote, title: 42 }).kind, "drawing", "coerced record keeps drawing kind");
// An older client editing the title (record spread, kind unknown to it)
// preserves the marker through the merge.
const merged = M.mergeNotesWithConflicts([drawingNote], [{ ...drawingNote, title: "Renamed", updatedAt: 3 }]);
eq(merged.merged[0].kind, "drawing", "title edit preserves kind");
eq(merged.conflicts.length, 0, "drawing merge makes no conflict copy (empty body)");

/* ── Source guards: lazy boundary + locks stay put ─────────────────── */
const surface = readFileSync("plugins/excalidraw/src/surface.tsx", "utf8");
ok(surface.includes('import("@excalidraw/excalidraw")'), "editor is a dynamic import");
ok(!/^import .*@excalidraw/m.test(surface), "no static excalidraw import in surface");
ok(surface.includes('EXCALIDRAW_ASSET_PATH = "/excalidraw-assets/"'), "same-origin asset path constant");
ok(surface.includes("validateEmbeddable={false}"), "embeds refused");
ok(surface.includes("image: false"), "image tool off");
for (const file of ["src/components/osler/notes-studio.tsx", "src/components/osler/notes/shared.tsx", "src/lib/osler/search.ts"]) {
  ok(!readFileSync(file, "utf8").includes("@excalidraw/excalidraw"), `${file} never imports the editor package`);
}
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
eq(pkg.dependencies["@excalidraw/excalidraw"], "0.18.1", "exact version pin");

// Quota index counts both generations: chunkBytes survives parsing,
// junk entries are dropped, and data.ts totals the retained union.
const metaWithSizes = S.parseSceneMeta({
  v: 1, gen: 2, chunks: ["a".repeat(16)], hash: "b".repeat(16), elements: 1,
  bytes: 100, viewBackgroundColor: "#fff", updatedAt: 1,
  chunkBytes: { ["a".repeat(16)]: 40, ["c".repeat(16)]: 55, nope: 9, ["d".repeat(16)]: -1 },
  prev: { gen: 1, chunks: ["c".repeat(16)], hash: "e".repeat(16), elements: 1, viewBackgroundColor: "#fff" },
});
eq(metaWithSizes.chunkBytes["a".repeat(16)], 40, "chunkBytes current kept");
eq(metaWithSizes.chunkBytes["c".repeat(16)], 55, "chunkBytes prev kept");
eq(metaWithSizes.chunkBytes.nope, undefined, "chunkBytes junk hash dropped");
eq(metaWithSizes.chunkBytes["d".repeat(16)], undefined, "chunkBytes negative dropped");
ok(readFileSync("plugins/excalidraw/src/data.ts", "utf8").includes("meta.chunkBytes = Object.fromEntries(retained)"),
  "save totals retained union into quota index");

if (failures.length) {
  console.error(`FAIL test-excalidraw-scene (${failures.length}):\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
console.log(`OK  - excalidraw scene: sanitizer/chunking/round-trip/quota/kind (${chunks.length} chunks, ${totalBytes} bytes big scene)`);
