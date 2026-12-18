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
import { runNpx } from "./lib/npx.mjs";
import { createRequire } from "node:module";

const OUT = "out/.app-update-tracker.cjs";
runNpx(["esbuild", "src/lib/osler/app-update-tracker.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${OUT}`, "--log-level=error"]);
const { createAppUpdateTracker } = createRequire(import.meta.url)(`../${OUT}`);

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
  /if \(updateTrackerRef\.current\?\.noteBuild\(id\)\) \{\s*window\.dispatchEvent\(new CustomEvent\(APP_UPDATE_EVENT\)\)/.test(provider),
  "the provider must fire APP_UPDATE_EVENT through the tracker, which ignores the cold-load id",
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

// 5. The prompt is repeated once, and only once, per build id.
//    Rules: a cold-load id is what we run (no prompt); a different id prompts;
//    the tab becoming visible re-shows it once; a second visibility change
//    does not; a newer id prompts again; and a reload starts from nothing.
{
  const t = createAppUpdateTracker();
  check(t.noteBuild("build-a") === false, "the first build id on a cold load must not prompt");
  check(t.noteVisible() === false, "nothing is re-shown before a deploy is detected");
  check(t.noteBuild("build-b") === true, "a changed build id must prompt");
  check(t.noteBuild("build-b") === false, "the same build id must not prompt twice");
  check(t.noteVisible() === true, "becoming visible must re-show the missed prompt once");
  check(t.noteVisible() === false, "a second visibility change must not nag for the same build");
  check(t.noteBuild("build-b") === false, "a repeat report of the same build must stay quiet after the re-show");
  check(t.noteBuild("build-c") === true, "a newer build id must prompt again");
  check(t.noteVisible() === true, "the newer build gets its own single re-show");
  check(t.noteVisible() === false, "and only one");

  // A reload is a fresh tracker: the id it sees first is what it is running.
  const afterReload = createAppUpdateTracker();
  check(afterReload.noteBuild("build-c") === false, "after a reload the current build must not prompt");
  check(afterReload.noteVisible() === false, "after a reload there is nothing to re-show");
}

// 6. The provider is wired to it.
check(/createAppUpdateTracker\(\)/.test(provider), "the provider must own the update tracker");
check(/updateTrackerRef\.current\?\.noteBuild\(id\)/.test(provider), "a build id must go through the tracker");
check(
  /if \(updateTrackerRef\.current\?\.noteVisible\(\)\) \{\s*window\.dispatchEvent\(new CustomEvent\(APP_UPDATE_EVENT\)\)/.test(provider),
  "becoming visible must re-show the prompt through the tracker",
);

if (failures.length) {
  console.error(`FAIL - ${failures.length} app-update prompt problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("OK  - a deploy under an open tab is detected and offers a reload");
