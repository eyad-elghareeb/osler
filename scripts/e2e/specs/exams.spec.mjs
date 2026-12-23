/**
 * The exam sitting.
 *
 * A scheduled exam attempt runs through the standard QBank quiz engine, and the
 * screen a student sits in front of for two hours was the one screen no flow
 * opened. The suite had flows for the hub, the quiz, the results and the
 * tracker; nothing reached the exam bar, so a regression in exam mode - the
 * clock, the missing pause, the answers that must never be revealed - could
 * ship with every job green.
 *
 * Two facts about the app make this reachable without bending it:
 *
 *  - An attempt is persisted locally as ActiveExamState (`osler-exam-active-v1`,
 *    account-scoped) and `/qbank/?examLaunch=1` restores it into the quiz engine
 *    (qbank-studio/index.tsx "Exam launch"). No server call is needed to open
 *    the sitting, so the flow seeds that record rather than faking a start.
 *  - The attempt's own title is rendered in the session bar, so the flow can
 *    prove the bar it reached is the fixture's exam and not whatever session
 *    was already on screen.
 *
 * The bar is `[data-walkthrough="qbank-session-bar"]`. If it never appears this
 * flow FAILS and says what the screen showed instead - it does not photograph
 * the hub and call that the exam.
 */
import { BASE, shot } from "../lib/harness.mjs";

/** Where `saveActiveExam` keeps the attempt (src/lib/osler/exams.ts). */
const ACTIVE_KEY = "osler-exam-active-v1";

/** The app's database (src/lib/osler/idb-cache.ts: DB_NAME). */
const DB_NAME = "osler-db-v1";

/** Only the fixture carries this title, so the bar cannot be a stray session. */
const EXAM_TITLE = "Cardiology shelf exam (suite fixture)";

const STEM_1 = "A 54-year-old man has crushing central chest pain for 40 minutes.";
const STEM_2 = "Which ECG finding best supports an anterior infarction?";

const BAR = '[data-walkthrough="qbank-session-bar"]';

/**
 * The attempt, in the shape `activeExamFromPayload` produces.
 *
 * `deadlineAt` is an hour out so the countdown is stable for the length of the
 * flow, and `clockSkewMs` is zero because the seeded attempt never spoke to a
 * server. Correct answers are absent by design: a sanitized exam payload never
 * carries them, and a fixture that did would hide exactly the leak this screen
 * must not have.
 */
function fixtureAttempt(now = Date.now()) {
  return {
    examId: "exam-suite-1",
    attemptId: "attempt-suite-1",
    title: EXAM_TITLE,
    language: "en",
    deadlineAt: now + 60 * 60 * 1000,
    startedAt: now - 60 * 1000,
    attemptNumber: 1,
    questions: [
      {
        id: "eq-1",
        type: "mcq",
        question: STEM_1,
        options: [
          "Left anterior descending artery",
          "Right coronary artery",
          "Left circumflex artery",
          "Left main coronary artery",
        ],
      },
      {
        id: "eq-2",
        type: "mcq",
        question: STEM_2,
        options: [
          "ST elevation in V1-V4",
          "ST depression in V1-V4",
          "Peaked T waves in aVR",
          "PR prolongation",
        ],
      },
    ],
    assetBase: "",
    assetTicket: "",
    clockSkewMs: 0,
    answers: {},
    flagged: {},
    currentIndex: 0,
  };
}

/**
 * Write the attempt into the settings store, under the account scope the app
 * itself is using.
 *
 * Three things about the store, each of which this flow got wrong once and the
 * CI run reported back:
 *
 *  - The database is created LAZILY. `osler-db-v1` does not exist until the
 *    app reads its first setting, and a plain /qbank/ load never does. The
 *    exams tab does: `ExamsView` calls `loadActiveExam()` on mount, which is a
 *    `settings.get`, which opens the database and creates every store. So the
 *    flow visits that tab first and waits for the database to appear, instead
 *    of assuming it is there.
 *  - Records are `{ key, value }`, because the store was created with
 *    `keyPath: "key"`. `put(value, outOfLineKey)` throws DataError against it.
 *  - The key is account-scoped (`<name>::account:<scope>`). The scope is read
 *    from a key the app already wrote; failing that the flow seeds both the
 *    guest scope and the signed-in user's, because seeding the wrong one looks
 *    exactly like an app that ignores a stored attempt.
 */
async function seedAttempt(page, state) {
  // The exams tab, not the hub: this is what makes the app open its database.
  await page.goto(`${BASE}/qbank/?tab=exams`, { waitUntil: "domcontentloaded", timeout: 120_000 });
  // Wait for the settings store, not merely the database: the database is
  // listed by indexedDB.databases() while its upgrade is still creating
  // the stores, and opening it in that window reads an empty database
  // with no settings store at all.
  await page
    .waitForFunction(
      async (dbName) => {
        const db = await new Promise((resolve) => {
          const req = indexedDB.open(dbName);
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => resolve(null);
          req.onblocked = () => resolve(null);
        });
        if (!db) return false;
        const ready = db.objectStoreNames.contains("settings");
        db.close();
        return ready;
      },
      DB_NAME,
      { timeout: 30_000 },
    )
    .catch(() => {});

  const seeded = await page.evaluate(async ([dbName, activeKey, payload]) => {
    const open = (version) =>
      new Promise((resolve, reject) => {
        const req = version ? indexedDB.open(dbName, version) : indexedDB.open(dbName);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    const db = await open(undefined).catch(() => null);
    if (!db) return null;
    try {
      if (!db.objectStoreNames.contains("settings")) return { missingStore: [...db.objectStoreNames] };
      const keys = await new Promise((resolve, reject) => {
        const req = db.transaction("settings").objectStore("settings").getAllKeys();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const scopes = keys
        .map(String)
        .map((key) => (key.match(/::account:(.+)$/) || [])[1])
        .filter(Boolean);
      // The scope is `user:<id>` whenever a cloud session exists, and the id
      // lives in the session record the app keeps at `osler-cloud-session-v1`.
      // Reading it is the difference between seeding the record the app will
      // look for and seeding a guest record nobody reads: the first CI run
      // seeded `guest` only, `loadActiveExam()` found nothing, and the studio
      // quietly opened the exams tab instead of the sitting.
      const sessionUserId = (() => {
        try {
          // The harness seeds the session in sessionStorage (the app's
          // own store for it); reading localStorage alone found no user
          // and seeded only the guest scope nobody reads.
          const raw = sessionStorage.getItem("osler-cloud-session-v1") || localStorage.getItem("osler-cloud-session-v1");
          if (!raw) return "";
          const parsed = JSON.parse(raw);
          return parsed?.user?.id ? String(parsed.user.id) : "";
        } catch {
          return "";
        }
      })();
      const wanted = [
        ...new Set([
          ...scopes,
          ...(sessionUserId ? [`user:${sessionUserId}`] : []),
          "guest",
        ]),
      ];
      const written = [];
      for (const scope of wanted.filter(Boolean)) {
        const key = `${activeKey}::account:${scope}`;
        await new Promise((resolve, reject) => {
          const tx = db.transaction("settings", "readwrite");
          tx.objectStore("settings").put({ key, value: JSON.stringify(payload) });
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
        written.push(key);
      }
      return { written, database: dbName, scopesSeen: [...new Set(scopes)], sessionUserId, stores: [...db.objectStoreNames] };
    } finally {
      db.close();
    }
  }, [DB_NAME, ACTIVE_KEY, state]);

  if (!seeded) {
    throw new Error(
      `the app never created its IndexedDB (${DB_NAME}), even after the exams tab, so the attempt could not be seeded and the flow cannot open a sitting at all`,
    );
  }
  if (seeded.missingStore) {
    throw new Error(
      `${DB_NAME} exists but has no settings store; it holds: ${seeded.missingStore.join(", ") || "nothing"}`,
    );
  }
  return seeded;
}

export const examsSpec = {
  name: "exams",
  role: "student",
  flows: [
    {
      name: "a stored attempt opens the exam sitting and its bar",
      covers: ["/qbank"],
      role: "student",
      // The exam bridge autosaves answers to /v1/exams/:id/attempts/:aid/progress.
      // Unstubbed it 404s and the console error fails the flow for a reason that
      // is the harness's, not the app's. Only /v1 paths reach this map.
      overrides: {
        "/progress": (route) => route.fulfill({ json: { ok: true, savedAt: Date.now() } }),
      },
      async run({ page, base }) {
        const seeded = await seedAttempt(page, fixtureAttempt());

        await page.goto(`${base || BASE}/qbank/?examLaunch=1`, {
          waitUntil: "domcontentloaded",
          timeout: 120_000,
        });

        const bar = page.locator(BAR).first();
        try {
          await bar.waitFor({ state: "visible", timeout: 45_000 });
        } catch {
          const body = (await page.locator("body").innerText()).replace(/\s+/g, " ");
          throw new Error(
            `never reached the exam bar: /qbank/?examLaunch=1 did not open the seeded attempt ` +
              `(${seeded.written.join(", ")} in "${seeded.database}"; ` +
              `scopes seen: ${seeded.scopesSeen.join(", ") || "none"}; session user: ${seeded.sessionUserId || "none"}). ` +
              `The screen showed: ${body.slice(0, 300)}`,
          );
        }

        // The bar has to be THIS attempt's bar. A stale session from an earlier
        // flow would render the same header, which is how a flow passes while
        // testing the wrong thing.
        const barText = (await bar.innerText()).replace(/\s+/g, " ");
        if (!barText.includes(EXAM_TITLE)) {
          throw new Error(
            `the session bar is not the seeded exam: expected "${EXAM_TITLE}" in the bar, got "${barText.slice(0, 200)}"`,
          );
        }

        // The exam clock: a countdown in the bar, which is what a student in a
        // timed attempt watches. A bar with no clock is a quiz in disguise.
        const countdown = await bar.locator("text=/\\d{1,3}:[0-5]\\d/").first().innerText().catch(() => "");
        if (!/\d{1,3}:[0-5]\d/.test(countdown)) {
          throw new Error(
            `the exam bar carries no countdown ("${countdown}"), so a timed attempt is on screen without its clock: "${barText.slice(0, 200)}"`,
          );
        }

        // And the question itself, so the sitting is not an empty shell behind a
        // correct-looking bar.
        const stem = page.getByText(STEM_1, { exact: false }).first();
        await stem.waitFor({ state: "visible", timeout: 20_000 });

        const shots = [];
        for (const [label, size] of [
          ["exam-bar-1280", { width: 1280, height: 900 }],
          ["exam-bar-390", { width: 390, height: 844 }],
        ]) {
          await page.setViewportSize(size);
          // The bar's mobile layout differs (the title is hidden below `sm`), so
          // give the layout a frame to settle before the shot.
          await page.waitForTimeout(400);
          if (!(await bar.isVisible())) {
            throw new Error(`the exam bar disappeared at ${size.width}px wide`);
          }
          shots.push(await shot(page, label));
        }

        return `exam sitting open on "${EXAM_TITLE}", clock ${countdown.trim()}, question 1 of 2 rendered, shots ${shots.join(" ")}`;
      },
    },
  ],
};
