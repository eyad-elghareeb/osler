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
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

let OSLER = process.env.OSLER_ROOT ?? resolve(dirname(fileURLToPath(import.meta.url)), "..");
let MU61 = process.env.MU61_ROOT ?? resolve(OSLER, "..", "osler-mu61");
// The script lives in BOTH instances: run from mu61, the defaults above point
// at mu61 twice. Detect that and flip to the sibling instead of comparing a
// directory to itself (which reports every instance file as "overwritten").
if (MU61 === OSLER || !existsSync(MU61)) {
  const sibling = resolve(OSLER, "..", "osler");
  if (existsSync(sibling) && sibling !== OSLER) {
    MU61 = OSLER;
    OSLER = sibling;
  }
}
const VERBOSE = process.argv.includes("--verbose");

/** Files that MUST match across instances. Covers every file the hardening pass
 *  touched, except the two per-instance configs below. If a new shared file is
 *  added without listing it here, drift goes unnoticed — so keep this complete. */
const SHARED = [
  "src/components/osler/account-conflict-dialog.tsx",
  "src/components/osler/admin/admin-api.ts",
  "src/components/osler/admin/content-editor.tsx",
  "src/components/osler/admin/content-diff.tsx",
  "src/components/osler/admin/content-studio/bulk-confirm-dialog.tsx",
  "src/components/osler/admin/content-studio/content-studio.tsx",
  "src/components/osler/admin/content-studio/use-content-actions.ts",
  "src/components/osler/admin/content-studio/explorer-toolbar.tsx",
  "src/components/osler/admin/content-studio/explorer-context-menu.tsx",
  "src/components/osler/admin/content-studio/dialogs.tsx",
  "src/components/osler/admin/content-studio/folder-fields.tsx",
  "src/components/osler/admin/content-studio/folder-prefix.ts",
  "src/components/osler/admin/content-studio/verify-folder-dialog.tsx",
  "src/components/osler/admin/content-studio/copy-folder-dialog.tsx",
  "src/components/osler/admin/content-studio/converters.ts",
  "src/components/osler/admin/content-studio/convert-dialog.tsx",
  "src/components/osler/admin/editors/structured/shared.tsx",
  "src/components/osler/admin/user-detail-view.tsx",
  "src/components/osler/admin/users-table.tsx",
  "src/components/osler/admin/support-tickets-table.tsx",
  "src/components/osler/admin/notifications-admin.tsx",
  "src/components/osler/admin/audit-log-table.tsx",
  "src/components/osler/login-screen.tsx",
  "src/components/osler/session-start-dialog.tsx",
  "src/components/osler/settings/account-section.tsx",
  "src/components/osler/settings/danger-section.tsx",
  "src/components/osler/ui-primitives.tsx",
  "src/lib/osler/i18n/en.ts",
  "src/lib/osler/i18n/ar.ts",
  "cloudflare/worker/package.json",
  "cloudflare/worker/src/index.ts",
  "cloudflare/worker/src/backfill-scope.ts",
  "cloudflare/worker/src/backfill-adopt.ts",
  "cloudflare/worker/src/r2-keys.ts",
  "cloudflare/worker/src/publish-staged.ts",
  "cloudflare/worker/src/sync-docs.ts",
  "cloudflare/worker/src/mcp/tools.ts",
  "cloudflare/worker/src/mcp/index.ts",
  "cloudflare/worker/src/mcp/instructions.ts",
  "cloudflare/worker/src/mcp/auth.ts",
  // The cloud-sync path, end to end. None of it was listed, so the Worker
  // side of a ticket-reply poke (McpEnv.USER_SYNC_HUB) went missing from one
  // instance's mirror while this check reported "every shared file agrees" —
  // the instance then failed to typecheck. A shared subsystem belongs in the
  // list as a subsystem, not one lucky file at a time.
  "cloudflare/worker/src/sync-head.ts",
  "cloudflare/worker/src/sync-orchestrator.ts",
  "cloudflare/worker/src/realtime-hub.ts",
  "cloudflare/worker/src/__tests__/sync-head.test.ts",
  "cloudflare/worker/src/__tests__/sync-orchestrator.test.ts",
  "cloudflare/worker/src/__tests__/srs-pool.test.ts",
  "src/lib/osler/cloud.ts",
  "src/lib/osler/cloud/realtime.ts",
  "src/lib/osler/storage.ts",
  "src/lib/osler/sync/index.ts",
  "src/lib/osler/sync/sync-protocol.ts",
  "src/lib/osler/sync/sync-helpers.ts",
  "src/lib/osler/sync/network-transport.ts",
  "src/lib/osler/sync/qr-sync.ts",
  "src/lib/osler/sync/file-sync.ts",
  "src/components/osler/sync/cloud-sync-status.tsx",
  "src/components/osler/sync/sync-settings-section.tsx",
  "cloudflare/worker/migrations/0014_content_published_key_unique.sql",
  "cloudflare/worker/scripts/audit-body-readers.mjs",
  "cloudflare/worker/scripts/audit-content-inserts.mjs",
  "cloudflare/worker/scripts/audit-response-encoding.mjs",
  "cloudflare/worker/scripts/fuzz-helpers.mjs",
  "cloudflare/worker/src/__tests__/admin-rate-bucket.test.ts",
  "cloudflare/worker/src/__tests__/adopt-registry-guard.test.ts",
  "cloudflare/worker/src/__tests__/backfill-adopt.test.ts",
  "cloudflare/worker/src/__tests__/backfill-scope.test.ts",
  "cloudflare/worker/src/__tests__/mcp.test.ts",
  "cloudflare/worker/src/__tests__/publish-staged.test.ts",
  "cloudflare/worker/src/__tests__/r2-keys.test.ts",
  "cloudflare/worker/src/__tests__/request-body.test.ts",
  "cloudflare/worker/src/__tests__/sync-docs.test.ts",
  "scripts/audit-i18n-parity.mjs",
  "scripts/audit-prefix-parity.mjs",
  "scripts/audit-admin-error-surfacing.mjs",
  "scripts/audit-admin-jargon.mjs",
  "scripts/check-instance-parity.mjs",
  "scripts/mirror-commit-to-instance.mjs",
  "scripts/mirror-commit-to-instance-staged.mjs",
  "scripts/rewrite-admin-jargon.mjs",
  "scripts/test-publish-key-unique.py",
  "docs/bulk-ops-runbook.md",
  "docs/rclone-direct-upload.md",
  "docs/plan-upload-manifest-conversion-chapters.md",
  "eslint.config.mjs",
  // Added after a real drift escaped: a NEW shared file that only one instance
  // has is invisible to a fixed list, and the instance missing it fails to
  // build. Listing it here makes the next omission a reported failure.
  "src/hooks/use-turnstile.ts",
  // Full-GFM question rendering. Added together because a new shared file is
  // invisible to a fixed list until someone remembers it — that omission is
  // exactly how use-turnstile.ts escaped a mirror once.
  "src/lib/osler/markdown-render.ts",
  "src/hooks/use-full-markdown.ts",
  "src/components/osler/qbank/markdown-content.tsx",
  // The PDF export module is shared end to end: one design language, one set of
  // layout metrics, one Arabic shaping path. The design pass that fixed the
  // answer badge, the heading/rule collisions and the Arabic cover touched 13
  // of these files and not one was listed, so the whole module could drift
  // unseen — it was caught only because someone asked for a manual mirror.
  "src/lib/osler/pdf/doc.ts",
  "src/lib/osler/pdf/download.ts",
  "src/lib/osler/pdf/fonts.ts",
  "src/lib/osler/pdf/icons.ts",
  "src/lib/osler/pdf/index.ts",
  "src/lib/osler/pdf/layout.ts",
  "src/lib/osler/pdf/text.ts",
  "src/lib/osler/pdf/tokens.ts",
  "src/lib/osler/pdf/types.ts",
  "src/lib/osler/pdf/generators/article.ts",
  "src/lib/osler/pdf/generators/compilation.ts",
  "src/lib/osler/pdf/generators/dashboard.ts",
  "src/lib/osler/pdf/generators/results.ts",
  // The advanced booklet: a second PDF engine, the image pipeline it needs
  // (jsPDF embeds raster formats only, so an SVG figure has to be
  // rasterized in the browser), and the content logic that turns a pack
  // into a part with chapters.
  "src/lib/osler/pdf/generators/advanced.ts",
  "src/lib/osler/pdf/advanced-sources.ts",
  "src/lib/osler/pdf/images.ts",
  // The admin export module — the route, the panel, the picker, the tag
  // filter and the spreadsheet writer.
  "src/app/admin/export/page.tsx",
  "src/components/osler/admin/export/advanced-export.tsx",
  "src/components/osler/admin/export/csv.ts",
  "src/components/osler/admin/export/index.ts",
  "src/components/osler/admin/export/source-picker.tsx",
  "src/components/osler/admin/export/tag-filter.tsx",
  "src/components/osler/admin/export/use-export-sources.ts",
  // The social card engine and the studio that drives it. The engine is the
  // ONLY renderer — the preview and the exported PNG are the same painter —
  // so a layout change that reaches one instance and not the other makes the
  // two posts look different for no visible reason.
  "src/lib/osler/cards/captures.ts",
  "src/lib/osler/cards/color.ts",
  "src/lib/osler/cards/drafts.ts",
  "src/lib/osler/cards/export.ts",
  "src/lib/osler/cards/images.ts",
  "src/lib/osler/cards/index.ts",
  "src/lib/osler/cards/painters.ts",
  "src/lib/osler/cards/prefill.ts",
  "src/lib/osler/cards/presets.ts",
  "src/lib/osler/cards/primitives.ts",
  "src/lib/osler/cards/text.ts",
  "src/lib/osler/cards/tokens.ts",
  "src/lib/osler/cards/types.ts",
  "src/components/osler/admin/cards/card-preview.tsx",
  "src/components/osler/admin/cards/card-studio.tsx",
  "src/components/osler/admin/cards/chip-editor.tsx",
  "src/components/osler/admin/cards/device-picker.tsx",
  "src/app/admin/cards/page.tsx",
  "public/press-kit/manifest.json",
  "scripts/card-studio-smoke.mjs",
  // The shared folder browser. It lives in the student bundle (the QBank's
  // Custom tab uses it) AND in the admin export, so a change to one side
  // that is not mirrored to the other breaks a surface the parity check
  // would otherwise call identical.
  "src/components/osler/content-folder-browser.tsx",
  "src/components/osler/qbank/create-test-tab.tsx",
  "src/lib/osler/i18n/en-admin.ts",
  "src/lib/osler/i18n/ar-admin.ts",
  "src/components/osler/admin/admin-shell.tsx",
  "src/components/osler/admin/admin-command-palette.tsx",
  "src/app/globals.css",
  // The smoke tests that cover the booklet engine and the content logic.
  "scripts/pdf-advanced-smoke.ts",
  "scripts/export-sources-smoke.ts",
  "scripts/png-fixture.ts",
  "src/lib/osler/pdf-fonts.ts",
  "src/lib/osler/arabic.ts",
  "src/components/osler/pdf-export-dialog.tsx",
  // The preview harness (src/app/pdf-preview) is deliberately absent: it is a
  // temporary page used to render example PDFs for visual checks, dropped in
  // from scratch while PDF output is under review and removed afterwards. It
  // belongs to neither tree, so listing it here would manufacture drift.
];

/** Files that are DELIBERATELY different per instance. Listed so the absence of
 *  a drift report is meaningful rather than assumed — and asserted below, so
 *  this list cannot rot into a cover for real drift. */
const EXPECTED_DIFFERENT = {
  "package.json": "deploy:pages targets a different Pages project; the build chain differs",
  "cloudflare/worker/wrangler.toml": "real D1 ids, live bindings, per-instance origins and Turnstile",
  ".github/workflows/ci.yml": "the admin-app job builds tauri-admin/, which an instance does not carry",
};

/**
 * Files that exist upstream and deliberately do NOT exist in an instance.
 *
 * The desktop admin app is the tool that creates and deploys an instance, so
 * its source belongs to the upstream tree only: an instance is the web app plus
 * its deploy path. Deleting these is what the cut is; listing them is what makes
 * the deletion the intended state rather than something a later mirror puts
 * back. Asserted below in both directions, so the list cannot rot.
 */
const INSTANCE_ABSENT = {
  "tauri-admin/tauri.conf.json": "the desktop admin app is not part of an instance",
  "tauri-admin/scripts/check-i18n-parity.mjs": "the desktop admin app is not part of an instance",
  ".github/workflows/release.yml": "the admin app's own release; upstream only",
};

/**
 * Files that differ ONLY in their per-instance data entries — never in code.
 *
 * The title-override table is exactly this: the lookup and its call sites are
 * shared behaviour, while the entries are data one instance adds and the other
 * keeps commented out. Listing them as plain "expected to differ" would let any
 * future edit drift silently, so the comparison strips the override BLOCK and
 * requires the rest of the file to be byte-identical, and additionally requires
 * the block itself to still differ (otherwise the entry has rotted away and
 * this allowance would cover nothing).
 */
const DATA_ONLY_DIFFERENT = {
  "cloudflare/worker/src/r2-keys.ts": "CONTENT_TITLE_OVERRIDES entries are per-instance data",
  "scripts/generate-content-manifests.js": "CONTENT_TITLE_OVERRIDES entries are per-instance data",
};

/** Replace the override table body with a marker so only its DATA is ignored. */
const stripOverrideBlock = (s) =>
  s.replace(/(CONTENT_TITLE_OVERRIDES(?:[^=]*)?=\s*\{)[\s\S]*?(\n\})/, "$1 /* per-instance entries elided */$2");

/** The override block's entries only. A commented-out line is not an entry. */
const overrideEntries = (s) =>
  (s.match(/(?:export\s+)?CONTENT_TITLE_OVERRIDES(?:[^=]*)?=\s*\{([\s\S]*?)\n\}/)?.[1] ?? "")
    .split("\n")
    .filter((line) => /^\s*["'][^"']+["']\s*:/.test(line));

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
  const read = (p) => norm(readFileSync(p, "utf8"));
  // A data-only file is compared with its override block elided, so a code edit
  // still drifts while an added entry does not.
  const strip = f in DATA_ONLY_DIFFERENT ? stripOverrideBlock : (s) => s;
  if (strip(read(a)) !== strip(read(b))) drift.push(f);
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

console.log(`\nexpected to differ (per-instance data only — code is identical):`);
for (const [f, why] of Object.entries(DATA_ONLY_DIFFERENT)) {
  const p = join(OSLER, f);
  const q = join(MU61, f);
  if (!existsSync(p) || !existsSync(q)) {
    console.log(`  ${"MISSING".padEnd(18)} ${f}`);
    continue;
  }
  const raw = (x) => norm(readFileSync(x, "utf8"));
  const sameCode = stripOverrideBlock(raw(p)) === stripOverrideBlock(raw(q));
  const hasEntries = overrideEntries(raw(q)).length > 0;
  console.log(
    `  ${(sameCode ? "code identical" : "CODE DRIFTED").padEnd(18)} ${f}  — ${why}` +
      (sameCode && hasEntries ? "" : sameCode ? "  (mu61 has no entry — allowance covers nothing)" : ""),
  );
  if (!sameCode) {
    console.error(`\naudit:instance-parity — ${f} differs OUTSIDE its per-instance data block\n`);
    process.exit(1);
  }
  if (!hasEntries) {
    console.error(`\naudit:instance-parity — ${f} is registered as data-only but osler-mu61 has no override entry\n`);
    process.exit(1);
  }
}

// An instance must NOT carry the upstream-only files. If one reappears, a
// mirror copied it back in and the cut has been undone without anyone saying so.
const reappeared = Object.entries(INSTANCE_ABSENT).filter(([f]) => existsSync(join(MU61, f)));
if (reappeared.length) {
  console.error("\naudit:instance-parity — upstream-only files are back in the instance\n");
  for (const [f, why] of reappeared) console.error(`  ${f}  — ${why}`);
  process.exit(1);
}
for (const [f, why] of Object.entries(INSTANCE_ABSENT)) {
  if (!existsSync(join(OSLER, f))) {
    console.error(`\naudit:instance-parity — ${f} is listed as upstream-only but is missing upstream too`);
    process.exit(1);
  }
  console.log(`  absent in instance   ${f}  — ${why}`);
}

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
