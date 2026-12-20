/**
 * Settings: the choices that have to outlive the tab.
 *
 * A theme or language that resets on reload is the most common way a settings
 * screen is wrong while looking right, so every flow here reloads and checks
 * the choice again. The language flow also proves the app comes back in RTL,
 * which is a layout change no English-only test can see.
 */
import { BASE } from "../lib/harness.mjs";

async function openSettings(page) {
  await page.goto(`${BASE}/settings/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
  await page.getByText(/settings/i).first().waitFor({ timeout: 60_000 });
}

const html = (page, prop) => page.evaluate((p) => document.documentElement.getAttribute(p) ?? "", prop);
const hasDark = (page) => page.evaluate(() => document.documentElement.classList.contains("dark"));

export const settingsSpec = {
  name: "settings",
  role: "student",
  flows: [
    {
      name: "the dark theme is applied and survives a reload",
      covers: ["/settings"],
      route: "/settings",
      async run({ page }) {
        await openSettings(page);
        const dark = page.getByRole("radio", { name: /^dark$/i }).first();
        const darkButton = page.getByRole("button", { name: /^dark$/i }).first();
        const target = (await dark.count()) ? dark : darkButton;
        if (!(await target.count())) throw new Error("settings has no dark theme control");
        await target.click();
        await page.waitForTimeout(600);
        if (!(await hasDark(page))) throw new Error("dark was chosen and the page is still light");
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.waitForTimeout(1_200);
        if (!(await hasDark(page))) throw new Error("dark did not survive a reload");
        // Put it back so the rest of the run sees the default theme.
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
        await openSettings(page);
        const select = page.locator("select").filter({ hasText: /العربية|English/i }).first();
        if (await select.count()) {
          await select.selectOption({ label: "العربية" });
        } else {
          const arabic = page.getByRole("button", { name: /العربية|arabic/i }).first();
          if (!(await arabic.count())) throw new Error("settings has no interface language control");
          await arabic.click();
          const option = page.getByRole("menuitem", { name: /العربية/i }).first();
          if (await option.count()) await option.click();
        }
        await page.waitForTimeout(1_000);
        const dir = await html(page, "dir");
        if (dir !== "rtl") throw new Error(`the page is still ${dir || "ltr"} after choosing Arabic`);
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.waitForTimeout(1_500);
        const afterReload = await html(page, "dir");
        if (afterReload !== "rtl") throw new Error(`Arabic did not survive a reload (dir=${afterReload || "ltr"})`);
        // Back to English for the rest of the run, through the same control.
        const english = page.getByRole("button", { name: /^english$|^الإنجليزية$|english/i }).first();
        if (await english.count()) {
          await english.click();
          await page.waitForTimeout(800);
        }
        return "RTL applied and persisted";
      },
    },
    {
      name: "every settings section opens without an error",
      covers: ["/settings"],
      route: "/settings",
      async run({ page, hardErrors }) {
        await openSettings(page);
        const sections = page.getByRole("tab");
        const count = await sections.count();
        if (!count) throw new Error("settings shows no sections");
        const opened = [];
        for (let i = 0; i < count; i++) {
          const tab = sections.nth(i);
          const label = (await tab.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
          await tab.click().catch(() => {});
          await page.waitForTimeout(350);
          opened.push(label || `tab ${i}`);
        }
        const hard = hardErrors();
        if (hard.length) throw new Error(`console errors while walking settings: ${hard.slice(0, 2).join(" | ")}`);
        return `${count} section(s): ${opened.slice(0, 6).join(", ")}`;
      },
    },
  ],
};
