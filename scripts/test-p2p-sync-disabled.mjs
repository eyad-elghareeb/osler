#!/usr/bin/env node
/**
 * P2P sync must be unreachable until it has a pairing secret.
 * Bundles src/lib/osler/sync/p2p-guard.ts for the flag and the timestamp
 * ceiling (behaviour), and checks that every entry point is gated on the flag
 * (structure). It does not open a socket: see the PR body.
 */
import { build } from "esbuild";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = process.cwd();
const checks = [];
const check = (name, ok, d = "") => checks.push({ name, ok: !!ok, d });
const read = (f) => readFileSync(path.join(root, f), "utf8");

const guardPath = "src/lib/osler/sync/p2p-guard.ts";
let guard = null;
const dir = mkdtempSync(path.join(tmpdir(), "osler-p2p-"));
try {
  try {
    const out = path.join(dir, "guard.mjs");
    await build({ entryPoints: [path.join(root, guardPath)], outfile: out, bundle: true, format: "esm", logLevel: "silent" });
    guard = await import(pathToFileURL(out).href);
  } catch (e) {
    check("p2p-guard module builds", false, e.message);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (guard) {
  check("the P2P flag is off", guard.P2P_SYNC_ENABLED === false);
  const now = 1_800_000_000_000;
  const throws = (p) => { try { guard.assertSaneTimestamps(p, now); return false; } catch { return true; } };
  check("a far-future record timestamp is refused", throws({ data: { notes: [{ id: "a", updatedAt: now + 10 * 365 * 864e5 }] } }));
  check("a far-future payload timestamp is refused", throws({ timestamp: now + 864e5 * 400, data: {} }));
  check("an ordinary timestamp passes", !throws({ timestamp: now, data: { n: [{ updatedAt: now - 5 }] } }));
  check("a small clock skew passes", !throws({ timestamp: now + 60_000, data: {} }));
}

const transport = read("src/lib/osler/sync/network-transport.ts");
for (const fn of ["async start()", "async enterPairing(", "async sendTo(", "async connectTo(", "async connectToDevice(", "private async handleIncomingData("]) {
  const i = transport.indexOf(fn);
  const body = i < 0 ? "" : transport.slice(i, i + 420);
  check(`transport ${fn.trim()} is gated on the flag`, /if \(!P2P_SYNC_ENABLED\) return;/.test(body), i < 0 ? "not found" : "");
}
check("transport createPairing refuses while the flag is off", /async createPairing\(\)[^]{0,120}if \(!P2P_SYNC_ENABLED\) throw/.test(transport));
check("the panel renders nothing while the flag is off", /if \(!P2P_SYNC_ENABLED\) return null;/.test(read("src/components/osler/sync/network-sync-panel.tsx")));
const profile = read("src/components/osler/profile.tsx");
check("the profile Wifi entry point is gated", /P2P_SYNC_ENABLED && \(\s*<button[^]*?setSyncOpen\(true\)/.test(profile));
check("the sync modal is gated", /P2P_SYNC_ENABLED && syncOpen/.test(profile));
check("the merge path checks timestamps", /assertSaneTimestamps\(payload\)/.test(read("src/lib/osler/sync/sync-helpers.ts")));

for (const c of checks) console.log(`${c.ok ? "ok  " : "FAIL"} ${c.name}${c.ok || !c.d ? "" : "\n     " + c.d}`);
const bad = checks.filter((c) => !c.ok);
if (bad.length) { console.log(`\n${bad.length} of ${checks.length} checks failed`); process.exit(1); }
console.log(`\nall ${checks.length} checks passed`);
