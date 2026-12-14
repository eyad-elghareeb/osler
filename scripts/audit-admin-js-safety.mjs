/**
 * The admin app's renderer must stay boring: `npm run audit:admin-js-safety`.
 *
 * The Tauri window runs with the app's own privileges, so a renderer that can be
 * talked into `eval`, a `javascript:` URL, or a plaintext secret in
 * `localStorage` hands the machine to whoever wrote the string. This is a small,
 * static sweep of the four shapes that matter, so a future edit cannot quietly
 * reintroduce one:
 *
 *   1. eval / new Function — no dynamic code, ever.
 *   2. `javascript:` URLs — a link the app builds from remote data must not be
 *      able to name a scheme.
 *   3. plain http:// endpoints — only localhost, which is the dev default.
 *   4. secrets in localStorage — the window stores UI preferences there; tokens
 *      belong in the vault/credential store, never in a web storage area any
 *      script in the window can read.
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = "tauri-admin/frontend";
/** localStorage keys that would mean a credential is sitting in web storage. */
const SECRET_KEY = /(token|secret|password|passwd|credential|apikey|api_key|bearer|private)/i;

/** Plain-http hosts that are not endpoints: the SVG/XML namespace names. */
const NAMESPACE_HOSTS = new Set(["www.w3.org", "w3.org"]);

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith(".js")) out.push(full);
  }
  return out;
}

const offenders = [];
let checked = 0;
for (const file of walk(ROOT)) {
  checked++;
  const lines = fs.readFileSync(file, "utf8").split("\n");
  lines.forEach((line, i) => {
    const where = `${file}:${i + 1}`;
    if (/\beval\s*\(|\bnew\s+Function\s*\(/.test(line)) offenders.push(`${where}: dynamic code (${line.trim().slice(0, 90)})`);
    if (/javascript:/i.test(line)) offenders.push(`${where}: javascript: URL (${line.trim().slice(0, 90)})`);
    for (const m of line.matchAll(/http:\/\/([a-z0-9.\-:]+)/gi)) {
      const host = m[1].toLowerCase();
      if (host.startsWith("localhost") || host.startsWith("127.0.0.1")) continue;
      if (NAMESPACE_HOSTS.has(host)) continue;
      offenders.push(`${where}: plain-http endpoint ${host}`);
    }
    for (const m of line.matchAll(/localStorage\.(?:getItem|setItem|removeItem)\(\s*["'`]([^"'`]+)["'`]/g)) {
      if (SECRET_KEY.test(m[1])) offenders.push(`${where}: secret-looking localStorage key "${m[1]}"`);
    }
  });
}

if (offenders.length) {
  console.error(`audit:admin-js-safety - ${offenders.length} problem(s)`);
  for (const o of offenders) console.error(`  - ${o}`);
  process.exit(1);
}
console.log(`audit:admin-js-safety - ok (${checked} files: no eval, no javascript: URLs, no plain-http endpoints, no secrets in localStorage)`);
