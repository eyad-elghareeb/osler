/**
 * A written answer's verdict, in the rail.
 *
 * The defect this exists for: a student answers a written question, the panel
 * beside it says PASSED, and the question-number rail still paints that question
 * red. Red is the app's graded-wrong colour, so the screen told a student to go
 * back and redo work the grader had just accepted.
 *
 * The cause was that `questionIsCorrect` derived a written item's outcome from
 * the self-marking rubric ticks alone, and a written answer can be passed without
 * ticking anything. The verdict is recorded in `writtenDrafts[id].evaluation`,
 * which the panel reads and the rail did not. `writtenVerdict()` in
 * `qbank/shared.tsx` now reads it, and every surface that re-exports from there -
 * the rail, the mobile navigator sheet, urworld, the results screen and the
 * summary count - follows.
 *
 * These flows drive the path a student actually has without an AI key: the
 * written engine's "Manual Grade" button, then either the rubric ticks or, for an
 * answer no rubric can mark, Pass or Fail. Both are the same
 * `onWrittenDraftChange(qid, { ...draft, submitted: true, evaluation })` call the
 * AI grader makes, so the flow exercises the recording path rather than a
 * fixture that writes the field directly.
 *
 * The ticks matter: once the card derives its mark from the rubric, an answer
 * that has one is no longer offered a Pass/Fail button, so a flow that presses
 * one waits forever. That is how this file read while the rail fix and the
 * rubric fix were separate branches - each green alone, stacked and hung.
 */
import { BASE } from "../lib/harness.mjs";

/** The shipped written pack (public/osler-content/qbank/clinical-written). */
const PACK = "written-clinical-written";

/** The desktop rail; tablets and phones use the bottom sheet instead. */
const RAIL = '[data-walkthrough="qbank-nav-strip"]';

/**
 * Start the written pack on question 1.
 *
 * The active session is dropped first for the reason quiz.spec drops it: flows
 * in a file share one browser context, and a session left behind by an earlier
 * flow is resumed instead of the pack being started, which makes a flow pass
 * against the wrong screen.
 */
async function startWrittenPack(page) {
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
  const confirm = page.getByRole("button", { name: /^\s*(start quiz|start session|ابدأ)\s*$/i }).first();
  if (await confirm.count()) await confirm.click().catch(() => {});

  // NOT `textarea`: Milkdown keeps a hidden textarea for input handling, and it
  // is first in the DOM, so waiting for a visible textarea waits forever on an
  // element that never shows. The editor's own editable root is the ProseMirror
  // content element (editor.spec uses the same selector).
  const answer = page.locator('.ProseMirror[contenteditable="true"], [contenteditable="true"]').first();
  await answer.waitFor({ state: "visible", timeout: 60_000 });
  return answer;
}

/** The rail cell for question `n` (1-based), and what it is painted. */
async function railCell(page, n = 1) {
  const cell = page.locator(`${RAIL} button`).nth(n - 1);
  await cell.waitFor({ state: "visible", timeout: 30_000 });
  return cell.evaluate((el) => ({
    className: el.className,
    background: getComputedStyle(el).backgroundColor,
    color: getComputedStyle(el).color,
    label: el.getAttribute("aria-label") ?? "",
  }));
}

/**
 * Answer the first question, grade it manually, and mark it with `verdict`.
 *
 * Nothing reloads between the marking and the reading of the rail: that is the
 * point of the second half of the assertion - the rail must agree with the panel
 * on the same screen, not after a refresh.
 */
async function markFirstQuestion(page, verdict) {
  const answer = await startWrittenPack(page);
  await answer.click();
  // A contenteditable has no fill(); type through the keyboard so ProseMirror
  // receives real input events and the draft autosaves.
  await page.keyboard.type(
    "The goals of geriatric medicine are to avoid disease, maintain high cognitive and physical function, and engage with life - adding life to years, not years to life.",
  );

  const manual = page.getByRole("button", { name: /^\s*(manual grade)\s*$/i }).first();
  await manual.waitFor({ timeout: 30_000 });
  await manual.click();

  await page.waitForTimeout(800);

  // An answer with a rubric is marked by its ticks and offered no Pass/Fail
  // button (written-manual.spec.mjs pins that). An answer without one still
  // gets the buttons, so both paths stay covered and neither is guessed at.
  const pass = page.getByRole("button", { name: /^\s*(pass)\s*$/i }).first();
  const fail = page.getByRole("button", { name: /^\s*(fail)\s*$/i }).first();
  const target = verdict === "pass" ? pass : fail;
  if (await target.count()) {
    await target.click();
  } else {
    const rows = page.locator('[data-slot="written-rubric"] button[aria-pressed]');
    const total = await rows.count();
    if (total < 1) {
      throw new Error(
        `the card offers no Pass/Fail button and no rubric rows to tick, so a "${verdict}" verdict cannot be given at all`,
      );
    }
    // A pass is the whole rubric ticked; a fail is the mark Manual Grade already
    // wrote from no ticks, so there is nothing to press.
    if (verdict === "pass") for (let i = 0; i < total; i++) await rows.nth(i).click();
    await page.waitForTimeout(800);
  }
  // Read the card before moving: this is the panel's own verdict, and it has to
  // be captured while question 1 is the question on screen.
  const panelText = (await page.locator("body").innerText()).replace(/\s+/g, " ");

  // Move off question 1 before reading its cell. The rail paints the CURRENT
  // question with its own style first (`isCurrent` wins over every status
  // colour), so a verdict on the question you are looking at is never visible
  // in its own cell - which is exactly why the reported screenshot shows
  // question 1 red while question 2 is the current one. Clicking question 2
  // in the rail is the i18n-free way to move: no button label to guess.
  const second = page.locator(`${RAIL} button`).nth(1);
  await second.waitFor({ state: "visible", timeout: 30_000 });
  await second.click();
  // The verdict reached session state through setSession before the move, so one
  // frame is enough for the rail to re-derive; a longer wait would hide a rail
  // that only corrects itself on a reload.
  await page.waitForTimeout(500);
  return panelText;
}

export const writtenSpec = {
  name: "written",
  role: "student",
  flows: [
    {
      name: "a written answer marked Pass turns its rail cell green",
      covers: ["/qbank"],
      role: "student",
      async run({ page }) {
        // The panel verdict is read BEFORE moving on: once the rail moves to
        // question 2 the card shows question 2's content, so a body-text check
        // afterwards measures the wrong question (that is how this flow failed
        // with "Question 2 of 6" in its detail).
        const panel = await markFirstQuestion(page, "pass");
        if (!/passed/i.test(panel)) {
          throw new Error(`the panel did not show a pass verdict, so the flow is not testing what it claims: ${panel.slice(0, 240)}`);
        }
        const cell = await railCell(page, 1);
        if (!/bg-success/.test(cell.className) || /bg-destructive/.test(cell.className)) {
          throw new Error(
            `a passed written question is painted as wrong in the rail: className="${cell.className}" background=${cell.background}. The panel beside it says Passed.`,
          );
        }
        return `panel said Passed and rail cell 1 is success-toned (${cell.background}) on the same screen, no reload`;
      },
    },
    {
      name: "a written answer marked Fail turns its rail cell red",
      covers: ["/qbank"],
      role: "student",
      async run({ page }) {
        const panel = await markFirstQuestion(page, "fail");
        if (!/needs revision/i.test(panel)) {
          throw new Error(`the panel did not show a needs-revision verdict: ${panel.slice(0, 240)}`);
        }
        const cell = await railCell(page, 1);
        if (!/bg-destructive/.test(cell.className)) {
          throw new Error(
            `a written question marked Fail is not painted as wrong in the rail: className="${cell.className}" background=${cell.background}`,
          );
        }
        return `panel said Needs revision and rail cell 1 is destructive-toned (${cell.background})`;
      },
    },
  ],
};
