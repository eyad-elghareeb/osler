#!/usr/bin/env node
/**
 * The UI suite - `npm run test:ui`.
 *
 * `scripts/e2e/run.mjs` proves three named journeys. This runs every screen and
 * every control the app has, grouped into specs that each own one surface:
 *
 *   node scripts/e2e/suite.mjs                 # every spec, booting its own server
 *   node scripts/e2e/suite.mjs --list          # what exists
 *   node scripts/e2e/suite.mjs --only qbank    # one surface
 *   node scripts/e2e/suite.mjs --dump /qbank   # print a screen's controls
 *   E2E_BASE_URL=http://localhost:3100 node scripts/e2e/suite.mjs --no-server
 *
 * A flow is a named function that drives the real app in Chrome and throws
 * when the screen does not do what a student or an admin would see it do. A
 * flow that the machine could not run (the dev server went away under a 2GB
 * box) is reported UNVERIFIED, not failed: the same distinction
 * `scripts/e2e/routes.mjs` makes, and `--strict` turns it into a failure for
 * CI.
 *
 * Coverage is enforced, not claimed: `npm run test:ui:coverage` fails when a
 * route under src/app has no flow that covers it.
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  BASE,
  SERVER_MODE,
  assertNoErrors,
  bodyText,
  button,
  chromeAvailable,
  ensureServer,
  launchBrowser,
  link,
  openSession,
  shot,
  url,
  visit,
  waitForText,
  warmRoute,
} from "./lib/harness.mjs";
import { makeWorld } from "./lib/world.mjs";
import { specs } from "./specs/index.mjs";

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const value = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : null;
};

const only = value("--only");
const onlyParts = only ? only.split(",").map((o) => o.trim()).filter(Boolean) : null;
const dump = value("--dump");
const routeFilter = value("--routes")?.split(",").map((r) => r.trim()).filter(Boolean);
const noServer = flag("--no-server") || Boolean(process.env.E2E_BASE_URL);
const strict = flag("--strict");
const reportPath = value("--report") || "/tmp/e2e-ui-report.json";
const logPath = value("--log");
/**
 * Progress goes to a file as well as stdout: a detached run's stdout can be
 * lost, and a suite that cannot say which flow it is on is unusable on a box
 * where a flow takes a minute.
 */
const say = (line) => {
  console.log(line);
  if (logPath) appendFileSync(logPath, `${line}\n`);
};

/** A flow that needs the dev server alive; when it dies the rest are unverified. */
class ServerGone extends Error {}

function matches(name) {
  if (!onlyParts) return true;
  const haystack = name.toLowerCase();
  return onlyParts.some((part) => haystack.includes(part.toLowerCase()));
}

const selected = specs
  .map((spec) => ({
    ...spec,
    flows: spec.flows.filter((f) => matches(`${spec.name} ${f.name}`) && (!routeFilter || spec.name !== "routes" || (f.covers || []).some((c) => routeFilter.includes(c)))),
  }))
  .filter((spec) => spec.flows.length);

if (flag("--list")) {
  for (const spec of selected) {
    console.log(`${spec.name}  (${spec.role || "admin"})`);
    for (const flow of spec.flows) console.log(`  ${flow.name}  covers ${flow.covers.join(", ")}`);
  }
  process.exit(0);
}

if (!chromeAvailable()) {
  console.log("ui: no Chrome. Set CHROME_PATH to a Chrome binary.");
  process.exit(0);
}

const ctx = {
  assertNoErrors,
  bodyText,
  button,
  link,
  shot,
  url,
  visit,
  waitForText,
  warmRoute,
  /** Throw a flow's own failure with the screen's text attached. */
  async fail(page, message) {
    const text = await bodyText(page).catch(() => "");
    throw new Error(`${message}\n  screen: ${text.slice(0, 400)}`);
  },
};

async function serverAlive() {
  // A dev server mid-compile can take a minute to answer, and a 4s probe would
  // read that as dead and retire the rest of the run. Three long tries is the
  // difference between "the machine is busy" and "the server is gone".
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(`${BASE}/login/`, { signal: AbortSignal.timeout(20_000) });
      if (res.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 2_000));
  }
  return false;
}

let server = null;
let browser = null;
const results = [];
let failed = 0;
let unverified = 0;

try {
  server = await ensureServer({ reuse: noServer });
  if (!noServer) say(`server mode: ${SERVER_MODE}${server.buildMs ? ` (built in ${Math.round(server.buildMs / 1000)}s)` : ""}`);
  if (dump) {
    browser = await launchBrowser();
    const world = makeWorld();
    const session = await openSession(browser, { role: "admin", world });
    try {
      await warmRoute(dump, { timeout: 180_000 });
      const status = await visit(session.page, dump, { timeout: 180_000 });
      await session.page.waitForTimeout(1_500);
      const inventory = await session.page.evaluate(() => {
        const text = (el) => (el.innerText || el.getAttribute("aria-label") || el.getAttribute("title") || "").replace(/\s+/g, " ").trim().slice(0, 80);
        const vis = (el) => {
          const b = el.getBoundingClientRect();
          const s = getComputedStyle(el);
          return b.width > 0 && b.height > 0 && s.visibility !== "hidden" && s.display !== "none";
        };
        return {
          headings: [...document.querySelectorAll("h1,h2,h3,[role=heading]")].filter(vis).map(text),
          buttons: [...document.querySelectorAll("button,[role=button]")].filter(vis).map((b) => ({ name: text(b), disabled: b.disabled })),
          links: [...document.querySelectorAll("a[href]")].filter(vis).map((a) => ({ name: text(a), href: a.getAttribute("href") })),
          inputs: [...document.querySelectorAll("input,textarea,select,[contenteditable=true]")].filter(vis).map((i) => ({
            tag: i.tagName.toLowerCase(),
            type: i.type || undefined,
            id: i.id || undefined,
            placeholder: i.getAttribute("placeholder") || undefined,
            aria: i.getAttribute("aria-label") || undefined,
          })),
          text: document.body.innerText.replace(/\s+/g, " ").slice(0, 1_200),
        };
      });
      console.log(JSON.stringify({ route: dump, status, ...inventory }, null, 1));
    } finally {
      await session.close();
    }
    await browser.close();
    process.exit(0);
  }

  browser = await launchBrowser();
  // A long run on a small box accumulates compiled routes in the server's
  // heap until it dies. Restarting it every N flows bounds that; the compile
  // cache on disk makes the restart cheap. 0 means never.
  const restartEvery = Number(process.env.E2E_RESTART_EVERY || 0);
  let sinceStart = 0;
  let gone = false;
  for (const spec of selected) {
    const role = spec.role || "admin";
    for (const flow of spec.flows) {
      const label = `${spec.name} › ${flow.name}`;
      if (logPath) appendFileSync(logPath, `> ${label}\n`);
      if (gone) {
        unverified += 1;
        results.push({ label, status: "UNVERIFIED", ms: 0, detail: "dev server stopped answering" });
        continue;
      }
      if (!(await serverAlive())) {
        gone = true;
        unverified += 1;
        results.push({ label, status: "UNVERIFIED", ms: 0, detail: "dev server stopped answering" });
        continue;
      }
      // Each flow gets a fresh world so one flow's saves cannot make another green.
      const world = flow.world ? flow.world(makeWorld()) : makeWorld();
      let session = null;
      const started = Date.now();
      try {
        session = await openSession(browser, {
          role: flow.role || role,
          signedOut: Boolean(flow.signedOut),
          viewport: flow.viewport || spec.viewport,
          world,
          overrides: flow.overrides || {},
        });
        if (flow.route) await warmRoute(flow.route, { timeout: 180_000 });
        const detail = await flow.run({ ...ctx, ...session, world, base: BASE });
        const ms = Date.now() - started;
        results.push({ label, status: "ok", ms, detail: detail || "" });
        say(`  ok    ${label}  (${ms}ms)  ${detail || ""}`);
      } catch (e) {
        const ms = Date.now() - started;
        const message = String(e?.message || e);
        const machine = /ERR_CONNECTION_REFUSED|ERR_EMPTY_RESPONSE|Target page, context or browser has been closed|Timeout .*exceeded/i.test(message) && !(await serverAlive());
        if (machine) {
          gone = true;
          unverified += 1;
          results.push({ label, status: "UNVERIFIED", ms, detail: "dev server stopped answering" });
          say(`  UNVERIFIED  ${label}  (${ms}ms)  dev server stopped answering`);
        } else {
          failed += 1;
          results.push({ label, status: "FAIL", ms, detail: message.split("\n")[0], message });
          say(`  FAIL  ${label}  (${ms}ms)  ${message.split("\n")[0]}`);
          if (session) {
            const png = await shot(session.page, label);
            say(`        screen shot: ${png}`);
            const text = await bodyText(session.page).catch(() => "");
            say(`        screen: ${text.slice(0, 300)}`);
          }
        }
      } finally {
        await session?.close().catch(() => {});
        sinceStart += 1;
        if (!noServer && restartEvery && sinceStart >= restartEvery) {
          await server?.stop?.();
          await new Promise((r) => setTimeout(r, 1_500));
          server = await ensureServer();
          sinceStart = 0;
        }
      }
    }
  }
} finally {
  await browser?.close().catch(() => {});
  await server?.stop?.();
}

const total = results.length;
const passed = results.filter((r) => r.status === "ok").length;
mkdirSync(dirname(reportPath), { recursive: true });
writeFileSync(reportPath, JSON.stringify({ base: BASE, total, passed, failed, unverified, results }, null, 2));
say(`\n${total} flows: ${passed} passed, ${failed} failed, ${unverified} unverified. Report: ${reportPath}`);
if (failed || (strict && unverified)) process.exit(1);
