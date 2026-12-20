/**
 * The student's own surfaces: the numbers about them, and the things they
 * saved.
 *
 * The failure worth catching on these screens is never "it did not render". It
 * is a number that is plausible and wrong, or a save that says it worked and
 * left nothing behind. So each flow asserts the stored record or the value
 * derived from it, not the toast.
 */
import { BASE } from "../lib/harness.mjs";
import { CONTENT_FIXTURE, seedContent } from "../lib/fixtures.mjs";

const text = async (page) => (await page.locator("body").innerText()).replace(/\s+/g, " ");

export const accountSpec = {
  name: "account",
  role: "student",
  flows: [
    {
      name: "the profile counts the attempts that actually exist",
      covers: ["/profile"],
      route: "/profile",
      async run({ page }) {
        // The fixture seeds exactly one attempt, and it is wrong on purpose.
        // The profile derives its totals from the same progress store, so the
        // numbers it shows are checkable rather than merely plausible.
        await page.goto(`${BASE}/profile/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        await seedContent(page);
        await page.goto(`${BASE}/profile/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        const deadline = Date.now() + 20_000;
        let body = "";
        while (Date.now() < deadline) {
          body = await text(page);
          if (/questions answered/i.test(body)) break;
          await page.waitForTimeout(400);
        }
        if (!/1 questions? answered/i.test(body)) {
          const shown = body.match(/(\d+)\s+questions? answered/i);
          throw new Error(
            `the profile reports "${shown ? shown[0] : "no count at all"}" for the one seeded attempt (${CONTENT_FIXTURE.packUid}:${CONTENT_FIXTURE.qid})`,
          );
        }
        // Wrong, not right: the seeded answer was incorrect, so a profile
        // that shows it as correct is reading a different field.
        if (!/\bWrong\b/.test(body)) throw new Error(`the profile shows no wrong count: ${body.slice(0, 240)}`);
        return "one attempt, shown as one answered and wrong";
      },
    },
    {
      name: "bookmarking an article writes the record and survives a reload",
      covers: ["/library"],
      route: "/library",
      async run({ page }) {
        const ARTICLE = "cardiology/ischemic-syndrome/acute-coronary-syndrome.md";
        const KEY = "osler-article-bookmarks";
        // A bookmark that says saved and left nothing behind is the failure
        // this screen has, so the assertion is on the stored record - the
        // live entry, then the tombstone - and the button label is only the
        // second half of it.
        await page.goto(`${BASE}/library/?article=${encodeURIComponent(ARTICLE)}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        const heading = page.locator("h1").first();
        await heading.waitFor({ timeout: 60_000 });
        const title = (await heading.innerText()).trim();
        if (!/Acute Coronary/i.test(title)) {
          throw new Error(`the library did not open the requested article, it showed "${title}"`);
        }

        const stored = () => page.evaluate((k) => JSON.parse(localStorage.getItem(k) || "{}"), KEY);
        const before = await stored();
        if (before[ARTICLE] && (before[ARTICLE].a ?? 0) > (before[ARTICLE].d ?? 0)) {
          // Start from a known state: an already-bookmarked article would make
          // the write below indistinguishable from the state it started in.
          await page.getByRole("button", { name: /remove bookmark/i }).first().click();
          await page.waitForTimeout(400);
        }

        await page.getByRole("button", { name: /^bookmark article$/i }).first().click();
        await page.waitForTimeout(500);
        const afterAdd = await stored();
        const entry = afterAdd[ARTICLE];
        if (!entry || !((entry.a ?? 0) > (entry.d ?? 0))) {
          throw new Error(`bookmarking stored nothing live for ${ARTICLE}: ${JSON.stringify(afterAdd).slice(0, 200)}`);
        }

        await page.reload({ waitUntil: "domcontentloaded" });
        await page.waitForTimeout(1_500);
        const remove = page.getByRole("button", { name: /remove bookmark/i }).first();
        if (!(await remove.count())) throw new Error("the bookmark did not survive a reload: the button still offers to bookmark");
        await remove.click();
        await page.waitForTimeout(500);
        const afterRemove = await stored();
        const tomb = afterRemove[ARTICLE];
        if (!tomb || !(tomb.d >= tomb.a)) {
          throw new Error(`removing the bookmark left no tombstone for ${ARTICLE}: ${JSON.stringify(afterRemove).slice(0, 200)}`);
        }
        return `bookmarked "${title}" (a=${entry.a}), survived a reload, removed with a tombstone (a=${tomb.a}, d=${tomb.d})`;
      },
    },
    {
      name: "the videos hub lists the shipped videos and opens one with its own chapters",
      covers: ["/videos"],
      route: "/videos",
      async run({ page }) {
        // The shipped videos are YouTube-sourced, so nothing can play in this
        // harness and a flow that claimed playback would be measuring an
        // iframe with no network. What is real: the listing, the opened
        // video's own metadata, and the chapters it ships with.
        await page.goto(`${BASE}/videos/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        const deadline = Date.now() + 25_000;
        let body = "";
        while (Date.now() < deadline) {
          body = await text(page);
          if (/ECG Interpretation|Heart Failure|All Videos/i.test(body)) break;
          await page.waitForTimeout(500);
        }
        if (!/ECG Interpretation/i.test(body)) {
          throw new Error(`the videos hub does not list the shipped ECG video: ${body.slice(0, 240)}`);
        }
        await page.goto(`${BASE}/videos/?video=ecg-basic-interpretation`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        await page.waitForTimeout(2_000);
        const opened = await text(page);
        if (!/ECG Interpretation/i.test(opened)) {
          throw new Error(`opening the ECG video showed a different video: ${opened.slice(0, 240)}`);
        }
        // A chapter title from the shipped JSON: proof the page read the real
        // record rather than rendering the id it was given.
        if (!/\bAxis\b/.test(opened) || !/Rhythm/i.test(opened)) {
          throw new Error(`the opened video does not show its shipped chapters: ${opened.slice(0, 300)}`);
        }
        return "hub lists the shipped videos, ?video= opens the right one with its chapters";
      },
    },
  ],
};
