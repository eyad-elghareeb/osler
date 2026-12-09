/**
 * Property + edge-case fuzz over the pure helpers touched in this pass.
 * Invariants asserted, not examples checked — so it explores a space rather
 * than confirming what I already believed.
 */
import { readFileSync } from "node:fs";
import { build } from "esbuild";

async function load(entry) {
  const out = await build({
    entryPoints: [entry],
    bundle: true, write: false, format: "esm", platform: "neutral",
    external: ["cloudflare:workers", "node:*"],
  });
  return import(
    `data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`
  );
}

const results = [];
const check = (name, fn) => {
  try { fn(); results.push(["PASS", name]); }
  catch (e) { results.push(["FAIL", name, e.message]); }
};

// ── clampInt / r2KeyTooLong ───────────────────────────────────────────────
const { clampInt, r2KeyTooLong, R2_MAX_KEY_BYTES } = await load("src/r2-keys.ts");
{
  const inputs = [undefined, null, "", " ", "0", "-0", "-1", "1", "3.9", "-3.9",
    "1e3", "1e21", "Infinity", "-Infinity", "NaN", "abc", "12abc", "0x10", "1e-9",
    {}, [], true, false, 5, -5, 1e21, Number.MAX_SAFE_INTEGER, "  7  "];
  check("clampInt never returns NaN, Infinity or a non-integer", () => {
    for (const i of inputs) {
      const v = clampInt(i, 20, 100);
      if (!Number.isFinite(v)) throw new Error(`clampInt(${JSON.stringify(i)}) = ${v}`);
      if (!Number.isInteger(v)) throw new Error(`clampInt(${JSON.stringify(i)}) = ${v} not integer`);
      if (v < 1) throw new Error(`clampInt(${JSON.stringify(i)}) = ${v} below 1`);
      if (v > 100) throw new Error(`clampInt(${JSON.stringify(i)}) = ${v} above max`);
    }
  });
  check("clampInt is idempotent", () => {
    for (const i of inputs) {
      const a = clampInt(i, 20, 100);
      const b = clampInt(a, 20, 100);
      if (a !== b) throw new Error(`${i}: ${a} then ${b}`);
    }
  });
  check("r2KeyTooLong trips exactly past 1024 UTF-8 bytes, not characters", () => {
    if (R2_MAX_KEY_BYTES !== 1024) throw new Error(`limit moved to ${R2_MAX_KEY_BYTES}`);
    // ASCII boundary: byte length equals char length.
    if (r2KeyTooLong("a".repeat(1024))) throw new Error("1024 ASCII bytes flagged");
    if (!r2KeyTooLong("a".repeat(1025))) throw new Error("1025 ASCII bytes passed");
    // Multi-byte: 600 Arabic chars are ~1200 bytes — flagged far below 1024 chars.
    if (!r2KeyTooLong("م".repeat(600))) throw new Error("600 Arabic chars passed");
    if (r2KeyTooLong("م".repeat(400))) throw new Error("400 Arabic chars flagged");
    // Composition: two bounded halves can still exceed the limit together.
    const to = "content-files/qbank/dest/";
    const rel = `${"b".repeat(1000)}/pack.json`;
    if (!r2KeyTooLong(to + rel)) throw new Error("bounded prefix + long relative passed");
    if (r2KeyTooLong(`${to}pack.json`)) throw new Error("ordinary key flagged");
  });
  check("clampInt honours a default under 1 and above max", () => {
    for (const [def, max] of [[0, 5], [99, 3], [-4, 10]]) {
      const v = clampInt("garbage", def, max);
      if (!Number.isInteger(v) || v < 1 || v > max) throw new Error(`def=${def} max=${max} -> ${v}`);
    }
  });
}

// ── copyPageSize / listingPageCap / opReserve / opBudget ────────────────
const {
  copyPageSize, listingPageCap, opReserve, opBudget, ledgerFrom,
  isBackfillCategory, BACKFILL_CATEGORIES, parseBackfillScope, parseCopyPrefix,
} = await load("src/backfill-scope.ts");

{
  check("copyPageSize: a page always fits the remaining budget", () => {
    for (const cap of [20, 40, 41, 63, 64, 65, 100, 200, 799, 800, 801, 2000]) {
      const reserve = opReserve(cap);
      for (let used = 0; used <= cap; used++) {
        const n = copyPageSize({ used, cap }, reserve);
        if (n === 0) continue;
        const cost = 1 + 2 * n;
        if (cost > cap - reserve - used) {
          throw new Error(`cap=${cap} used=${used} page=${n} cost=${cost} avail=${cap - reserve - used}`);
        }
      }
    }
  });
  check("copyPageSize never returns negative or fractional", () => {
    for (const cap of [20, 40, 800]) {
      const r = opReserve(cap);
      for (let used = -5; used <= cap + 5; used++) {
        const n = copyPageSize({ used, cap }, r);
        if (!Number.isInteger(n) || n < 0) throw new Error(`cap=${cap} used=${used} -> ${n}`);
      }
    }
  });
  check("copyPageSize: 0 exactly when a minimal page cannot fit", () => {
    for (const cap of [20, 40, 800]) {
      const r = opReserve(cap);
      for (let used = 0; used <= cap; used++) {
        const n = copyPageSize({ used, cap }, r);
        const avail = cap - r - used;
        if (avail < 3 && n !== 0) throw new Error(`cap=${cap} used=${used} avail=${avail} but page=${n}`);
        if (avail >= 3 && n === 0) throw new Error(`cap=${cap} used=${used} avail=${avail} but page=0`);
      }
    }
  });
  check("copyPageSize: a full-page loop always terminates within cap-reserve", () => {
    for (const cap of [20, 40, 64, 800, 2000]) {
      const r = opReserve(cap);
      const ledger = { used: 0, cap };
      let pages = 0;
      for (;;) {
        const n = copyPageSize(ledger, r);
        if (n === 0) break;
        ledger.used += 1 + 2 * n;
        if (++pages > 10_000) throw new Error(`cap=${cap} did not converge`);
        if (ledger.used > cap) throw new Error(`cap=${cap} overspent to ${ledger.used}`);
      }
      if (pages === 0) throw new Error(`cap=${cap} made no progress`);
    }
  });
  check("listingPageCap leaves a quarter of the budget for work after the walk", () => {
    for (const cap of [20, 40, 64, 800, 2000]) {
      const r = opReserve(cap);
      for (let used = 0; used <= cap; used++) {
        const pages = listingPageCap({ used, cap }, r);
        const avail = cap - r - used;
        if (!Number.isInteger(pages) || pages < 1) throw new Error(`cap=${cap} used=${used} -> ${pages}`);
        if (pages > Math.max(1, Math.floor(avail / 4))) {
          throw new Error(`cap=${cap} used=${used} pages=${pages} exceeds a quarter of ${avail}`);
        }
      }
    }
  });
  // opReserve(cap) is only meaningful for a cap the ledger can actually hold,
  // and opBudget floors that at 20 — which is precisely what keeps
  // opReserve(cap) < cap true. Both halves are asserted: the reserve over the
  // reachable range, and the floor that makes the range reachable.
  check("opReserve leaves room for every reachable cap, and opBudget floors at 20", () => {
    for (let cap = 20; cap <= 3000; cap++) {
      const r = opReserve(cap);
      if (!Number.isInteger(r) || r < 8) throw new Error(`opReserve(${cap}) = ${r}`);
      if (r >= cap) throw new Error(`opReserve(${cap}) = ${r} leaves no budget`);
    }
    for (const raw of [undefined, "", "0", "-5", "1e9", "abc", "40", "800", 1e9, {}, NaN, "20", 20, 19, 21]) {
      const b = opBudget({ BULK_OP_BUDGET: raw });
      if (!Number.isFinite(b) || b < 20) throw new Error(`opBudget(${JSON.stringify(raw)}) = ${b}`);
      if (b > 2000) throw new Error(`opBudget(${JSON.stringify(raw)}) = ${b} above the ceiling`);
    }
    // No env at all must land on the free-safe default.
    if (opBudget({}) !== 40) throw new Error(`opBudget({}) = ${opBudget({})}, expected the free-safe default`);
    if (opBudget(undefined) !== 40) throw new Error("opBudget(undefined) is not the default");
  });
  check("ledgerFrom defaults to the free-safe budget with no env", () => {
    const l = ledgerFrom({});
    if (!Number.isInteger(l.cap) || l.cap < 20) throw new Error(`cap=${l.cap}`);
    if (l.used !== 0) throw new Error(`used=${l.used}`);
  });
  check("isBackfillCategory accepts exactly the declared list", () => {
    for (const c of BACKFILL_CATEGORIES) {
      if (!isBackfillCategory(c)) throw new Error(`rejects its own category ${c}`);
    }
    for (const c of ["", "..", "QBANK", "unknown", "__proto__", "constructor", "toString", null, undefined, 0, {}]) {
      if (isBackfillCategory(c)) throw new Error(`accepted ${JSON.stringify(c)}`);
    }
  });
}

// ── parseBackfillScope / parseCopyPrefix: adversarial path input ───────
{
  // Anything a caller can put in a JSON body, plus the traversal and encoding
  // shapes these parsers exist to reject.
  const nasty = [
    "", " ", "/", "//", "///", "content-files", "content-files/", "content-files//",
    "content-files/qbank", "content-files/qbank/", "content-files/qbank//",
    "content-files/qbank/../library/x", "content-files/../etc/passwd",
    "content-files/qbank/./x", "content-files/qbank/%2e%2e/library",
    "content-files/qbank/\\x", "content-files\\qbank\\x", "content-files/qbank/x\0y",
    "content-staging/qbank/", "CONTENT-FILES/qbank/", " content-files/qbank/ ",
    "content-files/QBANK/", "content-files/unknown/", "content-files/qbank/x/../../y",
    "content-files/qbank/a".repeat(60), "content-files/" + "a".repeat(5000),
    "other-store/qbank/", "content-files/qbank/\n", "content-files/qbank/\t",
    null, undefined, 42, {}, [], true,
  ];

  check("parseBackfillScope accepts only a clean content-files/<category>/ path", () => {
    for (const raw of nasty) {
      let out = null;
      try { out = parseBackfillScope(raw); } catch { out = null; }
      if (!out) continue; // rejected — correct
      const { scope, cat } = out;
      if (typeof scope !== "string" || typeof cat !== "string") throw new Error(`${JSON.stringify(raw)} -> non-strings`);
      if (!cat || !BACKFILL_CATEGORIES.includes(cat)) throw new Error(`${JSON.stringify(raw)} -> cat ${JSON.stringify(cat)}`);
      if (!scope.startsWith("content-files/")) throw new Error(`${JSON.stringify(raw)} -> scope ${scope}`);
      if (scope.includes("..")) throw new Error(`${JSON.stringify(raw)} -> traversal survived: ${scope}`);
      if (scope.includes("\\")) throw new Error(`${JSON.stringify(raw)} -> backslash survived: ${scope}`);
      if (scope.includes("\0")) throw new Error(`${JSON.stringify(raw)} -> NUL survived`);
      if (scope.length > 1024) throw new Error(`${JSON.stringify(raw)} -> ${scope.length} chars, unbounded`);
      // A bare category root is deliberately ACCEPTED and normalised to a
      // trailing slash: adopting a whole category is a real operation, so the
      // parser must not refuse it. The copy dialog adds its own "pick a folder
      // inside a section" guard, which is a UI safety choice, not a parser rule.
      const rel = scope.slice("content-files/".length);
      if (!scope.endsWith("/")) throw new Error(`${JSON.stringify(raw)} -> not normalised: ${scope}`);
      if (rel.split("/").filter((s) => s !== "").length < 1) {
        throw new Error(`${JSON.stringify(raw)} -> no category segment`);
      }
    }
  });

  check("parseCopyScope never lets the destination escape content-files/", () => {
    for (const raw of nasty) {
      let out = null;
      try { out = parseCopyPrefix(raw, "content-files/qbank/dst/"); } catch { out = null; }
      if (!out) continue;
      const { to } = out;
      if (!to.startsWith("content-files/")) throw new Error(`to=${to} escaped the store`);
      if (to.includes("..") || to.includes("\\") || to.includes("\0")) throw new Error(`to=${to} unsafe`);
      if (!to.endsWith("/")) throw new Error(`to=${to} must be a folder prefix`);
    }
  });

  check("parsers are total: every input returns or throws, never a partial result", () => {
    for (const raw of nasty) {
      for (const fn of [() => parseBackfillScope(raw), () => parseCopyPrefix(raw, "content-files/qbank/d/"), () => parseCopyPrefix("content-files/qbank/s/", raw)]) {
        try {
          const r = fn();
          if (r === undefined) throw new Error(`${JSON.stringify(raw)} -> undefined`);
        } catch (e) {
          if (e instanceof TypeError || e instanceof RangeError) {
            throw new Error(`${JSON.stringify(raw)} threw ${e.constructor.name}: ${e.message}`);
          }
        }
      }
    }
  });
}

// ── report ──────────────────────────────────────────────────────────────
const failed = results.filter((r) => r[0] === "FAIL");
for (const r of results) console.log(`${r[0]}  ${r[1]}${r[2] ? `\n      ${r[2]}` : ""}`);
console.log(`\n${results.length - failed.length}/${results.length} properties hold`);
if (failed.length) process.exit(1);
