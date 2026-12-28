/**
 * The shell around every screen: the four tabs and the global search.
 *
 * A tab that goes to the wrong place, or a search that opens nothing, breaks
 * every screen at once and still leaves each page looking fine on its own.
 */
import { BASE } from "../lib/harness.mjs";
import { seedContent, seedToursUnseen } from "../lib/fixtures.mjs";
import { assertPointsClear, samplePoints } from "../lib/hit-test.mjs";

// The review landing removed the Cram tab: the shell now carries Dashboard,
// Q-Bank and Learn. A flow that still expects four tabs describes an app that
// no longer exists, so this list follows the current nav rather than the one
// the suite was written against.
const TABS = [
  { name: /^q-bank$/i, path: "/qbank" },
  { name: /^learn$/i, path: "/learn" },
  { name: /^dashboard$/i, path: "/" },
];


// The admin entrance lives inside the profile menu and nowhere else in the
// chrome, so a screenshot of the app shows no admin affordance. These flows
// pin who sees it: staff roles at once, a scoped staff-grant holder through
// the lazy capability probe, a student never.
async function openProfileMenu(page, name = /^profile\s*\(/i) {
  const avatar = page.getByRole("button", { name }).first();
  await avatar.waitFor({ timeout: 60_000 });
  await avatar.click({ timeout: 15_000 });
  const menu = page.getByRole("menu").first();
  await menu.waitFor({ timeout: 15_000 });
  return { avatar, menu };
}

async function assertNoAdminChrome(page) {
  const links = await page.locator('a[href="/admin"], a[href="/admin/"]').count();
  if (links) throw new Error(`${links} /admin link(s) in the chrome before the profile menu opens`);
}

export const shellSpec = {
  name: "shell",
  role: "student",
  flows: [
    {
      name: "every tab navigates to its screen",
      covers: ["/", "/qbank", "/learn"],
      route: "/",
      async run({ page }) {
        await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        await page.getByRole("link", { name: TABS[0].name }).first().waitFor({ timeout: 60_000 });
        const landed = [];
        for (const tab of TABS) {
          const link = page.getByRole("link", { name: tab.name }).first();
          if (!(await link.count())) throw new Error(`the shell has no ${tab.path} tab`);
          await link.click();
          // Wait for the navigation to land rather than for 600ms to pass. A
          // fixed sleep makes this flow fail on a loaded machine for a reason
          // that has nothing to do with the tab: the route chunk is still
          // loading and the URL has not changed yet. The assertion below is
          // unchanged and still fails when the tab lands somewhere else - this
          // only stops it failing because it looked too early.
          const normaliseFor = (p) => (p.length > 1 ? p.replace(/\/+$/, "") : "/");
          await page
            .waitForURL((u) => normaliseFor(u.pathname) === normaliseFor(tab.path), { timeout: 15_000 })
            .catch(() => {});
          // Normalise both sides the same way. The old comparison stripped the
          // trailing slash from the landed path ("/" became "") and then
          // compared it to "/", so the Dashboard tab failed on a correct
          // navigation - a flow bug that read like an app bug.
          const normalise = (p) => (p.length > 1 ? p.replace(/\/+$/, "") : "/");
          const path = normalise(new URL(page.url()).pathname);
          if (path !== normalise(tab.path)) {
            throw new Error(`the tab for ${tab.path} landed on ${path}`);
          }
          landed.push(path);
        }
        return landed.join(" → ");
      },
    },
    {
      // Cram used to be its own tab; it is the Review tab inside Q-Bank now and
      // the route survives as a redirect so an old bookmark, an installed app's
      // history entry and the iPad's back stack still resolve. That redirect is
      // the whole behaviour, so it is what the flow asserts.
      name: "the old cram route still resolves, to the review tab",
      covers: ["/cram", "/qbank"],
      route: "/cram",
      async run({ page }) {
        await page.goto(`${BASE}/cram/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        await page.waitForFunction(() => location.pathname.includes("/qbank"), null, { timeout: 60_000 }).catch(() => {});
        const url = new URL(page.url());
        if (!url.pathname.includes("/qbank")) throw new Error(`/cram/ landed on ${url.pathname} instead of the Q-Bank hub`);
        if (!url.search.includes("tab=review")) throw new Error(`/cram/ landed on ${url.pathname}${url.search}, without tab=review`);
        return `${url.pathname}${url.search}`;
      },
    },
    {
      name: "global search finds real content and opens it",
      covers: ["/", "/qbank"],
      route: "/",
      async run({ page }) {
        await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        await page.getByRole("button", { name: /search everything/i }).first().waitFor({ timeout: 60_000 });
        await page.keyboard.press("Control+k");
        const input = page.getByRole("combobox").first();
        await input.waitFor({ timeout: 15_000 });
        await input.fill("cardio");
        // The index covers articles, packs, decks, settings and nav; a query
        // that matches a real pack has to list it, not spin.
        const deadline = Date.now() + 20_000;
        let text = "";
        while (Date.now() < deadline) {
          text = (await page.locator("body").innerText()).replace(/\s+/g, " ");
          if (/cardio/i.test(text) && !/searching/i.test(text)) break;
          await page.waitForTimeout(400);
        }
        if (!/cardio/i.test(text)) throw new Error(`no search results for "cardio": ${text.slice(0, 240)}`);
        // A result has to exist. The old shape returned "results listed" when
        // nothing matched, so a search that rendered an empty state echoing
        // the query passed without opening anything - a conditional around an
        // assertion is a check that has already decided to pass.
        // The results are role="option" rows with data-idx inside the
        // combobox's listbox (global-search-panel.tsx), in a Radix popover.
        // Searching
        // for the wrong element here made a working search look broken, which
        // is the same mistake as the login word list one screen over.
        const panel = page.locator('[data-radix-popper-content-wrapper], [role="dialog"]').first();
        if (!(await panel.count())) throw new Error("the search opened no panel");
        const rows = panel.locator("[role=\"option\"][data-idx]");
        const optionRows = panel.getByRole("option");
        // Ranking is not the contract here: a video lecture can outrank
        // the fixture question for "cardio" (and did, after the search
        // ranking round). Click the row that names the fixture hit the
        // assertion below checks for, wherever it ranks.
        const fixtureRow = rows.filter({ hasText: /UI Fixture|which artery supplies/i }).first();
        const result = (await fixtureRow.count()) ? fixtureRow : (await rows.count()) ? rows.first() : optionRows.first();
        if (!(await result.count())) {
          const shown = await panel.evaluate((root) =>
            [...root.querySelectorAll("button")].map((b) => (b.textContent || "").replace(/\s+/g, " ").trim().slice(0, 30)).filter(Boolean).slice(0, 12),
          );
          throw new Error(`the search listed nothing for "cardio", a query the shipped packs answer; the panel shows: ${shown.join(" | ") || "(no buttons)"}`);
        }
        // What "opened" means: the click must land on the thing the row named.
        // The stub's hit is the UI Fixture pack's q-six, so the destination has
        // to show that question or that pack. Asserting the QUERY WORD instead
        // was the previous shape and it could not fail correctly: the row's
        // snippet echoes the query, but the page it opens shows the question,
        // which need not contain the word at all.
        const before = page.url();
        await result.click();
        await page.waitForTimeout(1_200);
        const landed = page.url();
        const body = (await page.locator("body").innerText()).replace(/\s+/g, " ");
        const onTheHit = /which artery supplies the anterior wall/i.test(body) || /UI Fixture/i.test(body);
        if (landed === before || !onTheHit) {
          throw new Error(
            `opening the first search result went nowhere it could be identified: url ${landed === before ? "did not change" : `became ${landed}`}, ` +
              `and the screen shows neither the question the hit names nor its pack: ${body.slice(0, 200)}`,
          );
        }
        return `opened ${new URL(landed).pathname}${new URL(landed).search}`;
      },
    },
    {
      name: "the Quick Guide leaves the page underneath it usable",
      // This flow exists to test the guide, so it starts on a first visit.
      tours: "unseen",
      covers: ["/"],
      route: "/",
      async run({ page }) {
        // The guide auto-opens only for a user who has not seen it AND whose
        // content index has hydrated, so both preconditions are seeded here
        // rather than inherited. A flow that relies on "the guide happens to
        // be open" passes on the runs where it never opened, which is worse
        // than no flow: it reports green for a run that proved nothing.
        await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        await seedToursUnseen(page);
        await seedContent(page);

        const guide = page.getByRole("dialog", { name: /quick guide|الدليل/i }).first();
        let opened = true;
        try {
          await guide.waitFor({ state: "visible", timeout: 30_000 });
        } catch {
          opened = false;
        }
        // The precondition is asserted, not skipped on: without the guide
        // there is nothing to click through and the flow would be vacuous.
        if (!opened || !(await guide.isVisible())) {
          throw new Error(
            "the Quick Guide never opened, so the click-through this flow proves was never exercised (tours unseen and content seeded, so the page, not the fixture, is what failed)",
          );
        }

        // THE PROOF IS THE HIT TEST, not the click. The tour spotlights
        // particular elements, so the button this flow clicks may simply not
        // be under a dim strip - in which case the click never had to pass
        // through anything and the flow is green on a tree where the scrim
        // takes every pointer event. That happened twice.
        //
        // `elementFromPoint` returns the element a pointer at that point would
        // hit and it honours `pointer-events`, which is the property the fix
        // changed: before it the hit is the strip, after it the hit is what
        // the user would actually reach.
        await guide.evaluate((root) => {
          [...root.querySelectorAll(".osler-scrim")].forEach((el, i) => el.setAttribute("data-e2e-strip", String(i)));
        });
        const rects = await guide.evaluate((root) =>
          [...root.querySelectorAll("[data-e2e-strip]")].map((el) => {
            const r = el.getBoundingClientRect();
            return { left: r.left, top: r.top, width: r.width, height: r.height };
          }),
        );
        if (!rects.length) {
          throw new Error("the Quick Guide rendered no dim strips, so its scrim could not be hit-tested");
        }
        const points = rects.flatMap((r) => samplePoints(r));
        const hits = await page.evaluate(
          (pts) =>
            pts.map((p) => {
              const outside = p.x < 0 || p.y < 0 || p.x >= window.innerWidth || p.y >= window.innerHeight;
              const el = outside ? null : document.elementFromPoint(p.x, p.y);
              const strip = el?.closest?.("[data-e2e-strip]") ?? null;
              return {
                x: p.x,
                y: p.y,
                where: p.where,
                outside,
                blocked: Boolean(strip),
                strip: strip?.getAttribute("data-e2e-strip") ?? null,
                hit: el ? `${el.tagName.toLowerCase()}${el.getAttribute("role") ? `[role=${el.getAttribute("role")}]` : ""}` : null,
              };
            }),
          points,
        );
        const inViewport = hits.filter((h) => !h.outside);
        const checked = assertPointsClear(inViewport, "the Quick Guide's dim");

        // Secondary: the page underneath is usable. This is no longer the
        // proof - the hit test above is - but it is what the user feels.
        const profile = page.getByRole("button", { name: /^profile\s*\(/i }).first();
        if (!(await profile.count())) throw new Error("the shell has no profile menu button");
        await profile.click({ timeout: 15_000 });
        const menu = page.getByRole("menu").first();
        await menu.waitFor({ timeout: 10_000 });
        const items = await menu.getByRole("menuitem").count();
        if (!items) throw new Error("the profile menu opened with no items");
        // And the guide is still up: it did not have to close for the click to
        // land, which is the whole point of the non-modal treatment.
        if (!(await guide.isVisible())) throw new Error("the guide closed itself instead of letting the click through");
        return `dim clear at ${checked} sampled point(s) of ${rects.length} strip(s), profile menu opened with ${items} item(s)`;
      },
    },
    {
      // A controlled dialog has no Radix Trigger, so Radix alone returns
      // focus to <body> on close and a keyboard user restarts tabbing from
      // the top of the page. The primitives capture the opener instead.
      name: "closing a dialog returns focus to the button that opened it",
      covers: ["/"],
      route: "/",
      async run({ page }) {
        await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        const opener = page.getByRole("button", { name: /change goal/i }).first();
        await opener.waitFor({ timeout: 60_000 });
        await opener.focus();
        await opener.click();
        await page.getByRole("dialog").first().waitFor({ timeout: 15_000 });
        await page.keyboard.press("Escape");
        await page.waitForFunction(
          () => !document.querySelector("[role=dialog]"),
          null,
          { timeout: 15_000 },
        );
        const active = await page.evaluate(
          () => document.activeElement?.textContent?.trim() ?? "",
        );
        if (!/change goal/i.test(active)) {
          throw new Error(
            `focus landed on "${active.slice(0, 60)}" after Escape, not back on Change Goal`,
          );
        }
        return "focus returned to Change Goal after Escape";
      },
    },
    {
      // The result count is a sentence in the UI language (not "1
      // result(s)") and a live region, so it is announced as it changes.
      name: "global search announces a grammatical result count",
      covers: ["/"],
      route: "/",
      async run({ page }) {
        await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        const trigger = page.getByRole("button", { name: /search everything/i }).first();
        await trigger.waitFor({ timeout: 60_000 });
        await trigger.click();
        const input = page.getByRole("combobox").first();
        await input.waitFor({ timeout: 15_000 });
        await input.fill("cardio");
        const status = page.getByRole("status").filter({ hasText: /results?/i }).first();
        await status.waitFor({ timeout: 30_000 });
        const text = (await status.innerText()).trim();
        if (!/^\d+ results?$/.test(text)) {
          throw new Error(`search count reads "${text}", not a grammatical count`);
        }
        await page.keyboard.press("Escape");
        return `count announced as "${text}"`;
      },
    },
    {
      // A tap on the mobile search pill is captured as the sheet's opener,
      // but a Ctrl+K open (hardware keyboard) has no opener to capture and
      // Escape dropped focus to <body>. The sheet names its destination.
      name: "mobile search opened by Ctrl+K returns focus to the search pill (ar)",
      covers: ["/"],
      route: "/",
      viewport: { width: 390, height: 844 },
      async run({ page, visit }) {
        await page.context().addInitScript(() => {
          try {
            localStorage.setItem("osler-ui-lang", "ar");
          } catch {}
        });
        await visit(page, "/", { timeout: 180_000 });
        const pill = page.locator("[data-osler-mobile-search]");
        await pill.waitFor({ timeout: 60_000 });
        await page.evaluate(() => document.activeElement?.blur());
        await page.keyboard.press("Control+k");
        await page.getByRole("combobox").first().waitFor({ timeout: 15_000 });
        await page.keyboard.press("Escape");
        await page.waitForFunction(
          () => !document.querySelector("[role=dialog]"),
          null,
          { timeout: 15_000 },
        );
        const active = await page.evaluate(
          () => document.activeElement?.hasAttribute("data-osler-mobile-search") ?? false,
        );
        if (!active) {
          throw new Error("focus did not return to the mobile search pill after Escape");
        }
        return "focus returned to the mobile search pill after Ctrl+K + Escape";
      },
    },
    {
      // Only the six SEO sections carry static metadata; every other route
      // shipped the generic site title, so tabs, history and the screen
      // reader could not tell Plan from Profile from Settings.
      name: "each screen names itself in the document title",
      covers: ["/plan", "/profile", "/settings", "/notes"],
      route: "/plan",
      async run({ page, visit }) {
        const expected = [
          ["/plan", /plan/i],
          ["/profile", /profile/i],
          ["/settings", /settings/i],
          ["/notes", /notes/i],
        ];
        const seen = [];
        const waitForTitle = async (route, pattern) => {
          await page
            .waitForFunction(
              (src) => new RegExp(src, "i").test(document.title),
              pattern.source,
              { timeout: 30_000 },
            )
            .catch(async () => {
              throw new Error(`${route} title stayed "${await page.title()}"`);
            });
        };
        for (const [route, pattern] of expected) {
          await visit(page, route, { timeout: 180_000 });
          await waitForTitle(route, pattern);
          // The generic title is Next's metadata landing after the shell
          // effect, and under load it lands arbitrarily late — past the
          // 300ms re-apply window the hook used to rely on, which is how
          // this flow went red on a different route each run. Clobber the
          // title back to generic well after that window and require the
          // screen to name itself again, so the race is proven won rather
          // than merely not lost this time.
          await page.waitForTimeout(600);
          await page.evaluate(() => {
            document.title = "Osler — Medical Study Platform";
          });
          await waitForTitle(route, pattern);
          seen.push(`${route}="${await page.title()}"`);
        }
        return seen.join(" ");
      },
    },
    {
      // The mobile article row was a role=button div around the bookmark
      // button: Space on "Bookmark article" bubbled to the row and opened
      // the article, and the bookmark never toggled. The title is a
      // stretched button now and the bookmark sits above it.
      name: "Space on a library bookmark bookmarks instead of opening the article",
      covers: ["/library"],
      route: "/library",
      viewport: { width: 390, height: 844 },
      async run({ page, visit }) {
        await visit(page, "/library", { timeout: 180_000 });
        const nested = await page.evaluate(
          () => [...document.querySelectorAll('[role="button"]')].filter((el) => el.querySelector("button")).length,
        );
        if (nested) throw new Error(`${nested} role=button row(s) still wrap a real button`);
        const bookmark = page.locator('button[aria-label*="ookmark"]').first();
        await bookmark.waitFor({ timeout: 60_000 });
        const before = await bookmark.getAttribute("aria-label");
        await bookmark.focus();
        await page.keyboard.press("Space");
        await page.waitForTimeout(800);
        if (page.url().includes("article=")) {
          throw new Error(`Space on "${before}" opened the article (${page.url()}) instead of bookmarking`);
        }
        const after = await page.evaluate(() => {
          const b = [...document.querySelectorAll("button[aria-label]")].find((x) =>
            /bookmark/i.test(x.getAttribute("aria-label") || ""),
          );
          return b?.getAttribute("aria-label") ?? null;
        });
        if (after === before) throw new Error(`bookmark label never changed ("${before}")`);
        return `"${before}" -> "${after}", still on the library list`;
      },
    },
    {
      name: "admin reaches the panel from the profile menu, with no shield in the chrome",
      covers: ["/"],
      route: "/",
      role: "admin",
      async run({ page, visit }) {
        await visit(page, "/", { timeout: 180_000 });
        await assertNoAdminChrome(page);
        const { avatar, menu } = await openProfileMenu(page);
        const entry = menu.getByRole("menuitem", { name: "Admin panel" });
        await entry.waitFor({ timeout: 15_000 });
        // Keyboard reaches it like every other entry: reopen, typeahead, Enter.
        await page.keyboard.press("Escape");
        await avatar.focus();
        await page.keyboard.press("Enter");
        await page.getByRole("menu").first().waitFor({ timeout: 15_000 });
        await page.keyboard.press("a");
        await page.waitForFunction(
          () => /Admin panel/.test(document.activeElement?.textContent ?? ""),
          null,
          { timeout: 15_000 },
        );
        await page.keyboard.press("Enter");
        await page.waitForURL((u) => /^\/admin\/?$/.test(u.pathname), { timeout: 60_000 });
        return "no chrome shield; menu entry focused by typeahead and Enter landed on /admin";
      },
    },
    {
      name: "a student never sees the admin entry (mobile)",
      covers: ["/"],
      route: "/",
      role: "student",
      viewport: { width: 390, height: 844 },
      overrides: {
        // The real Worker refuses a student at the admin namespace gate.
        "/admin/me": (route) => route.fulfill({
          status: 403,
          contentType: "application/json",
          body: JSON.stringify({ error: "Forbidden" }),
        }),
      },
      async run({ page, visit }) {
        await visit(page, "/", { timeout: 180_000 });
        await assertNoAdminChrome(page);
        const { menu } = await openProfileMenu(page);
        if (!(await menu.getByRole("menuitem").count())) {
          throw new Error("the profile menu opened with no items");
        }
        // Give the lazy capability probe its chance to answer before
        // asserting the entry is absent.
        await page.waitForTimeout(1_500);
        if (await menu.getByRole("menuitem", { name: "Admin panel" }).count()) {
          throw new Error("a student was offered the admin panel entry");
        }
        return "student menu carries no admin entry after the probe answers 403";
      },
    },
    {
      name: "a scoped staff-grant holder sees the admin entry in the profile menu",
      covers: ["/"],
      route: "/",
      role: "student",
      overrides: {
        // A batch_admin / cohort content_admin may carry the student role;
        // the capability the Worker computes from live grants is the truth.
        "/admin/me": (route, url, world) => route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            user: world.sessionFor("student").user,
            capabilities: { manageContent: true },
          }),
        }),
      },
      async run({ page, visit }) {
        await visit(page, "/", { timeout: 180_000 });
        await assertNoAdminChrome(page);
        const { menu } = await openProfileMenu(page);
        await menu.getByRole("menuitem", { name: "Admin panel" }).waitFor({ timeout: 15_000 });
        return "scoped grant holder offered the entry once the probe answers";
      },
    },
    {
      name: "a content admin sees the admin entry in Arabic",
      covers: ["/"],
      route: "/",
      role: "content_admin",
      viewport: { width: 820, height: 1180 },
      async run({ page, visit }) {
        await page.context().addInitScript(() => {
          try {
            localStorage.setItem("osler-ui-lang", "ar");
          } catch {}
        });
        await visit(page, "/", { timeout: 180_000 });
        await assertNoAdminChrome(page);
        const { menu } = await openProfileMenu(page, /الملف الشخصي/);
        await menu.getByRole("menuitem", { name: "لوحة الإدارة" }).waitFor({ timeout: 15_000 });
        return "content admin offered لوحة الإدارة in the profile menu at iPad width";
      },
    },
  ],
};
