#!/usr/bin/env node
/**
 * A deploy that lands under an open tab must prompt for a reload -
 * `npm run test:app-update-prompt`.
 *
 * The worker activates with skipWaiting, so after a deploy the page keeps
 * running the old JS. Nothing in the app looks broken, which is exactly why
 * this cannot be left to memory: a student on a stale shell reports bugs that
 * were already fixed, and the fix looks like it never shipped.
 *
 * The chain is three pieces and every one of them can be dropped in a
 * refactor: the worker answers GET_SW_BUILD with a build id, the provider
 * compares it with the last id it saw and fires APP_UPDATE_EVENT only when a
 * PREVIOUS id differed (a first answer on a cold load must not prompt), and the
 * shell listens for that event and offers a reload. Source-level, like the rest
 * of this repo's frontend guards.
 */
import { readFileSync } from "node:fs";

const failures = [];
const check = (ok, msg) => { if (!ok) failures.push(msg); };
const read = (p) => readFileSync(p, "utf8");

const provider = read("src/components/osler/serwist-provider.tsx");
const shell = read("src/components/osler/app-shell.tsx");
const sw = read("src/sw.ts");

// 1. The worker answers with its build id.
check(/case "GET_SW_BUILD"/.test(sw), "the worker must answer GET_SW_BUILD");
check(/SW_BUILD/.test(sw) && /__OSLER_SW_BUILD_ID__/.test(sw), "the worker must report a stamped build id");

// 2. The provider compares ids and fires only on a change from a known id.
check(/ctrl\.postMessage\(\{ type: "GET_SW_BUILD" \}\)/.test(provider), "the provider must ask for the build id");
check(
  /if \(swBuildRef\.current && swBuildRef\.current !== id\) \{\s*window\.dispatchEvent\(new CustomEvent\(APP_UPDATE_EVENT\)\)/.test(provider),
  "the provider must fire APP_UPDATE_EVENT only when a previous build id differs",
);
check(
  /navigator\.serviceWorker\.addEventListener\("controllerchange", querySwBuild\)/.test(provider),
  "a new worker taking control must re-ask for the build id",
);
check(/setInterval\(update, 60 \* 60 \* 1000\)/.test(provider), "the provider must still poll for updates hourly");
check(
  /document\.addEventListener\("visibilitychange", onVisibilityChange\)/.test(provider),
  "the provider must re-check when the tab becomes visible",
);

// 3. The shell offers a way out of the stale shell.
const listenerAt = shell.indexOf("window.addEventListener(APP_UPDATE_EVENT, onAppUpdate)");
check(listenerAt !== -1, "the shell must listen for APP_UPDATE_EVENT");
const handler = listenerAt === -1 ? "" : shell.slice(Math.max(0, listenerAt - 900), listenerAt);
check(/app\.updateAvailableTitle/.test(handler), "the prompt must have a title");
check(/window\.location\.reload\(\)/.test(handler), "the prompt must offer a reload");
check(/ToastAction/.test(handler), "the reload must be an action on the toast, not a dead message");

// 4. Both languages carry the words (admin strings live in their own files).
const DICTS = ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts", "src/lib/osler/i18n/en-admin.ts", "src/lib/osler/i18n/ar-admin.ts"].map(read);
for (const key of ["app.updateAvailableTitle", "app.updateAvailableBody", "app.reload"]) {
  check(DICTS.some((src) => src.includes(`"${key}"`)), `no dictionary carries ${key}`);
}

if (failures.length) {
  console.error(`FAIL - ${failures.length} app-update prompt problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("OK  - a deploy under an open tab is detected and offers a reload");
