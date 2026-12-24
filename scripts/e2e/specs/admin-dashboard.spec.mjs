/**
 * The admin dashboard hydrates cleanly, in both languages.
 *
 * React #418 ("Hydration failed because the server rendered HTML didn't
 * match the client") was reported against /admin/dashboard. The route is a
 * static export whose prerender is only the admin layout's loading state -
 * the dashboard itself mounts after the cloud check - so a mismatch here
 * means something in the root tree (language, theme, boot scripts) started
 * rendering differently on the client than it did at build time. That class
 * of bug is invisible to a code read and to the routes spec, which visits
 * once, in the default language, and never reloads: a stored Arabic choice
 * is exactly the state that flips <html lang/dir> and every string in the
 * tree between the prerender and the first client render.
 *
 * So each flow seeds the stored language the way the app stores it, loads
 * the dashboard cold, reloads it (the returning-admin path, where the
 * session and language both come from storage), and fails on any hydration
 * error in the console - named, not folded into the generic console check,
 * so a regression says which invariant broke.
 */

const HYDRATION = /#418|#423|#425|hydration|didn't match|did not match|text content does not match/i;

function flow(lang) {
  return {
    name: `admin dashboard hydrates without a mismatch (${lang})`,
    covers: ["/admin/dashboard"],
    route: "/admin/dashboard",
    async run({ page, visit, hardErrors }) {
      await page.context().addInitScript(([value]) => {
        try {
          localStorage.setItem("osler-ui-lang", value);
        } catch {}
      }, [lang]);
      const status = await visit(page, "/admin/dashboard", { timeout: 180_000 });
      if (status >= 400) throw new Error(`HTTP ${status} on /admin/dashboard`);
      // The dashboard chrome, in the seeded language, is the proof the
      // route mounted rather than redirecting to login.
      await page.waitForFunction(
        (expected) => document.documentElement.lang === expected,
        lang,
        { timeout: 30_000 },
      );
      await page.reload({ waitUntil: "domcontentloaded", timeout: 120_000 });
      await page.waitForLoadState("networkidle", { timeout: 6_000 }).catch(() => {});
      await page.waitForTimeout(1_500);
      const landed = new URL(page.url()).pathname.replace(/\/$/, "");
      if (landed !== "/admin/dashboard") {
        throw new Error(`landed on ${landed} instead of /admin/dashboard (${lang})`);
      }
      const dir = await page.evaluate(() => document.documentElement.dir);
      const expectedDir = lang === "ar" ? "rtl" : "ltr";
      if (dir !== expectedDir) {
        throw new Error(`dir is ${dir}, expected ${expectedDir} for ${lang}`);
      }
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      if (overflow > 2) throw new Error(`admin dashboard overflows horizontally by ${overflow}px (${lang})`);
      const hydration = hardErrors().filter((e) => HYDRATION.test(e));
      if (hydration.length) {
        throw new Error(`hydration mismatch on /admin/dashboard (${lang}): ${hydration[0]}`);
      }
      const hard = hardErrors();
      if (hard.length) {
        throw new Error(`console errors on /admin/dashboard (${lang}): ${hard.slice(0, 3).join(" | ")}`);
      }
      return `${lang}/${dir}, no hydration error across load + reload`;
    },
  };
}

export const adminDashboardSpec = {
  name: "admin-dashboard",
  role: "admin",
  flows: [flow("en"), flow("ar")],
};
