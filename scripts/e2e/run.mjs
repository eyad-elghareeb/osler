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
 * The roadmap's three flows are sign in, an exam sitting, and publishing. Sign
 * in and publishing run by default. The exam flow is written but has never had
 * a green run: see docs/e2e.md.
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
    const p = url.pathname.replace(/^\/c\/[^/]+(?=\/v1\/)/, "");
    if (extra[p]) return extra[p](route, url);
    if (p === "/v1/health") return route.fulfill({ json: { ok: true, googleEnabled: false, turnstileEnabled: false } });
    if (p === "/v1/auth/login") return route.fulfill({ json: session });
    if (p === "/v1/admin/me") return route.fulfill({ json: { user, adminEmail: null, capabilities: { manageUsers: true, manageContent: true, manageInstance: true } } });
    if (p === "/v1/admin/cohorts") return route.fulfill({ json: { current: "default", default: "default", cohorts: ["default"] } });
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
      // A resource that fails because the dev server died is the machine, not
      // the app: the flow's own assertions decide whether the screen worked.
      const hard = errors.filter((e) => !/favicon|ResizeObserver|net::ERR_CONNECTION_/i.test(e));
      if (hard.length) throw new Error(`console errors: ${hard.slice(0, 3).join(" | ")}`);
      return "session stored, login form dismissed";
    },
  },
  {
    name: "publishing",
    what: "an admin dry-runs the pipeline, publishes the batch, then takes it back",
    async run(page, errors) {
      const step = (name) => { if (process.env.E2E_TRACE) console.log(`        step: ${name}`); };
      // A signed-in super admin: the pipeline page is guarded, and a guard that
      // bounces the page would make the rest of the flow assert on nothing.
      await page.addInitScript((s) => {
        sessionStorage.setItem("osler-cloud-session-v1", JSON.stringify(s));
      }, session);
      // The batch list is the page's memory of what publishing did, so the stub
      // keeps it: the publish adds a batch and the undo marks it undone. A stub
      // that answers every call the same way cannot prove the undo happened.
      let batches = [];
      const DRY_RUN = {
        ok: true,
        checked: 2,
        discovered: true,
        partial: false,
        verdict: "ready",
        counts: { total: 2, publishable: 2, blocked: 0, new: 1, changed: 1, unchanged: 0 },
        items: [
          { key: "qbank/cardio/q1.json", dstKey: "qbank/cardio/q1.json", category: "qbank", kind: "new", block: null, errors: [] },
          { key: "qbank/cardio/q2.json", dstKey: "qbank/cardio/q2.json", category: "qbank", kind: "changed", block: null, errors: [] },
        ],
        blocks: [],
        categories: ["qbank"],
        truncated: false,
      };
      await page.route("**/v1/admin/content/**", async (route) => {
        const p = new URL(route.request().url()).pathname;
        if (p.endsWith("/pipeline/dry-run")) return route.fulfill({ json: DRY_RUN });
        if (p.endsWith("/publish-batch")) {
          const keys = JSON.parse(route.request().postData() || "{}").keys || [];
          batches = [{ id: "batch-1", actor_id: "u1", created_at: Math.floor(Date.now() / 1000), files: keys.length, published: keys.length, failed: 0, status: "open", undone_at: null }];
          return route.fulfill({ json: { ok: true, batchId: "batch-1", published: keys, failed: 0, failedKeys: [], skippedKeys: [], remaining: 0, complete: true, categories: ["qbank"] } });
        }
        if (p.endsWith("/undo")) {
          batches = batches.map((b) => ({ ...b, status: "undone", undone_at: Math.floor(Date.now() / 1000) }));
          return route.fulfill({ json: { ok: true, batchId: "batch-1", verdict: "clean", restored: ["qbank/cardio/q2.json"], deleted: ["qbank/cardio/q1.json"], conflicts: [], skipped: [], remaining: 0 } });
        }
        if (p.endsWith("/batches")) return route.fulfill({ json: { batches } });
        return route.fulfill({ json: {} });
      });
      step("open the pipeline");
      await page.goto(`${BASE}/admin/pipeline/`, { waitUntil: "domcontentloaded" });
      const dryRun = page.getByRole("button", { name: /^\s*Dry run\s*$|^\s*فحص مبدئي\s*$/i });
      await dryRun.waitFor({ timeout: 60_000 });
      step("dry run");
      await dryRun.click();
      // The verdict is the page's own statement that the dry run read the
      // staging area, so the flow asserts on it rather than on a spinner.
      await page.waitForSelector("text=/Ready to publish|جاهز للنشر/i", { timeout: 30_000 });
      const publish = page.getByRole("button", { name: /^\s*Publish 2\s*$|^\s*نشر 2\s*$/i });
      if (!(await publish.count())) throw new Error("the dry run listed no publishable count");
      step("publish");
      await publish.first().click();
      await page.waitForSelector("text=/2 files published, 0 left to send|نُشر 2 ملفًا/i", { timeout: 30_000 });
      step("undo");
      const undo = page.getByRole("button", { name: /^\s*Undo\s*$|^\s*تراجع\s*$/i });
      await undo.first().waitFor({ timeout: 30_000 });
      await undo.first().click();
      await page.waitForSelector("text=/Batch undone|تم التراجع عن الدفعة/i", { timeout: 30_000 });
      // The batch row has to say it too: a toast alone can outlive the truth.
      await page.waitForSelector("text=/^Undone$|^تم التراجع$/i", { timeout: 30_000 });
      // A resource that fails because the dev server died is the machine, not
      // the app: the flow's own assertions decide whether the screen worked.
      const hard = errors.filter((e) => !/favicon|ResizeObserver|net::ERR_CONNECTION_/i.test(e));
      if (hard.length) throw new Error(`console errors: ${hard.slice(0, 3).join(" | ")}`);
      return "dry run, published 2, batch undone";
    },
  },
  {
    name: "exam",
    what: "a student starts a quiz from a pack, answers every question, ends the test and sees a score",
    async run(page, errors) {
      const step = (name) => { if (process.env.E2E_TRACE) console.log(`        step: ${name}`); };
      // The repo ships a real qbank pack under public/osler-content, so this
      // flow loads content the same way a student does instead of stubbing it.
      step("open the pack");
      await page.goto(`${BASE}/qbank/?uid=quiz-cardiology-acute-coronary`, { waitUntil: "domcontentloaded" });
      const start = page.getByRole("button", { name: /^\s*Start (quiz|session)\s*$|^\s*ابدأ/i });
      await start.first().waitFor({ timeout: 90_000 });
      step("start");
      await start.first().click();
      // Answer every question: the option rows are radios, and the view moves
      // on its own or through a next control, so try both.
      let answered = 0;
      for (let i = 0; i < 12; i++) {
        const radio = page.locator('[role="radio"]').first();
        if (!(await radio.count())) break;
        await radio.click();
        answered += 1;
        await page.waitForTimeout(400);
        const next = page.getByRole("button", { name: /^\s*(Next|Next question|التالي)\s*$/i });
        if (await next.count()) await next.first().click().catch(() => {});
        await page.waitForTimeout(300);
      }
      if (answered === 0) throw new Error("no answer options ever appeared");
      step(`answered ${answered}, ending the test`);
      const finish = page.getByRole("button", { name: /^\s*(End test|Finish|Submit)\s*$|^\s*إنهاء/i });
      if (!(await finish.count())) throw new Error(`no end-test control after answering ${answered}`);
      await finish.first().click();
      const confirm = page.getByRole("dialog").getByRole("button", { name: /^\s*(End test|Submit exam|إنهاء)\s*$/i });
      await confirm.first().waitFor({ timeout: 15_000 });
      await confirm.first().click();
      // The score is the point of the flow: the result screen has to appear and
      // carry a percentage, not just a "session saved" toast.
      step("waiting for the result");
      await page.waitForSelector("text=/%/", { timeout: 30_000 });
      const body = await page.locator("body").innerText();
      if (!/(score|correct|result|النتيجة|صحيح)/i.test(body)) throw new Error("no result summary on screen");
      // A resource that fails because the dev server died is the machine, not
      // the app: the flow's own assertions decide whether the screen worked.
      const hard = errors.filter((e) => !/favicon|ResizeObserver|net::ERR_CONNECTION_/i.test(e));
      if (hard.length) throw new Error(`console errors: ${hard.slice(0, 3).join(" | ")}`);
      return `started, answered ${answered}, ended, result shown`;
    },
  },
  {
    name: "floating",
    what: "toasts and the shortcut hint rest above the pinned action bar, at 820 and at 1280",
    async run(page, errors) {
      const step = (name) => { if (process.env.E2E_TRACE) console.log(`        step: ${name}`); };
      // The rule (AGENTS.md, "Floating surfaces"): a floating surface rests
      // ABOVE the pinned bottom bar, never on top of a control in it. This flow
      // measures the two surfaces that were caught covering the quiz's primary
      // button — the toast viewport and the shortcut hint — against the bar's
      // own top edge.
      //
      // Geometry, not class names. A class name can be right while the offset
      // is wrong: `bottom-0` and `sm:bottom-8` both shipped, and both were
      // clear at 390 and covering the button at 820 and 1280. The widths are
      // both checked for the same reason — the defect was reported at 820 and
      // was never an 820 problem.
      //
      // The session is seeded into the app's own storage rather than driven
      // from a shipped pack: the flow is about where a floating surface comes
      // to rest on a live quiz screen, and a pack that fails to load would make
      // it fail for a reason that has nothing to do with the rule.
      // The setup wizard owns a fresh profile: a flow that lands on "Set up
      // Osler" measures the wizard, not the quiz screen.
      // This instance has cloud enabled, so the app gates on a session, and a
      // fresh profile also owns the setup wizard. Both are the same stub the
      // publishing flow signs in with: a flow that lands on the login screen or
      // the wizard measures those screens, not the quiz screen.
      await page.addInitScript((signedIn) => {
        try {
          sessionStorage.setItem("osler-cloud-session-v1", JSON.stringify(signedIn));
          localStorage.setItem("osler-onboarding-complete", "1");
          localStorage.setItem("osler_cookie_consent", "1");
          for (const tour of ["dashboard", "qbank-hub", "qbank-session", "library", "osce", "flashcards"]) {
            localStorage.setItem(`osler-walkthrough-v2-${tour}`, "1");
          }
        } catch {}
      }, session);
      const results = [];
      for (const width of [820, 1280]) {
        step(`seed a live session for ${width}`);
        await page.setViewportSize({ width, height: 1000 });
        await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
        await page.waitForTimeout(2500);
        const seeded = await page.evaluate(async () => {
          const state = {
            examId: "e2e-floating-exam", attemptId: "e2e-floating-attempt",
            title: "Floating surfaces", language: "en",
            deadlineAt: Date.now() + 3_600_000, startedAt: Date.now(), attemptNumber: 1,
            questions: [
              {
                id: "q1", type: "mcq",
                question: "A 34-year-old woman presents with fatigue and palpitations. Which is the most likely diagnosis?",
                options: ["Hyperthyroidism", "Iron deficiency anaemia", "Atrial fibrillation", "Anxiety disorder"],
              },
              {
                id: "q2", type: "mcq",
                question: "Which investigation is most appropriate first line?",
                options: ["TSH", "Full blood count", "ECG", "Holter monitor"],
              },
            ],
            assetBase: "", assetTicket: "", clockSkewMs: 0, answers: {}, flagged: {}, currentIndex: 0,
          };
          const raw = JSON.stringify(state);
          const db = await new Promise((resolve, reject) => {
            const request = indexedDB.open("osler-db-v1");
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
          if (!db.objectStoreNames.contains("settings")) return "no settings store";
          const prefs = JSON.stringify({
            fontFamily: "system", fontSize: 17, fontWeight: 700, lineHeight: 1.7,
            textAffectsChoices: false, autoSubmit: true, autoAdvance: false, allowRetry: false,
            confirmFinish: true, timerWarnSec: 300, explanationMode: "split", questionAlign: "left",
            splitRatio: 0.55, proximitySidebar: false, scrolling: true,
            progressResolution: "override", interfaceMode: "osler",
          });
          await new Promise((resolve, reject) => {
            const tx = db.transaction("settings", "readwrite");
            const store = tx.objectStore("settings");
            for (const key of ["osler-exam-active-v1::account:guest", "osler-exam-active-v1::account:user:Harness", "osler-exam-active-v1::account:user:eyad", "osler-exam-active-v1::account:user:Eyad", "osler-exam-active-v1::account:user:u1"]) {
              store.put({ key, value: raw });
            }
            for (const key of ["quiz-settings-v1", "quiz-settings-v1::account:guest", "quiz-settings-v1::account:user:Harness", "quiz-settings-v1::account:user:eyad", "quiz-settings-v1::account:user:Eyad", "quiz-settings-v1::account:user:u1"]) {
              store.put({ key, value: prefs });
            }
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
          });
          return "seeded";
        });
        if (seeded !== "seeded") throw new Error(`could not seed a session: ${seeded}`);

        step("open the session");
        await page.goto(`${BASE}/qbank/?examLaunch=1`, { waitUntil: "domcontentloaded" });
        const radio = page.locator('[role="radio"]').first();
        await radio.waitFor({ timeout: 60_000 });
        await radio.click();
        await page.waitForTimeout(600);

        // The bar that owns the bottom edge, found the way a student sees it:
        // the visible footer sitting on the viewport's bottom edge.
        const barBox = await page.evaluate(() => {
          const bars = [...document.querySelectorAll("footer")]
            .map((el) => el.getBoundingClientRect())
            .filter((r) => r.height > 0 && r.bottom > window.innerHeight - 6);
          if (!bars.length) return null;
          const tallest = bars.sort((a, b) => b.height - a.height)[0];
          return { top: Math.round(tallest.top), bottom: Math.round(tallest.bottom) };
        });
        if (!barBox) throw new Error(`no pinned action bar at the bottom of the screen at ${width}`);

        // 1. The toast, through the app's own path: the report dialog's
        //    validation toast. Not a test hook — the achievement toast rides the
        //    same viewport, so this measures the surface that was reported.
        step("toast: report dialog, submit it empty");
        // Clicked through the DOM: the control is inside a footer that the
        // session chrome animates, and Playwright's actionability check spends
        // its whole timeout on a control that is there and clickable.
        const reportOpened = await page.evaluate(() => {
          const buttons = [...document.querySelectorAll('[data-walkthrough="qbank-reporting"]')];
          const target = buttons.find((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          });
          if (!target) return buttons.length ? "present but not painted" : "not in the DOM";
          target.click();
          return "clicked";
        });
        if (reportOpened !== "clicked") throw new Error(`no report control on the session screen at ${width}: ${reportOpened}`);
        const dialog = page.getByRole("dialog").last();
        await dialog.waitFor({ timeout: 15_000 });
        await dialog.getByRole("button", { name: /submit|send report|إرسال/i }).first().click();
        const toast = page.locator('[data-slot="toast"]').first();
        await toast.waitFor({ timeout: 15_000 });
        const toastBox = await toast.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return { top: Math.round(r.top), bottom: Math.round(r.bottom) };
        });
        // Cancel, not Escape: Escape dismisses the toast too, and the toast is
        // the thing being measured.
        await dialog.getByRole("button", { name: /cancel|إلغاء/i }).first().click();
        await page.waitForTimeout(400);

        // 2. The shortcut hint, through the app's own path: the first key of a
        //    chord shows the half-typed prefix.
        step("hint: press g");
        await page.keyboard.press("g");
        const hint = page.locator('[role="status"] kbd').first();
        await hint.waitFor({ timeout: 10_000 });
        const hintBox = await hint.evaluate((el) => {
          const r = (el.parentElement ?? el).getBoundingClientRect();
          return { top: Math.round(r.top), bottom: Math.round(r.bottom) };
        });

        for (const [label, box] of [["toast", toastBox], ["hint", hintBox]]) {
          if (box.bottom > barBox.top) {
            throw new Error(
              `${label} covers the pinned action bar at ${width}: ${label} ${box.top}-${box.bottom}, ` +
              `bar top ${barBox.top}, overlap ${box.bottom - barBox.top}px`,
            );
          }
        }
        results.push(`${width}: toast ${toastBox.top}-${toastBox.bottom}, hint ${hintBox.top}-${hintBox.bottom}, bar top ${barBox.top}`);
      }
      // A resource that fails because the dev server died is the machine, not
      // the app: the flow's own assertions decide whether the screen worked.
      // The stub answers every /v1 call with {}, so the content manifest has no
      // packs to read and the reader throws on the empty shape. The whole
      // message, not the phrase "QBank manifest": a 500, a schema mismatch or a
      // manifest that 401s after the session expires are the app's own failures
      // and must still fail the flow.
      const stubManifest = /Failed to load QBank manifest: TypeError: Cannot read properties of undefined \(reading 'flatMap'\)/;
      const hard = errors.filter(
        (e) => !/favicon|ResizeObserver|net::ERR_CONNECTION_/i.test(e) && !stubManifest.test(e),
      );
      if (hard.length) throw new Error(`console errors: ${hard.slice(0, 3).join(" | ")}`);
      return results.join("; ");
    },
  },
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
    // A server that is already listening means an earlier run left one behind.
    // Driving that one makes a stale build look green, so stop and say so
    // rather than measuring the wrong app.
    const occupied = await fetch(`${BASE}/login/`).then(() => true).catch(() => false);
    if (occupied) {
      throw new Error(`something is already answering on ${BASE}. Stop it, or pass --no-server to use it deliberately.`);
    }
    server = spawn("npx", ["next", "dev", "-p", String(PORT)], { stdio: "ignore", detached: false });
    const up = await waitForServer();
    if (!up) throw new Error(`server did not answer on ${BASE}`);
  }

  // The dev server and Chrome share this machine's memory; without these Chrome
  // runs out of shared memory mid-flow and the run dies with a closed target.
  const launch = () =>
    chromium.launch({
      executablePath: CHROME,
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--no-zygote"],
    });
  let browser = await launch();
  for (const flow of FLOWS) {
    if (only && flow.name !== only) continue;
    // The exam flow is written but unverified: compiling /qbank in dev takes
    // longer than this machine gives a single command window, so the flow has
    // never had a green run. E2E_EXAM=1 runs it on a machine that can.
    if (flow.name === "exam" && process.env.E2E_EXAM !== "1") {
      console.log("  skip  exam  (E2E_EXAM=1 to run; needs a dev server that can compile /qbank)");
      continue;
    }
    let context;
    try {
      context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    } catch {
      // Chrome died between flows (a small box running the dev server too).
      // One relaunch is cheaper than a red suite that names the app.
      console.log("  note  Chrome closed between flows; relaunching it once");
      await browser.close().catch(() => {});
      browser = await launch();
      context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    }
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
