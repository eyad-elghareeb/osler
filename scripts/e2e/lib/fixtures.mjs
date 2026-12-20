/**
 * Content the signed-in user already has, as a fixture.
 *
 * Some surfaces only exist for a user who has done something: the tracker's
 * pack tree is built from progress records, and the dashboard's first-run tour
 * waits for the content index to hydrate. A flow that starts from an empty
 * account is therefore not testing the screen a real student sees - it is
 * testing the empty state over and over, and the interesting paths stay
 * unprovable.
 *
 * So the suite seeds one pack, one question, one attempt. That is the smallest
 * state that makes both surfaces real:
 *
 *   - the QBank tracker has a pack row, and its preview side sheet opens;
 *   - the dashboard hydrates content leaves, which the tour gates on.
 *
 * Two properties matter more than the shape:
 *
 * IDEMPOTENT. The seed is a put on a fixed key, so running it twice leaves the
 * same single record rather than two attempts.
 *
 * NO LEAKAGE. It writes into the flow's own browser context - every flow gets
 * a fresh context, so the seed exists for exactly the flow that asked for it
 * and cannot make a later flow green.
 *
 * The attempt is deliberately WRONG. The tracker's preview sheet hangs off the
 * wrong/flagged tree; a correct answer would seed a record and open nothing.
 */
export const CONTENT_FIXTURE = {
  packUid: "quiz-ui-fixture",
  packTitle: "UI Fixture",
  qid: "q-six",
  engine: "qbank",
  correct: false,
};

/**
 * Write the fixture's attempt into the app's own progress store, then reload
 * so the app hydrates with it.
 *
 * The record shape is `QuestionRecord` from `src/lib/osler/storage.ts` and the
 * store is the app's (`osler-db-v1`, store `progress`, `{ key, value }` with
 * `key` = `uid:qid`). It is written directly because the app exposes no API
 * for it and driving a whole session to create one attempt would make every
 * flow that needs the state pay for the session too.
 *
 * The page must already be on the app's origin: this opens the database the
 * app created, so it waits for the store to exist rather than creating a
 * schema of its own - a database created here at the wrong version would make
 * the app's own upgrade fail, which is a fixture bug that looks like an app
 * bug.
 */
export async function seedContent(page, fixture = CONTENT_FIXTURE, { reload = true } = {}) {
  const result = await page.evaluate(async (f) => {
    const DB = "osler-db-v1";
    const STORE = "progress";
    const open = () =>
      new Promise((resolve, reject) => {
        const req = indexedDB.open(DB);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    const deadline = Date.now() + 15_000;
    let db = null;
    while (Date.now() < deadline) {
      db = await open();
      if (db.objectStoreNames.contains(STORE)) break;
      db.close();
      db = null;
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!db) return { ok: false, reason: `the app never created the ${STORE} store in ${DB}` };

    const now = Date.now();
    const key = `${f.packUid}:${f.qid}`;
    const value = {
      uid: f.packUid,
      qid: f.qid,
      engine: f.engine,
      selected: 1,
      correct: f.correct,
      flagged: false,
      dismissed: false,
      timestamp: now,
      attempts: 1,
      correctCount: f.correct ? 1 : 0,
      firstAttemptCorrect: f.correct,
      firstAttemptAt: now,
    };
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).put({ key, value });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    db.close();
    return { ok: true, key };
  }, fixture);

  if (!result.ok) throw new Error(`could not seed the content fixture: ${result.reason}`);
  if (reload) {
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForTimeout(600);
  }
  return result.key;
}

/**
 * The tours that gate the dashboard's first-run guide, as the app keys them.
 *
 * `spotlight-walkthrough.tsx` reads `osler-walkthrough-v2-<tour>` and treats
 * "1" as completed, so a tour auto-opens only while its key is ABSENT. Seeding
 * them as seen would leave the flow testing a page with no guide on it, and
 * seeding nothing at all leaves the flow depending on a default that another
 * step in the same context can change.
 */
export const TOUR_FLAGS = ["osler-walkthrough-v2-dashboard", "osler-walkthrough-v2-qbank-hub"];

/**
 * Make the first-run guide's preconditions explicit rather than inherited.
 *
 * Removes the completion flags (unseen = the tour opens) and reports what it
 * removed, so a flow can say why the guide is about to appear. The page must
 * already be on the app's origin: localStorage is per origin.
 */
export async function seedToursUnseen(page, flags = TOUR_FLAGS) {
  const result = await page.evaluate((keys) => {
    const removed = [];
    for (const key of keys) {
      if (localStorage.getItem(key) !== null) {
        localStorage.removeItem(key);
        removed.push(key);
      }
    }
    return { removed, stillSet: keys.filter((k) => localStorage.getItem(k) !== null) };
  }, flags);
  if (result.stillSet.length) {
    throw new Error(`the tour flags could not be cleared: ${result.stillSet.join(", ")}`);
  }
  return result.removed;
}

/**
 * Mark every tour as completed, so a flow can test a surface with no guide on
 * it. The inverse of seedToursUnseen, and the precondition for asking "does
 * Escape close this panel" without the tour's own key handler in the same
 * event: the tour's handler closes the panel it opened, and a flow that leaves
 * the tour mounted is testing that path rather than the panel's.
 */
export async function seedToursSeen(page, flags = [...TOUR_FLAGS, "osler-walkthrough-v2-qbank-session", "osler-walkthrough-v2-library", "osler-walkthrough-v2-flashcards", "osler-walkthrough-v2-osce"]) {
  return page.evaluate((keys) => {
    for (const key of keys) localStorage.setItem(key, "1");
    return keys.filter((k) => localStorage.getItem(k) !== "1");
  }, flags);
}

/**
 * The keys in the app's progress store, as a sorted list.
 *
 * Used to assert that something did NOT write: a preview that answers a
 * question must not touch the student's progress, and "the dialog closed" is
 * not the same fact as "nothing was recorded".
 */
export async function progressKeys(page) {
  return page.evaluate(async () => {
    const open = () =>
      new Promise((resolve, reject) => {
        const req = indexedDB.open("osler-db-v1");
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    const db = await open();
    if (!db.objectStoreNames.contains("progress")) {
      db.close();
      return [];
    }
    const keys = await new Promise((resolve, reject) => {
      const tx = db.transaction("progress", "readonly");
      const req = tx.objectStore("progress").getAllKeys();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return keys.map(String).sort();
  });
}

/**
 * How many rows a store holds, for "did this write anything at all".
 *
 * Counted rather than searched when the flow needs to know that SOMETHING
 * arrived: the review id the scheduler chooses is its own business, and a
 * flow that guessed it would assert on the guess.
 */
export async function storeRowCount(page, storeName) {
  return page.evaluate(async (name) => {
    const open = () =>
      new Promise((resolve, reject) => {
        const req = indexedDB.open("osler-db-v1");
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    const db = await open();
    if (!db.objectStoreNames.contains(name)) {
      db.close();
      return -1;
    }
    const count = await new Promise((resolve, reject) => {
      const tx = db.transaction(name, "readonly");
      const req = tx.objectStore(name).count();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return count;
  }, storeName);
}
