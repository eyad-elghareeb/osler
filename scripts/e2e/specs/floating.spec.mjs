/**
 * Floating surfaces rest ABOVE the pinned bottom bar, never on top of a control
 * in it. That is the rule in AGENTS.md ("Floating surfaces"), and this is the
 * check that can fail on it.
 *
 * Why geometry and not class names: the class names were right and the offsets
 * were wrong. The toast viewport shipped at `sm:bottom-0` and the shortcut hint
 * at `sm:bottom-8`, so the achievement toast covered the quiz's primary button
 * and the hint sat on it - at 820 AND at 1280, while both were clear at 390.
 * The defect was reported at 820 and was never an 820 problem, which is why
 * both widths are measured here.
 *
 * The two surfaces are reached through the app's own paths, not test hooks:
 * the report dialog's validation toast (the achievement toast rides the same
 * viewport) and the chord prefix that shows the shortcut hint.
 *
 * The session is seeded into the app's own storage rather than started from a
 * fixture pack: this flow is about where a surface comes to rest on a live quiz
 * screen, and a pack that failed to serve would fail it for an unrelated reason.
 */
import { visit } from "../lib/harness.mjs";

/**
 * Seed a two-question exam under whichever account scope this session uses.
 *
 * The scope is read back out of the store instead of assumed: it is
 * `guest` for a local profile and `user:<id>` for a cloud one, and the id is the
 * suite's business, not this flow's. The app's own keys are already in the
 * store, so one of them names the suffix.
 */
async function seedExam(page) {
  // IndexedDB is per-origin, and a spec's first call runs on about:blank, where
  // Chrome denies it outright: "access to the Indexed Database API is denied in
  // this context". The by-hand flow navigated first and waited; the port has to
  // do the same, or the flow dies before it reaches a single assertion.
  await visit(page, "/");
  // The store is created by the app's own boot, so wait for it rather than
  // racing it: a profile that has not finished starting has no settings store
  // to write into.
  await page
    .waitForFunction(
      async () => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open("osler-db-v1");
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        return db.objectStoreNames.contains("settings");
      },
      null,
      { timeout: 30_000 },
    )
    .catch(() => {});
  const seeded = await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("osler-db-v1");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    if (!db.objectStoreNames.contains("settings")) return "no settings store";
    const keys = await new Promise((resolve, reject) => {
      const request = db.transaction("settings", "readonly").objectStore("settings").getAllKeys();
      request.onsuccess = () => resolve(request.result.map(String));
      request.onerror = () => reject(request.error);
    });
    const scoped = keys.find((key) => key.includes("::account:"));
    const suffix = scoped ? scoped.split("::account:")[1] : "guest";
    const state = {
      examId: "e2e-floating-exam",
      attemptId: "e2e-floating-attempt",
      title: "Floating surfaces",
      language: "en",
      deadlineAt: Date.now() + 3_600_000,
      startedAt: Date.now(),
      attemptNumber: 1,
      questions: [
        {
          id: "q1",
          type: "mcq",
          question: "A 34-year-old woman presents with fatigue and palpitations. Which is the most likely diagnosis?",
          options: ["Hyperthyroidism", "Iron deficiency anaemia", "Atrial fibrillation", "Anxiety disorder"],
        },
        {
          id: "q2",
          type: "mcq",
          question: "Which investigation is most appropriate first line?",
          options: ["TSH", "Full blood count", "ECG", "Holter monitor"],
        },
      ],
      assetBase: "",
      assetTicket: "",
      clockSkewMs: 0,
      answers: {},
      flagged: {},
      currentIndex: 0,
    };
    const prefs = JSON.stringify({
      fontFamily: "system", fontSize: 17, fontWeight: 700, lineHeight: 1.7,
      textAffectsChoices: false, autoSubmit: true, autoAdvance: false, allowRetry: false,
      confirmFinish: true, timerWarnSec: 300, explanationMode: "split", questionAlign: "left",
      splitRatio: 0.55, proximitySidebar: false, scrolling: true,
      progressResolution: "override", interfaceMode: "osler",
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction("settings", "readwrite");
      const store = tx.objectStore("settings");
      store.put({ key: `osler-exam-active-v1::account:${suffix}`, value: JSON.stringify(state) });
      store.put({ key: `quiz-settings-v1::account:${suffix}`, value: prefs });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    return `seeded for ${suffix}`;
  });
  if (!seeded.startsWith("seeded")) throw new Error(`could not seed a session: ${seeded}`);
}

/** The bar that owns the bottom edge, found the way a student sees it. */
function pinnedBar(page) {
  return page.evaluate(() => {
    const bars = [...document.querySelectorAll("footer")]
      .map((el) => el.getBoundingClientRect())
      .filter((rect) => rect.height > 0 && rect.bottom > window.innerHeight - 6);
    if (!bars.length) return null;
    const tallest = bars.sort((a, b) => b.height - a.height)[0];
    return { top: Math.round(tallest.top), bottom: Math.round(tallest.bottom) };
  });
}

const boxOf = (locator, own = false) =>
  locator.evaluate((el, self) => {
    const rect = (self ? el : (el.parentElement ?? el)).getBoundingClientRect();
    return { top: Math.round(rect.top), bottom: Math.round(rect.bottom) };
  }, own);

export const floatingSpec = {
  name: "floating",
  role: "student",
  flows: [
    {
      name: "toasts and the shortcut hint rest above the pinned action bar",
      covers: ["/qbank"],
      route: "/qbank",
      viewport: { width: 820, height: 1000 },
      async run({ page }) {
        const measured = [];
        // 820 first because that is where it was reported, then 1280 because
        // the same offset was wrong there too - the button is just narrower.
        for (const width of [820, 1280]) {
          await page.setViewportSize({ width, height: 1000 });
          await seedExam(page);   // navigates to the app origin first
          await visit(page, "/qbank/?examLaunch=1");
          const radio = page.locator('[role="radio"]').first();
          await radio.waitFor({ timeout: 60_000 });
          await radio.click();
          await page.waitForTimeout(600);

          const bar = await pinnedBar(page);
          if (!bar) throw new Error(`no pinned action bar on the bottom edge at ${width}`);

          // The toast: the report dialog's own validation, on a live session.
          // Clicked through the DOM because the control sits in a footer the
          // session chrome animates, and Playwright's actionability wait spends
          // its whole timeout on a control that is there and clickable.
          const opened = await page.evaluate(() => {
            const buttons = [...document.querySelectorAll('[data-walkthrough="qbank-reporting"]')];
            const target = buttons.find((el) => {
              const rect = el.getBoundingClientRect();
              return rect.width > 0 && rect.height > 0;
            });
            if (!target) return "absent";
            target.click();
            return "clicked";
          });
          if (opened !== "clicked") throw new Error(`no report control on the session screen at ${width}: ${opened}`);
          const dialog = page.getByRole("dialog").last();
          await dialog.waitFor({ timeout: 15_000 });
          await dialog.getByRole("button", { name: /submit|send report|إرسال/i }).first().click();
          const toast = page.locator('[data-slot="toast"]').first();
          await toast.waitFor({ timeout: 15_000 });
          const toastBox = await boxOf(toast, true);
          // Cancel, not Escape: Escape dismisses the toast too, and the toast is
          // the thing being measured.
          await dialog.getByRole("button", { name: /cancel|إلغاء/i }).first().click();
          await page.waitForTimeout(400);

          // The hint: the first key of a chord shows the half-typed prefix.
          await page.keyboard.press("g");
          const hint = page.locator('[role="status"] kbd').first();
          await hint.waitFor({ timeout: 10_000 });
          const hintBox = await boxOf(hint);
          await page.keyboard.press("Escape");

          for (const [label, box] of [["toast", toastBox], ["hint", hintBox]]) {
            if (box.bottom > bar.top) {
              throw new Error(
                `${label} covers the pinned action bar at ${width}: ${label} ${box.top}-${box.bottom}, ` +
                  `bar top ${bar.top}, overlap ${box.bottom - bar.top}px`,
              );
            }
          }
          measured.push(`${width}: toast ${toastBox.top}-${toastBox.bottom}, hint ${hintBox.top}-${hintBox.bottom}, bar top ${bar.top}`);
        }
        if (measured.length !== 2) throw new Error(`measured at ${measured.length} of 2 widths: ${measured.join("; ") || "none"}`);
        return measured.join("; ");
      },
    },
  ],
};
