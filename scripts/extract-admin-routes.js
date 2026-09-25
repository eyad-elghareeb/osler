// Extract the real admin route contract from the Worker so the API reference
// documents what the code actually does instead of what it used to do.
// Run from repo root: node scripts/extract-admin-routes.js
const fs = require("fs");
const path = require("path");

const src = fs.readFileSync(
  path.join(__dirname, "..", "cloudflare", "worker", "src", "index.ts"),
  "utf8",
);
const lines = src.split(/\r?\n/);

const ROUTE = /path\s*===\s*"(\/v1\/[^"]+)"|path\.startsWith\("(\/v1\/[^"]+)"\)|path\.match\(\/\^(\/v1\/[^/]+)/;
const METHOD = /request\.method\s*===\s*"([A-Z]+)"/;
const GUARD = /if\s*\(!is(Admin|ContentAdmin|Author|Any)\(session\)\)/;

const rows = [];
lines.forEach((line, i) => {
  const m = line.match(ROUTE);
  if (!m) return;
  // Walk back a few lines for the method + guard, and forward for the
  // sub-route matcher (a startsWith block usually has several methods).
  const before = lines.slice(Math.max(0, i - 6), i + 1).join("\n");
  const after = lines.slice(i, i + 40).join("\n");
  const method = (before.match(METHOD) || after.match(METHOD) || [])[1] || "?";
  const guard = (after.match(GUARD) || [])[1] || "none";
  const path = m[1] || m[2] || m[3];
  rows.push({ line: i + 1, method, path, guard, dynamic: Boolean(m[3]) });
});

const seen = new Set();
for (const r of rows) {
  const key = `${r.method} ${r.path}`;
  if (seen.has(key)) continue;
  seen.add(key);
  const auth = { Admin: "admin", ContentAdmin: "admin|content_admin", Author: "any signed-in", Any: "any", none: "none" }[r.guard];
  console.log(`${r.method.padEnd(6)} ${r.path.padEnd(46)} ${String(auth).padEnd(20)} line ${r.line}`);
}
console.log(`\n${seen.size} distinct admin routes`);
