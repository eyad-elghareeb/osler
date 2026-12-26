#!/usr/bin/env node
/**
 * Public-path classification: `npm run test:public-path`.
 *
 * The route guard lets public paths through without a session; admin
 * auth is enforced separately by the AdminShell. The bare segment root
 * must classify the same as its trailing-slash spelling: the static
 * export prerenders `/admin/` (trailingSlash), so a host that serves
 * that document at `/admin` without redirecting hydrates against a
 * client pathname of `/admin`. When only `/admin/` counted as public,
 * the guard's first client render chose the boot splash where the
 * prerender had rendered the admin loading state — a hydration
 * mismatch (React #418) that discarded the whole tree, and a guest
 * was bounced to `/login?next=/admin` instead of the admin shell's
 * own sign-in redirect. Segment boundaries still apply: a sibling
 * like `/administrator` is not the admin surface.
 */
const CLAIM =
  "runs: the bundled public-path classifier over bare, slashed, child and sibling spellings of every public prefix";

import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { runNpx } from "./lib/npx.mjs";

mkdirSync("out", { recursive: true });
runNpx([
  "esbuild", "src/lib/osler/public-path.ts", "--bundle", "--platform=node", "--format=cjs",
  "--outfile=out/.public-path.cjs", "--log-level=error",
]);

const requireBundle = createRequire(import.meta.url);
const { isPublicPath } = requireBundle("../out/.public-path.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  if (actual !== expected) failures.push(`${label}: expected ${expected}, got ${actual}`);
};

// The admin surface, both spellings of its root.
eq(isPublicPath("/admin"), true, "bare /admin is public");
eq(isPublicPath("/admin/"), true, "/admin/ is public");
eq(isPublicPath("/admin/users"), true, "admin children are public");
eq(isPublicPath("/admin/users/"), true, "admin children with slash are public");
// Segment boundary: siblings that merely share the prefix are not admin.
eq(isPublicPath("/administrator"), false, "/administrator is not public");
eq(isPublicPath("/admin-2"), false, "/admin-2 is not public");
// The other public prefixes keep both spellings too.
eq(isPublicPath("/assets"), true, "bare /assets is public");
eq(isPublicPath("/assets/icons/icon-192.png"), true, "asset files are public");
eq(isPublicPath("/_next/static/chunk.js"), true, "build chunks are public");
eq(isPublicPath("/serwist/sw.js"), true, "service worker scope is public");
// Exact public files, and protected routes stay protected.
eq(isPublicPath("/sw.js"), true, "service worker script is public");
eq(isPublicPath("/manifest.webmanifest"), true, "manifest is public");
eq(isPublicPath("/"), false, "dashboard requires a session");
eq(isPublicPath("/settings"), false, "settings requires a session");
eq(isPublicPath("/settings/"), false, "settings with slash requires a session");
eq(isPublicPath("/login"), false, "login is handled by the guard itself");
eq(isPublicPath("/qbank"), false, "qbank requires a session");

if (failures.length) {
  console.error(`test:public-path - ${failures.length} failure(s):`);
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}
console.log(`test:public-path - ok\n  ${CLAIM}`);
