#!/usr/bin/env node
/**
 * Cohort + qid, proven locally to the limit a laptop allows.
 * `npm run test:cohort-qid-local`.
 *
 * Eyad asked whether cohort/qid really need a deploy to test. This file is
 * the half of the answer that needs no Worker runtime at all, and
 * `cloudflare/worker/src/__tests__/cohort-qid-local-e2e.test.ts` is the other
 * half (the real fetch handler on local D1 + R2 under workerd). Together:
 *
 * 1. **Every migration set applies from zero.** Core, exams, sync and
 *    telemetry, in filename order, into a fresh SQLite database each, with
 *    foreign keys on and an integrity check after. A migration that only
 *    ever met a database that already had the previous ones is exactly the
 *    kind that breaks a fresh instance.
 * 2. **A pre-cohort instance upgrades in place.** A core database built only
 *    to 0018 (the last migration before `users.cohort_id`), seeded with a
 *    legacy admin, students, a published pack at its legacy R2 key and an
 *    API token, then migrated to head: every row lands in the default
 *    cohort, the published key is byte-for-byte what it was, and the same
 *    logical key becomes publishable by a second cohort while staying
 *    unique inside one.
 * 3. **Legacy admin grants survive.** `role='admin'` still derives admin;
 *    the `content_admin` tier that `users.role` could never store arrives
 *    as a `user_scopes` row (0042) and derives, grants and revokes through
 *    the real `roles.ts` derivation — no hand-run UPDATE, no rebuild.
 * 4. **R2 keys: every cohort is prefixed, legacy keys need the copy.**
 *    The seam binds `tenants/<cohort>/` for every batch, default included
 *    (withScope), so a legacy unprefixed object is invisible until the
 *    operational copy step in docs/cohort-tenancy.md moves it under
 *    `tenants/default/` — simulated here, not asserted. A named cohort
 *    never sees a legacy or another cohort's key, a crafted
 *    `tenants/<other>/…` key cannot reach the other cohort (the prefix
 *    is prepended, never resolved), and `_osler.config.json` stays shared.
 * 5. **Exams upgrade the same way.** A pre-cohort exams database (to 0002)
 *    with a cohort-less exam migrates to head and the exam is the default
 *    cohort's, not nobody's.
 *
 * What this cannot prove is listed in docs/cohort-tenancy.md ("What still
 * needs a real deploy") — DNS, certificates, Google/Turnstile on a real
 * subdomain, and Cloudflare Pages/Worker asset behaviour (`_redirects`
 * included: there is deliberately no such file, and only the real edge
 * can prove a missing one is served the way the docs claim).
 */
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { runNpx } from "./lib/npx.mjs";

const CLAIM = "runs: every migration set from zero, a pre-cohort database upgraded with legacy rows and keys, and the tenant bucket wrapper over a legacy key layout";

const TENANT_OUT = "out/.cohort-qid-local-tenant.cjs";
const ROLES_OUT = "out/.cohort-qid-local-roles.cjs";
for (const [src, out] of [
  ["cloudflare/worker/src/tenant.ts", TENANT_OUT],
  ["cloudflare/worker/src/roles.ts", ROLES_OUT],
]) {
  runNpx(["esbuild", src, "--bundle", "--platform=node", "--format=cjs", `--outfile=${out}`, "--log-level=error"]);
}
const tenant = await import(`../${TENANT_OUT}`);
const roles = await import(`../${ROLES_OUT}`);

let failures = 0;
let checks = 0;
function check(name, condition, detail = "") {
  checks += 1;
  if (condition) return;
  failures += 1;
  console.error(`FAIL  ${name}${detail ? `\n      ${detail}` : ""}`);
}
function equal(name, actual, expected) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const MIGRATION_SETS = [
  ["core", "cloudflare/worker/migrations"],
  ["exams", "cloudflare/worker/migrations-exams"],
  ["sync", "cloudflare/worker/migrations-sync"],
  ["telemetry", "cloudflare/worker/migrations-telemetry"],
];
const migrationFiles = (dir) => readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
function applyMigrations(db, dir, { upTo = null, after = null } = {}) {
  const applied = [];
  for (const file of migrationFiles(dir)) {
    if (upTo && file.slice(0, 4) > upTo) continue;
    if (after && file.slice(0, 4) <= after) continue;
    db.exec(readFileSync(`${dir}/${file}`, "utf8"));
    applied.push(file);
  }
  return applied;
}
function freshDb() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  return db;
}
const tableCount = (db) =>
  db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").get().n;

/* ── 1. Every migration set, from zero ─────────────────────────────────── */

const appliedCounts = {};
for (const [name, dir] of MIGRATION_SETS) {
  const db = freshDb();
  const applied = applyMigrations(db, dir);
  appliedCounts[name] = applied.length;
  check(`${name}: migrations are numbered without gaps or duplicates`, (() => {
    const numbers = applied.map((f) => f.slice(0, 4));
    return new Set(numbers).size === numbers.length && numbers.every((n, i) => Number(n) === i + 1);
  })(), applied.join(", "));
  equal(`${name}: integrity_check is clean after ${applied.length} migrations`, db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  equal(`${name}: foreign_key_check finds nothing`, db.prepare("PRAGMA foreign_key_check").all().length, 0);
  check(`${name}: the schema actually has tables`, tableCount(db) > 0, `${tableCount(db)} tables`);
  console.log(`  ${name}: ${applied.length} migrations from zero, ${tableCount(db)} tables, integrity ok`);
  db.close();
}

/* ── 2+3. A pre-cohort instance, upgraded with its data in place ───────── */

const core = freshDb();
applyMigrations(core, "cloudflare/worker/migrations", { upTo: "0018" });
const NOW = 1_700_000_000_000;
core.exec(`
  INSERT INTO users (id, username, email, display_name, password_hash, password_salt, role, created_at, updated_at) VALUES
    ('u-admin', 'admin', 'admin@example.invalid', 'Admin', 'h', 's', 'admin', ${NOW}, ${NOW}),
    ('u-student', 'student', 'student@example.invalid', 'Student', 'h', 's', 'student', ${NOW}, ${NOW}),
    ('u-editor', 'editor', 'editor@example.invalid', 'Editor', 'h', 's', 'student', ${NOW}, ${NOW});
  INSERT INTO content_objects (id, r2_key_base, content_type, title, status, created_by, created_at, updated_at, published_r2_key)
    VALUES ('pack-legacy', 'content/quiz/pack-legacy', 'quiz', 'Cardiology', 'published', 'u-admin', ${NOW}, ${NOW},
            'content-files/qbank/cardiology/questions.json');
`);
// The tier the old schema could not store, demonstrated before the upgrade:
// this is the failure 0042 exists to route around.
let legacyTierRefused = false;
try {
  core.exec("UPDATE users SET role = 'content_admin' WHERE id = 'u-editor'");
} catch {
  legacyTierRefused = true;
}
check("pre-0042, users.role really cannot hold content_admin", legacyTierRefused);

const upgraded = applyMigrations(core, "cloudflare/worker/migrations", { after: "0018" });
console.log(`  legacy core: seeded at 0018, then ${upgraded.length} migrations to head (${upgraded[0]} .. ${upgraded[upgraded.length - 1]})`);
equal("the upgrade integrity_check is clean", core.prepare("PRAGMA integrity_check").get().integrity_check, "ok");

const legacyPack = core.prepare("SELECT cohort_id, published_r2_key FROM content_objects WHERE id = 'pack-legacy'").get();
equal("a pack published before cohorts belongs to the default cohort", legacyPack.cohort_id, "default");
equal("its published R2 key is untouched by the upgrade", legacyPack.published_r2_key, "content-files/qbank/cardiology/questions.json");
equal(
  "every pre-cohort user is in the default cohort (backfilled, not null)",
  core.prepare("SELECT COUNT(*) AS n FROM users WHERE cohort_id IS NULL OR cohort_id != 'default'").get().n,
  0,
);

// Same logical key, second cohort: allowed. Same key, same cohort: refused.
core.exec(`
  INSERT INTO content_objects (id, r2_key_base, content_type, title, status, created_by, created_at, updated_at, published_r2_key, cohort_id)
    VALUES ('pack-2027', 'content/quiz/pack-2027', 'quiz', 'Cardiology 2027', 'published', 'u-admin', ${NOW}, ${NOW},
            'content-files/qbank/cardiology/questions.json', '2027');
`);
check("a second cohort may publish the same logical path", true);
let duplicateRefused = false;
try {
  core.exec(`
    INSERT INTO content_objects (id, r2_key_base, content_type, title, status, created_by, created_at, updated_at, published_r2_key, cohort_id)
      VALUES ('pack-dupe', 'content/quiz/pack-dupe', 'quiz', 'Dupe', 'published', 'u-admin', ${NOW}, ${NOW},
              'content-files/qbank/cardiology/questions.json', 'default');
  `);
} catch {
  duplicateRefused = true;
}
check("the same path twice inside one cohort is still refused", duplicateRefused);

/* Legacy grants: the admin column, and the scope row that replaces the
 * tier the column could never hold. */
const roleOf = (id) => {
  const row = core.prepare("SELECT role FROM users WHERE id = ?").get(id);
  const scopes = core.prepare("SELECT scope FROM user_scopes WHERE user_id = ?").all(id).map((r) => r.scope);
  return roles.effectiveRole(row.role, scopes);
};
equal("a legacy role='admin' still derives admin after the upgrade", roleOf("u-admin"), "admin");
equal("a student with no grant stays a student", roleOf("u-editor"), "student");
core.exec(`INSERT INTO user_scopes (user_id, scope, granted_at, granted_by) VALUES ('u-editor', 'content_admin', ${NOW}, 'u-admin')`);
equal("a content_admin scope grant derives the tier users.role cannot store", roleOf("u-editor"), "content_admin");
check("the granted tier is staff (reads across cohorts)", roles.isStaffRole(roleOf("u-editor")));
check("the granted tier is not the full admin", !roles.isAdminRole(roleOf("u-editor")));
core.exec("DELETE FROM user_scopes WHERE user_id = 'u-editor'");
equal("revoking the scope row revokes the tier on the next read", roleOf("u-editor"), "student");
// A hand-run UPDATE that leaves both halves set: the broader grant wins,
// which is the documented reading (roles.ts), never a silent demotion.
core.exec(`INSERT INTO user_scopes (user_id, scope, granted_at, granted_by) VALUES ('u-admin', 'content_admin', ${NOW}, 'hand')`);
equal("admin + a stray scope row still derives admin", roleOf("u-admin"), "admin");
core.close();

/* ── 5. Exams: a cohort-less exam becomes the default cohort's ─────────── */

const exams = freshDb();
applyMigrations(exams, "cloudflare/worker/migrations-exams", { upTo: "0002" });
exams.exec(`
  INSERT INTO exams (id, content_id, title, duration_minutes, status, created_by, created_at, updated_at)
    VALUES ('exam-legacy', 'pack-legacy', 'Legacy final', 60, 'active', 'u-admin', ${NOW}, ${NOW});
`);
applyMigrations(exams, "cloudflare/worker/migrations-exams", { after: "0002" });
equal(
  "a pre-cohort exam is the default cohort's after the upgrade",
  exams.prepare("SELECT cohort_id FROM exams WHERE id = 'exam-legacy'").get().cohort_id,
  "default",
);
equal("the exams upgrade integrity_check is clean", exams.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
exams.close();

/* ── 4. R2 keys: prefixed for every cohort, legacy copy simulated ─────── */

function makeBucket(seed = {}) {
  const objects = new Map(Object.entries(seed));
  return {
    objects,
    async get(key) {
      return objects.has(key) ? { key, text: async () => objects.get(key) } : null;
    },
    async head(key) {
      return objects.has(key) ? { key, size: objects.get(key).length } : null;
    },
    async put(key, body) {
      objects.set(key, typeof body === "string" ? body : new TextDecoder().decode(body));
      return { key };
    },
    async delete(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
    },
    async list({ prefix = "", delimiter } = {}) {
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
      const delimitedPrefixes = new Set();
      const listed = [];
      for (const key of keys) {
        const rest = key.slice(prefix.length);
        if (delimiter && rest.includes(delimiter)) delimitedPrefixes.add(prefix + rest.slice(0, rest.indexOf(delimiter) + 1));
        else listed.push({ key, size: objects.get(key).length });
      }
      return { objects: listed, truncated: false, delimitedPrefixes: [...delimitedPrefixes] };
    },
    async createMultipartUpload(key) {
      return { key, uploadId: "upload-1" };
    },
    resumeMultipartUpload(key, uploadId) {
      return { key, uploadId };
    },
  };
}

// The binding withScope hands a request: no default-cohort escape hatch.
const seamSettings = (cohort) => ({ defaultCohort: "", hosts: {}, ids: [cohort] });
const bucket = makeBucket({
  "_osler.config.json": '{"worker":{"cohorts":{}}}',
  "content-files/qbank/cardiology/questions.json": "LEGACY-DEFAULT",
  "content-manifests/qbank/manifest.json": "LEGACY-MANIFEST",
  "tenants/2026/content-files/qbank/cardiology/questions.json": "COHORT-2026",
});
const asDefault = tenant.withCohort({ CONTENT: bucket }, "default", seamSettings("default")).CONTENT;
const as2027 = tenant.withCohort({ CONTENT: bucket }, "2027", seamSettings("2027")).CONTENT;

equal("before the copy step, the default cohort cannot see the legacy unprefixed key", await asDefault.get("content-files/qbank/cardiology/questions.json"), null);
// The operational copy (docs/cohort-tenancy.md): every unprefixed,
// non-instance key is copied under tenants/default/ before deploy.
for (const [key, body] of [...bucket.objects]) {
  if (!key.startsWith("tenants/") && !key.startsWith("_osler.")) bucket.objects.set(`tenants/default/${key}`, body);
}
equal("after the copy, the default cohort reads the legacy pack at its prefixed address", await (await asDefault.get("content-files/qbank/cardiology/questions.json")).text(), "LEGACY-DEFAULT");
equal("a named cohort does not see the legacy key at the same logical address", await as2027.get("content-files/qbank/cardiology/questions.json"), null);
await as2027.put("content-files/qbank/cardiology/questions.json", "COHORT-2027");
equal("the named cohort's write lands under its own prefix", bucket.objects.get("tenants/2027/content-files/qbank/cardiology/questions.json"), "COHORT-2027");
equal("and the legacy object is byte-for-byte untouched", bucket.objects.get("content-files/qbank/cardiology/questions.json"), "LEGACY-DEFAULT");
equal("the default cohort still reads its own copy, not 2027's", await (await asDefault.get("content-files/qbank/cardiology/questions.json")).text(), "LEGACY-DEFAULT");

// The crafted-key escape: asking 2027's view for 2026's physical key must
// not reach it — the wrapper prepends, it never resolves.
equal(
  "a crafted tenants/2026 key from the 2027 host cannot reach 2026",
  await as2027.get("tenants/2026/content-files/qbank/cardiology/questions.json"),
  null,
);
await as2027.put("tenants/2026/content-files/qbank/cardiology/questions.json", "ESCAPE-ATTEMPT");
equal("and writing one lands inside 2027's own prefix, not 2026's", bucket.objects.get("tenants/2026/content-files/qbank/cardiology/questions.json"), "COHORT-2026");
check("the escape attempt is quarantined under tenants/2027/tenants/2026/…", bucket.objects.has("tenants/2027/tenants/2026/content-files/qbank/cardiology/questions.json"));

// Listings: a cohort sees its own tree with logical keys, nothing else.
const listed2027 = await as2027.list({ prefix: "content-files/" });
equal(
  "2027's listing shows only its own keys, prefix stripped",
  listed2027.objects.map((o) => o.key).sort(),
  ["content-files/qbank/cardiology/questions.json"],
);
const listedDefault = await asDefault.list({ prefix: "content-files/" });
equal(
  "the default listing is its own prefixed tree, logical keys only",
  listedDefault.objects.map((o) => o.key).sort(),
  ["content-files/qbank/cardiology/questions.json"],
);

// The one shared key, and deletes staying home.
equal("the instance config is the same object on every host", await (await as2027.get("_osler.config.json")).text(), '{"worker":{"cohorts":{}}}');
await as2027.delete("content-files/qbank/cardiology/questions.json");
check("deleting on 2027 removes only 2027's copy", !bucket.objects.has("tenants/2027/content-files/qbank/cardiology/questions.json"));
equal("the legacy copy survives a cohort delete", bucket.objects.get("content-files/qbank/cardiology/questions.json"), "LEGACY-DEFAULT");
const multipart = await as2027.createMultipartUpload("content-files/qbank/big/images/a.png");
equal("multipart uploads are prefixed too", multipart.key, "tenants/2027/content-files/qbank/big/images/a.png");

if (failures) {
  console.error(`\ncohort/qid local: ${failures} of ${checks} checks failed`);
  process.exit(1);
}
console.log(
  `cohort/qid local: ${checks} checks passed — migrations from zero (${Object.entries(appliedCounts).map(([k, v]) => `${k} ${v}`).join(", ")}), ` +
    "pre-cohort upgrade with legacy rows/keys/grants, R2 prefix isolation over a legacy layout",
);
console.log(`  ${CLAIM}`);
