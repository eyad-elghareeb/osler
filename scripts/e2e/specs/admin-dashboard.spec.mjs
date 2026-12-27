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
  flows: [
    flow("en"),
    flow("ar"),
    {
      // On a phone the header menu button opens the nav drawer. It must
      // say so (haspopup/expanded, like the tab bar's More button always
      // did), the drawer must be named for what it is, and closing it
      // must hand focus back to the button — it used to drop to <body>.
      name: "mobile nav drawer is announced and returns focus (ar)",
      covers: ["/admin/dashboard"],
      route: "/admin/dashboard",
      viewport: { width: 390, height: 844 },
      async run({ page, visit }) {
        await page.context().addInitScript(() => {
          try {
            localStorage.setItem("osler-ui-lang", "ar");
          } catch {}
        });
        await visit(page, "/admin/dashboard", { timeout: 180_000 });
        const menu = page.getByRole("button", { name: "القائمة" }).first();
        await menu.waitFor({ timeout: 60_000 });
        const before = await menu.evaluate((el) => [
          el.getAttribute("aria-haspopup"),
          el.getAttribute("aria-expanded"),
        ]);
        if (before[0] !== "dialog" || before[1] !== "false") {
          throw new Error(
            `menu button announces haspopup=${before[0]} expanded=${before[1]}, expected dialog/false`,
          );
        }
        await menu.focus();
        // Through the handle, not the locator: Radix aria-hides the page
        // behind the drawer, so re-resolving the role query afterwards
        // no longer sees the button at all.
        const menuHandle = await menu.elementHandle();
        await menu.click();
        const drawer = page.getByRole("dialog", { name: "القائمة" }).first();
        await drawer.waitFor({ timeout: 15_000 });
        const expanded = await menuHandle.evaluate((el) =>
          el.getAttribute("aria-expanded"),
        );
        if (expanded !== "true") {
          throw new Error("menu button still reports expanded=false with the drawer open");
        }
        await page.keyboard.press("Escape");
        await page.waitForFunction(
          () => !document.querySelector("[role=dialog]"),
          null,
          { timeout: 15_000 },
        );
        const active = await page.evaluate(
          () => document.activeElement?.getAttribute("aria-label") ?? "",
        );
        if (active !== "القائمة") {
          throw new Error(
            `focus landed on "${active.slice(0, 60)}" after Escape, not back on the menu button`,
          );
        }
        return "drawer announced as dialog, focus returned to the menu button";
      },
    },
    {
      // A click on the header search button is captured as the palette's
      // opener, but the Ctrl+K open this palette exists for has no opener
      // to capture and Escape dropped focus to <body>.
      name: "command palette opened by Ctrl+K returns focus to the search button",
      covers: ["/admin/dashboard"],
      route: "/admin/dashboard",
      async run({ page, visit }) {
        await visit(page, "/admin/dashboard", { timeout: 180_000 });
        const search = page.locator("[data-osler-admin-search]");
        await search.waitFor({ timeout: 60_000 });
        await page.evaluate(() => document.activeElement?.blur());
        await page.keyboard.press("Control+k");
        await page.getByRole("dialog").first().waitFor({ timeout: 15_000 });
        await page.keyboard.press("Escape");
        await page.waitForFunction(
          () => !document.querySelector("[role=dialog]"),
          null,
          { timeout: 15_000 },
        );
        const active = await page.evaluate(
          () => document.activeElement?.hasAttribute("data-osler-admin-search") ?? false,
        );
        if (!active) {
          throw new Error("focus did not return to the admin search button after Escape");
        }
        return "focus returned to the admin search button after Ctrl+K + Escape";
      },
    },
    {
      // Every admin route shipped the generic site title — twenty sections,
      // twenty identical tabs. And the export source row was a pressable
      // row around its checkbox (nested interactive): the title button
      // stretches over the row now, the checkbox sits above it, and Space
      // on either toggles exactly once.
      name: "admin sections name themselves and export rows toggle once",
      covers: ["/admin/users", "/admin/export"],
      route: "/admin/users",
      viewport: { width: 390, height: 844 },
      async run({ page, visit }) {
        await visit(page, "/admin/users", { timeout: 180_000 });
        await page.waitForFunction(() => /users/i.test(document.title), null, { timeout: 30_000 });
        const usersTitle = await page.title();
        await visit(page, "/admin/export", { timeout: 180_000 });
        await page.waitForFunction(() => /export/i.test(document.title), null, { timeout: 30_000 });
        const nested = await page.evaluate(
          () => [...document.querySelectorAll('[role="button"]')].filter((el) => el.querySelector("button")).length,
        );
        if (nested) throw new Error(`${nested} role=button row(s) still wrap a real button on /admin/export`);
        const title = page.locator('button[aria-pressed]').first();
        await title.waitFor({ timeout: 60_000 });
        const name = (await title.innerText()).trim();
        if ((await title.getAttribute("aria-pressed")) !== "false") {
          throw new Error(`"${name}" starts pressed`);
        }
        await title.focus();
        await page.keyboard.press("Space");
        await page.waitForFunction(
          () => document.querySelector('button[aria-pressed="true"]'),
          null,
          { timeout: 15_000 },
        );
        const checkbox = page.getByRole("checkbox").first();
        await checkbox.focus();
        await page.keyboard.press("Space");
        await page.waitForTimeout(600);
        const pressed = await page.locator('button[aria-pressed="true"]').count();
        if (pressed !== 0) {
          throw new Error(`Space on the checkbox left ${pressed} row(s) pressed — it toggled twice or not at all`);
        }
        return `"${usersTitle}"; "${name}" toggled on by its title, off by its checkbox`;
      },
    },
  ],
};
