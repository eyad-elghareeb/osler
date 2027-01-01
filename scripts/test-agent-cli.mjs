#!/usr/bin/env node
/**
 * Agent CLI contract tests (scripts/osler.mjs + docs/agent-operations.md).
 *
 * What an agent relies on, asserted here so it cannot rot silently:
 *   - every command answers --help with examples, exit 0;
 *   - the underlying operational scripts answer --help without doing work;
 *   - writes are dry-run plans until --live, and a plan changes nothing;
 *   - remote/destructive work refuses without --confirm <target> (exit 1);
 *   - a bad command line is exit 2, a refusal is exit 1, success is 0;
 *   - --json output parses and carries `ok`;
 *   - health / content pipeline / content backup+restore behave against a
 *     local mock Worker, including paging and the token-from-env rule;
 *   - every catalog command is documented in docs/agent-operations.md.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CLAIM = "runs: the agent CLI commands and a mock Worker, asserting help, dry-run, confirm, exit-code and JSON behaviour";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "scripts", "osler.mjs");

let passed = 0;
function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed += 1; console.log(`ok ${name}`); })
    .catch((error) => { console.error(`FAIL ${name}: ${error.message}`); process.exitCode = 1; throw error; });
}

function run(args, env = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    env: { ...process.env, OSLER_ADMIN_TOKEN: "", OSLER_API_URL: "", ...env },
    encoding: "utf8",
    timeout: 90_000,
  });
  return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** Async variant: the mock Worker lives in this process, so a blocking
 * spawnSync would starve it and every request would time out. */
function runAsync(args, env = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: ROOT,
      env: { ...process.env, OSLER_ADMIN_TOKEN: "", OSLER_API_URL: "", ...env },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 90_000);
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", rejectRun);
    child.on("close", (code) => { clearTimeout(timer); resolveRun({ code, stdout, stderr }); });
  });
}

async function runJsonAsync(args, env) {
  const result = await runAsync(args, env);
  let data;
  try { data = JSON.parse(result.stdout); } catch { assert.fail(`expected JSON, got: ${result.stdout} ${result.stderr}`); }
  return { ...result, data };
}

function runJson(args, env) {
  const result = run(args, env);
  let data;
  try { data = JSON.parse(result.stdout); } catch { assert.fail(`expected JSON, got: ${result.stdout} ${result.stderr}`); }
  return { ...result, data };
}

/* A mock Worker speaking just enough of the admin API. */
function mockWorker() {
  const calls = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const parsed = body ? JSON.parse(body) : {};
      calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: parsed });
      const json = (data, status = 200) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(data));
      };
      if (req.url === "/v1/health") return json({ ok: true, googleEnabled: true, turnstileEnabled: false });
      if (req.url === "/v1/admin/health") return json({ version: "build-test", database: { ok: true, users: 2, invites: 0 }, storage: { ok: true, bound: true }, now: 1 });
      if (req.url === "/v1/admin/content/pipeline/dry-run") return json({ ok: true, checked: 1, verdict: "clean", counts: { publishable: 1, blocked: 0 } });
      if (req.url === "/v1/admin/content/publish-batch") return json({ ok: true, batchId: "batch-1", published: ["content-files/qbank/pack.json"], failed: 0, remaining: 0, complete: true });
      if (req.url === "/v1/admin/content/batches") return json({ ok: true, batches: [{ id: "batch-1" }] });
      if (req.url === "/v1/admin/content/batches/batch-1/undo") return json({ ok: true, verdict: "clean" });
      if (req.url === "/v1/admin/instance/content-backup" && req.method === "GET") return json({ ok: true, binding: true, runs: [{ runId: "run-1" }] });
      if (req.url === "/v1/admin/instance/content-backup" && req.method === "POST") {
        const { action, cursor } = parsed;
        if (action === "start") return json({ ok: true, runId: "run-1", cursor: null, done: false, objects: 0 });
        if (action === "chunk") {
          return cursor
            ? json({ ok: true, runId: "run-1", cursor: null, done: true, objects: 3, totalBytes: 30 })
            : json({ ok: true, runId: "run-1", cursor: "page-2", done: false, objects: 2, totalBytes: 20 });
        }
        if (action === "verify") {
          return cursor
            ? json({ ok: true, checked: 1, hashed: 1, sizeChecked: 0, missing: [], mismatched: [], complete: true, done: true, nextCursor: null })
            : json({ ok: true, checked: 2, hashed: 1, sizeChecked: 1, missing: [], mismatched: [], complete: true, done: false, nextCursor: "2" });
        }
        if (action === "restore-dry-run" || action === "restore") {
          const dry = action === "restore-dry-run";
          return cursor
            ? json({ ok: true, dryRun: dry, restored: dry ? 0 : 1, wouldRestore: ["c"], skipped: 0, corrupted: [], nextCursor: null, done: true, total: 3 })
            : json({ ok: true, dryRun: dry, restored: dry ? 0 : 2, wouldRestore: ["a", "b"], skipped: 0, corrupted: [], nextCursor: "2", done: false, total: 3 });
        }
      }
      return json({ error: "not found" }, 404);
    });
  });
  return new Promise((resolveServer) => {
    server.listen(0, "127.0.0.1", () => resolveServer({ server, calls, base: `http://127.0.0.1:${server.address().port}` }));
  });
}

const COMMANDS = ["ops", "setup", "local", "verify", "health", "deploy", "migrate", "content", "backup", "restore"];

await check("top-level --help lists every command and exit codes", () => {
  const { code, stdout } = run(["--help"]);
  assert.equal(code, 0);
  for (const command of COMMANDS) assert.match(stdout, new RegExp(`\\b${command}\\b`));
  assert.match(stdout, /Exit codes: 0/);
});

await check("every command --help answers with examples, exit 0", () => {
  for (const command of COMMANDS) {
    const { code, stdout } = run([command, "--help"]);
    assert.equal(code, 0, `${command} --help exit`);
    assert.match(stdout, /Usage:/, `${command} usage`);
    assert.match(stdout, /Examples:/, `${command} examples`);
  }
});

await check("underlying operational scripts answer --help without working", () => {
  const scripts = [
    "scripts/check-deploy.mjs", "scripts/deploy-pages.mjs", "scripts/cloudflare-init.js",
    "scripts/generate-content-manifests.js", "scripts/upload-content-to-r2.js",
    "scripts/merge-dev.mjs", "scripts/d1-logical-backup.mjs",
    "cloudflare/worker/scripts/restore-rehearsal.mjs",
  ];
  for (const script of scripts) {
    const result = spawnSync(process.execPath, [join(ROOT, script), "--help"], { cwd: ROOT, encoding: "utf8", timeout: 60_000 });
    assert.equal(result.status, 0, `${script} --help exit`);
    assert.match(result.stdout, /Usage:/, `${script} usage`);
  }
});

await check("ops --json catalog is complete and documented", () => {
  const { code, data } = runJson(["ops", "--json"]);
  assert.equal(code, 0);
  assert.equal(data.ok, true);
  assert.ok(data.operations.length >= 14, "catalog covers every operation area");
  const docs = readFileSync(join(ROOT, "docs", "agent-operations.md"), "utf8");
  for (const op of data.operations) {
    const head = op.command.split(" ")[0];
    assert.ok(docs.includes(`osler ${head}`), `docs/agent-operations.md documents "osler ${head}" (${op.command})`);
  }
  const agents = readFileSync(join(ROOT, "AGENTS.md"), "utf8");
  assert.ok(agents.includes("agent-operations.md"), "AGENTS.md points at the operations index");
});

await check("setup check --json reports checks and exits 0 on a sane checkout", () => {
  const { code, data } = runJson(["setup", "check", "--json"]);
  assert.equal(code, 0);
  assert.equal(data.ok, true);
  assert.ok(data.checks.some((c) => c.name === "node" && c.ok));
});

await check("writes are dry-run plans until --live", () => {
  for (const args of [
    ["local", "full", "--json"],
    ["deploy", "pages", "--json"],
    ["deploy", "worker", "--json"],
    ["migrate", "apply", "--json"],
    ["migrate", "apply", "--remote", "--json"],
    ["content", "manifests", "--json"],
    ["backup", "d1", "--output", "/tmp/osler-test-backup", "--json"],
    ["restore", "d1", "--backup", "/tmp/osler-test-backup", "--json"],
    ["backup", "rehearsal", "--json"],
    ["verify", "--dry-run", "--json"],
  ]) {
    const { code, data } = runJson(args);
    assert.equal(code, 0, `${args.join(" ")} exit`);
    const plans = data.results ?? [data];
    assert.ok(plans.every((plan) => plan.dryRun === true), `${args.join(" ")} is a plan`);
    assert.ok(plans.every((plan) => plan.command), `${args.join(" ")} names the command it would run`);
  }
});

await check("bad command line is exit 2, refusal is exit 1", () => {
  assert.equal(run(["bogus"]).code, 2);
  assert.equal(run(["migrate", "bogus"]).code, 2);
  assert.equal(run(["content", "publish", "--json"]).code, 2, "publish without --key");
  assert.equal(run(["backup", "d1", "--json"]).code, 2, "backup without --output");
  const remote = runJson(["migrate", "apply", "--remote", "--live", "--json"]);
  assert.equal(remote.code, 1, "remote apply without --confirm refuses");
  assert.match(remote.data.error, /--confirm osler-cloud/);
  const restoreRemote = runJson(["restore", "d1", "--backup", "/tmp/x", "--remote", "--live", "--json"]);
  assert.equal(restoreRemote.code, 1, "remote restore refuses");
});

await check("health, pipeline and content backup/restore against a mock Worker", async () => {
  const { server, calls, base } = await mockWorker();
  try {
    const env = { OSLER_ADMIN_TOKEN: "test-token" };

    let result = await runJsonAsync(["health", "--url", base, "--json"]);
    assert.equal(result.code, 0);
    assert.equal(result.data.health.ok, true);

    result = await runJsonAsync(["health", "--url", base, "--admin", "--json"], env);
    assert.equal(result.code, 0);
    assert.equal(result.data.health.database.users, 2);

    result = await runJsonAsync(["health", "--url", base, "--admin", "--json"]);
    assert.equal(result.code, 1, "admin health without a token refuses");
    assert.match(result.data.error, /OSLER_ADMIN_TOKEN/);

    result = await runJsonAsync(["content", "dry-run", "--url", base, "--json"], env);
    assert.equal(result.code, 0);
    assert.equal(result.data.verdict, "clean");

    result = await runJsonAsync(["content", "publish", "--url", base, "--key", "content-staging/qbank/pack.json", "--json"], env);
    assert.equal(result.code, 0);
    assert.equal(result.data.dryRun, true, "publish without --live is a plan");
    assert.ok(!calls.some((c) => c.url.includes("publish-batch")), "plan made no publish call");

    result = await runJsonAsync(["content", "publish", "--url", base, "--key", "content-staging/qbank/pack.json", "--live", "--json"], env);
    assert.equal(result.code, 0);
    assert.equal(result.data.batchId, "batch-1");

    result = await runJsonAsync(["content", "batches", "--url", base, "--json"], env);
    assert.equal(result.data.batches[0].id, "batch-1");

    result = await runJsonAsync(["content", "undo", "--url", base, "--batch", "batch-1", "--live", "--json"], env);
    assert.equal(result.code, 0);
    assert.equal(result.data.verdict, "clean");

    result = await runJsonAsync(["backup", "status", "--url", base, "--json"], env);
    assert.equal(result.code, 0);
    assert.equal(result.data.binding, true);

    result = await runJsonAsync(["backup", "content", "--url", base, "--json"], env);
    assert.equal(result.data.dryRun, true, "content backup without --live is a plan");

    result = await runJsonAsync(["backup", "content", "--url", base, "--live", "--json"], env);
    assert.equal(result.code, 0);
    assert.equal(result.data.runId, "run-1");
    assert.equal(result.data.objects, 3, "chunk loop ran to done");

    result = await runJsonAsync(["backup", "verify", "--url", base, "--run", "run-1", "--json"], env);
    assert.equal(result.code, 0);
    assert.equal(result.data.checked, 3, "verify aggregated both pages");

    result = await runJsonAsync(["restore", "content", "--url", base, "--run", "run-1", "--json"], env);
    assert.equal(result.code, 0);
    assert.equal(result.data.dryRun, true);
    assert.equal(result.data.wouldRestore, 3, "dry-run aggregated both pages");
    assert.ok(!calls.some((c) => c.body.action === "restore"), "dry-run wrote nothing");

    result = await runJsonAsync(["restore", "content", "--url", base, "--run", "run-1", "--live", "--json"], env);
    assert.equal(result.code, 1, "restore without --confirm refuses");

    result = await runJsonAsync(["restore", "content", "--url", base, "--run", "run-1", "--live", "--confirm", "run-1", "--json"], env);
    assert.equal(result.code, 0);
    assert.equal(result.data.restored, 3, "restore aggregated both pages");

    assert.ok(calls.every((c) => !c.url.includes("test-token")), "token never in a URL");
    assert.ok(calls.filter((c) => c.url.includes("/admin/")).every((c) => c.auth === "Bearer test-token"), "token sent as a header");
  } finally {
    server.close();
  }
});

await check("health against a dead instance is exit 1, not a crash", () => {
  const { code, data } = runJson(["health", "--url", "http://127.0.0.1:9", "--json"]);
  assert.equal(code, 1);
  assert.equal(data.ok, false);
});

await check("a repeated single-value option refuses instead of silently retargeting", () => {
  // Duplicate --url/--db used to collapse to an array optStr() read as
  // absent, so the command fell back to the configured instance / the
  // default database — a different target than either value named.
  for (const args of [
    ["content", "batches", "--url", "https://a.example", "--url", "https://b.example", "--json"],
    ["migrate", "apply", "--remote", "--live", "--db", "prod", "--db", "other", "--confirm", "osler-cloud", "--json"],
    ["backup", "d1", "--output", "/tmp/a", "--output", "/tmp/b", "--json"],
    ["local", "full", "--live", "--live", "--json"],
  ]) {
    const { code, data } = runJson(args, { OSLER_ADMIN_TOKEN: "test-token" });
    assert.equal(code, 2, `${args.join(" ")} exit`);
    assert.match(data.error, /more than once/);
  }
  // --key is the one repeatable option and still repeats.
  const { code, data } = runJson(
    ["content", "publish", "--url", "https://a.example", "--key", "k1", "--key", "k2", "--json"],
    { OSLER_ADMIN_TOKEN: "test-token" },
  );
  assert.equal(code, 0);
  assert.deepEqual(data.keys, ["k1", "k2"]);
});

await check("the admin token never rides plaintext http or a credentialed URL", () => {
  const env = { OSLER_ADMIN_TOKEN: "test-token" };
  const plain = runJson(["health", "--admin", "--url", "http://instance.example", "--json"], env);
  assert.equal(plain.code, 1);
  assert.match(plain.data.error, /https/);
  const credentialed = runJson(["content", "batches", "--url", "https://user:pass@instance.example", "--json"], env);
  assert.equal(credentialed.code, 2);
  assert.match(credentialed.data.error, /credentials/);
  assert.ok(!credentialed.stdout.includes("pass"), "the password is not echoed back");
  const queried = runJson(["content", "batches", "--url", "https://instance.example/?x=1", "--json"], env);
  assert.equal(queried.code, 2);
});

await check("windows shell metacharacters and secret inheritance are refused by construction", async () => {
  const { windowsShellRefusal, childEnv } = await import("./osler.mjs");
  // spawnSync shell:true on Windows re-parses args through cmd.exe, so
  // an argument carrying cmd syntax must never reach it.
  assert.equal(windowsShellRefusal(["wrangler", "d1", "migrations", "list", "osler-cloud"]), null);
  for (const bad of ["x & calc", "x|calc", "x%PATH%", 'x"y', "x^y", "x\ny"]) {
    assert.ok(windowsShellRefusal(["--db", bad]), bad);
  }
  // Delegated commands (npm ci above all: dependency lifecycle scripts)
  // must not inherit the instance credentials.
  const env = childEnv({ OSLER_ADMIN_TOKEN: "t", OSLER_ADMIN_PASS: "p", OSLER_ADMIN_USER: "u", PATH: "/bin" });
  assert.equal(env.OSLER_ADMIN_TOKEN, undefined);
  assert.equal(env.OSLER_ADMIN_PASS, undefined);
  assert.equal(env.OSLER_ADMIN_USER, undefined);
  assert.equal(env.PATH, "/bin");
  const kept = childEnv(
    { OSLER_ADMIN_TOKEN: "t", OSLER_ADMIN_PASS: "p", OSLER_ADMIN_USER: "u" },
    ["OSLER_ADMIN_USER", "OSLER_ADMIN_PASS"],
  );
  assert.equal(kept.OSLER_ADMIN_USER, "u");
  assert.equal(kept.OSLER_ADMIN_PASS, "p");
  assert.equal(kept.OSLER_ADMIN_TOKEN, undefined);
});

console.log(`PASS agent CLI: ${passed} checks (help, dry-run defaults, confirm refusals, exit codes, JSON, mock-Worker health/pipeline/backup/restore, docs index)`);
