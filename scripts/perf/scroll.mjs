/** Scroll smoothness probe: idle rAF deltas during a scripted scroll sweep. */
import { chromium } from "playwright-core";
import { failNoChrome, resolveChrome } from "../e2e/lib/chrome.mjs";

const BASE = "http://localhost:3001";
const CPU = 4;
const browser = await chromium.launch({ executablePath: resolveChrome() ?? failNoChrome("perf-scroll"), headless: true });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await ctx.newPage();
const cdp = await ctx.newCDPSession(page);
await cdp.send("Emulation.setCPUThrottlingRate", { rate: CPU });

await page.addInitScript(() => {
  localStorage.setItem(
    "osler-local-session",
    JSON.stringify({ id: "sess", deckKind: "local", name: "Perf" }),
  );
  localStorage.setItem("osler-first-run", "done");
  localStorage.setItem("osler-onboarding-dismissed", "1");
});

for (const route of ["/", "/library/", "/qbank/"]) {
  await page.goto(BASE + route, { waitUntil: "load" });
  await page.waitForTimeout(2500); // let data + animate-mount settle
  const scrollResult = await page.evaluate(async () => {
    const deltas = [];
    let last = performance.now();
    let stop = false;
    const tick = (t) => {
      deltas.push(t - last);
      last = t;
      if (!stop) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    // The scroller is the `.osler-page` overflow container (html/body are
    // overflow:hidden in this app), not the document element.
    const scroller =
      document.querySelector(".osler-page") ?? document.scrollingElement;
    const startY = scroller.scrollTop;
    for (let i = 0; i < 48 && !stop; i++) {
      scroller.scrollTop = startY + i * 40;
      await new Promise((r) => setTimeout(r, 25));
    }
    for (let i = 0; i < 48 && !stop; i++) {
      scroller.scrollTop = startY + (48 - i) * 40 - 40;
      await new Promise((r) => setTimeout(r, 25));
    }
    stop = true;
    deltas.sort((a, b) => b - a);
    const long = deltas.filter((d) => d > 50).length;
    const p50 = deltas[Math.floor(deltas.length * 0.5)];
    const p95 = deltas[Math.floor(deltas.length * 0.95)];
    return {
      n: deltas.length,
      long,
      p50: Math.round(p50),
      p95: Math.round(p95),
      worst: Math.round(deltas[0]),
      scrolledY: Math.round(scroller.scrollTop - startY),
    };
  });
  console.log(
    route.padEnd(11),
    `frames=${scrollResult.n}`,
    `long(>50)=${scrollResult.long}`,
    `p50=${scrollResult.p50}ms p95=${scrollResult.p95}ms worst=${scrollResult.worst}ms dy=${scrollResult.scrolledY}`,
  );
}
await browser.close();
