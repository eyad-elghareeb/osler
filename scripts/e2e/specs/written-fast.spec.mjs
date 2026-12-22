/**
 * The fast written card: the decision, and nothing to read.
 *
 * Fast grading asks the model for a score and one met / not-met per rubric
 * criterion, with no prose at all - the prose is most of the output, so this is
 * where the saving lives. This flow stubs the grading response (the app's
 * browser-side Gemini call goes through the Worker proxy at
 * /v1/account/gemini/proxy for a signed-in user, which the harness's session
 * provides) and asserts what the student then sees:
 *
 *  - the score the model returned, and the verdict derived from it;
 *  - exactly one row per decision the model made - not one per rubric line,
 *    because the card must show what the model decided and nothing else;
 *  - NO prose block: no strengths, no gaps, no feedback sentence, not even the
 *    full mode's fallback line.
 *
 * The default mode is fast, so this is also the proof that a student who never
 * touches a setting gets the fast card.
 */
import { BASE, shot } from "../lib/harness.mjs";

const PACK = "written-clinical-written";
const SCORE = 75;
// Two decisions, and the question's own rubric has more than two lines: a card
// that filled the rest in would be inventing verdicts.
const DECISIONS = [
  { index: 0, met: true },
  { index: 1, met: false },
];

async function openPack(page) {
  await page.goto(`${BASE}/qbank/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
  await page.evaluate(async () => {
    const dbs = (await indexedDB.databases?.()) ?? [];
    for (const { name } of dbs) {
      if (!name) continue;
      await new Promise((resolve) => {
        const req = indexedDB.open(name);
        req.onsuccess = () => {
          const db = req.result;
          try {
            if (db.objectStoreNames.contains("sessions")) {
              db.transaction("sessions", "readwrite").objectStore("sessions").delete("session:__active__");
            }
          } catch {
            /* a store this flow does not own */
          }
          db.close();
          resolve(true);
        };
        req.onerror = () => resolve(false);
      });
    }
  });
  await page.goto(`${BASE}/qbank/?uid=${PACK}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
  const start = page.getByRole("button", { name: /^\s*(start quiz|start session|start|ابدأ)\s*$/i }).first();
  await start.waitFor({ timeout: 90_000 });
  await start.click();
  const confirm = page.getByRole("button", { name: /^\s*(start quiz|start session|start|ابدأ)\s*$/i }).first();
  if (await confirm.count()) await confirm.click().catch(() => {});
  const editor = page.locator('.ProseMirror[contenteditable="true"], [contenteditable="true"]').first();
  await editor.waitFor({ state: "visible", timeout: 60_000 });
  return editor;
}

export const writtenFastSpec = {
  name: "written fast grading",
  role: "student",
  flows: [
    {
      name: "a fast verdict shows the score and the decisions, and no prose",
      covers: ["/qbank"],
      role: "student",
      async run({ page }) {
        // The proxy answers with a Gemini-shaped payload whose text is the fast
        // JSON. Anything the card shows after this came from that reply.
        let asked = 0;
        await page.route("**/v1/account/gemini/proxy*", async (route) => {
          asked++;
          await route.fulfill({
            json: {
              candidates: [
                {
                  content: {
                    parts: [{ text: JSON.stringify({ score: SCORE, rubric: DECISIONS }) }],
                  },
                },
              ],
            },
          });
        });

        const editor = await openPack(page);
        await editor.click();
        await page.keyboard.type(
          "Heart failure with reduced ejection fraction is driven by neurohormonal activation, so ACE inhibitors, beta blockers and mineralocorticoid antagonists improve survival.",
        );

        const grade = page.getByRole("button", { name: /^\s*(grade with ai|صحح بالذكاء)\s*$/i }).first();
        await grade.waitFor({ timeout: 30_000 });
        await grade.click();

        const card = page.locator('[data-slot="written-verdict-rubric"]').first();
        await card.waitFor({ timeout: 60_000 });

        if (asked === 0) {
          throw new Error("no grading request was made at all - the stubbed proxy was never called, so this flow proved nothing about the card");
        }

        // The score is drawn by a count-up animation, so the number the card
        // will settle on is not there on the frame the card appears. Wait for it
        // rather than reading the first frame and calling the card wrong.
        const settled = await page
          .waitForFunction(
            (score) => new RegExp(`\\b${score}\\b`).test(document.body.innerText),
            SCORE,
            { timeout: 10_000 },
          )
          .then(() => true)
          .catch(() => false);
        const body = (await page.locator("body").innerText()).replace(/\s+/g, " ");
        const cardText = (await card.innerText()).replace(/\s+/g, " ").slice(0, 300);

        // The score the model returned, and the verdict derived from it (75 is
        // over the passing percentage, so the card says Passed).
        if (!settled || !new RegExp(`\\b${SCORE}\\b`).test(body)) {
          throw new Error(`the card does not show the score ${SCORE} the model returned. The card says: ${cardText}`);
        }
        if (!/Passed|ناجح/i.test(body)) {
          throw new Error(`a score of ${SCORE} is over the passing percentage and the card does not say Passed: ${body.slice(0, 300)}`);
        }

        // Exactly the decisions the model made: two rows, not one per rubric
        // line, and nothing filled in for the rest.
        const rows = await card.locator("div.flex.items-start").count();
        if (rows !== DECISIONS.length) {
          const shown = await card.innerText();
          throw new Error(
            `the card shows ${rows} criterion row(s) for ${DECISIONS.length} decision(s) the model returned - it has to show what was decided and nothing else. Rows: ${shown.replace(/\s+/g, " ").slice(0, 200)}`,
          );
        }

        // No prose block at all - not empty boxes, not the fallback sentence.
        const prose = await page.locator('[data-slot="written-prose"]').count();
        if (prose > 0) {
          throw new Error(`the fast card drew ${prose} prose block(s); fast grading has no strengths, gaps or feedback to show`);
        }
        if (/Review the model answer and adjust your final mark/i.test(body)) {
          throw new Error("the fast card printed the full mode's fallback feedback sentence");
        }

        const shots = [];
        for (const [label, size] of [
          ["written-fast-1280", { width: 1280, height: 900 }],
          ["written-fast-820", { width: 820, height: 1180 }],
        ]) {
          await page.setViewportSize(size);
          await page.waitForTimeout(300);
          shots.push(await shot(page, label));
        }

        return `one stubbed fast reply (score ${SCORE}, ${DECISIONS.length} decisions) produced a card showing ${SCORE} and Passed with ${rows} criterion rows and no prose block (${shots.join(", ")})`;
      },
    },
  ],
};
