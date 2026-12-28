#!/usr/bin/env node
/**
 * Post-deploy check. Run after EVERY manual deploy, before telling anyone
 * the deploy worked. A red check means the deploy FAILED: fix it and
 * re-run until green; do not report success on a red check.
 *
 *   node scripts/check-post-deploy.mjs                 # defaults to TEST
 *   node scripts/check-post-deploy.mjs --url https://<frontend-origin>
 *   node scripts/check-post-deploy.mjs --url https://<frontend> \
 *        --api-url https://<worker>                    # Pages split
 *   npm run check:post-deploy -- --json
 *   node scripts/check-post-deploy.mjs --url https://<fork-origin> \
 *        --allow-empty-content --expect-commit <git-sha>   # fork push-deploy
 *
 * Why this exists: a manual TEST deploy once shipped three silent
 * breakages at once — the page downloaded instead of rendering
 * (Content-Type: application/octet-stream), the app booted in local
 * mode (cloud disabled in the baked config, so sign-in/sync were off),
 * and the admin saw zero content. Every deploy command exited 0. This
 * check asserts what a visitor and the admin actually get:
 *
 *   1. GET / renders: 200, Content-Type text/html (never
 *      application/octet-stream), no attachment disposition, HTML body.
 *   2. The backend is connected: GET /v1/health and GET /v1/config
 *      return 200, health says ok:true.
 *   3. Cloud is enabled in the config baked into the shipped bundle
 *      (not local mode): "cloud":{"enabled":true,"apiUrl":...} with an
 *      apiUrl that is "same-origin" or points at the API origin.
 *   4. Content is not zero: the curriculum the admin published (served
 *      by /v1/config, what the app and admin panel show) has courses,
 *      tree nodes and content links. With OSLER_ADMIN_TOKEN in the
 *      environment (never argv), GET /v1/admin/stats must also return
 *      200 with contentCount > 0. A brand-new fork legitimately has no
 *      published content yet, so --allow-empty-content (only that flag;
 *      the default stays strict) turns zero content into a pass. It never
 *      relaxes the render, health or cloud checks.
 *   5. With --expect-commit <sha>, /v1/health must report that buildCommit:
 *      the commit that was pushed is the commit that is serving, not the
 *      previous deploy still answering.
 *
 * The manual deploy scripts (scripts/deploy-pages.mjs and
 * cloudflare/worker/scripts/deploy.mjs) run this automatically after a
 * successful deploy when OSLER_POST_DEPLOY_URL is set, or when the built
 * config's site.url is the TEST origin; a red check fails the deploy
 * command. Any other manual deploy: run it by hand as the last step.
 * OSLER_POST_DEPLOY_CHECK=off is the one opt-out, for a caller that runs
 * this check itself as its own step (the fork push-deploy workflow, which
 * needs --allow-empty-content and --expect-commit); it is never a way to
 * skip verification altogether.
 *
 * Exit 0 = deploy verified, 1 = a check failed (printed), 2 = usage.
 * Read-only: only GET requests, no credentials unless the admin token
 * is provided through the environment.
 */
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const TEST_ORIGIN = "https://osler-trial.osler-trial-eyad.workers.dev";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function normalizeOrigin(value, label) {
  let url;
  try {
    url = new URL(String(value ?? "").trim());
  } catch {
    throw new Error(`${label} is not a valid URL: ${JSON.stringify(value)}`);
  }
  if (url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") {
    throw new Error(`${label} must be https (got ${url.protocol}//${url.host})`);
  }
  // The instance holding real student data is completely off limits,
  // including read-only probes from a deploy script.
  if (/osler-mu61/i.test(url.hostname)) {
    throw new Error(`refusing to probe ${url.hostname}: that instance is off limits`);
  }
  return url.origin;
}

async function get(fetchImpl, url, { headers = {}, timeoutMs = 20_000 } = {}) {
  const response = await fetchImpl(url, {
    method: "GET",
    redirect: "follow",
    headers: { accept: "text/html,application/json", ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, text };
}

function countCurriculum(curriculum) {
  let nodes = 0;
  let links = 0;
  const walk = (list) => {
    for (const node of list ?? []) {
      nodes += 1;
      links += Array.isArray(node?.links) ? node.links.length : 0;
      walk(node?.children);
    }
  };
  walk(curriculum?.tree);
  return {
    courses: Array.isArray(curriculum?.courses) ? curriculum.courses.length : 0,
    treeRoots: Array.isArray(curriculum?.tree) ? curriculum.tree.length : 0,
    nodes,
    links,
  };
}

/**
 * Find the baked public config's cloud block in the HTML or in a shipped
 * JS chunk. Next inlines it as a JS string literal, so quotes may be
 * backslash-escaped in the chunk bytes; accept both spellings.
 */
export function findBakedCloud(text) {
  for (const candidate of [text, text.replace(/\\"/g, '"')]) {
    const match = candidate.match(
      /"cloud"\s*:\s*\{\s*"enabled"\s*:\s*(true|false)(?:\s*,\s*"apiUrl"\s*:\s*"([^"]*)")?/,
    );
    if (match) return { enabled: match[1] === "true", apiUrl: match[2] ?? "" };
  }
  return null;
}

/** A reported commit matches the expected one exactly, or as its short form. */
export function commitMatches(reported, expected) {
  const a = String(reported ?? "").trim().toLowerCase();
  const b = String(expected ?? "").trim().toLowerCase();
  if (!a || !b) return false;
  return a === b || (a.length >= 7 && b.startsWith(a)) || (b.length >= 7 && a.startsWith(b));
}

async function checkOnce({ origin, apiOrigin, adminToken, fetchImpl, allowEmptyContent = false, expectCommit = "" }) {
  const passes = [];
  const failures = [];
  const details = {};

  // 1. The page renders instead of downloading.
  let html = "";
  try {
    const page = await get(fetchImpl, `${origin}/`);
    html = page.text;
    const contentType = (page.headers.get("content-type") ?? "").toLowerCase();
    const disposition = (page.headers.get("content-disposition") ?? "").toLowerCase();
    details.page = { status: page.status, contentType, bytes: html.length };
    if (page.status !== 200) {
      failures.push(`GET / returned ${page.status}, expected 200`);
    } else if (!contentType.startsWith("text/html")) {
      failures.push(
        `GET / Content-Type is ${JSON.stringify(contentType)}, expected text/html — ` +
          `the browser downloads the page instead of rendering it`,
      );
    } else if (disposition.includes("attachment")) {
      failures.push(`GET / sends Content-Disposition: attachment — the page downloads instead of rendering`);
    } else if (!/<!doctype html|<html[\s>]/i.test(html)) {
      failures.push(`GET / is text/html but the body is not an HTML document`);
    } else {
      passes.push(`GET / renders (200, ${contentType}, ${html.length} bytes)`);
    }
  } catch (error) {
    failures.push(`GET / failed: ${error.message}`);
  }

  // 2. The backend answers on the API origin.
  try {
    const health = await get(fetchImpl, `${apiOrigin}/v1/health`);
    let body = null;
    try { body = JSON.parse(health.text); } catch { /* reported below */ }
    const buildCommit = typeof body?.buildCommit === "string" ? body.buildCommit : "";
    details.health = { status: health.status, ok: body?.ok === true, buildCommit: buildCommit || null };
    if (health.status !== 200) {
      failures.push(`GET /v1/health returned ${health.status}, expected 200`);
    } else if (body?.ok !== true) {
      failures.push(`GET /v1/health did not say ok:true (body: ${health.text.slice(0, 120)})`);
    } else if (expectCommit && !commitMatches(buildCommit, expectCommit)) {
      failures.push(
        `GET /v1/health reports buildCommit ${JSON.stringify(buildCommit || null)}, expected ${expectCommit} — ` +
          `the previous deploy is still serving (health is edge-cached for 60s, so a fresh deploy may need the retries)`,
      );
    } else {
      passes.push(
        expectCommit
          ? `GET /v1/health is 200 with ok:true and buildCommit ${buildCommit}`
          : `GET /v1/health is 200 with ok:true`,
      );
    }
  } catch (error) {
    failures.push(`GET /v1/health failed: ${error.message}`);
  }

  let config = null;
  try {
    const response = await get(fetchImpl, `${apiOrigin}/v1/config`);
    try { config = JSON.parse(response.text); } catch { /* reported below */ }
    details.config = { status: response.status, bytes: response.text.length };
    if (response.status !== 200) {
      failures.push(`GET /v1/config returned ${response.status}, expected 200`);
    } else if (!config || typeof config !== "object") {
      failures.push(`GET /v1/config is 200 but not a JSON object`);
    } else {
      passes.push(`GET /v1/config is 200 (${response.text.length} bytes)`);
    }
  } catch (error) {
    failures.push(`GET /v1/config failed: ${error.message}`);
  }

  // 3. Cloud is enabled in the shipped bundle (not local mode).
  let cloud = html ? findBakedCloud(html) : null;
  if (!cloud && html) {
    const chunkPaths = [...new Set(
      [...html.matchAll(/(?:src|href)="(\/_next\/static\/[^"]+\.js)"/g)].map((m) => m[1]),
    )].slice(0, 40);
    for (const path of chunkPaths) {
      try {
        const chunk = await get(fetchImpl, `${origin}${path}`);
        if (chunk.status === 200) cloud = findBakedCloud(chunk.text);
      } catch { /* a missing chunk is reported via cloud === null below */ }
      if (cloud) break;
    }
  }
  details.cloud = cloud;
  if (!cloud) {
    failures.push(
      `no baked cloud config found in the shipped bundle — the app boots on ` +
        `upstream defaults (local mode, sign-in and sync off)`,
    );
  } else if (!cloud.enabled) {
    failures.push(`baked cloud.enabled is false — the app is in local mode, sign-in and sync are off`);
  } else if (cloud.apiUrl !== "same-origin" && normalizeOriginSafe(cloud.apiUrl) !== apiOrigin) {
    failures.push(
      `baked cloud.apiUrl is ${JSON.stringify(cloud.apiUrl)}, which does not point at ` +
        `the API origin ${apiOrigin} — the app talks to the wrong backend (or none)`,
    );
  } else {
    passes.push(`cloud is enabled in the shipped bundle (apiUrl: ${cloud.apiUrl})`);
  }

  // 4. The admin's published content is not zero.
  if (config) {
    const counts = countCurriculum(config.curriculum);
    details.content = counts;
    if (counts.courses === 0 || counts.treeRoots === 0 || counts.nodes === 0 || counts.links === 0) {
      const zero =
        `published content is zero (courses=${counts.courses}, tree roots=${counts.treeRoots}, ` +
        `nodes=${counts.nodes}, content links=${counts.links})`;
      if (allowEmptyContent) {
        passes.push(`${zero} — allowed by --allow-empty-content (a fresh instance before its first publish)`);
      } else {
        failures.push(`${zero} — the admin sees an empty instance`);
      }
    } else {
      passes.push(
        `published content is present (courses=${counts.courses}, nodes=${counts.nodes}, content links=${counts.links})`,
      );
    }
  }

  if (adminToken) {
    try {
      const stats = await get(fetchImpl, `${apiOrigin}/v1/admin/stats`, {
        headers: { authorization: `Bearer ${adminToken}` },
      });
      let body = null;
      try { body = JSON.parse(stats.text); } catch { /* reported below */ }
      details.adminStats = { status: stats.status, contentCount: body?.contentCount, publishedCount: body?.publishedCount };
      if (stats.status !== 200) {
        failures.push(`GET /v1/admin/stats returned ${stats.status}, expected 200 (admin token rejected?)`);
      } else if (!(body?.contentCount > 0) && !allowEmptyContent) {
        failures.push(`admin stats contentCount is ${JSON.stringify(body?.contentCount)} — the admin sees zero content`);
      } else {
        passes.push(`admin stats: contentCount=${body.contentCount}, publishedCount=${body.publishedCount}`);
      }
    } catch (error) {
      failures.push(`GET /v1/admin/stats failed: ${error.message}`);
    }
  }

  return { ok: failures.length === 0, passes, failures, details };
}

function normalizeOriginSafe(value) {
  try {
    return new URL(String(value ?? "").trim()).origin;
  } catch {
    return null;
  }
}

/**
 * Run the check, retrying while a fresh deploy propagates.
 * @returns {{ ok: boolean, origin: string, apiOrigin: string,
 *             attempts: number, passes: string[], failures: string[],
 *             details: object }}
 */
export async function runPostDeployCheck({
  url = TEST_ORIGIN,
  apiUrl = "",
  adminToken = process.env.OSLER_ADMIN_TOKEN ?? "",
  retries = 5,
  retryDelayMs = 4_000,
  fetchImpl = fetch,
  log = () => {},
  allowEmptyContent = false,
  expectCommit = "",
} = {}) {
  const origin = normalizeOrigin(url, "--url");
  const apiOrigin = apiUrl ? normalizeOrigin(apiUrl, "--api-url") : origin;
  let result = null;
  for (let attempt = 1; attempt <= retries + 1; attempt += 1) {
    result = await checkOnce({ origin, apiOrigin, adminToken, fetchImpl, allowEmptyContent, expectCommit });
    if (result.ok || attempt > retries) {
      return { ...result, origin, apiOrigin, attempts: attempt };
    }
    log(`post-deploy check attempt ${attempt} not green yet (${result.failures[0]}); retrying in ${retryDelayMs / 1000}s…`);
    await sleep(retryDelayMs);
  }
  return { ...result, origin, apiOrigin, attempts: retries + 1 };
}

/**
 * The target a manual deploy should verify automatically, or null when
 * this deploy has no known public origin to probe. Automatic when
 * OSLER_POST_DEPLOY_URL is set, or when the built config's site.url is
 * the TEST origin — a manual TEST deploy can never skip the check by
 * forgetting an env var.
 */
export function postDeployTargetFromEnv({ root = ROOT, env = process.env } = {}) {
  const fromEnv = env.OSLER_POST_DEPLOY_URL?.trim();
  if (fromEnv) {
    return { url: fromEnv, apiUrl: env.OSLER_POST_DEPLOY_API_URL?.trim() ?? "" };
  }
  try {
    const config = JSON.parse(readFileSync(join(root, "public", "osler.config.json"), "utf8"));
    if (normalizeOriginSafe(config?.site?.url) === TEST_ORIGIN) {
      return { url: TEST_ORIGIN, apiUrl: "" };
    }
  } catch { /* no readable config: no automatic target */ }
  return null;
}

/**
 * Deploy-script hook: verify the deploy that just succeeded. Returns the
 * process exit code the deploy command should use — a red check fails
 * the deploy, so nobody reports a broken deploy as done.
 */
export async function verifyDeployOrFail({ root = ROOT, env = process.env } = {}) {
  if (env.OSLER_POST_DEPLOY_CHECK === "off") {
    console.log(
      "\nPost-deploy check deferred to the caller (OSLER_POST_DEPLOY_CHECK=off): " +
        "it runs as its own step with --allow-empty-content --expect-commit.",
    );
    return 0;
  }
  const target = postDeployTargetFromEnv({ root, env });
  if (!target) {
    console.log(
      `\nPost-deploy check not run automatically (no OSLER_POST_DEPLOY_URL and ` +
        `site.url is not the TEST origin). Run it before reporting this deploy:\n` +
        `  node scripts/check-post-deploy.mjs --url https://<frontend-origin> [--api-url https://<worker-origin>]`,
    );
    return 0;
  }
  console.log(`\nRunning post-deploy check against ${target.url} …`);
  const result = await runPostDeployCheck({
    ...target,
    allowEmptyContent: env.OSLER_POST_DEPLOY_ALLOW_EMPTY_CONTENT === "1",
    expectCommit: env.OSLER_EXPECT_BUILD_COMMIT?.trim() ?? "",
    log: (line) => console.log(`  ${line}`),
  });
  for (const line of result.passes) console.log(`  ok   ${line}`);
  for (const line of result.failures) console.error(`  FAIL ${line}`);
  if (!result.ok) {
    console.error(
      `\ncheck-post-deploy: FAILED after ${result.attempts} attempt(s). ` +
        `This deploy is NOT done — fix the failures above and redeploy/re-run ` +
        `before reporting success.`,
    );
    return 1;
  }
  console.log(`\ncheck-post-deploy: deploy verified at ${result.origin}.`);
  return 0;
}

const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (invokedDirectly) {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`check-post-deploy — verify a manual deploy actually works (read-only).
Usage: node scripts/check-post-deploy.mjs [--url <frontend-origin>]
       [--api-url <worker-origin>] [--retries <n>] [--json]
       [--allow-empty-content] [--expect-commit <git-sha>]
Defaults to the TEST instance (${TEST_ORIGIN}).
Asserts: / renders as text/html, /v1/health + /v1/config are 200,
cloud is enabled in the shipped bundle (not local mode), and the
published content is not zero. --allow-empty-content relaxes only the
content assertion, for a fresh fork before its first publish; the
default stays strict. --expect-commit requires /v1/health to report
that buildCommit. OSLER_ADMIN_TOKEN (env only) adds an admin-stats
probe. Exit 0 = verified, 1 = deploy failed the check.`);
    process.exit(0);
  }
  const argOf = (name) => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const retries = Number(argOf("--retries") ?? 5);
  if (!Number.isInteger(retries) || retries < 0 || retries > 30) {
    console.error("--retries must be an integer between 0 and 30");
    process.exit(2);
  }
  try {
    const result = await runPostDeployCheck({
      url: argOf("--url") ?? process.env.OSLER_POST_DEPLOY_URL ?? TEST_ORIGIN,
      apiUrl: argOf("--api-url") ?? process.env.OSLER_POST_DEPLOY_API_URL ?? "",
      allowEmptyContent:
        args.includes("--allow-empty-content") ||
        process.env.OSLER_POST_DEPLOY_ALLOW_EMPTY_CONTENT === "1",
      expectCommit: argOf("--expect-commit") ?? process.env.OSLER_EXPECT_BUILD_COMMIT ?? "",
      retries,
      log: args.includes("--json") ? () => {} : (line) => console.log(`  ${line}`),
    });
    if (args.includes("--json")) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Post-deploy check: ${result.origin} (API: ${result.apiOrigin})`);
      for (const line of result.passes) console.log(`  ok   ${line}`);
      for (const line of result.failures) console.error(`  FAIL ${line}`);
      console.log(
        result.ok
          ? `\ncheck-post-deploy: deploy verified at ${result.origin}.`
          : `\ncheck-post-deploy: FAILED. This deploy is NOT done — fix the failures above before reporting success.`,
      );
    }
    process.exit(result.ok ? 0 : 1);
  } catch (error) {
    console.error(`check-post-deploy: ${error.message}`);
    process.exit(2);
  }
}
