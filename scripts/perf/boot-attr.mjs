/** LoAF attribution for the worst boot tasks on a route: src + entry point names. */
import { chromium } from "playwright-core";
import { failNoChrome, resolveChrome } from "../e2e/lib/chrome.mjs";

const BASE = "http://localhost:3001";
const ROUTE = process.argv[2] || "/library/";

const browser = await chromium.launch({ executablePath: resolveChrome() ?? failNoChrome("perf-boot-attr"), headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
const cdp = await ctx.newCDPSession(page);
await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });

await page.addInitScript(() => {
  const session = { id: "sess", deckKind: "local", name: "Perf" };
  localStorage.setItem("osler-local-session", JSON.stringify(session));
  localStorage.setItem("osler-first-run", "done");
  localStorage.setItem("osler-onboarding-dismissed", "1");
});

await page.goto(BASE + ROUTE, { waitUntil: "networkidle" });
const data = await page.evaluate(() => {
  const rows = performance.getEntriesByType("long-animation-frame").map((f) => ({
    dur: Math.round(f.duration),
    blockDur: Math.round(f.blockingDuration),
    scripts: f.scripts.map((s) => ({
      src: (s.sourceURL || s.name || "(inline)").split("/").slice(-3).join("/"),
      ep: s.entryPoint || s.invokerType,
      fn: s.sourceFunctionName || "",
      dur: Math.round(s.duration),
    })),
  }));
  return rows.sort((a, b) => b.dur - a.dur).slice(0, 6);
});
const short = (s) => (s && s.length > 90 ? s.slice(0, 43) + "…" + s.slice(-44) : s);
for (const d of data) {
  console.log(`task ${d.dur}ms (block ${d.blockDur})`);
  for (const s of d.scripts) console.log(`  ${s.dur}ms  ${s.ep}  ${short(s.src)}`);
}
await browser.close();
