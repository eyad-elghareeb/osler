/**
 * Osler Lite — smoke test.
 *
 * Boots the lite client against the LOCAL mock content API (never the live
 * worker), drives the three main surfaces in headless Chrome and fails on
 * any console error or page exception.
 *
 *   node lite/scripts/verify.mjs [--headful] [--keep]
 *
 * Screenshots land in `lite/.verify/`.
 */

import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const here = path.dirname(fileURLToPath(import.meta.url));
const liteRoot = path.resolve(here, "..");
const outDir = path.join(liteRoot, ".verify");

const args = process.argv.slice(2);
const HEADFUL = args.includes("--headful");
/**
 * `--proxy <base>` runs the local mock in proxy mode, so the browser talks
 * to 127.0.0.1 while the mock forwards to a real worker server-side. The
 * worker pins CORS to a single `ALLOWED_ORIGIN` and answers any other
 * browser origin with `403 Origin is not allowed` — a server-side forward
 * carries no Origin header, so it is accepted.
 */
const proxyArg = args.indexOf("--proxy");
const PROXY = proxyArg >= 0 ? args[proxyArg + 1] : null;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
};

function startStaticServer(root, port) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const rel = decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname);
    const file = path.join(root, rel);
    if (!file.startsWith(root)) {
      res.writeHead(403).end();
      return;
    }
    try {
      const body = await fs.readFile(file);
      res.writeHead(200, { "content-type": MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream" });
      res.end(body);
    } catch {
      res.writeHead(404).end("not found");
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

/** Grab a free TCP port so parallel runs never collide. */
async function freePort() {
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function waitForPort(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/health`);
      if (res.ok) return true;
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

const STATIC_PORT = await freePort();
const MOCK_PORT = await freePort();

async function main() {
  await fs.mkdir(outDir, { recursive: true });

  const staticServer = await startStaticServer(liteRoot, STATIC_PORT);
  const mockArgs = [path.join(here, "mock-api.mjs"), "--port", String(MOCK_PORT)];
  if (PROXY) mockArgs.push("--proxy", PROXY);
  const mock = spawn(process.execPath, mockArgs, { stdio: "ignore" });
  if (!(await waitForPort(MOCK_PORT))) {
    console.error("mock API did not start");
    process.exit(1);
  }
  const apiBase = `http://127.0.0.1:${MOCK_PORT}`;
  console.log(`content API: ${apiBase}${PROXY ? ` (proxy → ${PROXY})` : ""}`);

  const browser = await chromium.launch({ channel: "chrome", headless: !HEADFUL });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

  const errors = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
    if (msg.type() === "warning" && /deprecat/i.test(msg.text())) errors.push(`console.warn: ${msg.text()}`);
  });
  page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));
  page.on("requestfailed", (req) => errors.push(`requestfailed: ${req.url()} ${req.failure()?.errorText}`));

  const base = `http://127.0.0.1:${STATIC_PORT}/?api=${apiBase}`;

  /** Screenshot after the staggered fade-in has settled. */
  const shot = async (name) => {
    await page.waitForTimeout(450);
    await page.screenshot({ path: path.join(outDir, name) });
  };

  // 1. Hub
  await page.goto(base, { waitUntil: "networkidle" });
  await page.waitForSelector(".card--interactive", { timeout: 15000 });
  await shot("01-hub.png");
  console.log(`hub: ${await page.locator(".card--interactive").count()} cards`);

  // 2. Folder drill-down (for the screenshot), then back to the root
  const folderBtn = page.locator('[data-act="folder"]').first();
  if ((await folderBtn.count()) > 0) {
    await folderBtn.click();
    await page.waitForSelector(".folder-head__title", { timeout: 5000 });
    await shot("02-folder.png");
    console.log("folder:", (await page.locator(".folder-head__title").textContent())?.trim());
    await page.locator('[data-act="crumb"][data-depth="-1"]').click();
    await page.waitForTimeout(250);
  }

  // 3. Find a pack — the tree nests, so walk down until a pack card shows.
  let drilled = 0;
  while (drilled < 4 && (await page.locator('[data-act="pack"]').count()) === 0) {
    const folder = page.locator('[data-act="folder"]').first();
    if ((await folder.count()) === 0) break;
    await folder.click();
    await page.waitForSelector(".folder-head__title", { timeout: 5000 });
    drilled += 1;
  }
  console.log(`tree: ${drilled} extra level(s) drilled to reach a pack`);

  // 3. Session
  const pack = page.locator('[data-act="pack"]').first();
  await pack.click();
  await page.waitForSelector(".session-bar", { timeout: 15000 });
  await page.waitForSelector(".option", { timeout: 15000 });
  await shot("03-session.png");
  console.log(`session: ${await page.locator(".option").count()} options on the first question`);

  // 4. Answer a question → the explanation must appear
  await page.locator(".option").first().click();
  await page.waitForSelector(".explain", { timeout: 5000 });
  await shot("04-answered.png");
  console.log("answered: explanation panel rendered");

  // 5. Session settings: the gallery/pager switch and the inline explanation
  await page.locator('[data-act="settings"]').click();
  await page.waitForSelector(".popover", { timeout: 4000 });
  await page.locator('[data-set="scrolling"]').click();
  await page.waitForTimeout(300);
  const visiblePages = await page.locator(".gallery__page:visible").count();
  console.log(`pager mode: ${visiblePages} visible page(s)`);
  await page.locator('[data-set="scrolling"]').click();
  await page.waitForTimeout(300);

  await page.locator('[data-set="explanationMode"]').click();
  await page.waitForTimeout(300);
  const inlineCard = await page.locator(".gallery__page .explain").count();
  console.log(`inline explanation: ${inlineCard} card(s) inside the question page`);
  await page.locator('[data-set="explanationMode"]').click();
  await page.waitForTimeout(200);
  await page.keyboard.press("Escape");

  // 6. Light theme (from the hub chrome — the session is a full-screen overlay)
  await page.locator('[data-act="exit"]').first().click();
  await page.waitForSelector(".card--interactive", { timeout: 5000 });
  await page.locator('[data-act="theme"]').click();
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(outDir, "05-light.png") });
  console.log("theme: toggled to", await page.evaluate(() => document.documentElement.dataset.theme));
  await page.locator('[data-act="theme"]').click();
  await page.waitForTimeout(150);

  // 7. Back into the session, answer, then finish → results
  await page.locator('[data-act="pack"]').first().click();
  await page.waitForSelector(".option", { timeout: 15000 });
  await page.locator(".option").first().click();
  await page.waitForSelector(".explain", { timeout: 5000 });

  const next = page.locator('[data-role="next-desktop"]');
  const total = Number((await page.locator(".session-bar__counter").textContent())?.match(/of (\d+)/)?.[1] ?? 1);
  for (let i = 0; i < total; i += 1) {
    if ((await next.textContent())?.trim() === "Finish") break;
    await next.click();
    await page.waitForTimeout(220);
    if (i % 5 === 0) {
      console.log(`  …${(await page.locator(".session-bar__counter").textContent())?.trim()}`);
    }
  }
  console.log("  final:", (await next.textContent())?.trim(), "|", (await page.locator(".session-bar__counter").textContent())?.trim());
  await next.click();
  await page.waitForSelector(".score__ring", { timeout: 8000 });
  await shot("06-results.png");
  console.log("results:", (await page.locator(".score__sub").textContent())?.trim());

  // 7. Mobile viewport — the session on a phone, then the results
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(outDir, "07-mobile-results.png") });

  await page.locator('[data-act="retake"]').click();
  await page.waitForSelector(".option", { timeout: 15000 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(outDir, "08-mobile-session.png") });
  await page.locator(".option").first().click();
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(outDir, "09-mobile-answered.png") });
  console.log("mobile: session + answer rendered");

  if (!args.includes("--keep")) {
    await browser.close();
    mock.kill();
    staticServer.close();
  }

  if (errors.length) {
    console.error("\n✖ page errors:");
    for (const e of errors) console.error("  " + e);
    process.exit(1);
  }
  console.log("\n✔ no console errors");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
