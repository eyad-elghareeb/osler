// Tests for worker-assets.mjs. Run with: npm run test:worker-assets
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ASSET_LIMITS, assetsBlock, decideAssets, scanAssetDir } from "./lib/worker-assets.mjs";

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "osler-assets-"));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("no export on disk means the Worker serves the API only", () => {
  const s = scratch();
  try {
    const decision = decideAssets({ outDir: join(s.dir, "out") });
    assert.equal(decision.mode, "none");
    assert.match(decision.reason, /Pages|build it first/);
  } finally {
    s.done();
  }
});

test("an export without index.html is refused, not deployed", () => {
  const s = scratch();
  try {
    const outDir = join(s.dir, "out");
    mkdirSync(outDir);
    writeFileSync(join(outDir, "_next.js"), "chunk");
    const decision = decideAssets({ outDir });
    assert.equal(decision.mode, "broken");
    assert.match(decision.reason, /did not finish/);
  } finally {
    s.done();
  }
});

test("an export with index.html is uploaded, with its size reported", () => {
  const s = scratch();
  try {
    const outDir = join(s.dir, "out");
    mkdirSync(join(outDir, "settings"), { recursive: true });
    writeFileSync(join(outDir, "index.html"), "12345");
    writeFileSync(join(outDir, "settings", "index.html"), "1234567890");
    const decision = decideAssets({ outDir });
    assert.equal(decision.mode, "assets");
    assert.equal(decision.files, 2);
    assert.equal(decision.bytes, 15);
    assert.deepEqual(decision.warnings, []);
  } finally {
    s.done();
  }
});

test("a directory named node_modules is not counted", () => {
  const s = scratch();
  try {
    const outDir = join(s.dir, "out");
    mkdirSync(join(outDir, "node_modules", "x"), { recursive: true });
    writeFileSync(join(outDir, "index.html"), "hi");
    writeFileSync(join(outDir, "node_modules", "x", "big.js"), "xxxxxxxxxx");
    assert.equal(scanAssetDir(outDir).files, 1);
  } finally {
    s.done();
  }
});

test("over-budget uploads warn instead of refusing", () => {
  const s = scratch();
  try {
    const outDir = join(s.dir, "out");
    mkdirSync(outDir);
    writeFileSync(join(outDir, "index.html"), "0123456789");
    const decision = decideAssets({ outDir, limits: { maxFiles: 0, maxFileBytes: 5, maxTotalBytes: 5 } });
    // wrangler is the authority on what it accepts; a wrong number here must
    // never block a deploy that would have worked.
    assert.equal(decision.mode, "assets");
    assert.equal(decision.warnings.length, 3);
    assert.match(decision.warnings.join("\n"), /files exceeds/);
    assert.match(decision.warnings.join("\n"), /per-file limit/);
    assert.match(decision.warnings.join("\n"), /total budget/);
  } finally {
    s.done();
  }
});

test("the generated block names the binding the Worker code reads", () => {
  const block = assetsBlock({ dir: "../../out" });
  assert.match(block, /^\[assets\]$/m);
  assert.match(block, /^directory = "\.\.\/\.\.\/out"$/m);
  assert.match(block, /^binding = "ASSETS"$/m);
  // The Worker's own 404 page and JSON API misses depend on misses reaching
  // the fetch handler rather than being answered by the asset layer.
  assert.match(block, /^not_found_handling = "none"$/m);
});

test("the published limits are the ones the warnings compare against", () => {
  assert.equal(ASSET_LIMITS.maxFiles, 20_000);
  assert.equal(ASSET_LIMITS.maxFileBytes, 25 * 1024 * 1024);
  assert.equal(ASSET_LIMITS.maxTotalBytes, 100 * 1024 * 1024);
});
