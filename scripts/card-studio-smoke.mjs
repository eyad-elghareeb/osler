/**
 * Card studio smoke test.
 *
 * Opens the admin card studio in a headless Chrome with a mocked admin
 * session, then writes the rendered preview (and the whole screen) to
 * `out/.card-smoke/`. It is how the poster layout gets eyeballed without
 * clicking through the admin by hand.
 *
 * Usage:
 *   node scripts/card-studio-smoke.mjs [--base=http://localhost:3000] [--sizes=square,slide,story,link]
 *
 * Needs a dev server (or a built site) on --base.
 */

import { chromium } from "playwright-core";
import { failNoChrome, resolveChrome } from "./e2e/lib/chrome.mjs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split("=").slice(1).join("=") : fallback;
};

const BASE = arg("base", "http://localhost:3000").replace(/\/$/, "");
const SIZES = arg("sizes", "square,slide,story,link").split(",").filter(Boolean);
const LANG = arg("lang", "en");
const OUT_ROOT = path.resolve("out/.card-smoke");

const SESSION_KEY = "osler-cloud-session-v1";
const mockSession = {
  token: "card-smoke-token",
  expiresAt: Date.now() + 365 * 24 * 60 * 60 * 1000,
  user: {
    id: "u-card-smoke",
    username: "sarah",
    displayName: "Sarah Chen",
    role: "admin",
    email: "sarah.chen@osler.app",
    hasPassword: true,
  },
};

const adminIdentity = {
  user: { ...mockSession.user, createdAt: Date.now() - 400 * 86400000, updatedAt: Date.now() },
  capabilities: {
    manageUsers: true,
    manageContent: true,
    approveContent: true,
    publishDirect: true,
    viewStats: true,
    viewAudit: true,
    manageSessions: true,
  },
};

const json = (body) => ({
  status: 200,
  contentType: "application/json",
  body: JSON.stringify(body),
});

async function mockWorkerApi(route) {
  const p = new URL(route.request().url()).pathname.replace(/^\/c\/[^/]+(?=\/v1\/)/, "");
  if (p === "/v1/health") return route.fulfill(json({ ok: true, googleEnabled: false }));
  if (p === "/v1/admin/me") return route.fulfill(json(adminIdentity));
  if (p === "/v1/admin/stats") {
    return route.fulfill(
      json({ userCount: 128, sessionCount: 342, contentCount: 96, pendingCount: 0, publishedCount: 84, draftCount: 12 }),
    );
  }
  if (p === "/v1/admin/content/pending") return route.fulfill(json({ items: [] }));
  return route.fulfill(json({ ok: true }));
}

const initScript = (lang) => `(function () {
  try {
    localStorage.setItem("osler-theme", "dark");
    localStorage.setItem("osler-onboarding-complete", "1");
    localStorage.setItem("osler_cookie_consent", "1");
    localStorage.setItem("osler-ui-lang", ${JSON.stringify(lang)});
    const s = ${JSON.stringify(mockSession)};
    sessionStorage.setItem(${JSON.stringify(SESSION_KEY)}, JSON.stringify(s));
    localStorage.setItem(${JSON.stringify(SESSION_KEY)}, JSON.stringify(s));
    sessionStorage.setItem("osler-local-session", "Sarah Chen");
    localStorage.setItem("osler-local-session", "Sarah Chen");
  } catch {}
})();`;

const SIZE_LABELS = { square: "Square", slide: "Slide", story: "Story", link: "Link card" };

async function main() {
  await mkdir(OUT_ROOT, { recursive: true });
  const browser = await chromium.launch({ executablePath: resolveChrome() ?? failNoChrome("card-studio-smoke"), headless: true });
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 });
  await context.addInitScript(initScript(LANG));
  await context.route("**/v1/**", (route) => {
    const p = new URL(route.request().url()).pathname.replace(/^\/c\/[^/]+(?=\/v1\/)/, "");
    const mocked = ["/v1/admin/", "/v1/account/", "/v1/auth/", "/v1/analytics", "/v1/sync/", "/v1/tickets"].some((pre) =>
      p.startsWith(pre),
    );
    return mocked ? mockWorkerApi(route) : route.fallback();
  });

  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });

  await page.goto(`${BASE}/admin/cards/`, { waitUntil: "load", timeout: 90000 });
  await page.waitForSelector("canvas", { timeout: 60000 });
  await page.waitForTimeout(2500);

  for (const [index, size] of SIZES.entries()) {
    const label = SIZE_LABELS[size] ?? size;
    const clicked = await page
      .getByRole("radio")
      .nth(index)
      .click({ timeout: 5000 })
      .then(() => true)
      .catch(() => false);
    if (!clicked) {
      console.error(`[cards] could not pick the ${size} template`);
      continue;
    }
    await page.waitForTimeout(1200);
    const canvas = page.locator("canvas").first();
    const file = path.join(OUT_ROOT, `${LANG}-${size}.png`);
    await canvas.screenshot({ path: file });
    console.log(`[cards] ${file}`);
  }

  await page.screenshot({ path: path.join(OUT_ROOT, `studio-${LANG}.png`), fullPage: false });
  console.log(`[cards] ${path.join(OUT_ROOT, `studio-${LANG}.png`)}`);

  // The pack picker is the export tab's folder browser: it has to render the
  // instance's published packs.
  const rows = await page.locator('[role="button"]').count();
  console.log(`[cards] pack browser rows listed: ${rows}`);

  // A look at the picker itself.
  await page.locator(".osler-page").evaluate((el) => el.scrollTo({ top: 1500 })).catch(() => undefined);
  await page.waitForTimeout(600);
  await page.screenshot({ path: path.join(OUT_ROOT, `studio-packs-${LANG}.png`), fullPage: false });
  console.log(`[cards] ${path.join(OUT_ROOT, `studio-packs-${LANG}.png`)}`);
  await page.locator(".osler-page").evaluate((el) => el.scrollTo({ top: 0 })).catch(() => undefined);

  // An Arabic card: the direction follows the copy, so the layout mirrors and
  // the type has to shape right-to-left.
  await page.fill("#cards-title", "المحتوى قريب؟");
  await page.fill("#cards-accent", "أوسلر معاك");
  await page.fill("#cards-support", "أسئلة وبطاقات مراجعة ومحطات OSCE ومكتبة سريرية.");
  await page.waitForTimeout(1500);
  await page.locator("canvas").first().screenshot({ path: path.join(OUT_ROOT, "rtl.png") });
  console.log(`[cards] ${path.join(OUT_ROOT, "rtl.png")}`);

  await browser.close();
  if (errors.length) {
    console.error(`[cards] ${errors.length} console error(s):`);
    for (const err of errors.slice(0, 10)) console.error(`  ${err}`);
    await writeFile(path.join(OUT_ROOT, "errors.txt"), errors.join("\n"));
    process.exit(1);
  }
  console.log("[cards] done");
}

main().catch((err) => {
  console.error("[cards] failed", err);
  process.exit(1);
});
