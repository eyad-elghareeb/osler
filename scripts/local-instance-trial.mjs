#!/usr/bin/env node
/**
 * Local instance trial — `npm run trial:local-instance`.
 *
 * The disposable-instance trial, run entirely on this machine: no Cloudflare
 * account, no deploy, no remote database, nothing near a real instance. It
 * drives the real `wrangler` CLI and a real `wrangler dev` server over HTTP,
 * which is the half the in-process suites cannot prove (shipped
 * `wrangler.toml` parsing, local D1/R2/Durable Object persistence under
 * `--persist-to`, `.dev.vars`, the migration CLI itself).
 *
 * What runs, in order:
 *
 * 1. **Fresh instance from zero.** Core + exams migrations applied with the
 *    shipped config to an empty local D1 pair; the sync, telemetry and
 *    cohort-native fresh chains applied to their own empty local databases.
 * 2. **Smoke over HTTP.** Health, register/login/me, sync push/pull/head,
 *    realtime ticket, admin login/stats/users/cohorts, instance config,
 *    content create/publish/read/manifest, the hourly cron trigger and the
 *    qid search it feeds, an exam created, listed, started and submitted,
 *    question-bank listing, a second cohort (2027) with its own student
 *    and its own pack at the same target path as the default cohort's —
 *    same relative keys, different bytes, qid search scoped per cohort —
 *    a third pack in the shared instance-wide tree at that same path,
 *    and a cohort reassignment.
 * 3. **Restart persistence.** The dev server stops and starts again on the
 *    same `--persist-to` directory; the account and the published pack are
 *    still there.
 * 4. **Upgrade in place.** A second instance built only to core 0018 +
 *    exams 0002 (pre-cohort), seeded with a legacy admin, student and sync
 *    document, then migrated to head with the shipped config and served:
 *    the legacy student still logs in and still reads their sync data.
 *    Then the upgrade a real instance actually faces: a third instance
 *    built to core 0023 + exams 0004 — the exact schema `main` ships —
 *    seeded with cohort-era data (a student in a named cohort, a sync
 *    document, an audit row, a scheduled exam with a submitted attempt),
 *    migrated to head and served: login, cohort, sync, exam and attempt
 *    all survive.
 * 5. **Side workers and wiring.** The email relay and the AI worker run
 *    locally on their shipped configs: relay auth refuses anonymous sends
 *    and admits the shared token as far as validation (no Gmail credentials
 *    exist here, so no SMTP is ever attempted); the AI worker refuses a
 *    missing token and a contract mismatch, serves its catalogues, stores
 *    an instance provider key encrypted in the instance database without
 *    ever returning it, and refuses a student-funded chat rather than
 *    borrowing the instance key. Then all three workers run in one local
 *    multi-worker dev session with the service bindings an instance would
 *    uncomment, and the main worker reports both side workers reachable
 *    through its admin routes. The native Instance Manager's own health
 *    code (`osler-core`) is pointed at the same local instance when cargo
 *    is available.
 * 6. **Backup and restore.** The populated fresh instance first takes a
 *    content backup run per cohort — default, 2027 and the shared tree —
 *    through the shipped admin route (the documented `CONTENT_BACKUP`
 *    binding added to the shipped config, chunked at a page size of two;
 *    all runs are taken before any is verified, so a run overwriting
 *    another's objects in the one backup bucket would fail verification,
 *    and verifying or restoring one cohort's run on another cohort is
 *    refused). Before any run exists the listing warns for every cohort
 *    with no complete run, shared included, and a mistyped cohort name
 *    (2029) completes config-only while being named as unknown at start
 *    and in the listing. The 2027 manifest is then backdated past the
 *    seven-day cadence in the local backup bucket: the listing warns
 *    `cohort_backup_stale` for that cohort alone, the all-cohorts plan
 *    names only it (never the mistyped cohort), and walking the plan
 *    sequentially — start, chunk, verify on the named cohort path —
 *    clears both. Then the instance is backed up
 *    with the shipped
 *    logical-backup script (`--local --persist-to`), restored into a new
 *    local state directory, and served: account, sync record and exam
 *    come back, the AI instance key survives (its table is
 *    runtime-created, not migrated), and the instance config, pack body
 *    and qid search are absent — D1 backup carries no R2 objects, which
 *    is the explicit limit this section pins down. Then the backup
 *    bucket's objects are carried to the restored state directory (the
 *    local stand-in for the backup bucket surviving the loss; no
 *    `CONTENT` object is carried), a restore dry run writes nothing, the
 *    real restore runs chunked per cohort — restoring the default cohort
 *    leaves the 2027 and shared trees absent until their own runs are
 *    restored — and the config, all three pack bodies, manifest and both
 *    batch qid searches answer again on the restored instance, each
 *    cohort's bytes its own.
 *
 * Everything lives in one temp directory, deleted on success (`--keep`
 * keeps it and prints the path). The only files touched in the tree are
 * the three workers' `.dev.vars` (gitignored), restored byte-for-byte
 * after.
 *
 * What this cannot prove is listed in docs/local-instance-trial.md — real
 * D1/R2 quotas and latency, DNS/TLS, Google/Turnstile/email on a real
 * domain, edge asset behaviour, and load.
 */
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pbkdf2Sync, randomBytes } from "node:crypto";

const CLAIM = "runs: a fresh local instance, a pre-cohort upgrade, an upgrade from the schema main ships, the email/AI side workers wired to it, and a multi-cohort D1 plus R2 content backup/restore (a run per cohort, the shared tree included, with warnings for a cohort nobody ran, for a mistyped cohort name and for a cohort past the weekly cadence, and the all-cohorts plan walked to clear it), through the real wrangler CLI and dev servers over HTTP";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WORKER = join(ROOT, "cloudflare", "worker");
const EMAIL_WORKER = join(ROOT, "cloudflare", "email-worker");
const AI_WORKER = join(ROOT, "cloudflare", "ai-worker");
const WRANGLER = join(WORKER, "node_modules", ".bin", "wrangler");
const KEEP = process.argv.includes("--keep");
const ORIGIN = "http://localhost:3000";
const ADMIN = { username: "trial_admin", password: "TrialAdmin#2026" };
const STUDENT = { username: "trial_student", password: "TrialStudent#2026" };
const STUDENT_2027 = { username: "trial_student_2027", password: "TrialStudent2027#2026" };
const LEGACY = { username: "legacy_student", password: "LegacyStudent#2026" };
const MAIN_STUDENT = { username: "main_student", password: "MainStudent#2026" };

if (!existsSync(WRANGLER)) {
  console.error(`wrangler not found at ${WRANGLER} — run npm install in cloudflare/worker first.`);
  process.exit(2);
}

const checks = [];
function check(name, ok, detail = "") {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "  ok  " : " FAIL "} ${name}${detail ? ` — ${detail}` : ""}`);
  return Boolean(ok);
}

// Local only means local: strip proxy variables so wrangler never routes
// its own housekeeping fetches off this machine (and never waits on them).
const env = { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "true" };
for (const key of Object.keys(env)) if (/_proxy$/i.test(key)) delete env[key];

function wrangler(args, { timeoutMs = 900_000 } = {}) {
  const res = spawnSync(WRANGLER, args, { cwd: WORKER, env, encoding: "utf8", timeout: timeoutMs });
  const out = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
  if (res.status !== 0) {
    throw new Error(`wrangler ${args.join(" ")} exited ${res.status}:\n${out.slice(-3000)}`);
  }
  return out;
}

function migrationCount(dir) {
  return readdirSync(join(WORKER, dir)).filter((f) => f.endsWith(".sql")).length;
}

function appliedCount(output) {
  // Wrangler prints a ✅ per statement in some modes and per migration in
  // others; the migration filenames it names are the stable count.
  const done = new Set();
  for (const line of output.split("\n")) {
    if (!line.includes("✅")) continue;
    for (const name of line.match(/\d{4}_[a-z0-9_]+\.sql/g) ?? []) done.add(name);
  }
  return done.size;
}

function b64url(buf) {
  return buf.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function userInsert({ username, password, role }) {
  const salt = randomBytes(16);
  const hash = pbkdf2Sync(password, salt, 100_000, 32, "sha256");
  const now = Date.now();
  return `INSERT INTO users (id, username, display_name, password_hash, password_salt, role, has_password, created_at, updated_at) VALUES ('${crypto.randomUUID()}', '${username}', '${username}', '${b64url(hash)}', '${b64url(salt)}', '${role}', 1, ${now}, ${now});`;
}

function d1Execute(db, persist, sql, config) {
  const args = ["d1", "execute", db, "--local", "--persist-to", persist, "--command", sql];
  if (config) args.push("--config", config);
  return wrangler(args);
}

async function startDev(persist, port, { cwd = WORKER, configs = [], healthPath = "/v1/health", healthHeaders = {} } = {}) {
  const child = spawn(
    WRANGLER,
    [
      "dev", "--local", "--persist-to", persist, "--port", String(port), "--ip", "127.0.0.1",
      ...configs.flatMap((config) => ["--config", config]),
    ],
    { cwd, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let log = "";
  child.stdout.on("data", (d) => { log += d; });
  child.stderr.on("data", (d) => { log += d; });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 600_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`wrangler dev exited ${child.exitCode}:\n${logTail(log)}`);
    try {
      const res = await fetch(`${base}${healthPath}`, { headers: healthHeaders, signal: AbortSignal.timeout(3000) });
      if (res.ok) return { child, base, log: () => log };
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  child.kill("SIGKILL");
  throw new Error(`wrangler dev did not answer ${healthPath} in 600s:\n${logTail(log)}`);
}

// The tail of a dev log is health-poll spam; the reason a worker failed to
// start is in the error lines above it.
function logTail(log) {
  const errors = log.split("\n").filter((line) => /error|✘|not connected/i.test(line)).slice(-10);
  return [...errors, "…", ...log.split("\n").slice(-15)].join("\n").slice(-3000);
}

async function stopDev(dev) {
  if (!dev || dev.child.exitCode !== null) return;
  dev.child.kill("SIGTERM");
  const deadline = Date.now() + 15_000;
  while (dev.child.exitCode === null && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
  }
  if (dev.child.exitCode === null) dev.child.kill("SIGKILL");
}

async function call(base, method, path, { body, token, headers = {} } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      origin: ORIGIN,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(180_000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* pack bodies and refusals */ }
  return { status: res.status, text, json };
}

function freePort() {
  return 18000 + Math.floor(Math.random() * 4000);
}

const tmp = mkdtempSync(join(tmpdir(), "osler-local-trial-"));
// Every worker's .dev.vars is written for the trial and restored
// byte-for-byte afterwards, whatever was there before.
const devVarsFiles = [WORKER, EMAIL_WORKER, AI_WORKER].map((dir) => {
  const path = join(dir, ".dev.vars");
  return { path, before: existsSync(path) ? readFileSync(path) : null };
});
let dev = null;
const sideDevs = [];
const tempFiles = [];

// Shared secrets for the side workers, generated here and dead with the
// scratch directory. The email relay deliberately gets no Gmail
// credentials: nothing in this trial may attempt a real SMTP connection.
const EMAIL_TOKEN = b64url(randomBytes(32));
const AI_TOKEN = b64url(randomBytes(32));
const emailPort = freePort();

try {
  writeFileSync(join(WORKER, ".dev.vars"), [
    `JWT_SECRET=${b64url(randomBytes(48))}`,
    `EMAIL_WORKER_URL=http://127.0.0.1:${emailPort}`,
    `EMAIL_WORKER_TOKEN=${EMAIL_TOKEN}`,
    `AI_WORKER_TOKEN=${AI_TOKEN}`,
    "",
  ].join("\n"));
  writeFileSync(join(EMAIL_WORKER, ".dev.vars"), `EMAIL_TOKEN=${EMAIL_TOKEN}\n`);
  writeFileSync(join(AI_WORKER, ".dev.vars"), [
    `AI_WORKER_TOKEN=${AI_TOKEN}`,
    `AI_KEY_ENCRYPTION_KEY=${b64url(randomBytes(32))}`,
    "",
  ].join("\n"));
  console.log(`local instance trial — scratch ${tmp}\n`);

  // ── 1. Fresh instance: every migration chain from zero ──────────────────
  console.log("fresh instance (shipped wrangler.toml, empty local D1/R2):");
  const fresh = join(tmp, "fresh");
  const coreOut = wrangler(["d1", "migrations", "apply", "osler-cloud", "--local", "--persist-to", fresh]);
  check("core migrations apply from zero", appliedCount(coreOut) === migrationCount("migrations"),
    `${appliedCount(coreOut)}/${migrationCount("migrations")}`);
  const examsOut = wrangler(["d1", "migrations", "apply", "osler-exams", "--local", "--persist-to", fresh]);
  check("exams migrations apply from zero", appliedCount(examsOut) === migrationCount("migrations-exams"),
    `${appliedCount(examsOut)}/${migrationCount("migrations-exams")}`);

  // The optional chains have no binding in the shipped config (shards and
  // telemetry are opt-in; the fresh baseline is for a new instance shape),
  // so they get a generated config pointing at the real directories.
  const extraConfig = join(tmp, "wrangler-extra.toml");
  writeFileSync(extraConfig, [
    'name = "osler-local-trial-extra"',
    `main = "${join(WORKER, "src", "index.ts")}"`,
    'compatibility_date = "2026-07-23"',
    'compatibility_flags = ["nodejs_compat"]',
    "",
    ...[
      ["DB_SYNC_1", "osler-sync-1", "migrations-sync"],
      ["DB_TELEMETRY", "osler-telemetry", "migrations-telemetry"],
      ["DB_FRESH", "osler-fresh", "migrations-fresh"],
    ].flatMap(([binding, name, dir]) => [
      "[[d1_databases]]",
      `binding = "${binding}"`,
      `database_name = "${name}"`,
      `migrations_dir = "${join(WORKER, dir)}"`,
      "",
    ]),
  ].join("\n"));
  for (const [db, dir] of [["osler-sync-1", "migrations-sync"], ["osler-telemetry", "migrations-telemetry"], ["osler-fresh", "migrations-fresh"]]) {
    const out = wrangler(["d1", "migrations", "apply", db, "--local", "--persist-to", fresh, "--config", extraConfig]);
    check(`${dir} applies from zero`, appliedCount(out) === migrationCount(dir),
      `${appliedCount(out)}/${migrationCount(dir)}`);
  }

  // The documented bootstrap path, not a hand-written insert: seed-admin
  // must produce an admin who can actually sign in on a fresh instance.
  const seed = spawnSync(process.execPath,
    [join(WORKER, "seed-admin.ts"), ADMIN.username, ADMIN.password, "--persist-to", fresh],
    { cwd: WORKER, env, encoding: "utf8", timeout: 900_000 });
  check("seed-admin seeds the first admin", seed.status === 0,
    seed.status === 0 ? "" : `${seed.stdout ?? ""}\n${seed.stderr ?? ""}`.slice(-400));

  // ── 2. Smoke over HTTP ──────────────────────────────────────────────────
  console.log("\nsmoke (wrangler dev, real HTTP):");
  dev = await startDev(fresh, freePort());
  const base = dev.base;

  const health = await call(base, "GET", "/v1/health");
  check("GET /v1/health", health.status === 200 && health.json?.ok === true, health.text.slice(0, 120));

  const registered = await call(base, "POST", "/v1/auth/register", {
    body: { username: STUDENT.username, password: STUDENT.password, displayName: "Trial Student" },
  });
  check("register student", registered.status === 201 && Boolean(registered.json?.token), `status ${registered.status}`);
  const studentId = registered.json?.user?.id;

  const login = await call(base, "POST", "/v1/auth/login", {
    body: { identifier: STUDENT.username, password: STUDENT.password },
  });
  check("login student", login.status === 200 && Boolean(login.json?.token), `status ${login.status}`);
  const student = login.json?.token;

  const me = await call(base, "GET", "/v1/auth/me", { token: student });
  check("GET /v1/auth/me", me.status === 200 && me.json?.user?.username === STUDENT.username, `status ${me.status}`);

  const stamp = Date.now();
  const pushed = await call(base, "PUT", "/v1/sync", {
    token: student,
    body: { qbank: { records: { "trial-q1": { timestamp: stamp, correct: 1, total: 1 } } } },
  });
  check("sync push", pushed.status === 200 && pushed.json?.qbank?.updatedAt > 0, `status ${pushed.status}`);
  const pulled = await call(base, "GET", "/v1/sync", { token: student });
  check("sync pull returns the record", pulled.status === 200 && pulled.json?.qbank?.records?.["trial-q1"]?.correct === 1,
    `status ${pulled.status}`);
  const head = await call(base, "GET", "/v1/sync?head=true", { token: student });
  check("sync head counts the record", head.status === 200 && head.json?.counts?.qbank >= 1, `status ${head.status}`);

  const ticket = await call(base, "POST", "/v1/realtime/ticket", { token: student, body: {} });
  check("realtime ticket (Durable Object binding live)", ticket.status === 200 && Boolean(ticket.json?.ticket ?? ticket.json?.token),
    `status ${ticket.status}`);

  const adminLogin = await call(base, "POST", "/v1/auth/login", {
    body: { identifier: ADMIN.username, password: ADMIN.password },
  });
  check("login seeded admin", adminLogin.status === 200 && adminLogin.json?.user?.role === "admin", `status ${adminLogin.status} ${adminLogin.text.slice(0, 160)}`);
  const admin = adminLogin.json?.token;

  for (const path of ["/v1/admin/stats", "/v1/admin/users", "/v1/admin/cohorts", "/v1/admin/health", "/v1/admin/exams", "/v1/admin/question-banks"]) {
    const res = await call(base, "GET", path, { token: admin });
    check(`GET ${path}`, res.status === 200, `status ${res.status} ${res.text.slice(0, 100)}`);
  }
  const forbidden = await call(base, "GET", "/v1/admin/stats", { token: student });
  check("student is refused admin stats", forbidden.status === 403, `status ${forbidden.status}`);

  const configPut = await call(base, "PUT", "/v1/admin/config", {
    token: admin,
    body: {
      site: { name: "Osler Local Trial" },
      engines: { exam: { enabled: true } },
      worker: { access: { mode: "open" }, cohorts: { default: "default", hosts: {} }, origins: [ORIGIN] },
    },
  });
  check("PUT /v1/admin/config enables exams", configPut.status === 200, `status ${configPut.status} ${configPut.text.slice(0, 120)}`);
  const publicConfig = await call(base, "GET", "/v1/config");
  check("GET /v1/config serves the instance config", publicConfig.status === 200 && publicConfig.text.includes("Osler Local Trial"),
    `status ${publicConfig.status}`);

  // Content: create a quiz pack in the default cohort, publish, read it back
  // as the student, and find its qid through search after the hourly cron.
  const pack = JSON.stringify({
    title: "Cardiology trial",
    questions: [{ id: "q-cardio-1", qid: "1042", question: "Trial stem?", options: ["A", "B"], correct: 0 }],
  });
  const created = await call(base, "POST", "/c/default/v1/admin/content", {
    token: admin,
    body: { contentType: "quiz", title: "Cardiology trial", targetPath: "cardiology", content: pack },
  });
  check("create content pack", created.status === 201 && Boolean(created.json?.id), `status ${created.status} ${created.text.slice(0, 120)}`);
  const published = await call(base, "POST", `/c/default/v1/admin/content/${created.json?.id}/publish`, {
    token: admin, body: { targetPath: "cardiology" },
  });
  check("publish content pack", published.status === 200 && published.json?.status === "published",
    `status ${published.status} ${published.text.slice(0, 120)}`);
  const read = await call(base, "GET", "/v1/content/qbank/cardiology/questions.json", { token: student });
  check("student reads published pack", read.status === 200 && read.text.includes("q-cardio-1"), `status ${read.status}`);
  const manifest = await call(base, "GET", "/v1/content-manifests/qbank/manifest.json", { token: student });
  check("student reads qbank manifest", manifest.status === 200 && manifest.text.includes("cardiology"), `status ${manifest.status}`);

  const cron = await fetch(`${base}/cdn-cgi/local/scheduled?cron=${encodeURIComponent("0 * * * *")}`, {
    signal: AbortSignal.timeout(300_000),
  });
  check("hourly cron trigger runs", cron.ok, `status ${cron.status}`);
  const search = await call(base, "GET", "/v1/search?q=1042", { token: student });
  check("qid 1042 resolves through search after cron",
    search.status === 200 && (search.json?.items ?? []).some((i) => i.qid === "1042"),
    `status ${search.status} ${search.text.slice(0, 160)}`);

  // Exams: author a pack, schedule, list as student, start, submit.
  const examPack = JSON.stringify({
    title: "Trial exam",
    questions: [{ id: "eq1", type: "mcq", question: "Pick one", options: ["A", "B"], correct: 0 }],
  });
  const examContent = await call(base, "POST", "/v1/admin/content", {
    token: admin,
    body: { contentType: "exam", title: "Trial exam", content: examPack },
  });
  check("create exam pack", examContent.status === 201 && Boolean(examContent.json?.id),
    `status ${examContent.status} ${examContent.text.slice(0, 120)}`);
  const exam = await call(base, "POST", "/v1/admin/exams", {
    token: admin,
    body: { contentId: examContent.json?.id, title: "Trial exam", durationMinutes: 30, attemptsPolicy: "single", releasePolicy: "immediate" },
  });
  check("schedule exam", exam.status === 201 && Boolean(exam.json?.exam?.id),
    `status ${exam.status} ${exam.text.slice(0, 160)}`);
  const examId = exam.json?.exam?.id;
  const examList = await call(base, "GET", "/v1/exams", { token: student });
  check("student lists the exam", examList.status === 200 && examList.text.includes(examId ?? "∅"),
    `status ${examList.status} ${examList.text.slice(0, 160)}`);
  const started = await call(base, "POST", `/v1/exams/${examId}/start`, { token: student, body: {} });
  const attemptId = started.json?.attempt?.id ?? started.json?.attemptId ?? started.json?.id;
  check("student starts an attempt", (started.status === 200 || started.status === 201) && Boolean(attemptId),
    `status ${started.status} ${started.text.slice(0, 200)}`);
  check("attempt payload hides the answer key", !started.text.includes('"correct"'), "");
  const submitted = await call(base, "POST", `/v1/exams/${examId}/attempts/${attemptId}/submit`, {
    token: student, body: { answers: { eq1: 0 } },
  });
  check("student submits the attempt", submitted.status === 200,
    `status ${submitted.status} ${submitted.text.slice(0, 200)}`);

  const banks = await call(base, "GET", "/v1/question-banks", { token: student });
  check("student lists question banks", banks.status === 200, `status ${banks.status} ${banks.text.slice(0, 120)}`);

  // A second cohort with its own student and its own pack at the SAME
  // target path as the default cohort's. Same relative keys, different
  // bytes, in both the content bucket and — the part that used to break —
  // the backup bucket: every cohort has a qbank manifest and a qid index
  // at the same unprefixed key, so a backup run per cohort is only a
  // backup of the instance if the runs cannot overwrite each other.
  const registered2027 = await call(base, "POST", "/v1/auth/register", {
    body: { username: STUDENT_2027.username, password: STUDENT_2027.password, displayName: "Trial Student 2027" },
  });
  check("register 2027 student", registered2027.status === 201 && Boolean(registered2027.json?.user?.id),
    `status ${registered2027.status}`);
  const moved2027 = await call(base, "PATCH", `/v1/admin/users/${registered2027.json?.user?.id}`, {
    token: admin, body: { cohortId: "2027" },
  });
  check("admin moves the second student to cohort 2027", moved2027.status === 200,
    `status ${moved2027.status} ${moved2027.text.slice(0, 120)}`);
  const login2027 = await call(base, "POST", "/v1/auth/login", {
    body: { identifier: STUDENT_2027.username, password: STUDENT_2027.password },
  });
  const student2027 = login2027.json?.token;
  check("2027 student logs in", login2027.status === 200 && Boolean(student2027), `status ${login2027.status}`);

  const pack2027 = JSON.stringify({
    title: "Neurology trial 2027",
    questions: [{ id: "q-neuro-1", qid: "2042", question: "Trial stem 2027?", options: ["A", "B"], correct: 0 }],
  });
  const created2027 = await call(base, "POST", "/c/2027/v1/admin/content", {
    token: admin,
    body: { contentType: "quiz", title: "Neurology trial 2027", targetPath: "cardiology", content: pack2027 },
  });
  check("create content pack in cohort 2027 at the same path as default",
    created2027.status === 201 && Boolean(created2027.json?.id),
    `status ${created2027.status} ${created2027.text.slice(0, 120)}`);
  const published2027 = await call(base, "POST", `/c/2027/v1/admin/content/${created2027.json?.id}/publish`, {
    token: admin, body: { targetPath: "cardiology" },
  });
  check("publish cohort 2027 pack", published2027.status === 200 && published2027.json?.status === "published",
    `status ${published2027.status} ${published2027.text.slice(0, 120)}`);
  const read2027 = await call(base, "GET", "/v1/content/qbank/cardiology/questions.json", { token: student2027 });
  check("2027 student reads the 2027 pack, not the default one",
    read2027.status === 200 && read2027.text.includes("q-neuro-1") && !read2027.text.includes("q-cardio-1"),
    `status ${read2027.status}`);
  const rereadDefault = await call(base, "GET", "/v1/content/qbank/cardiology/questions.json", { token: student });
  check("default pack unchanged by the 2027 publish at the same path",
    rereadDefault.status === 200 && rereadDefault.text.includes("q-cardio-1") && !rereadDefault.text.includes("q-neuro-1"),
    `status ${rereadDefault.status}`);
  const cross2027 = await call(base, "GET", "/c/default/v1/content/qbank/cardiology/questions.json", { token: student2027 });
  check("2027 student naming the default cohort is refused", cross2027.status === 403, `status ${cross2027.status}`);

  const cron2027 = await fetch(`${base}/cdn-cgi/local/scheduled?cron=${encodeURIComponent("0 * * * *")}`, {
    signal: AbortSignal.timeout(300_000),
  });
  check("hourly cron trigger runs for the second cohort", cron2027.ok, `status ${cron2027.status}`);
  const search2027 = await call(base, "GET", "/v1/search?q=2042", { token: student2027 });
  check("qid 2042 resolves through search for the 2027 student",
    search2027.status === 200 && (search2027.json?.items ?? []).some((i) => i.qid === "2042"),
    `status ${search2027.status} ${search2027.text.slice(0, 160)}`);
  const searchCross2027 = await call(base, "GET", "/v1/search?q=1042", { token: student2027 });
  check("default qid 1042 does not resolve for the 2027 student",
    searchCross2027.status === 200 && !(searchCross2027.json?.items ?? []).some((i) => i.qid === "1042"),
    `status ${searchCross2027.status} ${searchCross2027.text.slice(0, 160)}`);
  const searchCrossDefault = await call(base, "GET", "/v1/search?q=2042", { token: student });
  check("2027 qid 2042 does not resolve for the default student",
    searchCrossDefault.status === 200 && !(searchCrossDefault.json?.items ?? []).some((i) => i.qid === "2042"),
    `status ${searchCrossDefault.status} ${searchCrossDefault.text.slice(0, 160)}`);

  // The shared instance-wide tree: a third pack at the same target path,
  // published on the shared cohort. It is a tree of its own
  // (tenants/shared/…), so a backup of the instance needs a run for it
  // too — the part no earlier trial took. Read back on the shared path
  // as admin; what a student in a batch can read of it is the cohort
  // launch's question, not the backup's, and is not claimed here.
  const packShared = JSON.stringify({
    title: "Shared trial",
    questions: [{ id: "q-shared-1", qid: "3042", question: "Trial stem shared?", options: ["A", "B"], correct: 0 }],
  });
  const createdShared = await call(base, "POST", "/c/shared/v1/admin/content", {
    token: admin,
    body: { contentType: "quiz", title: "Shared trial", targetPath: "cardiology", content: packShared },
  });
  check("create content pack in the shared tree at the same path as default",
    createdShared.status === 201 && Boolean(createdShared.json?.id),
    `status ${createdShared.status} ${createdShared.text.slice(0, 120)}`);
  const publishedShared = await call(base, "POST", `/c/shared/v1/admin/content/${createdShared.json?.id}/publish`, {
    token: admin,
  });
  check("publish shared-tree pack", publishedShared.status === 200 && publishedShared.json?.status === "published",
    `status ${publishedShared.status} ${publishedShared.text.slice(0, 120)}`);
  const readShared = await call(base, "GET", "/c/shared/v1/content/qbank/cardiology/questions.json", { token: admin });
  check("admin reads the shared pack on the shared path, not a batch's bytes",
    readShared.status === 200 && readShared.text.includes("q-shared-1")
      && !readShared.text.includes("q-cardio-1") && !readShared.text.includes("q-neuro-1"),
    `status ${readShared.status}`);
  const defaultAfterShared = await call(base, "GET", "/v1/content/qbank/cardiology/questions.json", { token: student });
  check("default pack unchanged by the shared publish at the same path",
    defaultAfterShared.status === 200 && defaultAfterShared.text.includes("q-cardio-1")
      && !defaultAfterShared.text.includes("q-shared-1"),
    `status ${defaultAfterShared.status}`);

  // Cohort reassignment through the admin route, then back.
  const moved = await call(base, "PATCH", `/v1/admin/users/${studentId}`, { token: admin, body: { cohortId: "2027" } });
  check("admin moves student to cohort 2027", moved.status === 200, `status ${moved.status} ${moved.text.slice(0, 120)}`);
  const myCohort = await call(base, "PUT", "/v1/me/cohort", { token: student, body: { cohort: "2027" } });
  check("student sees cohort 2027", myCohort.status === 200 && myCohort.text.includes("2027"),
    `status ${myCohort.status} ${myCohort.text.slice(0, 160)}`);
  const crossRead = await call(base, "GET", "/c/default/v1/content/qbank/cardiology/questions.json", { token: student });
  check("2027 student naming default cohort is refused", crossRead.status === 403, `status ${crossRead.status}`);
  const movedBack = await call(base, "PATCH", `/v1/admin/users/${studentId}`, { token: admin, body: { cohortId: null } });
  check("admin moves student back to default", movedBack.status === 200, `status ${movedBack.status}`);

  // ── 3. Restart persistence ──────────────────────────────────────────────
  console.log("\nrestart on the same persist directory:");
  await stopDev(dev);
  dev = await startDev(fresh, freePort());
  const relogin = await call(dev.base, "POST", "/v1/auth/login", {
    body: { identifier: STUDENT.username, password: STUDENT.password },
  });
  check("account survives a server restart", relogin.status === 200, `status ${relogin.status}`);
  const reread = await call(dev.base, "GET", "/v1/content/qbank/cardiology/questions.json", { token: relogin.json?.token });
  check("published pack survives a server restart", reread.status === 200 && reread.text.includes("q-cardio-1"),
    `status ${reread.status}`);
  await stopDev(dev);
  dev = null;

  // ── 4. Upgrade in place from a pre-cohort schema ────────────────────────
  console.log("\nupgrade (core to 0018 + exams to 0002, legacy rows, then to head):");
  const upgrade = join(tmp, "upgrade");
  const oldCore = join(tmp, "migrations-old-core");
  const oldExams = join(tmp, "migrations-old-exams");
  mkdirSync(oldCore); mkdirSync(oldExams);
  for (const f of readdirSync(join(WORKER, "migrations")).filter((f) => f.endsWith(".sql") && f.slice(0, 4) <= "0018").sort()) {
    copyFileSync(join(WORKER, "migrations", f), join(oldCore, f));
  }
  for (const f of readdirSync(join(WORKER, "migrations-exams")).filter((f) => f.endsWith(".sql") && f.slice(0, 4) <= "0002").sort()) {
    copyFileSync(join(WORKER, "migrations-exams", f), join(oldExams, f));
  }
  const oldConfig = join(tmp, "wrangler-old.toml");
  writeFileSync(oldConfig, [
    'name = "osler-cloud"',
    `main = "${join(WORKER, "src", "index.ts")}"`,
    'compatibility_date = "2026-07-23"',
    'compatibility_flags = ["nodejs_compat"]',
    "",
    "[[d1_databases]]",
    'binding = "DB"',
    'database_name = "osler-cloud"',
    `migrations_dir = "${oldCore}"`,
    "",
    "[[d1_databases]]",
    'binding = "EXAMS_DB"',
    'database_name = "osler-exams"',
    `migrations_dir = "${oldExams}"`,
    "",
  ].join("\n"));
  const oldCoreOut = wrangler(["d1", "migrations", "apply", "osler-cloud", "--local", "--persist-to", upgrade, "--config", oldConfig]);
  check("pre-cohort core applies (to 0018)", appliedCount(oldCoreOut) === 18, `${appliedCount(oldCoreOut)}/18`);
  const oldExamsOut = wrangler(["d1", "migrations", "apply", "osler-exams", "--local", "--persist-to", upgrade, "--config", oldConfig]);
  check("pre-cohort exams applies (to 0002)", appliedCount(oldExamsOut) === 2, `${appliedCount(oldExamsOut)}/2`);

  const legacyId = crypto.randomUUID();
  const legacySalt = randomBytes(16);
  const legacyHash = pbkdf2Sync(LEGACY.password, legacySalt, 100_000, 32, "sha256");
  const now = Date.now();
  d1Execute("osler-cloud", upgrade, [
    userInsert({ ...ADMIN, role: "admin" }),
    `INSERT INTO users (id, username, display_name, password_hash, password_salt, role, has_password, created_at, updated_at) VALUES ('${legacyId}', '${LEGACY.username}', '${LEGACY.username}', '${b64url(legacyHash)}', '${b64url(legacySalt)}', 'student', 1, ${now}, ${now});`,
    `INSERT INTO progress_documents (user_id, kind, payload, compressed, raw_bytes, updated_at) VALUES ('${legacyId}', 'qbank', '{"legacy-q1":{"timestamp":${now},"correct":3,"total":4}}', 0, 64, ${now});`,
  ].join("\n"), oldConfig);

  const upCore = wrangler(["d1", "migrations", "apply", "osler-cloud", "--local", "--persist-to", upgrade]);
  check("core upgrades to head in place", appliedCount(upCore) === migrationCount("migrations") - 18,
    `${appliedCount(upCore)} new, ${migrationCount("migrations")} total`);
  const upExams = wrangler(["d1", "migrations", "apply", "osler-exams", "--local", "--persist-to", upgrade]);
  check("exams upgrades to head in place", appliedCount(upExams) === migrationCount("migrations-exams") - 2,
    `${appliedCount(upExams)} new, ${migrationCount("migrations-exams")} total`);

  dev = await startDev(upgrade, freePort());
  const legacyLogin = await call(dev.base, "POST", "/v1/auth/login", {
    body: { identifier: LEGACY.username, password: LEGACY.password },
  });
  check("legacy student logs in after upgrade", legacyLogin.status === 200, `status ${legacyLogin.status}`);
  const legacySync = await call(dev.base, "GET", "/v1/sync", { token: legacyLogin.json?.token });
  check("legacy sync document survives upgrade",
    legacySync.status === 200 && legacySync.json?.qbank?.records?.["legacy-q1"]?.correct === 3,
    `status ${legacySync.status} ${legacySync.text.slice(0, 160)}`);
  const legacyCohort = await call(dev.base, "PUT", "/v1/me/cohort", { token: legacyLogin.json?.token, body: { cohort: "default" } });
  check("legacy student lands in the default cohort",
    legacyCohort.status === 200 && legacyCohort.text.includes("default"),
    `status ${legacyCohort.status} ${legacyCohort.text.slice(0, 160)}`);
  await stopDev(dev);
  dev = null;

  // ── 4b. Upgrade from the schema main ships (core 0023 + exams 0004) ────
  // The pre-cohort upgrade above proves the oldest shape; this is the one a
  // live instance on main actually runs when dev is released: cohort-era
  // rows already present (named cohort on the user and the exam, an audit
  // row in the 0022-rebuilt table, a submitted attempt) must survive every
  // migration after 0023/0004, including the cohort-native rebuild (0044).
  console.log("\nupgrade from main's schema (core to 0023 + exams to 0004, cohort-era rows, then to head):");
  const mainUpgrade = join(tmp, "upgrade-main");
  const mainCore = join(tmp, "migrations-main-core");
  const mainExams = join(tmp, "migrations-main-exams");
  mkdirSync(mainCore); mkdirSync(mainExams);
  for (const f of readdirSync(join(WORKER, "migrations")).filter((f) => f.endsWith(".sql") && f.slice(0, 4) <= "0023").sort()) {
    copyFileSync(join(WORKER, "migrations", f), join(mainCore, f));
  }
  for (const f of readdirSync(join(WORKER, "migrations-exams")).filter((f) => f.endsWith(".sql") && f.slice(0, 4) <= "0004").sort()) {
    copyFileSync(join(WORKER, "migrations-exams", f), join(mainExams, f));
  }
  const mainConfig = join(tmp, "wrangler-main.toml");
  writeFileSync(mainConfig, [
    'name = "osler-cloud"',
    `main = "${join(WORKER, "src", "index.ts")}"`,
    'compatibility_date = "2026-07-23"',
    'compatibility_flags = ["nodejs_compat"]',
    "",
    "[[d1_databases]]",
    'binding = "DB"',
    'database_name = "osler-cloud"',
    `migrations_dir = "${mainCore}"`,
    "",
    "[[d1_databases]]",
    'binding = "EXAMS_DB"',
    'database_name = "osler-exams"',
    `migrations_dir = "${mainExams}"`,
    "",
  ].join("\n"));
  const mainCoreOut = wrangler(["d1", "migrations", "apply", "osler-cloud", "--local", "--persist-to", mainUpgrade, "--config", mainConfig]);
  check("main core applies (to 0023)", appliedCount(mainCoreOut) === 23, `${appliedCount(mainCoreOut)}/23`);
  const mainExamsOut = wrangler(["d1", "migrations", "apply", "osler-exams", "--local", "--persist-to", mainUpgrade, "--config", mainConfig]);
  check("main exams applies (to 0004)", appliedCount(mainExamsOut) === 4, `${appliedCount(mainExamsOut)}/4`);

  const mainAdminId = crypto.randomUUID();
  const mainStudentId = crypto.randomUUID();
  const mainExamId = crypto.randomUUID();
  const mainSalt = randomBytes(16);
  const mainHash = pbkdf2Sync(MAIN_STUDENT.password, mainSalt, 100_000, 32, "sha256");
  const mainAdminSalt = randomBytes(16);
  const mainAdminHash = pbkdf2Sync(ADMIN.password, mainAdminSalt, 100_000, 32, "sha256");
  const mainNow = Date.now();
  d1Execute("osler-cloud", mainUpgrade, [
    `INSERT INTO users (id, username, display_name, password_hash, password_salt, role, has_password, cohort_id, created_at, updated_at) VALUES ('${mainAdminId}', '${ADMIN.username}', '${ADMIN.username}', '${b64url(mainAdminHash)}', '${b64url(mainAdminSalt)}', 'admin', 1, 'default', ${mainNow}, ${mainNow});`,
    `INSERT INTO users (id, username, display_name, password_hash, password_salt, role, has_password, cohort_id, created_at, updated_at) VALUES ('${mainStudentId}', '${MAIN_STUDENT.username}', '${MAIN_STUDENT.username}', '${b64url(mainHash)}', '${b64url(mainSalt)}', 'student', 1, '2026', ${mainNow}, ${mainNow});`,
    `INSERT INTO progress_documents (user_id, kind, payload, compressed, raw_bytes, updated_at) VALUES ('${mainStudentId}', 'qbank', '{"main-q1":{"timestamp":${mainNow},"correct":7,"total":9}}', 0, 64, ${mainNow});`,
    `INSERT INTO admin_audit (id, actor_id, action, target_id, detail, created_at, prev_hash, row_hash) VALUES ('${crypto.randomUUID()}', '${mainAdminId}', 'trial_main_seed', '${mainStudentId}', '{}', ${mainNow}, '', 'trial-main-audit');`,
  ].join("\n"), mainConfig);
  d1Execute("osler-exams", mainUpgrade, [
    `INSERT INTO exams (id, content_id, title, duration_minutes, attempts_policy, available_from, available_until, release_policy, question_count, status, cohort_id, created_by, created_at, updated_at) VALUES ('${mainExamId}', 'main-exam-pack', 'Main-era exam', 30, 'single', ${mainNow - 3_600_000}, ${mainNow + 86_400_000}, 'immediate', 1, 'active', '2026', '${mainAdminId}', ${mainNow}, ${mainNow});`,
    `INSERT INTO exam_attempts (id, exam_id, user_id, attempt_number, status, started_at, deadline_at, submitted_at, score_percent, correct_count, total_questions, grading_status) VALUES ('${crypto.randomUUID()}', '${mainExamId}', '${mainStudentId}', 1, 'submitted', ${mainNow - 1_800_000}, ${mainNow}, ${mainNow - 900_000}, 80, 4, 5, 'graded');`,
  ].join("\n"), mainConfig);

  const mainUpCore = wrangler(["d1", "migrations", "apply", "osler-cloud", "--local", "--persist-to", mainUpgrade]);
  check("core upgrades from main's schema to head in place",
    appliedCount(mainUpCore) === migrationCount("migrations") - 23,
    `${appliedCount(mainUpCore)} new, ${migrationCount("migrations")} total`);
  const mainUpExams = wrangler(["d1", "migrations", "apply", "osler-exams", "--local", "--persist-to", mainUpgrade]);
  check("exams upgrades from main's schema to head in place",
    appliedCount(mainUpExams) === migrationCount("migrations-exams") - 4,
    `${appliedCount(mainUpExams)} new, ${migrationCount("migrations-exams")} total`);

  dev = await startDev(mainUpgrade, freePort());
  const mainLogin = await call(dev.base, "POST", "/v1/auth/login", {
    body: { identifier: MAIN_STUDENT.username, password: MAIN_STUDENT.password },
  });
  check("main-era student logs in after upgrade", mainLogin.status === 200 && Boolean(mainLogin.json?.token),
    `status ${mainLogin.status} ${mainLogin.text.slice(0, 160)}`);
  const mainSync = await call(dev.base, "GET", "/v1/sync", { token: mainLogin.json?.token });
  check("main-era sync document survives upgrade",
    mainSync.status === 200 && mainSync.json?.qbank?.records?.["main-q1"]?.correct === 7,
    `status ${mainSync.status} ${mainSync.text.slice(0, 160)}`);
  const mainExamList = await call(dev.base, "GET", "/v1/exams", { token: mainLogin.json?.token });
  check("main-era exam still listed for its cohort's student",
    mainExamList.status === 200 && mainExamList.text.includes(mainExamId),
    `status ${mainExamList.status} ${mainExamList.text.slice(0, 200)}`);
  const mainAdminLogin = await call(dev.base, "POST", "/v1/auth/login", {
    body: { identifier: ADMIN.username, password: ADMIN.password },
  });
  check("main-era admin logs in after upgrade",
    mainAdminLogin.status === 200 && mainAdminLogin.json?.user?.role === "admin",
    `status ${mainAdminLogin.status} ${mainAdminLogin.text.slice(0, 160)}`);
  const mainUsers = await call(dev.base, "GET", "/v1/admin/users", { token: mainAdminLogin.json?.token });
  check("main-era student keeps the 2026 cohort",
    mainUsers.status === 200 && mainUsers.text.includes(MAIN_STUDENT.username) && mainUsers.text.includes('"2026"'),
    `status ${mainUsers.status} ${mainUsers.text.slice(0, 200)}`);
  const mainAdminExams = await call(dev.base, "GET", "/v1/admin/exams", { token: mainAdminLogin.json?.token });
  check("main-era exam visible to admin after upgrade",
    mainAdminExams.status === 200 && mainAdminExams.text.includes(mainExamId),
    `status ${mainAdminExams.status} ${mainAdminExams.text.slice(0, 200)}`);
  await stopDev(dev);
  dev = null;

  // ── 5. Side workers: email relay and AI worker, then wired together ────
  console.log("\nside workers (email relay + AI worker, shipped configs, local only):");
  const aiHeaders = { "x-osler-ai-token": AI_TOKEN, "x-osler-ai-contract": "1" };

  const emailDev = await startDev(join(tmp, "email"), emailPort, { cwd: EMAIL_WORKER, healthPath: "/health" });
  sideDevs.push(emailDev);
  const emailHealth = await call(emailDev.base, "GET", "/health");
  check("email relay health, no Gmail identity configured",
    emailHealth.status === 200 && emailHealth.json?.ok === true && emailHealth.json?.from === null,
    `status ${emailHealth.status} ${emailHealth.text.slice(0, 120)}`);
  const anonSend = await call(emailDev.base, "POST", "/send", {
    body: { to: "trial@example.invalid", subject: "x", text: "y" },
  });
  check("email relay refuses an anonymous send", anonSend.status === 401, `status ${anonSend.status}`);
  const anonBatch = await call(emailDev.base, "POST", "/batch", {
    body: { messages: [{ to: "trial@example.invalid", subject: "x", text: "y" }] },
  });
  check("email relay refuses an anonymous batch", anonBatch.status === 401, `status ${anonBatch.status}`);
  // The shared token admitted, validation refuses the empty fields — the
  // furthest this can go locally: with no Gmail credentials configured, no
  // SMTP connection is attempted and no mail can leave this machine.
  const tokenSend = await call(emailDev.base, "POST", "/send", {
    token: EMAIL_TOKEN, body: { to: "not-an-address", subject: "", text: "" },
  });
  check("email relay admits the shared token to validation (no SMTP attempted)",
    tokenSend.status === 400, `status ${tokenSend.status} ${tokenSend.text.slice(0, 120)}`);

  const aiDev = await startDev(fresh, freePort(), {
    cwd: AI_WORKER, healthPath: "/health", healthHeaders: aiHeaders,
  });
  sideDevs.push(aiDev);
  const aiAnon = await call(aiDev.base, "GET", "/health");
  check("AI worker refuses a missing token", aiAnon.status === 401, `status ${aiAnon.status}`);
  const aiContract = await call(aiDev.base, "GET", "/health", {
    headers: { "x-osler-ai-token": AI_TOKEN },
  });
  check("AI worker refuses a contract mismatch", aiContract.status === 426, `status ${aiContract.status}`);
  const aiHealth = await call(aiDev.base, "GET", "/health", { headers: aiHeaders });
  check("AI worker health with key store configured",
    aiHealth.status === 200 && aiHealth.json?.ok === true && aiHealth.json?.keyStore === true,
    `status ${aiHealth.status} ${aiHealth.text.slice(0, 120)}`);
  const aiModels = await call(aiDev.base, "GET", "/models", { headers: aiHeaders });
  check("AI worker serves its model catalogue",
    aiModels.status === 200 && (aiModels.json?.models ?? []).length > 0,
    `status ${aiModels.status} models ${(aiModels.json?.models ?? []).length}`);
  const fakeKey = "trial-fake-provider-key-never-real";
  const keyPut = await call(aiDev.base, "PUT", "/keys/instance", {
    headers: aiHeaders, body: { provider: "google", apiKey: fakeKey },
  });
  check("AI worker stores an instance provider key", keyPut.status === 200, `status ${keyPut.status}`);
  const keyList = await call(aiDev.base, "GET", "/keys/instance", { headers: aiHeaders });
  check("AI worker lists the provider without returning the key",
    keyList.status === 200 && (keyList.json?.providers ?? []).includes("google") && !keyList.text.includes(fakeKey),
    `status ${keyList.status} ${keyList.text.slice(0, 120)}`);
  const studentChat = await call(aiDev.base, "POST", "/chat", {
    headers: aiHeaders,
    body: {
      contract: 1, userId: studentId ?? "trial-student", funding: "student", feature: "trial",
      provider: "google", model: "google/gemini-3.5-flash-lite",
      body: { messages: [{ role: "user", content: "ping" }] }, stream: false, gateway: null,
      cache: { enabled: false }, logPayloads: false,
    },
  });
  check("student-funded chat refuses rather than borrowing the instance key",
    studentChat.status === 409 && studentChat.json?.error === "no_key",
    `status ${studentChat.status} ${studentChat.text.slice(0, 160)}`);
  await stopDev(aiDev);

  // All three workers in one local multi-worker session, with the service
  // bindings an instance uncomments in the shipped config. The generated
  // main config is the shipped file with the two bindings appended,
  // byte-identical otherwise. It lives in the worker directory (deleted
  // afterwards) because wrangler resolves `.dev.vars` and the relative
  // `main`/`migrations_dir` paths from the config's own directory — a
  // config in the scratch dir silently loses the main worker's secrets.
  // The standalone email relay stops first: two local dev processes
  // registering the same worker name leave the binding [not connected].
  console.log("\nwired together (multi-worker dev, service bindings):");
  await stopDev(emailDev);
  const shippedToml = readFileSync(join(WORKER, "wrangler.toml"), "utf8");
  const wiredConfig = join(WORKER, "wrangler.trial.toml");
  tempFiles.push(wiredConfig);
  writeFileSync(wiredConfig, `${shippedToml}\n[[services]]\nbinding = "AI_SERVICE"\nservice = "osler-ai"\n\n[[services]]\nbinding = "EMAIL"\nservice = "osler-email"\n`);
  dev = await startDev(fresh, freePort(), {
    configs: [wiredConfig, join(AI_WORKER, "wrangler.toml"), join(EMAIL_WORKER, "wrangler.toml")],
  });
  const wiredAdminLogin = await call(dev.base, "POST", "/v1/auth/login", {
    body: { identifier: ADMIN.username, password: ADMIN.password },
  });
  check("admin logs in on the wired instance", wiredAdminLogin.status === 200, `status ${wiredAdminLogin.status}`);
  const wiredAdmin = wiredAdminLogin.json?.token;
  const aiStatus = await call(dev.base, "GET", "/v1/admin/ai/status", { token: wiredAdmin });
  check("main worker reaches the AI worker over the service binding",
    aiStatus.status === 200 && aiStatus.json?.binding === true && aiStatus.json?.reachable === true
      && (aiStatus.json?.instanceProviders ?? []).includes("google"),
    `status ${aiStatus.status} ${aiStatus.text.slice(0, 200)}`);
  const adminModels = await call(dev.base, "GET", "/v1/admin/ai/models", { token: wiredAdmin });
  check("admin model catalogue comes from the AI worker",
    adminModels.status === 200 && (adminModels.json?.models ?? []).length > 0,
    `status ${adminModels.status} models ${(adminModels.json?.models ?? []).length}`);
  const emailStatus = await call(dev.base, "GET", "/v1/admin/email", { token: wiredAdmin });
  check("main worker reaches the email relay over the service binding",
    emailStatus.status === 200 && emailStatus.json?.relayHealth?.ok === true,
    `status ${emailStatus.status} ${emailStatus.text.slice(0, 200)}`);

  // The native Instance Manager's own health code against this instance.
  // The GUI cannot run headless here; osler-core is the code its Cloud
  // screen calls. Without cargo this step is an explicit skip, not a pass.
  const cargo = spawnSync("cargo", [
    "test", "--offline", "--manifest-path", join(ROOT, "crates", "osler-core", "Cargo.toml"),
    "health::tests::trial_instance_answers_health_when_asked", "--", "--exact", "--nocapture",
  ], {
    env: {
      ...env,
      PATH: `${join(process.env.HOME ?? "", ".cargo", "bin")}:${env.PATH ?? ""}`,
      OSLER_TRIAL_WORKER_URL: dev.base,
    },
    encoding: "utf8", timeout: 900_000,
  });
  if (cargo.error?.code === "ENOENT") {
    console.log("  skip native osler-core health — cargo not available on this machine");
  } else {
    check("native osler-core health check answers against the local instance",
      cargo.status === 0 && `${cargo.stdout ?? ""}`.includes("1 passed"),
      cargo.status === 0 ? "" : `${cargo.stdout ?? ""}\n${cargo.stderr ?? ""}`.slice(-400));
  }
  await stopDev(dev);
  dev = null;
  await stopDev(emailDev);

  // ── 6. Backup and restore of the populated instance ────────────────────
  // The content half first, while the instance is whole: the documented
  // CONTENT_BACKUP binding appended to the shipped config (the same shape
  // an owner adds after `wrangler r2 bucket create osler-content-backup`),
  // then the shipped admin route, chunked at a page size of two so the
  // paging is exercised, and verified by read-back.
  console.log("\ncontent backup (admin route, CONTENT_BACKUP binding, chunked + verified):");
  const backupConfig = join(WORKER, "wrangler.trial-backup.toml");
  tempFiles.push(backupConfig);
  writeFileSync(backupConfig, `${shippedToml}\n[[r2_buckets]]\nbinding = "CONTENT_BACKUP"\nbucket_name = "osler-content-backup"\n`);
  dev = await startDev(fresh, freePort(), { configs: [backupConfig] });
  const backupAdminLogin = await call(dev.base, "POST", "/v1/auth/login", {
    body: { identifier: ADMIN.username, password: ADMIN.password },
  });
  const backupAdmin = backupAdminLogin.json?.token;
  const backupState = await call(dev.base, "GET", "/v1/admin/instance/content-backup", { token: backupAdmin });
  check("content-backup route reports the backup bucket bound",
    backupState.status === 200 && backupState.json?.binding === true && Array.isArray(backupState.json?.runs),
    `status ${backupState.status} ${backupState.text.slice(0, 160)}`);
  const backupStudentLogin = await call(dev.base, "POST", "/v1/auth/login", {
    body: { identifier: STUDENT.username, password: STUDENT.password },
  });
  const backupForbidden = await call(dev.base, "GET", "/v1/admin/instance/content-backup", {
    token: backupStudentLogin.json?.token,
  });
  check("student is refused the content-backup route", backupForbidden.status === 403,
    `status ${backupForbidden.status}`);
  // Before any run exists, the listing must say so per cohort: default,
  // 2027 and the shared tree (which holds a published pack) each have no
  // complete run. Silence here is what let an un-run cohort look covered.
  const noRunWarnings = backupState.json?.warnings ?? [];
  check("backup listing warns for every cohort with no complete run, shared included",
    ["default", "2027", "shared"].every((cohort) =>
      noRunWarnings.some((w) => w.code === "cohort_without_complete_run" && w.cohort === cohort)),
    `warnings ${JSON.stringify(noRunWarnings).slice(0, 240)}`);
  check("the all-cohorts plan names every cohort needing a run, each on its own path",
    ["default", "2027", "shared"].every((cohort) =>
      (backupState.json?.plan ?? []).some((entry) => entry.cohort === cohort
        && entry.reason === "missing"
        && entry.path === `/c/${cohort}/v1/admin/instance/content-backup`
        && entry.lastCompleteAt === null)),
    `plan ${JSON.stringify(backupState.json?.plan ?? []).slice(0, 240)}`);
  // A mistyped cohort name: the run starts, copies only the instance
  // config, and lists as complete. It is not refused, but it is named —
  // at start, and in the listing afterwards.
  const typoStarted = await call(dev.base, "POST", "/c/2029/v1/admin/instance/content-backup", {
    token: backupAdmin, body: { action: "start" },
  });
  check("starting a backup for an unknown cohort warns it may be a typo",
    typoStarted.status === 200 && typoStarted.json?.warning?.code === "unknown_cohort_run"
      && typoStarted.json?.warning?.cohort === "2029",
    `status ${typoStarted.status} ${typoStarted.text.slice(0, 200)}`);
  let typoDone = false;
  let typoObjects = 0;
  let typoCursor = null;
  for (let i = 0; i < 10 && !typoDone; i++) {
    const chunk = await call(dev.base, "POST", "/c/2029/v1/admin/instance/content-backup", {
      token: backupAdmin,
      body: { action: "chunk", runId: typoStarted.json?.runId, cursor: typoCursor, limit: 2 },
    });
    if (chunk.status !== 200) break;
    typoObjects = chunk.json?.objects ?? typoObjects;
    typoDone = chunk.json?.done === true;
    typoCursor = chunk.json?.cursor ?? null;
  }
  check("the mistyped run completes config-only, exactly the trap the warning names",
    typoDone && typoObjects === 1, `done ${typoDone} objects ${typoObjects}`);
  const typoState = await call(dev.base, "GET", "/v1/admin/instance/content-backup", { token: backupAdmin });
  check("backup listing names the unknown-cohort run and still warns 2027 has no run",
    (typoState.json?.warnings ?? []).some((w) => w.code === "unknown_cohort_run" && w.cohort === "2029")
      && (typoState.json?.warnings ?? []).some((w) => w.code === "cohort_without_complete_run" && w.cohort === "2027"),
    `warnings ${JSON.stringify(typoState.json?.warnings ?? []).slice(0, 240)}`);

  // One run per cohort, named explicitly in the path: a run is one
  // cohort's tree plus the instance config, so backing up the instance
  // means a run for every cohort it holds. Both runs are taken BEFORE
  // either is verified — verifying the first only after the second has
  // copied is what proves the runs did not overwrite each other in the
  // one backup bucket (they share the manifest and qid-index keys).
  async function contentBackupRun(cohort, minObjects = 4) {
    const route = `/c/${cohort}/v1/admin/instance/content-backup`;
    const started = await call(dev.base, "POST", route, { token: backupAdmin, body: { action: "start" } });
    const runId = started.json?.runId;
    check(`content backup starts for cohort ${cohort}`, started.status === 200 && Boolean(runId),
      `status ${started.status} ${started.text.slice(0, 160)}`);
    let objects = 0;
    let done = false;
    let cursor = null;
    for (let i = 0; i < 50 && !done; i++) {
      const chunk = await call(dev.base, "POST", route, {
        token: backupAdmin, body: { action: "chunk", runId, cursor, limit: 2 },
      });
      if (chunk.status !== 200) break;
      objects = chunk.json?.objects ?? objects;
      done = chunk.json?.done === true;
      cursor = chunk.json?.cursor ?? null;
    }
    check(`content backup chunks to completion for cohort ${cohort} (config, pack and manifest at least)`,
      done && objects >= minObjects, `objects ${objects}`);
    return { runId, objects };
  }
  async function verifyContentRun(cohort, run) {
    const verified = await call(dev.base, "POST", `/c/${cohort}/v1/admin/instance/content-backup`, {
      token: backupAdmin, body: { action: "verify", runId: run.runId },
    });
    check(`content backup verifies by read-back for cohort ${cohort}, nothing missing or mismatched`,
      verified.status === 200 && verified.json?.complete === true
        && verified.json?.checked === run.objects
        && (verified.json?.missing ?? []).length === 0
        && (verified.json?.mismatched ?? []).length === 0,
      `status ${verified.status} ${verified.text.slice(0, 200)}`);
  }
  const defaultRun = await contentBackupRun("default");
  const contentRunId = defaultRun.runId;
  const contentObjects = defaultRun.objects;
  const run2027 = await contentBackupRun("2027");
  const contentRunId2027 = run2027.runId;
  const contentObjects2027 = run2027.objects;
  // The shared tree's run, taken before any verification like the
  // others: three trees, one backup bucket, the same relative keys.
  // Its floor is lower — the cron sweep indexes batches, not the
  // shared tree, so no qid index is claimed for it.
  const sharedRun = await contentBackupRun("shared", 3);
  const contentRunIdShared = sharedRun.runId;
  const contentObjectsShared = sharedRun.objects;
  await verifyContentRun("default", defaultRun);
  await verifyContentRun("2027", run2027);
  await verifyContentRun("shared", sharedRun);
  const crossVerify = await call(dev.base, "POST", "/c/default/v1/admin/instance/content-backup", {
    token: backupAdmin, body: { action: "verify", runId: contentRunId2027 },
  });
  check("verifying the 2027 run on the default cohort is refused",
    crossVerify.status === 409 && crossVerify.json?.reason === "cohort_mismatch",
    `status ${crossVerify.status} ${crossVerify.text.slice(0, 160)}`);
  const crossVerifyShared = await call(dev.base, "POST", "/c/default/v1/admin/instance/content-backup", {
    token: backupAdmin, body: { action: "verify", runId: contentRunIdShared },
  });
  check("verifying the shared run on the default cohort is refused",
    crossVerifyShared.status === 409 && crossVerifyShared.json?.reason === "cohort_mismatch",
    `status ${crossVerifyShared.status} ${crossVerifyShared.text.slice(0, 160)}`);
  const backupRuns = await call(dev.base, "GET", "/v1/admin/instance/content-backup", { token: backupAdmin });
  check("all three content backup runs list as complete, each naming its cohort",
    (backupRuns.json?.runs ?? []).some((run) => run.runId === contentRunId && run.complete === true
      && run.objects === contentObjects && run.cohort === "default")
      && (backupRuns.json?.runs ?? []).some((run) => run.runId === contentRunId2027 && run.complete === true
        && run.objects === contentObjects2027 && run.cohort === "2027")
      && (backupRuns.json?.runs ?? []).some((run) => run.runId === contentRunIdShared && run.complete === true
        && run.objects === contentObjectsShared && run.cohort === "shared"),
    `runs ${JSON.stringify(backupRuns.json?.runs ?? []).slice(0, 240)}`);
  check("no cohort-without-a-run warning remains, and the typo run is still named",
    !(backupRuns.json?.warnings ?? []).some((w) => w.code === "cohort_without_complete_run")
      && (backupRuns.json?.warnings ?? []).some((w) => w.code === "unknown_cohort_run" && w.cohort === "2029"),
    `warnings ${JSON.stringify(backupRuns.json?.warnings ?? []).slice(0, 240)}`);
  check("fresh runs leave the all-cohorts plan empty and raise no stale warning",
    (backupRuns.json?.plan ?? []).length === 0
      && !(backupRuns.json?.warnings ?? []).some((w) => w.code === "cohort_backup_stale"),
    `plan ${JSON.stringify(backupRuns.json?.plan ?? []).slice(0, 160)}`);

  // Freshness: backdate the 2027 manifest in the local backup bucket
  // past the seven-day cadence, the way a missed weekly run leaves it.
  // Only that cohort may warn stale, and the plan must name only it —
  // never the mistyped 2029, whose run is fresh, complete and useless.
  await stopDev(dev);
  dev = null;
  const staleManifestFile = join(tmp, "stale-manifest.json");
  const manifestObject = `osler-content-backup/content-backup/${contentRunId2027}/manifest.json`;
  wrangler(["r2", "object", "get", manifestObject, "--local", "--persist-to", fresh,
    "--config", backupConfig, "--file", staleManifestFile]);
  const staleManifest = JSON.parse(readFileSync(staleManifestFile, "utf8"));
  const eightDays = 8 * 24 * 60 * 60 * 1000;
  staleManifest.startedAt -= eightDays;
  staleManifest.finishedAt -= eightDays;
  writeFileSync(staleManifestFile, JSON.stringify(staleManifest));
  wrangler(["r2", "object", "put", manifestObject, "--local", "--persist-to", fresh,
    "--config", backupConfig, "--file", staleManifestFile,
    "--content-type", "application/json"]);
  dev = await startDev(fresh, freePort(), { configs: [backupConfig] });
  const staleState = await call(dev.base, "GET", "/v1/admin/instance/content-backup", { token: backupAdmin });
  const staleWarnings = staleState.json?.warnings ?? [];
  check("a cohort past the weekly cadence warns cohort_backup_stale, with its age",
    staleWarnings.some((w) => w.code === "cohort_backup_stale" && w.cohort === "2027"
      && w.runId === contentRunId2027 && w.ageDays === 8)
      && !staleWarnings.some((w) => w.code === "cohort_backup_stale" && w.cohort !== "2027"),
    `warnings ${JSON.stringify(staleWarnings).slice(0, 240)}`);
  const stalePlan = staleState.json?.plan ?? [];
  check("the plan names only the stale cohort, never the mistyped one",
    stalePlan.length === 1 && stalePlan[0].cohort === "2027" && stalePlan[0].reason === "stale"
      && stalePlan[0].path === "/c/2027/v1/admin/instance/content-backup"
      && stalePlan[0].ageDays === 8,
    `plan ${JSON.stringify(stalePlan).slice(0, 240)}`);

  // The all-cohorts walk, as the panel drives it: sequential, one
  // cohort at a time, start then chunk to completion then verify,
  // each request on the cohort path the plan names.
  for (const entry of stalePlan) {
    const started = await call(dev.base, "POST", entry.path, { token: backupAdmin, body: { action: "start" } });
    check(`planned backup starts for cohort ${entry.cohort} with no unknown-cohort warning`,
      started.status === 200 && Boolean(started.json?.runId) && !started.json?.warning,
      `status ${started.status} ${started.text.slice(0, 160)}`);
    let objects = 0;
    let done = false;
    let cursor = null;
    for (let i = 0; i < 50 && !done; i++) {
      const chunk = await call(dev.base, "POST", entry.path, {
        token: backupAdmin,
        body: { action: "chunk", runId: started.json?.runId, cursor, limit: 2 },
      });
      if (chunk.status !== 200) break;
      objects = chunk.json?.objects ?? objects;
      done = chunk.json?.done === true;
      cursor = chunk.json?.cursor ?? null;
    }
    check(`planned backup chunks to completion for cohort ${entry.cohort}`, done && objects >= 4,
      `objects ${objects}`);
    const verified = await call(dev.base, "POST", entry.path, {
      token: backupAdmin,
      body: { action: "verify", runId: started.json?.runId },
    });
    check(`planned backup verifies by read-back for cohort ${entry.cohort}`,
      verified.status === 200 && verified.json?.complete === true
        && verified.json?.checked === objects
        && (verified.json?.missing ?? []).length === 0
        && (verified.json?.mismatched ?? []).length === 0,
      `status ${verified.status} ${verified.text.slice(0, 200)}`);
  }
  const renewedState = await call(dev.base, "GET", "/v1/admin/instance/content-backup", { token: backupAdmin });
  check("walking the plan clears the stale warning and empties the plan, typo still named",
    !(renewedState.json?.warnings ?? []).some((w) => w.code === "cohort_backup_stale")
      && (renewedState.json?.plan ?? []).length === 0
      && (renewedState.json?.warnings ?? []).some((w) => w.code === "unknown_cohort_run" && w.cohort === "2029"),
    `warnings ${JSON.stringify(renewedState.json?.warnings ?? []).slice(0, 240)} plan ${JSON.stringify(renewedState.json?.plan ?? []).slice(0, 120)}`);
  await stopDev(dev);
  dev = null;

  console.log("\nbackup/restore (logical D1 backup of the fresh instance, restored and served):");
  const backupScript = join(ROOT, "scripts", "d1-logical-backup.mjs");
  function backupTool(args) {
    const res = spawnSync(process.execPath, [backupScript, ...args], {
      cwd: ROOT, env, encoding: "utf8", timeout: 900_000,
    });
    return { ok: res.status === 0, out: `${res.stdout ?? ""}\n${res.stderr ?? ""}` };
  }
  const coreBackup = join(tmp, "backup-core");
  const examsBackup = join(tmp, "backup-exams");
  const coreBackupRun = backupTool([
    "backup", "--database", "osler-cloud", "--migrations", "cloudflare/worker/migrations",
    "--output", coreBackup, "--local", "--persist-to", fresh,
  ]);
  check("logical backup of the core database", coreBackupRun.ok, coreBackupRun.ok ? "" : coreBackupRun.out.slice(-400));
  const coreManifest = coreBackupRun.ok
    ? JSON.parse(readFileSync(join(coreBackup, "manifest.json"), "utf8"))
    : { tables: [], tableRowCounts: {} };
  check("core backup carries the runtime AI key tables",
    coreManifest.tables.includes("ai_instance_keys") && coreManifest.tableRowCounts.ai_instance_keys === 1,
    `tables ${coreManifest.tables.length}`);
  const examsBackupRun = backupTool([
    "backup", "--database", "osler-exams", "--migrations", "cloudflare/worker/migrations-exams",
    "--output", examsBackup, "--local", "--persist-to", fresh,
  ]);
  check("logical backup of the exams database", examsBackupRun.ok, examsBackupRun.ok ? "" : examsBackupRun.out.slice(-400));

  const restored = join(tmp, "restored");
  const coreRestoreRun = backupTool([
    "restore", "--database", "osler-cloud", "--migrations", "cloudflare/worker/migrations",
    "--backup", coreBackup, "--local", "--persist-to", restored,
  ]);
  check("core restore into a new local state directory", coreRestoreRun.ok,
    coreRestoreRun.ok ? "" : coreRestoreRun.out.slice(-400));
  const examsRestoreRun = backupTool([
    "restore", "--database", "osler-exams", "--migrations", "cloudflare/worker/migrations-exams",
    "--backup", examsBackup, "--local", "--persist-to", restored,
  ]);
  check("exams restore into a new local state directory", examsRestoreRun.ok,
    examsRestoreRun.ok ? "" : examsRestoreRun.out.slice(-400));

  dev = await startDev(restored, freePort());
  const restoredLogin = await call(dev.base, "POST", "/v1/auth/login", {
    body: { identifier: STUDENT.username, password: STUDENT.password },
  });
  check("student logs in on the restored instance", restoredLogin.status === 200, `status ${restoredLogin.status}`);
  const restoredToken = restoredLogin.json?.token;
  const restoredSync = await call(dev.base, "GET", "/v1/sync", { token: restoredToken });
  check("sync record survives backup/restore",
    restoredSync.status === 200 && restoredSync.json?.qbank?.records?.["trial-q1"]?.correct === 1,
    `status ${restoredSync.status}`);
  // The explicit limit, in three places: D1 backup carries no R2 objects.
  // The instance config document, the pack body and the search index built
  // from pack bodies all live in the CONTENT bucket, so none of them come
  // back with the databases. They return through the CONTENT_BACKUP bucket
  // copy, a separate procedure — the trial asserts their absence rather
  // than implying a D1 restore is a whole-instance restore.
  const restoredConfig = await call(dev.base, "GET", "/v1/config");
  check("instance config absent after D1-only restore (config lives in R2)",
    !restoredConfig.text.includes("Osler Local Trial"),
    `status ${restoredConfig.status}`);
  const restoredExams = await call(dev.base, "GET", "/v1/exams", { token: restoredToken });
  check("exam survives backup/restore",
    restoredExams.status === 200 && restoredExams.text.includes(examId ?? "∅"),
    `status ${restoredExams.status} ${restoredExams.text.slice(0, 160)}`);
  const restoredSearch = await call(dev.base, "GET", "/v1/search?q=1042", { token: restoredToken });
  check("qid search empty after D1-only restore (index is built from R2 bodies)",
    restoredSearch.status === 200 && !(restoredSearch.json?.items ?? []).some((i) => i.qid === "1042"),
    `status ${restoredSearch.status} ${restoredSearch.text.slice(0, 160)}`);
  const restoredPack = await call(dev.base, "GET", "/v1/content/qbank/cardiology/questions.json", { token: restoredToken });
  check("pack body absent after D1-only restore (R2 is a separate backup)",
    restoredPack.status !== 200 || !restoredPack.text.includes("q-cardio-1"),
    `status ${restoredPack.status}`);
  const restored2027Login = await call(dev.base, "POST", "/v1/auth/login", {
    body: { identifier: STUDENT_2027.username, password: STUDENT_2027.password },
  });
  check("2027 student logs in on the restored instance (membership is D1)",
    restored2027Login.status === 200, `status ${restored2027Login.status}`);
  const restoredPack2027 = await call(dev.base, "GET", "/v1/content/qbank/cardiology/questions.json", {
    token: restored2027Login.json?.token,
  });
  check("2027 pack body absent after D1-only restore",
    restoredPack2027.status !== 200 || !restoredPack2027.text.includes("q-neuro-1"),
    `status ${restoredPack2027.status}`);
  const restoredSearch2027 = await call(dev.base, "GET", "/v1/search?q=2042", {
    token: restored2027Login.json?.token,
  });
  check("qid 2042 search empty after D1-only restore",
    restoredSearch2027.status === 200 && !(restoredSearch2027.json?.items ?? []).some((i) => i.qid === "2042"),
    `status ${restoredSearch2027.status} ${restoredSearch2027.text.slice(0, 160)}`);
  const restoredAdminLogin = await call(dev.base, "POST", "/v1/auth/login", {
    body: { identifier: ADMIN.username, password: ADMIN.password },
  });
  const restoredSharedPack = await call(dev.base, "GET", "/c/shared/v1/content/qbank/cardiology/questions.json", {
    token: restoredAdminLogin.json?.token,
  });
  check("shared pack body absent after D1-only restore",
    restoredSharedPack.status !== 200 || !restoredSharedPack.text.includes("q-shared-1"),
    `status ${restoredSharedPack.status}`);
  await stopDev(dev);
  dev = null;

  // ── 7. Content restore: the backup bucket brings the R2 half back ──────
  // In a real loss the CONTENT_BACKUP bucket is the thing that survives:
  // the owner binds it to the rebuilt instance and restores from it.
  // Locally the two state directories share nothing, so the trial carries
  // the backup bucket's objects — the manifest and every entry it names,
  // byte for byte through `wrangler r2 object get/put` — into the
  // restored directory. No CONTENT object is carried; the absence checks
  // above and the still-absent check below are what keep that honest.
  // (The CLI transfer drops the recorded sha256 in custom metadata, a
  // local artifact: verification already ran against the original bucket
  // above, and restore checks each body against the manifest itself.)
  console.log("\ncontent restore (backup bucket carried over, dry run, chunked restore):");
  function carryContentRun(cohort, runId) {
    const manifestFile = join(tmp, `content-backup-manifest-${cohort}.json`);
    wrangler(["r2", "object", "get", `osler-content-backup/content-backup/${runId}/manifest.json`,
      "--local", "--persist-to", fresh, "--config", backupConfig, "--file", manifestFile]);
    const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
    const keys = (manifest.entries ?? []).map((entry) => entry.key);
    check(`content backup manifest for cohort ${cohort} names the config and the pack${cohort === "shared" ? "" : " and the qid index"}`,
      manifest.cohort === cohort
        && keys.includes("_osler.config.json")
        && keys.some((key) => key.includes("cardiology"))
        && (cohort === "shared" || keys.includes("content-files/qbank/qid-index.json")),
      `entries ${keys.length}: ${keys.join(", ").slice(0, 200)}`);
    // The run's objects sit under its own prefix in the backup bucket,
    // not at their content keys: that separation is what let the second
    // cohort's run copy the same manifest/qid-index keys without
    // overwriting this run's objects.
    check(`content backup objects for cohort ${cohort} sit under the run's own prefix`,
      manifest.objectsPrefix === `content-backup-objects/${runId}/`,
      `objectsPrefix ${manifest.objectsPrefix}`);
    const prefix = manifest.objectsPrefix ?? "";
    let carried = 0;
    const bucketKeys = [...keys.map((key) => `${prefix}${key}`), `content-backup/${runId}/manifest.json`];
    for (const [index, key] of bucketKeys.entries()) {
      const objectFile = join(tmp, `content-object-${cohort}-${index}`);
      wrangler(["r2", "object", "get", `osler-content-backup/${key}`,
        "--local", "--persist-to", fresh, "--config", backupConfig, "--file", objectFile]);
      wrangler(["r2", "object", "put", `osler-content-backup/${key}`,
        "--local", "--persist-to", restored, "--config", backupConfig, "--file", objectFile]);
      carried += 1;
    }
    check(`backup bucket objects carried for cohort ${cohort} (manifest + entries)`,
      carried === keys.length + 1, `carried ${carried}`);
    return keys;
  }
  const contentKeys = carryContentRun("default", contentRunId);
  const contentKeys2027 = carryContentRun("2027", contentRunId2027);
  const contentKeysShared = carryContentRun("shared", contentRunIdShared);

  dev = await startDev(restored, freePort(), { configs: [backupConfig] });
  const contentAdminLogin = await call(dev.base, "POST", "/v1/auth/login", {
    body: { identifier: ADMIN.username, password: ADMIN.password },
  });
  const contentAdmin = contentAdminLogin.json?.token;
  const contentStudentLogin = await call(dev.base, "POST", "/v1/auth/login", {
    body: { identifier: STUDENT.username, password: STUDENT.password },
  });
  const contentStudent = contentStudentLogin.json?.token;
  const contentStudent2027Login = await call(dev.base, "POST", "/v1/auth/login", {
    body: { identifier: STUDENT_2027.username, password: STUDENT_2027.password },
  });
  const contentStudent2027 = contentStudent2027Login.json?.token;
  const stillAbsent = await call(dev.base, "GET", "/v1/content/qbank/cardiology/questions.json", { token: contentStudent });
  check("pack still absent with only the backup bucket present (nothing was smuggled into CONTENT)",
    stillAbsent.status !== 200 || !stillAbsent.text.includes("q-cardio-1"),
    `status ${stillAbsent.status}`);
  const stillAbsent2027 = await call(dev.base, "GET", "/v1/content/qbank/cardiology/questions.json", { token: contentStudent2027 });
  check("2027 pack still absent with only the backup bucket present",
    stillAbsent2027.status !== 200 || !stillAbsent2027.text.includes("q-neuro-1"),
    `status ${stillAbsent2027.status}`);
  const stillAbsentShared = await call(dev.base, "GET", "/c/shared/v1/content/qbank/cardiology/questions.json", { token: contentAdmin });
  check("shared pack still absent with only the backup bucket present",
    stillAbsentShared.status !== 200 || !stillAbsentShared.text.includes("q-shared-1"),
    `status ${stillAbsentShared.status}`);

  async function contentRestore(action, cohort, runId) {
    let cursor = null;
    let total = 0;
    let moved = 0;
    let corrupted = 0;
    let skipped = 0;
    let done = false;
    for (let i = 0; i < 50 && !done; i++) {
      const res = await call(dev.base, "POST", `/c/${cohort}/v1/admin/instance/content-backup`, {
        token: contentAdmin, body: { action, runId, cursor, limit: 2 },
      });
      if (res.status !== 200) return { ok: false, status: res.status, text: res.text, total, moved, corrupted, skipped, done };
      total = res.json?.total ?? total;
      moved += action === "restore-dry-run" ? (res.json?.wouldRestore ?? []).length : (res.json?.restored ?? 0);
      corrupted += (res.json?.corrupted ?? []).length;
      skipped += res.json?.skipped ?? 0;
      done = res.json?.done === true;
      cursor = res.json?.nextCursor ?? null;
    }
    return { ok: done, status: 200, text: "", total, moved, corrupted, skipped, done };
  }

    const crossDryRun = await call(dev.base, "POST", "/c/default/v1/admin/instance/content-backup", {
    token: contentAdmin, body: { action: "restore-dry-run", runId: contentRunId2027 },
  });
  check("restoring the 2027 run on the default cohort is refused",
    crossDryRun.status === 409 && crossDryRun.json?.reason === "cohort_mismatch",
    `status ${crossDryRun.status} ${crossDryRun.text.slice(0, 160)}`);

  const dryRun = await contentRestore("restore-dry-run", "default", contentRunId);
  check("content restore dry run names every object and corrupts none",
    dryRun.ok && dryRun.total === contentKeys.length && dryRun.moved === contentKeys.length
      && dryRun.corrupted === 0 && dryRun.skipped === 0,
    `total ${dryRun.total} wouldRestore ${dryRun.moved} ${dryRun.text.slice(0, 120)}`);
  const afterDryRun = await call(dev.base, "GET", "/v1/content/qbank/cardiology/questions.json", { token: contentStudent });
  check("dry run wrote nothing (pack still absent)",
    afterDryRun.status !== 200 || !afterDryRun.text.includes("q-cardio-1"),
    `status ${afterDryRun.status}`);

  const contentRestoreRun = await contentRestore("restore", "default", contentRunId);
  check("content restore writes every object, none corrupted or skipped",
    contentRestoreRun.ok && contentRestoreRun.moved === contentKeys.length
      && contentRestoreRun.corrupted === 0 && contentRestoreRun.skipped === 0,
    `restored ${contentRestoreRun.moved}/${contentKeys.length} ${contentRestoreRun.text.slice(0, 120)}`);

  const returnedConfig = await call(dev.base, "GET", "/v1/config");
  check("instance config returns with the content restore",
    returnedConfig.status === 200 && returnedConfig.text.includes("Osler Local Trial"),
    `status ${returnedConfig.status}`);
  const returnedPack = await call(dev.base, "GET", "/v1/content/qbank/cardiology/questions.json", { token: contentStudent });
  check("pack body returns with the content restore",
    returnedPack.status === 200 && returnedPack.text.includes("q-cardio-1"),
    `status ${returnedPack.status}`);
  const returnedManifest = await call(dev.base, "GET", "/v1/content-manifests/qbank/manifest.json", { token: contentStudent });
  check("qbank manifest returns with the content restore",
    returnedManifest.status === 200 && returnedManifest.text.includes("cardiology"),
    `status ${returnedManifest.status}`);
  const returnedSearch = await call(dev.base, "GET", "/v1/search?q=1042", { token: contentStudent });
  check("qid 1042 resolves again after the content restore",
    returnedSearch.status === 200 && (returnedSearch.json?.items ?? []).some((i) => i.qid === "1042"),
    `status ${returnedSearch.status} ${returnedSearch.text.slice(0, 160)}`);
  // Restoring one cohort is not restoring the instance: the 2027 tree
  // stays absent until its own run is restored, on its own cohort path.
  const notYet2027 = await call(dev.base, "GET", "/v1/content/qbank/cardiology/questions.json", { token: contentStudent2027 });
  check("2027 pack still absent after only the default cohort was restored",
    notYet2027.status !== 200 || !notYet2027.text.includes("q-neuro-1"),
    `status ${notYet2027.status}`);
  const notYetSearch2027 = await call(dev.base, "GET", "/v1/search?q=2042", { token: contentStudent2027 });
  check("qid 2042 still empty after only the default cohort was restored",
    notYetSearch2027.status === 200 && !(notYetSearch2027.json?.items ?? []).some((i) => i.qid === "2042"),
    `status ${notYetSearch2027.status} ${notYetSearch2027.text.slice(0, 160)}`);

  const dryRun2027 = await contentRestore("restore-dry-run", "2027", contentRunId2027);
  check("2027 content restore dry run names every object and corrupts none",
    dryRun2027.ok && dryRun2027.total === contentKeys2027.length && dryRun2027.moved === contentKeys2027.length
      && dryRun2027.corrupted === 0 && dryRun2027.skipped === 0,
    `total ${dryRun2027.total} wouldRestore ${dryRun2027.moved} ${dryRun2027.text.slice(0, 120)}`);
  const contentRestoreRun2027 = await contentRestore("restore", "2027", contentRunId2027);
  check("2027 content restore writes every object, none corrupted or skipped",
    contentRestoreRun2027.ok && contentRestoreRun2027.moved === contentKeys2027.length
      && contentRestoreRun2027.corrupted === 0 && contentRestoreRun2027.skipped === 0,
    `restored ${contentRestoreRun2027.moved}/${contentKeys2027.length} ${contentRestoreRun2027.text.slice(0, 120)}`);
  const returnedPack2027 = await call(dev.base, "GET", "/v1/content/qbank/cardiology/questions.json", { token: contentStudent2027 });
  check("2027 pack body returns with its own content restore",
    returnedPack2027.status === 200 && returnedPack2027.text.includes("q-neuro-1")
      && !returnedPack2027.text.includes("q-cardio-1"),
    `status ${returnedPack2027.status}`);
  const returnedSearch2027 = await call(dev.base, "GET", "/v1/search?q=2042", { token: contentStudent2027 });
  check("qid 2042 resolves again after the 2027 content restore",
    returnedSearch2027.status === 200 && (returnedSearch2027.json?.items ?? []).some((i) => i.qid === "2042"),
    `status ${returnedSearch2027.status} ${returnedSearch2027.text.slice(0, 160)}`);
  const defaultAfter2027 = await call(dev.base, "GET", "/v1/content/qbank/cardiology/questions.json", { token: contentStudent });
  check("default pack unchanged by the 2027 restore at the same path",
    defaultAfter2027.status === 200 && defaultAfter2027.text.includes("q-cardio-1")
      && !defaultAfter2027.text.includes("q-neuro-1"),
    `status ${defaultAfter2027.status}`);
  const crossAfterRestore = await call(dev.base, "GET", "/c/default/v1/content/qbank/cardiology/questions.json", { token: contentStudent2027 });
  check("2027 student naming the default cohort is still refused after restore",
    crossAfterRestore.status === 403, `status ${crossAfterRestore.status}`);

  // Restoring both batches is still not restoring the instance: the
  // shared tree stays absent until its own run is restored.
  const notYetShared = await call(dev.base, "GET", "/c/shared/v1/content/qbank/cardiology/questions.json", { token: contentAdmin });
  check("shared pack still absent after only the batch cohorts were restored",
    notYetShared.status !== 200 || !notYetShared.text.includes("q-shared-1"),
    `status ${notYetShared.status}`);
  const crossDryRunShared = await call(dev.base, "POST", "/c/default/v1/admin/instance/content-backup", {
    token: contentAdmin, body: { action: "restore-dry-run", runId: contentRunIdShared },
  });
  check("restoring the shared run on the default cohort is refused",
    crossDryRunShared.status === 409 && crossDryRunShared.json?.reason === "cohort_mismatch",
    `status ${crossDryRunShared.status} ${crossDryRunShared.text.slice(0, 160)}`);
  const dryRunShared = await contentRestore("restore-dry-run", "shared", contentRunIdShared);
  check("shared content restore dry run names every object and corrupts none",
    dryRunShared.ok && dryRunShared.total === contentKeysShared.length && dryRunShared.moved === contentKeysShared.length
      && dryRunShared.corrupted === 0 && dryRunShared.skipped === 0,
    `total ${dryRunShared.total} wouldRestore ${dryRunShared.moved} ${dryRunShared.text.slice(0, 120)}`);
  const contentRestoreRunShared = await contentRestore("restore", "shared", contentRunIdShared);
  check("shared content restore writes every object, none corrupted or skipped",
    contentRestoreRunShared.ok && contentRestoreRunShared.moved === contentKeysShared.length
      && contentRestoreRunShared.corrupted === 0 && contentRestoreRunShared.skipped === 0,
    `restored ${contentRestoreRunShared.moved}/${contentKeysShared.length} ${contentRestoreRunShared.text.slice(0, 120)}`);
  const returnedSharedPack = await call(dev.base, "GET", "/c/shared/v1/content/qbank/cardiology/questions.json", { token: contentAdmin });
  check("shared pack body returns with its own content restore, batches' bytes untouched",
    returnedSharedPack.status === 200 && returnedSharedPack.text.includes("q-shared-1")
      && !returnedSharedPack.text.includes("q-cardio-1") && !returnedSharedPack.text.includes("q-neuro-1"),
    `status ${returnedSharedPack.status}`);
  const defaultAfterSharedRestore = await call(dev.base, "GET", "/v1/content/qbank/cardiology/questions.json", { token: contentStudent });
  check("default pack unchanged by the shared restore at the same path",
    defaultAfterSharedRestore.status === 200 && defaultAfterSharedRestore.text.includes("q-cardio-1")
      && !defaultAfterSharedRestore.text.includes("q-shared-1"),
    `status ${defaultAfterSharedRestore.status}`);
  const restoredWarnings = await call(dev.base, "GET", "/v1/admin/instance/content-backup", { token: contentAdmin });
  check("restored instance lists all three runs with no cohort-without-a-run warning",
    ["default", "2027", "shared"].every((cohort) =>
      (restoredWarnings.json?.runs ?? []).some((run) => run.cohort === cohort && run.complete === true))
      && !(restoredWarnings.json?.warnings ?? []).some((w) => w.code === "cohort_without_complete_run"),
    `warnings ${JSON.stringify(restoredWarnings.json?.warnings ?? []).slice(0, 200)}`);

  const returnedExams = await call(dev.base, "GET", "/v1/exams", { token: contentStudent });
  check("exam still listed after the content restore (exams engine back on in config)",
    returnedExams.status === 200 && returnedExams.text.includes(examId ?? "∅"),
    `status ${returnedExams.status} ${returnedExams.text.slice(0, 160)}`);
  await stopDev(dev);
  dev = null;

  const restoredAi = await startDev(restored, freePort(), {
    cwd: AI_WORKER, healthPath: "/health", healthHeaders: aiHeaders,
  });
  sideDevs.push(restoredAi);
  const restoredKeys = await call(restoredAi.base, "GET", "/keys/instance", { headers: aiHeaders });
  check("AI instance key survives backup/restore",
    restoredKeys.status === 200 && (restoredKeys.json?.providers ?? []).includes("google")
      && !restoredKeys.text.includes(fakeKey),
    `status ${restoredKeys.status} ${restoredKeys.text.slice(0, 120)}`);
  const keyDelete = await call(restoredAi.base, "DELETE", "/keys/instance", {
    headers: aiHeaders, body: { provider: "google" },
  });
  check("AI worker deletes the restored instance key", keyDelete.status === 200, `status ${keyDelete.status}`);
  await stopDev(restoredAi);
} finally {
  await stopDev(dev);
  for (const side of sideDevs) await stopDev(side);
  for (const { path, before } of devVarsFiles) {
    if (before) writeFileSync(path, before);
    else rmSync(path, { force: true });
  }
  for (const path of tempFiles) rmSync(path, { force: true });
  if (KEEP) console.log(`\nkept scratch at ${tmp}`);
  else rmSync(tmp, { recursive: true, force: true });
}

const failed = checks.filter((c) => !c.ok);
console.log(`\n${CLAIM}`);
console.log(`local instance trial: ${checks.length - failed.length}/${checks.length} checks passed`);
if (failed.length) {
  console.log(`failed: ${failed.map((c) => c.name).join("; ")}`);
  process.exit(1);
}
