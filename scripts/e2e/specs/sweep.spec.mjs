/**
 * The visual sweep: every route, every width, photographed - and it says so
 * when a page did not paint.
 *
 * The visual round had no rendered evidence: every screenshot that existed came
 * from a failing flow or from a flow that shot on purpose, so the set said
 * nothing about the screens that pass quietly, and no admin surface or error
 * state appeared in any run.
 *
 * WHAT WENT WRONG THE FIRST TIME, because it is the reason this file is shaped
 * the way it is. The first version ran every route in ONE session - the student
 * one - and passed a `role` label to `shoot()` that only named the file. So the
 * twenty admin routes were photographed as a student, each one an empty admin
 * shell of 67 characters, and the manifest reported `missed: []` and `thin: []`
 * because the thin bar was `chars < 60`. Sixty of a hundred and eight shots were
 * blank pages and the job was green.
 *
 * Two checks that could not fail, fixed by changing the unit rather than the
 * number:
 *
 *   - ONE FLOW PER SESSION. Student, admin and guest each photograph their own
 *     routes in their own session, so a route cannot be shot in the wrong
 *     session by construction - and each shot records the session it actually
 *     ran in, read from the page's own session storage, which the flow asserts
 *     against the role it declared. A mismatch names both.
 *   - PAINTED, NOT COUNTED. A route that records no painted block is
 *     UNVERIFIED, not green: that is a fact with no middle ground, unlike a
 *     character threshold that gets recalibrated until it sits just under the
 *     thing it exists to catch. On top of that, each shot's own pixels are
 *     sampled against the page background taken from the same image, with a
 *     floor calibrated on real shots - the panel that rendered blank measured
 *     0.8% differing pixels, a region carrying content measured 11.4%, and the
 *     floor is 1.5%. Pixels catch the page that has text but renders it
 *     invisibly; blocks catch the page that has nothing at all.
 *
 * IT STILL DOES NOT FAIL FOR A ROUTE'S SAKE. A route that throws, redirects or
 * returns 500 is captured and named in the manifest, because a sweep that fails
 * is a sweep somebody switches off. What it does fail on is its own coverage:
 * a route it photographed and found unpainted is a route it cannot vouch for,
 * and saying "unverified" is the honest report.
 *
 * THE CAPTURE SCROLLS, and that is not a detail. A fullPage screenshot does not
 * scroll, so anything that reveals on intersection stays unpainted while its box
 * reserves the height - the Cloudflare panel looked blank below the fold with
 * four blocks in the DOM until the capture learned to walk the page first.
 *
 * THE WAIT IS FOR PAINT, NOT A DURATION. The capture used to sleep a fixed
 * 900ms after `domcontentloaded`; on a loaded runner that expires while the
 * route chunk is still resolving and the shot is the loading boundary, which
 * the sweep then reported as an unpainted route (/cram, /admin/review,
 * /admin/exams and guest /login all measured under the floor that way on a
 * loaded local run). `waitForPaint` (lib/paint.mjs) polls the painted state
 * instead - real content, no placeholder standing, two reads in agreement -
 * keeping 900ms as a minimum settle for entrance animations and a 15s cap
 * after which the shot is taken and judged by the same ink floor as before.
 * How long each route actually waited, and whether it settled, is recorded
 * per shot, so a future unpainted report says whether the page was blank or
 * merely slow.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { PNG } from "pngjs";
import { SESSION_KEY } from "../lib/harness.mjs";
import { nextFrame, waitForPaint } from "../lib/paint.mjs";

const WIDTHS = [
  ["phone", { width: 390, height: 844 }],
  ["ipad", { width: 820, height: 1180 }],
  ["desktop", { width: 1280, height: 900 }],
];

/** The share of differing pixels below which a shot is treated as unpainted. */
const INK_FLOOR = 0.015;

/** Routes that are the same screen for a guest; the rest need a session. */
const GUEST_ROUTES = ["/", "/login", "/library", "/pdfs", "/videos", "/qbank"];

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
  "/ink-preview",
  "/nbme",
];

/** Redirect doors: the screen is the target, not the spinner on the way.
 *  /admin/health lands on analytics#health and /admin/billing on Content;
 *  photographing the door itself judged a loading spinner's ink — which
 *  the old floating assistant pill happened to push over the floor, so
 *  the shots passed while showing nothing. Wait for the landing, then
 *  judge the landed screen by the same ink floor as every other route. */
const REDIRECT_ROUTES = {
  "/admin/health": "/admin/analytics",
  "/admin/billing": "/admin/content",
};

const ADMIN_ROUTES = [
  "/admin",
  "/admin/dashboard",
  "/admin/analytics",
  "/admin/content",
  "/admin/content/raw",
  "/admin/curriculum",
  "/admin/review",
  "/admin/exams",
  "/admin/users",
  "/admin/tickets",
  "/admin/pipeline",
  "/admin/access",
  "/admin/export",
  "/admin/email",
  "/admin/notifications",
  "/admin/cards",
  "/admin/health",
  "/admin/billing",
  "/admin/audit",
  "/admin/settings",
];

/**
 * Walk the page in viewport-sized steps so every block that reveals on
 * intersection is given its chance to paint, then come back to the top.
 *
 * The scroller is the shell's page scroller where it owns one (admin),
 * the window otherwise. Walking only the window left admin shots wherever the route
 * itself had scrolled to - /admin/health redirects to analytics#health
 * and scrolls its section into view at the page foot, so the shot was a
 * short section over blank space and its ink sat on the floor (the old
 * floating assistant pill's pixels were what kept it above). Coming back
 * to the top means the top of the scroller the reader actually uses.
 */
async function walk(page, height) {
  const step = Math.max(240, Math.floor(height * 0.75));
  let steps = 0;
  for (let i = 0; i < 24; i++) {
    const atBottom = await page
      .evaluate((by) => {
        // The admin shell nests the page scroller (.osler-page) inside
        // <main>; walk whichever candidate actually scrolls furthest.
        const candidates = [...document.querySelectorAll("main, .osler-page")];
        const scroller =
          candidates.sort(
            (a, b) => b.scrollHeight - b.clientHeight - (a.scrollHeight - a.clientHeight),
          )[0] || document.scrollingElement;
        const before = scroller.scrollTop;
        scroller.scrollBy(0, by);
        return scroller.scrollTop === before;
      }, step)
      .catch(() => true);
    steps += 1;
    await page.waitForTimeout(90);
    if (atBottom) break;
  }
  await page
    .evaluate(() => {
      window.scrollTo(0, 0);
      for (const el of document.querySelectorAll("main, .osler-page")) el.scrollTo(0, 0);
    })
    .catch(() => {});
  // No settle sleep here: the caller's post-walk waitForPaint owns the
  // 120ms back-at-the-top settle, and its first read is taken at the top
  // of that window instead of after it, so the two reads that prove the
  // screen settled span the settle rather than follow it.
  return steps;
}

/**
 * The session the page is actually running in, read from its own storage.
 *
 * This is what makes "the right session" observable rather than intended: the
 * harness seeds the session before the app boots, so whatever role is in
 * storage is the role the app is rendering for.
 */
async function sessionRole(page) {
  return page
    .evaluate((key) => {
      try {
        const raw = sessionStorage.getItem(key);
        if (!raw) return "signed-out";
        const parsed = JSON.parse(raw);
        return String(parsed?.user?.role || "unknown");
      } catch {
        return "unknown";
      }
    }, SESSION_KEY)
    .catch(() => "unknown");
}

/**
 * The share of the shot's first screen that differs from the page background.
 *
 * The background is sampled from the image itself rather than assumed white, and
 * the interior is sampled a couple of pixels inside the edge so a border or a
 * panel outline cannot count as content.
 */
function inkInShot(path, viewportHeight) {
  try {
    const png = PNG.sync.read(readFileSync(path));
    const at = (x, y) => {
      const i = (png.width * y + x) * 4;
      return [png.data[i], png.data[i + 1], png.data[i + 2]];
    };
    const bg = at(Math.min(2, png.width - 1), Math.min(2, png.height - 1));
    const y1 = Math.min(png.height - 1, Math.max(1, Math.round(viewportHeight)));
    let differing = 0;
    let total = 0;
    for (let y = 2; y < y1; y += 2) {
      for (let x = 2; x < png.width - 2; x += 2) {
        const [r, g, b] = at(x, y);
        total += 1;
        if (Math.abs(r - bg[0]) + Math.abs(g - bg[1]) + Math.abs(b - bg[2]) > 24) differing += 1;
      }
    }
    return total ? differing / total : 0;
  } catch {
    return null;
  }
}

/**
 * One flow per session, so a route can only be photographed in the session it
 * was declared for.
 */
function sweepFlow({ role, routes, signedOut = false }) {
  return {
    name: `every ${role} route is photographed at 390, 820 and 1280`,
    role: role === "guest" ? "student" : role,
    signedOut,
    async run({ page, base }) {
      // The harness seeds the session with an init script, so it exists only
      // once the page has navigated to the app's origin - reading it on
      // about:blank reports "unknown" for every role, which is a check that
      // fails for the wrong reason.
      await page.goto(`${base}/`, { waitUntil: "domcontentloaded", timeout: 90_000 }).catch(() => {});
      const expected = signedOut ? "signed-out" : role;
      // Poll the role rather than sampling it after a fixed sleep: under load
      // the seeded session can land after the sample, and a flow that throws
      // "wrong session" for a session that was merely late photographs
      // nothing. A different real role is not lateness, so it fails at once;
      // only "not there yet" (unknown / signed-out while a role is expected)
      // is waited on, bounded, and the mismatch still throws with the role
      // actually read.
      let actual = await sessionRole(page);
      const sessionDeadline = Date.now() + 10_000;
      while (
        actual !== expected &&
        !signedOut &&
        (actual === "unknown" || actual === "signed-out") &&
        Date.now() < sessionDeadline
      ) {
        await page.waitForTimeout(250);
        actual = await sessionRole(page);
      }
      if (actual !== expected) {
        throw new Error(
          `this flow photographs the ${expected} routes, but the page is a ${actual} session - a shot taken in the wrong session is a wrong observation, not a photograph`,
        );
      }

      const captured = [];
      const missed = [];
      const unpainted = [];
      const unreadableByScan = [];
      const slowPaint = [];
      const started = Date.now();

      for (const [widthName, size] of WIDTHS) {
        for (const route of routes) {
          const slug = `${role}${route.replace(/[^a-z0-9]+/gi, "-") || "-root"}-${widthName}`;
          const path = `/tmp/e2e-ui-shots/sweep-${slug}.png`;
          try {
            await page.setViewportSize(size);
            const response = await page.goto(`${base}${route}`, { waitUntil: "domcontentloaded", timeout: 45_000 });
            const status = response ? response.status() : 0;
            const redirectTarget = REDIRECT_ROUTES[route];
            if (redirectTarget) {
              await page
                .waitForURL((url) => url.pathname === redirectTarget || url.pathname === `${redirectTarget}/`, { timeout: 20_000 })
                .catch(() => {});
            }
            // Wait for the screen, not a duration: poll the painted state
            // until real content stands where the placeholder was and two
            // reads agree (900ms minimum settle, 15s cap - lib/paint.mjs).
            const firstPaint = await waitForPaint(page);
            const steps = await walk(page, size.height);
            // The walk scrolls and returns to the top, which can restart
            // reveal animations and lazy panels; settle again briefly so
            // the shot is the screen after the walk, not during it, and let
            // a frame of it actually present before photographing. The
            // 120ms is the settle the walk used to sleep through after
            // scrolling back to the top, now spent proving two reads
            // agree across it instead of sleeping and then polling for
            // another interval on top.
            const settledPaint = await waitForPaint(page, {
              timeout: 5_000,
              settleMs: 120,
              intervalMs: 120,
            });
            await nextFrame(page);
            const paint = settledPaint.paint;
            const waitMs = firstPaint.waitedMs + settledPaint.waitedMs;
            const paintSettled = settledPaint.settled;
            if (waitMs > 2_000) {
              slowPaint.push(
                `${role} ${route} at ${widthName}: waited ${(waitMs / 1000).toFixed(1)}s for paint${paintSettled ? "" : " and it never settled"}`,
              );
            }
            await page.screenshot({ path, fullPage: true }).catch(() => {});
            const ink = inkInShot(path, size.height);
            captured.push({
              route,
              finalPath: new URL(page.url()).pathname,
              width: widthName,
              role,
              session: actual,
              status,
              steps,
              ink,
              waitMs,
              paintSettled,
              ...paint,
              path,
            });
            if (status >= 400) missed.push(`${role} ${route} at ${widthName}: HTTP ${status}`);
            // Two different questions, two different answers. The pixels say
            // whether anything appeared; the block scan says whether the page
            // has the shape this scan knows how to read. /nbme at all three
            // widths measured 90% ink with zero blocks - a page that plainly
            // painted in markup the scan does not cover - and calling that
            // "unpainted" would be a check failing for the wrong reason.
            if (ink === null || ink < INK_FLOOR) {
              unpainted.push(
                `${role} ${route} at ${widthName}: ${paint.blocks} painted block(s), ${ink === null ? "no pixel reading" : `${(ink * 100).toFixed(1)}% ink`}, after waiting ${(waitMs / 1000).toFixed(1)}s for paint${paintSettled ? " (settled)" : " (never settled)"}, final path ${new URL(page.url()).pathname}`,
              );
            } else if (paint.blocks === 0) {
              unreadableByScan.push(
                `${role} ${route} at ${widthName}: ${(ink * 100).toFixed(1)}% ink but no block the scan can read`,
              );
            }
          } catch (error) {
            missed.push(`${role} ${route} at ${widthName}: ${String(error?.message || error).split("\n")[0].slice(0, 120)}`);
          }
        }
      }

      const seconds = Math.round((Date.now() - started) / 1000);
      const manifest = {
        captured: captured.length,
        missed,
        unpainted,
        unreadableByScan,
        slowPaint,
        seconds,
        widths: WIDTHS.map(([name, size]) => `${name} ${size.width}x${size.height}`),
        roles: { [role]: routes },
        inkFloor: INK_FLOOR,
        shots: captured,
      };
      try {
        writeFileSync(`/tmp/e2e-ui-sweep-${role}.json`, JSON.stringify(manifest, null, 2));
      } catch {
        // The artifact carries the shots; the manifest is a convenience.
      }

      if (captured.length === 0) {
        const error = new Error(`the ${role} sweep captured nothing at all - every route failed to load`);
        error.unverified = true;
        throw error;
      }
      if (unpainted.length) {
        // Not a failure of a route's sake: the sweep cannot vouch for what it
        // photographed, and the routes are named so somebody can look.
        const error = new Error(
          `${unpainted.length} of ${captured.length} ${role} shots did not paint: ${unpainted.slice(0, 6).join("; ")}${unpainted.length > 6 ? `; and ${unpainted.length - 6} more` : ""}`,
        );
        error.unverified = true;
        throw error;
      }
      return (
        `${captured.length} ${role} shots in ${seconds}s (${missed.length} could not be captured, all painted above ${INK_FLOOR * 100}% ink)` +
        (slowPaint.length ? `; ${slowPaint.length} needed over 2s to paint: ${slowPaint.slice(0, 3).join("; ")}` : "") +
        (unreadableByScan.length ? `; ${unreadableByScan.length} painted in markup the block scan cannot read: ${unreadableByScan.slice(0, 3).join("; ")}` : "")
      );
    },
  };
}

export const sweepSpec = {
  name: "sweep",
  role: "student",
  // No `covers`: this spec photographs routes, it does not test them, and the
  // coverage guard should keep treating an unflowed route as uncovered.
  flows: [
    sweepFlow({ role: "student", routes: STUDENT_ROUTES }),
    sweepFlow({ role: "admin", routes: ADMIN_ROUTES }),
    sweepFlow({ role: "guest", routes: GUEST_ROUTES, signedOut: true }),
  ],
};
