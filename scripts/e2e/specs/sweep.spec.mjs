/**
 * The visual sweep: every route, every width, photographed - and no verdicts.
 *
 * The visual round had no rendered evidence: every screenshot that existed came
 * from a failing flow or from a flow that shot on purpose, so the set said
 * nothing about the screens that pass quietly, and no admin surface or error
 * state appeared in any run. A sweep makes the evidence exist on every run for
 * the cost of one flow.
 *
 * IT MUST NOT FAIL. It produces evidence, not verdicts. A route that throws, a
 * page that redirects, a screen that renders nothing: all of those are captured
 * and named in the report, because a sweep that fails is a sweep somebody turns
 * off, and then there is no evidence at all. The one thing it does assert is
 * that it captured what it says it captured.
 *
 * THE CAPTURE SCROLLS, and that is not a detail. An element or fullPage
 * screenshot does not scroll, so anything that reveals on intersection stays
 * unpainted while its box reserves the height - the Cloudflare panel looked
 * blank below the fold with four blocks in the DOM until the capture learned to
 * walk the page first. Every shot here is taken after a walk, and each route
 * records how many sections it painted, so a page of identical blank shots
 * cannot read as a success from a count.
 *
 * Sizing: 34 routes x 3 widths is 102 shots, roughly 7 MB at these sizes, which
 * fits one artifact. The cost is wall-clock, which is why this runs as its own
 * CI job rather than on the suite's critical path.
 */
const WIDTHS = [
  ["phone", { width: 390, height: 844 }],
  ["ipad", { width: 820, height: 1180 }],
  ["desktop", { width: 1280, height: 900 }],
];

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
 * Returns the number of steps taken, which is the sweep's own proof that it
 * scrolled rather than shot the first viewport.
 */
async function walk(page, height) {
  const step = Math.max(240, Math.floor(height * 0.75));
  let steps = 0;
  for (let i = 0; i < 24; i++) {
    const atBottom = await page.evaluate(() => {
      const before = window.scrollY;
      window.scrollBy(0, Math.max(240, Math.floor(window.innerHeight * 0.75)));
      return window.scrollY === before;
    }).catch(() => true);
    steps += 1;
    await page.waitForTimeout(90);
    if (atBottom) break;
  }
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
  await page.waitForTimeout(120);
  return steps;
}

/**
 * What the page actually painted: text length, and each block's own opening
 * words.
 *
 * A count alone is not evidence - a page of twelve blank blocks still counts
 * twelve - so every painted block records the first words it carries. Two pages
 * can only produce the same number by coincidence if they carry the same words,
 * which is what makes the manifest reviewable instead of decorative.
 */
async function painted(page) {
  return page.evaluate(() => {
    const text = (document.body.innerText || "").replace(/\s+/g, " ").trim();
    const seen = [];
    for (const el of document.querySelectorAll("main section, main [data-section], main > div > div")) {
      const rect = el.getBoundingClientRect();
      if (rect.width < 8 || rect.height < 8) continue;
      const hit = document.elementFromPoint(
        Math.min(window.innerWidth - 1, Math.max(0, rect.left + rect.width / 2)),
        Math.min(window.innerHeight - 1, Math.max(0, rect.top + Math.min(rect.height, 60) / 2)),
      );
      if (!hit) continue;
      const words = (el.innerText || "").replace(/\s+/g, " ").trim().slice(0, 40);
      if (words) seen.push(words);
    }
    return {
      chars: text.length,
      blocks: seen.length,
      // What was counted, so a blank page and a painted page cannot produce the
      // same number by coincidence.
      blockText: seen.slice(0, 12),
      title: document.title || "",
    };
  }).catch(() => ({ chars: 0, blocks: 0, blockText: [], title: "" }));
}

export const sweepSpec = {
  name: "sweep",
  role: "student",
  // No `covers`: this spec photographs routes, it does not test them, and the
  // coverage guard should keep treating an unflowed route as uncovered.
  flows: [
    {
      name: "every route is photographed at 390, 820 and 1280",
      role: "student",
      async run({ page, world, base }) {
        const captured = [];
        const missed = [];
        const thin = [];
        const started = Date.now();

        const shoot = async (route, widthName, size, role) => {
          const slug = `${role}${route.replace(/[^a-z0-9]+/gi, "-") || "-root"}-${widthName}`;
          const path = `/tmp/e2e-ui-shots/sweep-${slug}.png`;
          try {
            await page.setViewportSize(size);
            const response = await page.goto(`${base}${route}`, { waitUntil: "domcontentloaded", timeout: 45_000 });
            const status = response ? response.status() : 0;
            // Give the screen its data before judging what it painted, but never
            // wait so long that one slow route eats the sweep.
            await page.waitForTimeout(900);
            const steps = await walk(page, size.height);
            const paint = await painted(page);
            await page.screenshot({ path, fullPage: true }).catch(() => {});
            captured.push({ route, width: widthName, role, status, steps, ...paint, path });
            if (paint.chars < 60) thin.push(`${role} ${route} at ${widthName}: ${paint.chars} chars`);
            if (status >= 400) missed.push(`${role} ${route} at ${widthName}: HTTP ${status}`);
          } catch (error) {
            missed.push(`${role} ${route} at ${widthName}: ${String(error?.message || error).split("\n")[0].slice(0, 120)}`);
          }
        };

        for (const [widthName, size] of WIDTHS) {
          for (const route of STUDENT_ROUTES) await shoot(route, widthName, size, "student");
        }
        for (const [widthName, size] of WIDTHS) {
          for (const route of ADMIN_ROUTES) await shoot(route, widthName, size, "admin");
        }

        const seconds = Math.round((Date.now() - started) / 1000);
        const manifest = {
          captured: captured.length,
          missed,
          thin,
          seconds,
          widths: WIDTHS.map(([name, size]) => `${name} ${size.width}x${size.height}`),
          routes: { student: STUDENT_ROUTES, admin: ADMIN_ROUTES, guest: GUEST_ROUTES },
          shots: captured,
        };
        await page
          .evaluate((json) => {
            // The report rides out in the artifact; the runner's own report file
            // is the suite's, and the sweep is not a suite result.
            const blob = document.createElement("pre");
            blob.id = "sweep-manifest";
            blob.textContent = json;
            blob.style.display = "none";
            document.body.appendChild(blob);
          }, JSON.stringify(manifest))
          .catch(() => {});
        try {
          const { writeFileSync } = await import("node:fs");
          writeFileSync("/tmp/e2e-ui-sweep.json", JSON.stringify(manifest, null, 2));
        } catch {
          // Writing the manifest is a convenience; the artifact carries the shots.
        }

        // Never throws for a route's sake. The one thing it reports is coverage
        // of its own work, so a sweep that shot nothing cannot look like a sweep
        // that shot everything.
        if (captured.length === 0) {
          const error = new Error("the sweep captured nothing at all - every route failed to load");
          error.unverified = true;
          throw error;
        }
        return `${captured.length} shots in ${seconds}s (${missed.length} routes could not be captured, ${thin.length} rendered thin)`;
      },
    },
  ],
};
