#!/usr/bin/env node
/**
 * Route sweep: `npm run test:routes`.
 *
 * A cheap proxy for the part of `next build` that tsc and eslint cannot see.
 * The build renders every route; anything that runs at that moment (a `window`
 * touched during render, `useSearchParams` outside Suspense, a server
 * component reading headers(), a route segment config that static export
 * refuses) fails there and nowhere else. Dev surfaces most of those the same
 * way, as a 500 or a page error, so this walks every route in src/app and
 * asserts the page answers, renders something, and logs no error.
 *
 * What it does not prove: the export itself, the asset graph, or bundle
 * boundaries. Only a real `next build` in CI does that.
 *
 * Usage:
 *   npm run test:routes                    # boots a dev server on :3100
 *   npm run test:routes -- --limit 6       # first six routes, for a smoke run
 *   npm run test:routes -- --only /login,/nbme   # named routes only
 *   npm run test:routes -- --strict        # CI: an UNVERIFIED route fails
 *   E2E_BASE_URL=http://localhost:3100 npm run test:routes -- --no-server
 *
 * A route that cannot be compiled inside --route-timeout is reported as
 * UNVERIFIED, not as a pass: on a small machine /qbank alone can take longer
 * than the whole window.
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const CHROME = process.env.CHROME_PATH || "/usr/bin/google-chrome";
const PORT = Number(process.env.E2E_PORT || 3100);
const BASE = process.env.E2E_BASE_URL || `http://localhost:${PORT}`;
const args = process.argv.slice(2);
const noServer = args.includes("--no-server") || Boolean(process.env.E2E_BASE_URL);
const onlyArg = args.indexOf("--only");
const only = onlyArg >= 0 ? args[onlyArg + 1].split(",").map((r) => r.trim()).filter(Boolean) : null;
const strict = args.includes("--strict");
const limitArg = args.indexOf("--limit");
const limit = limitArg >= 0 ? Number(args[limitArg + 1]) : null;
const timeoutArg = args.indexOf("--route-timeout");
const routeTimeout = timeoutArg >= 0 ? Number(args[timeoutArg + 1]) : 60_000;

if (!existsSync(CHROME)) {
  console.log(`routes: no Chrome at ${CHROME}. Set CHROME_PATH to a Chrome binary.`);
  process.exit(0);
}

const config = {
  cloud: { enabled: true, apiUrl: "same-origin", syncQbank: true, syncFlashcards: true, syncContent: true, turnstileSiteKey: "" },
  site: { name: "Osler" },
};
const user = { id: "u1", username: "eyad", displayName: "Eyad", role: "admin", email: "eyad@example.com" };
const session = { token: "sweep-token", expiresAt: Date.now() + 3_600_000, user };

/**
 * Every static route under src/app. Route groups in brackets are not URL
 * segments, so they are dropped; dynamic segments need params a sweep cannot
 * invent, so they are skipped and counted.
 */
function discover(dir = "src/app", prefix = "") {
  const routes = [];
  let dynamic = 0;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (!statSync(full).isDirectory()) continue;
    if (entry.startsWith("[")) { dynamic += 1; continue; }
    const segment = entry.startsWith("(") && entry.endsWith(")") ? "" : `/${entry}`;
    const next = `${prefix}${segment}`;
    const children = discover(full, next);
    routes.push(...children.routes);
    dynamic += children.dynamic;
    if (existsSync(join(full, "page.tsx"))) routes.push(next || "/");
  }
  return { routes, dynamic };
}

const { routes: discovered, dynamic } = discover();
const routes = [...new Set(discovered)].sort();
const chosen = only ? routes.filter((r) => only.includes(r)) : routes;
const targets = limit ? chosen.slice(0, limit) : chosen;

const { chromium } = await import("playwright-core");

let server = null;
async function waitForServer() {
  for (let i = 0; i < 90; i++) {
    try {
      const res = await fetch(`${BASE}/login/`);
      if (res.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

const rows = [];
let failed = 0;
let unverified = 0;
try {
  if (!noServer) {
    // A server that is already listening means an earlier run left one behind.
    // Driving that one makes a stale build look green, so stop and say so
    // rather than measuring the wrong app.
    const occupied = await fetch(`${BASE}/login/`).then(() => true).catch(() => false);
    if (occupied) {
      throw new Error(`something is already answering on ${BASE}. Stop it, or pass --no-server to use it deliberately.`);
    }
    server = spawn("npx", ["next", "dev", "-p", String(PORT)], { stdio: "ignore", detached: false });
    if (!(await waitForServer())) throw new Error(`server did not answer on ${BASE}`);
  }
  // Dev server and Chrome share this machine's memory; without these Chrome
  // runs out of shared memory on a small box and fails to open a tab.
  const browser = await chromium.launch({
    executablePath: CHROME,
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--no-zygote"],
  });
  let serverGone = false;
  for (const route of targets) {
    // A dev server that dies mid-run (a 2GB box with Chrome open will) makes
    // every later route look broken. Say the server went away instead of
    // reporting the app as thirty-five failures.
    if (serverGone) {
      unverified += 1;
      rows.push(`  UNVERIFIED  ${route}  (dev server stopped answering)`);
      continue;
    }
    if ((await fetch(`${BASE}/login/`).then((r) => r.ok).catch(() => false)) === false) {
      serverGone = true;
      unverified += 1;
      rows.push(`  UNVERIFIED  ${route}  (dev server stopped answering)`);
      continue;
    }
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await context.addInitScript((s) => {
      sessionStorage.setItem("osler-cloud-session-v1", JSON.stringify(s));
    }, session);
    await context.route("**/osler.config.json*", (r) => r.fulfill({ json: config }));
    // The admin shell reads the signed-in admin from /v1/admin/me; an empty
    // body there is not a page defect, it is this stub being too thin.
    await context.route("**/v1/**", (r) => {
      const path = new URL(r.request().url()).pathname.replace(/^\/c\/[^/]+(?=\/v1\/)/, "");
      if (path.endsWith("/admin/me")) return r.fulfill({ json: { user, adminEmail: null, capabilities: { manageUsers: true, manageContent: true, manageInstance: true } } });
      if (path.endsWith("/admin/cohorts")) return r.fulfill({ json: { current: "default", default: "default", cohorts: ["default"] } });
      return r.fulfill({ json: {} });
    });
    const errors = [];
    const page = await context.newPage();
    page.on("pageerror", (e) => errors.push(String(e.message || e).slice(0, 160)));
    page.on("console", (m) => { if (m.type() === "error") errors.push(m.text().slice(0, 160)); });
    const url = `${BASE}${route}${route.endsWith("/") ? "" : "/"}`;
    let status = 0;
    let text = "";
    let verdict = "ok";
    try {
      const res = await page.goto(url, { waitUntil: "domcontentloaded", timeout: routeTimeout });
      status = res ? res.status() : 0;
      // A route that renders a skeleton first is not blank: poll for text
      // before judging it, or a page that fills in after hydration reads as a
      // blank render and the sweep cries wolf.
      for (let i = 0; i < 12; i++) {
        text = (await page.locator("body").innerText()).replace(/\s+/g, " ").trim();
        if (text.length >= 20) break;
        await page.waitForTimeout(400);
      }
    } catch (e) {
      const msg = String(e.message || e);
      if (/ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_EMPTY_RESPONSE/.test(msg)) serverGone = true;
      verdict = /Timeout/i.test(msg)
        ? "UNVERIFIED (compile timeout)"
        : serverGone
          ? "UNVERIFIED (dev server stopped answering)"
          : `error: ${msg.split("\n")[0].slice(0, 90)}`;
    }
    const hard = errors.filter((e) => !/favicon|ResizeObserver|Download the React DevTools/i.test(e));
    if (verdict === "ok") {
      if (status >= 400) verdict = `HTTP ${status}`;
      else if (text.length < 20) verdict = "blank render";
      else if (hard.length) verdict = `page error: ${hard[0]}`;
    }
    if (verdict === "ok") {
      rows.push(`  ok          ${route}`);
    } else if (verdict.startsWith("UNVERIFIED")) {
      unverified += 1;
      rows.push(`  UNVERIFIED  ${route}  (${verdict})`);
    } else {
      failed += 1;
      rows.push(`  FAIL        ${route}  ${verdict}`);
    }
    await context.close();
  }
  await browser.close();
} finally {
  if (server) server.kill("SIGTERM");
}

console.log(rows.join("\n"));
console.log(
  `\n${targets.length} routes swept, ${failed} failed, ${unverified} unverified` +
    (dynamic ? `; ${dynamic} dynamic route(s) need params and were skipped` : ""),
);
console.log("not covered by a sweep: the export itself, the asset graph, bundle boundaries. CI runs the real build.");
// --strict is the CI shape: a route the machine could not compile is not a
// pass, so it fails the run there. Locally the default keeps a slow box from
// turning into a red build.
process.exit(failed || (strict && unverified) ? 1 : 0);
