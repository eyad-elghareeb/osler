#!/usr/bin/env node
/** Pairing-secret crypto for P2P sync: real WebCrypto, no network. */
import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = process.cwd();
const checks = [];
const check = (n, ok, d = "") => checks.push({ n, ok: !!ok, d });
const dir = mkdtempSync(path.join(tmpdir(), "osler-p2pc-"));
let m = null;
try {
  const out = path.join(dir, "c.mjs");
  await build({ entryPoints: [path.join(root, "src/lib/osler/sync/p2p-crypto.ts")], outfile: out, bundle: true, format: "esm", logLevel: "silent" });
  m = await import(pathToFileURL(out).href);
} catch (e) { check("p2p-crypto builds", false, e.message); }
finally { rmSync(dir, { recursive: true, force: true }); }

if (m) {
  const rejects = async (p, re) => { try { await p; return false; } catch (e) { return re.test(e.message); } };
  const a = m.generatePairingSecret(), b = m.generatePairingSecret();
  check("secret is 32 base32 chars (160 bits) and unique", /^[A-Z2-7]{32}$/.test(a) && a !== b);
  const ka = await m.derivePairingKeys(a), ka2 = await m.derivePairingKeys(a.toLowerCase().replace(/(.{8})/g, "$1-"));
  const kb = await m.derivePairingKeys(b);
  check("same secret gives the same room, different secret a different one", ka.roomId === ka2.roomId && ka.roomId !== kb.roomId);
  check("room id is not derived in the clear from the secret", !ka.roomId.includes(a));
  check("a short or malformed code is rejected", await rejects(m.derivePairingKeys("ABCD"), /Invalid/));
  const payload = { timestamp: Date.now(), data: { notes: [{ id: "1", updatedAt: Date.now() }] } };
  const sealed = await m.sealPayload(ka.key, payload);
  check("the ciphertext does not contain the plaintext", !sealed.includes("notes"));
  const got = await m.openPayload(ka2.key, sealed, { seen: new Set() });
  check("a payload round-trips with the same secret", JSON.stringify(got) === JSON.stringify(payload));
  check("a wrong-key payload is rejected", await rejects(m.openPayload(kb.key, sealed, { seen: new Set() }), /not authentic/));
  const env = JSON.parse(sealed); const ct = Buffer.from(env.ct, "base64"); ct[5] ^= 1; env.ct = ct.toString("base64");
  check("a tampered payload is rejected", await rejects(m.openPayload(ka.key, JSON.stringify(env), { seen: new Set() }), /not authentic/));
  // Large payloads: btoa(String.fromCharCode(...bytes)) throws RangeError past ~100k bytes.
  for (const size of [200_000, 2_000_000, 4_800_000]) {
    const big = { timestamp: Date.now(), data: { blob: "x".repeat(size) } };
    let ok = false, why = "";
    try {
      const sealedBig = await m.sealPayload(ka.key, big);
      const back = await m.openPayload(ka.key, sealedBig, { seen: new Set() });
      ok = back.data.blob.length === size && back.data.blob[size - 1] === "x";
    } catch (e) { why = e.message; }
    check(`a ${(size / 1e6).toFixed(1)}MB payload round-trips through seal/open`, ok, why);
  }
  check("a payload over the 5MB cap is still refused", await rejects(m.sealPayload(ka.key, { data: "x".repeat(5_300_000) }), /too large/));
  const seen = new Set(); await m.openPayload(ka.key, sealed, { seen });
  check("a replayed payload is not applied twice", await rejects(m.openPayload(ka.key, sealed, { seen }), /replay/));
  const old = await m.sealPayload(ka.key, payload, Date.now() - 3600e3);
  check("a stale payload is rejected", await rejects(m.openPayload(ka.key, old, { seen: new Set() }), /stale/));
  const future = await m.sealPayload(ka.key, { data: { n: [{ updatedAt: Date.now() + 4e11 }] } });
  check("a far-future timestamp is rejected even when authentic", await rejects(m.openPayload(ka.key, future, { seen: new Set() }), /future/));
  // Every stamp a merge ranks by must be covered, not only updatedAt: a
  // future completedAt/unlockedAt/deletedAt or bookmark counter pins the
  // record against deletion exactly the same way.
  for (const [label, data] of [
    ["completedAt", { s: [{ completedAt: Date.now() + 4e11 }] }],
    ["unlockedAt", { a: { x: { unlockedAt: Date.now() + 4e11 } } }],
    ["deletedAt", { n: [{ deletedAt: Date.now() + 4e11 }] }],
    ["bookmark counter", { b: { "article-1": { a: Date.now() + 4e11 } } }],
  ]) {
    const sealedFuture = await m.sealPayload(ka.key, { data });
    check(`a far-future ${label} is rejected even when authentic`, await rejects(m.openPayload(ka.key, sealedFuture, { seen: new Set() }), /future/));
  }
  check("an oversized envelope is rejected before decryption", await rejects(m.openPayload(ka.key, "x".repeat(8e6), { seen: new Set() }), /too large/));
  check("garbage is rejected as malformed", await rejects(m.openPayload(ka.key, "not json", { seen: new Set() }), /malformed/));
}
for (const c of checks) console.log(`${c.ok ? "ok  " : "FAIL"} ${c.n}${c.ok || !c.d ? "" : "\n     " + c.d}`);
const bad = checks.filter((c) => !c.ok);
if (bad.length) { console.log(`\n${bad.length} of ${checks.length} checks failed`); process.exit(1); }
console.log(`\nall ${checks.length} checks passed`);
