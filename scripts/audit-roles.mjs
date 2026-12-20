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
 *   4. Every declared role has a label key. `roleLabelKey` is the one place the
 *      client names a role id (a name is a dictionary key, and keys cannot be
 *      derived), and its default branch returns the id, so a role added without
 *      a case renders `content_admin` in the UI instead of a sentence — visible
 *      rather than wrong, which is why it survived review twice.
 *
 *   3. The role values a request may carry are not all assignable: every role
 *      has to be one the `users.role` CHECK constraint accepts. Checked by
 *      reading the migration that last wrote that constraint.
 *
 * Check 3 is reported, not enforced. It fails today for a real reason — the
 * baseline schema allows only `student` and `admin`, so `content_admin` cannot
 * be stored at all — and a rebuild of `users` is not a decision this script
 * gets to make: ten tables cascade from it, including content_objects and
 * progress_documents, so a naive rebuild deletes every content object and every
 * student's progress. Until that migration exists, the gap is printed on every
 * build rather than hidden.
 *
 * Wired into `npm run prebuild` and therefore into CI, so a branch that adds a
 * role and forgets a surface fails before it builds.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { readRoles, renderRs, renderTs, RS_OUT, SOURCE, TS_OUT } from "./gen-roles.mjs";

const root = fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]$/, "");
const failures = [];
const gaps = [];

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

/** 3. Every role is one the users table accepts. */
const MIGRATIONS = join(root, "cloudflare/worker/migrations");
let checkConstraint = null;
for (const name of readdirSync(MIGRATIONS).sort()) {
  const sql = readFileSync(join(MIGRATIONS, name), "utf8");
  for (const m of sql.matchAll(/role\s+TEXT[^,]*CHECK\s*\(\s*role\s+IN\s*\(([^)]*)\)/gi)) {
    checkConstraint = { file: name, values: [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]) };
  }
}
if (checkConstraint) {
  const missing = data.roles.filter((id) => !checkConstraint.values.includes(id));
  if (missing.length) {
    gaps.push(
      `cloudflare/worker/migrations/${checkConstraint.file} allows only ${checkConstraint.values.join(", ")}, ` +
        `so ${missing.join(", ")} cannot be stored in users.role. The Worker accepts it and the admin UI offers it; ` +
        `the database refuses it. Widening it means rebuilding users, and ten tables cascade from that table ` +
        `(content_objects, progress_documents, sessions, ...), so it is a migration decision, not a one-line edit.`,
    );
  }
}

if (gaps.length) {
  console.warn("audit:roles - KNOWN GAP (not fixed in this branch)\n");
  for (const g of gaps) console.warn(`  ! ${g}`);
  console.warn("");
}

if (failures.length) {
  console.error("audit:roles - FAILED\n");
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(
  gaps.length
    ? `OK  - ${data.roles.length} roles, declared once (${data.roles.join(", ")}), copies in step`
    : `OK  - ${data.roles.length} roles, declared once (${data.roles.join(", ")}), copies in step, users.role accepts every one`,
);
