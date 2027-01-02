/**
 * The question bank: the screen a student lives in.
 *
 * The hub, a real pack, a real session and a score. The content is the pack the
 * repo ships under `public/osler-content`, served through the stub exactly as
 * the Worker would serve it, so this is the same JSON a student downloads.
 */
import { BASE } from "../lib/harness.mjs";
import { assertDialogOrigin, dialogLocator } from "../lib/dialogs.mjs";
import { CONTENT_FIXTURE, seedContent } from "../lib/fixtures.mjs";

function qidIndexOverrides(hits) {
  return {
    "/v1/content/qbank/qid-index.json": (route) => { hits.push("/v1/content"); return route.fulfill({ status: 404, body: "not found" }); },
    "/osler-content/qbank/qid-index.json": (route) => { hits.push("/osler-content"); return route.fulfill({ status: 404, body: "not found" }); },
  };
}

/** A stateful D1 bank for the Custom-tab launch flow: topics, filtered
 *  questions and server grading, shaped like cloud.ts declares. */
function d1BankOverrides(hits) {
  const questions = [
    { id: "dq1", stem: "A patient with acute heart failure is most likely to show which finding?", options: ["Raised JVP", "Pulsus paradoxus", "Kussmaul breathing"], chapter: "Cardiology", tags: ["Heart failure"], difficulty: "easy" },
    { id: "dq2", stem: "Which ECG change suggests hyperkalaemia?", options: ["Peaked T waves", "U waves", "ST depression"], chapter: "Cardiology", tags: ["ECG"], difficulty: "hard" },
    { id: "dq3", stem: "A sudden focal deficit lasting 20 minutes is most consistent with?", options: ["TIA", "Migraine aura", "Bell palsy"], chapter: "Neurology", tags: ["Stroke"], difficulty: "easy" },
  ];
  const json = (route, body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  return {
    "/topics": (route) => {
      hits.push("topics");
      return json(route, {
        bank: { id: "bank-e2e", name: "E2E Bank", slug: "e2e-bank" },
        total: 3,
        topics: [
          { name: "Cardiology", count: 2, subtopics: [{ name: "Heart failure", count: 1 }, { name: "ECG", count: 1 }] },
          { name: "Neurology", count: 1, subtopics: [{ name: "Stroke", count: 1 }] },
        ],
        difficulties: [{ name: "easy", count: 2 }, { name: "hard", count: 1 }],
      });
    },
    "/questions": (route, url) => {
      hits.push("questions");
      const chapters = url.searchParams.getAll("chapter");
      const picked = questions.filter((q) => chapters.length === 0 || chapters.includes(q.chapter));
      return json(route, {
        bank: { id: "bank-e2e", name: "E2E Bank", slug: "e2e-bank" },
        questions: picked.map((q) => ({ ...q, multiple: false, parentQId: null, questionType: 0, itemIndex: 0 })),
        total: picked.length, page: 1, limit: 20,
      });
    },
    "/answer": (route) => {
      hits.push("answer");
      return json(route, {
        correct: true, correctAnswers: [0], explanation: "Server explanation for this bank question.",
        source: { passRate: 65, sample: 1200 }, bankStats: { answered: 1, correct: 1 },
      });
    },
    "/v1/question-banks": (route) => {
      hits.push("list");
      return json(route, { banks: [{ id: "bank-e2e", slug: "e2e-bank", name: "E2E Bank", questions: 3, available: true }] });
    },
  };
}
const d1BankHits = [];
const noIndexHits = [];
const pathRefHits = [];

const PACK = "quiz-cardiology-acute-coronary";

/**
 * Why the row's details control is not there.
 *
 * "The tracker row has no details control" has been the red on three flows for
 * five runs, and it names a symptom that four different causes produce: the
 * seeded record was not read (so the wrong/flagged tree is empty and the pack
 * row the flow matched is the content browser's), the tree rendered in sessions
 * mode (no details control by design), the row is a question rather than a
 * pack, or the control exists with a name this flow does not know. Each of
 * those is one line of evidence away, so the failure carries the evidence
 * rather than another guess.
 */
async function describeTracker(page, packRow) {
  const treeRows = await page.locator('[role="treeitem"]').count();
  const detailsCount = await page.getByRole("button", { name: /open pack details|فتح تفاصيل الحزمة/i }).count();
  const seeded = await page.evaluate(async () => {
    const open = () => new Promise((resolve, reject) => {
      const req = indexedDB.open("osler-db-v1");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const db = await open();
    if (!db.objectStoreNames.contains("progress")) {
      const names = [...db.objectStoreNames];
      db.close();
      return { store: false, names };
    }
    const count = await new Promise((resolve) => {
      const tx = db.transaction("progress", "readonly");
      const req = tx.objectStore("progress").getAllKeys();
      req.onsuccess = () => resolve(req.result.length);
      req.onerror = () => resolve(-1);
    });
    db.close();
    return { store: true, count };
  }).catch((e) => ({ error: String(e && e.message || e).slice(0, 120) }));
  const rowButtons = await packRow
    .evaluate((el) => {
      const row = el.closest('[role="treeitem"]') || el.parentElement || el;
      return [...row.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") || (b.textContent || "").trim().slice(0, 24) || "(unnamed)");
    })
    .catch(() => null);
  const emptyState = await page.getByText(/no records|no wrong|لا توجد سجلات/i).count();
  const treeText = (await page.locator('[role="tree"]').first().innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 240);
  // Where the matched row lives. If it is the content browser and not the
  // wrong/flagged tree, the tree is empty and its emptiness is the finding.
  const rowWhere = await packRow
    .evaluate((el) => {
      const row = el.closest('[role="treeitem"]') || el;
      const section = row.closest("section, [data-slot], article, .osler-card");
      const heading = section ? (section.querySelector("h1, h2, h3, [role='heading']")?.textContent || "").trim().slice(0, 60) : "";
      return {
        tag: row.tagName.toLowerCase(),
        inTree: Boolean(row.closest('[role="tree"]')),
        section: heading || (section ? section.tagName.toLowerCase() : "(none)"),
        ariaLabel: row.getAttribute("aria-label"),
      };
    })
    .catch(() => null);
  const tabText = (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 320);
  return [
    `matched row: ${JSON.stringify(rowWhere)}`,
    `page text: ${tabText}`,
    `tree rows on screen: ${treeRows}`,
    `"open pack details" controls on the page: ${detailsCount}`,
    `progress store: ${JSON.stringify(seeded)}`,
    `empty state shown: ${emptyState > 0}`,
    `buttons in the matched row: ${JSON.stringify(rowButtons)}`,
    `tree text: ${treeText || "(no tree)"}`,
  ].join("; ");
}


/**
 * Put one wrong attempt on the fixture pack THE APP'S OWN WAY.
 *
 * The tracker's wrong/flagged tree is built from the app's progress cache, and
 * for five runs this suite seeded that record by writing IndexedDB directly.
 * Whatever the app does between the store and the cache - hydration order, the
 * record shape it accepts, a key it scopes - a hand-written row is a guess that
 * fails as "the row has no details control" three screens away. Answering one
 * question in a real session cannot be wrong about the shape: the app writes
 * the record itself, in the form it reads back.
 */
async function seedAttemptOnFixture(page) {
  await page.goto(`${BASE}/qbank/?uid=${encodeURIComponent(CONTENT_FIXTURE.packUid)}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
  // ?uid= auto-opens the launch dialog (a lazy chunk); its Start is the one
  // that commits the session. Matching any "Start" and then re-matching for a
  // confirm that may or may not exist raced the chunk: the second count()
  // could read the still-closing dialog, or nothing, and neither said which.
  const start = page.locator('[data-walkthrough="launch-start"]').first();
  await start.waitFor({ timeout: 90_000 });
  await start.click();
  const group = page.getByRole("radiogroup").first();
  await group.waitFor({ timeout: 60_000 });
  const radios = group.locator('[role="radio"]');
  const count = await radios.count();
  if (!count) throw new Error("the fixture session rendered no choices, so no attempt could be recorded");
  // Index 1 is wrong for q-six (the correct answer is 0), and the tracker's
  // preview hangs off the wrong tree - a correct answer would seed a record and
  // open nothing.
  const wrong = radios.nth(Math.min(1, count - 1));
  // Seeding is idempotent: a flow that retries (the mid-exit reopen does)
  // re-enters here with the session resumed on the already-answered
  // question, whose radios are aria-disabled - clicking one waits out the
  // full locator timeout on a record that already exists.
  if ((await wrong.getAttribute("aria-checked")) === "true") return;
  await wrong.click();
  await page.waitForTimeout(800);
}


/** Start a session on the fixture pack and wait until a question is on screen. */
async function startSessionOnFixture(page) {
  await page.goto(`${BASE}/qbank/?uid=${encodeURIComponent(CONTENT_FIXTURE.packUid)}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
  // ?uid= auto-opens the launch dialog (a lazy chunk); its Start is the one
  // that commits the session. Matching any "Start" and then re-matching for a
  // confirm that may or may not exist raced the chunk: the second count()
  // could read the still-closing dialog, or nothing, and neither said which.
  const start = page.locator('[data-walkthrough="launch-start"]').first();
  await start.waitFor({ timeout: 90_000 });
  await start.click();
  const group = page.getByRole("radiogroup").first();
  await group.waitFor({ timeout: 60_000 });
  return group;
}

/** One progress record, as the app stored it. */
async function progressRecord(page, key) {
  return page.evaluate(async (needle) => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("osler-db-v1");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    if (!db.objectStoreNames.contains("progress")) {
      db.close();
      return null;
    }
    const row = await new Promise((resolve) => {
      const tx = db.transaction("progress", "readonly");
      const get = tx.objectStore("progress").get(needle);
      get.onsuccess = () => resolve(get.result ?? null);
      get.onerror = () => resolve(null);
    });
    db.close();
    return row && typeof row === "object" && "value" in row ? row.value : row;
  }, key);
}

/** Open the tracker's preview sheet on the fixture pack and return it. */
async function openTrackerPreview(page) {
  await seedAttemptOnFixture(page);
  await page.goto(`${BASE}/qbank/?tab=tracker`, { waitUntil: "domcontentloaded", timeout: 120_000 });
  // The tracker row is a treeitem (tracker-tree.tsx), not a button: asking
  // for a button named for the pack matched nothing on a correctly rendered
  // tracker, and three sheet flows waited out their timeouts on it.
  const packRow = page.getByRole("treeitem", { name: new RegExp(CONTENT_FIXTURE.packTitle, "i") }).first();
  // A bare locator timeout here hid the cause for three flows: the seeded
  // attempt leaves an active session, and auto-restore used to pull the
  // ?tab=tracker arrival back into the quiz, so the hub never painted. If
  // the row does not come, say what screen did.
  const rowFound = await packRow.waitFor({ timeout: 60_000 }).then(() => true).catch(() => false);
  if (!rowFound) {
    throw new Error(`the tracker never showed the fixture pack row - ${await describeTracker(page, packRow)}`);
  }
  const details = page.getByRole("button", { name: /open pack details|فتح تفاصيل الحزمة/i }).first();
  if (!(await details.count())) throw new Error(`the tracker row has no details control - ${await describeTracker(page, packRow)}`);
  // The control's rect is captured BEFORE the click: once the sheet is open
  // the modal marks the page behind it aria-hidden, so a role locator for
  // the details control stops resolving at all - measuring it afterwards
  // read that as "no box", however long the wait. The row does not move
  // under the overlay, so the pre-open rect is where the control still is.
  // Scroll first, though: the locator click scrolls the row into view, and
  // a rect captured before that scroll pointed below the viewport - the
  // reopen click landed on <html> and the sheet closed anyway.
  await details.scrollIntoViewIfNeeded();
  const detailsBox = await details.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  }).catch(() => null);
  await details.click();
  const sheet = page.locator('[data-slot="sheet-content"]').first();
  await sheet.waitFor({ timeout: 20_000 });
  await page.waitForTimeout(500);
  return { sheet, details, detailsBox };
}

/**
 * Record pointer samples so the release speed the gesture produced can be
 * reported. This is not the hook's own velocity - framer computes that from
 * its own samples - so it is named "observed" everywhere it appears: a case
 * that passes with a release speed of zero is passing for the wrong reason.
 */
async function startPointerTrace(page) {
  await page.evaluate(() => {
    window.__e2ePointer = [];
    window.addEventListener(
      "pointermove",
      (e) => window.__e2ePointer.push({ t: e.timeStamp, x: e.clientX }),
      true,
    );
  });
}

async function observedVelocity(page) {
  return page.evaluate(() => {
    const samples = window.__e2ePointer || [];
    if (samples.length < 2) return 0;
    const last = samples[samples.length - 1];
    const windowStart = last.t - 100;
    const recent = samples.filter((s) => s.t >= windowStart);
    const first = recent[0];
    const dt = (last.t - first.t) / 1000;
    if (dt <= 0) return 0;
    return Math.round((last.x - first.x) / dt);
  });
}

/**
 * The Q-Bank tab strip at phone width.
 *
 * Cram became a Review tab inside the hub, so the strip can now carry five
 * tabs: the base three plus Review (when a weighted file exists) and Exams
 * (when the engine is on). At 390px five of them run past the container, and
 * the failure mode is a label wrapping to a second line - which changes the
 * strip's height and breaks the scroll-away reserve underneath it. The static
 * guard (test:qbank-tab-strip) pins the classes; this pins what the browser
 * actually did with them, and photographs it at the width where it matters.
 */
const tabStripFlow = {
  name: "the qbank tab strip stays one row at phone width",
  covers: ["/qbank"],
  role: "student",
  route: "/qbank",
  async run({ page }) {
    const shots = [];
    const problems = [];
    for (const [tag, size] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1280, height: 900 }]]) {
      await page.setViewportSize(size);
      await page.goto(`${BASE}/qbank/?tab=review`, { waitUntil: "domcontentloaded", timeout: 120_000 });
      await page.waitForFunction(() => { const nav = document.querySelector('nav[data-walkthrough="qbank-tabs"]'); return !!nav && [...nav.querySelectorAll("button, a")].some((el) => /review/i.test(el.textContent || "")); }, null, { timeout: 30_000 }).catch(() => {});
      const path = `/tmp/e2e-ui-shots/qbank-tab-strip-${tag}.png`;
      await page.screenshot({ path }).catch(() => {});
      shots.push(path);

      const strip = await page.evaluate(() => {
        const nav = document.querySelector('nav[data-walkthrough="qbank-tabs"]');
        if (!nav) return { missing: true };
        const tabs = [...nav.querySelectorAll("button, a")].filter((el) => el.getBoundingClientRect().height > 0);
        const tops = tabs.map((el) => Math.round(el.getBoundingClientRect().top));
        return {
          missing: false,
          tabs: tabs.length,
          labels: tabs.map((el) => (el.textContent || "").replace(/\s+/g, " ").trim()),
          rows: new Set(tops).size,
          wrapped: nav.scrollHeight > nav.clientHeight + 1,
          scrolls: nav.scrollWidth > nav.clientWidth + 1,
          height: Math.round(nav.getBoundingClientRect().height),
        };
      });

      if (strip.missing) problems.push(`${tag}: no nav[data-walkthrough="qbank-tabs"] on the hub`);
      else {
        if (strip.rows !== 1) problems.push(`${tag}: the tabs sit on ${strip.rows} rows (${strip.labels.join(" | ")})`);
        if (strip.wrapped) problems.push(`${tag}: the strip grew taller than one row (${strip.height}px, wrapped)`);
        // The strip's hard case is the Review tab being there at all: the gate
        // is "some file in the tree carries a weight", and a fixture without
        // one draws four tabs and tests nothing about five.
        if (!strip.labels.some((label) => /review/i.test(label))) {
          problems.push(`${tag}: the strip has no Review tab, so the five-tab case was never drawn (${strip.labels.join(" | ")})`);
        }
      }
    }
    if (problems.length) throw new Error(`the tab strip does not fit: ${problems.join("; ")}`);
    return `one row at 390px and 1280px; ${shots.join(", ")}`;
  },
};

/**
 * Wait for the Build from IDs card to reach a terminal state, and say which.
 *
 * The card resolves pasted refs against an index it fetches on first use, and
 * that fetch has a fifteen-second timeout of its own. Reading the card after a
 * fixed 900ms measured the "Checking IDs…" state and called it a missing
 * summary - the card was never wrong, the flow simply read it before its own
 * wait could finish. So: poll for a terminal state with a budget ABOVE the
 * card's timeout, and if neither state arrives, fail naming what was on screen
 * rather than reporting the first thing that did not match.
 *
 * Terminal states, from src/components/osler/qbank/id-builder.tsx and its i18n:
 *   summary     - "{matched} of {total} IDs matched"   (indexState ready)
 *   unavailable - "This instance has no question index yet…"  (indexState unavailable)
 */
async function waitForIdsCardTerminal(card, { budgetMs = 25_000, label = "the Build from IDs card" } = {}) {
  const deadline = Date.now() + budgetMs;
  let text = "";
  let slowSeen = false;
  while (Date.now() < deadline) {
    text = (await card.innerText().catch(() => "")).replace(/\s+/g, " ");
    if (/\d+ of \d+ IDs matched/i.test(text)) return { kind: "summary", text };
    if (/no question index yet/i.test(text)) return { kind: "unavailable", text };
    if (/taking longer than usual/i.test(text)) slowSeen = true;
    await card.page().waitForTimeout(250);
  }
  const stuck = slowSeen ? " (it reached the slow-lookup state and stayed there)" : "";
  throw new Error(
    `${label} reached neither a summary nor a could-not-check state within ${Math.round(budgetMs / 1000)}s${stuck}; it read: ${text.slice(0, 260)}`,
  );
}

/**
 * The Review tab's dynamic load must not move the student's place.
 *
 * Rows mount in chunks as the sentinel scrolls into range. The scroll
 * effect used to follow the cursor on every window growth, so a student
 * who had clicked/keyboarded to a row and then scrolled down was yanked
 * back to that row the moment the next chunk mounted — a flicker that
 * only happened sometimes (only once the cursor had moved). The fixture
 * pack ships two questions, far under one chunk, so this flow serves a
 * 240-question pack of its own: click row 2, scroll to the end of the
 * rendered chunk, and the chunk that mounts must leave the viewport
 * where the student put it. End must still land on the last row, which
 * is the growth the pending-scroll path exists for.
 */
function reviewChunkOverrides() {
  const questions = Array.from({ length: 240 }, (_, i) => ({
    id: `q-${i + 1}`,
    question: `Review question ${i + 1}: which finding best fits this ordinary clinical stem number ${i + 1}?`,
    choices: [`Correct option ${i + 1}`, "Distractor one", "Distractor two", "Distractor three"],
    correct: 0,
    explanation: `Explanation ${i + 1}: the correct option fits because the stem points to it directly.`,
  }));
  const json = (route, body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  return {
    "/v1/content-manifests/qbank/manifest.json": (route) => json(route, {
      type: "qbank",
      items: [{
        uid: "quiz-ui-fixture", title: "UI Fixture", type: "quiz", path: "ui-fixture/",
        files: ["questions.json"], images: [], items: [], packCount: 1,
        questionCount: questions.length, itemCount: questions.length, tags: [], reviewWeight: 3,
      }],
    }),
    "/v1/content/qbank/ui-fixture/questions.json": (route) =>
      json(route, { type: "quiz", title: "UI Fixture", questions }),
  };
}

const reviewDynamicLoadFlow = {
  name: "review dynamic load keeps the student's place, End still lands",
  covers: ["/qbank"],
  role: "student",
  route: "/qbank",
  overrides: reviewChunkOverrides(),
  async run({ page }) {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`${BASE}/qbank/?tab=review`, { waitUntil: "domcontentloaded", timeout: 120_000 });
    const rows = () => page.evaluate(() =>
      [...document.querySelectorAll('[data-walkthrough="qbank-review"] li')]
        .filter((li) => li.querySelector("[data-qid-chip]")).length);
    await page.waitForFunction(() =>
      [...document.querySelectorAll('[data-walkthrough="qbank-review"] li')]
        .filter((li) => li.querySelector("[data-qid-chip]")).length >= 60,
    null, { timeout: 60_000 });
    const initial = await rows();
    if (initial >= 240) throw new Error(`the review list mounted all ${initial} rows at once, so no dynamic load was tested`);
    // Move the cursor off row 1, then scroll to the end of the chunk.
    await page.evaluate(() => {
      const list = [...document.querySelectorAll('[data-walkthrough="qbank-review"] li')]
        .filter((li) => li.querySelector("[data-qid-chip]"));
      list[1].click();
    });
    await page.waitForTimeout(300);
    await page.evaluate(() => {
      const scroller = [...document.querySelectorAll('[data-walkthrough="qbank-review"] div')]
        .find((d) => d.scrollHeight > d.clientHeight + 100 && getComputedStyle(d).overflowY === "auto");
      scroller.scrollTop = scroller.scrollHeight;
    });
    await page.waitForFunction((before) =>
      [...document.querySelectorAll('[data-walkthrough="qbank-review"] li')]
        .filter((li) => li.querySelector("[data-qid-chip]")).length > before,
    initial, { timeout: 30_000 });
    await page.waitForTimeout(700);
    const after = await page.evaluate(() => {
      const scroller = [...document.querySelectorAll('[data-walkthrough="qbank-review"] div')]
        .find((d) => d.scrollHeight > d.clientHeight + 100 && getComputedStyle(d).overflowY === "auto");
      const list = [...document.querySelectorAll('[data-walkthrough="qbank-review"] li')]
        .filter((li) => li.querySelector("[data-qid-chip]"));
      const box = scroller.getBoundingClientRect();
      return {
        rows: list.length,
        scrollTop: Math.round(scroller.scrollTop),
        firstVisible: list.findIndex((li) => li.getBoundingClientRect().bottom > box.top + 40) + 1,
        active: list.findIndex((li) => li.getAttribute("aria-current")) + 1,
      };
    });
    const shot = "/tmp/e2e-ui-shots/qbank-review-dynamic-load.png";
    await page.screenshot({ path: shot }).catch(() => {});
    if (after.active !== 2 || after.firstVisible < 30 || after.scrollTop < 1000) {
      throw new Error(
        `dynamic load moved the student: rows ${initial}->${after.rows}, scrollTop ${after.scrollTop}, ` +
        `first visible row ${after.firstVisible}, cursor row ${after.active} (screenshot ${shot})`,
      );
    }
    await page.keyboard.press("End");
    await page.waitForFunction(() => {
      const list = [...document.querySelectorAll('[data-walkthrough="qbank-review"] li')]
        .filter((li) => li.querySelector("[data-qid-chip]"));
      const active = list.find((li) => li.getAttribute("aria-current"));
      if (!active || list.indexOf(active) !== list.length - 1) return false;
      const r = active.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= innerHeight + 4;
    }, null, { timeout: 30_000 });
    return `chunk ${initial}->${after.rows} rows kept scrollTop ${after.scrollTop} (first visible ${after.firstVisible}, cursor 2); End landed on row 240; ${shot}`;
  },
};

export const qbankSpec = {
  name: "qbank",
  role: "student",
  flows: [
    {
      name: "a question bank card in Content opens Custom preselected, with a topic selector into the quiz view",
      covers: ["/qbank"],
      role: "student",
      route: "/qbank",
      overrides: d1BankOverrides(d1BankHits),
      async run({ page }) {
        const shots = [];
        await page.setViewportSize({ width: 1280, height: 900 });
        // The bank is a card in the Content tab; tapping it goes straight
        // to Custom with the bank already ticked.
        await page.goto(`${BASE}/qbank/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        const bankCard = page.locator('[data-slot="question-bank-card"]').first();
        await bankCard.waitFor({ timeout: 60_000 });
        const contentText = (await page.locator("body").innerText()).replace(/\s+/g, " ");
        if (/\bD1\b/.test(contentText)) throw new Error("the Content tab shows the storage name to the student");
        await bankCard.getByRole("button", { name: /E2E Bank/ }).click({ timeout: 10_000 });
        const builder = page.locator('[data-slot="d1-custom-builder"]').first();
        await builder.waitFor({ timeout: 60_000 });
        await builder.scrollIntoViewIfNeeded().catch(() => {});
        const bankBox = builder.getByRole("checkbox", { name: "E2E Bank" });
        if ((await bankBox.getAttribute("aria-checked")) !== "true") {
          throw new Error("arriving from the Content card did not preselect the bank in Custom");
        }
        const customText = (await page.locator("body").innerText()).replace(/\s+/g, " ");
        if (/\bD1\b/.test(customText)) throw new Error("the Custom tab shows the storage name to the student");
        await builder.getByText("Cardiology").first().waitFor({ timeout: 15_000 });
        const treeText = (await builder.innerText()).replace(/\s+/g, " ");
        if (!/Cardiology \(2\)/.test(treeText) || !/Neurology \(1\)/.test(treeText)) {
          throw new Error(`topic counts missing from the selector: ${treeText.slice(0, 300)}`);
        }
        // Expand subtopics, then narrow to Cardiology only.
        await builder.getByRole("button", { name: /subtopics of cardiology/i }).click({ timeout: 5_000 });
        await builder.getByText("Heart failure").first().waitFor({ timeout: 5_000 });
        await builder.getByRole("checkbox", { name: "Neurology" }).click({ timeout: 5_000 });
        await page.waitForTimeout(300);
        for (const [tag, size] of [["desktop", { width: 1280, height: 900 }], ["phone", { width: 390, height: 844 }]]) {
          await page.setViewportSize(size);
          await builder.scrollIntoViewIfNeeded().catch(() => {});
          await page.waitForTimeout(300);
          const path = `/tmp/e2e-ui-shots/qbank-d1-custom-${tag}.png`;
          await page.screenshot({ path }).catch(() => {});
          shots.push(path);
        }
        await page.setViewportSize({ width: 1280, height: 900 });
        // One piece: no separate bank Start — the bank counts in the page
        // Test Summary and the shared Start button launches it.
        if (await page.getByRole("button", { name: /start bank test/i }).count()) {
          throw new Error("a separate Start bank test button still exists");
        }
        const summaryText = (await page.locator("body").innerText()).replace(/\s+/g, " ");
        if (!/Question banks 1/.test(summaryText) || !/Total Available 2/.test(summaryText)) {
          throw new Error(`bank selection missing from Test Summary: ${summaryText.slice(0, 400)}`);
        }
        await page.getByRole("button", { name: /start custom session/i }).click({ timeout: 10_000 });
        // Normal quiz view, Cardiology only, key-stripped until graded.
        await page.getByText(/heart failure is most likely|hyperkalaemia/i).first().waitFor({ timeout: 30_000 });
        const quizText = (await page.locator("body").innerText()).replace(/\s+/g, " ");
        if (/focal deficit/i.test(quizText)) throw new Error("a Neurology question leaked into a Cardiology-only test");
        const firstChoice = page.locator('[role="radio"]').first();
        await firstChoice.click({ timeout: 10_000 });
        const submit = page.getByRole("button", { name: /^submit/i }).first();
        if (await submit.count()) await submit.click({ timeout: 5_000 }).catch(() => {});
        await page.getByText(/65% of other candidates/i).first().waitFor({ timeout: 15_000 });
        const shotPath = "/tmp/e2e-ui-shots/qbank-d1-quizview-desktop.png";
        await page.screenshot({ path: shotPath }).catch(() => {});
        shots.push(shotPath);
        for (const hit of ["list", "topics", "questions", "answer"]) {
          if (!d1BankHits.includes(hit)) throw new Error(`the bank ${hit} endpoint was never called (${d1BankHits.join(",")})`);
        }
        return `topic selector narrowed to Cardiology, server graded in quiz view; ${shots.join(", ")}`;
      },
    },
    {
      name: "the Create tab offers Build from IDs, and says when the instance has no index",
      covers: ["/qbank"],
      role: "student",
      route: "/qbank",
      async run({ page }) {
        // The card is new, so this is the first time it is seen at all: the
        // picture at both widths is the point, plus the honest state for an
        // instance whose content predates the index.
        const problems = [];
        const shots = [];
        for (const [tag, size] of [["desktop", { width: 1280, height: 900 }], ["phone", { width: 390, height: 844 }]]) {
          await page.setViewportSize(size);
          await page.goto(`${BASE}/qbank/?tab=create`, { waitUntil: "domcontentloaded", timeout: 120_000 });
          const card = page.locator('[data-walkthrough="qbank-create-ids"]').first();
          const found = await card.waitFor({ timeout: 60_000 }).then(() => true).catch(() => false);
          if (!found) {
            const text = (await page.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 240);
            problems.push(`${tag}: no Build from IDs card on the Create tab: ${text}`);
            continue;
          }
          await card.scrollIntoViewIfNeeded().catch(() => {});
          await page.waitForTimeout(400);
          const path = `/tmp/e2e-ui-shots/qbank-ids-card-${tag}.png`;
          await page.screenshot({ path }).catch(() => {});
          shots.push(path);

          const text = (await card.innerText()).replace(/\s+/g, " ");
          if (!/build from ids/i.test(text)) problems.push(`${tag}: the card does not say "Build from IDs"`);
          const box = card.locator("textarea").first();
          if (!(await box.count())) problems.push(`${tag}: the card has no paste box`);

          // A real ref from the generated index, so the summary is exercised.
          await box.fill("cardiology/acute-coronary#q-ac-001\nnot-a-real-id");
          // Wait for the card's own terminal state, not a fixed pause: its index
          // fetch may take up to fifteen seconds before it can say anything.
          const settled = await waitForIdsCardTerminal(card, { label: `${tag}: the Build from IDs card` });
          const after = settled.text;
          if (settled.kind === "unavailable") {
            // Not a card defect and not a summary mismatch: the index the flow
            // resolves against is not being served, so the fixture route is the
            // problem and this flow cannot say anything about matching.
            problems.push(`${tag}: the card could not check anything - the index is not being served: ${after.slice(0, 200)}`);
            continue;
          }
          // One of the two pasted refs is a real key in the generated index, so
          // the summary has to report at least one match: "0 of 2 IDs matched"
          // is the shape a broken fixture produces, and it would otherwise
          // satisfy a summary check that only looks for the sentence.
          if (!/[1-9]\d* of 2 IDs matched/i.test(after)) problems.push(`${tag}: the real ref did not resolve against the shipped index: ${after.slice(0, 200)}`);
          if (!/not found|not an id/i.test(after)) problems.push(`${tag}: an unresolvable entry was not reported: ${after.slice(0, 200)}`);
          const path2 = `/tmp/e2e-ui-shots/qbank-ids-card-${tag}-pasted.png`;
          await page.screenshot({ path: path2 }).catch(() => {});
          shots.push(path2);
        }
        if (problems.length) throw new Error(`the Build from IDs card did not render: ${problems.join("; ")}`);
        return `card renders and resolves refs; ${shots.join(", ")}`;
      },
    },
    {
      name: "Build from IDs says there is no index when a bare id needs one",
      covers: ["/qbank"],
      role: "student",
      route: "/qbank",
      overrides: qidIndexOverrides(noIndexHits),
      async run({ page }) {
        noIndexHits.length = 0;
        // `overrides` only reaches /v1 paths - the world installs its routes on
        // `**/v1/**` - so the local fallback the card tries next has to be
        // stubbed on the page itself. Without this the index arrived from
        // /osler-content/qbank/qid-index.json and the card resolved the bare id
        // from the shipped file: the run that first showed "0 of 1 IDs matched"
        // instead of "no index" was this, not the card.
        await page.route("**/osler-content/qbank/qid-index.json*", (route) =>
          route.fulfill({ status: 404, body: "not found" }),
        );
        // Every request that could be the index, whatever path it takes. The
        // first version of this flow stubbed two paths and still watched the
        // card match an id, which means the index arrived from somewhere
        // neither of them covers - so the flow records what it asked for and
        // says so, instead of guessing a third time.
        const indexRequests = [];
        page.on("request", (request) => {
          const url = request.url();
          if (url.includes("qid-index")) indexRequests.push(url.replace(/^https?:\/\/[^/]+/, ""));
        });
        await page.setViewportSize({ width: 1280, height: 900 });
        await page.goto(`${BASE}/qbank/?tab=create`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        const card = page.locator('[data-walkthrough="qbank-create-ids"]').first();
        await card.waitFor({ timeout: 60_000 });
        const box = card.locator("textarea").first();
        // A BARE id, not a path: "12-0042" carries no location, so the only
        // way to resolve it is the index. The path form is tested in the flow
        // above, which resolves from the content tree whether or not the index
        // answers - both are real things a person pastes, and they take
        // different paths through the card.
        await box.fill("12-0042");
        // Same terminal-state wait as the flow above, for the same reason: the
        // index fetch has its own fifteen-second timeout, and this flow's
        // override answers 404 immediately but the card still has to reach the
        // state that says so.
        const settled = await waitForIdsCardTerminal(card, { label: "the Build from IDs card with no index" });
        const path = "/tmp/e2e-ui-shots/qbank-ids-card-no-index.png";
        await page.screenshot({ path }).catch(() => {});
        // An override that never fires is a fixture that tests nothing, so the
        // flow proves it was hit before it believes anything the card says.
        if (!noIndexHits.length) {
          throw new Error("the no-index override never fired: the card did not request either qid-index path this flow stubs, so the flow was reading whatever index the build ships");
        }
        if (settled.kind !== "unavailable") {
          throw new Error(
            `with the index route answering 404 the card showed a summary instead of saying it could not check: ${settled.text.slice(0, 260)}. ` +
              `Index requests seen: ${indexRequests.join(" ; ") || "none"}. Overrides that fired: ${noIndexHits.join(" ; ") || "none"}.`,
          );
        }
        return `no-index state says it plainly; ${path}`;
      },
    },
    {
      name: "a self-describing ref resolves from the tree even with no index",
      covers: ["/qbank"],
      role: "student",
      route: "/qbank",
      overrides: qidIndexOverrides(pathRefHits),
      async run({ page }) {
        pathRefHits.length = 0;
        await page.setViewportSize({ width: 1280, height: 900 });
        await page.goto(`${BASE}/qbank/?tab=create`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        const card = page.locator('[data-walkthrough="qbank-create-ids"]').first();
        await card.waitFor({ timeout: 60_000 });
        await card.locator("textarea").first().fill("cardiology/acute-coronary#q-ac-001");
        const settled = await waitForIdsCardTerminal(card, { label: "the Build from IDs card with a path ref and no index" });
        // The counterpart to the bare-id flow: this ref carries its own
        // location, so it resolves from the content tree whether or not the
        // index answers. If it ever starts reporting "could not check", the
        // card has begun requiring the index for a ref that does not need it.
        if (settled.kind !== "summary" || !/1 of 1 IDs matched/i.test(settled.text)) {
          throw new Error(`a path ref did not resolve without the index: ${settled.text.slice(0, 260)}`);
        }
        return `path ref resolved with the index unavailable (${pathRefHits.length} index override(s) fired): ${settled.text.slice(0, 120)}`;
      },
    },
    tabStripFlow,
    {
      name: "the first tap on a pack card corner opens the pack (412px)",
      covers: ["/qbank"],
      route: "/qbank",
      async run({ page, waitForText }) {
        // QC round 2 (2027-01-01): the stretched-link hit area followed
        // the card's 16px corner radius, so a tap on the extreme corner
        // landed on the grid behind the card and did nothing. The corner
        // belongs to the card.
        await page.setViewportSize({ width: 412, height: 915 });
        await page.goto(`${BASE}/qbank/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        await waitForText(page, /q-bank studio/i, { timeout: 60_000 });
        // The pack displays its authored meta.title (Arabic), not the
        // English folder name, since #1117.
        const title = page.getByRole("button", { name: /اختبار سريري بالعربية/ }).first();
        await title.waitFor({ timeout: 30_000 });
        const card = await page.evaluate(() => {
          const btn = [...document.querySelectorAll("button.osler-stretched-link")]
            .find((b) => /اختبار سريري بالعربية/.test(b.textContent || ""));
          const el = btn?.closest("div.relative");
          if (!el) return null;
          el.scrollIntoView({ block: "center" });
          const r = el.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + 3, r.top + 3);
          return { x: r.left, y: r.top, hitIsTitle: hit === btn, hit: hit ? hit.tagName : "none" };
        });
        if (!card) throw new Error("the Arabic sample pack card (اختبار سريري بالعربية) was not found");
        if (!card.hitIsTitle) {
          throw new Error(`the card corner hit-tests to ${card.hit}, not the card's stretched button`);
        }
        await page.mouse.click(card.x + 4, card.y + 4);
        const opened = await page.waitForFunction(
          () => /uid=/.test(location.search) || /start|questions/i.test(document.body.innerText) && !/browse packs and pick/i.test(document.body.innerText),
          null, { timeout: 15_000 },
        ).then(() => true).catch(() => false);
        if (!opened) throw new Error(`corner tap did not open the pack; still at ${page.url()}`);
        return "corner hit-tests to the card and the first corner tap opened the pack";
      },
    },
    reviewDynamicLoadFlow,
    {
      name: "the hub lists the packs the instance ships",
      covers: ["/qbank"],
      route: "/qbank",
      async run({ page, waitForText }) {
        await page.goto(`${BASE}/qbank/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        await waitForText(page, /q-bank studio/i, { timeout: 60_000 });
        // Wait for the PACK, not for one read of the body text. The packs load
        // after the studio shell paints, so a single innerText taken once the
        // heading appeared measured the shell and reported "the hub does not
        // list Cardiology" for a hub that lists it a moment later.
        for (const pack of ["Cardiology", "اختبار سريري بالعربية"]) {
          const control = page.getByRole("button", { name: new RegExp(pack, "i") }).first();
          const found = await control.waitFor({ timeout: 30_000 }).then(() => true).catch(() => false);
          if (!found) {
            const shown = (await page.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 300);
            throw new Error(`the hub does not list ${pack} after 30s: ${shown}`);
          }
        }
        const text = (await page.locator("body").innerText()).replace(/\s+/g, " ");
        if (!/\d+\s+(questions|packs)/i.test(text)) throw new Error("no pack shows its question count");
        return "packs listed with counts";
      },
    },
    {
      name: "a session starts, takes answers and reports a score",
      covers: ["/qbank", "/qbank/history"],
      route: "/qbank",
      async run({ page, waitForText }) {
        // This flow used to take 440s and report "answered 15" for a
        // six-question session in which exactly one answer registered. The
        // player keeps the neighbouring questions mounted beside the current
        // one, rendered non-interactive, so the first [role="radio"] in the
        // DOM is a disabled choice of a question that is not on screen:
        // every click on it waited out Playwright's 30s default timeout,
        // a .catch(() => {}) swallowed the failure, and `answered` was
        // incremented anyway. Fourteen swallowed timeouts is the 440s, and
        // the score at the end was real, which is why nobody looked.
        // So: only a visible, enabled choice is clicked, every click has a
        // short timeout and no catch, an answer counts only once the choice
        // reads aria-checked, and the loop is bounded by the session's own
        // counter instead of a guessed fifteen.
        await page.goto(`${BASE}/qbank/?uid=${PACK}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        const start = page.locator('[data-walkthrough="launch-start"]').first();
        await start.waitFor({ timeout: 90_000 });
        await start.click({ timeout: 10_000 });
        const counter = async () => {
          const text = (await page.locator("body").innerText()).replace(/\s+/g, " ");
          const match = text.match(/question\s+(\d+)\s+of\s+(\d+)/i) || text.match(/سؤال\s+(\d+)\s+من\s+(\d+)/i);
          return match ? { at: Number(match[1]), total: Number(match[2]) } : null;
        };
        const choices = page.locator('[role="radio"]:visible:not([disabled])');
        await choices.first().waitFor({ timeout: 60_000 });
        const opening = await counter();
        if (!opening) throw new Error("the session shows no question counter, so its length cannot bound the answering loop");
        let answered = 0;
        for (let step = 0; step < opening.total; step++) {
          const before = await counter();
          if (!before) throw new Error(`the question counter vanished after ${answered} answer(s)`);
          const option = choices.first();
          if (!(await option.count())) {
            throw new Error(`question ${before.at} of ${before.total} shows no enabled choice to answer`);
          }
          // Checked choices before the click, so registration is a change
          // and not a leftover: the neighbouring panels keep earlier answers
          // mounted and checked, and "some choice is checked" would pass on
          // those alone.
          const checkedBefore = await page.locator('[role="radio"][aria-checked="true"]').count();
          await option.click({ timeout: 5_000 });
          // The answer counts when the choice says it registered, not when
          // the click was dispatched: a click the app ignored is the exact
          // failure the swallowed timeouts hid.
          const registered = await page
            .waitForFunction(
              (beforeCount) =>
                document.querySelectorAll('[role="radio"][aria-checked="true"]').length > beforeCount,
              checkedBefore,
              { timeout: 5_000 },
            )
            .then(() => true)
            .catch(() => false);
          if (!registered) {
            throw new Error(`answering question ${before.at} of ${before.total} registered nothing: no choice reads aria-checked after the click`);
          }
          answered += 1;
          if (before.at >= before.total) break;
          const next = page.locator('[data-walkthrough="qbank-next"]:visible').first();
          if (!(await next.count())) {
            throw new Error(`no Next control on question ${before.at} of ${before.total} after answering it`);
          }
          await next.click({ timeout: 5_000 });
          const advanced = await page
            .waitForFunction(
              (at) => {
                const text = document.body.innerText.replace(/\s+/g, " ");
                const match = text.match(/question\s+(\d+)\s+of\s+\d+/i) || text.match(/سؤال\s+(\d+)\s+من\s+\d+/i);
                return match !== null && Number(match[1]) > at;
              },
              before.at,
              { timeout: 5_000 },
            )
            .then(() => true)
            .catch(() => false);
          if (!advanced) {
            throw new Error(`Next on question ${before.at} of ${before.total} did not advance the session`);
          }
        }
        if (answered !== opening.total) {
          throw new Error(`answered ${answered} of ${opening.total} questions before the session ended`);
        }
        const submit = page.locator('[data-walkthrough="qbank-next"]:visible').first();
        if (!(await submit.count())) throw new Error(`no submit control after ${answered} answer(s)`);
        await submit.click({ timeout: 5_000 });
        // Not conditional: an absent confirmation has to fail here rather
        // than skip the check, which is how this flow passed on a tree with no
        // data-origin at all.
        const submitDialog = dialogLocator(page);
        try {
          await submitDialog.first().waitFor({ timeout: 15_000 });
        } catch {
          // the assertion below names the absence in its own words
        }
        await assertDialogOrigin(submitDialog, "the submit confirmation");
        const dialogConfirm = submitDialog.getByRole("button", { name: /submit|end|finish|إنهاء/i }).first();
        if (!(await dialogConfirm.count())) throw new Error("the submit confirmation has no confirm control");
        await dialogConfirm.click({ timeout: 5_000 });
        const text = await waitForText(page, /%|score|correct|النتيجة/i, { timeout: 30_000 });
        if (!/%|\d+\s*\/\s*\d+/.test(text)) throw new Error(`no score on the result screen: ${text.slice(0, 240)}`);
        return `answered ${answered} of ${opening.total}, score shown`;
      },
    },
    {
      name: "the studio tabs switch to the tracker and exams",
      covers: ["/qbank"],
      route: "/qbank",
      async run({ page }) {
        // The tab row belongs to the HUB, not to an open pack. Opening a pack
        // replaces the hub with the player, which is why "the open pack has no
        // /tracker/i control" was true and meant nothing: the flow was looking
        // for a control on a screen that does not have it.
        await page.goto(`${BASE}/qbank/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        // The hub tabs are role="tab" (home-view.tsx), and the tracker tab's
        // name carries its in-progress badge when one exists.
        const trackerTab = page.getByRole("tab", { name: /^tracker\b/i }).first();
        await trackerTab.waitFor({ timeout: 60_000 });
        await trackerTab.click();
        await page.waitForTimeout(900);
        const trackerPane = page.locator('[data-walkthrough="qbank-tracker"]');
        if (!(await trackerPane.count())) throw new Error("the tracker tab did not open the tracker pane");

        const examsTab = page.getByRole("tab", { name: /^exams\b/i }).first();
        if (!(await examsTab.count())) {
          // Exams is gated behind a flag; without it the row is Content, Create
          // and Tracker, and asserting a fourth tab would be asserting a build
          // option rather than the app.
          return "tracker tab opened; exams tab not offered on this build";
        }
        await examsTab.click();
        await page.waitForTimeout(900);
        const text = (await page.locator("body").innerText()).replace(/\s+/g, " ");
        if (!/exam/i.test(text)) throw new Error("the exams tab rendered nothing about exams");
        return "tracker and exams tabs opened on the hub";
      },
    },
    {
      name: "pausing a session stops it and resuming returns to the same question",
      covers: ["/qbank"],
      route: "/qbank",
      viewport: { width: 1400, height: 900 },
      async run({ page }) {
        await startSessionOnFixture(page);
        const counter = async () => {
          const text = (await page.locator("body").innerText()).replace(/\s+/g, " ");
          const m = text.match(/question\s+(\d+)\s+of\s+(\d+)/i) || text.match(/سؤال\s+(\d+)\s+من\s+(\d+)/i);
          return m ? m[0] : null;
        };
        const before = await counter();
        if (!before) throw new Error("the session shows no question counter, so pausing cannot be checked against it");
        const pause = page.getByRole("button", { name: /^\s*pause\s*$/i }).first();
        if (!(await pause.count())) throw new Error("the session has no Pause control");
        await pause.click();
        // A paused session is a modal state: the pause lock covers the
        // header (its Resume icon is inert behind the overlay), so the
        // way back is the dialog's own Resume button, and the question
        // behind it must not answer to the keyboard.
        const pauseDialog = page.getByRole("dialog", { name: /test paused/i }).first();
        const resume = pauseDialog.getByRole("button", { name: /resume/i }).first();
        const paused = await resume.waitFor({ timeout: 15_000 }).then(() => true).catch(() => false);
        if (!paused) {
          throw new Error("pressing Pause left no Resume control: the session did not enter its paused state");
        }
        // Keyboard must not move the session while it is paused - the guard that
        // makes pausing mean anything.
        await page.keyboard.press("ArrowRight");
        await page.waitForTimeout(500);
        const duringPause = await counter();
        if (duringPause !== before) throw new Error(`ArrowRight moved the session while paused: ${before} -> ${duringPause}`);
        await resume.click();
        const back = page.getByRole("button", { name: /^\s*pause\s*$/i }).first();
        const resumed = await back.waitFor({ timeout: 15_000 }).then(() => true).catch(() => false);
        if (!resumed) throw new Error("Resume did not return the session to its running state");
        const after = await counter();
        if (after !== before) throw new Error(`resuming landed on a different question: ${before} -> ${after}`);
        return `paused at ${before}, keyboard inert, resumed at the same question`;
      },
    },
    {
      name: "flagging a question writes the flag to the progress store",
      covers: ["/qbank"],
      route: "/qbank",
      viewport: { width: 1400, height: 900 },
      async run({ page }) {
        await startSessionOnFixture(page);
        const key = `${CONTENT_FIXTURE.packUid}:${CONTENT_FIXTURE.qid}`;
        const before = await progressRecord(page, key);
        if (before && before.flagged) throw new Error("the fixture question is already flagged before the flow pressed anything");
        const flag = page.getByRole("button", { name: /^\s*flag\s*$/i }).first();
        if (!(await flag.count())) throw new Error("the session has no Flag control");
        const pressedBefore = await flag.getAttribute("aria-pressed");
        await flag.click();
        await page.waitForTimeout(800);
        // The control says it happened...
        const pressedAfter = await flag.getAttribute("aria-pressed");
        if (pressedBefore === pressedAfter) {
          throw new Error(`the Flag control did not change state (aria-pressed ${pressedBefore} -> ${pressedAfter})`);
        }
        // ...and the store agrees. A control that flips and records nothing is
        // the silent no-op this flow exists for.
        const after = await progressRecord(page, key);
        if (!after) throw new Error(`flagging wrote no progress record for ${key}: the tracker will never show this question`);
        if (!after.flagged) throw new Error(`the record for ${key} is not flagged after pressing Flag (flagged=${after.flagged})`);
        return `flagged ${key} in the store`;
      },
    },
    {
      name: "a short fast flick dismisses the tracker sheet",
      covers: ["/qbank"],
      route: "/qbank",
      viewport: { width: 1400, height: 900 },
      async run({ page }) {
        // Under the distance threshold on purpose (MIN_OFFSET_PX is 24 and the
        // commit threshold is 80), so this can only dismiss on release speed
        // or on a projected resting point. If it snaps back, the velocity half
        // of the rule is dead - the bug found on the search sheet.
        const { sheet } = await openTrackerPreview(page);
        const box = await sheet.boundingBox();
        if (!box) throw new Error("the preview sheet has no box to drag");
        const startX = box.x + box.width / 2;
        const y = box.y + box.height / 2;
        await startPointerTrace(page);
        // The flick is dispatched with explicit input timestamps, not slept
        // between moves. A waitForTimeout(16) between steps is a load bet:
        // on a busy runner each sleep stretches, the same 40px arrives over
        // hundreds of milliseconds, and the release speed the hook computes
        // falls under its threshold - the flow then reports the velocity
        // rule dead when only the hand was slow. CDP timestamps make the
        // gesture 40px over 64ms however loaded the machine is, which is
        // the gesture this flow claims to make.
        const cdp = await page.context().newCDPSession(page);
        const t0 = Date.now() / 1000;
        const send = (type, x, dt, extra = {}) =>
          cdp.send("Input.dispatchMouseEvent", { type, x, y, timestamp: t0 + dt, ...extra });
        await send("mouseMoved", startX, 0);
        await send("mousePressed", startX, 0, { button: "left", clickCount: 1 });
        for (let step = 1; step <= 4; step++) {
          await send("mouseMoved", startX + step * 10, step * 0.016, { buttons: 1 });
        }
        await send("mouseReleased", startX + 40, 0.08, { button: "left", clickCount: 1 });
        await cdp.detach().catch(() => {});
        const velocity = await observedVelocity(page);
        // Poll for the sheet to leave: the fly-out spring plus Radix's
        // unmount hold outlast a fixed 900ms on a loaded runner, and a
        // sheet still leaving is not a sheet that snapped back. A sheet
        // that is still there at the deadline snapped back, by name.
        let stillThere = await sheet.count();
        const dismissDeadline = Date.now() + 15_000;
        while (stillThere && Date.now() < dismissDeadline) {
          await page.waitForTimeout(250);
          stillThere = await sheet.count();
        }
        if (stillThere) {
          throw new Error(`a 40px flick at an observed ${velocity}px/s did not dismiss the sheet: the velocity half of the rule is not firing`);
        }
        return `40px flick at ~${velocity}px/s dismissed the sheet`;
      },
    },
    {
      name: "a short slow drag on the tracker sheet snaps back",
      covers: ["/qbank"],
      route: "/qbank",
      viewport: { width: 1400, height: 900 },
      async run({ page }) {
        // The same distance as the flick, released slowly. Without this half a
        // rule that dismissed on any short drag would pass the case above and
        // look correct.
        const { sheet } = await openTrackerPreview(page);
        const box = await sheet.boundingBox();
        if (!box) throw new Error("the preview sheet has no box to drag");
        const startX = box.x + box.width / 2;
        const y = box.y + box.height / 2;
        await startPointerTrace(page);
        await page.mouse.move(startX, y);
        await page.mouse.down();
        for (let step = 1; step <= 10; step++) {
          await page.mouse.move(startX + step * 4, y);
          await page.waitForTimeout(70);
        }
        await page.mouse.up();
        const velocity = await observedVelocity(page);
        await page.waitForTimeout(900);

        if (!(await sheet.count())) {
          throw new Error(`a slow 40px drag at an observed ${velocity}px/s dismissed the sheet: a short drag should snap back`);
        }
        return `40px drag at ~${velocity}px/s snapped back`;
      },
    },
    {
      name: "the tracker preview sheet reopens mid-exit from where it was, not from the edge",
      covers: ["/qbank"],
      route: "/qbank",
      viewport: { width: 1400, height: 900 },
      async run({ page }) {
        // The tracker's pack tree is built from progress records, so the
        // account needs one attempt before there is a row to open. The
        // helper owns that seeding and the sheet opening; this flow only
        // needs the details control again for the mid-exit reopen.
        //
        // The exit is 200ms of wall clock, and dispatching a real click
        // through a loaded runner can itself take longer than that. An
        // attempt whose click lands after the sheet has unmounted measured
        // the machine, not the reopen - a reopen from the edge after a
        // finished exit is correct behaviour - so that attempt is retried,
        // and only an attempt that clicked while the sheet was still on
        // screen is judged. The frames say which happened: if the sheet was
        // already gone in the frame before the click, the exit had finished.
        for (let attempt = 1; attempt <= 5; attempt++) {
          const { sheet, detailsBox } = await openTrackerPreview(page);
          // Rects read straight from the DOM: locator.boundingBox() waits
          // for the element to be stable, and under load the sheet's own
          // settle animation outlasted its 30s timeout - the flow failed
          // measuring a box it only needed coordinates from.
          const rectOf = (locator) => locator.evaluate((el) => {
            const r = el.getBoundingClientRect();
            return { x: r.x, y: r.y, width: r.width, height: r.height };
          }).catch(() => null);
          const box = await rectOf(sheet);
          if (!box) throw new Error("the preview sheet has no box to drag");
          const openX = Math.round(box.x);
          // detailsBox was measured before the sheet opened (see the
          // helper): behind the modal the control is aria-hidden and a
          // role locator for it resolves to nothing.
          if (!detailsBox) throw new Error("the details control has no box to reopen from");

          // Sample the surface every frame across the swipe and the reopen.
          // A sheet that restarts from the edge shows up as a frame at the
          // closed position (x at the viewport edge) after the click.
          await page.evaluate((target) => {
            window.__e2eFrames = [];
            window.__e2eClickAt = null;
            window.__e2eClickState = null;
            // Stamp the click where it lands, in the page: stamping from
            // the runner before dispatching counted the exit's own
            // past-the-edge frames (x beyond the viewport, mid fly-out)
            // as the reopen restarting there, because dispatching a real
            // click takes longer than the 200ms exit it races. Only a
            // click at the details control's coordinates stamps - the
            // swipe's own mouse-up click lands on the sheet.
            window.__e2eEvents = [];
            for (const type of ["pointerdown", "pointerup", "click"]) {
              document.addEventListener(type, (e) => {
                const sheetEl = document.querySelector('[data-slot="sheet-content"]');
                window.__e2eEvents.push(`${type}@${Math.round(e.clientX)},${Math.round(e.clientY)} t=${Math.round(performance.now())} target=${e.target?.getAttribute?.("aria-label") || e.target?.dataset?.slot || e.target?.tagName} sheet=${sheetEl ? `${sheetEl.getAttribute("data-state")}@${Math.round(sheetEl.getBoundingClientRect().x)}` : "gone"} bodyPE=${document.body.style.pointerEvents || "-"} overlayPE=${getComputedStyle(document.querySelector('[data-slot="sheet-overlay"]') || document.body).pointerEvents}`);
              }, true);
            }
            document.addEventListener("click", (e) => {
              if (window.__e2eClickAt !== null) return;
              if (Math.abs(e.clientX - target.x) <= target.w && Math.abs(e.clientY - target.y) <= target.h) {
                window.__e2eClickAt = window.__e2eFrames.length;
                const sheetEl = document.querySelector('[data-slot="sheet-content"]');
                window.__e2eClickState = sheetEl ? sheetEl.getAttribute("data-state") : "gone";
              }
            }, true);
            const find = () => document.querySelector('[data-slot="sheet-content"]');
            const t0 = performance.now();
            const tick = () => {
              const el = find();
              window.__e2eFrames.push(el ? Math.round(el.getBoundingClientRect().x) : null);
              // Long enough to outlast the drag itself plus the settle
              // wait below: on a loaded runner the drag alone took 11s,
              // the sampling window ended at the click, and every frame
              // after it read as the sheet never rendering again.
              if (performance.now() - t0 < 60_000) requestAnimationFrame(tick);
            };
            requestAnimationFrame(tick);
          }, {
            x: detailsBox.x + detailsBox.width / 2,
            y: detailsBox.y + detailsBox.height / 2,
            w: detailsBox.width,
            h: detailsBox.height,
          });

          // Swipe it away: drag past the point where the sheet uncovers
          // the details control, hold, then release from rest. A flick's
          // flight crosses the edge in ~100ms, and waiting in-page for
          // the uncover then dispatching a click through a loaded runner
          // took longer than the whole flight - every attempt measured a
          // finished exit. Released from rest just past the uncover, the
          // control is already reachable and the spring still has most
          // of its travel ahead: the window a real second tap has.
          const uncoverTravel = Math.round(detailsBox.x + detailsBox.width / 2 - openX) + 30;
          await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
          await page.mouse.down();
          await page.mouse.move(box.x + box.width / 2 + uncoverTravel, box.y + box.height / 2, { steps: 16 });
          await page.waitForTimeout(200);
          await page.mouse.up();

          // The reopen is a REAL click, not a dispatched event, and it
          // lands immediately: the exiting sheet makes the overlay
          // pointer-events-none and releases the body lock, so the row
          // behind it is genuinely reachable during the exit - which is
          // the thing worth proving, since the overlay used to be a wall
          // for those 200ms. clickAt is stamped by the in-page listener
          // at the click itself (above), not by the runner before dispatch.
          await page.mouse.click(detailsBox.x + detailsBox.width / 2, detailsBox.y + detailsBox.height / 2);

          // Wait for the sheet to settle back (or the deadline to say it
          // never did), rather than sampling after a fixed sleep.
          const settleDeadline = Date.now() + 10_000;
          while (Date.now() < settleDeadline) {
            const settledNow = await page.evaluate((x) => {
              const el = document.querySelector('[data-slot="sheet-content"]');
              return Boolean(el) && Math.abs(Math.round(el.getBoundingClientRect().x) - x) <= 4;
            }, openX).catch(() => false);
            if (settledNow) break;
            await page.waitForTimeout(250);
          }
          await page.waitForTimeout(300);
          const frames = await page.evaluate(() => ({ xs: window.__e2eFrames, clickAt: window.__e2eClickAt, clickState: window.__e2eClickState, width: window.innerWidth, events: window.__e2eEvents }));

          if (frames.clickAt === null) throw new Error("the reopen was never dispatched, so nothing was measured");
          const sheetAtClick = frames.xs.slice(0, frames.clickAt).at(-1);
          // Within 80px of the edge the spring's own momentum carries it
          // past the edge before the reversal, however correct the
          // reopen is; that attempt clicked too late to judge.
          if (sheetAtClick === null || sheetAtClick === undefined || sheetAtClick >= frames.width - 80 || frames.clickState !== "open") {
            // The exit finished (or had already flown past the edge)
            // before the click landed: nothing about the mid-exit reopen
            // was measured, and a reopen from the edge after a finished
            // exit is correct. Retry while attempts remain.
            if (attempt < 5) {
              // The click may have reopened the sheet after its exit; close
              // it before the next attempt so openTrackerPreview starts
              // from the tracker, not from under an open sheet.
              await page.keyboard.press("Escape").catch(() => {});
              await sheet.waitFor({ state: "hidden", timeout: 10_000 }).catch(() => {});
              continue;
            }
            throw new Error("the exit finished before the reopen click landed on all 5 attempts, so the mid-exit reopen could not be measured");
          }
          const afterRaw = frames.xs.slice(frames.clickAt);
          const after = afterRaw.filter((x) => x !== null);
          if (!after.length) throw new Error(`the sheet never rendered again after the reopen (sheet at x=${sheetAtClick} at click, events: ${(frames.events || []).join(" | ")})`);
          const edge = frames.width;
          // A restart from the edge is an edge frame after the sheet was
          // gone (null). A continuous flight whose momentum carries it
          // past the edge before the reversal lands is the reopen
          // working from the live position, not a restart.
          const goneAt = afterRaw.indexOf(null);
          const jumped = goneAt === -1 ? [] : afterRaw.slice(goneAt).filter((x) => x !== null && x >= edge - 2);
          if (jumped.length) {
            throw new Error(`the reopened sheet restarted from the closed edge: ${jumped.length} frame(s) at x=${jumped[0]} of ${edge} (sheet at x=${sheetAtClick} when the click landed, frames around it: ${frames.xs.slice(Math.max(0, frames.clickAt - 3), frames.clickAt + 12).join(",")}, events: ${(frames.events || []).join(" | ")})`);
          }
          const settled = await page.evaluate(() => {
            const el = document.querySelector('[data-slot="sheet-content"]');
            return el ? Math.round(el.getBoundingClientRect().x) : null;
          });
          if (Math.abs(settled - openX) > 4) {
            throw new Error(`the sheet came back to x=${settled}, not the ${openX} it opened at (sheet at x=${sheetAtClick} at click, frames around it: ${frames.xs.slice(Math.max(0, frames.clickAt - 3), frames.clickAt + 16).join(",")}, events: ${(frames.events || []).join(" | ")})`);
          }
          if (!(await sheet.count())) throw new Error("the sheet is not on screen after the reopen");
          return `swiped away, reopened mid-exit from its live position (opened ${openX}, returned ${settled}, attempt ${attempt})`;
        }
        throw new Error("the mid-exit reopen could not be measured");
      },
    },
    {
      // Engine colours are fills, not text: the pack-type badge labelled
      // itself in the engine colour on its own tint — Written measured
      // 2.03:1, Quiz 3.65:1. The label is foreground now; the tint and the
      // icon chip keep the colour.
      name: "pack type badges label in foreground, not engine colour",
      covers: ["/qbank"],
      route: "/qbank",
      async run({ page, visit }) {
        await visit(page, "/qbank", { timeout: 180_000 });
        await page.waitForFunction(
          () => [...document.querySelectorAll("span")].some((el) => /^(Quiz|Written|Mixed QBank|Question Bank)$/.test(el.textContent.trim())),
          null,
          { timeout: 60_000 },
        );
        const badges = await page.evaluate(() => {
          const cv = document.createElement("canvas");
          cv.width = cv.height = 1;
          const cx = cv.getContext("2d", { willReadFrequently: true });
          const rgb = (c) => {
            cx.clearRect(0, 0, 1, 1);
            cx.fillStyle = c;
            cx.fillRect(0, 0, 1, 1);
            const d = cx.getImageData(0, 0, 1, 1).data;
            return [d[0], d[1], d[2], d[3] / 255];
          };
          const lum = ([r, g, b]) => {
            const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
            return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
          };
          return [...document.querySelectorAll("span")]
            .filter((el) => /^(Quiz|Written|Mixed QBank|Question Bank)$/.test(el.textContent.trim()))
            .map((el) => {
              const style = getComputedStyle(el);
              const fg = rgb(style.color);
              // Composite the badge tint over the card behind it.
              let bg = [255, 255, 255, 1];
              let node = el;
              const layers = [];
              while (node && node !== document.documentElement) {
                const c = rgb(getComputedStyle(node).backgroundColor);
                if (c[3] > 0) layers.push(c);
                if (c[3] >= 0.95) break;
                node = node.parentElement;
              }
              for (const c of layers.reverse()) {
                bg = [0, 1, 2].map((i) => c[i] * c[3] + bg[i] * (1 - c[3])).concat(1);
              }
              const ratio = (Math.max(lum(fg), lum(bg)) + 0.05) / (Math.min(lum(fg), lum(bg)) + 0.05);
              return { text: el.textContent.trim(), ratio: Math.round(ratio * 100) / 100 };
            });
        });
        if (!badges.length) throw new Error("no pack type badges on the hub");
        const failing = badges.filter((b) => b.ratio < 4.5);
        if (failing.length) {
          throw new Error(`badge contrast below 4.5:1 — ${failing.map((b) => `${b.text} ${b.ratio}`).join(", ")}`);
        }
        return badges.map((b) => `${b.text} ${b.ratio}:1`).join(", ");
      },
    },
  ],
};
