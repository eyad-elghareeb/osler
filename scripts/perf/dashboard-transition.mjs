/** LoAF sub-phase attribution for the transition into Dashboard. */
import { chromium } from "playwright-core";
import { failNoChrome, resolveChrome } from "../e2e/lib/chrome.mjs";

const BASE = "http://localhost:3001";
const browser = await chromium.launch({ executablePath: resolveChrome() ?? failNoChrome("perf-dashboard-transition"), headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
const cdp = await ctx.newCDPSession(page);
await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });

await page.addInitScript(() => {
  localStorage.setItem(
    "osler-local-session",
    JSON.stringify({ id: "sess", deckKind: "local", name: "Perf" }),
  );
  localStorage.setItem("osler-first-run", "done");
  localStorage.setItem("osler-onboarding-dismissed", "1");
});

await page.goto(BASE + "/", { waitUntil: "networkidle" });
await page.waitForTimeout(800);

// Start LoAF recording, click Dashboard nav, wait, read.
await page.evaluate(() => window.__loafSplice());
const start = await page.evaluate(() => (window.__startLoaf = performance.getEntriesByType("long-animation-frame").length));

// Click the Dashboard top-nav button (desktop nav row). It is the first button
// whose visible text per i18n is "Dashboard" — click by text.
await page.getByText("Dashboard", { exact: true }).first().click();
await page.waitForTimeout(1500);
const rec = await page.evaluate((startIdx) => {
  const all = performance.getEntriesByType("long-animation-frame").slice(startIdx);
  return all.map((f) => ({
    dur: Math.round(f.duration),
    blockDur: Math.round(f.blockingDuration),
    render: f.renderStart ? Math.round(f.renderStart - f.startTime) : null,
    style: f.styleAndLayoutStart ? Math.round(f.styleAndLayoutStart - f.startTime) : null,
    scripts: f.scripts.map((s) => ({
      src: (s.sourceURL || s.name || "(inline)").split("/").slice(-2).join("/"),
      dur: Math.round(s.duration),
    })).slice(0, 6),
  }));
}, start);
console.log(JSON.stringify(rec, null, 1).replace(/\n\s+"/g, ' "'));
await browser.close();
