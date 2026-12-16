#!/usr/bin/env node
/**
 * End-to-end flows: `npm run test:e2e`.
 *
 * These drive the real app in a real browser against a stubbed Worker. That
 * split is deliberate: the Worker's own behaviour is covered by the 1,000-odd
 * vitest tests in cloudflare/worker, and what those cannot see is the browser
 * half — a session that does not persist, a form that never leaves the screen,
 * a screen that throws while rendering.
 *
 * The roadmap's three flows are sign in, an exam sitting, and publishing.
 * Sign in is here; the other two are named in FLOWS below and are not written
 * yet, so nothing claims they pass.
 *
 * Usage:
 *   npm run test:e2e                 # boots a dev server on :3100, runs every flow
 *   E2E_BASE_URL=http://localhost:3100 npm run test:e2e -- --no-server
 *   npm run test:e2e -- --only signin --keep-open
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

const CHROME = process.env.CHROME_PATH || "/usr/bin/google-chrome";
const PORT = Number(process.env.E2E_PORT || 3100);
const BASE = process.env.E2E_BASE_URL || `http://localhost:${PORT}`;
const args = process.argv.slice(2);
const only = args.includes("--only") ? args[args.indexOf("--only") + 1] : null;
const noServer = args.includes("--no-server") || Boolean(process.env.E2E_BASE_URL);
const keepOpen = args.includes("--keep-open");

if (!existsSync(CHROME)) {
  console.log(`e2e: no Chrome at ${CHROME}. Set CHROME_PATH to a Chrome binary.`);
  process.exit(0);
}

const { chromium } = await import("playwright-core");

const config = {
  cloud: { enabled: true, apiUrl: "same-origin", syncQbank: true, syncFlashcards: true, syncContent: true, turnstileSiteKey: "" },
  site: { name: "Osler" },
};
const user = { id: "u1", username: "eyad", displayName: "Eyad", role: "admin", email: "eyad@example.com" };
const session = { token: "e2e-token", expiresAt: Date.now() + 3_600_000, user };

/** Every flow gets the same stub surface; a flow can add routes of its own. */
async function stub(context, extra = {}) {
  await context.route("**/osler.config.json*", (r) => r.fulfill({ json: config }));
  await context.route("**/v1/**", async (route) => {
    const url = new URL(route.request().url());
    const p = url.pathname;
    if (extra[p]) return extra[p](route, url);
    if (p === "/v1/health") return route.fulfill({ json: { ok: true, googleEnabled: false, turnstileEnabled: false } });
    if (p === "/v1/auth/login") return route.fulfill({ json: session });
    if (p === "/v1/admin/me") return route.fulfill({ json: { user, adminEmail: null } });
    return route.fulfill({ json: {} });
  });
}

const FLOWS = [
  {
    name: "signin",
    what: "a returning student signs in with a username and password",
    async run(page, errors) {
      const step = (name) => { if (process.env.E2E_TRACE) console.log(`        step: ${name}`); };
      step("open login");
      await page.goto(`${BASE}/login/?cloudAuthError=invite`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector("#username", { timeout: 60_000 });
      // The field exists in the server-rendered HTML before React attaches its
      // handler; clicking into that window submits nothing and reads as a
      // sign-in that did nothing. Wait for the instance check to land, which is
      // also what the form itself waits for before it will sign anyone in.
      await page.waitForTimeout(1500);
      await page.fill("#username", "eyad");
      await page.locator('input[type="password"]').first().fill("correct horse battery");
      // The form's own submit, not the "create account" switch that sits beside
      // it: clicking the switch creates a local profile and never reaches the
      // Worker, which would make this flow pass for the wrong reason.
      const signIn = page.getByRole("button", { name: /^\s*(sign in|تسجيل الدخول)\s*$/i });
      if (await signIn.count()) await signIn.first().click();
      else await page.locator('form button[type="submit"]').last().click();
      // The session has to reach storage, or every later screen is signed out.
      step("clicked submit, waiting for the session in storage");
      try {
        await page.waitForFunction(() => Boolean(sessionStorage.getItem("osler-cloud-session-v1")), null, { timeout: 30_000 });
      } catch (e) {
        const keys = await page.evaluate(() => ({ s: Object.keys(sessionStorage), l: Object.keys(localStorage) }));
        throw new Error(`no session in sessionStorage (keys: ${JSON.stringify(keys)})`);
      }
      const stored = await page.evaluate(() => JSON.parse(sessionStorage.getItem("osler-cloud-session-v1")));
      if (stored?.token !== "e2e-token") throw new Error(`session token not stored: ${JSON.stringify(stored)}`);
      // And no local profile was created alongside it: a credential submit that
      // also leaves a name-only session behind is the bug this flow exists for.
      const localSession = await page.evaluate(() => sessionStorage.getItem("osler-local-session"));
      if (localSession) throw new Error(`a local profile was created: ${localSession.slice(0, 80)}`);
      step("session stored, waiting for the form to go");
      // And the form has to stop being visible: a sign-in that leaves the form
      // on screen looks successful and is not. (The route can stay mounted, so
      // this checks visibility rather than presence in the DOM.)
      await page.waitForFunction(() => {
        const field = document.querySelector("#username");
        if (!field) return true;
        const box = field.getBoundingClientRect();
        return box.width === 0 && box.height === 0;
      }, null, { timeout: 30_000 });
      step("form gone, waiting for the dashboard");
      // The dashboard has to be the thing that replaced it.
      await page.waitForSelector("text=/Good morning|Welcome back|صباح الخير/i", { timeout: 30_000 });
      const hard = errors.filter((e) => !/favicon|ResizeObserver/i.test(e));
      if (hard.length) throw new Error(`console errors: ${hard.slice(0, 3).join(" | ")}`);
      return "session stored, login form dismissed";
    },
  },
  // Not written yet, and listed so nobody reads a green run as full coverage:
  //   exam        start an attempt, answer, submit, see the score
  //   publishing  dry run, publish a batch, undo it
];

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

let failed = 0;
try {
  if (!noServer) {
    server = spawn("npx", ["next", "dev", "-p", String(PORT)], { stdio: "ignore", detached: false });
    const up = await waitForServer();
    if (!up) throw new Error(`server did not answer on ${BASE}`);
  }

  const browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
  for (const flow of FLOWS) {
    if (only && flow.name !== only) continue;
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    // Without this the app reads the repo's own osler.config.json (cloud off)
    // and every flow would be exercising a different app than the one we ship.
    await stub(context);
    const errors = [];
    const page = await context.newPage();
    page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
    page.on("pageerror", (e) => errors.push(String(e.message || e)));
    const started = Date.now();
    try {
      const detail = await flow.run(page, errors);
      console.log(`  ok    ${flow.name}  (${Date.now() - started}ms)  ${detail}`);
    } catch (e) {
      failed += 1;
      console.log(`  FAIL  ${flow.name}: ${String(e.message || e).split("\n")[0]}`);
      // What the screen said, so a red flow does not need a second run to read.
      try {
        const text = (await page.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 300);
        console.log(`        screen: ${text}`);
        const diag = await page.evaluate(() => ({
          cloud: JSON.parse(localStorage.getItem("osler-config-cache") || "{}").cloud,
        }));
        console.log(`        config.cloud: ${JSON.stringify(diag.cloud)}`);
      } catch {}
      if (keepOpen) await page.screenshot({ path: `/tmp/e2e-${flow.name}.png`, fullPage: true }).catch(() => {});
    } finally {
      await context.close();
    }
  }
  await browser.close();
} finally {
  if (server) server.kill("SIGTERM");
}

console.log(failed ? `\n${failed} flow(s) failed` : "\nall flows passed");
process.exit(failed ? 1 : 0);
