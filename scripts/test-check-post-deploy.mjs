#!/usr/bin/env node
/**
 * Tests for scripts/check-post-deploy.mjs against a local fixture
 * server: the happy path, and each silent breakage the check exists to
 * catch (page downloads as octet-stream, cloud disabled / local mode,
 * zero published content, unhealthy backend, off-limits instance).
 *
 *   node scripts/test-check-post-deploy.mjs
 */
import { createServer } from "node:http";
import { runPostDeployCheck, findBakedCloud, commitMatches, TEST_ORIGIN } from "./check-post-deploy.mjs";

let failures = 0;
function expect(condition, label) {
  if (condition) {
    console.log(`  ok   ${label}`);
  } else {
    failures += 1;
    console.error(`  FAIL ${label}`);
  }
}

function fixture(overrides = {}) {
  const state = {
    pageContentType: "text/html; charset=utf-8",
    cloudEnabled: true,
    apiUrl: "same-origin",
    healthOk: true,
    buildCommit: "0123456789abcdef0123456789abcdef01234567",
    courses: [{ id: "c1", name: "Course", lectures: [] }],
    tree: [{ id: "t1", type: "folder", name: "Folder", children: [
      { id: "l1", type: "lecture", name: "Lecture", links: [{ kind: "qbank", uid: "q1", title: "Q" }] },
    ] }],
    ...overrides,
  };
  const server = createServer((req, res) => {
    if (req.url === "/") {
      res.writeHead(200, { "content-type": state.pageContentType });
      res.end(`<!DOCTYPE html><html><head><script src="/_next/static/chunks/app.js"></script></head><body>Osler</body></html>`);
    } else if (req.url === "/_next/static/chunks/app.js") {
      res.writeHead(200, { "content-type": "text/javascript" });
      res.end(`const c='{"cloud":{"enabled":${state.cloudEnabled},"apiUrl":"${state.apiUrl}"}}';`);
    } else if (req.url === "/v1/health") {
      res.writeHead(state.healthOk ? 200 : 503, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: state.healthOk, buildCommit: state.buildCommit }));
    } else if (req.url === "/v1/config") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ curriculum: { tracks: [], tree: state.tree, courses: state.courses }, worker: {} }));
    } else {
      res.writeHead(404).end();
    }
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () =>
      resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

async function scenario(label, overrides, shouldPass, failureIncludes, checkOptions = {}) {
  const { server, url } = await fixture(overrides);
  try {
    const result = await runPostDeployCheck({ url, retries: 0, adminToken: "", ...checkOptions });
    expect(result.ok === shouldPass, `${label}: ok=${result.ok} (expected ${shouldPass})`);
    if (!shouldPass && failureIncludes) {
      expect(
        result.failures.some((line) => line.includes(failureIncludes)),
        `${label}: failure mentions ${JSON.stringify(failureIncludes)} (got: ${result.failures.join(" | ")})`,
      );
    }
  } finally {
    server.close();
  }
}

await scenario("healthy deploy", {}, true);
await scenario(
  "page downloads instead of rendering",
  { pageContentType: "application/octet-stream" },
  false,
  "application/octet-stream",
);
await scenario("local mode (cloud disabled)", { cloudEnabled: false }, false, "local mode");
await scenario(
  "cloud points at another backend",
  { apiUrl: "https://someone-else.workers.dev" },
  false,
  "wrong backend",
);
await scenario("zero published content", { courses: [], tree: [] }, false, "content is zero");
await scenario("backend unhealthy", { healthOk: false }, false, "/v1/health returned 503");
// A fresh fork has no published content yet: strict by default (above),
// allowed only with the explicit flag, which relaxes nothing else.
await scenario("zero content allowed for a fresh fork", { courses: [], tree: [] }, true, null, {
  allowEmptyContent: true,
});
await scenario(
  "allow-empty-content does not relax local mode",
  { courses: [], tree: [], cloudEnabled: false },
  false,
  "local mode",
  { allowEmptyContent: true },
);
// The pushed commit is the serving commit.
await scenario("health buildCommit matches the pushed commit", {}, true, null, {
  expectCommit: "0123456789abcdef0123456789abcdef01234567",
});
await scenario("health buildCommit is the previous deploy", {}, false, "buildCommit", {
  expectCommit: "ffffffffffffffffffffffffffffffffffffffff",
});
await scenario("health reports no buildCommit", { buildCommit: null }, false, "buildCommit", {
  expectCommit: "0123456789abcdef0123456789abcdef01234567",
});
expect(commitMatches("0123456", "0123456789abcdef") === true, "short reported commit matches");
expect(commitMatches("", "0123456789abcdef") === false, "empty reported commit never matches");
expect(commitMatches("0123456789abcdef", "") === false, "empty expected commit never matches");

// Escaped baked config (Next inlines it as a JS string literal).
expect(
  findBakedCloud(String.raw`x="{\"cloud\":{\"enabled\":true,\"apiUrl\":\"same-origin\"}}"`)?.enabled === true,
  "findBakedCloud reads the escaped spelling",
);
expect(findBakedCloud("no config here") === null, "findBakedCloud returns null without a config");

// The off-limits instance is refused before any request is made.
let refused = false;
try {
  await runPostDeployCheck({ url: "https://osler-mu61.example.workers.dev", retries: 0, adminToken: "" });
} catch (error) {
  refused = /off limits/.test(error.message);
}
expect(refused, "osler-mu61 is refused");
expect(TEST_ORIGIN === "https://osler-trial.osler-trial-eyad.workers.dev", "default target is the TEST instance");

if (failures) {
  console.error(`\ntest-check-post-deploy: ${failures} failure(s)`);
  process.exit(1);
}
console.log("\ntest-check-post-deploy: all scenarios pass");
