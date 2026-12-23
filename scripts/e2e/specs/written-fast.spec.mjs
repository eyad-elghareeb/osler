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
 * The default mode is decisions, and a Decisions model the account cannot
 * use (404) falls back to the text model in fast mode - so the stub answers
 * the decisions call with that 404 and the generateContent call with the fast
 * JSON. Answering both with the fast JSON is what broke this flow: the
 * decisions parser rightly refused a payload with no answers, the failure
 * was not "unavailable", and the student got the manual card instead.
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
          // Both calls share the proxy URL; the endpoint in the body tells
          // them apart. Decisions is the default mode, so it is asked first:
          // answer it the way an account without the model is answered (404,
          // "unavailable"), which is the one failure that falls back to the
          // text model in fast mode - the card this flow exists to prove.
          let endpoint = "";
          try {
            endpoint = JSON.parse(route.request().postData() || "{}").endpoint ?? "";
          } catch {
            /* an unparseable body is answered as the text call below */
          }
          if (endpoint === "decisions") {
            await route.fulfill({
              status: 404,
              json: { error: { message: "models/gemini-decision-2 is not found for API version v1beta" } },
            });
            return;
          }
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

        // The fallback is the MANUAL card, which draws under its own slot - the
        // verdict-rubric slot belongs to the AI card. Waiting for only the AI
        // slot is how this flow reported "the card was never drawn" against a
        // card that was on screen under the other name.
        const card = page.locator('[data-slot="written-verdict-rubric"], [data-slot="written-rubric"]').first();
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
    {
      name: "a grading call that fails says why, instead of showing a mark as if it were graded",
      covers: ["/qbank"],
      role: "student",
      async run({ page }) {
        // The failure this exists for: the grading call throws, the card falls
        // back to a rubric-derived mark, and without a word on screen the
        // student reads that mark as the grader's verdict. A wrong model name
        // or a revoked key looks exactly like that at the surface.
        let asked = 0;
        await page.route("**/v1/account/gemini/proxy*", async (route) => {
          asked++;
          await route.fulfill({
            status: 404,
            json: { error: { message: "models/gemini-9.9-nope is not found for API version v1beta" } },
          });
        });

        const editor = await openPack(page);
        await editor.click();
        await page.keyboard.type(
          "Reduced ejection fraction: neurohormonal activation drives remodelling, and ACE inhibitors, beta blockers and MRAs each improve survival.",
        );

        const grade = page.getByRole("button", { name: /^\s*(grade with ai|صحح بالذكاء)\s*$/i }).first();
        await grade.waitFor({ timeout: 30_000 });
        await grade.click();

        if (asked === 0) {
          throw new Error("the stubbed proxy was never called, so this flow never reached the failure it claims to test");
        }

        // The failure has to be said out loud, with the transport's own reason:
        // that is the difference between "the grader said 0" and "the grader
        // never answered".
        const told = await page
          .getByText(/AI grading failed/i)
          .first()
          .waitFor({ timeout: 20_000 })
          .then(() => true)
          .catch(() => false);
        const body = (await page.locator("body").innerText()).replace(/\s+/g, " ");
        if (!told) {
          throw new Error(`a failed grading call said nothing on screen. The page reads: ${body.slice(0, 300)}`);
        }
        if (!/not found|is not found|404/i.test(body)) {
          throw new Error(`the failure message does not carry the reason the call failed, so a bad model and a bad key would read the same: ${body.slice(0, 300)}`);
        }

        // And the card still explains what the rubric below is for.
        if (!/AI grading was unavailable|self-grade|marking it yourself/i.test(body)) {
          throw new Error(`the card does not explain that the rubric below is for self-grading: ${body.slice(0, 300)}`);
        }

        // The button is not left spinning: a spinner that stops with no message
        // is the other half of this defect.
        const stuck = await page
          .getByRole("button", { name: /^\s*(grading|جارٍ)\s*$/i })
          .count();
        if (stuck > 0) {
          throw new Error("the grade button is still in its grading state after the call failed");
        }

        const shots = [await shot(page, "written-fast-failed-1280")];
        return `a 404 from the grading endpoint produced an on-screen failure naming the reason, the self-grading line on the card, and no button left spinning (${shots.join(", ")})`;
      },
    },
  ],
};
