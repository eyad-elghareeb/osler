#!/usr/bin/env node
/**
 * Fail when a role list is written twice.
 *
 * Four checks, because a second copy can appear in three ways and a role can
 * arrive without a name:
 *
 *   1. The generated copies drifted from the Worker's list (someone edited the
 *      source and did not run `npm run gen:roles`).
 *   2. A module hand-wrote the set again — a `new Set([...])` or an array
 *      literal naming two or more roles. That is the shape that produced five
 *      copies in the Worker and a sixth in the desktop crate.
 *   3. The role values a request may carry are not all assignable: every role
 *      has to be one the `users.role` CHECK constraint accepts. Checked by
 *      reading the migration that last wrote that constraint.
 *
 * Check 3 used to be reported rather than enforced, because the baseline
 * schema allows only `student` and `admin` and a rebuild of `users` cascades
 * from ten tables. Migration 0042 makes the extra tiers storable in
 * `user_scopes` instead, so the check is now a build failure: a role that is
 * neither in the CHECK constraint nor a scope can never be held by anyone.
 *
 *   4. Every declared role has a label key. `roleLabelKey` is the one place the
 *      client names a role id (a name is a dictionary key, and keys cannot be
 *      derived), and its default branch returns the id, so a role added without
 *      a case renders `content_admin` in the UI instead of a sentence.
 *
 * Wired into `npm run prebuild` and therefore into CI, so a branch that adds a
 * role and forgets a surface fails before it builds.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { listFrom, readRoles, renderRs, renderTs, RS_OUT, SOURCE, TS_OUT } from "./gen-roles.mjs";

const root = fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]$/, "");
const failures = [];

/** 1. Generated copies match the source. */
const data = readRoles();
for (const [path, render, label] of [
  [TS_OUT, renderTs, "client"],
  [RS_OUT, renderRs, "desktop"],
]) {
  let actual = "";
  try {
    actual = readFileSync(path, "utf8");
  } catch {
    failures.push(`${relative(root, path)} is missing (the ${label} copy of the role list) — run npm run gen:roles`);
    continue;
  }
  if (actual !== render(data)) {
    failures.push(`${relative(root, path)} has drifted from ${relative(root, SOURCE)} — run npm run gen:roles`);
  }
}

/** 2. No other module restates the set. */
const SCAN_DIRS = ["cloudflare/worker/src", "src", "native-instance-manager/src", "crates/osler-core/src"];
const ALLOWED = new Set([
  relative(root, SOURCE),
  // The generated copies are the list, by definition.
  relative(root, TS_OUT),
  relative(root, RS_OUT),
]);
const SKIP = /(^|\/)(node_modules|__tests__|tests?|fixtures)\//;

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (SKIP.test(path + "/")) continue;
    const st = statSync(path);
    if (st.isDirectory()) yield* walk(path);
    else if (/\.(ts|tsx|rs)$/.test(name)) yield path;
  }
}

const roleLiteral = (id) => new RegExp(`["'\`]${id}["'\`]`);
for (const dir of SCAN_DIRS) {
  let files;
  try {
    files = [...walk(join(root, dir))];
  } catch {
    continue;
  }
  for (const file of files) {
    const rel = relative(root, file);
    if (ALLOWED.has(rel)) continue;
    const text = readFileSync(file, "utf8");
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      // The shapes a restated set takes: a Set built from role literals, or an
      // array/const that names the whole namespace.
      const isSet = /new Set\(\s*\[/.test(line);
      const isArrayConst = /(?:const|static|let)\s+[A-Z_]*(?:ROLES|ROLE_SET|STAFF)[A-Z_]*\s*[:=]/.test(line);
      if (!isSet && !isArrayConst) continue;
      const hits = data.roles.filter((id) => roleLiteral(id).test(line));
      // A line that names the whole set, or the whole admin namespace, is a
      // copy. A line that names a deliberate subset is policy (what an MCP
      // token may assign, for instance) and is allowed to stay written out.
      const wholeSet = hits.length === data.roles.length;
      const wholeNamespace = hits.length === data.namespace.length && hits.every((id) => data.namespace.includes(id));
      if (wholeSet || wholeNamespace) {
        failures.push(`${rel}:${i + 1} writes the role set again (${hits.join(", ")}) — import it from roles.ts`);
      }
    }
  }
}

/** 4. Every declared role has a label key in the client's roleLabelKey. */
const LABELS = join(root, "src/lib/osler/roles.ts");
let labelCases = null;
try {
  const labelsSrc = readFileSync(LABELS, "utf8");
  const fn = labelsSrc.match(/export function roleLabelKey[\s\S]*?\n}/);
  if (fn) labelCases = [...fn[0].matchAll(/case\s+"([^"]+)":/g)].map((m) => m[1]);
  else failures.push(`${relative(root, LABELS)}: no roleLabelKey function to read labels from — if it moved, update this audit`);
} catch {
  failures.push(`${relative(root, LABELS)} is missing (the client's role labels) — every role needs a name to render`);
}
if (labelCases) {
  const unlabeled = data.roles.filter((id) => !labelCases.includes(id));
  if (unlabeled.length) {
    failures.push(
      `${relative(root, LABELS)}: roleLabelKey has no label for ${unlabeled.join(", ")} — ` +
        `the default branch returns the id, so the UI would show the key rather than a name`,
    );
  }
}

/** 3. Every role is reachable, and every role the column stores is accepted by
 *  it. Two ways to be reachable: the CHECK constraint accepts the value, or a
 *  scope row grants the tier. Before migration 0042 only the first existed, and
 *  `content_admin` - which the Worker, the panel and MCP all offer - could not be
 *  stored at all. That is now a build failure rather than a note in a log. */
const MIGRATIONS = join(root, "cloudflare/worker/migrations");
let checkConstraint = null;
let scopeTable = false;
for (const name of readdirSync(MIGRATIONS).sort()) {
  const sql = readFileSync(join(MIGRATIONS, name), "utf8");
  if (/CREATE TABLE IF NOT EXISTS user_scopes/i.test(sql)) scopeTable = true;
  // Only the users table's own constraint: staff_grants.role (0044) is a
  // different column with its own tier list, and reading it as the
  // users.role CHECK would report every stored role as unstorable.
  for (const table of sql.matchAll(/CREATE TABLE(?: IF NOT EXISTS)?\s+users\s*\(([\s\S]*?)\n\);/gi)) {
    for (const m of table[1].matchAll(/role\s+TEXT[^,]*CHECK\s*\(\s*role\s+IN\s*\(([^)]*)\)/gi)) {
      checkConstraint = { file: name, values: [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]) };
    }
  }
}

const rolesSrc = readFileSync(SOURCE, "utf8");
const stored = listFrom(rolesSrc, "STORED_ROLES");
const scopes = listFrom(rolesSrc, "SCOPES");

if (!checkConstraint) {
  failures.push("no migration declares the users.role CHECK constraint — this audit cannot tell what the column stores");
} else {
  for (const role of stored) {
    if (!checkConstraint.values.includes(role)) {
      failures.push(`${role} is in STORED_ROLES but migrations/${checkConstraint.file} does not accept it (allows ${checkConstraint.values.join(", ")})`);
    }
  }
  for (const role of data.roles) {
    if (stored.includes(role)) continue;
    if (!scopes.includes(role)) {
      failures.push(`${role} is neither storable in users.role (${stored.join(", ")}) nor a scope (${scopes.join(", ")}): no user could ever hold it`);
    }
  }
  for (const scope of scopes) {
    if (!data.roles.includes(scope)) failures.push(`SCOPES names "${scope}", which is not a role in ROLES`);
    if (stored.includes(scope)) failures.push(`"${scope}" is in both STORED_ROLES and SCOPES: it would be stored twice and could disagree with itself`);
  }
  if (scopes.length && !scopeTable) {
    failures.push("SCOPES is non-empty but no migration creates user_scopes");
  }
}

if (failures.length) {
  console.error("audit:roles - FAILED\n");
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(
  `OK  - ${data.roles.length} roles, declared once (${data.roles.join(", ")}): ${stored.join(", ")} in users.role, ` +
    `${scopes.length ? scopes.join(", ") + " by scope" : "no scope tiers"}, copies in step`,
);
