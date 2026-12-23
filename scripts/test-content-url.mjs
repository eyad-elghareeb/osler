#!/usr/bin/env node
/**
 * Content URLs and the cache-buster: `npm run test:content-url`.
 *
 * `content-url.ts` builds every content URL the app fetches (manifests, pack
 * files, media) and appends the `?v=<stamp>` cache-buster that makes a fresh
 * publish land immediately instead of waiting out the five-minute
 * `/osler-content` cache. The rules are asymmetric on purpose and nothing
 * pinned them:
 *
 *  - file URLs are busted, directory prefixes are not (the caller appends a
 *    filename, so `?v=` in the middle of a path would break it);
 *  - media URLs are NEVER busted (a new stamp would invalidate every cached
 *    lecture video on any publish - see the module comment);
 *  - a cloud-enabled instance resolves to the Worker's R2 routes and gets the
 *    same treatment as the bundled paths.
 *
 * A regression here is silent: the app keeps working, it just serves stale
 * content for a while, or re-downloads gigabytes of video.
 */
import { createRequire } from "node:module";
import esbuild from "esbuild";

const OUT = "out/.content-url.cjs";
// One bundle, so the version state that content-version.ts holds is the same
// state content-url.ts reads.
await esbuild.build({
  stdin: {
    contents: 'export * from "./src/lib/osler/content-url";\nexport * from "./src/lib/osler/content-version";\nexport * from "./src/lib/osler/scope-path";\n',
    resolveDir: ".",
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: OUT,
  logLevel: "error",
  alias: { "@": "./src" },
});

const requireBundle = createRequire(import.meta.url);
const { contentFileUrl, manifestUrl, mediaFileUrl, packBasePath, cacheBust, currentContentVersion, refreshContentVersion, invalidateContentVersion, scopePrefix, scopedPath } =
  requireBundle(`../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

// Pin the cloud base so the assertions do not depend on the machine.
const ambientCloudUrl = process.env.NEXT_PUBLIC_CLOUD_API_URL;
process.env.NEXT_PUBLIC_CLOUD_API_URL = "";

// --- no version known: plain bundled paths ---------------------------------
eq(currentContentVersion(), null, "no version is known before the first check");
eq(contentFileUrl("qbank", "packs/q1/q.json"), "/osler-content/qbank/packs/q1/q.json", "a file URL is plain while no version is known");
eq(manifestUrl("qbank"), "/osler-content/qbank/manifest.json", "a manifest URL is plain while no version is known");
eq(mediaFileUrl("videos", "v1/a.mp4"), "/osler-content/videos/v1/a.mp4", "a media URL is plain while no version is known");
eq(packBasePath("qbank", "packs/q1"), "/osler-content/qbank/packs/q1", "a pack base has no trailing slash");

// --- a version arrives -----------------------------------------------------
const VERSION = "1700000000000";
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ version: VERSION }) });
eq(await refreshContentVersion(true), true, "a new version is reported as a change");
eq(currentContentVersion(), VERSION, "the version is remembered");

eq(contentFileUrl("qbank", "packs/q1/q.json"), `/osler-content/qbank/packs/q1/q.json?v=${VERSION}`, "a file URL is cache-busted");
eq(manifestUrl("qbank"), `/osler-content/qbank/manifest.json?v=${VERSION}`, "a manifest URL is cache-busted");
eq(contentFileUrl("library", "v1/a.pdf"), `/osler-content/library/v1/a.pdf?v=${VERSION}`, "every category is cache-busted");
eq(contentFileUrl("qbank", "packs/q1/"), "/osler-content/qbank/packs/q1/", "a directory prefix is not busted");
eq(contentFileUrl("qbank", ""), "/osler-content/qbank/", "an empty path is not busted");
eq(packBasePath("qbank", "packs/q1"), "/osler-content/qbank/packs/q1", "a pack base is never busted");
eq(mediaFileUrl("videos", "v1/a.mp4"), "/osler-content/videos/v1/a.mp4", "a media URL is never busted, even with a version known");

eq(cacheBust("/x/a.json"), `/x/a.json?v=${VERSION}`, "cacheBust appends to a plain URL");
eq(cacheBust("/x/a.json?k=1"), `/x/a.json?k=1&v=${VERSION}`, "cacheBust appends to a URL that already has a query");
eq(cacheBust("/x/a.json?v=9"), "/x/a.json?v=9", "cacheBust leaves an already-busted URL alone");
eq(cacheBust("/x/rev=2.json"), `/x/rev=2.json?v=${VERSION}`, "a path containing v= is not already busted");
eq(cacheBust("/x/a.json?rev=2"), `/x/a.json?rev=2&v=${VERSION}`, "a rev= parameter is not a v= parameter");
eq(cacheBust("/x/a.json#page=2"), `/x/a.json?v=${VERSION}#page=2`, "the stamp goes before the fragment");
eq(cacheBust("/x/a.json?v=9#page=2"), "/x/a.json?v=9#page=2", "an already-busted fragment URL is left alone");

// --- cloud-enabled instance ------------------------------------------------
process.env.NEXT_PUBLIC_CLOUD_API_URL = "https://worker.example.test";
eq(contentFileUrl("qbank", "packs/q1/q.json"), `https://worker.example.test/v1/content/qbank/packs/q1/q.json?v=${VERSION}`, "a cloud instance gets the Worker route, busted");
eq(manifestUrl("qbank"), `https://worker.example.test/v1/content-manifests/qbank/manifest.json?v=${VERSION}`, "a cloud instance gets the Worker manifest route, busted");
eq(mediaFileUrl("videos", "v1/a.mp4"), "https://worker.example.test/v1/content/videos/v1/a.mp4", "a cloud media URL is not busted");
process.env.NEXT_PUBLIC_CLOUD_API_URL = "";

// --- the scope prefix ------------------------------------------------------
// The app is served under `/c/<batch>` and `/c/<batch>/s/<semester>`, and every
// remote content URL must carry it. Without it the edge cache, the browser
// cache and the service worker key two batches' or two semesters' files to one
// URL, and the wrong lecture opens with nothing in any log.
process.env.NEXT_PUBLIC_CLOUD_API_URL = "https://worker.example.test";
eq(scopePrefix(), "", "no scope when the page is not served under one");
eq(scopedPath("/v1/content/x"), "/v1/content/x", "an unscoped page keeps plain API paths");

globalThis.location = { pathname: "/c/batch-a/sem-7/learn" };
eq(scopePrefix(), "/c/batch-a", "only /s/<semester> names a semester; a folder called sem-7 does not");

globalThis.location = { pathname: "/c/batch-a/learn" };
eq(scopePrefix(), "/c/batch-a", "a batch-only page names the batch");
eq(manifestUrl("qbank"), `https://worker.example.test/c/batch-a/v1/content-manifests/qbank/manifest.json?v=${VERSION}`, "the manifest URL carries the batch");
eq(contentFileUrl("qbank", "packs/q1/q.json"), `https://worker.example.test/c/batch-a/v1/content/qbank/packs/q1/q.json?v=${VERSION}`, "a content URL carries the batch");
eq(scopedPath("/c/batch-b/v1/content/x"), "/c/batch-b/v1/content/x", "a path that already carries a scope is not prefixed twice");

globalThis.location = { pathname: "/c/batch-a/s/sem-7/learn" };
eq(scopePrefix(), "/c/batch-a/s/sem-7", "a semester page names both");
eq(mediaFileUrl("videos", "v1/a.mp4"), "https://worker.example.test/c/batch-a/s/sem-7/v1/content/videos/v1/a.mp4", "a media URL carries both");
eq(packBasePath("qbank", "packs/q1"), "https://worker.example.test/c/batch-a/s/sem-7/v1/content/qbank/packs/q1", "a pack base carries both");
eq(scopedPath("/v1/search?q=x"), "/c/batch-a/s/sem-7/v1/search?q=x", "any API path can be scoped the same way");

// Two semesters of one batch must never produce the same URL.
globalThis.location = { pathname: "/c/batch-a/s/sem-8/learn" };
const sem8 = contentFileUrl("qbank", "packs/q1/q.json");
globalThis.location = { pathname: "/c/batch-a/s/sem-7/learn" };
const sem7 = contentFileUrl("qbank", "packs/q1/q.json");
eq(sem7 === sem8, false, "the same file in two semesters is two URLs");

delete globalThis.location;
process.env.NEXT_PUBLIC_CLOUD_API_URL = "";

// --- invalidation re-checks without dropping the known version ------------
// `invalidateContentVersion()` is what an admin publish calls: it forces an
// immediate re-check and keeps serving the current stamp until a newer one
// arrives, so a failed check can never roll every URL back to unbusted.
const NEXT = "1800000000000";
let checks = 0;
globalThis.fetch = async () => {
  checks += 1;
  return { ok: true, status: 200, json: async () => ({ version: NEXT }) };
};
invalidateContentVersion();
await new Promise((resolve) => setTimeout(resolve, 20));
eq(checks >= 1, true, "invalidation forces a check");
eq(currentContentVersion(), NEXT, "the newer version replaces the old one");
eq(contentFileUrl("qbank", "packs/q1/q.json"), `/osler-content/qbank/packs/q1/q.json?v=${NEXT}`, "file URLs move to the new stamp");

globalThis.fetch = async () => {
  throw new Error("offline");
};
invalidateContentVersion();
await new Promise((resolve) => setTimeout(resolve, 20));
eq(currentContentVersion(), NEXT, "a failed re-check keeps the known version");
eq(contentFileUrl("qbank", "packs/q1/q.json"), `/osler-content/qbank/packs/q1/q.json?v=${NEXT}`, "a failed re-check keeps the stamped URLs");

if (ambientCloudUrl === undefined) delete process.env.NEXT_PUBLIC_CLOUD_API_URL;
else process.env.NEXT_PUBLIC_CLOUD_API_URL = ambientCloudUrl;

if (failures.length) {
  console.error(`test:content-url - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:content-url - ok");
