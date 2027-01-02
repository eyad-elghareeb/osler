/**
 * osler frontend runtime/perf harness (playwright-core).
 *
 * Usage (from project root):
 *   node perf-run.local.mjs [--cpu=N] [--warm]
 *
 * Measures:
 *   1. Cold load (empty cache context) per route: time to __OSLER_ROUTE_READY__
 *      + long-task summary. CPU-throttled by default (--cpu=4) to model the
 *      low-end tablets osler targets.
 *   2. Warm soft-navigation smoothness: click through the desktop nav
 *      (Dashboard -> QBank -> Learn) and per transition count long frames
 *      (>50ms rAF deltas) and main-thread long tasks.
 */
import { chromium } from "playwright-core";
import { failNoChrome, resolveChrome } from "../e2e/lib/chrome.mjs";

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k, v ?? true];
  }),
);
const BASE = args.base || "http://localhost:3001";
const CPU = Number(args.cpu ?? (args.warm ? 1 : 4));
const SESSION = "osler-local-session";

const browser = await chromium.launch({ executablePath: resolveChrome() ?? failNoChrome("perf-run"), headless: true });

const INSTRUMENT = `
(() => {
  window.__perf = { longTasks: [], frameDeltas: [], measuring: false };
  new PerformanceObserver((l) => {
    for (const e of l.getEntries()) window.__perf.longTasks.push({ start: e.startTime, dur: e.duration });
  }).observe({ type: "longtask", buffered: true });
  let last = 0;
  const loop = (t) => {
    if (window.__perf.measuring && last) window.__perf.frameDeltas.push(t - last);
    last = t;
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
})();
`;

/** Per-route cold-load measurement in its own context. */
async function measureRoute(route) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const cdp = await ctx.newCDPSession(await ctx.newPage().then((p) => p));
  if (CPU > 1) await cdp.send("Emulation.setCPUThrottlingRate", { rate: CPU });
  const [page] = ctx.pages();
  await cdp.send("Network.enable");
  await page.addInitScript(`
    try { localStorage.setItem("${SESSION}", "PerfRunner"); } catch {}
    // pre-complete every walkthrough tour so the spotlight never blocks nav clicks
    for (const t of ["dashboard","qbank-hub","qbank-session","library","osce","flashcards"]) {
      try { localStorage.setItem("osler-walkthrough-v2-" + t, "1"); } catch {}
    }
  `);
  await page.addInitScript(INSTRUMENT);
  const t0 = Date.now();
  await page.goto(BASE + route, { waitUntil: "load", timeout: 120000 });
  await page.waitForFunction(() => window.__OSLER_ROUTE_READY__ === true, null, { timeout: 120000 }).catch(() => {});
  const readyMs = Date.now() - t0;
  // hydration settle: first idle after ready
  const settleMs = await page.evaluate(
    () => new Promise((r) => requestIdleCallback(() => r(performance.now()))),
  );
  const tasks = await page.evaluate(() => window.__perf.longTasks);
  const busy = tasks.reduce((a, b) => a + b.dur, 0);
  const worst = tasks.map((t) => t.dur).sort((a, b) => b - a).slice(0, 4);
  console.log(
    `${route.padEnd(18)} ready=${readyMs}ms idle@${settleMs.toFixed(0)}ms ` +
      `tasks=${tasks.length} busy=${busy.toFixed(0)}ms worst=[${worst.map((x) => Math.round(x)).join(", ")}] cpu=${CPU}x`,
  );
  await page.close();
  await ctx.close();
}

const routes = ["/", "/login/", "/qbank/", "/flashcards/", "/library/", "/osce/", "/videos/", "/profile/", "/settings/"];
console.log("── cold loads ──");
for (const r of routes) await measureRoute(r);

/** Soft-nav smoothness inside one session: click nav buttons, watch jank. */
console.log("── soft navigation (per-transition) ──");
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  if (CPU > 1) {
    const cdp = await ctx.newCDPSession(await ctx.newPage());
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: CPU });
  }
  const [page] = ctx.pages();
  await page.addInitScript(`
    try { localStorage.setItem("${SESSION}", "PerfRunner"); } catch {}
    for (const t of ["dashboard","qbank-hub","qbank-session","library","osce","flashcards"]) {
      try { localStorage.setItem("osler-walkthrough-v2-" + t, "1"); } catch {}
    }
  `);
  await page.addInitScript(INSTRUMENT);
  await page.goto(BASE + "/", { waitUntil: "load", timeout: 120000 });
  await page.waitForFunction(() => window.__OSLER_ROUTE_READY__ === true, null, { timeout: 120000 });
  await page.waitForTimeout(800);
  // fresh guest storage raises the welcome/Quick Guide dialog — dismiss it
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press("Escape").catch(() => {});
    await page.waitForTimeout(150);
  }
  const dialogGone = await page
    .evaluate(() => !document.querySelector('[role="dialog"][aria-label="Quick Guide"], [role="dialog"][aria-modal="true"]'))
    .catch(() => true);
  if (!dialogGone) {
    try { await page.mouse.click(640, 780); await page.waitForTimeout(300); } catch {}
  }

  // Warm the routes first (RSC payloads + chunks prefetch) so subsequent
  // transitions measure render/style cost, not network.
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);
  for (const [label, target] of [["QBank", "/qbank/"], ["Learn", "/learn/"]]) {
    await page.getByRole("button", { name: new RegExp(label.replace("QBank", ".*Q.*Bank"), "i") }).first().click({ timeout: 10000 }).catch(() => {});
  }
  const navPath = ["QBank", "Learn", "QBank", "Learn", "Dashboard"];
  for (const label of navPath) {
    // every fresh click resets its own observation window
    await page.evaluate(() => {
      window.__perf.longTasks = [];
      window.__perf.frameDeltas = [];
      window.__perf.measuring = false;
      window.__t0 = performance.now();
    });
    const idx = ["dashboard", "qbank", "learn"].indexOf(label.toLowerCase());
    if (idx < 0) throw new Error("unknown nav target " + label);
    const btn = page.locator("nav button").nth(idx);
    await btn.click();
    // measure until the click handler finishes + transition settles
    const jank = await page.evaluate(
      () =>
        new Promise((res) => {
          window.__perf.measuring = true;
          setTimeout(() => {
            window.__perf.measuring = false;
            res(window.__perf.frameDeltas);
          }, 1300);
        }),
    );
    const stats = await page.evaluate(() => {
      const d = window.__perf.frameDeltas;
      const worst = d.filter((x) => x > 50).sort((a, b) => b - a);
      return { n: d.length, worst25: worst.slice(0, 5), tasks: window.__perf.longTasks.length, busy: window.__perf.longTasks.reduce((a, b) => a + b.dur, 0) };
    });
    const long = jank.filter((x) => x > 32).length;
    console.log(
      `  -> ${label.padEnd(10)} frames=${stats.n} long(>32)=${long} worst=[${stats.worst25.map((x) => x.toFixed(0)).join(", ")}] tasks=${stats.tasks} busy=${stats.busy.toFixed(0)}ms`,
    );
  }
  await page.close();
  await ctx.close();
}

await browser.close();
