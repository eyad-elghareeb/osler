#!/usr/bin/env node
/**
 * Worker-only hosting, verified end to end against a real build — locally, with
 * no Cloudflare credential and no deploy.
 *
 * `check-built-config.mjs` proves the artifact carries the baked public config
 * and not the config document. That is necessary and not sufficient: it never
 * asks whether the Worker can actually *serve* that artifact, which is the mode
 * an instance switches to when `out/` exists at deploy time (the `[assets]`
 * block `cloudflare/worker/scripts/deploy.mjs` adds for one run). Two things
 * only a served request can show:
 *
 *   - `/` comes back 200 with the instance's own site name in it, so the assets
 *     are the build that was checked and not an older or empty one;
 *   - `/osler.config.json` comes back 404 with a body that is not the app, so
 *     the config document is not reachable and no catch-all is answering for it.
 *
 * The server is `wrangler dev` on the Worker's own config plus the same
 * `[assets]` block the deploy writes, so the run exercises the real fetch
 * handler (RSC rewrite, 404 page, `/v1/*`) rather than an assets-only server.
 *
 *   node scripts/verify-worker-hosting.mjs [--out out] [--summary-file FILE]
 *
 * The summary file takes a markdown table, so a red job says which fact failed
 * rather than which step did.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { request as httpRequest } from "node:http";
import { NPX, NPX_SHELL } from "./lib/npx.mjs";
import { assetsBlock } from "./lib/worker-assets.mjs";
import { checkBuiltConfig } from "./check-built-config.mjs";

const argOf = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
};
const outDir = argOf("--out", "out");
const summaryFile = argOf("--summary-file", "");
const port = Number(process.env.VERIFY_PORT ?? 8791);
const workerDir = "cloudflare/worker";
const configPath = join(workerDir, ".wrangler.verify.toml");
const READY_TIMEOUT_MS = Number(process.env.VERIFY_READY_TIMEOUT_MS ?? 90_000);

const assertions = [];
const check = (name, ok, detail = "") => assertions.push({ name, ok: !!ok, detail });

/* ── 1. the build exists at all ──────────────────────────────────── */

const indexPath = join(outDir, "index.html");
const indexExists = existsSync(indexPath) && statSync(indexPath).size > 0;
check(
  "build-artifact-present",
  indexExists,
  `${indexPath} is missing or empty: the build step produced nothing, so there is nothing to verify`,
);

if (!indexExists) {
  finish();
}

/* ── 2. the artifact's config invariant ─────────────────────────── */

const artifact = checkBuiltConfig({ outDir });
for (const line of artifact.failures) check("artifact-config", false, line);
for (const line of artifact.passes) check(`artifact-config: ${line}`, true);

const siteName = (() => {
  try {
    return JSON.parse(readFileSync(join("public", "osler.config.json"), "utf8"))?.site?.name ?? "";
  } catch {
    return "";
  }
})();
check("site-name-known", !!siteName, "public/osler.config.json has no site.name, so the served name cannot be asserted");

/* ── 3. serve the artifact through the Worker ────────────────────── */

const base = readFileSync(join(workerDir, "wrangler.toml"), "utf8");
writeFileSync(configPath, base + assetsBlock({ dir: "../../out" }));

// `wrangler dev` runs the Worker locally; it needs no Cloudflare credential.
// It does need the Worker's own JWT_SECRET to get past the "Worker is not
// configured" 503 at the top of the fetch handler - that is an app secret, not
// a Cloudflare credential, and a throwaway value is the documented local-dev
// setup. Without it every non-asset path answers 503, which would make the 404
// assertion below meaningless (it would pass for the wrong reason).
const child = spawn(
  NPX,
  [
    "wrangler",
    "dev",
    "--config",
    ".wrangler.verify.toml",
    "--port",
    String(port),
    "--ip",
    "127.0.0.1",
    "--var",
    `JWT_SECRET:verify-worker-hosting-${process.pid}`,
  ],
  {
    cwd: workerDir,
    shell: NPX_SHELL,
    stdio: ["ignore", "pipe", "pipe"],
  },
);
let serverLog = "";
child.stdout.on("data", (d) => (serverLog += d));
child.stderr.on("data", (d) => (serverLog += d));

const origin = `http://127.0.0.1:${port}`;

/**
 * `Sec-Fetch-Mode` is a forbidden header name for `fetch`, so undici drops it
 * silently and a fetch-based probe can never look like a browser navigation to
 * the asset layer. SPA catch-all handling keys on exactly that header, so a
 * fetch probe would pass a build that serves index.html for every path.
 * `node:http` sends what it is given.
 */
function httpGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: "GET", headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
    });
    req.on("error", reject);
    req.setTimeout(15_000, () => req.destroy(new Error(`timeout on ${url}`)));
    req.end();
  });
}

/** A browser navigation: what a person typing a URL sends. */
const navigate = (path) => httpGet(origin + path, { accept: "text/html", "sec-fetch-mode": "navigate" });
/** A program: what a script, an XHR or a fetch sends. */
const get = (path) => httpGet(origin + path, { accept: "*/*" });

try {
  const ready = await waitForServer(origin, READY_TIMEOUT_MS);
  check(
    "worker-serves-requests",
    ready,
    ready ? `${origin} answered within ${READY_TIMEOUT_MS} ms` : `wrangler dev never answered on ${origin}. Log tail:\n${serverLog.slice(-1500)}`,
  );

  if (ready) {
    const root = await get("/");
    check("root-200", root.status === 200, `GET / returned ${root.status}`);
    check(
      "root-carries-site-name",
      !!siteName && root.body.includes(siteName),
      `the served HTML does not contain "${siteName}": the Worker is not serving this build`,
    );

    const configDoc = await navigate("/osler.config.json");
    check(
      "config-document-404",
      configDoc.status === 404,
      `a navigation to /osler.config.json returned ${configDoc.status}: the instance config is being served`,
    );
    // What makes a body the config document is its schema marker, not the
    // site name: the assets layer answers a missing path with the app's own
    // 404 page, and that page is rendered inside the same shell, so its title
    // and flight data carry the site name while serving no config at all. The
    // site-name assertion was therefore failing a correct 404 - the guard was
    // red for the wrong reason, which is worse than not having it.
    check(
      "config-document-body-is-not-the-config",
      !configDoc.body.includes('"schemaVersion"'),
      "the response body still carries the config document's schemaVersion marker, so something is answering for it",
    );

    // The same path asked for as a program: it must not be served either, and
    // a JSON error body is fine here because nothing renders it.
    const configXhr = await get("/osler.config.json");
    check(
      "config-document-not-served-to-xhr",
      configXhr.status !== 200 && !configXhr.body.includes('"schemaVersion"'),
      `GET /osler.config.json (Accept: */*) returned ${configXhr.status} with ${configXhr.body.slice(0, 80)}`,
    );

    // The API route proves the Worker script is the one serving, not an
    // assets-only server that happens to answer /.
    const health = await get("/v1/health");
    check("worker-api-answers", health.status === 200, `GET /v1/health returned ${health.status}`);
  }
} finally {
  child.kill("SIGTERM");
  setTimeout(() => child.kill("SIGKILL"), 2000).unref?.();
  try {
    rmSync(configPath, { force: true });
  } catch {
    // a leftover temp config is ignored by git and rewritten next run
  }
}

finish();

/* ── helpers ─────────────────────────────────────────────────────── */

async function waitForServer(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url + "/", { redirect: "manual" });
      if (res.status > 0) return true;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

function finish() {
  const failed = assertions.filter((a) => !a.ok);
  for (const a of assertions) {
    // `detail` is the failure explanation, so it is printed only when the
    // assertion fails; a passing line states the fact it established.
    if (a.ok) console.log(`  ok   ${a.name}`);
    else console.error(`  FAIL ${a.name}${a.detail ? ` :: ${a.detail}` : ""}`);
  }

  if (summaryFile) {
    const lines = [
      "### Worker-only hosting: served artifact",
      "",
      "| assertion | result | detail |",
      "| --- | --- | --- |",
      ...assertions.map(
        (a) => `| \`${a.name}\` | ${a.ok ? "pass" : "**fail**"} | ${String(a.detail).replace(/\|/g, "\\|").replace(/\n/g, " ").slice(0, 300)} |`,
      ),
      "",
      failed.length ? `**${failed.length} failed: ${failed.map((a) => a.name).join(", ")}**` : "All assertions passed.",
      "",
    ].join("\n");
    try {
      appendFileSync(summaryFile, lines + "\n");
    } catch (error) {
      console.error(`could not write the job summary: ${error.message}`);
    }
  }

  if (failed.length) {
    console.error(`\nverify-worker-hosting: ${failed.length} problem${failed.length === 1 ? "" : "s"} (${failed.map((a) => a.name).join(", ")}).`);
  } else {
    console.log("\nverify-worker-hosting: the Worker serves this build, with the baked config and no config document.");
  }
  // The dev server's stdio streams keep the event loop alive, so a successful
  // run would otherwise hang here forever (a CI job that never finishes is
  // worse than a red one).
  process.exit(failed.length ? 1 : 0);
}
