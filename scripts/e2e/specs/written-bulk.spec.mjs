/**
 * Grading the whole pack from the summary.
 *
 * The engine is tested against stubbed replies in scripts/test-bulk-grade.mjs;
 * this is the screen. It stubs the grading endpoint, clicks the real button on
 * the real summary, and asserts what the student sees while it runs and after:
 *
 *  - the count moves ("Grading N of M") and a row per question fills in;
 *  - the final line is the number of answers actually graded;
 *  - the marks land in the same field the card and the rail read, so the
 *    summary is not showing a second copy of the truth.
 *
 * A stub that answers with the ids it was asked for is deliberate: the engine
 * matches by id, so a reply that echoes them is the honest case. The dishonest
 * ones (a missing id, a stranger id) are pinned in the unit test where they can
 * be made to happen on purpose.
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

export const writtenBulkSpec = {
  name: "written bulk grading",
  role: "student",
  flows: [
    {
      name: "the summary grades the whole pack, a row at a time, and says how many landed",
      covers: ["/qbank"],
      role: "student",
      async run({ page }) {
        const asked = [];
        await page.route("**/v1/account/gemini/proxy*", async (route) => {
          const body = JSON.parse(route.request().postData() || "{}");
          // Bulk grading runs on Decisions (the default mode): one request
          // per answer, criterion probabilities + a level back, no prose.
          // Answer every criterion the app asked about, which is the honest
          // case the engine matches on.
          const decisionQuestions = body.body?.questions;
          if (body.endpoint === "decisions" && decisionQuestions) {
            asked.push("decisions");
            const answers = {};
            for (const key of Object.keys(decisionQuestions)) {
              answers[key] = key === "score" ? { type: "score", score: 3.2 } : { type: "noul", noul: 0.8 };
            }
            await route.fulfill({ json: { answers } });
            return;
          }
          // Text-model modes: echo the ids the app asked for.
          const text = JSON.stringify(body.body ?? body);
          const ids = [...text.matchAll(/id=([A-Za-z0-9_-]+)/g)].map((m) => m[1]);
          asked.push(...ids);
          await route.fulfill({
            json: {
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text: JSON.stringify(ids.map((id, i) => ({ id, score: i % 2 === 0 ? 80 : 40 }))),
                      },
                    ],
                  },
                },
              ],
            },
          });
        });

        const editor = await openPack(page);
        await editor.click();
        await page.keyboard.type("Reduced ejection fraction: neurohormonal activation, remodelling, and the survival benefit of ACE inhibitors, beta blockers and MRAs.");

        // The typed answer has to reach the session before the sitting ends,
        // because the pack-level grading reads the session's drafts. If it does
        // not, that is the defect - not the panel.
        await page.waitForTimeout(1200);
        const heldBefore = await page.evaluate(async () => {
          const out = { drafts: 0, text: "" };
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
                  const req = db.transaction("sessions").objectStore("sessions").getAll();
                  req.onsuccess = () => resolve(req.result ?? []);
                  req.onerror = () => resolve([]);
                });
                for (const row of rows) {
                  const value = row && typeof row === "object" && "value" in row ? row.value : row;
                  const drafts = Object.values(value?.writtenDrafts ?? {});
                  out.drafts += drafts.length;
                  out.text += drafts.map((d) => (d?.text ?? "").slice(0, 16)).join("|");
                }
              }
            } catch {
              /* a store this flow does not own */
            }
            db.close();
          }
          return out;
        });
        if (heldBefore.drafts === 0 || !heldBefore.text.trim()) {
          throw new Error(
            `the typed answer never reached the session: the saved session holds ${heldBefore.drafts} written draft(s) (${heldBefore.text || "none"}). The pack-level grading reads the session's drafts, so this is the app's write path, not the panel`,
          );
        }

        // End the sitting, which is where the pack-level grading lives. In tutor
        // mode the control on every question but the last is "Next Question" -
        // "End Test" appears at the end of the pack - so walk to it rather than
        // waiting 60s for a button that is not on this screen yet.
        let reachedEnd = false;
        for (let step = 0; step < 12; step++) {
          const endBtn = page.getByRole("button", { name: /^\s*(end test|إنهاء الاختبار)\s*$/i }).first();
          if (await endBtn.count()) {
            await endBtn.click();
            reachedEnd = true;
            break;
          }
          const next = page.getByRole("button", { name: /^\s*(next question|السؤال التالي)\s*$/i }).first();
          if (!(await next.count())) break;
          await next.click();
          await page.waitForTimeout(500);
        }
        if (!reachedEnd) {
          const buttons = await page.evaluate(() =>
            [...document.querySelectorAll("button")].map((b) => (b.textContent || "").trim()).filter(Boolean).slice(0, 14),
          );
          throw new Error(`the sitting never offered an "End Test" control, so the summary could not be reached. Buttons: ${buttons.join(" | ")}`);
        }
        const confirmEnd = page.getByRole("button", { name: /^\s*(end test|finish|إنهاء|تأكيد)\s*$/i }).first();
        if (await confirmEnd.count()) await confirmEnd.click().catch(() => {});

        const panel = page.locator('[data-slot="bulk-grade"]').first();
        const appeared = await panel.waitFor({ timeout: 90_000 }).then(() => true).catch(() => false);
        if (!appeared) {
          // Say what the summary is holding: whether the answers reached the
          // session at all is the difference between a missing panel and a panel
          // with nothing to grade.
          const held = await page.evaluate(async () => {
            const out = { drafts: 0, marks: 0, text: "" };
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
                    const req = db.transaction("sessions").objectStore("sessions").getAll();
                    req.onsuccess = () => resolve(req.result ?? []);
                    req.onerror = () => resolve([]);
                  });
                  for (const row of rows) {
                    const value = row && typeof row === "object" && "value" in row ? row.value : row;
                    const drafts = Object.values(value?.writtenDrafts ?? {});
                    out.drafts += drafts.length;
                    out.marks += drafts.filter((d) => d?.evaluation).length;
                    out.text = drafts.map((d) => (d?.text ?? "").slice(0, 12)).join("|");
                  }
                }
              } catch {
                /* a store this flow does not own */
              }
              db.close();
            }
            out.body = document.body.innerText.replace(/\s+/g, " ").slice(0, 200);
            return out;
          });
          throw new Error(`the summary has no grading panel. The saved session holds ${held.drafts} written draft(s) (${held.text}), ${held.marks} with a mark. Screen: ${held.body}`);
        }

        const startButton = panel.getByRole("button", { name: /grade \d+ with ai|صحّح \d+/i }).first();
        const startable = await startButton.count();
        if (!startable) {
          const shown = (await panel.innerText()).replace(/\s+/g, " ");
          throw new Error(`the summary's grading panel offers no start button. It says: ${shown.slice(0, 300)}`);
        }
        await startButton.click();

        // The run: rows fill in, then the summary line names the count.
        const summary = page.locator('[data-slot="bulk-summary"]').first();
        const finished = await summary.waitFor({ timeout: 90_000 }).then(() => true).catch(() => false);
        const panelText = (await panel.innerText()).replace(/\s+/g, " ");
        if (!finished) {
          throw new Error(`the batch never reported a result. The panel says: ${panelText.slice(0, 400)}`);
        }
        if (asked.length === 0) {
          throw new Error("no grading request was made - the stubbed endpoint was never called, so the panel proved nothing");
        }

        const rows = await page.locator('[data-slot="bulk-rows"] li').count();
        if (rows < 1) throw new Error(`the panel shows no per-question rows after a batch of ${asked.length} answer(s)`);

        const m = panelText.match(/(\d+)\s+of\s+(\d+)\s+graded/i);
        if (!m) throw new Error(`the summary does not state how many were graded. It says: ${panelText.slice(0, 300)}`);
        const graded = Number(m[1]);
        const total = Number(m[2]);
        if (graded !== asked.length) {
          throw new Error(`the summary says ${graded} of ${total} graded, but the stub was asked for ${asked.length} answer(s) and returned a verdict for every one`);
        }

        // The marks are in the same field the card reads, not a second copy.
        const saved = await page.evaluate(async () => {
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
                  for (const draft of Object.values(value?.writtenDrafts ?? {})) {
                    if (draft?.evaluation) marks.push({ id: draft.evaluation.score, source: draft.evaluation.source });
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
        if (saved.length < asked.length) {
          throw new Error(`${saved.length} mark(s) reached the saved session for ${asked.length} graded answer(s) - the panel and the record disagree`);
        }

        const shots = [await shot(page, "written-bulk-1280")];
        return `the summary graded ${graded} of ${total} in one pass, ${rows} per-question row(s) filled in, and ${saved.length} mark(s) are in the saved session (${shots.join(", ")})`;
      },
    },
  ],
};
