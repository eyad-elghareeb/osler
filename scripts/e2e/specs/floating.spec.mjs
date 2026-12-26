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
 * The toast is reached through the app's own path, not a test hook: the
 * report dialog's validation toast (the achievement toast rides the same
 * viewport, and the shortcut hint rides the same --osler-float-bottom
 * offset). The hint itself is gated while a session is immersive, so
 * this flow asserts that gate on the exam screen instead of measuring
 * a surface the product deliberately withholds there.
 *
 * The session is seeded into the app's own storage rather than started from a
 * fixture pack: this flow is about where a surface comes to rest on a live quiz
 * screen, and a pack that failed to serve would fail it for an unrelated reason.
 *
 * That seeding writes under every account scope the store knows about, which
 * is safe ONLY inside this harness: an ephemeral browser context with the API
 * stubbed, thrown away with the run. Do not copy it into a persistent
 * profile - there it would plant a fake exam and overwrite quiz preferences
 * under the guest scope and every signed-in scope alike.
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
  // to write into. The wait must not create what it is waiting for: opening a
  // database that does not exist yet makes an empty v1, and a connection left
  // open on it blocks the app's own upgrade (DB_VERSION 11) - so list first
  // with `indexedDB.databases()`, the way qid-surfaces does, and close every
  // connection this poll opens.
  try {
    await page.waitForFunction(
      async () => {
        if (typeof indexedDB.databases === "function") {
          const existing = await indexedDB.databases();
          if (!existing.some(({ name }) => name === "osler-db-v1")) return false;
        }
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open("osler-db-v1");
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        try {
          return db.objectStoreNames.contains("settings");
        } finally {
          db.close();
        }
      },
      null,
      { timeout: 30_000 },
    );
  } catch (error) {
    throw new Error(
      `the app's settings store never appeared, so there is nowhere to seed the exam: ${error.message}`,
    );
  }
  const seeded = await page.evaluate(async () => {
    // Same rule as the wait above: never create the database by opening it,
    // and never leave the connection open behind the seeding.
    if (typeof indexedDB.databases === "function") {
      const existing = await indexedDB.databases();
      if (!existing.some(({ name }) => name === "osler-db-v1")) return "no settings store";
    }
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("osler-db-v1");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      if (!db.objectStoreNames.contains("settings")) return "no settings store";
      const keys = await new Promise((resolve, reject) => {
        const request = db.transaction("settings", "readonly").objectStore("settings").getAllKeys();
        request.onsuccess = () => resolve(request.result.map(String));
        request.onerror = () => reject(request.error);
      });
      // Every scope the store already knows about, not the first one found: a
      // store carries guest-scoped leftovers beside the live user scope, and
      // picking whichever key came first wrote the exam under `guest` while the
      // app was reading `user:<id>` - so the session was invisible and the launch
      // control never mounted. Writing under all of them cannot be wrong about
      // which one is live.
      const scopes = [...new Set(
        keys.filter((key) => key.includes("::account:")).map((key) => key.split("::account:")[1]),
      )];
      // The store only names scopes it has already written under. On a fresh
      // signed-in profile that can be `guest` alone (or nothing), while the app
      // reads `user:<id>` - so the seeded exam is invisible and the launch
      // lands on the hub. The id lives in the session record; the app keeps
      // that in sessionStorage and removes the localStorage copy, so read
      // sessionStorage first and fall back to local for a legacy record.
      const sessionUserId = (() => {
        for (const store of [sessionStorage, localStorage]) {
          try {
            const raw = store.getItem("osler-cloud-session-v1");
            const id = raw ? JSON.parse(raw)?.user?.id : "";
            if (id) return String(id);
          } catch {
            // A corrupted record names no scope; the store-derived ones stand.
          }
        }
        return "";
      })();
      if (sessionUserId) scopes.push(`user:${sessionUserId}`);
      scopes.push("guest");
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
        for (const scope of scopes) {
          store.put({ key: `osler-exam-active-v1::account:${scope}`, value: JSON.stringify(state) });
          store.put({ key: `quiz-settings-v1::account:${scope}`, value: prefs });
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error("seeding transaction aborted"));
      });
      return { ok: true, scopes };
    } finally {
      db.close();
    }
  });
  if (!seeded?.ok) throw new Error(`could not seed a session: ${JSON.stringify(seeded)}`);
  return seeded.scopes;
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
      name: "toasts rest above the pinned action bar and shortcuts stay gated in the exam",
      covers: ["/qbank"],
      route: "/qbank",
      viewport: { width: 820, height: 1000 },
      async run({ page }) {
        const measured = new Map();
        // 820 first because that is where it was reported, then 1280 because
        // the same offset was wrong there too - the button is just narrower.
        // One seeded session for both widths, resized between measurements:
        // this used to re-seed and re-boot the app per width (two visits to
        // / plus two session launches), which made it the suite's slowest
        // flow (29.7s on the dev CI run at 8d357a51). What differs per width
        // is where the surfaces rest, and a resize re-runs that layout
        // honestly; the boot was never the assertion.
        await page.setViewportSize({ width: 820, height: 1000 });
        const scopes = await seedExam(page);   // navigates to the app origin first
        await visit(page, "/qbank/?examLaunch=1");
        const radio = page.locator('[role="radio"]').first();
        // A wait that names nothing is why this took three dispatches to
        // diagnose. If the session does not mount, say where the app actually
        // is and what it is showing, not "timeout exceeded".
        try {
          await radio.waitFor({ timeout: 30_000 });
        } catch {
          const seen = await page.evaluate(() => ({
            where: location.pathname + location.search,
            showing: (document.body.innerText || "").replace(/\s+/g, " ").trim().slice(0, 200),
          }));
          throw new Error(
            `no answer options on the session screen: the app is on ${seen.where} showing ` +
              `"${seen.showing}", and the exam was seeded for scope(s) ${JSON.stringify(scopes)}`,
          );
        }
        await radio.click();
        await page.waitForTimeout(600);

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
        if (opened !== "clicked") throw new Error(`no report control on the session screen: ${opened}`);
        const dialog = page.getByRole("dialog").last();
        await dialog.waitFor({ timeout: 15_000 });
        const toast = page.locator('[data-slot="toast"]').first();

        for (const width of [820, 1280]) {
          await page.setViewportSize({ width, height: 1000 });
          const bar = await pinnedBar(page);
          if (!bar) throw new Error(`no pinned action bar on the bottom edge at ${width}`);
          // A toast lives ~5s, so the 820 measurement can outlive it before
          // 1280 is reached on a slow machine: re-submit the still-open
          // dialog rather than measuring a surface that already left.
          if (!(await toast.count())) {
            await dialog.getByRole("button", { name: /submit|send report|إرسال/i }).first().click();
            await toast.waitFor({ timeout: 15_000 });
            // The toast slides in from below (`sm:slide-in-from-bottom-full`),
            // so the box `waitFor` first sees is still travelling - on a slow
            // machine it reads lower than where the toast rests, which is a
            // false overlap. Let the entrance finish before measuring, the
            // same settle this flow already gives the session chrome above.
            await page.waitForTimeout(600);
          }
          const toastBox = await boxOf(toast, true);
          if (toastBox.bottom > bar.top) {
            throw new Error(
              `toast covers the pinned action bar at ${width}: toast ${toastBox.top}-${toastBox.bottom}, ` +
                `bar top ${bar.top}, overlap ${toastBox.bottom - bar.top}px`,
            );
          }
          measured.set(width, { toastBox, bar });
        }
        // Cancel, not Escape: Escape dismisses the toast too, and the toast
        // was the thing being measured until now.
        await dialog.getByRole("button", { name: /cancel|إلغاء/i }).first().click();
        await dialog.waitFor({ state: "detached", timeout: 10_000 }).catch(() => {});

        // The shortcut hint rides the same --osler-float-bottom offset
        // the toast just proved, but it cannot be measured here any
        // more: global shortcuts are gated while a session is immersive
        // (exam integrity), so the chord prefix must produce no hint
        // and no navigation on this screen. Assert that gate instead
        // of waiting for a surface the product deliberately withholds.
        for (const width of [820, 1280]) {
          await page.setViewportSize({ width, height: 1000 });
          const bar = await pinnedBar(page);
          if (!bar) throw new Error(`no pinned action bar on the bottom edge at ${width}`);
          const before = page.url();
          await page.keyboard.press("g");
          await page.waitForTimeout(600);
          const hint = page.locator('[role="status"] kbd').first();
          if (await hint.count()) {
            throw new Error(`the shortcut hint appeared inside a timed exam at ${width}: global shortcuts must stay gated while immersive`);
          }
          if (page.url() !== before) {
            throw new Error(`a shortcut chord navigated away from the timed exam at ${width}: ${before} -> ${page.url()}`);
          }
          const entry = measured.get(width);
          entry.bar = bar;
        }
        return [820, 1280]
          .map((width) => {
            const { toastBox, bar } = measured.get(width);
            return `${width}: toast ${toastBox.top}-${toastBox.bottom}, bar top ${bar.top}, hint gated`;
          })
          .join("; ");
      },
    },
  ],
};
