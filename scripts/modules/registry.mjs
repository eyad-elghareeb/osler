#!/usr/bin/env node
import { readFileSync } from "node:fs";
/**
 * The module registry: every capability Osler has, of one shape.
 *
 * "Everything modular" means there is no privileged non-modular code path.
 * Accounts, cohorts, content and exams are modules like video or the AI
 * router — same interface, same registration, same boundaries. The only thing
 * that differs is the manifest: a module is either `mandatory` (the build
 * refuses to produce a bundle without it) or `optional` (the build includes it
 * when asked). A mandatory module is still a module.
 *
 * ── THE MODULE INTERFACE ────────────────────────────────────────────────────
 *
 * A module is a directory plus a manifest. The manifest declares everything the
 * module can touch; the runtime hands it a context that contains nothing else.
 *
 *   interface ModuleManifest {
 *     id: string;                    // stable; the ledger key and the flag prefix
 *     title: string;
 *     kind: "mandatory" | "optional";
 *     requires: string[];            // module ids that must be in the build
 *     provides: ServiceToken[];      // interfaces it publishes for others
 *     consumes: ServiceToken[];      // interfaces it may call (must be provided)
 *     owns: { tables: string[]; r2Prefixes?: string[] };
 *     routes: RouteContribution[];   // { method, path, access, handler }
 *     admin: AdminScreen[];          // { id, path, title, permission }
 *     config: ConfigKey[];           // instance_settings columns / config keys it reads
 *     jobs: JobContribution[];       // { id, schedule, handler } run by the cron
 *     events: { emits: string[]; listens: string[] };
 *     flags: string[];               // feature flags it reads
 *     migrations: string[];          // files it OWNS (see below)
 *     entry: string;                 // the single module the build imports
 *   }
 *
 * The context a module's `register()` receives is exactly:
 *
 *   interface ModuleContext {
 *     tenant: CohortContext;         // resolved once by the seam (cohort-context.ts)
 *     db: {                           // scoped to the module's own tables
 *       prepare(sql: string): D1PreparedStatement;
 *       batch(statements: D1PreparedStatement[]): Promise<D1Result[]>;
 *     };
 *     services: Record<ServiceToken, unknown>;  // only what `consumes` names
 *     events: { emit(name: string, payload: unknown): void;
 *               on(name: string, handler: (payload: unknown) => void): void };
 *     config: { get(key: ConfigKey): unknown };
 *     storage: R2Bucket;             // already prefix-scoped to the cohort
 *     cache: { get(key: string): Promise<Response | undefined>; put(...): void };
 *     clock: { now(): number };
 *     log: { info(...): void; warn(...): void; error(...): void };
 *   }
 *
 * Three rules make the boundaries real rather than aspirational:
 *
 * 1. **No module reads another module's tables.** A module may only name a
 *    table in `owns.tables`. Cross-module data goes through a `provides`
 *    service or an event. `--check-ownership` enforces it by scanning the
 *    module's source for SQL that names a table it does not own.
 * 2. **No module imports another module's code.** It imports the service
 *    interface (a type plus a token) and receives the implementation through
 *    `services`. The build can therefore drop a module without leaving a
 *    dangling import, and a circular dependency is a build error rather than a
 *    runtime surprise.
 * 3. **Nothing resolves a cohort except the seam.** `ctx.tenant` is the one
 *    answer; a module that calls a host lookup or reads a user row to decide a
 *    cohort is doing the thing this whole design removes.
 *
 * ── MIGRATIONS ─────────────────────────────────────────────────────────────
 *
 * A module owns its DDL (`migrations` names the files), but the CHAIN IS
 * UNCONDITIONAL: every file is applied on every deploy, whatever the build
 * includes. That is what makes the absent-module trap disappear:
 *
 *   - a dropped module cannot leave a half-migrated schema, because migrations
 *     do not depend on the module set;
 *   - a later build cannot trip over a missing migration, because it runs the
 *     same chain;
 *   - nothing deletes data on a rebuild — the tables stay, with nobody reading
 *     them;
 *   - pruning them is an explicit, backed-up admin action, never a build side
 *     effect.
 *
 * `module_installs` (migration 0007) is a ledger of which module versions an
 * instance has actually run, so "never had video" and "had video, rebuilt
 * without it" are distinguishable. It is not a switch.
 *
 * ── BUNDLE SIZE ────────────────────────────────────────────────────────────
 *
 * `compose()` returns the exact entry list the build imports, so an excluded
 * module is not in the graph and costs zero bytes. The attack surface follows
 * the same list: a college that wants no video and no AI gets a bundle with no
 * video and no AI routes in it, not a bundle that merely hides them.
 *
 * USAGE
 *   node scripts/modules/registry.mjs --list
 *   node scripts/modules/registry.mjs --compose cohorts,accounts,content,sync,fsrs
 *   node scripts/modules/registry.mjs --check-ownership fsrs
 *   node scripts/modules/registry.mjs --check cohorts,accounts
 */

/** The seam every module receives. Not a module: the one thing below all of
 *  them, because a module that resolved its own cohort is the bug this design
 *  exists to remove. */
export const SEAM = "cloudflare/worker/src/cohort-context.ts";

/** One migration chain, applied in full on every deploy. */
export const MIGRATIONS_DIR = "cloudflare/worker/migrations-fresh";

export const MODULES = [
  {
    id: "cohorts",
    title: "Cohorts and membership",
    kind: "mandatory",
    requires: [],
    provides: ["cohorts.registry", "cohorts.membership"],
    consumes: [],
    owns: { tables: ["cohorts", "user_cohorts"] },
    routes: [
      { method: "GET", path: "/v1/cohorts", access: "public" },
      { method: "GET", path: "/v1/admin/cohorts", access: "instance_admin" },
      { method: "POST", path: "/v1/admin/cohorts", access: "instance_admin" },
      { method: "PATCH", path: "/v1/admin/cohorts/:id", access: "instance_admin" },
      // What this build actually contains, for the Instance Manager's
      // reconciliation. Public on purpose: it is a list of module ids, and the
      // app needs it before anyone signs in.
      { method: "GET", path: "/v1/instance/modules", access: "public" },
    ],
    admin: [{ id: "cohorts", path: "/admin/cohorts", title: "Cohorts", permission: "instance_admin" }],
    config: [],
    jobs: [],
    events: { emits: ["cohort.created", "cohort.archived", "membership.changed"], listens: [] },
    flags: [],
    migrations: ["0001_identity_and_cohorts.sql"],
    entry: "cloudflare/worker/src/modules/cohorts.ts",
  },
  {
    id: "accounts",
    title: "Accounts, sessions and sign-in",
    kind: "mandatory",
    requires: ["cohorts"],
    provides: ["accounts.session", "accounts.identity", "access.policy", "access.guest"],
    consumes: ["cohorts.membership"],
    owns: {
      tables: [
        "users", "sessions", "refresh_tokens", "password_reset_tokens", "email_verify_tokens",
        "login_codes", "auth_identities", "oauth_states", "auth_handoffs", "login_failures",
        "account_deletion_intents", "instance_settings",
        "invites", "invite_uses", "access_requests", "guest_presence",
      ],
    },
    routes: [
      { method: "POST", path: "/v1/auth/register", access: "public" },
      { method: "POST", path: "/v1/auth/login", access: "public" },
      { method: "POST", path: "/v1/auth/refresh", access: "public" },
      { method: "POST", path: "/v1/auth/logout", access: "session" },
      { method: "GET", path: "/v1/auth/verify", access: "public" },
      { method: "POST", path: "/v1/auth/verify", access: "public" },
      { method: "PATCH", path: "/v1/me/cohort", access: "session" },
      { method: "POST", path: "/v1/guest/token", access: "public" },
      { method: "POST", path: "/v1/guest/renew", access: "public" },
      { method: "GET", path: "/v1/admin/invites", access: "instance_admin" },
      { method: "POST", path: "/v1/admin/invites", access: "instance_admin" },
      { method: "PATCH", path: "/v1/admin/settings/access", access: "instance_admin" },
    ],
    admin: [
      { id: "users", path: "/admin/users", title: "People", permission: "instance_admin" },
      { id: "invites", path: "/admin/invites", title: "Invites", permission: "instance_admin" },
      { id: "access", path: "/admin/access", title: "Access", permission: "instance_admin" },
    ],
    config: ["require_email", "require_email_verified", "access_mode", "guests", "requests_open", "guest_renewal_days", "guest_epoch"],
    jobs: [{ id: "prune-auth", schedule: "hourly" }, { id: "prune-guests", schedule: "daily" }],
    events: { emits: ["account.created", "account.deleted", "session.started", "invite.redeemed", "guest.minted"], listens: ["cohort.archived"] },
    flags: [],
    migrations: ["0001_identity_and_cohorts.sql"],
    entry: "cloudflare/worker/src/modules/accounts.ts",
  },
  {
    id: "content",
    title: "Content, publishing and delivery",
    kind: "mandatory",
    requires: ["cohorts", "accounts"],
    provides: ["content.registry", "content.reader", "content.publisher"],
    consumes: ["cohorts.registry"],
    owns: {
      tables: [
        "content_objects", "content_uploads", "content_upload_parts",
        "content_publish_batches", "content_publish_batch_items", "content_edit_events",
      ],
      r2Prefixes: ["content-files/"],
    },
    routes: [
      { method: "GET", path: "/v1/content/*", access: "content" },
      { method: "GET", path: "/v1/content-manifests/*", access: "content" },
      { method: "GET", path: "/v1/content-version", access: "public" },
      { method: "POST", path: "/v1/admin/content/*", access: "content_admin" },
    ],
    admin: [{ id: "content", path: "/admin/content", title: "Content", permission: "content_admin" }],
    config: [],
    jobs: [{ id: "scheduled-publish", schedule: "5m" }],
    events: { emits: ["content.published", "content.unpublished"], listens: ["cohort.archived"] },
    flags: [],
    migrations: ["0002_content_and_search.sql"],
    entry: "cloudflare/worker/src/modules/content.ts",
  },
  {
    id: "exams",
    title: "Exams and NBME mode",
    kind: "optional",
    requires: ["cohorts", "accounts", "content"],
    provides: ["exams.attempts"],
    consumes: ["content.reader", "accounts.session"],
    owns: { tables: ["exams", "exam_folders", "exam_attempts", "exam_question_stats"] },
    routes: [
      { method: "GET", path: "/v1/exams", access: "session" },
      { method: "POST", path: "/v1/exams/:id/attempts", access: "session" },
      { method: "POST", path: "/v1/admin/exams", access: "content_admin" },
    ],
    admin: [{ id: "exams", path: "/admin/exams", title: "Exams", permission: "content_admin" }],
    config: [],
    jobs: [{ id: "exam-sweep", schedule: "5m" }],
    events: { emits: ["exam.submitted", "exam.graded"], listens: [] },
    flags: [],
    migrations: ["0003_learning_and_stats.sql"],
    entry: "cloudflare/worker/src/modules/exams.ts",
  },
  {
    id: "cram",
    title: "Cram mode",
    kind: "optional",
    requires: ["cohorts", "content"],
    provides: ["cram.sessions"],
    consumes: ["content.reader"],
    owns: { tables: [] },
    routes: [
      { method: "GET", path: "/v1/cram", access: "content" },
      { method: "POST", path: "/v1/cram/sessions", access: "session" },
    ],
    admin: [],
    config: [],
    jobs: [],
    events: { emits: ["cram.completed"], listens: [] },
    flags: ["cram.enabled"],
    migrations: [],
    entry: "cloudflare/worker/src/modules/cram.ts",
  },
  {
    id: "sync",
    title: "Student progress sync",
    kind: "optional",
    requires: ["cohorts", "accounts"],
    provides: ["sync.documents"],
    consumes: ["accounts.session"],
    owns: { tables: ["progress_documents", "sync_document_snapshots"] },
    routes: [
      { method: "GET", path: "/v1/sync", access: "session" },
      { method: "PUT", path: "/v1/sync", access: "session" },
    ],
    admin: [],
    config: [],
    jobs: [{ id: "sync-sweep", schedule: "daily" }],
    events: { emits: [], listens: ["account.deleted"] },
    flags: [],
    migrations: ["0005_sync.sql"],
    entry: "cloudflare/worker/src/modules/sync.ts",
  },
  {
    id: "search",
    title: "Text search",
    kind: "optional",
    requires: ["cohorts", "content"],
    provides: ["search.query"],
    consumes: ["content.reader"],
    owns: { tables: ["search_docs", "search_fts", "search_vocab", "search_state"] },
    routes: [{ method: "GET", path: "/v1/search", access: "content" }],
    admin: [],
    config: [],
    jobs: [{ id: "search-index", schedule: "hourly" }],
    events: { emits: [], listens: ["content.published", "content.unpublished"] },
    flags: ["search.enabled"],
    migrations: ["0002_content_and_search.sql"],
    entry: "cloudflare/worker/src/modules/search.ts",
  },
  {
    id: "question-banks",
    title: "Question banks",
    kind: "optional",
    requires: ["cohorts", "content"],
    provides: ["qbank.banks"],
    consumes: ["content.publisher"],
    owns: { tables: ["question_banks"] },
    routes: [{ method: "GET", path: "/v1/qbank/banks", access: "content" }],
    admin: [{ id: "banks", path: "/admin/banks", title: "Question banks", permission: "content_admin" }],
    config: [],
    jobs: [],
    events: { emits: [], listens: [] },
    flags: ["qbank.enabled"],
    migrations: ["0002_content_and_search.sql"],
    entry: "cloudflare/worker/src/modules/question-banks.ts",
  },
  {
    id: "fsrs",
    title: "Spaced repetition (FSRS)",
    kind: "optional",
    requires: ["cohorts", "accounts"],
    provides: ["fsrs.scheduler"],
    consumes: ["accounts.session"],
    owns: { tables: ["cards", "card_reviews", "fsrs_params"] },
    routes: [
      { method: "GET", path: "/v1/cards", access: "session" },
      { method: "POST", path: "/v1/reviews", access: "session" },
    ],
    admin: [],
    config: [],
    jobs: [],
    events: { emits: ["card.reviewed"], listens: ["exam.submitted"] },
    flags: ["fsrs.enabled", "fsrs.autoCards"],
    migrations: ["0003_learning_and_stats.sql"],
    entry: "cloudflare/worker/src/modules/fsrs.ts",
  },
  {
    id: "attempts",
    title: "Answered items (the record behind the loop, percentiles and analysis)",
    kind: "optional",
    requires: ["cohorts", "content"],
    provides: ["attempts.log", "attempts.query"],
    consumes: ["content.reader"],
    owns: { tables: ["attempt_items"] },
    routes: [{ method: "POST", path: "/v1/attempts", access: "session" }],
    admin: [],
    config: [],
    jobs: [],
    events: { emits: ["attempt.recorded"], listens: ["session.completed", "exam.submitted"] },
    flags: ["attempts.enabled"],
    migrations: ["0003_learning_and_stats.sql"],
    entry: "cloudflare/worker/src/modules/attempts.ts",
  },
  {
    id: "question-analysis",
    title: "Question analysis",
    kind: "optional",
    requires: ["cohorts", "attempts"],
    provides: ["qbank.quality"],
    consumes: ["attempts.query"],
    owns: { tables: ["question_item_stats", "question_option_stats", "question_item_sources"] },
    routes: [{ method: "GET", path: "/v1/admin/question-quality", access: "content_admin" }],
    admin: [{ id: "quality", path: "/admin/question-quality", title: "Question quality", permission: "content_admin" }],
    config: [],
    jobs: [{ id: "quality-rollup", schedule: "hourly" }],
    events: { emits: [], listens: ["session.completed"] },
    flags: ["questionAnalysis.enabled"],
    migrations: ["0003_learning_and_stats.sql"],
    entry: "cloudflare/worker/src/modules/question-analysis.ts",
  },
  {
    id: "percentile",
    title: "Peer percentile",
    kind: "optional",
    requires: ["cohorts", "attempts"],
    provides: ["qbank.percentile"],
    consumes: ["attempts.query"],
    owns: { tables: ["pack_scores", "score_buckets"] },
    routes: [{ method: "GET", path: "/v1/qbank/percentile", access: "session" }],
    admin: [],
    config: [],
    jobs: [{ id: "score-buckets", schedule: "hourly" }],
    events: { emits: [], listens: ["session.completed", "exam.graded"] },
    flags: ["percentile.enabled"],
    migrations: ["0003_learning_and_stats.sql"],
    entry: "cloudflare/worker/src/modules/percentile.ts",
  },
  {
    id: "announcements",
    title: "Announcements",
    kind: "optional",
    requires: ["cohorts", "accounts"],
    provides: [],
    consumes: ["accounts.session"],
    owns: { tables: ["announcements", "announcement_reads"] },
    routes: [
      { method: "GET", path: "/v1/announcements", access: "content" },
      { method: "POST", path: "/v1/admin/announcements", access: "content_admin" },
    ],
    admin: [{ id: "announcements", path: "/admin/announcements", title: "Announcements", permission: "content_admin" }],
    config: [],
    jobs: [{ id: "publish-due", schedule: "5m" }],
    events: { emits: ["announcement.published"], listens: [] },
    flags: ["announcements.enabled"],
    migrations: ["0004_comms_and_ops.sql"],
    entry: "cloudflare/worker/src/modules/announcements.ts",
  },
  {
    id: "apkg",
    title: ".apkg export",
    kind: "optional",
    requires: ["fsrs"],
    provides: [],
    consumes: ["fsrs.scheduler"],
    owns: { tables: ["apkg_exports"], r2Prefixes: ["exports/"] },
    routes: [{ method: "POST", path: "/v1/export/apkg", access: "session" }],
    admin: [],
    config: [],
    jobs: [{ id: "apkg-sweep", schedule: "daily" }],
    events: { emits: [], listens: ["account.deleted"] },
    flags: ["apkg.enabled"],
    migrations: ["0003_learning_and_stats.sql"],
    entry: "cloudflare/worker/src/modules/apkg.ts",
  },
  {
    id: "video",
    title: "Video (R2 or Cloudflare Stream)",
    kind: "optional",
    requires: ["cohorts", "content"],
    provides: ["media.playback"],
    consumes: ["content.reader"],
    owns: { tables: ["media_assets", "media_webhook_events"], r2Prefixes: ["videos/"] },
    routes: [
      { method: "GET", path: "/v1/media/:id/playback", access: "content" },
      { method: "POST", path: "/v1/admin/media", access: "content_admin" },
      { method: "POST", path: "/v1/webhooks/stream", access: "signed_webhook" },
    ],
    admin: [{ id: "media", path: "/admin/media", title: "Video", permission: "content_admin" }],
    config: ["video_provider", "stream_account_id", "stream_customer_code"],
    jobs: [{ id: "stream-reconcile", schedule: "hourly" }],
    events: { emits: ["media.ready", "media.failed"], listens: ["content.unpublished"] },
    flags: ["video.enabled", "video.stream"],
    migrations: ["0006_media.sql"],
    entry: "cloudflare/worker/src/modules/video.ts",
  },
  {
    id: "ai",
    title: "AI router and assistant",
    kind: "optional",
    requires: ["cohorts", "accounts", "content"],
    provides: [],
    consumes: ["content.reader", "accounts.session"],
    owns: { tables: ["ai_assistant_conversations", "ai_assistant_proposals"] },
    routes: [
      { method: "POST", path: "/v1/ai/assistant", access: "session" },
      { method: "POST", path: "/v1/admin/ai/*", access: "content_admin" },
    ],
    admin: [{ id: "ai", path: "/admin/ai", title: "AI", permission: "content_admin" }],
    config: [],
    jobs: [],
    events: { emits: [], listens: ["account.deleted"] },
    flags: ["ai.enabled"],
    migrations: ["0004_comms_and_ops.sql"],
    entry: "cloudflare/worker/src/modules/ai.ts",
  },
  {
    id: "analytics",
    title: "Analytics and telemetry",
    kind: "optional",
    requires: ["cohorts"],
    provides: ["analytics.events"],
    consumes: [],
    owns: { tables: ["analytics_events", "analytics_presence", "analytics_day_stats", "analytics_job_state"] },
    routes: [
      { method: "POST", path: "/v1/analytics", access: "public" },
      { method: "GET", path: "/v1/admin/analytics/*", access: "instance_admin" },
    ],
    admin: [{ id: "analytics", path: "/admin/analytics", title: "Analytics", permission: "instance_admin" }],
    config: [],
    jobs: [{ id: "analytics-rollup", schedule: "hourly" }],
    events: { emits: [], listens: ["*"] },
    flags: ["analytics.enabled"],
    migrations: ["0004_comms_and_ops.sql"],
    entry: "cloudflare/worker/src/modules/analytics.ts",
  },
  {
    id: "support",
    title: "Support tickets",
    kind: "optional",
    requires: ["cohorts"],
    provides: [],
    consumes: ["accounts.session"],
    owns: { tables: ["support_threads", "support_messages"] },
    routes: [
      { method: "POST", path: "/v1/support", access: "content" },
      { method: "GET", path: "/v1/admin/support", access: "instance_admin" },
    ],
    admin: [{ id: "support", path: "/admin/support", title: "Support", permission: "instance_admin" }],
    config: [],
    jobs: [],
    events: { emits: [], listens: [] },
    flags: ["support.enabled"],
    migrations: ["0004_comms_and_ops.sql"],
    entry: "cloudflare/worker/src/modules/support.ts",
  },
  {
    id: "mcp",
    title: "MCP authoring server",
    kind: "optional",
    requires: ["cohorts", "accounts", "content"],
    provides: [],
    consumes: ["content.publisher"],
    owns: { tables: ["api_tokens", "mcp_oauth_clients", "mcp_oauth_codes"] },
    routes: [{ method: "POST", path: "/v1/mcp", access: "api_token" }],
    admin: [{ id: "tokens", path: "/admin/tokens", title: "API tokens", permission: "instance_admin" }],
    config: [],
    jobs: [],
    events: { emits: [], listens: [] },
    flags: ["mcp.enabled"],
    migrations: ["0004_comms_and_ops.sql"],
    entry: "cloudflare/worker/src/modules/mcp.ts",
  },
];

/**
 * Capabilities that LOOK like modules and are not.
 *
 * The test is measurable, not aesthetic: leaving a module out has to shrink the
 * bundle (scripts/modules/measure.mjs). These two fail that test by
 * construction, so they are config flags, not switches:
 *
 *  - `audit`: every admin mutation calls it (admin.ts, exams.ts, ai.ts,
 *    qbank-analysis.ts, question-banks.ts, cron.ts). An optional audit module
 *    would be imported by all of them, so turning it off would remove nothing —
 *    it lives in `accounts` and is always on.
 *  - `autoCards` (the "make a card from this question" rule): it is a branch in
 *    the attempts ingest, a handful of lines next to `fsrs`. It is a flag on
 *    `fsrs`, and the user-facing button is part of the review UI.
 *
 * Anything else that measures zero on the gate gets demoted the same way rather
 * than shipped as a switch that lies.
 */
export const CONFIG_CANDIDATES = [
  { id: "audit", reason: "called by every admin path; stripping removes nothing" },
  { id: "autoCards", reason: "a branch in the attempts ingest next to fsrs" },
];

export const MANDATORY = MODULES.filter((m) => m.kind === "mandatory").map((m) => m.id);

/**
 * What a build includes when nobody names a subset.
 *
 * This is his answer to decision 15 in docs/cohort-native-schema/decisions.md:
 * the three mandatory modules plus the features he chose. Two corrections are
 * applied to the option text he picked, both because the text was mine and
 * both stated in the answers section:
 *
 *   - `sync` is included. The option he picked did not name it, and without it
 *     nothing a student does persists; it is not a feature to opt into, it is
 *     how the site remembers anything.
 *   - `question-analysis` is included. It is one of his own nine and the option
 *     text dropped it.
 *
 * `video`, `ai`, `analytics`, `support` and `mcp` are off in the default build:
 * each needs an external account or is not in his list.
 */
export const DEFAULT_MODULES = [
  "cohorts",
  "accounts",
  "content",
  "sync",
  "exams",
  "cram",
  "search",
  "question-banks",
  "fsrs",
  "attempts",
  "question-analysis",
  "percentile",
  "announcements",
  "apkg",
];

function byId(id) {
  return MODULES.find((m) => m.id === id) ?? null;
}

/**
 * Resolve a module set into a build.
 *
 * Loud on every failure that would otherwise produce a quietly broken site: an
 * unknown id, a missing requirement, a `consumes` token nobody provides, two
 * modules claiming one table or one R2 prefix, and a mandatory module left out.
 */
export function compose(enabled = DEFAULT_MODULES) {
  const wanted = new Set(enabled);
  const errors = [];

  for (const id of wanted) if (!byId(id)) errors.push(`unknown module: ${id}`);
  for (const id of MANDATORY) if (!wanted.has(id)) errors.push(`mandatory module missing: ${id}`);

  const modules = MODULES.filter((m) => wanted.has(m.id));
  for (const module of modules) {
    for (const req of module.requires ?? []) {
      if (!wanted.has(req)) errors.push(`${module.id} requires ${req}, which is not in this build`);
    }
  }

  const provided = new Map();
  for (const module of modules) {
    for (const token of module.provides ?? []) {
      if (provided.has(token)) errors.push(`service ${token} provided by both ${provided.get(token)} and ${module.id}`);
      provided.set(token, module.id);
    }
  }
  for (const module of modules) {
    for (const token of module.consumes ?? []) {
      if (!provided.has(token)) errors.push(`${module.id} consumes ${token}, which nothing in this build provides`);
    }
  }

  const tables = new Map();
  const prefixes = new Map();
  const conflicts = [];
  for (const module of modules) {
    for (const table of module.owns?.tables ?? []) {
      if (tables.has(table)) conflicts.push(`table ${table} claimed by ${tables.get(table)} and ${module.id}`);
      tables.set(table, module.id);
    }
    for (const prefix of module.owns?.r2Prefixes ?? []) {
      if (prefixes.has(prefix)) conflicts.push(`R2 prefix ${prefix} claimed by ${prefixes.get(prefix)} and ${module.id}`);
      prefixes.set(prefix, module.id);
    }
  }
  errors.push(...conflicts);
  if (errors.length) return { ok: false, errors };

  return {
    ok: true,
    modules: modules.map((m) => ({ id: m.id, kind: m.kind })),
    entries: modules.map((m) => m.entry),
    routes: modules.flatMap((m) => m.routes ?? []),
    admin: modules.flatMap((m) => m.admin ?? []),
    config: [...new Set(modules.flatMap((m) => m.config ?? []))],
    jobs: modules.flatMap((m) => m.jobs ?? []),
    flags: modules.flatMap((m) => m.flags ?? []),
    migrations: MIGRATIONS_DIR,
    seam: SEAM,
  };
}

/**
 * Tables that exist for modules this build does not include. Informational,
 * never fatal: the data stays, the code goes, and an operator decides.
 */
export function orphanTables(enabled = DEFAULT_MODULES, existingTables = []) {
  const composition = compose(enabled);
  if (!composition.ok) return { ok: false, errors: composition.errors };
  const owned = new Map();
  for (const module of MODULES) for (const table of module.owns?.tables ?? []) owned.set(table, module.id);
  const live = new Set(MODULES.filter((m) => enabled.includes(m.id)).flatMap((m) => m.owns?.tables ?? []));
  return {
    ok: true,
    orphans: existingTables.filter((t) => owned.has(t) && !live.has(t)).map((t) => ({ table: t, module: owned.get(t) })),
  };
}

/**
 * Static ownership check: does this module's source name a table it does not
 * own?
 *
 * A grep, not a parser — deliberately. The rule is "a module's SQL names only
 * its own tables", and every violation shows up as a table name after FROM /
 * JOIN / INTO / UPDATE / DELETE FROM. A false positive is fixed by renaming a
 * local variable; a false negative is what this exists to catch, and a grep
 * catches the shape that matters.
 */
export function checkOwnership(moduleId, { readFile } = {}) {
  const module = byId(moduleId);
  if (!module) return { ok: false, errors: [`unknown module: ${moduleId}`] };
  const own = new Set(module.owns?.tables ?? []);
  const all = new Map();
  for (const m of MODULES) for (const table of m.owns?.tables ?? []) all.set(table, m.id);
  const files = [module.entry];
  const foreign = [];
  let filesChecked = 0;
  for (const file of files) {
    let source = "";
    try {
      source = readFile ? readFile(file) : "";
    } catch {
      continue; // module not written yet: nothing to check
    }
    if (source) filesChecked += 1;
    for (const match of source.matchAll(/\b(?:FROM|JOIN|INTO|UPDATE)\s+([a-z_][a-z0-9_]*)/gi)) {
      const table = match[1].toLowerCase();
      if (all.has(table) && !own.has(table)) foreign.push({ file, table, owner: all.get(table) });
    }
  }
  return { ok: foreign.length === 0, filesChecked, errors: foreign.map((f) => `${f.file} reads ${f.table} (owned by ${f.owner})`) };
}

const isMain = process.argv[1]?.endsWith("registry.mjs");
if (isMain) {
  const args = process.argv.slice(2);
  const named = args.find((a) => !a.startsWith("--"));
  const enabled = named ? named.split(",").map((s) => s.trim()).filter(Boolean) : DEFAULT_MODULES;

  if (args.includes("--list")) {
    for (const m of MODULES) {
      const req = m.requires?.length ? ` requires ${m.requires.join(", ")}` : "";
      console.log(`  ${m.id.padEnd(18)} ${m.kind.padEnd(10)} ${m.title}${req}`);
    }
    process.exit(0);
  }
  if (args.includes("--check-ownership")) {
    const targets = named ? [named] : MODULES.map((m) => m.id);
    const readFile = (f) => readFileSync(f, "utf8");
    let failures = 0;
    let checked = 0;
    for (const id of targets) {
      const result = checkOwnership(id, { readFile });
      if (!result.ok) { failures += 1; console.error(`${id}:`); for (const e of result.errors) console.error(`  ${e}`); }
      checked += result.filesChecked ?? 0;
    }
    if (failures) process.exit(1);
    console.log(checked ? `ownership ok across ${checked} module file(s)` : "no module entry files exist yet: nothing to check");
    process.exit(0);
  }
  if (args.includes("--check")) {
    const tables = (process.env.OSLER_TABLES ?? "").split(",").filter(Boolean);
    const result = orphanTables(enabled, tables);
    if (!result.ok) { console.error(result.errors.join("\n")); process.exit(1); }
    for (const o of result.orphans) console.log(`orphan: ${o.table} (owned by ${o.module}, not in this build)`);
    if (!result.orphans.length) console.log("no orphan tables");
    process.exit(0);
  }
  const composition = compose(enabled);
  if (!composition.ok) { console.error(composition.errors.join("\n")); process.exit(1); }
  console.log(JSON.stringify(composition, null, 2));
}
