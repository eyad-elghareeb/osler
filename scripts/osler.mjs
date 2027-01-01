#!/usr/bin/env node
/**
 * osler — the one command an agent (or a person) runs for every operational job.
 *
 *   node scripts/osler.mjs --help
 *   npm run osler -- ops --json
 *
 * This file owns no operation logic of its own. Each command delegates to the
 * script, npm script, wrangler command, or Worker endpoint that already does
 * the job, so the CLI and the existing path cannot behave differently. What
 * it adds is the contract an agent needs:
 *
 *   - `--help` on every command, with examples;
 *   - dry-run by default for anything that writes, publishes, or runs long:
 *     the exact command that would run is printed and nothing happens until
 *     `--live` is added (remote/destructive work also needs `--confirm`);
 *   - `--json` for machine-readable output on every command;
 *   - exit codes: 0 = did what it said (or printed a dry-run plan),
 *     1 = the operation was refused or failed, 2 = the command line was wrong;
 *   - secrets only from the environment (OSLER_ADMIN_TOKEN,
 *     OSLER_ADMIN_USER / OSLER_ADMIN_PASS, CF_PAGES_PROJECT), never argv.
 *
 * The full operations index is docs/agent-operations.md. Keep the two in sync:
 * scripts/test-agent-cli.mjs fails if a command here is missing there.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WORKER = join(ROOT, "cloudflare", "worker");
const NPM = process.platform === "win32" ? "npm.cmd" : "npm";
const NPX = process.platform === "win32" ? "npx.cmd" : "npx";

const EXIT = { ok: 0, refused: 1, usage: 2 };

/** The operations catalog. `ops` prints this; the docs index mirrors it. */
export const OPS = [
  { command: "setup check", summary: "Check Node/npm/Git/config/deps; --install runs npm ci", safety: "read-only unless --install", docs: "docs/agent-operations.md#setup" },
  { command: "local dev|worker|full|build|preview", summary: "Run the app locally (frontend, Worker, both, build, preview)", safety: "dry-run plan unless --live", docs: "docs/agent-operations.md#local" },
  { command: "verify", summary: "Run the quality gates (quick set, or --full prebuild)", safety: "read-only", docs: "docs/agent-operations.md#verify" },
  { command: "health", summary: "Check a live instance (/v1/health, --admin for /v1/admin/health)", safety: "read-only", docs: "docs/instance-health.md" },
  { command: "deploy check", summary: "Pre-deploy artifact check (scripts/check-deploy.mjs)", safety: "read-only", docs: "docs/agent-operations.md#deploy" },
  { command: "deploy pages|worker|init", summary: "Publish Pages / Worker / first-time Cloudflare setup", safety: "dry-run plan unless --live", docs: "docs/deploy-setup.md" },
  { command: "migrate list|apply", summary: "List or apply D1 migrations (core, --exams, shards by --db)", safety: "apply is dry-run unless --live; --remote also needs --confirm <db>", docs: "docs/agent-operations.md#migrations" },
  { command: "content manifests", summary: "Regenerate content manifests from public/osler-content/", safety: "dry-run plan unless --live", docs: "docs/content-pipeline.md" },
  { command: "content upload", summary: "Upload local packs to the Worker/R2 (scripts/upload-content-to-r2.js)", safety: "dry-run plan unless --live", docs: "docs/content-pipeline.md" },
  { command: "content dry-run|publish|batches|undo", summary: "Staged-content pipeline: check, publish a batch, list, undo", safety: "publish/undo need --live; dry-run/batches read-only", docs: "docs/content-pipeline.md" },
  { command: "backup d1", summary: "Logical D1 backup (scripts/d1-logical-backup.mjs)", safety: "dry-run plan unless --live; --remote needs --confirm + typed confirmation in the script", docs: "docs/instance-backup-and-restore.md" },
  { command: "restore d1", summary: "Restore a logical D1 backup into a local database", safety: "dry-run plan unless --live; local only", docs: "docs/instance-backup-and-restore.md" },
  { command: "backup content|status|verify", summary: "Copy the CONTENT bucket to CONTENT_BACKUP and verify it", safety: "backup needs --live; status/verify read-only", docs: "docs/instance-backup-and-restore.md" },
  { command: "restore content", summary: "Restore the content bucket from a verified backup run", safety: "dry-run report by default; writing needs --live --confirm <runId>", docs: "docs/instance-backup-and-restore.md" },
  { command: "backup rehearsal", summary: "Scratch backup/restore rehearsal on throwaway local D1s", safety: "local disposable only; --live to run", docs: "docs/instance-backup-and-restore.md" },
  { command: "ops", summary: "Print this operations catalog (--json for agents)", safety: "read-only", docs: "docs/agent-operations.md" },
];

const HELP = {
  "": `osler — every operational job, one command, safe by default.

Usage:
  node scripts/osler.mjs <command> [options]
  npm run osler -- <command> [options]

Commands:
${OPS.map((op) => `  ${op.command.padEnd(38)} ${op.summary}`).join("\n")}

Global options:
  --help, -h     Help for the command (every command has one, with examples)
  --json         Machine-readable output instead of sentences
  --dry-run      Print the plan, change nothing (the default for writes)
  --live         Actually do the write / publish / long-running start

Exit codes: 0 ok (or dry-run plan printed) · 1 refused or failed · 2 bad command line
Secrets come from the environment only: OSLER_ADMIN_TOKEN, OSLER_API_URL,
OSLER_ADMIN_USER, OSLER_ADMIN_PASS, CF_PAGES_PROJECT. Never pass a secret as
an argument — argv ends up in shell history and process lists.

Full index with prerequisites and verification for each operation:
docs/agent-operations.md`,

  setup: `osler setup check — is this checkout ready to work in?

Usage:
  osler setup check [--strict] [--json]
  osler setup check --install [--worker] [--dry-run] [--json]

Checks Node (>=22, .nvmrc), npm, Git, public/osler.config.json parses, and
whether root / Worker dependencies are installed. Missing dependencies are a
warning (exit 0) unless --strict. --install runs \`npm ci\` (and the Worker's
with --worker); combine with --dry-run to see the plan first.

Examples:
  npm run osler -- setup check --json
  npm run osler -- setup check --install --worker`,

  local: `osler local — run Osler on this machine.

Usage:
  osler local dev|worker|full|build|preview [--live] [--json]

  dev      Frontend dev server on :3000        (npm run dev)
  worker   Worker locally on :8787             (npm run dev:worker)
  full     Frontend + Worker together          (npm run dev:full)
  build    Production build into out/          (npm run build)
  preview  Serve the built out/ on :3000       (npm run preview:pages)

Without --live this prints the exact command and exits 0, so an agent can
confirm the plan before starting a long-running process. With --live the
command runs in the foreground; stop it with Ctrl-C.

Examples:
  npm run osler -- local full            # plan only
  npm run osler -- local full --live     # actually start both`,

  verify: `osler verify — run the quality gates.

Usage:
  osler verify [--full] [--dry-run] [--json]

Default (quick): i18n parity, deploy guard, migrate guard, agent-CLI tests.
--full: npm run prebuild (the whole sweep, ~140 checks) — the merge gate.
--dry-run prints the commands without running them.

Examples:
  npm run osler -- verify
  npm run osler -- verify --full`,

  health: `osler health — is a live instance healthy?

Usage:
  osler health [--url <base>] [--admin] [--json]

GETs <base>/v1/health (public). --admin GETs /v1/admin/health instead and
needs OSLER_ADMIN_TOKEN in the environment. --url defaults to OSLER_API_URL,
then cloud.apiUrl from public/osler.config.json, then http://localhost:8787.
Exit 0 only when the endpoint answers ok; 1 when it is down or degraded.
Field meanings: docs/instance-health.md.

Examples:
  npm run osler -- health --url https://osler.example.workers.dev --json
  OSLER_ADMIN_TOKEN=… npm run osler -- health --admin`,

  deploy: `osler deploy — check, then publish.

Usage:
  osler deploy check [--expect-api-url <url>] [--json]
  osler deploy pages [--live] [--json]
  osler deploy worker [--live] [--json]
  osler deploy init --live -- --origin <url> [cloudflare-init flags]

  check   Read-only pre-deploy artifact check (scripts/check-deploy.mjs).
          Run after \`osler local build --live\`, before publishing.
  pages   Publish out/ to Cloudflare Pages (scripts/deploy-pages.mjs).
          Needs CF_PAGES_PROJECT in the environment.
  worker  Publish the Worker (npm run deploy --prefix cloudflare/worker).
  init    First-time setup of both layers (scripts/cloudflare-init.js);
          everything after \`--\` is passed through untouched.

pages/worker/init print their plan and change nothing without --live.
Production deploys normally go through the guarded GitHub workflow
(docs/deploy-setup.md); this command is for a disposable or self-hosted
instance you own. Never point it at an instance you do not operate.

Examples:
  npm run osler -- deploy check --json
  CF_PAGES_PROJECT=my-instance npm run osler -- deploy pages --live`,

  migrate: `osler migrate — D1 migrations, listed before they are applied.

Usage:
  osler migrate list [--db <name>] [--exams] [--local|--remote] [--dry-run] [--json]
  osler migrate apply [--db <name>] [--exams] [--local|--remote] [--live] [--confirm <db>] [--json]

Defaults: --db osler-cloud (osler-exams with --exams), --local.
list is read-only and runs unless --dry-run. apply prints its plan and does
nothing without --live; --remote additionally requires --confirm to repeat
the exact database name, so a remote apply can never be a typo. Migration
files live in cloudflare/worker/migrations{,-exams}; wrangler decides what
is pending. Apply migrations before deploying code that needs them.

Examples:
  npm run osler -- migrate list --json
  npm run osler -- migrate apply --live
  npm run osler -- migrate apply --remote --live --confirm osler-cloud`,

  content: `osler content — manifests, upload, and the staged publish pipeline.

Usage:
  osler content manifests [--live] [--json]
  osler content upload [--url <base>] [--local] [--live] [--json]
  osler content dry-run [--url <base>] [--key <staged-key>]… [--json]
  osler content publish --key <staged-key>… [--url <base>] [--live] [--json]
  osler content batches [--url <base>] [--json]
  osler content undo --batch <id> [--url <base>] [--live] [--json]

  manifests  Regenerate manifests from public/osler-content/
             (scripts/generate-content-manifests.js). Writes files: --live.
  upload     Push local packs to a Worker (scripts/upload-content-to-r2.js).
             Credentials from OSLER_ADMIN_USER / OSLER_ADMIN_PASS only.
             --local copies into public/osler-content/ instead. --live.
  dry-run    Ask the Worker what publishing the staged files would change
             and what it would refuse. Read-only; needs OSLER_ADMIN_TOKEN.
  publish    Publish staged keys as one undoable batch. Needs --live and
             at least one --key; run dry-run first and read it.
  batches    List publish batches. Read-only; needs OSLER_ADMIN_TOKEN.
  undo       Undo one batch (refuses files changed since). Needs --live.

--url defaults like \`osler health\`. Pipeline semantics: docs/content-pipeline.md.

Examples:
  npm run osler -- content manifests --live
  OSLER_ADMIN_TOKEN=… npm run osler -- content dry-run --json
  OSLER_ADMIN_TOKEN=… npm run osler -- content publish --live --key content-staging/qbank/pack.json`,

  backup: `osler backup — D1 and content-bucket backups.

Usage:
  osler backup d1 --output <dir> [--db <name>] [--exams] [--local|--remote]
                  [--account-name <name>] [--live] [--confirm <db>] [--json]
  osler backup content [--url <base>] [--live] [--json]
  osler backup status [--url <base>] [--json]
  osler backup verify --run <runId> [--url <base>] [--json]
  osler backup rehearsal [--all] [--keep] [--live] [--json]

  d1         Logical, table-by-table D1 backup with a manifest
             (scripts/d1-logical-backup.mjs). Dry-run plan unless --live.
             --remote also needs --confirm <db> here and the script's own
             typed confirmation, so an agent cannot remote-backup silently.
  content    Copy CONTENT → CONTENT_BACKUP chunk by chunk until done.
             Needs OSLER_ADMIN_TOKEN and --live.
  status     Is the backup bucket bound, and what runs exist? Read-only.
  verify     Read a backup run back and compare size+sha per object.
  rehearsal  Prove backup+restore on throwaway local databases
             (cloudflare/worker/scripts/restore-rehearsal.mjs). --live.

Procedure and rules: docs/instance-backup-and-restore.md.

Examples:
  npm run osler -- backup rehearsal --live
  npm run osler -- backup d1 --output .osler-admin/d1-backups/today --live
  OSLER_ADMIN_TOKEN=… npm run osler -- backup content --live --json`,

  restore: `osler restore — put a backup back, carefully.

Usage:
  osler restore d1 --backup <dir> [--db <name>] [--exams] [--no-verify]
                   [--live] [--json]
  osler restore content --run <runId> [--url <base>] [--live] [--confirm <runId>] [--json]

  d1       Restore a logical backup into a LOCAL database (the underlying
           script refuses remote restores). Migrations run first, then the
           data, then verification unless --no-verify. Dry-run unless --live.
  content  Without --live: the Worker's restore-dry-run report (what would
           be written). Writing needs --live and --confirm repeating the
           run id. Never restore over a live bucket to "see what happens" —
           rehearse against a disposable bucket first.

Procedure and rules: docs/instance-backup-and-restore.md.

Examples:
  npm run osler -- restore d1 --backup .osler-admin/d1-backups/today --live
  OSLER_ADMIN_TOKEN=… npm run osler -- restore content --run <runId> --json`,

  ops: `osler ops — the operations catalog.

Usage:
  osler ops [--json]

Prints every operation, its safety default, and the doc that explains it.
Agents: start here, then read docs/agent-operations.md.

Examples:
  npm run osler -- ops
  npm run osler -- ops --json`,
};

/* ── small framework ─────────────────────────────────────────────────────── */

class UsageError extends Error {}
class RefusedError extends Error {}

function parseArgs(argv) {
  const opts = { _: [], passthrough: [] };
  let passthrough = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (passthrough) { opts.passthrough.push(arg); continue; }
    if (arg === "--") { passthrough = true; continue; }
    if (arg === "--help" || arg === "-h") { opts.help = true; continue; }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      const inline = eq >= 0 ? arg.slice(eq + 1) : undefined;
      const next = argv[i + 1];
      if (inline !== undefined) pushOpt(opts, name, inline);
      else if (next !== undefined && !next.startsWith("--")) { pushOpt(opts, name, next); i += 1; }
      else pushOpt(opts, name, true);
      continue;
    }
    opts._.push(arg);
  }
  return opts;
}

const REPEATABLE_OPTS = new Set(["key"]);

function pushOpt(opts, name, value) {
  if (opts[name] === undefined) { opts[name] = value; return; }
  if (REPEATABLE_OPTS.has(name)) { opts[name] = [].concat(opts[name], value); return; }
  // A repeated single-value option used to collapse to an array that
  // optStr()/flag() read as absent, silently retargeting the command
  // at the configured instance or the default database. Refuse: the
  // operator named two targets and neither may win by accident.
  throw new UsageError(`--${name} was given more than once; pass it once with the value you mean.`);
}

const asList = (value) => (value === undefined ? [] : [].concat(value));
const flag = (opts, name) => opts[name] === true || opts[name] === "true";
const optStr = (opts, name) => (typeof opts[name] === "string" ? opts[name] : undefined);

function requireOpt(opts, name, usage) {
  const value = optStr(opts, name);
  if (!value) throw new UsageError(`--${name} is required. ${usage}`);
  return value;
}

let JSON_MODE = false;
const JSON_RESULTS = [];
function emit(result, humanLines) {
  // Buffered, not printed: a multi-step command (verify, setup --install)
  // must still answer with ONE JSON object an agent can parse.
  if (JSON_MODE) JSON_RESULTS.push(result);
  else for (const line of [].concat(humanLines)) console.log(line);
}

function flushJson() {
  if (!JSON_MODE || !JSON_RESULTS.length) return;
  const payload = JSON_RESULTS.length === 1
    ? JSON_RESULTS[0]
    : { ok: JSON_RESULTS.every((r) => r.ok !== false), results: JSON_RESULTS };
  console.log(JSON.stringify(payload, null, 2));
}

const quote = (part) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(part) ? part : `'${part.replaceAll("'", "'\\''")}'`);
const display = (cmd, args) => [cmd, ...args].map(quote).join(" ");

/** The argument cmd.exe would read as syntax, or null. On Windows the
 *  delegated command runs through a shell (npm/npx are .cmd shims) and
 *  Node does not escape args for it, so an argument carrying cmd
 *  metacharacters — a database name, an output path, a passthrough
 *  flag — would be re-parsed as a second command. Refusing is the
 *  same guard the native manager's deploy path already applies. */
export function windowsShellRefusal(args) {
  return args.find((arg) => /[&|<>^%"\r\n]/.test(arg)) ?? null;
}

const SECRET_ENV = ["OSLER_ADMIN_TOKEN", "OSLER_ADMIN_USER", "OSLER_ADMIN_PASS"];

/** The environment a delegated command inherits. Instance credentials
 *  are stripped unless the delegate is the one that needs them:
 *  `setup check --install` runs npm ci, whose dependency lifecycle
 *  scripts must never see the admin token. */
export function childEnv(base = process.env, keep = []) {
  const env = { ...base };
  for (const name of SECRET_ENV) {
    if (!keep.includes(name)) delete env[name];
  }
  return env;
}

/**
 * Run a delegated command, or print the plan when dry. Returns the exit code
 * the caller should propagate (0 for a dry-run plan).
 */
function delegate({ label, cmd, args, cwd = ROOT, env, dry, note, keepEnv = [] }) {
  if (process.platform === "win32") {
    const bad = windowsShellRefusal([cmd, ...args]);
    if (bad) {
      throw new RefusedError(
        `Refusing to run ${label}: the argument ${JSON.stringify(bad)} contains a character the Windows shell would read as syntax.`,
      );
    }
  }
  const line = display(cmd, args);
  if (dry) {
    emit(
      { ok: true, dryRun: true, operation: label, command: line, cwd, ...(note ? { note } : {}) },
      [`dry-run: ${label}`, `  would run: ${line}`, `  in: ${cwd}`, ...(note ? [`  ${note}`] : []), "  add --live to do it. Nothing was changed."],
    );
    return EXIT.ok;
  }
  if (!JSON_MODE) console.log(`osler: ${label}\n  ${line}`);
  const result = spawnSync(cmd, args, {
    cwd,
    env: childEnv({ ...process.env, ...env }, keepEnv),
    stdio: JSON_MODE ? ["inherit", "pipe", "pipe"] : "inherit",
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  const code = result.error ? EXIT.refused : (result.status ?? EXIT.refused);
  if (JSON_MODE) {
    emit(
      { ok: code === 0, dryRun: false, operation: label, command: line, exitCode: code, stdout: result.stdout ?? "", stderr: result.stderr ?? (result.error?.message ?? "") },
      [],
    );
  }
  return code === 0 ? EXIT.ok : EXIT.refused;
}

/** Writes need --live; --dry-run always wins over --live. */
const isDry = (opts) => flag(opts, "dry-run") || !flag(opts, "live");

function readConfig() {
  try {
    return JSON.parse(readFileSync(join(ROOT, "public", "osler.config.json"), "utf8"));
  } catch {
    return null;
  }
}

function apiBase(opts, needsToken = false) {
  const raw = optStr(opts, "url") || process.env.OSLER_API_URL || readConfig()?.cloud?.apiUrl || "http://localhost:8787";
  let url;
  try { url = new URL(raw); } catch { throw new UsageError("--url is not a valid URL"); }
  if (!/^https?:$/.test(url.protocol)) throw new UsageError("--url must be http(s)");
  // Credentials in the URL would be echoed into plans, JSON output and
  // logs, and a query/fragment makes the appended API path nonsense.
  if (url.username || url.password) throw new UsageError("--url must not carry credentials; the token comes from OSLER_ADMIN_TOKEN");
  if (url.search || url.hash) throw new UsageError("--url must be a bare instance base, without a query or fragment");
  if (needsToken && url.protocol === "http:") {
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.hostname.endsWith(".localhost");
    if (!loopback) {
      throw new RefusedError(
        `Refusing to send the admin token over plaintext http to ${url.hostname}; use the instance's https URL.`,
      );
    }
  }
  return url.toString().replace(/\/$/, "");
}

function adminToken() {
  const token = process.env.OSLER_ADMIN_TOKEN;
  if (!token) {
    throw new RefusedError("OSLER_ADMIN_TOKEN is not set. Export an admin session/API token in the environment; it is never accepted as an argument.");
  }
  return token;
}

async function api(opts, method, path, body) {
  const base = apiBase(opts, true);
  let response;
  try {
    response = await fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${adminToken()}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      // A redirect must never carry the token to a second origin (or
      // downgrade it to http): name the final URL with --url instead.
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new RefusedError(`${method} ${base}${path} failed: ${error.message}`);
  }
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 500) }; }
  if (response.status >= 300 && response.status < 400) {
    throw new RefusedError(`${method} ${path} → HTTP ${response.status} redirect; point --url at the instance's final https URL.`);
  }
  if (!response.ok) {
    throw new RefusedError(`${method} ${path} → HTTP ${response.status}: ${data.error ?? text.slice(0, 200)}`);
  }
  return { base, data };
}

/* ── commands ────────────────────────────────────────────────────────────── */

function cmdOps() {
  emit(
    { ok: true, operations: OPS, exitCodes: { 0: "ok or dry-run plan", 1: "refused or failed", 2: "bad command line" } },
    [
      "Osler operations — full index: docs/agent-operations.md",
      ...OPS.map((op) => `  osler ${op.command.padEnd(38)} ${op.summary} [${op.safety}]`),
    ],
  );
  return EXIT.ok;
}

function versionOf(cmd, args = ["--version"]) {
  const result = spawnSync(cmd, args, { encoding: "utf8", shell: process.platform === "win32" });
  return result.status === 0 ? result.stdout.trim().split("\n")[0] : null;
}

function cmdSetup(opts) {
  const [sub] = opts._;
  if (sub !== "check") throw new UsageError("usage: osler setup check [--install] [--worker] [--strict]");
  if (flag(opts, "install")) {
    const steps = [{ label: "install root dependencies", cmd: NPM, args: ["ci"], cwd: ROOT }];
    if (flag(opts, "worker")) steps.push({ label: "install Worker dependencies", cmd: NPM, args: ["ci"], cwd: WORKER });
    for (const step of steps) {
      const code = delegate({ ...step, dry: flag(opts, "dry-run") });
      if (code !== EXIT.ok) return code;
    }
    if (flag(opts, "dry-run")) return EXIT.ok;
  }
  const nvmrc = existsSync(join(ROOT, ".nvmrc")) ? readFileSync(join(ROOT, ".nvmrc"), "utf8").trim() : null;
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  const config = readConfig();
  const checks = [
    { name: "node", ok: nodeMajor >= 22, required: true, detail: `v${process.versions.node} (engines >=22${nvmrc ? `, .nvmrc ${nvmrc}` : ""})`, fix: "Install Node 22+ (nvm use)." },
    { name: "npm", ok: Boolean(versionOf(NPM)), required: true, detail: versionOf(NPM) ?? "not found", fix: "Install npm with Node." },
    { name: "git", ok: Boolean(versionOf("git")), required: true, detail: versionOf("git") ?? "not found", fix: "Install Git." },
    { name: "config", ok: Boolean(config), required: true, detail: config ? "public/osler.config.json parses" : "public/osler.config.json missing or invalid JSON", fix: "Restore public/osler.config.json (see docs/environment.md)." },
    { name: "root-deps", ok: existsSync(join(ROOT, "node_modules")), required: false, detail: existsSync(join(ROOT, "node_modules")) ? "node_modules present" : "node_modules missing", fix: "osler setup check --install" },
    { name: "worker-deps", ok: existsSync(join(WORKER, "node_modules")), required: false, detail: existsSync(join(WORKER, "node_modules")) ? "cloudflare/worker/node_modules present" : "cloudflare/worker/node_modules missing (needed for wrangler)", fix: "osler setup check --install --worker" },
    { name: "migrations", ok: existsSync(join(WORKER, "migrations")), required: true, detail: existsSync(join(WORKER, "migrations")) ? `${readdirSync(join(WORKER, "migrations")).filter((f) => f.endsWith(".sql")).length} core migration files` : "cloudflare/worker/migrations missing", fix: "Check out the full repository." },
  ];
  const failed = checks.filter((c) => !c.ok && (c.required || flag(opts, "strict")));
  const warnings = checks.filter((c) => !c.ok && !c.required);
  const ok = failed.length === 0;
  emit(
    { ok, checks, next: ok ? "osler local full --live" : failed[0]?.fix },
    [
      ...checks.map((c) => `${c.ok ? "ok  " : c.required ? "FAIL" : "warn"} ${c.name}: ${c.detail}${c.ok ? "" : ` — fix: ${c.fix}`}`),
      ok ? `setup ok${warnings.length ? ` (${warnings.length} warning(s))` : ""}. Next: osler local full --live` : "setup incomplete — fix the FAIL lines above.",
    ],
  );
  return ok ? EXIT.ok : EXIT.refused;
}

const LOCAL = {
  dev: ["run", "dev"],
  worker: ["run", "dev:worker"],
  full: ["run", "dev:full"],
  build: ["run", "build"],
  preview: ["run", "preview:pages"],
};

function cmdLocal(opts) {
  const [sub] = opts._;
  if (!LOCAL[sub]) throw new UsageError(`usage: osler local ${Object.keys(LOCAL).join("|")} [--live]`);
  return delegate({ label: `local ${sub}`, cmd: NPM, args: LOCAL[sub], dry: isDry(opts) });
}

function cmdVerify(opts) {
  const steps = flag(opts, "full")
    ? [{ label: "prebuild gate", cmd: NPM, args: ["run", "prebuild"] }]
    : [
        { label: "i18n parity", cmd: NPM, args: ["run", "audit:i18n"] },
        { label: "deploy guard", cmd: NPM, args: ["run", "test:deploy-guard"] },
        { label: "migrate guard", cmd: NPM, args: ["run", "test:migrate-guard"] },
        { label: "agent CLI", cmd: NPM, args: ["run", "test:agent-cli"] },
      ];
  for (const step of steps) {
    const code = delegate({ ...step, dry: flag(opts, "dry-run") });
    if (code !== EXIT.ok) return code;
  }
  if (!JSON_MODE && !flag(opts, "dry-run")) console.log("verify ok");
  return EXIT.ok;
}

async function cmdHealth(opts) {
  const admin = flag(opts, "admin");
  const base = apiBase(opts, admin);
  const path = admin ? "/v1/admin/health" : "/v1/health";
  let response;
  try {
    response = await fetch(`${base}${path}`, {
      headers: admin ? { authorization: `Bearer ${adminToken()}` } : {},
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    emit({ ok: false, url: `${base}${path}`, error: error.message }, [`health FAIL ${base}${path}: ${error.message}`]);
    return EXIT.refused;
  }
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 500) }; }
  const ok = response.ok && data.ok !== false && data.database?.ok !== false && data.storage?.ok !== false;
  emit(
    { ok, url: `${base}${path}`, status: response.status, health: data },
    [`health ${ok ? "ok" : "FAIL"} ${base}${path} (HTTP ${response.status})`, JSON.stringify(data, null, 2)],
  );
  return ok ? EXIT.ok : EXIT.refused;
}

function cmdDeploy(opts) {
  const [sub] = opts._;
  if (sub === "check") {
    const args = ["scripts/check-deploy.mjs"];
    const expect = optStr(opts, "expect-api-url");
    if (expect) args.push("--expect-api-url", expect);
    return delegate({ label: "deploy check", cmd: process.execPath, args, dry: flag(opts, "dry-run") });
  }
  if (sub === "pages") {
    return delegate({
      label: "deploy pages", cmd: process.execPath, args: ["scripts/deploy-pages.mjs"], dry: isDry(opts),
      note: process.env.CF_PAGES_PROJECT ? `CF_PAGES_PROJECT=${process.env.CF_PAGES_PROJECT}` : "CF_PAGES_PROJECT is not set; the live run will refuse until it is.",
    });
  }
  if (sub === "worker") {
    return delegate({ label: "deploy worker", cmd: NPM, args: ["run", "deploy", "--prefix", "cloudflare/worker"], dry: isDry(opts) });
  }
  if (sub === "init") {
    if (!opts.passthrough.length) throw new UsageError("usage: osler deploy init --live -- --origin <url> [cloudflare-init flags]");
    return delegate({ label: "deploy init", cmd: process.execPath, args: ["scripts/cloudflare-init.js", ...opts.passthrough], dry: isDry(opts) });
  }
  throw new UsageError("usage: osler deploy check|pages|worker|init");
}

function dbName(opts) {
  return optStr(opts, "db") || (flag(opts, "exams") ? "osler-exams" : "osler-cloud");
}

function requireConfirm(opts, expected, what) {
  if (optStr(opts, "confirm") !== expected) {
    throw new RefusedError(`${what} requires --confirm ${expected} (repeat the exact target). Nothing was changed.`);
  }
}

function cmdMigrate(opts) {
  const [sub] = opts._;
  if (!["list", "apply"].includes(sub)) throw new UsageError("usage: osler migrate list|apply [--db <name>] [--exams] [--local|--remote]");
  const db = dbName(opts);
  const remote = flag(opts, "remote");
  if (remote && flag(opts, "local")) throw new UsageError("pass only one of --local / --remote");
  const args = ["--no-install", "wrangler", "d1", "migrations", sub, db, remote ? "--remote" : "--local"];
  if (sub === "list") {
    return delegate({ label: `migrate list ${db}`, cmd: NPX, args, cwd: WORKER, dry: flag(opts, "dry-run") });
  }
  const dry = isDry(opts);
  if (!dry && remote) requireConfirm(opts, db, `remote migration apply on ${db}`);
  return delegate({
    label: `migrate apply ${db} (${remote ? "remote" : "local"})`, cmd: NPX, args, cwd: WORKER, dry,
    note: remote ? "remote apply also needs --confirm " + db : undefined,
  });
}

async function cmdContent(opts) {
  const [sub] = opts._;
  if (sub === "manifests") {
    return delegate({ label: "content manifests", cmd: process.execPath, args: ["scripts/generate-content-manifests.js"], dry: isDry(opts) });
  }
  if (sub === "upload") {
    const args = ["scripts/upload-content-to-r2.js"];
    if (flag(opts, "local")) args.push("--local");
    else args.push(apiBase(opts, true));
    return delegate({
      label: "content upload", cmd: process.execPath, args, dry: isDry(opts),
      keepEnv: ["OSLER_ADMIN_USER", "OSLER_ADMIN_PASS"],
      note: flag(opts, "local") ? undefined : "credentials come from OSLER_ADMIN_USER / OSLER_ADMIN_PASS",
    });
  }
  if (sub === "dry-run") {
    const keys = asList(opts.key).filter((k) => typeof k === "string");
    const { base, data } = await api(opts, "POST", "/v1/admin/content/pipeline/dry-run", keys.length ? { keys } : {});
    emit({ ok: true, url: base, ...data }, [`content dry-run on ${base}:`, JSON.stringify(data, null, 2)]);
    return EXIT.ok;
  }
  if (sub === "publish") {
    const keys = asList(opts.key).filter((k) => typeof k === "string");
    if (!keys.length) throw new UsageError("content publish needs at least one --key <staged-key> (run `osler content dry-run` first)");
    if (isDry(opts)) {
      emit(
        { ok: true, dryRun: true, operation: "content publish", url: apiBase(opts), keys },
        [`dry-run: would publish ${keys.length} staged key(s) to ${apiBase(opts)}:`, ...keys.map((k) => `  ${k}`), "  add --live to publish. Nothing was changed."],
      );
      return EXIT.ok;
    }
    const { base, data } = await api(opts, "POST", "/v1/admin/content/publish-batch", { keys });
    emit({ ok: true, url: base, ...data }, [`published batch ${data.batchId ?? "?"} on ${base}:`, JSON.stringify(data, null, 2)]);
    return data.failed ? EXIT.refused : EXIT.ok;
  }
  if (sub === "batches") {
    const { base, data } = await api(opts, "GET", "/v1/admin/content/batches");
    emit({ ok: true, url: base, ...data }, [`content batches on ${base}:`, JSON.stringify(data, null, 2)]);
    return EXIT.ok;
  }
  if (sub === "undo") {
    const batch = requireOpt(opts, "batch", "usage: osler content undo --batch <id> --live");
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(batch)) throw new UsageError(`--batch is not a batch id: ${batch}`);
    if (isDry(opts)) {
      emit(
        { ok: true, dryRun: true, operation: "content undo", url: apiBase(opts), batch },
        [`dry-run: would undo batch ${batch} on ${apiBase(opts)}. Add --live to do it. Nothing was changed.`],
      );
      return EXIT.ok;
    }
    const { base, data } = await api(opts, "POST", `/v1/admin/content/batches/${batch}/undo`, {});
    emit({ ok: true, url: base, ...data }, [`undo batch ${batch} on ${base}:`, JSON.stringify(data, null, 2)]);
    return EXIT.ok;
  }
  throw new UsageError("usage: osler content manifests|upload|dry-run|publish|batches|undo");
}

async function cmdBackup(opts) {
  const [sub] = opts._;
  if (sub === "d1") {
    const output = requireOpt(opts, "output", "usage: osler backup d1 --output <dir> [--live]");
    const db = dbName(opts);
    const remote = flag(opts, "remote");
    const args = ["scripts/d1-logical-backup.mjs", "backup", "--database", db, "--output", output, remote ? "--remote" : "--local"];
    if (flag(opts, "exams")) args.push("--migrations", "cloudflare/worker/migrations-exams");
    const account = optStr(opts, "account-name");
    if (account) args.push("--account-name", account);
    const dry = isDry(opts);
    if (!dry && remote) requireConfirm(opts, db, `remote D1 backup of ${db}`);
    return delegate({ label: `backup d1 ${db}`, cmd: process.execPath, args, dry, note: remote ? "the script will also ask for typed confirmation" : undefined });
  }
  if (sub === "rehearsal") {
    const args = ["cloudflare/worker/scripts/restore-rehearsal.mjs"];
    if (flag(opts, "all")) args.push("--all");
    if (flag(opts, "keep")) args.push("--keep");
    return delegate({ label: "backup rehearsal", cmd: process.execPath, args, dry: isDry(opts) });
  }
  if (sub === "status") {
    const { base, data } = await api(opts, "GET", "/v1/admin/instance/content-backup");
    emit({ ok: true, url: base, ...data }, [`content backup status on ${base}:`, JSON.stringify(data, null, 2)]);
    return data.binding === false ? EXIT.refused : EXIT.ok;
  }
  if (sub === "verify") {
    const run = requireOpt(opts, "run", "usage: osler backup verify --run <runId>");
    let cursor = null;
    // Verify is paged like the copy: follow nextCursor until done and
    // aggregate every page — a clean last page must not hide a bad first one.
    const total = { checked: 0, hashed: 0, sizeChecked: 0, missing: [], mismatched: [], complete: false, done: false };
    for (let page = 0; page < 1000; page += 1) {
      const { data } = await api(opts, "POST", "/v1/admin/instance/content-backup", { action: "verify", runId: run, cursor });
      total.checked += data.checked ?? 0;
      total.hashed += data.hashed ?? 0;
      total.sizeChecked += data.sizeChecked ?? 0;
      total.missing.push(...(data.missing ?? []));
      total.mismatched.push(...(data.mismatched ?? []));
      total.complete = Boolean(data.complete);
      total.done = Boolean(data.done);
      if (data.done || !data.nextCursor) break;
      if (data.nextCursor === cursor) throw new RefusedError(`backup verify ${run} stalled: no new cursor`);
      cursor = data.nextCursor;
    }
    const ok = total.done && total.complete && !total.missing.length && !total.mismatched.length;
    emit({ ok, run, ...total }, [`backup verify ${run}: ${ok ? "ok" : "FAIL"}`, JSON.stringify(total, null, 2)]);
    return ok ? EXIT.ok : EXIT.refused;
  }
  if (sub === "content") {
    if (isDry(opts)) {
      emit(
        { ok: true, dryRun: true, operation: "backup content", url: apiBase(opts) },
        [`dry-run: would start a content backup on ${apiBase(opts)} and copy chunk by chunk until done. Add --live to do it. Nothing was changed.`],
      );
      return EXIT.ok;
    }
    const started = await api(opts, "POST", "/v1/admin/instance/content-backup", { action: "start" });
    const runId = started.data.runId;
    let cursor = started.data.cursor ?? null;
    let last = started.data;
    for (let chunk = 0; chunk < 10000; chunk += 1) {
      const { data } = await api(opts, "POST", "/v1/admin/instance/content-backup", { action: "chunk", runId, cursor });
      last = data;
      if (!JSON_MODE) console.log(`  chunk: ${data.objects ?? "?"} object(s) copied so far${data.done ? " — done" : ""}`);
      if (data.done) break;
      if (!data.cursor || data.cursor === cursor) throw new RefusedError(`content backup ${runId} stalled: chunk returned no new cursor`);
      cursor = data.cursor;
    }
    emit(
      { ok: Boolean(last.done), url: started.base, runId, objects: last.objects, totalBytes: last.totalBytes, next: `osler backup verify --run ${runId}` },
      [`content backup ${runId} ${last.done ? "complete" : "INCOMPLETE"}: ${last.objects ?? "?"} object(s). Verify it: osler backup verify --run ${runId}`],
    );
    return last.done ? EXIT.ok : EXIT.refused;
  }
  throw new UsageError("usage: osler backup d1|content|status|verify|rehearsal");
}

async function cmdRestore(opts) {
  const [sub] = opts._;
  if (sub === "d1") {
    const backup = requireOpt(opts, "backup", "usage: osler restore d1 --backup <dir> [--live]");
    const db = dbName(opts);
    if (flag(opts, "remote")) throw new RefusedError("restore d1 is local-only by design; the underlying script refuses remote restores. Rehearse locally, then follow docs/instance-backup-and-restore.md for a hosted restore.");
    const args = ["scripts/d1-logical-backup.mjs", "restore", "--database", db, "--backup", backup, "--local"];
    if (flag(opts, "exams")) args.push("--migrations", "cloudflare/worker/migrations-exams");
    if (flag(opts, "no-verify")) args.push("--no-verify");
    return delegate({ label: `restore d1 into ${db} (local)`, cmd: process.execPath, args, dry: isDry(opts) });
  }
  if (sub === "content") {
    const run = requireOpt(opts, "run", "usage: osler restore content --run <runId>");
    const dry = isDry(opts);
    if (!dry) requireConfirm(opts, run, `content restore of run ${run}`);
    // Both the dry run and the restore are paged (20 objects a page):
    // follow nextCursor to the end and aggregate, or the report would
    // describe only the first page of the bucket.
    let cursor = null;
    let base = apiBase(opts);
    const total = { restored: 0, wouldRestore: 0, skipped: 0, corrupted: [], done: false, total: null };
    for (let page = 0; page < 10000; page += 1) {
      const result = await api(opts, "POST", "/v1/admin/instance/content-backup", {
        action: dry ? "restore-dry-run" : "restore", runId: run, cursor,
      });
      base = result.base;
      const { data } = result;
      total.restored += data.restored ?? 0;
      total.wouldRestore += data.wouldRestore?.length ?? 0;
      total.skipped += data.skipped ?? 0;
      total.corrupted.push(...(data.corrupted ?? []));
      total.done = Boolean(data.done);
      total.total = data.total ?? total.total;
      if (data.done || !data.nextCursor) break;
      if (data.nextCursor === cursor) throw new RefusedError(`content restore ${run} stalled: no new cursor`);
      cursor = data.nextCursor;
    }
    if (dry) {
      emit(
        { ok: total.done && !total.corrupted.length, dryRun: true, url: base, run, ...total, next: `osler restore content --run ${run} --live --confirm ${run}` },
        [`restore content dry-run for ${run} on ${base} (nothing written):`, JSON.stringify(total, null, 2), `To write it: osler restore content --run ${run} --live --confirm ${run}`],
      );
      return total.done && !total.corrupted.length ? EXIT.ok : EXIT.refused;
    }
    const ok = total.done && !total.corrupted.length;
    emit({ ok, run, ...total }, [`content restore ${run}: ${ok ? "complete" : "INCOMPLETE"}`, JSON.stringify(total, null, 2)]);
    return ok ? EXIT.ok : EXIT.refused;
  }
  throw new UsageError("usage: osler restore d1|content");
}

/* ── entry ───────────────────────────────────────────────────────────────── */

const COMMANDS = {
  ops: cmdOps,
  setup: cmdSetup,
  local: cmdLocal,
  verify: cmdVerify,
  health: cmdHealth,
  deploy: cmdDeploy,
  migrate: cmdMigrate,
  content: cmdContent,
  backup: cmdBackup,
  restore: cmdRestore,
};

async function main(argv) {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h" || command === "help") {
    console.log(HELP[""]);
    return EXIT.ok;
  }
  if (!COMMANDS[command]) {
    console.error(`osler: unknown command "${command}". Run \`osler --help\` or \`osler ops\`.`);
    return EXIT.usage;
  }
  // JSON mode is decided before parsing: a parse refusal (a repeated
  // option) must still answer in the shape the agent asked for.
  JSON_MODE = rest.includes("--json") || rest.includes("--json=true");
  try {
    const opts = parseArgs(rest);
    JSON_MODE = flag(opts, "json");
    if (opts.help) {
      console.log(HELP[command]);
      return EXIT.ok;
    }
    const code = await COMMANDS[command](opts);
    flushJson();
    return code;
  } catch (error) {
    const code = error instanceof UsageError ? EXIT.usage : EXIT.refused;
    if (JSON_MODE) console.log(JSON.stringify({ ok: false, error: error.message, exitCode: code }, null, 2));
    else console.error(`osler: ${error.message}`);
    if (error instanceof UsageError && !JSON_MODE) console.error(`Run \`osler ${command} --help\` for usage and examples.`);
    return code;
  }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  process.exitCode = await main(process.argv.slice(2));
}
