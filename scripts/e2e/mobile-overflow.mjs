#!/usr/bin/env node
/**
 * Mobile text-overflow audit for the student surfaces.
 *
 *   node scripts/e2e/mobile-overflow.mjs                  # boot dev server, scan, exit 1 on defects
 *   node scripts/e2e/mobile-overflow.mjs --routes /,/qbank --langs ar --widths 390
 *   E2E_PORT=3217 node scripts/e2e/mobile-overflow.mjs --shots /tmp/shots --json /tmp/overflow.json
 *   E2E_BASE_URL=http://localhost:3217 node scripts/e2e/mobile-overflow.mjs --no-server
 *
 * Why this exists: a horizontal scrollbar, a label clipped mid-word, or a
 * nowrap string spilling over its neighbour is invisible to the route flows
 * (they assert text exists, not that it fits) and easy to miss in a 390px
 * screenshot when the defect sits below the fold. This drives the real app
 * in Chrome with the e2e harness's stubbed Worker and sample world, at phone
 * widths in both UI languages (Arabic mirrors the layout, so an overflow
 * that hides on the right in English can hide on the left in Arabic), and
 * measures geometry instead of eyeballing pixels:
 *
 *   page       documentElement.scrollWidth exceeds the viewport width
 *   viewport   a visible element's clipped box extends past the viewport edge
 *   clipped    direct text cut off by overflow:hidden with no ellipsis
 *              (an ellipsis is a deliberate truncation; a hard clip is not)
 *   spill      nowrap direct text wider than its box with overflow visible,
 *              i.e. painted over whatever sits next to it
 *   truncated  an ellipsis hiding most of the text (visible box under ~55%
 *              of the text width): the profile name rendered as "St…" at
 *              390px because a role badge and two icon buttons squeezed its
 *              column - truncation working as designed, layout not
 *
 * Intentional horizontal scrollers (chip strips, tables, code blocks) are
 * not defects: descendants of an overflow-x:auto/scroll ancestor are
 * excluded, and only the scroller's own box is judged against the viewport.
 * Decorative elements clipped by an overflow:hidden ancestor inside the
 * viewport are likewise excluded - the clip chain is intersected before an
 * element is judged, so only what a student could actually see counts.
 *
 * Admin routes are out of scope here; the sweep spec photographs those.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BASE, chromeAvailable, ensureServer, launchBrowser, openSession, url } from "./lib/harness.mjs";
import { waitForPaint } from "./lib/paint.mjs";
import { CONFIG_FOR_TESTS } from "./lib/world.mjs";

const STUDENT_ROUTES = [
  "/",
  "/profile",
  "/settings",
  "/learn",
  "/qbank",
  "/qbank/history",
  "/cram",
  "/notes",
  "/osce",
  "/library",
  "/pdfs",
  "/videos",
  "/flashcards",
  "/study-tracker",
  "/login",
];

const argv = process.argv.slice(2);
const value = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : null;
};
const routes = value("--routes")?.split(",").map((r) => r.trim()).filter(Boolean) || STUDENT_ROUTES;
const widths = (value("--widths") || "390,320").split(",").map(Number).filter(Boolean);
const langs = (value("--langs") || "en,ar").split(",").map((l) => l.trim()).filter(Boolean);
const shotsDir = value("--shots");
const jsonPath = value("--json");
const noServer = argv.includes("--no-server") || Boolean(process.env.E2E_BASE_URL);

/**
 * Known-intentional findings, each with the reason it is not a defect.
 * Matched against `${route} ${kind} ${text} ${classes}`. Keep this empty
 * unless a finding is genuinely by design - an allowlist entry without a
 * reason is how an audit stops auditing.
 */
const ALLOW = [
  // The bottom tab bar's labels are single words in fixed slots; a long
  // Arabic label ellipsizes by design (title carries the full word).
  // (No entry needed while text-overflow:ellipsis keeps it out of `clipped`.)
];

/** Runs in the page. Returns geometry findings for the current viewport. */
function measureInPage() {
  const vw = window.innerWidth;
  const findings = [];
  const doc = document.documentElement;
  if (doc.scrollWidth > vw + 1) {
    findings.push({
      kind: "page",
      text: `documentElement scrollWidth ${doc.scrollWidth} > viewport ${vw}`,
      classes: "",
      rect: null,
    });
  }

  const describe = (el) => {
    const parts = [];
    let node = el;
    for (let depth = 0; node && node !== document.body && depth < 4; depth += 1) {
      const cls = typeof node.className === "string" ? node.className.trim().split(/\s+/).slice(0, 3).join(".") : "";
      parts.unshift(cls ? `${node.tagName.toLowerCase()}.${cls}` : node.tagName.toLowerCase());
      node = node.parentElement;
    }
    return parts.join(" > ");
  };
  const directText = (el) =>
    [...el.childNodes]
      .filter((n) => n.nodeType === Node.TEXT_NODE)
      .map((n) => n.textContent.trim())
      .filter(Boolean)
      .join(" ")
      .slice(0, 80);

  // The part of `rect` a student can see: intersect with every ancestor
  // that clips horizontally. Returns null when fully clipped away, and
  // flags whether an intentional horizontal scroller contains the element.
  const visibleBox = (el, rect) => {
    let { left, right } = rect;
    let inScroller = false;
    let node = el.parentElement;
    while (node && node !== document.documentElement) {
      const style = getComputedStyle(node);
      if (style.overflowX === "auto" || style.overflowX === "scroll") {
        inScroller = true;
        const box = node.getBoundingClientRect();
        left = Math.max(left, box.left);
        right = Math.min(right, box.right);
      } else if (style.overflowX === "hidden" || style.overflowX === "clip") {
        const box = node.getBoundingClientRect();
        left = Math.max(left, box.left);
        right = Math.min(right, box.right);
      }
      node = node.parentElement;
    }
    if (right - left <= 0) return null;
    return { left, right, inScroller };
  };

  const offenders = [];
  for (const el of document.querySelectorAll("body *")) {
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    // Screen-reader-only and visually-hidden helpers are 1px by design.
    if (rect.width <= 1 && rect.height <= 1) continue;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) continue;
    // SVG internals report geometry in their own coordinate space.
    if (el.namespaceURI && el.namespaceURI.includes("svg") && el.tagName !== "svg") continue;

    const box = visibleBox(el, rect);
    if (box && !box.inScroller && (box.right > vw + 1 || box.left < -1)) {
      offenders.push({ el, kind: "viewport", over: Math.round(Math.max(box.right - vw, -box.left)) });
      continue;
    }

    const text = directText(el);
    if (!text) continue;
    if (["INPUT", "TEXTAREA", "SELECT", "OPTION"].includes(el.tagName)) continue;
    const clippedX =
      el.scrollWidth > el.clientWidth + 1 &&
      (style.overflowX === "hidden" || style.overflowX === "clip") &&
      style.textOverflow !== "ellipsis";
    // A single-line truncate (nowrap + ellipsis) reports a few px of
    // scrollHeight from glyph ascent/descent outside the line box; that is
    // the truncation working, not a second line being cut off.
    const singleLineTruncate = style.whiteSpace === "nowrap" && style.textOverflow === "ellipsis";
    // Arabic glyph ascent/descent reports ~3px of scrollHeight beyond the
    // line box on fully visible text (measured across the settings list);
    // a genuinely cut-off line costs a line-height, so the floor is 8px.
    const clippedY =
      !singleLineTruncate &&
      el.scrollHeight > el.clientHeight + 8 &&
      (style.overflowY === "hidden" || style.overflowY === "clip") &&
      style.webkitLineClamp === "none" &&
      el.clientHeight > 0;
    if (clippedX || clippedY) {
      offenders.push({
        el,
        kind: "clipped",
        over: clippedX ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight,
      });
      continue;
    }
    if (
      style.whiteSpace === "nowrap" &&
      style.overflowX === "visible" &&
      el.scrollWidth > el.clientWidth + 1 &&
      !(box && box.inScroller)
    ) {
      offenders.push({ el, kind: "spill", over: el.scrollWidth - el.clientWidth });
      continue;
    }
    // The clientWidth cap is what separates a squeezed column from a long
    // description ellipsizing in a healthy one: settings list descriptions
    // hide half their text at 320px in a 182px column, by design, while the
    // profile name hid most of itself in ~35px.
    if (
      style.textOverflow === "ellipsis" &&
      el.clientWidth > 0 &&
      el.clientWidth <= 100 &&
      el.scrollWidth > el.clientWidth * 1.8 &&
      el.scrollWidth - el.clientWidth >= 40
    ) {
      offenders.push({ el, kind: "truncated", over: el.scrollWidth - el.clientWidth });
    }
  }

  // Leaf-most only: an ancestor that merely contains the overflowing child
  // is the same defect reported twice, and the child is the actionable one.
  const leaf = offenders.filter(
    (o) => !offenders.some((other) => other !== o && o.el.contains(other.el)),
  );
  for (const { el, kind, over } of leaf) {
    const rect = el.getBoundingClientRect();
    findings.push({
      kind,
      over,
      text: directText(el) || (el.textContent || "").trim().slice(0, 80),
      path: describe(el),
      classes: typeof el.className === "string" ? el.className.slice(0, 160) : "",
      rect: {
        left: Math.round(rect.left),
        right: Math.round(rect.right),
        width: Math.round(rect.width),
        top: Math.round(rect.top + window.scrollY),
      },
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    });
  }
  return { vw, dir: document.documentElement.dir, lang: document.documentElement.lang, findings };
}

async function walk(page) {
  // Reveal intersection-triggered content, then return to the top. Both the
  // window and inner scroll containers (.osler-page) are walked.
  await page
    .evaluate(async () => {
      const scrollers = [document.scrollingElement, ...document.querySelectorAll(".osler-page")].filter(Boolean);
      for (const scroller of scrollers) {
        const step = Math.max(240, Math.floor(window.innerHeight * 0.75));
        for (let i = 0; i < 24; i += 1) {
          const before = scroller.scrollTop;
          scroller.scrollTop += step;
          await new Promise((r) => setTimeout(r, 60));
          if (scroller.scrollTop === before) break;
        }
        scroller.scrollTop = 0;
      }
    })
    .catch(() => {});
}

if (!chromeAvailable()) {
  console.log("mobile-overflow: no Chrome. Set CHROME_PATH to a Chrome binary.");
  process.exit(0);
}
if (shotsDir) mkdirSync(shotsDir, { recursive: true });

/**
 * The app bakes its config at server start, and the repo config has cloud
 * disabled - under it the seeded session is ignored and every route bounces
 * to the local-mode login, which measures clean at every width. The harness
 * writes the test config only around a production build, so a dev server
 * this script boots itself gets the same treatment here, restored in the
 * finally below whatever happens. With --no-server the caller's server must
 * already run the test config; the redirect guard names it when it does not.
 */
const CONFIG_FILE = "public/osler.config.json";
let restoreConfig = null;
if (!noServer) {
  const original = readFileSync(CONFIG_FILE, "utf8");
  const repo = JSON.parse(original);
  const merged = {
    ...repo,
    cloud: { ...(repo.cloud || {}), ...CONFIG_FOR_TESTS.cloud, apiUrl: BASE },
  };
  writeFileSync(CONFIG_FILE, `${JSON.stringify(merged, null, 2)}\n`);
  restoreConfig = () => writeFileSync(CONFIG_FILE, original);
}

const server = await ensureServer({ reuse: noServer }).catch((error) => {
  restoreConfig?.();
  throw error;
});
const browser = await launchBrowser();
const report = [];
let failures = 0;
try {
  // /login is a guest surface: in a student session it redirects to the
  // dashboard, so scanning it signed-in would measure the dashboard twice
  // and the login screen never.
  const sessionPlans = [
    { signedOut: false, routes: routes.filter((r) => r !== "/login") },
    { signedOut: true, routes: routes.filter((r) => r === "/login") },
  ].filter((plan) => plan.routes.length);
  for (const lang of langs) {
   for (const plan of sessionPlans) {
    const session = await openSession(browser, {
      role: "student",
      signedOut: plan.signedOut,
      viewport: { width: widths[0], height: 844 },
    });
    // Seed the UI language before any navigation reads it.
    await session.context.addInitScript((value) => {
      try {
        localStorage.setItem("osler-ui-lang", value);
      } catch {}
    }, lang);
    const { page } = session;
    for (const width of widths) {
      await page.setViewportSize({ width, height: 844 });
      for (const route of plan.routes) {
        const slug = `${route.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "") || "root"}-${lang}-${width}`;
        try {
          const response = await page.goto(url(route), { waitUntil: "domcontentloaded", timeout: 180_000 });
          if (response && response.status() >= 400) {
            throw new Error(`HTTP ${response.status()} - an error page measures clean and proves nothing`);
          }
          await waitForPaint(page);
          // A session the app does not accept bounces every route to /login,
          // which measures clean at every width. That is the sweep's
          // wrong-session failure in another shape: name it, never pass it.
          if (route !== "/login" && new URL(page.url()).pathname.includes("/login")) {
            throw new Error(`redirected to ${page.url()} - the seeded student session was not accepted (is the server running the test config?)`);
          }
          await walk(page);
          await waitForPaint(page, { timeout: 5_000, settleMs: 120, intervalMs: 120 });
          // Entrance animations translate elements past the edge mid-flight;
          // the audit judges the settled layout, so freeze motion first.
          await page.addStyleTag({
            content: "*,*::before,*::after{animation:none!important;transition:none!important}",
          });
          await page.waitForTimeout(150);
          const measured = await page.evaluate(measureInPage);
          const overlay = await page.evaluate(() =>
            /Runtime Error|Turbopack error|Build Error/.test(document.body?.innerText || ""),
          );
          if (overlay) throw new Error("dev error overlay on screen - measuring it would prove nothing");
          const expectedDir = lang === "ar" ? "rtl" : "ltr";
          if (measured.dir !== expectedDir) {
            throw new Error(`dir=${measured.dir || "(none)"}, expected ${expectedDir} for lang=${lang} - the app did not boot in the seeded language`);
          }
          const findings = measured.findings.filter(
            (f) => !ALLOW.some((a) => `${route} ${f.kind} ${f.text} ${f.classes}`.includes(a.match)),
          );
          report.push({ route, lang, width, dir: measured.dir, findings });
          if (findings.length) {
            failures += findings.length;
            console.log(`\n✗ ${route} [${lang}/${measured.dir}] @${width}px — ${findings.length} finding(s)`);
            for (const f of findings) {
              console.log(
                `  ${f.kind} +${f.over ?? "?"}px "${f.text}" ${f.path || ""} rect=${JSON.stringify(f.rect)} scroll/client=${f.scrollWidth}/${f.clientWidth}`,
              );
            }
          } else {
            console.log(`✓ ${route} [${lang}/${measured.dir}] @${width}px clean`);
          }
          if (shotsDir) {
            await page.screenshot({ path: join(shotsDir, `${slug}.png`) }).catch(() => {});
          }
        } catch (error) {
          failures += 1;
          const message = String(error?.message || error).split("\n")[0].slice(0, 200);
          report.push({ route, lang, width, error: message, findings: [] });
          console.log(`\n✗ ${route} [${lang}] @${width}px — could not measure: ${message}`);
        }
      }
    }
    await session.close();
   }
  }
} finally {
  await browser.close().catch(() => {});
  await server.stop().catch(() => {});
  restoreConfig?.();
}

if (jsonPath) writeFileSync(jsonPath, `${JSON.stringify({ base: BASE, report }, null, 2)}\n`);
const scanned = report.length;
console.log(`\nmobile-overflow: ${scanned} screen(s) scanned, ${failures} finding(s).`);
process.exit(failures ? 1 : 0);
