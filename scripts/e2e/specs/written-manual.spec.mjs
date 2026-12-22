/**
 * A rubric-marked written answer is marked by its rubric, not by "there is text".
 *
 * The card used to say "Passed" for any answer with something in the box:
 * `createManualEvaluation` set `passed: hasContent`, and the Pass/Fail buttons
 * then let the student overwrite it. So a blank-looking essay and a good one
 * both read as passed until someone tapped a button, and the rail cell agreed
 * with neither. His report was that the card's "Passed" meant nothing.
 *
 * The mark now comes from the rubric, by the same call the rail uses
 * (`rubricVerdict` -> `WRITTEN_PASSING_PERCENT`), so the card, the saved record
 * and the rail cell cannot disagree. While a rubric can mark the answer the
 * Pass/Fail buttons are not drawn - the ticks are the input - and the student
 * still has a way to save and advance: Manual Grade writes the mark, the ticks
 * re-derive it, and Next Question moves on.
 *
 * What is asserted here is the saved record, read back from the app's own
 * store, plus what the card says on screen. A prop can be set and ignored; a
 * saved score cannot.
 */
import { BASE, shot } from "../lib/harness.mjs";

const PACK = "written-clinical-written";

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

/**
 * Every mark the app has saved for a written answer, read from its own store.
 *
 * The session record is what survives a reload, so it is what the student's
 * history and the tracker will show. Reading the card alone would let a
 * correct-looking screen sit on top of a record that says something else.
 */
async function savedMarks(page) {
  return page.evaluate(async () => {
    const marks = [];
    const dbs = (await indexedDB.databases?.()) ?? [];
    for (const { name } of dbs) {
      if (!name) continue;
      const db = await new Promise((resolve) => {
        const req = indexedDB.open(name);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      });
      if (!db) continue;
      try {
        if (db.objectStoreNames.contains("sessions")) {
          const rows = await new Promise((resolve) => {
            try {
              const req = db.transaction("sessions").objectStore("sessions").getAll();
              req.onsuccess = () => resolve(req.result ?? []);
              req.onerror = () => resolve([]);
            } catch {
              resolve([]);
            }
          });
          for (const row of rows) {
            const value = row && typeof row === "object" && "value" in row ? row.value : row;
            const drafts = value?.writtenDrafts;
            if (!drafts) continue;
            for (const [qid, draft] of Object.entries(drafts)) {
              const ev = draft?.evaluation;
              if (!ev) continue;
              marks.push({ qid, score: ev.score, passed: ev.passed, source: ev.source, text: (draft.text || "").slice(0, 40) });
            }
          }
        }
      } catch {
        /* a store this flow does not own */
      }
      db.close();
    }
    return marks;
  });
}

export const writtenManualSpec = {
  name: "written manual marking",
  role: "student",
  flows: [
    {
      name: "a rubric marks the answer, and the card stops offering Pass or Fail",
      covers: ["/qbank"],
      role: "student",
      async run({ page }) {
        const editor = await openPack(page);
        await editor.click();
        await page.keyboard.type(
          "Heart failure with reduced ejection fraction: neurohormonal activation drives remodelling, so ACE inhibitors, beta blockers and mineralocorticoid antagonists all improve survival.",
        );

        const manual = page.getByRole("button", { name: /^\s*(manual grade|تقييم يدوي)\s*$/i }).first();
        await manual.waitFor({ timeout: 30_000 });
        await manual.click();
        await page.waitForTimeout(800);

        // Nothing ticked, and the answer has text in it. The old card called
        // that Passed. It is 0% of the rubric.
        const before = (await savedMarks(page)).find((m) => m.source === "Manual grade");
        if (!before) {
          throw new Error(`Manual Grade saved no mark at all. Marks on record: ${JSON.stringify(await savedMarks(page))}`);
        }
        if (before.score !== 0 || before.passed !== false) {
          throw new Error(
            `a rubric-marked answer with no criteria ticked was saved as score ${before.score}, passed ${before.passed} - the mark has to come from the rubric, and no ticks is 0%`,
          );
        }

        const body = (await page.locator("body").innerText()).replace(/\s+/g, " ");
        if (!/Needs revision|بحاجة لمراجعة/i.test(body)) {
          throw new Error("the card does not say Needs revision for a 0% rubric mark, so the screen and the saved record disagree");
        }

        const override = page.getByRole("button", { name: /^\s*(pass|fail|نجاح|رسوب)\s*$/i });
        const overrideCount = await override.count();
        if (overrideCount > 0) {
          throw new Error(
            `the card still offers ${overrideCount} Pass/Fail button(s) while a rubric marks the answer - a button that overwrote the rubric's verdict would be a second rule for the same mark`,
          );
        }

        // The ticks are the input. Ticking the whole rubric has to move the
        // saved mark with them, without a reload and without a button.
        const rows = page.locator('[data-slot="written-rubric"] button[aria-pressed]');
        const total = await rows.count();
        if (total < 1) {
          throw new Error("the card shows no rubric rows to tick, so nothing here could be marked from the rubric");
        }
        for (let i = 0; i < total; i++) await rows.nth(i).click();
        await page.waitForTimeout(800);

        const after = (await savedMarks(page)).find((m) => m.source === "Manual grade");
        if (!after) throw new Error("the mark disappeared from the saved record after ticking the rubric");
        if (!(after.score >= 50) || after.passed !== true) {
          throw new Error(
            `with all ${total} criteria ticked the saved mark is score ${after.score}, passed ${after.passed} - a full rubric is a pass, and the stored mark has to follow the ticks`,
          );
        }

        const afterBody = (await page.locator("body").innerText()).replace(/\s+/g, " ");
        if (!/Passed|ناجح/i.test(afterBody)) {
          throw new Error("the card does not say Passed after every criterion was ticked, so the screen and the saved record disagree");
        }

        const shots = [];
        for (const [label, size] of [
          ["written-manual-1280", { width: 1280, height: 900 }],
          ["written-manual-820", { width: 820, height: 1180 }],
        ]) {
          await page.setViewportSize(size);
          await page.waitForTimeout(300);
          shots.push(await shot(page, label));
        }

        return `no criteria ticked saved score ${before.score} / passed ${before.passed} with the answer's text present, all ${total} criteria ticked saved score ${after.score} / passed ${after.passed}, and no Pass/Fail button was offered either time (${shots.join(", ")})`;
      },
    },
  ],
};
