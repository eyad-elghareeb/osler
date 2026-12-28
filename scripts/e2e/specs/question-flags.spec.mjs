/**
 * Suspicious-question flags: the workflow an admin actually runs.
 *
 * The stubbed world (lib/world.mjs) answers /v1/admin/question-flags
 * with a tutor flag, a confirmed exam flag and a hidden false
 * positive, and remembers writes. These flows prove the panel renders
 * the stats, that hiding a flag as a false positive removes it from
 * the review list and lands it in the hidden tab, and that the hidden
 * tab can reopen it — in English and in Arabic RTL.
 */

function seedLang(page, lang) {
  return page.context().addInitScript(([value]) => {
    try {
      localStorage.setItem("osler-ui-lang", value);
    } catch {}
  }, [lang]);
}

export const questionFlagsSpec = {
  name: "question-flags",
  role: "admin",
  flows: [
    {
      name: "flagged questions list with stats; false positive hides permanently",
      covers: ["/admin/question-flags"],
      route: "/admin/question-flags",
      async run({ page, visit, waitForText, hardErrors }) {
        await seedLang(page, "en");
        const status = await visit(page, "/admin/question-flags", { timeout: 180_000 });
        if (status >= 400) throw new Error(`HTTP ${status} on /admin/question-flags`);
        await waitForText(page, /Acid-base disorders/);
        await waitForText(page, /Question q-12/);
        await waitForText(page, /High suspicion/);
        // Settings carry Eyad's defaults.
        const threshold = page.locator('input[type="number"]').first();
        if ((await threshold.inputValue()) !== "10") {
          throw new Error(`threshold draft is ${await threshold.inputValue()}, expected 10`);
        }
        // Hide the tutor flag as a false positive: it leaves Needs
        // review and appears under Hidden with a reopen action.
        await page.getByRole("button", { name: /False positive/ }).first().click();
        await page.waitForFunction(
          () => !document.body.innerText.includes("Question q-12"),
          null,
          { timeout: 30_000 },
        );
        await page.getByRole("tab", { name: /Hidden/ }).click();
        await waitForText(page, /Question q-12/);
        await waitForText(page, /stay hidden permanently/);
        const hard = hardErrors();
        if (hard.length) throw new Error(`console errors: ${hard.slice(0, 3).join(" | ")}`);
        return "stats rendered; false positive moved to the hidden tab";
      },
    },
    {
      name: "hidden false positives reopen manually (ar, RTL)",
      covers: ["/admin/question-flags"],
      route: "/admin/question-flags",
      async run({ page, visit, waitForText, hardErrors }) {
        await seedLang(page, "ar");
        const status = await visit(page, "/admin/question-flags", { timeout: 180_000 });
        if (status >= 400) throw new Error(`HTTP ${status} on /admin/question-flags`);
        await waitForText(page, /Acid-base disorders/);
        const dir = await page.evaluate(() => document.documentElement.dir);
        if (dir !== "rtl") throw new Error(`dir is ${dir}, expected rtl`);
        await page.getByRole("tab", { name: /المخفي/ }).click();
        await waitForText(page, /q-40/);
        await page.getByRole("button", { name: /إعادة فتح/ }).first().click();
        await page.waitForFunction(
          () => !document.body.innerText.includes("q-40"),
          null,
          { timeout: 30_000 },
        );
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        if (overflow > 2) throw new Error(`question flags overflow horizontally by ${overflow}px (ar)`);
        const hard = hardErrors();
        if (hard.length) throw new Error(`console errors: ${hard.slice(0, 3).join(" | ")}`);
        return "ar/rtl; hidden flag reopened by hand";
      },
    },
  ],
};
