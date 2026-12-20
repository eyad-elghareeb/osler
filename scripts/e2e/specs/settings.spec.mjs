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

/**
 * Find a control by its text, and say what WAS there when it is missing.
 *
 * "the appearance section has no dark theme control" is a dead end: it does not
 * say whether the section rendered at all, or rendered something the locator
 * did not recognise. The failure now lists the controls the section does show,
 * which is the difference between one more guess and a fix.
 */
async function controlByText(page, pattern, what) {
  const candidates = [
    page.getByRole("radio", { name: pattern }).first(),
    page.getByRole("button", { name: pattern }).first(),
    page.getByRole("switch", { name: pattern }).first(),
    page.getByRole("option", { name: pattern }).first(),
    page.getByText(pattern).first(),
  ];
  for (const candidate of candidates) {
    if (await candidate.count()) return candidate;
  }
  const shown = await page.evaluate(() =>
    [...document.querySelectorAll('button,[role="radio"],[role="switch"],[role="option"],label,select')]
      .filter((el) => {
        const b = el.getBoundingClientRect();
        return b.width > 0 && b.height > 0;
      })
      .map((el) => (el.getAttribute("aria-label") || el.textContent || el.tagName).replace(/\s+/g, " ").trim().slice(0, 40))
      .filter(Boolean)
      .slice(0, 25),
  );
  throw new Error(`${what} is not in the section; it shows: ${shown.join(" | ") || "(no controls at all)"}`);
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
        const target = await controlByText(page, /^dark\b/i, "a dark theme control");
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
        // The control is a radio-card button whose label is the language's own
        // name, so the search is for the text rather than for a role, and a
        // miss now lists what the section does show.
        const arabic = await controlByText(page, /العربية|arabic/i, "an interface language control");
        await arabic.click();
        const option = page.getByRole("menuitem", { name: /العربية/i }).first();
        if (await option.count()) await option.click();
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
          // Give the section its own data before judging what it rendered. The
          // account section reads /v1/auth/me and paints a skeleton until it
          // answers, so reading the text immediately measures the network, not
          // the section - and reports "rendered almost nothing" for a screen
          // that was about to render. The assertion below is unchanged.
          let text = "";
          const deadline = Date.now() + 15_000;
          while (Date.now() < deadline) {
            text = (await page.locator("body").innerText()).replace(/\s+/g, " ").trim();
            if (text.length >= 60) break;
            await page.waitForTimeout(250);
          }
          if (text.length < 60) throw new Error(`/settings?section=${section} rendered almost nothing (${text.length} chars) after 15s`);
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
