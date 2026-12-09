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
  const seen = new Set(); await m.openPayload(ka.key, sealed, { seen });
  check("a replayed payload is not applied twice", await rejects(m.openPayload(ka.key, sealed, { seen }), /replay/));
  const old = await m.sealPayload(ka.key, payload, Date.now() - 3600e3);
  check("a stale payload is rejected", await rejects(m.openPayload(ka.key, old, { seen: new Set() }), /stale/));
  const future = await m.sealPayload(ka.key, { data: { n: [{ updatedAt: Date.now() + 4e11 }] } });
  check("a far-future timestamp is rejected even when authentic", await rejects(m.openPayload(ka.key, future, { seen: new Set() }), /future/));
  check("an oversized envelope is rejected before decryption", await rejects(m.openPayload(ka.key, "x".repeat(8e6), { seen: new Set() }), /too large/));
  check("garbage is rejected as malformed", await rejects(m.openPayload(ka.key, "not json", { seen: new Set() }), /malformed/));
}
for (const c of checks) console.log(`${c.ok ? "ok  " : "FAIL"} ${c.n}${c.ok || !c.d ? "" : "\n     " + c.d}`);
const bad = checks.filter((c) => !c.ok);
if (bad.length) { console.log(`\n${bad.length} of ${checks.length} checks failed`); process.exit(1); }
console.log(`\nall ${checks.length} checks passed`);
