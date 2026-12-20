/**
 * Settings: the choices that have to outlive the tab.
 *
 * The hub is section-addressed (`/settings?section=<id>`), not a tab strip, so
 * every flow names the section it is about. The section list below is the one
 * `components/osler/settings/index.tsx` declares; a section added there without
 * being added here shows up as a route nobody walked, which is the point.
 *
 * A theme or language that resets on reload is the most common way a settings
 * screen is wrong while looking right, so both flows reload and check again.
 */
import { BASE } from "../lib/harness.mjs";

const SECTIONS = [
  "account",
  "sessions",
  "appearance",
  "language",
  "ai",
  "aiKeys",
  "agents",
  "flashcards",
  "shortcuts",
  "downloads",
  "sync",
  "native",
  "privacy",
  "support",
  "backup",
  "about",
  "danger",
];

const hasDark = (page) => page.evaluate(() => document.documentElement.classList.contains("dark"));
const dir = (page) => page.evaluate(() => document.documentElement.getAttribute("dir") ?? "");

async function openSection(page, section) {
  await page.goto(`${BASE}/settings/?section=${section}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
  await page.waitForTimeout(600);
}

export const settingsSpec = {
  name: "settings",
  role: "student",
  flows: [
    {
      name: "the dark theme is applied and survives a reload",
      covers: ["/settings"],
      route: "/settings",
      async run({ page }) {
        await openSection(page, "appearance");
        const dark = page.getByRole("radio", { name: /^dark$/i }).first();
        const darkButton = page.getByRole("button", { name: /^dark$/i }).first();
        const target = (await dark.count()) ? dark : darkButton;
        if (!(await target.count())) throw new Error("the appearance section has no dark theme control");
        await target.click();
        await page.waitForTimeout(600);
        if (!(await hasDark(page))) throw new Error("dark was chosen and the page is still light");
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.waitForTimeout(1_200);
        if (!(await hasDark(page))) throw new Error("dark did not survive a reload");
        const light = page.getByRole("radio", { name: /^light$/i }).first();
        const lightButton = page.getByRole("button", { name: /^light$/i }).first();
        const back = (await light.count()) ? light : lightButton;
        if (await back.count()) await back.click();
        return "dark applied and persisted";
      },
    },
    {
      name: "Arabic switches the app to RTL and stays that way",
      covers: ["/settings"],
      route: "/settings",
      async run({ page }) {
        await openSection(page, "language");
        const arabic = page.getByRole("button", { name: /العربية|arabic/i }).first();
        const select = page.locator("select").first();
        if (await arabic.count()) {
          await arabic.click();
          const option = page.getByRole("menuitem", { name: /العربية/i }).first();
          if (await option.count()) await option.click();
        } else if (await select.count()) {
          await select.selectOption({ label: "العربية" });
        } else {
          throw new Error("the language section has no interface language control");
        }
        await page.waitForTimeout(1_000);
        if ((await dir(page)) !== "rtl") throw new Error(`the page is still ${(await dir(page)) || "ltr"} after choosing Arabic`);
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.waitForTimeout(1_500);
        if ((await dir(page)) !== "rtl") throw new Error("Arabic did not survive a reload");
        return "RTL applied and persisted";
      },
    },
    {
      name: "every settings section renders",
      covers: ["/settings"],
      route: "/settings",
      async run({ page, hardErrors }) {
        const walked = [];
        for (const section of SECTIONS) {
          await openSection(page, section);
          const text = (await page.locator("body").innerText()).replace(/\s+/g, " ").trim();
          if (text.length < 60) throw new Error(`/settings?section=${section} rendered almost nothing (${text.length} chars)`);
          if (/application error|unhandled runtime error/i.test(text)) throw new Error(`/settings?section=${section} crashed`);
          walked.push(section);
        }
        const hard = hardErrors();
        if (hard.length) throw new Error(`console errors while walking settings: ${hard.slice(0, 2).join(" | ")}`);
        return `${walked.length} sections rendered`;
      },
    },
  ],
};
