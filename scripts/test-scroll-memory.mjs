#!/usr/bin/env node
/**
 * Scroll-memory arithmetic — `node scripts/test-scroll-memory.mjs`.
 *
 * The DOM half (finding `.osler-page`, restoring across frames) needs a
 * browser; the half that can silently rot is the store: forgetting on 0,
 * keeping query strings apart, and not growing without a bound. That part is
 * pure and is tested here against the real module the hook imports.
 */
import { build } from "esbuild";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

const CLAIM = "runs: the real scroll-memory store module, bundled with esbuild, against a fake sessionStorage: keying, forgetting on 0, and the bound";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outfile = join(mkdtempSync(join(tmpdir(), "scroll-memory-")), "scroll-memory.mjs");
await build({
  entryPoints: [join(ROOT, "src/lib/osler/native/scroll-memory.ts")],
  bundle: true, format: "esm", outfile, logLevel: "silent",
});

function fakeStorage() {
  const map = new Map();
  return {
    get length() { return map.size; },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    clear: () => map.clear(),
  };
}

let failures = 0;
const check = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) { failures++; console.log(`  FAIL ${label}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`); }
  else console.log(`  ok   ${label}`);
};

globalThis.window = { sessionStorage: fakeStorage() };
const m = await import(pathToFileURL(outfile).href);

check("key joins path and query", m.scrollKey("/qbank/", "?uid=abc"), "/qbank/?uid=abc");
check("key with no query is the path", m.scrollKey("/library/", ""), "/library/");

m.rememberScroll("/qbank/", 600);
check("a stored offset comes back", m.recallScroll("/qbank/"), 600);

m.rememberScroll("/qbank/", 0);
check("0 forgets the slot", m.recallScroll("/qbank/"), null);

m.rememberScroll("/qbank/", 120);
m.rememberScroll("/library/", 340);
check("routes keep their own slot", [m.recallScroll("/qbank/"), m.recallScroll("/library/")], [120, 340]);

m.rememberScroll("/qbank/", -40);
check("a negative offset is forgotten, not stored", m.recallScroll("/qbank/"), null);

for (let i = 0; i < 60; i++) m.rememberScroll(`/pack-${i}/`, 100 + i);
const kept = [];
for (let i = 0; i < 60; i++) if (m.recallScroll(`/pack-${i}/`) !== null) kept.push(i);
check("the store stays bounded", kept.length <= 40, true);
check("the newest slot survives eviction", m.recallScroll("/pack-59/"), 159);

console.log(failures === 0 ? "\nscroll-memory: ok" : `\nscroll-memory: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
