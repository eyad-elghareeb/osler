/**
 * Are osler and osler-mu61 in sync for the files the hardening pass touched?
 *
 * The repos have NO merge base, so parity is a file-level question, and it is
 * only meaningful for files that are NOT meant to diverge: instance config
 * (package.json deploy target, wrangler bindings) is deliberately different.
 *
 * Usage: node scripts/check-instance-parity.mjs [--verbose]
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const OSLER = "D:/Study/Projects/osler";
const MU61 = "D:/Study/Projects/osler-mu61";
const VERBOSE = process.argv.includes("--verbose");

/** Files that MUST match across instances. */
const SHARED = [
  "src/components/osler/admin/admin-api.ts",
  "src/components/osler/admin/content-editor.tsx",
  "src/components/osler/admin/content-diff.tsx",
  "src/components/osler/admin/content-studio/content-studio.tsx",
  "src/components/osler/admin/content-studio/use-content-actions.ts",
  "src/components/osler/admin/content-studio/explorer-toolbar.tsx",
  "src/components/osler/admin/content-studio/dialogs.tsx",
  "src/components/osler/admin/content-studio/folder-fields.tsx",
  "src/components/osler/admin/content-studio/folder-prefix.ts",
  "src/components/osler/admin/content-studio/verify-folder-dialog.tsx",
  "src/components/osler/admin/content-studio/copy-folder-dialog.tsx",
  "src/components/osler/admin/content-studio/converters.ts",
  "src/components/osler/admin/content-studio/convert-dialog.tsx",
  "src/components/osler/admin/user-detail-view.tsx",
  "src/components/osler/admin/users-table.tsx",
  "src/components/osler/admin/support-tickets-table.tsx",
  "src/components/osler/admin/notifications-admin.tsx",
  "src/components/osler/admin/audit-log-table.tsx",
  "src/components/osler/session-start-dialog.tsx",
  "src/lib/osler/i18n/en.ts",
  "src/lib/osler/i18n/ar.ts",
  "cloudflare/worker/src/index.ts",
  "cloudflare/worker/src/backfill-scope.ts",
  "cloudflare/worker/src/backfill-adopt.ts",
  "cloudflare/worker/src/r2-keys.ts",
  "cloudflare/worker/src/publish-staged.ts",
  "cloudflare/worker/src/mcp/tools.ts",
  "cloudflare/worker/src/mcp/index.ts",
  "cloudflare/worker/src/mcp/instructions.ts",
  "cloudflare/worker/migrations/0014_content_published_key_unique.sql",
  "cloudflare/worker/scripts/audit-content-inserts.mjs",
  "cloudflare/worker/src/__tests__/admin-rate-bucket.test.ts",
  "cloudflare/worker/src/__tests__/adopt-registry-guard.test.ts",
  "cloudflare/worker/src/__tests__/backfill-adopt.test.ts",
  "cloudflare/worker/src/__tests__/r2-keys.test.ts",
  "cloudflare/worker/src/__tests__/backfill-scope.test.ts",
  "scripts/audit-i18n-parity.mjs",
  "scripts/audit-prefix-parity.mjs",
  "scripts/audit-admin-error-surfacing.mjs",
  "scripts/audit-admin-jargon.mjs",
  "scripts/test-publish-key-unique.py",
  "docs/bulk-ops-runbook.md",
];

/** Files that are DELIBERATELY different per instance. Listed so the absence of
 *  a drift report is meaningful rather than assumed — and asserted below, so
 *  this list cannot rot into a cover for real drift. */
const EXPECTED_DIFFERENT = {
  "package.json": "deploy:pages targets a different Pages project; the build chain differs",
  "cloudflare/worker/wrangler.toml": "real D1 ids, live bindings, per-instance origins and Turnstile",
};

const norm = (s) => s.replace(/\r\n/g, "\n");

const drift = [];
const absent = [];
for (const f of SHARED) {
  const a = join(OSLER, f);
  const b = join(MU61, f);
  if (!existsSync(a)) {
    absent.push(`${f} (missing in osler)`);
    continue;
  }
  if (!existsSync(b)) {
    absent.push(`${f} (missing in mu61)`);
    continue;
  }
  if (norm(readFileSync(a, "utf8")) !== norm(readFileSync(b, "utf8"))) drift.push(f);
}

const reported = drift.length;
console.log(`shared files compared: ${SHARED.length}`);
console.log(`  identical           : ${SHARED.length - reported - absent.length}`);
console.log(`  drifted             : ${reported}`);
console.log(`  absent on one side  : ${absent.length}`);
console.log(`\nexpected to differ (instance config):`);
for (const [f, why] of Object.entries(EXPECTED_DIFFERENT)) {
  const a = existsSync(join(OSLER, f)) ? norm(readFileSync(join(OSLER, f), "utf8")) : null;
  const b = existsSync(join(MU61, f)) ? norm(readFileSync(join(MU61, f), "utf8")) : null;
  const state = a === null || b === null ? "MISSING" : a === b ? "same (unexpected)" : "differs";
  console.log(`  ${state.padEnd(18)} ${f}  — ${why}`);
}
if (VERBOSE) for (const f of drift) console.log(`  DRIFT ${f}`);

if (absent.length) {
  console.error("\naudit:instance-parity — files missing\n");
  for (const f of absent) console.error(`  ${f}`);
  process.exit(1);
}
if (reported) {
  console.error(`\naudit:instance-parity — ${reported} file(s) drifted between instances\n`);
  for (const f of drift) console.error(`  ${f}`);
  process.exit(1);
}
// A file listed as instance-specific but now identical means the list has rotted
// and is no longer describing anything: fail rather than let it become a
// permanent blind spot.
for (const [f] of Object.entries(EXPECTED_DIFFERENT)) {
  const a = existsSync(join(OSLER, f)) ? norm(readFileSync(join(OSLER, f), "utf8")) : null;
  const b = existsSync(join(MU61, f)) ? norm(readFileSync(join(MU61, f), "utf8")) : null;
  if (a !== null && a === b) {
    console.error(`\naudit:instance-parity — ${f} is listed as instance-specific but the two are identical`);
    console.error("  Either the instances genuinely converged (drop it from the list) or one mirror");
    console.error("  overwrote instance config. Resolve which; do not leave it here.");
    process.exit(1);
  }
}
console.log("\nOK  - the two instances agree on every shared file");