/**
 * Regression test: an API request that hangs must become an error, not a
 * promise that never settles.
 *
 * `cloud.ts` request() had no deadline at all. On a half-open connection, a
 * captive portal or a Worker that accepts and never answers, the fetch never
 * settles: the exam autosave spinner, the submit and every sync pass wait with
 * no rejection to retry on and no error to show. The config loader already
 * bounded its own fetch with AbortSignal.timeout; the account/content API did
 * not.
 *
 * Run: npm run test:fetch-timeout
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const esbuild = (await import("esbuild")).default ?? (await import("esbuild"));
const BUILD_DIR = ".fetch-timeout-build";

await esbuild.build({
  entryPoints: ["src/lib/osler/fetch-with-timeout.ts"],
  bundle: true,
  format: "cjs",
  platform: "node",
  outdir: BUILD_DIR,
  logLevel: "silent",
});

const { fetchTextWithTimeout, RequestTimeoutError, DEFAULT_REQUEST_TIMEOUT_MS } = require(
  path.resolve(BUILD_DIR, "fetch-with-timeout.js"),
);
fs.rmSync(BUILD_DIR, { recursive: true, force: true });

let failures = 0;
function check(name, condition, detail) {
  if (condition) {
    console.log(`  ok   ${name}`);
  } else {
    failures += 1;
    console.error(`  FAIL ${name}${detail ? `: ${detail}` : ""}`);
  }
}

const response = (body, init = {}) => ({
  ok: init.ok ?? true,
  status: init.status ?? 200,
  headers: new Headers(init.headers ?? {}),
  text: async () => body,
});

// 1. A connection that never answers. The fake rejects on abort the way a real
//    fetch does; the helper must turn that abort into a RequestTimeoutError.
const abortable = (init) =>
  new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () =>
      reject(new DOMException("The operation was aborted.", "AbortError")),
    );
  });
{
  const hang = (_url, init) => abortable(init);
  const started = Date.now();
  let error = null;
  try {
    await fetchTextWithTimeout(hang, "/v1/exams/x/attempt", { timeoutMs: 40 });
  } catch (e) {
    error = e;
  }
  const elapsed = Date.now() - started;
  check("a hung request rejects instead of hanging", error instanceof RequestTimeoutError, String(error));
  check("the rejection carries the deadline it used", error && error.timeoutMs === 40, String(error && error.timeoutMs));
  check("it rejects near the deadline, not later", elapsed < 1000, `${elapsed}ms`);
}

// 2. Headers arrive but the body stalls (the reason the body is read inside).
{
  const stalledBody = (_url, init) =>
    Promise.resolve({
      ok: true,
      status: 200,
      headers: new Headers(),
      text: () => abortable(init),
    });
  let error = null;
  try {
    await fetchTextWithTimeout(stalledBody, "/v1/content/x", { timeoutMs: 40 });
  } catch (e) {
    error = e;
  }
  check("a stalled body also times out", error instanceof RequestTimeoutError, String(error));
}

// 3. Ordinary failures keep their own identity: a network error must not be
//    relabelled as a timeout, or callers would retry a DNS failure forever.
{
  const fails = async () => {
    throw new TypeError("Failed to fetch");
  };
  let error = null;
  try {
    await fetchTextWithTimeout(fails, "/v1/health", { timeoutMs: 40 });
  } catch (e) {
    error = e;
  }
  check("a network error is not reported as a timeout", error instanceof TypeError, String(error));
}

// 4. A caller-supplied signal owns cancellation: no deadline is added, so a
//    deliberately long request is not cut off.
{
  const slow = (url, init) =>
    new Promise((resolve) => {
      setTimeout(() => resolve(response("ok", { ok: true })), 60);
      void init;
    });
  const controller = new AbortController();
  let result = null;
  let error = null;
  try {
    result = await fetchTextWithTimeout(slow, "/v1/sync", { timeoutMs: 10, signal: controller.signal });
  } catch (e) {
    error = e;
  }
  check("a caller signal disables the built-in deadline", result && result.text === "ok", String(error));
}

// 5. The response is passed through faithfully, including a non-2xx status the
//    caller turns into a CloudApiError.
{
  const notFound = async () => response('{"error":"nope","code":"deadline_passed"}', { ok: false, status: 410, headers: { "retry-after": "3" } });
  const res = await fetchTextWithTimeout(notFound, "/v1/exams/x", { timeoutMs: 1000 });
  check("status is preserved", res.status === 410, String(res.status));
  check("ok is preserved", res.ok === false, String(res.ok));
  check("headers are preserved", res.headers.get("retry-after") === "3", String(res.headers.get("retry-after")));
  check("body is returned as text", res.text.includes("deadline_passed"), res.text);
}

// 6. The default deadline is a real one (bounded, not "forever" and not so
//    short that a normal mobile request trips it).
check(
  "default deadline is sane",
  DEFAULT_REQUEST_TIMEOUT_MS >= 10_000 && DEFAULT_REQUEST_TIMEOUT_MS <= 60_000,
  String(DEFAULT_REQUEST_TIMEOUT_MS),
);

// 7. The API client actually uses it.
{
  const cloud = fs.readFileSync("src/lib/osler/cloud.ts", "utf8");
  check("request() goes through the deadline helper", /fetchTextWithTimeout\(fetch,/.test(cloud), "no call found");
  check("a timeout becomes a CloudApiError the callers already handle", /RequestTimeoutError[\s\S]{0,600}CloudApiError\(504/.test(cloud), "no mapping found");
  check("request() no longer calls fetch directly", !/const response = await fetch\(/.test(cloud), "a bare fetch is back in request()");
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nAll request-deadline checks passed");
