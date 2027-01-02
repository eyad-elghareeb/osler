/**
 * Where the browser suites find Chrome, and what happens when there is none.
 *
 * Two failures shared one root. The runners only ever looked at
 * `CHROME_PATH` or `/usr/bin/google-chrome`, so a machine whose Chrome is
 * the Playwright headless shell (or distro Chromium) silently had no
 * browser at all. And every runner then exited 0: `npm run test:ui --
 * --strict` in CI, `test:routes`, `test:e2e` and the mobile-overflow sweep
 * all reported green having driven zero screens — the exact vacuous pass
 * the suite header forbids. A test command that was explicitly invoked and
 * could not run is a failure, never a pass; `--list` is the only mode that
 * needs no browser.
 *
 * An explicit `CHROME_PATH` is honoured alone: pointing it at a missing
 * binary is a configuration error to surface, not a cue to quietly drive
 * a different browser than the one that was asked for.
 */
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const SYSTEM_CANDIDATES = [
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/opt/google/chrome/chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/snap/bin/chromium",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
];

/** Playwright's downloaded browsers, newest revision first. */
function playwrightCandidates(home, listDir) {
  const roots = [
    join(home, ".cache", "ms-playwright"),
    join(home, "Library", "Caches", "ms-playwright"),
  ];
  const found = [];
  for (const root of roots) {
    let entries = [];
    try { entries = listDir(root); } catch { continue; }
    const revisions = entries
      .filter((name) => /^chromium(_headless_shell)?-\d+$/.test(name))
      .sort((a, b) => Number(b.split("-").at(-1)) - Number(a.split("-").at(-1)));
    for (const revision of revisions) {
      found.push(
        join(root, revision, "chrome-headless-shell-linux64", "chrome-headless-shell"),
        join(root, revision, "chrome-linux", "chrome"),
        join(root, revision, "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"),
      );
    }
  }
  return found;
}

/**
 * The Chrome binary to drive, or null. `exists`/`listDir`/`home` are
 * injectable so the guard's own test can feed it the layouts that must
 * resolve and the ones that must not.
 */
export function resolveChrome({
  env = process.env,
  home = homedir(),
  exists = existsSync,
  listDir = readdirSync,
} = {}) {
  if (env.CHROME_PATH) return exists(env.CHROME_PATH) ? env.CHROME_PATH : null;
  for (const candidate of [...SYSTEM_CANDIDATES, ...playwrightCandidates(home, listDir)]) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

/** The one message every runner prints before failing on a missing browser. */
export function noChromeMessage(suite, env = process.env) {
  const asked = env.CHROME_PATH ? ` at CHROME_PATH=${env.CHROME_PATH}` : "";
  return `${suite}: no Chrome found${asked}. Set CHROME_PATH to a Chrome binary. ` +
    "No screen was driven, so this run proves nothing and fails rather than passing empty.";
}

/**
 * Fail the run because no browser could be driven. Returns nothing; exits 1.
 * Kept here so no runner can reintroduce the exit-0 skip on its own.
 */
export function failNoChrome(suite, env = process.env) {
  console.error(noChromeMessage(suite, env));
  process.exit(1);
}
