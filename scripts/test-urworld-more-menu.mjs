/**
 * UrWorld "More" menu, in a real browser: the real UrwMoreMenu component and the
 * real urworld.css, bundled with esbuild into a small page.
 *
 *   1. focus enters the menu once it is visible (it used to run while the
 *      panel was visibility:hidden and silently did nothing);
 *   2. Tab / Shift+Tab close the menu instead of leaving it open behind focus;
 *      Escape closes it and returns focus to the trigger;
 *   3. the bar crossing the 860px breakpoint closes it (the trigger is hidden
 *      at that point and the panel would be orphaned).
 *
 * Needs a Chrome/Chromium. With none installed it prints SKIPPED and exits 0.
 * Run: npm run test:urworld-menu
 */
import fs from "node:fs";
import path from "node:path";
const esbuild = (await import("esbuild")).default ?? (await import("esbuild"));
const { chromium } = await import("playwright-core");

const candidates = [process.env.CHROME_PATH, "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", (() => { try { return chromium.executablePath(); } catch { return null; } })()]
  .filter(Boolean).filter((p) => fs.existsSync(p));
if (!candidates.length) { console.log("SKIPPED: no Chrome/Chromium found; the urworld More menu browser test did not run"); process.exit(0); }

const ROOT = process.cwd();
const entry = `
import * as React from "react";
import { createRoot } from "react-dom/client";
import { UrwMoreMenu } from ${JSON.stringify(path.join(ROOT, "src/components/osler/qbank/urworld/urworld-ui.tsx").replace(/\\/g, "/"))};
const root = createRoot(document.getElementById("root"));
window.__closed = 0;
window.openMenu = () => {
  const close = () => { window.__closed++; root.render(null); };
  root.render(React.createElement(UrwMoreMenu, { anchor: document.getElementById("more"), dark: false, onClose: close,
    items: [{ key: "a", label: "Lab values", icon: "flask", on: false, onSelect() {} }, { key: "b", label: "Calculator", icon: "calc", on: false, onSelect() {} }] }));
};`;
const stubPlugin = {
  name: "stubs",
  setup(b) {
    b.onResolve({ filter: /^@\/components\/osler\/i18n-provider$/ }, () => ({ path: "i18n", namespace: "stub" }));
    b.onResolve({ filter: /^@\// }, (a) => ({ path: path.join(ROOT, "src", a.path.slice(2)) + (/\.\w+$/.test(a.path) ? "" : ".ts") }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export const useI18n = () => ({ t: (k) => k, rtl: false });", loader: "js" }));
  },
};
const out = await esbuild.build({
  stdin: { contents: entry, resolveDir: ROOT, loader: "tsx" }, bundle: true, write: false, format: "iife", platform: "browser",
  jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' }, logLevel: "silent", plugins: [stubPlugin],
});
const js = out.outputFiles[0].text;
const css = fs.readFileSync("src/components/osler/qbank/urworld/urworld.css", "utf8");
const html = `<!doctype html><meta charset=utf-8><style>${css}
 body{margin:0} #bar{width:800px} .tb{padding:8px}</style>
<div class="urworld-experience"><div class="rt-top" id="bar"><button class="tb tb-more" id="more" aria-haspopup="menu">More</button><button class="tb" id="next">Next</button></div></div>
<div id="root"></div><script>${js.replace(/<\/script/g, "<\\/script")}</script>`;

let failures = 0;
const check = (n, c, d) => { if (c) console.log(`  ok   ${n}`); else { failures++; console.log(`  FAIL ${n}${d ? " :: " + d : ""}`); } };
const browser = await chromium.launch({ executablePath: candidates[0], args: ["--no-sandbox"] });
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 700 } });
  const errors = []; page.on("pageerror", (e) => errors.push(e.message));
  await page.setContent(html);
  const active = () => page.evaluate(() => { const a = document.activeElement; return a ? (a.getAttribute("role") || a.id || a.tagName) + ":" + (a.textContent || "").trim().slice(0, 12) : "none"; });
  const menuOpen = () => page.evaluate(() => !!document.querySelector(".urw-more"));
  const fresh = async () => { await page.evaluate(() => { window.__closed = 0; document.getElementById("bar").style.width = "800px"; }); await page.focus("#more"); await page.evaluate(() => window.openMenu()); await page.waitForSelector(".urw-more"); await page.waitForTimeout(250); };

  check("the trigger is visible at 800px (narrow bar)", await page.isVisible("#more"));

  // 1. focus enters the menu
  await fresh();
  check("focus moves to the first menu row once the menu is visible", (await active()).startsWith("menuitemcheckbox:Lab values"), await active());

  // 2a. Tab closes
  await page.keyboard.press("Tab");
  await page.waitForTimeout(150);
  check("Tab closes the menu", !(await menuOpen()));
  check("after Tab focus is outside the menu (next control in the bar)", (await active()).startsWith("next:"), await active());
  // 2b. Shift+Tab closes
  await fresh();
  await page.keyboard.press("Shift+Tab");
  await page.waitForTimeout(150);
  check("Shift+Tab closes the menu", !(await menuOpen()));
  check("after Shift+Tab focus is not left inside a closed menu", !(await active()).startsWith("menuitemcheckbox"), await active());
  // 2c. Tab with focus still on the trigger (menu open behind it)
  await fresh(); await page.focus("#more");
  await page.keyboard.press("Tab");
  await page.waitForTimeout(150);
  check("Tab from the trigger while the menu is open closes it", !(await menuOpen()));
  // 2d. Escape closes and returns focus to the trigger
  await fresh();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(150);
  check("Escape closes the menu", !(await menuOpen()));
  check("Escape returns focus to the trigger", (await active()).startsWith("more:"), await active());

  // 3. crossing the breakpoint
  await fresh();
  await page.evaluate(() => { document.getElementById("bar").style.width = "1000px"; });
  await page.waitForTimeout(400);
  check("the trigger is hidden once the bar is wider than 860px", !(await page.isVisible("#more")));
  check("widening the bar past 860px closes an open menu", !(await menuOpen()));
  check("no page errors", errors.length === 0, errors.join(" | "));
} finally { await browser.close(); }
console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
