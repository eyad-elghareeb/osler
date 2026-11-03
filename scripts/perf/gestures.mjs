/**
 * Gesture smoothness probe for the two heavy gesture surfaces:
 *   1. NavigationStack folder swipe-back (QBank content tab subfolder layers).
 *   2. Quiz-session vertical page gallery (swipe between questions).
 *
 * Run against a served static export:
 *   npx serve out -l 3001 --no-clipboard
 *   node scripts/perf/gestures.mjs [--cpu=4] [--rounds=2]
 *
 * Drives real pointer events through Playwright's mouse (headless Chrome
 * fires pointer events for mouse input, so the vertical gallery and the
 * framer drag machinery both engage), and measures rAF deltas + longtask
 * time inside each gesture window at 4x CPU throttle (matches osler's
 * low-end tablet target).
 */
import { chromium } from "playwright-core";

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k, v ?? true];
  }),
);
const BASE = args.base || "http://localhost:3001";
const CPU = Number(args.cpu ?? 4);
const ROUNDS = Number(args.rounds ?? 2);
const TIER = args.tier === "constrained" ? "constrained" : "standard";
const SESSION = "osler-local-session";

const browser = await chromium.launch({ channel: "chrome", headless: true });
const ctx = await browser.newContext({ viewport: { width: 412, height: 892 } });
const page = await ctx.newPage();
const cdp = await ctx.newCDPSession(page);
if (CPU > 1) await cdp.send("Emulation.setCPUThrottlingRate", { rate: CPU });

await page.addInitScript(`
  try { localStorage.setItem("${SESSION}", JSON.stringify({ id: "sess", deckKind: "local", name: "Perf" })); } catch {}
  for (const t of ["dashboard","qbank-hub","qbank-session","library","osce","flashcards"]) {
    try { localStorage.setItem("osler-walkthrough-v2-" + t, "1"); } catch {}
  }
  // Emulate the SM-T580-class target: 4 cores, 2 GB memory. applyPerformanceTier()
  // reads these at boot and flips data-perf="low" + the constrained warm paths.
  if ("${TIER}" === "constrained") {
    Object.defineProperty(navigator, "hardwareConcurrency", { get: () => 4 });
    Object.defineProperty(navigator, "deviceMemory", { get: () => 2 });
  }
`);
await page.addInitScript(`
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
`);

const settle = async (ms) => page.waitForTimeout(ms);

/** Measure one gesture window: start capture, run `fn`, stop, report. */
async function measureWindow(fn, settleMs = 1100) {
  await page.evaluate(() => {
    window.__perf.frameDeltas = [];
    window.__perf.longTasks = [];
    window.__perf.measuring = true;
  });
  await fn();
  await settle(settleMs);
  await page.evaluate(() => { window.__perf.measuring = false; });
  return await page.evaluate(() => {
    const d = [...window.__perf.frameDeltas].sort((a, b) => b - a);
    const over = (x) => d.filter((v) => v > x).length;
    return {
      frames: d.length,
      p50: Math.round(d[Math.floor(d.length * 0.5)] ?? 0),
      p95: Math.round(d[Math.floor(d.length * 0.95)] ?? 0),
      over50: over(50),
      over100: over(100),
      worst: Math.round(d[0] ?? 0),
      tasks: window.__perf.longTasks.length,
      busy: Math.round(window.__perf.longTasks.reduce((a, b) => a + b.dur, 0)),
    };
  });
}

/** A flick-like drag: entry velocity ~1.8px/ms puts the gallery straight
 *  into snap mode (its scroll-mode gate is <=0.75px/ms). */
async function flick(page, { x, y, dx, dy, steps = 14, msPerStep = 14 }) {
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(x + (dx * i) / steps, y + (dy * i) / steps);
    await page.waitForTimeout(msPerStep);
  }
  await page.mouse.up();
}

const fmt = (s) =>
  `frames=${s.frames} p50=${s.p50} p95=${s.p95} >50ms=${s.over50} >100ms=${s.over100} worst=${s.worst} tasks=${s.tasks} busy=${s.busy}ms`;

// ── Setup ────────────────────────────────────────────────────────────
await page.goto(BASE + "/qbank/", { waitUntil: "load", timeout: 120000 });
await page.waitForFunction(() => window.__OSLER_ROUTE_READY__ === true, null, { timeout: 120000 });
await settle(2000);
// Quick-guide overlay: dismiss if it showed up.
for (let i = 0; i < 3; i++) {
  await page.keyboard.press("Escape").catch(() => {});
  await settle(150);
}

// ── Probe 1: NavigationStack folder push + swipe-back ────────────────
console.log("── NavigationStack folder (QBank content tab) ──");
const folder = page.getByRole("button", { name: "Cardiology", exact: true }).first();
await folder.click({ timeout: 15000 }); // opens layer for round 1
await settle(1500);
for (let r = 1; r <= ROUNDS; r++) {
  // Swipe the topmost layer back (LTR: rightward, past the 90px threshold).
  const swipeStats = await measureWindow(
    async () => {
      await flick(page, { x: 120, y: 446, dx: 260, dy: 4, steps: 12, msPerStep: 13 });
    },
    1300,
  );
  console.log(`swipeback #${r}  ${fmt(swipeStats)}`);
  // Pre-supp: a drag released over the grid can still leave a click
  // behind on builds that don't suppress it, opening the launch dialog
  // and covering the push path — close it defensively before re-push.
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press("Escape").catch(() => {});
    await settle(150);
  }
  const pushStats = await measureWindow(
    async () => {
      await folder.click({ timeout: 15000 });
    },
    1300,
  );
  console.log(`push #${r}  ${fmt(pushStats)}`);
}
await flick(page, { x: 120, y: 446, dx: 260, dy: 4, steps: 12, msPerStep: 13 }); // close the stack for probe 2
await settle(1300);
for (let i = 0; i < 3; i++) {
  await page.keyboard.press("Escape").catch(() => {});
  await settle(150);
}

// ── Probe 2: quiz session vertical page gallery ──────────────────────
console.log("── Quiz vertical page gallery ──");
const pack = page.getByRole("button", { name: /Multisystem/i }).first();
await pack.click({ timeout: 15000 });
await page.waitForSelector('[role="dialog"]', { timeout: 20000 });
await settle(700);
const startBtn = page.getByRole("button", { name: /Start quiz|Start session|ابدأ/i }).first();
await startBtn.click({ timeout: 15000 });
await page.waitForSelector('[data-vertical-snap="on"]', { timeout: 20000 });
await settle(1200);

const snapRect = await page.evaluate(() => {
  const el = document.querySelector('[data-vertical-snap="on"]');
  const r = el.getBoundingClientRect();
  return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), h: Math.round(r.height) };
});

for (let r = 1; r <= ROUNDS + 2; r++) {
  const stats = await measureWindow(
    async () => {
      // Drag ~1.3 stage heights so the gesture crosses one page live.
      await flick(page, { x: snapRect.x, y: snapRect.y, dx: 3, dy: -(snapRect.h * 1.3), steps: 22, msPerStep: 13 });
    },
    1400,
  );
  console.log(`swipe +1 #${r}  ${fmt(stats)}`);
}
// One reverse swipe (warm, returns to the previous question).
const backStats = await measureWindow(
  async () => {
    await flick(page, { x: snapRect.x, y: snapRect.y - 40, dx: 3, dy: snapRect.h * 1.1, steps: 18, msPerStep: 13 });
  },
  1400,
);
console.log(`swipe -1  ${fmt(backStats)}`);

// Slow-scroll a tall question to the bottom, then flick to the NEXT page
// while scrolled: exercises the intra-question scroller momentum path AND
// the crossing's promotion of a scrolled slot (the stable-key scroll reset).
const scrolled = await measureWindow(async () => {
  await flick(page, { x: snapRect.x, y: snapRect.y, dx: 2, dy: 620, steps: 40, msPerStep: 9 }); // slow downward scroll
  await settle(250);
  await flick(page, { x: snapRect.x, y: snapRect.y - 40, dx: 3, dy: -(snapRect.h * 1.2), steps: 16, msPerStep: 13 }); // cross
}, 1700);
const scrollTopNext = await page.evaluate(() => {
  // after the crossing, the slot for the (now) previous page still holds its
  // scroll position; the promoted current slot starts at 0. Current slots
  // carry no aria-hidden, neighbours carry aria-hidden="true".
  const slots = document.querySelectorAll('[data-vertical-snap="on"] > div > div');
  for (const el of slots) {
    if (el.getAttribute("aria-hidden")) continue;
    const sc = el.querySelector(".osler-scroll");
    return sc ? sc.scrollTop : null;
  }
  return null;
});
console.log(`scroll+cross ${fmt(scrolled)} currentScrollTop=${scrollTopNext}`);

await browser.close();
