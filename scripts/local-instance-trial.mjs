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
 *    question-bank listing, and a cohort reassignment.
 * 3. **Restart persistence.** The dev server stops and starts again on the
 *    same `--persist-to` directory; the account and the published pack are
 *    still there.
 * 4. **Upgrade in place.** A second instance built only to core 0018 +
 *    exams 0002 (pre-cohort), seeded with a legacy admin, student and sync
 *    document, then migrated to head with the shipped config and served:
 *    the legacy student still logs in and still reads their sync data.
 *
 * Everything lives in one temp directory, deleted on success (`--keep`
 * keeps it and prints the path). The only file touched in the tree is
 * `cloudflare/worker/.dev.vars` (gitignored), restored byte-for-byte after.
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

const CLAIM = "runs: a fresh local instance and a pre-cohort upgrade through the real wrangler CLI and dev server over HTTP";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WORKER = join(ROOT, "cloudflare", "worker");
const WRANGLER = join(WORKER, "node_modules", ".bin", "wrangler");
const KEEP = process.argv.includes("--keep");
const ORIGIN = "http://localhost:3000";
const ADMIN = { username: "trial_admin", password: "TrialAdmin#2026" };
const STUDENT = { username: "trial_student", password: "TrialStudent#2026" };
const LEGACY = { username: "legacy_student", password: "LegacyStudent#2026" };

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

async function startDev(persist, port) {
  const child = spawn(
    WRANGLER,
    ["dev", "--local", "--persist-to", persist, "--port", String(port), "--ip", "127.0.0.1"],
    { cwd: WORKER, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let log = "";
  child.stdout.on("data", (d) => { log += d; });
  child.stderr.on("data", (d) => { log += d; });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 600_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`wrangler dev exited ${child.exitCode}:\n${log.slice(-3000)}`);
    try {
      const res = await fetch(`${base}/v1/health`, { signal: AbortSignal.timeout(3000) });
      if (res.ok) return { child, base, log: () => log };
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  child.kill("SIGKILL");
  throw new Error(`wrangler dev did not answer /v1/health in 600s:\n${log.slice(-3000)}`);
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

async function call(base, method, path, { body, token } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      origin: ORIGIN,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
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
const devVarsPath = join(WORKER, ".dev.vars");
const devVarsBefore = existsSync(devVarsPath) ? readFileSync(devVarsPath) : null;
let dev = null;

try {
  writeFileSync(devVarsPath, `JWT_SECRET=${b64url(randomBytes(48))}\n`);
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
} finally {
  await stopDev(dev);
  if (devVarsBefore) writeFileSync(devVarsPath, devVarsBefore);
  else rmSync(devVarsPath, { force: true });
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
