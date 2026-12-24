#!/usr/bin/env node
// Seed an admin user into the local D1 database.
// Usage: npx tsx seed-admin.ts <username> <password> [--persist-to <dir>]
//
// Credentials are REQUIRED arguments - a well-known default admin password
// in a public repo is an instant-takeover footgun for self-hosters. The
// password must satisfy the same policy the Worker enforces at registration
// (8+ chars, 2 character classes).
//
// Since migration 0044 the seam resolves a reader from `user_cohorts` +
// `staff_grants`, and login refuses an account with neither a live
// membership nor a global grant (`no_membership`, session-scope.ts). A
// seeded row with only `users.role = 'admin'` therefore cannot sign in on a
// fresh instance — the migration backfilled grants for admins that already
// existed, but a first admin seeded afterwards got none. So this writes the
// same scope rows scope-sync.ts writes for a legacy admin: the default
// cohort, a live primary membership in it (only when the account has no
// live membership already), and a global `instance_admin` grant. Re-running
// it repairs an admin seeded by the old version; it never moves an account
// out of a batch it already belongs to.

import { randomBytes, pbkdf2Sync } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const args = process.argv.slice(2);
const persistIdx = args.indexOf("--persist-to");
const persistTo = persistIdx >= 0 ? args[persistIdx + 1] : null;
const positional = args.filter((a, i) => i !== persistIdx && i !== persistIdx + 1);
const [username, password] = positional;

if (!username || !password || (persistIdx >= 0 && !persistTo)) {
  console.error("Usage: npx tsx seed-admin.ts <username> <password> [--persist-to <dir>]");
  console.error("Both credentials are required - no defaults are provided for security reasons.");
  process.exit(1);
}

function validPassword(value) {
  if (typeof value !== "string" || value.length < 8 || value.length > 200) return false;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((re) => re.test(value)).length;
  return classes >= 2;
}

if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) {
  console.error("Invalid username: 3-32 chars of [a-zA-Z0-9_.-]");
  process.exit(1);
}
if (!validPassword(password)) {
  console.error("Invalid password: at least 8 characters with 2 character classes (lowercase, uppercase, digit, symbol).");
  process.exit(1);
}

const iterations = 100_000;

// Must match the worker's deriveBits(., 256) - 256 BITS = 32 bytes.
const salt = randomBytes(16);
const hash = pbkdf2Sync(password, salt, iterations, 32, "sha256");

const b64url = (buf) =>
  buf
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

const saltB64 = b64url(salt);
const hashB64 = b64url(hash);
const userId = crypto.randomUUID();
const now = Date.now();

const userSql = `INSERT OR IGNORE INTO users (id, username, display_name, password_hash, password_salt, role, has_password, created_at, updated_at) VALUES ('${userId}', '${username}', '${username}', '${hashB64}', '${saltB64}', 'admin', 1, ${now}, ${now});`;

// The scope rows, keyed by username so a re-run repairs the existing row
// instead of minting a second account.
const scopeSql = [
  `UPDATE users SET role = 'admin', cohort_id = COALESCE(NULLIF(cohort_id, ''), 'default') WHERE username = '${username}';`,
  `INSERT OR IGNORE INTO cohorts (id, label, kind, listed, guest_open, created_at, updated_at) VALUES ('default', 'default', 'batch', 1, 1, ${now}, ${now});`,
  `INSERT INTO user_cohorts (user_id, cohort_id, role, is_primary, source, joined_at)
     SELECT id, 'default', 'student', 1, 'manual', ${now} FROM users
     WHERE username = '${username}'
       AND NOT EXISTS (SELECT 1 FROM user_cohorts WHERE user_id = users.id AND left_at IS NULL)
     ON CONFLICT(user_id, cohort_id) DO UPDATE SET left_at = NULL, is_primary = 1;`,
  `INSERT INTO staff_grants (id, user_id, cohort_id, role, granted_at, note)
     SELECT 'seed-admin-' || id, id, NULL, 'instance_admin', ${now}, 'seeded by seed-admin' FROM users
     WHERE username = '${username}'
       AND NOT EXISTS (SELECT 1 FROM staff_grants WHERE user_id = users.id AND cohort_id IS NULL AND role = 'instance_admin' AND revoked_at IS NULL);`,
].join("\n");

const localWrangler = join(__dirname, "node_modules", ".bin", "wrangler");
const wranglerCmd = existsSync(localWrangler) ? localWrangler : "npx";
const wranglerPrefix = existsSync(localWrangler) ? [] : ["wrangler"];

function execute(sql) {
  execFileSync(
    wranglerCmd,
    [
      ...wranglerPrefix,
      "d1", "execute", "osler-cloud", "--local",
      ...(persistTo ? ["--persist-to", persistTo] : []),
      "--command", sql,
    ],
    { stdio: "pipe", cwd: __dirname, encoding: "utf8" },
  );
}

console.log(`Seeding admin user "${username}" into D1...`);

try {
  execute(userSql);
} catch (error) {
  console.error("\nFailed to seed admin user.");
  console.error(String(error.stdout ?? "") + String(error.stderr ?? ""));
  console.error("Make sure you're in the cloudflare/worker directory, wrangler is configured, and migrations have been applied.");
  process.exit(1);
}

try {
  execute(scopeSql);
} catch (error) {
  const output = String(error.stdout ?? "") + String(error.stderr ?? "");
  if (/no such table:\s*(cohorts|user_cohorts|staff_grants)/i.test(output) || /no such column:\s*cohort_id/i.test(output)) {
    // Pre-0044 database: the migration backfill derives the scope rows from
    // the legacy role when it runs, exactly as scope-sync.ts assumes.
    console.log("Scope tables not present yet (pre-0044); the migration backfill will derive them.");
  } else {
    console.error("\nAdmin user seeded, but writing its cohort/grant rows failed:");
    console.error(output);
    process.exit(1);
  }
}

console.log(`\nAdmin user "${username}" seeded successfully (role: admin, default cohort, instance_admin grant).`);
