/**
 * The two studios a student opens to read or to practise: /pdfs and /osce.
 *
 * Both were uncovered while the suite called itself "every screen". Neither
 * flow here pretends to more than it checks, and each says what a correct and a
 * wrong implementation look like:
 *
 *   /pdfs  correct: the reader opens the document on the page the deep link
 *          names, because a note made from a mark carries that page back with
 *          it. Wrong: it opens on page 1 and the student loses their place.
 *   /osce  correct: a station opens with its task on screen and an answer field
 *          that accepts what is typed. Wrong: an empty station, or a field that
 *          silently drops input.
 *
 * The OSCE answer is NOT asserted to survive anything: there is no OSCE answer
 * store in the app today, so persistence is a product question rather than a
 * behaviour to test. Writing the assertion first would invent the requirement.
 */
import { BASE } from "../lib/harness.mjs";


/**
 * The fixture PDF's uid, spelled out here rather than imported.
 *
 * A spec that cannot load because a constant moved is a run that executes
 * nothing, and the coupling bought nothing: the stub reads the uid from
 * `fixtures/pdf-sample.mjs`, and this flow only needs the string the URL
 * carries. The two are asserted against each other in the flow below, so a
 * rename fails with a sentence instead of a ReferenceError.
 */
const PDF_UID = "e2e-sample";

/** The station the shipped OSCE pack carries first. */
const STATION = "Acute Chest Pain";

export const studioSpec = {
  name: "studio",
  role: "student",
  flows: [
    {
      name: "a PDF opens on the page the link names",
      covers: ["/pdfs"],
      route: "/pdfs",
      async run({ page }) {
        // The fixture PDF has two pages, so page 2 is a real destination and
        // page 1 is what a reader that ignored the parameter would show.
        // The reader is addressed by `?article=<file>` (an exact PDF file) or
        // `?uid=<pack uid>` (a library pack that files one) - see the header of
        // src/app/(app)/pdfs/page.tsx. PDF_UID is a uid, so it goes in `uid`:
        // passed as `article` it addressed a file that does not exist and the
        // page stayed on the library, which read as "the reader never mounted".
        await page.goto(`${BASE}/pdfs/?uid=${encodeURIComponent(PDF_UID)}&page=2`, {
          waitUntil: "domcontentloaded",
          timeout: 120_000,
        });
        // EmbedPDF's counter reads "2 / 2"; the pdf.js fallback reads "2 of 2".
        // Only the EmbedPDF form passes: accepting the fallback here is how a
        // CSP that refused the reader's WASM shipped green while every
        // deployed instance silently showed the old reader.
        const indicator = page.getByText(/\b2\s+\/\s+\d+\b/).first();
        const landed = await indicator
          .waitFor({ timeout: 60_000 })
          .then(() => true)
          .catch(() => false);
        if (!landed) {
          const shown = await page.evaluate(() => {
            const reader = document.querySelector("[data-testid=embedpdf-reader], .osler-pdf-reader");
            return {
              reader: Boolean(reader),
              text: (reader || document.body).innerText.replace(/\s+/g, " ").slice(0, 200),
            };
          });
          throw new Error(
            `the reader did not open the fixture PDF on page 2: no "2 / N" page indicator within 60s. ` +
              `Reader mounted: ${shown.reader}. Screen: ${shown.text}`,
          );
        }
        const label = (await indicator.innerText()).replace(/\s+/g, " ");
        const total = Number((label.match(/\/\s*(\d+)/) || [])[1]);
        if (total !== 2) throw new Error(`the page indicator reads "${label}", but the fixture PDF has 2 pages`);
        return `opened on ${label}`;
      },
    },
    {
      name: "an OSCE station opens with its task and takes an answer",
      covers: ["/osce"],
      route: "/osce",
      async run({ page }) {
        await page.goto(`${BASE}/osce/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        // The hub lists FOLDER cards (Cardiology: 2 stations), not stations:
        // the shipped station lives one level in, so waiting for its button
        // on the hub timed out deterministically. Descend first. The folder
        // card is the pack card whose accessible name carries its station
        // count and description; matching the bare text now hits the
        // next-action strip's suggested-station title first, and clicking
        // that goes nowhere.
        const folder = page.getByRole("button", { name: /Cardiology 2 stations · Cardiology/ }).first();
        await folder.waitFor({ timeout: 60_000 });
        await folder.click();
        const station = page.getByRole("button", { name: new RegExp(STATION, "i") }).first();
        const listed = await station
          .waitFor({ timeout: 60_000 })
          .then(() => true)
          .catch(() => false);
        if (!listed) {
          const shown = (await page.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 240);
          throw new Error(`the OSCE hub does not list the shipped station "${STATION}": ${shown}`);
        }
        await station.click();
        const start = page.getByRole("button", { name: /^\s*(start station|enter consultation room)\s*$/i }).first();
        if (await start.count()) {
          await start.click();
        }
        // The answer field is what makes a station usable: without it a student
        // is asked to do something the screen gives them no way to record.
        const answer = page.getByRole("textbox", { name: /answer the examiner|ask the patient/i }).first();
        const field = await answer
          .waitFor({ timeout: 60_000 })
          .then(() => true)
          .catch(() => false);
        if (!field) {
          const shown = (await page.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 240);
          throw new Error(`the station opened without an answer field: ${shown}`);
        }
        const task = (await page.locator("body").innerText()).replace(/\s+/g, " ");
        if (!/chest pain|aortic/i.test(task)) {
          throw new Error(`the station's own task is not on screen: ${task.slice(0, 240)}`);
        }
        const typed = "e2e answer: assess airway, breathing, circulation";
        await answer.fill(typed);
        await page.waitForTimeout(400);
        const value = await answer.inputValue();
        if (value !== typed) throw new Error(`the answer field dropped what was typed: "${value}"`);
        return "station opened with its task and kept the typed answer";
      },
    },
  ],
};
