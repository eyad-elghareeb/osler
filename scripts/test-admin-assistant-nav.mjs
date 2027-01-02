#!/usr/bin/env node
/**
 * The admin assistant survives navigation - `npm run test:admin-assistant-nav`.
 *
 * The window is rendered by the admin *layout*, beside the pages rather than
 * inside one, and its state lives in a provider above them. That is a claim
 * about the App Router, and the only honest way to check it is to drive the
 * real app: open the panel, hold a conversation, navigate to another admin
 * page, and look at what is still on screen.
 *
 * The app is started with `next dev` on a spare port and the Worker API is
 * stubbed at the network layer, because this test is about the client keeping
 * its state, not about the API.
 *
 * STATUS, 15 Dec 2026: written, not yet green. In the sandbox the admin page
 * renders blank under the stubs (the app's boot path wants a real backend
 * config), so the checks below have not been exercised. Run it on a machine
 * with the app and a Worker: `npm run test:admin-assistant-nav`.
 */
import { spawn } from "node:child_process";
import { chromium } from "playwright-core";
import { failNoChrome, resolveChrome } from "./e2e/lib/chrome.mjs";

const PORT = Number(process.env.NAV_TEST_PORT || 3211);
const BASE = `http://127.0.0.1:${PORT}`;
const failures = [];
const check = (ok, label) => {
  if (!ok) failures.push(label);
};

const session = {
  token: "test-bearer",
  expiresAt: Date.now() + 60 * 60 * 1000,
  user: { id: "admin-1", username: "eyad", displayName: "Eyad", role: "admin" },
};

const identity = {
  user: {
    id: "admin-1",
    username: "eyad",
    displayName: "Eyad",
    role: "admin",
    email: "eyad@example.test",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  },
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

function startServer() {
  const child = spawn("npx", ["next", "dev", "-p", String(PORT)], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(PORT) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", () => {});
  child.stderr.on("data", () => {});
  return child;
}

async function waitForServer(timeoutMs = 90_000) {
  const started = Date.now();
  for (;;) {
    try {
      const res = await fetch(`${BASE}/admin/dashboard`);
      if (res.ok) return true;
    } catch {
      // not up yet
    }
    if (Date.now() - started > timeoutMs) return false;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

const server = startServer();
try {
  if (!(await waitForServer())) {
    console.error("nav test: the dev server did not come up");
    process.exit(1);
  }

  const browser = await chromium.launch({ executablePath: resolveChrome() ?? failNoChrome("admin-assistant-nav"), args: ["--no-sandbox"] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });

  await context.addInitScript((saved) => {
    sessionStorage.setItem("osler-cloud-session-v1", JSON.stringify(saved));
  }, session);

  const page = await context.newPage();
  page.on("pageerror", (error) => console.log("pageerror:", String(error).slice(0, 300)));
  page.on("console", (message) => {
    if (message.type() === "error") console.log("console:", message.text().slice(0, 300));
  });

  // The public config, so the admin layout treats this as a cloud instance.
  await page.route("**/osler.config.json*", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ apiUrl: "https://api.test", siteName: "Osler", cloudEnabled: true }),
    }),
  );

  // The Worker, stubbed. Only the assistant's two routes do real work here.
  await page.route("**/v1/**", async (route) => {
    const url = route.request().url();
    if (url.includes("/v1/admin/me")) {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(identity) });
    }
    if (url.includes("/v1/admin/access")) {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ email: "eyad@example.test" }) });
    }
    if (url.includes("/v1/admin/ai/assistant/confirm")) {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, tool: "update_config", summary: "Configuration updated." }),
      });
    }
    if (url.includes("/v1/admin/ai/assistant")) {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ kind: "content", content: "Three packs are waiting for review.", toolCalls: [] }),
      });
    }
    return route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
  });

  await page.goto(`${BASE}/admin/dashboard`, { waitUntil: "domcontentloaded", timeout: 90_000 });
  // Waiting a fixed three seconds measured the dev server's compile time, not
  // the page: on a slow box the window was still "Compiling ..." and the test
  // read a blank screen as a missing button. Wait for the window itself.
  await page.getByRole("button", { name: /ask the assistant/i }).first().waitFor({ timeout: 90_000 }).catch(() => {});
  await page.waitForTimeout(500);

  console.log("url:", page.url());
  console.log("text head:", (await page.evaluate(() => document.body.innerText)).slice(0, 300).replace(/\n/g, " | "));
  await page.screenshot({ path: "/downloads/nav-debug-before.png" });
  const openButton = page.getByRole("button", { name: /ask the assistant/i }).first();
  check((await openButton.count()) > 0, "the assistant's open button is on the admin dashboard");
  if ((await openButton.count()) === 0) {
    console.error("nav test: the window never rendered");
    await page.screenshot({ path: "/downloads/nav-debug-missing.png" });
    await browser.close();
    server.kill("SIGTERM");
    process.exit(1);
  }
  await openButton.click();
  await page.waitForTimeout(500);

  const input = page.getByPlaceholder(/ask about content/i).first();
  check(await input.count() > 0, "the window opened with its composer");
  await input.fill("what is waiting in the review queue?");
  await page.getByRole("button", { name: /^send$/i }).first().click();
  await page.waitForTimeout(1500);

  const reply = await page.getByText(/three packs are waiting/i).count();
  check(reply > 0, "the assistant answered in the window");

  // Scroll the transcript somewhere that is not the bottom, so "the scroll
  // position survived" means something.
  const scroller = page.locator('[role="dialog"] .overflow-y-auto').first();
  await scroller.evaluate((node) => {
    node.scrollTop = 0;
  });
  const before = await scroller.evaluate((node) => node.scrollTop);

  // Navigate the way a person would: a sidebar link, which is a client-side
  // route change, not a page load.
  const usersLink = page.getByRole("link", { name: /users/i }).first();
  check((await usersLink.count()) > 0, "the sidebar has a users link to navigate with");
  if ((await usersLink.count()) > 0) await usersLink.click();
  await page.waitForTimeout(2500);

  check(page.url().includes("/admin/users"), "the navigation actually changed the route");
  check((await page.getByText(/three packs are waiting/i).count()) > 0, "the conversation survived the route change");
  check((await page.getByText(/what is waiting in the review queue/i).count()) > 0, "the question survived too");
  check((await page.locator('[role="dialog"]').count()) > 0, "the window is still open after navigating");

  const after = await scroller.evaluate((node) => node.scrollTop);
  check(after === before, `the transcript's scroll position survived (${before} -> ${after})`);

  await page.screenshot({ path: "/downloads/admin-assistant-after-nav.png" });
  await browser.close();
} finally {
  server.kill("SIGTERM");
}

if (failures.length) {
  console.error(`nav test: ${failures.length} failed`);
  for (const failure of failures) console.error("  - " + failure);
  process.exit(1);
}
console.log("nav test: the assistant survives navigation, state and scroll intact");
