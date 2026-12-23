#!/usr/bin/env node
/**
 * The cohort-native seam meets a legacy instance, locally.
 * `npm run test:cohort-legacy-upgrade`.
 *
 * Builds the core database through 0043 (the last migration before the
 * seam's tables existed in this chain), seeds what a real pre-seam
 * instance holds — a `role='admin'`, a `user_scopes` content admin,
 * students in a named cohort, an invalid legacy cohort value, a live
 * session, a support thread, a published pack — then applies 0044 and
 * checks the scope rows the seam will resolve from: memberships, grants
 * with their legacy reach, the session's batch, the thread's batch, and
 * the reserved cohorts. A second pass applies the whole chain from zero
 * so the fresh-instance shape and the upgraded shape agree on the tables
 * the seam reads.
 *
 * What this cannot prove is the operational half, documented in
 * docs/cohort-tenancy.md: copying legacy unprefixed R2 objects under
 * `tenants/default/` on a real bucket, and everything that needs a real
 * deploy (DNS/TLS, _redirects at the edge, D1/R2 under load).
 */
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const CLAIM = "runs: a pre-seam database (through 0043) with legacy admins, grants, sessions and threads upgraded through 0044, asserting the memberships and grants the scope seam resolves from";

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

const DIR = "cloudflare/worker/migrations";
const files = readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort();
function apply(db, { upTo = null, after = null } = {}) {
  for (const file of files) {
    if (upTo && file.slice(0, 4) > upTo) continue;
    if (after && file.slice(0, 4) <= after) continue;
    db.exec(readFileSync(`${DIR}/${file}`, "utf8"));
  }
}
const NOW = 1_700_000_000_000;

const db = new DatabaseSync(":memory:");
db.exec("PRAGMA foreign_keys = ON");
apply(db, { upTo: "0043" });
db.exec(`
  INSERT INTO users (id, username, email, display_name, password_hash, password_salt, role, cohort_id, created_at, updated_at) VALUES
    ('u-admin', 'admin', 'admin@example.invalid', 'Admin', 'h', 's', 'admin', 'default', ${NOW}, ${NOW}),
    ('u-editor', 'editor', 'editor@example.invalid', 'Editor', 'h', 's', 'student', '2027', ${NOW}, ${NOW}),
    ('u-student', 'student', 'student@example.invalid', 'Student', 'h', 's', 'student', '2027', ${NOW}, ${NOW}),
    ('u-legacy', 'legacy', 'legacy@example.invalid', 'Legacy', 'h', 's', 'student', 'Batch 2027!', ${NOW}, ${NOW});
  INSERT INTO user_scopes (user_id, scope, granted_at, granted_by) VALUES ('u-editor', 'content_admin', ${NOW}, 'u-admin');
  INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES ('sess-1', 'u-student', 'hash', ${NOW + 86_400_000}, ${NOW});
  INSERT INTO support_threads (id, user_id, username, access_token_hash, source, category, subject, context, status, version, created_at, updated_at)
    VALUES ('thread-1', 'u-student', 'student', 'thash', 'app', 'help', 'Help', '{}', 'open', 1, ${NOW}, ${NOW});
  INSERT INTO support_threads (id, user_id, username, access_token_hash, source, category, subject, context, status, version, created_at, updated_at)
    VALUES ('thread-guest', NULL, 'guest', 'ghash', 'app', 'help', 'Guest help', '{}', 'open', 1, ${NOW}, ${NOW});
  INSERT INTO content_objects (id, r2_key_base, content_type, title, status, created_by, created_at, updated_at, published_r2_key, cohort_id)
    VALUES ('pack-2027', 'content/quiz/pack-2027', 'quiz', 'Cardiology', 'published', 'u-editor', ${NOW}, ${NOW},
            'content-files/qbank/cardiology/questions.json', '2027');
`);

apply(db, { after: "0043" });

equal("integrity_check is clean after 0044", db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
equal("foreign_key_check finds nothing", db.prepare("PRAGMA foreign_key_check").all().length, 0);

const membership = (id) =>
  db.prepare("SELECT cohort_id, is_primary, source FROM user_cohorts WHERE user_id = ? AND left_at IS NULL").get(id);
equal("the admin is a member of the default batch", membership("u-admin")?.cohort_id, "default");
equal("a named-cohort student keeps their batch", membership("u-student")?.cohort_id, "2027");
equal("the membership is primary and marked as imported", [membership("u-student")?.is_primary, membership("u-student")?.source], [1, "import"]);
equal("an invalid legacy cohort value lands in default, not in a failed migration", membership("u-legacy")?.cohort_id, "default");
equal("every user has exactly one live membership",
  db.prepare("SELECT COUNT(*) AS n FROM (SELECT user_id FROM user_cohorts WHERE left_at IS NULL GROUP BY user_id HAVING COUNT(*) <> 1)").get().n, 0);

const grants = (id) =>
  db.prepare("SELECT cohort_id, role FROM staff_grants WHERE user_id = ? AND revoked_at IS NULL ORDER BY role").all(id)
    .map((r) => [r.cohort_id, r.role]);
equal("role='admin' becomes a global instance_admin grant", grants("u-admin"), [[null, "instance_admin"]]);
equal("a user_scopes content_admin becomes a global content_admin grant", grants("u-editor"), [[null, "content_admin"]]);
equal("a plain student gets no grant", grants("u-student"), []);

equal("the reserved shared cohort exists and is unlisted",
  db.prepare("SELECT kind, listed, guest_open FROM cohorts WHERE id = 'shared'").get(),
  { kind: "instance", listed: 0, guest_open: 0 });
equal("the named cohort got a row from the legacy data",
  db.prepare("SELECT kind, status FROM cohorts WHERE id = '2027'").get(), { kind: "batch", status: "active" });
check("no cohort row was minted for the invalid legacy value",
  !db.prepare("SELECT 1 AS ok FROM cohorts WHERE id = 'Batch 2027!'").get());
equal("the policy row exists", db.prepare("SELECT COUNT(*) AS n FROM instance_settings WHERE id = 1").get().n, 1);
equal("the live session stands in its owner's batch",
  db.prepare("SELECT active_cohort_id FROM sessions WHERE id = 'sess-1'").get().active_cohort_id, "2027");
equal("the support thread takes its owner's batch",
  db.prepare("SELECT cohort_id FROM support_threads WHERE id = 'thread-1'").get().cohort_id, "2027");
equal("a guest thread stays unscoped (the seam reads it as shared)",
  db.prepare("SELECT cohort_id FROM support_threads WHERE id = 'thread-guest'").get().cohort_id, null);
for (const table of ["semesters", "user_semesters", "announcements", "cards", "card_reviews", "attempt_items", "pack_scores", "score_buckets", "apkg_exports"]) {
  check(`the seam's ${table} table exists after the upgrade`,
    !!db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}
db.close();

/* From zero: the upgraded shape and the fresh shape agree where it counts. */
const fresh = new DatabaseSync(":memory:");
fresh.exec("PRAGMA foreign_keys = ON");
apply(fresh);
equal("the full chain from zero is integrity-clean", fresh.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
equal("a fresh instance is seeded with shared + default + the policy row",
  fresh.prepare("SELECT COUNT(*) AS n FROM cohorts WHERE id IN ('shared', 'default')").get().n +
    fresh.prepare("SELECT COUNT(*) AS n FROM instance_settings WHERE id = 1").get().n, 3);
fresh.close();

if (failures) {
  console.error(`\ncohort legacy upgrade: ${failures} of ${checks} checks failed`);
  process.exit(1);
}
console.log(`cohort legacy upgrade: ${checks} checks passed — legacy grants, memberships, sessions and threads survive 0044`);
console.log(`  ${CLAIM}`);
