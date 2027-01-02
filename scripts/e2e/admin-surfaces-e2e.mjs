#!/usr/bin/env node
/**
 * The two admin surfaces nobody has seen in a browser: the editor's Mermaid
 * preview, and the cohort-move dialog in Arabic.
 *
 * NOT run by CI, and NOT yet run at all. It needs three things this repo's
 * sandbox could not produce: a finished `next build` (the export the app is
 * served from), an authenticated admin session against a real worker, and a
 * user id whose cohort has an exam attempt in progress if you also want to see
 * the refusal. Until it has been run once, treat every selector below as an
 * expectation, not a fact — which is exactly why it fails loudly and prints what
 * it looked for instead of passing quietly.
 *
 *   BASE_URL=https://osler.example \
 *   ADMIN_STORAGE_STATE=/abs/path/state.json \
 *   ADMIN_USER_ID=<user id> \
 *   node scripts/e2e/admin-surfaces-e2e.mjs
 *
 * Optional: MERMAID_PATH (default /admin/content), OUT_DIR (default
 * /tmp/osler-admin-shots), HEADED=1 to watch it.
 *
 * What it asserts, in order:
 *   1. the editor's Mermaid builder opens and its preview renders an <svg>
 *      inside the sandboxed frame — read through frameLocator, so a blank frame
 *      cannot pass as a render;
 *   2. the frame document the browser actually fetched carries the frame's own
 *      CSP block, including 'unsafe-eval' (kept deliberately; see the comment in
 *      public/mermaid-frame.html) and connect-src 'none';
 *   3. the cohort-move dialog opens under the Arabic UI, and its computed
 *      direction is rtl — not merely that Arabic strings are present.
 */
import { mkdirSync } from "node:fs";
import { failNoChrome, resolveChrome } from "./lib/chrome.mjs";
import { chromium } from "playwright-core";

const BASE = process.env.BASE_URL;
const STATE = process.env.ADMIN_STORAGE_STATE;
const USER_ID = process.env.ADMIN_USER_ID;
const MERMAID_PATH = process.env.MERMAID_PATH ?? "/admin/content";
const OUT = process.env.OUT_DIR ?? "/tmp/osler-admin-shots";

const missing = [
  ["BASE_URL", BASE],
  ["ADMIN_STORAGE_STATE", STATE],
  ["ADMIN_USER_ID", USER_ID],
].filter(([, v]) => !v);
if (missing.length > 0) {
  console.error(
    `admin-surfaces-e2e: missing ${missing.map(([k]) => k).join(", ")}. ` +
      "This script needs a built, served app and a signed-in admin; see the header.",
  );
  process.exit(2);
}
mkdirSync(OUT, { recursive: true });

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} - ${name}${detail ? `: ${detail}` : ""}`);
}

/** First selector that resolves, or null with the list reported by the caller. */
async function firstVisible(scope, selectors, timeout = 4000) {
  for (const selector of selectors) {
    try {
      const loc = scope.locator(selector).first();
      await loc.waitFor({ state: "visible", timeout });
      return { loc, selector };
    } catch {
      /* try the next one */
    }
  }
  return { loc: null, selector: null, tried: selectors };
}

const browser = await chromium.launch({
  headless: !process.env.HEADED,
  executablePath: resolveChrome() ?? failNoChrome("admin-surfaces"),
});

try {
  // ---- 1 & 2: the editor's Mermaid preview ----------------------------------
  const ctx = await browser.newContext({
    storageState: STATE,
    viewport: { width: 1440, height: 900 },
  });
  const page = await ctx.newPage();
  await page.goto(`${BASE}${MERMAID_PATH}`, { waitUntil: "domcontentloaded" });

  const editor = await firstVisible(page, [
    '[contenteditable="true"]',
    ".ProseMirror",
    "textarea",
  ]);
  if (!editor.loc) {
    record(
      "editor surface found",
      false,
      `none of ${editor.tried.join(", ")} on ${MERMAID_PATH}. Set MERMAID_PATH to a page that hosts the markdown editor.`,
    );
  } else {
    record("editor surface found", true, editor.selector);
    await editor.loc.click();
    await page.keyboard.type("```mermaid\ngraph TD; A-->B;\n```\n", { delay: 12 });

    const opener = await firstVisible(page, [
      'button:has-text("Mermaid")',
      '[aria-label*="ermaid" i]',
      '[title*="iagram" i]',
      'button:has-text("Diagram")',
    ]);
    if (!opener.loc) {
      record(
        "mermaid builder opens",
        false,
        `no opener among ${opener.tried.join(", ")}; the diagram modal is opened from the editor's node toolbar, which this script does not yet know how to reach.`,
      );
    } else {
      await opener.loc.click();
      const frame = page.frameLocator('iframe[src*="mermaid-frame"]').first();
      try {
        await frame.locator("svg").first().waitFor({ state: "visible", timeout: 15000 });
        record("mermaid preview renders an svg in the frame", true, opener.selector);
      } catch (error) {
        record("mermaid preview renders an svg in the frame", false, error.message);
      }
      await page.screenshot({ path: `${OUT}/admin-mermaid-preview.png`, fullPage: false });

      const frameUrl = await page
        .locator('iframe[src*="mermaid-frame"]')
        .first()
        .getAttribute("src")
        .catch(() => null);
      if (frameUrl) {
        const response = await page.request.get(new URL(frameUrl, BASE).toString());
        const csp = (await response.headers())["content-security-policy"] ?? "";
        record(
          "the frame document carries its own CSP block",
          csp.includes("'unsafe-eval'") && csp.includes("connect-src 'none'"),
          csp || "(no content-security-policy header on the frame document)",
        );
      } else {
        record("the frame document carries its own CSP block", false, "no frame src to fetch");
      }
    }
  }
  await ctx.close();

  // ---- 3: the cohort-move dialog in Arabic ---------------------------------
  const arCtx = await browser.newContext({
    storageState: STATE,
    viewport: { width: 1440, height: 900 },
    locale: "ar-EG",
  });
  // The UI language lives in localStorage under the key in
  // src/lib/osler/i18n/languages.ts, so set it before any app code runs.
  await arCtx.addInitScript(() => {
    window.localStorage.setItem("osler-ui-lang", "ar");
  });
  const ar = await arCtx.newPage();
  await ar.goto(`${BASE}/admin/users/${USER_ID}`, { waitUntil: "domcontentloaded" });

  const moveButton = await firstVisible(
    ar,
    ['button:has-text("نقل المجموعة")', 'button:has-text("نقل")'],
    8000,
  );
  if (!moveButton.loc) {
    record(
      "cohort-move button found in Arabic",
      false,
      `no Arabic move button on /admin/users/${USER_ID}; check the user has a cohort and the page finished loading`,
    );
  } else {
    record("cohort-move button found in Arabic", true, moveButton.selector);
    await moveButton.loc.click();
    const dialog = ar.locator('[role="dialog"]').first();
    try {
      await dialog.waitFor({ state: "visible", timeout: 8000 });
      const direction = await dialog.evaluate((el) => getComputedStyle(el).direction);
      const title =
        (await dialog
          .locator("h2, [id*='title']")
          .first()
          .textContent()
          .catch(() => "")) ?? "";
      record("dialog opens", true, title.trim() || "(no title text found)");
      record("dialog is laid out rtl", direction === "rtl", `computed direction: ${direction}`);
      await ar.screenshot({ path: `${OUT}/admin-cohort-move-ar.png`, fullPage: false });
    } catch (error) {
      record("dialog opens", false, error.message);
    }
  }
  await arCtx.close();
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log(
  `\nadmin-surfaces-e2e: ${results.length - failed.length}/${results.length} passed. Screenshots in ${OUT}`,
);
if (failed.length > 0) {
  console.error(`admin-surfaces-e2e: ${failed.length} check(s) did not pass — read the detail lines.`);
  process.exit(1);
}
