#!/usr/bin/env node
/**
 * The browser suites must never pass empty. Before this guard, every runner
 * looked only at CHROME_PATH or /usr/bin/google-chrome and exited 0 when
 * neither existed, so CI's `test:ui -- --strict` could go green having
 * driven zero screens, and a box whose Chrome is the Playwright headless
 * shell silently skipped all local QC.
 *
 * This pins the resolver's layouts and scans every runner for the exit-0
 * skip, so the class cannot come back one runner at a time.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { noChromeMessage, resolveChrome } from "./e2e/lib/chrome.mjs";

const CLAIM = "runs: resolveChrome over explicit, system, distro and Playwright-cache layouts, and reads every browser-driving script for the exit-0 no-Chrome skip and for bypassing the shared resolver";

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "ok" : "FAIL"} - ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures++;
};

const only = (...paths) => (path) => paths.includes(path);
const noDir = () => { throw new Error("ENOENT"); };

// Explicit CHROME_PATH: honoured alone, missing means no browser.
check("explicit CHROME_PATH that exists resolves",
  resolveChrome({ env: { CHROME_PATH: "/opt/my/chrome" }, exists: only("/opt/my/chrome"), listDir: noDir }) === "/opt/my/chrome");
check("explicit CHROME_PATH that is missing does not fall back",
  resolveChrome({ env: { CHROME_PATH: "/opt/my/chrome" }, exists: only("/usr/bin/google-chrome"), listDir: noDir }) === null);

// System layouts.
check("system google-chrome resolves",
  resolveChrome({ env: {}, exists: only("/usr/bin/google-chrome"), listDir: noDir }) === "/usr/bin/google-chrome");
check("distro chromium resolves",
  resolveChrome({ env: {}, exists: only("/usr/bin/chromium"), listDir: noDir }) === "/usr/bin/chromium");

// Playwright cache: headless shell, newest revision first.
const shell = (rev) => join("/home/u", ".cache", "ms-playwright", `chromium_headless_shell-${rev}`, "chrome-headless-shell-linux64", "chrome-headless-shell");
check("playwright headless shell resolves, newest revision wins",
  resolveChrome({
    env: {}, home: "/home/u",
    exists: only(shell(1200), shell(1243)),
    listDir: (dir) => dir.endsWith("ms-playwright")
      ? ["chromium_headless_shell-1200", "chromium_headless_shell-1243", "ffmpeg-1011"]
      : [],
  }) === shell(1243));

check("no browser anywhere resolves to null, not a guessed path",
  resolveChrome({ env: {}, home: "/home/u", exists: () => false, listDir: noDir }) === null);

check("the failure message names the suite and that nothing was driven",
  /ui: no Chrome found/.test(noChromeMessage("ui", {})) && /proves nothing/.test(noChromeMessage("ui", {})));

// Every script that launches a browser goes through the shared resolver and
// the shared failure; none exits 0 on no Chrome, and none bypasses the
// resolver with a hardcoded path or Playwright's `channel: "chrome"` (which
// only ever finds a system Chrome, so a Playwright-shell-only box could not
// run these at all). The resolver prefers system Chrome, so wiring the perf
// and screenshot tools through it changes nothing where Chrome exists.
const runners = [
  "scripts/e2e/suite.mjs",
  "scripts/e2e/routes.mjs",
  "scripts/e2e/run.mjs",
  "scripts/e2e/mobile-overflow.mjs",
  "scripts/e2e/mermaid-frame-e2e.mjs",
  "scripts/e2e/admin-surfaces-e2e.mjs",
  "scripts/test-admin-assistant-nav.mjs",
  "scripts/card-studio-smoke.mjs",
  "scripts/screenshot-press-kit.mjs",
  "scripts/perf/boot-attr.mjs",
  "scripts/perf/dashboard-transition.mjs",
  "scripts/perf/run.mjs",
  "scripts/perf/scroll.mjs",
];
for (const runner of runners) {
  const source = readFileSync(runner, "utf8");
  check(`${runner} fails through failNoChrome`, source.includes("failNoChrome("));
  check(`${runner} has no exit-0 no-Chrome skip`,
    !/no Chrome[^\n]*\n[^\n]*process\.exit\(0\)/.test(source) && !source.includes('CHROME_PATH || "/usr/bin/google-chrome"'));
  check(`${runner} does not bypass the shared resolver`,
    !/channel:\s*"chrome"/.test(source) && !source.includes('"/usr/bin/google-chrome"'));
}

if (failures) {
  console.error(`\ne2e-chrome-guard: ${failures} failure(s)`);
  process.exit(1);
}
console.log(`\ne2e-chrome-guard: ok\n  ${CLAIM}`);
