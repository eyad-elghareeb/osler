/**
 * Every route renders.
 *
 * One flow per route under `src/app`, and the floor every other spec builds
 * on: the page answers, it puts something on screen, it does not throw, and it
 * does not push the layout wider than the window. `scripts/e2e/routes.mjs`
 * already sweeps routes for compile-time failures; this one asserts on the
 * rendered screen instead, and it is the flow that makes an uncovered route
 * impossible (`npm run test:ui:coverage`).
 */
import { PUBLIC_ROUTES, ROUTES } from "../lib/routes.mjs";
import { landedOn } from "../lib/landed.mjs";

/** Text that means the app itself gave up, not that a screen is empty. */
const CRASH = /application error|unhandled runtime error|something went wrong|client-side exception/i;

/**
 * Routes that deliberately own the whole window.
 *
 * /nbme is the opt-in NBME skin: `src/app/nbme/page.tsx` says in its own header
 * that it sits outside the (app) group on purpose, because the original owns the
 * window and the app's header must not sit behind it. Asserting the shell's tabs
 * there was asserting the opposite of the design.
 */
const SHELL_LESS = ["/nbme"];

/**
 * Where a route is ALLOWED to land when the app redirects on purpose.
 *
 * Identity was the wrong rule: three routes redirect by design, and a flow that
 * failed on them was failing on correct behaviour. Each entry says why, because
 * the next reader of "/cram expects /qbank" will otherwise assume a typo.
 *
 * Anything NOT listed here is a hard failure - above all a signed-in route
 * landing on /login, which is the case that hid twenty-two green routes tonight.
 */
const ALLOWED_LANDINGS = {
  // The admin landing is a router: /admin has no screen of its own and sends an
  // operator to the dashboard.
  "/admin": ["/admin/dashboard"],
  // Health is a Dashboard section now; the route survives as a redirect to
  // its anchor so old bookmarks still resolve.
  "/admin/health": ["/admin/analytics"],
  // Billing is sold from Content now; the route survives as a redirect door
  // for old bookmarks. It never actually landed until the cohort-param fix
  // (the workspace normalisation replace cancelled its redirect), which is
  // why this entry was missing while health's was present.
  "/admin/billing": ["/admin/content"],
  // Cram is the Review tab inside Q-Bank now; the route survives as a redirect
  // so old bookmarks and an installed app's history still resolve.
  "/cram": ["/qbank"],
  // A signed-in visitor is sent straight to the app, which is the point of the
  // screen - the form is for someone with no session.
  "/login": ["/"],
};

/** Routes that live inside the student shell, which carries the four tabs. */
const SHELL_ROUTES = ROUTES.filter((r) => !r.startsWith("/admin") && !PUBLIC_ROUTES.includes(r) && !SHELL_LESS.includes(r));

async function settle(page, { timeout = 60_000 } = {}) {
  const deadline = Date.now() + timeout;
  let last = "";
  while (Date.now() < deadline) {
    last = await page.locator("body").innerText().catch(() => "");
    if (last.replace(/\s+/g, " ").trim().length >= 40) return last;
    await page.waitForTimeout(300);
  }
  return last;
}

export const routesSpec = {
  name: "routes",
  role: "admin",
  flows: ROUTES.map((route) => ({
    name: `renders ${route}`,
    covers: [route],
    route,
    async run({ page, visit, hardErrors, badResponses }) {
      const status = await visit(page, route, { timeout: 180_000 });
      if (status >= 400) throw new Error(`HTTP ${status} on ${route}`);
      const text = (await settle(page)).replace(/\s+/g, " ").trim();
      // WHERE IT LANDED, before what it drew. Twenty-two routes reported green
      // while sitting on the login screen: they had text, the crash check
      // passed, and the tab assertion only applied to the student shell, so a
      // redirect was invisible. A flow that ends somewhere else has not tested
      // the route it names.
      const landed = landedOn(new URL(page.url()).pathname, route, ALLOWED_LANDINGS[route] || []);
      if (!landed.ok) throw new Error(landed.reason);
      if (CRASH.test(text)) throw new Error(`the app crashed on ${route}: ${text.slice(0, 160)}`);
      if (text.length < 40) throw new Error(`blank render on ${route} (${text.length} chars)`);
      // A screen is inside the shell or it is not a screen: the app renders its
      // nav on every signed-in route, and a page that lost it is a layout
      // regression the text length cannot see.
      if (SHELL_LESS.includes(route)) {
        // Instead of the shell, assert what that skin is: a question stem and
        // lettered options, which is what makes it an NBME item screen.
        //
        // The letters are not standalone text nodes - nbme-screen.tsx renders
        // each option as `<input type="radio" aria-label="A. …">` inside a
        // radiogroup, with the letter as the label's first character. Counting
        // `getByText(/^[A-H]$/)` found zero on a preview that draws five
        // options, which reported "rendered without its lettered answer
        // options" for a screen that had them.
        const radios = page.locator('[role="radiogroup"] input[type="radio"]');
        const count = await radios.count();
        if (count < 4) throw new Error(`${route} rendered ${count} lettered option(s), expected at least 4`);
        const labels = await radios.evaluateAll((els) => els.map((el) => el.getAttribute("aria-label") || ""));
        const lettered = labels.filter((l) => /^[A-H]\./.test(l)).length;
        if (lettered < 4) {
          throw new Error(`${route} has ${count} options but only ${lettered} carry a letter: ${labels.slice(0, 5).join(" | ")}`);
        }
      }
      if (SHELL_ROUTES.includes(route)) {
        const tabs = await page.getByRole("link", { name: /^(dashboard|q-bank|cram|learn)$/i }).count();
        if (tabs < 2) throw new Error(`${route} rendered without the app shell's tabs`);
      }
      // A page that overflows the window horizontally is broken on a phone even
      // when every element on it works.
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      if (overflow > 2) throw new Error(`${route} overflows horizontally by ${overflow}px at 1280`);
      const hard = hardErrors();
      if (hard.length) {
        const failed = badResponses();
        throw new Error(`console errors on ${route}: ${hard.slice(0, 3).join(" | ")}${failed.length ? ` [failed requests: ${failed.slice(0, 4).join(", ")}]` : ""}`);
      }
      return `${text.length} chars`;
    },
  })),
};
