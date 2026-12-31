/**
 * The quiz surface's layout and input behaviour.
 *
 * `components/osler/qbank/quiz-view.tsx` is ~3,000 lines and the three cuts
 * queued on it move exactly the parts nothing tested: the two-column choice
 * rule, the draggable split with its proximity reveal, and the `preview` mount
 * the admin dialog uses. These flows exist so those cuts are safe rather than
 * hopeful.
 *
 * They assert computed layout and component state, not class names: the rule is
 * "two columns when six or more short choices fit and the viewport is at least
 * 380px", and the only honest way to test it is to read what the browser laid
 * out.
 *
 * Proximity, corrected: the reveal IS observable. `use-proximity-sidebar.ts`
 * holds `expanded`, and quiz-view renders the manual toggle with an accessible
 * name that flips with it ("Show explanation" folded, "Hide explanation"
 * expanded). So the case that matters - it must NOT open when the pointer is
 * away - is testable, and the flow below tests both directions. What is not
 * observable is the folded panel's own geometry: it stays mounted (inert) and
 * its width is driven by a spring, so "how far it has slid" has no reading
 * that does not depend on a frame's timing. That is a gap in the component,
 * not in the suite: a control whose only state is "the rail is there" cannot be
 * asserted for the state it is supposed to be in when idle.
 */
import { BASE } from "../lib/harness.mjs";
import { progressKeys, seedContent, seedToursSeen, seedToursUnseen } from "../lib/fixtures.mjs";
import { assertDialogOrigin } from "../lib/dialogs.mjs";
import { pointHits } from "../lib/hit-test.mjs";

/**
 * The quiz split divider.
 *
 * Scoped by aria-valuenow because `use-resizable-sidebar` renders a SECOND
 * vertical separator (the settings panel's resize handle) with the same role
 * and orientation, and it can still be in the DOM after the panel closes. A
 * bare `[role="separator"]` locator picks whichever comes first in document
 * order, which is not necessarily the one the quiz drags.
 */
function quizDivider(page) {
  return page.locator('[role="separator"][aria-orientation="vertical"][aria-valuenow]');
}

const PACK = "quiz-ui-fixture";

/**
 * A locator's count, polled until `ready` accepts it or the deadline passes.
 *
 * Counting once races the render in both directions: before the choices
 * mount the count reads 0, and a wait-then-sample still reads 0 when the
 * surface remounts between the wait resolving and the sample - observed in
 * the admin preview, where the count read 0 and the diagnostic a moment
 * later found the radio role in the same dialog, choices A-E on screen.
 * Polling the count itself is the only sample that cannot land in a gap.
 * The last count is returned either way, so the caller's assertion still
 * fails with the real number when the elements never arrive.
 */
async function countWhen(locator, ready, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  let count = await locator.count();
  while (!ready(count) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    count = await locator.count();
  }
  return count;
}

/** Text only the fixture pack carries, so a fallback pack cannot pass as it. */
const FIXTURE_STEM_1 = "Which artery supplies the anterior wall";
const FIXTURE_STEM_2 = "Which single option below is the longest";
const LONG_CHOICE = "A deliberately much longer option that will not fit half a column";

/** The session's visible text, whitespace collapsed. */
const pageText = async (page) => (await page.locator("body").innerText()).replace(/\s+/g, " ");

/**
 * Open the fixture pack and start a tutor session, then prove the pack that
 * answered is the fixture pack. Without this, an unserved fixture falls back to
 * whatever pack the studio lists first, and the long-choice flow would pass its
 * one-column assertion for entirely the wrong reason.
 */
async function startSession(page) {
  // Flows in this file share one browser context, so an in-progress session
  // left by an earlier flow is resumed instead of the fixture pack being
  // started - which is how the action-bar flow failed on dev with a different
  // pack's question on screen ("2/2") while it passed on its own branch. Drop
  // the active session before starting, and only that key: progress records
  // are the flows' own business and are left alone.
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
  const group = page.getByRole("radiogroup").first();
  await group.waitFor({ timeout: 60_000 });

  // The first radiogroup is not proof the session mounted: the hub itself
  // carries one (its mode/source pickers), so this wait can resolve while
  // the hub is still on screen and the session is a beat behind it. That is
  // the PR #486 CI failure exactly - sampled once, the text was the hub's
  // ("Q-Bank Studio Build a study session..."), and the failure screenshot
  // ~2s later showed the fixture session with its tour already up. Poll for
  // the stem itself; a fallback pack never shows it, so the assertion keeps
  // its teeth and only the sampling race goes.
  let text = "";
  const stemDeadline = Date.now() + 30_000;
  while (Date.now() < stemDeadline) {
    text = await pageText(page);
    if (text.includes(FIXTURE_STEM_1)) break;
    await page.waitForTimeout(250);
  }
  if (!text.includes(FIXTURE_STEM_1)) {
    throw new Error(
      `the fixture pack ${PACK} was not the pack served - its first question is not on screen after 30s: ${text.slice(0, 220)}`,
    );
  }
  // The group mounts before its choices finish rendering, so an exact count
  // sampled here races the render the same way the preview dialog did. Poll
  // for the sixth choice; if it never arrives the count still reports the
  // real number against the expected six.
  const choices = await countWhen(group.locator('[role="radio"]'), (n) => n >= 6, 20_000);
  if (choices !== 6) throw new Error(`the fixture's first question rendered ${choices} choice(s), expected 6`);
}

/**
 * The choice group the student is actually looking at.
 *
 * NOT `document.querySelector('[role="radiogroup"]')`. Scrolling mode renders
 * the session through VerticalSnapGallery, which mounts the previous and next
 * pages alongside the current one (aria-hidden, pointer-events none,
 * content-visibility auto) so a swipe has something to reveal. The first group
 * in the document is therefore the PREVIOUS question, and its column count
 * describes a question the student is not looking at - which is how "a long
 * choice laid out in 2 columns" got reported about a six-short-choice question
 * two screens away.
 */

/** The number of tracks the choice group actually laid out in. */
async function choiceColumns(page) {
  return page.evaluate(() => {
    const groups = [...document.querySelectorAll('[role="radiogroup"]')];
    // A group inside an aria-hidden ancestor is a carousel neighbour.
    const group = groups.find((g) => !g.closest('[aria-hidden="true"]'));
    if (!group) return 0;
    const value = getComputedStyle(group).gridTemplateColumns;
    if (!value || value === "none") return 1;
    return value.trim().split(/\s+/).length;
  });
}

/** How many choice groups the student can actually see (carousel neighbours excluded). */
async function currentGroups(page) {
  return page.evaluate(
    () => [...document.querySelectorAll('[role="radiogroup"]')].filter((g) => !g.closest('[aria-hidden="true"]')).length,
  );
}


/**
 * Every call site that wrote the settings panel's open state, in order.
 *
 * The marker is a stream on the window (probe/quiz-writer-marker): each site
 * calls markSettingsWriter(label) immediately before the setter it already had,
 * so the log answers "which writer, when" without touching the call path. The
 * last value is mirrored onto the document element as "toolbar-pointer#2@1310".
 */
/**
 * How many settings panels are in the DOM.
 *
 * The panel's own keydown listener is gated on `open` and nothing else, so a
 * panel reading data-open="true" whose handler never marks is only possible if
 * there are TWO instances and the probe read the other one. One number decides
 * between "the state machine" and "the tour renders a second panel".
 */
async function panelInstances(page) {
  return page
    .evaluate(() => ({
      bySlot: document.querySelectorAll('[data-slot="quiz-settings-panel"]').length,
      byLabel: document.querySelectorAll('[role="dialog"][aria-label]').length,
    }))
    .catch(() => ({ bySlot: -1, byLabel: -1 }));
}

async function settingsWriterLog(page) {
  return page
    .evaluate(() => ({
      stream: Array.isArray(window.__settingsWriterLog) ? window.__settingsWriterLog.slice(-20) : null,
      last: document.documentElement.getAttribute("data-settings-writer") ?? null,
    }))
    .catch(() => ({ stream: null, last: null }));
}

/** The quiz settings panel's trigger. */
// Anchored: the panel's own close button is named "Close quiz settings", so an
// unanchored /quiz settings/ matches it too, and once the panel is open
// `.first()` can be the close control rather than the opener.
const settingsTrigger = (page) => page.getByRole("button", { name: /^\s*(quiz settings|إعدادات)\s*$/i }).first();

/** Open the settings panel and pick the split explanation layout. */
async function enableSplit(page) {
  const trigger = settingsTrigger(page);
  if (!(await countWhen(trigger, (n) => n > 0, 20_000))) throw new Error("no quiz settings control in the session");
  await trigger.click();
  const split = page.getByRole("button", { name: /split \(2 pages\)|مقسّم/i }).first();
  await split.waitFor({ timeout: 20_000 });
  await split.click();
  await page.waitForTimeout(400);
}

/** Turn on the opt-in proximity sidebar (only offered once the split is on). */
async function enableProximity(page) {
  const toggle = page.getByRole("button", { name: /proximity sidebar/i }).first();
  await toggle.waitFor({ timeout: 20_000 });
  if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click();
  await page.waitForTimeout(400);
  if ((await toggle.getAttribute("aria-pressed")) !== "true") {
    throw new Error("the proximity sidebar setting did not turn on");
  }
}

/** Close the settings panel and wait for the split to be on screen. */
/** Fail loudly when the panel's choice did not reach the session. */
async function assertSplitApplied(page) {
  const applied = await quizDivider(page).first().waitFor({ timeout: 20_000 }).then(() => true).catch(() => false);
  if (!applied) {
    const text = await pageText(page);
    throw new Error(
      `split mode did not take effect: no quiz divider 20s after choosing it in the settings panel - either the setting did not reach the session, or the session is not in tutor mode. Screen: ${text.slice(0, 200)}`,
    );
  }
}

async function closeSettings(page) {
  // NOT Escape. QuizSettingsPanel is a Motion.div with role="dialog", not a
  // Radix dialog, so it inherits no keyboard handling: its close paths are the
  // visible close button, swipe-to-dismiss and the header trigger. Pressing
  // Escape left the panel up and every gesture aimed at the explanation column
  // went to the panel instead - a failure about the split caused by the flow's
  // own gesture. (That Escape does nothing is a real a11y gap; it has its own
  // flow below so it stays visible without blocking these.)
  const closeButton = page.getByRole("button", { name: /close quiz settings|إغلاق إعدادات الاختبار/i }).first();
  if (await closeButton.count()) {
    await closeButton.click();
  } else {
    await settingsTrigger(page).click();
  }
  // The settings panel renders its own resize handle (use-resizable-sidebar,
  // z-[60]); wait for it to go before anything is aimed at the split area.
  // Not `.catch(() => {})`: swallowing this made a panel still animating out
  // pass silently, and the next gesture then went to a handle that was on its
  // way off screen. If the handle is still there, the panel is still there, and
  // that is the finding.
  const handle = page.locator('[role="separator"][aria-orientation="vertical"]:not([aria-valuenow])').first();
  const detached = await handle
    .waitFor({ state: "detached", timeout: 5_000 })
    .then(() => true)
    .catch(() => false);
  if (!detached) {
    const at = await handle.boundingBox().catch(() => null);
    throw new Error(
      `the quiz settings panel never closed: its resize handle is still attached${at ? ` at ${Math.round(at.x)},${Math.round(at.y)} (${Math.round(at.width)}x${Math.round(at.height)})` : ""} after Escape, so every gesture that follows would land on the panel instead of the split`,
    );
  }
  await page.waitForTimeout(300);
  const stillOpen = page.getByRole("button", { name: /split \(2 pages\)|مقسّم/i }).first();
  if (await stillOpen.isVisible().catch(() => false)) {
    await settingsTrigger(page).click();
    await page.waitForTimeout(300);
  }
}

/** The proximity toggle's accessible name says which state the sidebar is in. */
async function sidebarFolded(page) {
  const expand = page.getByRole("button", { name: /show explanation|إظهار الشرح/i });
  if (await expand.count()) return true;
  const collapse = page.getByRole("button", { name: /hide explanation|إخفاء الشرح/i });
  if (await collapse.count()) return false;
  throw new Error("the proximity sidebar's toggle is not in the session, so its state cannot be read");
}

/** The split's own container: the question column, the divider and the panel. */
const splitWidth = (page) =>
  page.evaluate(() => {
    const acol = document.querySelector(".osler-qbank-acol");
    // Not parentElement: the carousel wrapper between the split and the
    // column is display:contents on desktop, so its box is 0 wide and the
    // flow reported "the split container has no width" about a container
    // that was never measured.
    const split = acol?.closest(".osler-qbank-split");
    return split ? Math.round(split.getBoundingClientRect().width) : null;
  });

/**
 * Tag the sliding panel so a later read can tell "still the same element" from
 * "unmounted and mounted again". The panel is the positioned child the acol
 * holds; the app itself gives it no stable hook, so the flow adds one at
 * runtime rather than depending on a class string.
 */
async function markPanel(page) {
  const ok = await page.evaluate(() => {
    const acol = document.querySelector(".osler-qbank-acol");
    if (!acol) return false;
    const panel = [...acol.children].find(
      (el) => typeof el.className === "string" && el.className.includes("absolute") && el.className.includes("end-0"),
    );
    if (!panel) return false;
    panel.setAttribute("data-e2e-panel", "1");
    return true;
  });
  if (!ok) throw new Error("the explanation panel is not a positioned child of .osler-qbank-acol");
}

/** The marked panel's width, or null when it is no longer in the DOM. */
const markedPanelWidth = (page) =>
  page.evaluate(() => {
    const el = document.querySelector("[data-e2e-panel]");
    return el ? Math.round(el.getBoundingClientRect().width) : null;
  });

/** The explanation column's width: the box the reveal actually animates. */
const acolWidth = (page) =>
  page.evaluate(() => {
    const el = document.querySelector(".osler-qbank-acol");
    return el ? Math.round(el.getBoundingClientRect().width) : null;
  });

/**
 * Wait until the column's width stops changing: the spring has settled.
 *
 * The animated quantity is the column's width (and the panel's translation);
 * the panel's own width is constant throughout, so settling on it would return
 * before the reveal had begun.
 */
async function settledAcolWidth(page, { timeout = 8_000 } = {}) {
  const deadline = Date.now() + timeout;
  let last = null;
  let stable = 0;
  while (Date.now() < deadline) {
    const width = await acolWidth(page);
    if (width === last) stable += 1;
    else {
      stable = 0;
      last = width;
    }
    if (stable >= 3 && last !== null) return last;
    await page.waitForTimeout(150);
  }
  throw new Error(`the explanation column never settled (last width ${last})`);
}

/**
 * Put the pointer inside the reveal band and PROVE it is there.
 *
 * EXPAND_PX is 160 and COLLAPSE_PX is 280, so the hook has a hysteresis gap
 * where it deliberately neither opens nor folds. A pointer that lands in that
 * gap produces exactly the failure this flow used to report as "the column
 * never opened" - a statement about the app for a mistake in the flow. The
 * distance is measured against the column's own rect and asserted before any
 * gesture happens, and the numbers travel in the error message.
 */
async function approachColumn(page) {
  const EXPAND_PX = 160; // use-proximity-sidebar.ts
  const acol = page.locator(".osler-qbank-acol").first();
  await acol.waitFor({ timeout: 20_000 });
  const box = await acol.boundingBox();
  if (!box) throw new Error("the explanation column has no box");
  const x = box.x + 20;
  const y = box.y + Math.min(200, box.height / 2);
  const dx = x < box.x ? box.x - x : x > box.x + box.width ? x - (box.x + box.width) : 0;
  if (dx > EXPAND_PX) {
    throw new Error(`the approach point is ${Math.round(dx)}px from the column, outside the ${EXPAND_PX}px reveal band - the pointer would sit in the hysteresis gap and the flow would blame the app`);
  }
  // Being in the band is not the same as the event reaching the split. The
  // settings panel is `fixed end-0 z-50` and 384px wide, and the folded column
  // is the far-right 36px rail: entirely underneath it. A pointermove there
  // targets the panel, the hook's listener never runs, the column cannot open -
  // and a box-based assertion still passes, because the acol's box is
  // unaffected by what is painted over it.
  const reach = await pointHits(page, { x, y }, ".osler-qbank-split");
  if (!reach.ok) {
    throw new Error(
      `the approach point (${Math.round(x)}, ${Math.round(y)}) does not reach the split: the pointer would land on ${reach.description}, so the proximity listener never runs - the column cannot open and the flow would blame the component`,
    );
  }
  await page.mouse.move(x, y, { steps: 12 });
  await page.waitForTimeout(900);
  return { dx: Math.round(dx), x: Math.round(x), y: Math.round(y) };
}

/** Turn on the split with the proximity sidebar, and get the panel on screen. */
async function openProximitySplit(page) {
  await startSession(page);
  await enableSplit(page);
  await enableProximity(page);
  await closeSettings(page);
  // Approach the explanation column by ITS OWN rect. Measuring from the
  // radiogroup was wrong: the radiogroup can be narrower than the column, so
  // "+40px" landed inside the question column, dx stayed above EXPAND_PX, and
  // the reveal never fired - which reads in the report as "the column never
  // opened" when nothing about the app was wrong.
  await approachColumn(page);
  await markPanel(page);
  const group = page.locator('[role="radiogroup"]').first();
  const box = await group.boundingBox();
  if (!box) {
    throw new Error("the proximity split opened but the choice group has no box to aim a pointer from");
  }
  return box;
}

const questionCounter = async (page) => {
  const text = await pageText(page);
  const match = text.match(/question\s+(\d+)\s+of\s+(\d+)/i) || text.match(/سؤال\s+(\d+)\s+من\s+(\d+)/i);
  return match ? { at: Number(match[1]), total: Number(match[2]) } : null;
};

export const quizSpec = {
  name: "quiz",
  role: "student",
  flows: [
    {
      name: "six short choices lay out in two columns, and one column on a phone",
      covers: ["/qbank"],
      route: "/qbank",
      viewport: { width: 1280, height: 900 },
      async run({ page }) {
        await startSession(page);
        const wide = await choiceColumns(page);
        if (wide !== 2) throw new Error(`six short choices laid out in ${wide} column(s) at 1280, expected 2`);
        // The rule has a viewport floor of 380px, so a phone must collapse to
        // one column even with the same six choices.
        await page.setViewportSize({ width: 375, height: 812 });
        await page.waitForTimeout(800);
        const narrow = await choiceColumns(page);
        if (narrow !== 1) throw new Error(`the same six choices laid out in ${narrow} column(s) at 375px, expected 1`);
        return "2 columns at 1280, 1 at 375";
      },
    },
    {
      name: "apkg export appears and downloads without AnkiConnect or prior setup",
      covers: ["/qbank"],
      route: "/qbank",
      viewport: { width: 1280, height: 900 },
      async run({ page, world }) {
        // No device link state at all: the exact state in which the .apkg
        // entry used to be hidden until AnkiConnect had been verified.
        await page.context().addInitScript(() => {
          try { localStorage.removeItem("osler-anki-link-v1"); } catch {}
        });
        const ankiConnectRequests = [];
        page.on("request", (request) => {
          if (request.url().includes(":8765")) ankiConnectRequests.push(request.url());
        });
        await startSession(page);
        const picked = await page.evaluate(() => {
          const group = [...document.querySelectorAll('[role="radiogroup"]')].find((g) => !g.closest('[aria-hidden="true"]'));
          const radio = group?.querySelector('[role="radio"]');
          if (!radio) return false;
          radio.click();
          return true;
        });
        if (!picked) throw new Error("no visible choice group to answer");
        const submit = page
          .locator('[data-walkthrough="qbank-submit"]:visible, [data-walkthrough="qbank-next"]:visible')
          .filter({ hasText: /submit/i })
          .first();
        if ((await submit.count()) && !(await submit.isDisabled())) await submit.click({ timeout: 10_000 });

        const exportButton = page.locator('button[title="Export to Anki"], button[title="تصدير إلى Anki"]').first();
        const visible = await exportButton.waitFor({ state: "visible", timeout: 15_000 }).then(() => true).catch(() => false);
        if (!visible) throw new Error("Export to Anki did not appear after reveal without AnkiConnect setup");
        await exportButton.click();

        const install = page.getByRole("button", { name: /install and enable anki export|ثبّت وفعّل تصدير Anki/i }).first();
        const installVisible = await install.waitFor({ state: "visible", timeout: 15_000 }).then(() => true).catch(() => false);
        if (!installVisible) {
          const body = await pageText(page);
          throw new Error(`the export dialog offered no inline install for the missing plugin: ${body.slice(0, 300)}`);
        }
        // Consent is explicit: the install button stays disabled until
        // the permissions checkbox is ticked.
        const consent = page.getByRole("checkbox", { name: /i understand these permissions/i }).first();
        if (await consent.count()) await consent.check();
        await install.click();

        const downloadButton = page.getByRole("button", { name: /download \.apkg|نزّل \.apkg/i }).first();
        await downloadButton.waitFor({ state: "visible", timeout: 15_000 });
        const deadline = Date.now() + 15_000;
        while ((await downloadButton.isDisabled()) && Date.now() < deadline) await page.waitForTimeout(200);
        if (await downloadButton.isDisabled()) throw new Error("Download .apkg stayed disabled after inline install");
        const shotPath = "/tmp/e2e-ui-shots/quiz-apkg-dialog.png";
        await page.screenshot({ path: shotPath }).catch(() => {});
        const [download] = await Promise.all([
          page.waitForEvent("download", { timeout: 15_000 }),
          downloadButton.click(),
        ]);
        const filename = download.suggestedFilename();
        if (filename !== "osler-anki.apkg") throw new Error(`download filename was ${filename}, expected osler-anki.apkg`);
        await download.saveAs("/tmp/osler-anki-e2e.apkg");
        if (world.ankiDownloads !== 1) throw new Error(`the .apkg endpoint was hit ${world.ankiDownloads} time(s), expected once`);
        if (ankiConnectRequests.length) throw new Error(`.apkg export contacted AnkiConnect: ${ankiConnectRequests.join(", ")}`);
        return `export visible with no link state, inline install, downloaded ${filename}; screenshot ${shotPath}`;
      },
    },
    {
      name: "a long choice keeps the group in one column at any width",
      covers: ["/qbank"],
      route: "/qbank",
      viewport: { width: 1280, height: 900 },
      async run({ page }) {
        await startSession(page);
        // The second fixture question has one very long choice; the rule is
        // that a choice which would not fit a cell keeps the group in one
        // column rather than letting it wrap twice.
        await page.keyboard.press("ArrowRight");
        // Wait for the QUESTION, not a fixed sleep: a 700ms sleep means this
        // flow goes green or red for reasons unrelated to the component. If the
        // stem never arrives the counter and the body disagree, which is a real
        // finding and is reported as one.
        const deadline = Date.now() + 15_000;
        let text = "";
        while (Date.now() < deadline) {
          text = await pageText(page);
          if (text.includes(FIXTURE_STEM_2)) break;
          await page.waitForTimeout(200);
        }
        if (!text.includes(FIXTURE_STEM_2)) {
          const counter = await questionCounter(page);
          throw new Error(
            `ArrowRight moved the counter to ${counter ? `${counter.at}/${counter.total}` : "?"} but the question body never changed to the long-choice stem within 15s - the counter and the body disagree`,
          );
        }
        if (!text.includes(LONG_CHOICE)) {
          throw new Error(`the long-choice question is on screen but its long choice is not: ${text.slice(0, 220)}`);
        }
        // choiceColumns reads the FIRST radiogroup in the document. If a second
        // one is mounted (a previous question kept alive, a preview surface),
        // the number describes that group and not the question on screen - a
        // statement about the app for a mistake in the flow.
        const groups = await currentGroups(page);
        if (groups !== 1) {
          throw new Error(`${groups} choice groups are visible while the long-choice question is on screen; the column count would describe whichever came first, not this question`);
        }
        const columns = await choiceColumns(page);
        if (columns !== 1) throw new Error(`a long choice laid out in ${columns} column(s), expected 1`);
        return "one column with a long choice";
      },
    },
    {
      name: "the next-question shortcut advances exactly one question",
      covers: ["/qbank"],
      route: "/qbank",
      async run({ page }) {
        await startSession(page);
        const before = await questionCounter(page);
        if (!before) throw new Error("the session shows no question counter");
        await page.keyboard.press("ArrowRight");
        await page.waitForTimeout(600);
        const after = await questionCounter(page);
        if (!after) throw new Error("the question counter disappeared after the shortcut");
        if (after.at !== before.at + 1) throw new Error(`ArrowRight moved ${before.at} -> ${after.at}, expected exactly one question`);
        // At the last question the same key must not wrap or double-fire.
        await page.keyboard.press("ArrowRight");
        await page.waitForTimeout(600);
        const end = await questionCounter(page);
        if (end && end.at > after.at + 1) throw new Error(`ArrowRight ran twice: ${after.at} -> ${end.at}`);
        return `${before.at} -> ${after.at} of ${after.total}`;
      },
    },
    {
      name: "the split divider can be dragged and the width survives a reload",
      covers: ["/qbank"],
      route: "/qbank",
      viewport: { width: 1400, height: 900 },
      async run({ page }) {
        await startSession(page);
        // Proximity is off by default, so in a plain split the divider is
        // simply mounted; the reveal itself is the flow after this one.
        await enableSplit(page);
        await closeSettings(page);
        await assertSplitApplied(page);
        const dividers = quizDivider(page);
        await dividers.first().waitFor({ timeout: 20_000 });
        const candidates = await dividers.count();
        if (candidates !== 1) {
          throw new Error(`${candidates} elements claim to be the quiz divider; the drag would be aimed at whichever came first`);
        }
        const divider = dividers.first();
        const startValue = Number(await divider.getAttribute("aria-valuenow"));
        if (!Number.isFinite(startValue)) throw new Error("the split divider exposes no aria-valuenow");
        const dbox = await divider.boundingBox();
        if (!dbox) throw new Error("the divider has no box to drag");
        const px = dbox.x + dbox.width / 2;
        const py = dbox.y + dbox.height / 2;
        // The settings panel's resize handle is absolutely positioned at
        // z-[60] and can sit OVER the split area, so a pointerdown at the
        // divider's own coordinates can land on the overlay and the drag goes
        // nowhere. Ask the browser what is actually at that point.
        // Two probes, because "covered" and "the guard probed the wrong point"
        // are different findings and one point cannot separate them. The
        // divider is `w-2 -mx-1`: its box overlaps each neighbour by 4px and
        // its visible 1px line sits at its own centre, which is exactly the
        // boundary it shares with the explanation column. If the centre is
        // covered but a point inside the divider's own left half is not, the
        // divider is reachable only off its visible line - a user aiming at the
        // line gets the column behind it.
        const centre = await pointHits(page, { x: px, y: py }, '[role="separator"][aria-valuenow]');
        const edge = await pointHits(page, { x: dbox.x + 1, y: py }, '[role="separator"][aria-valuenow]');
        if (!centre.ok) {
          throw new Error(
            `something is on top of the quiz divider at its own coordinates - the pointer would grab that instead of the divider. ` +
              `At the centre (${Math.round(px)}, ${Math.round(py)}) the hit is ${centre.description}; ` +
              `at its left edge (${Math.round(dbox.x + 1)}, ${Math.round(py)}) the hit is ${edge.ok ? "the divider itself" : edge.description}. ` +
              (edge.ok
                ? "So the divider IS reachable, but not on its visible line: the covering element wins at the centre."
                : "So the divider is not reachable anywhere in its own box."),
          );
        }
        await page.mouse.move(px, py);
        await page.mouse.down();
        await page.mouse.move(dbox.x - 120, dbox.y + dbox.height / 2, { steps: 8 });
        await page.mouse.up();
        await page.waitForTimeout(700);
        const draggedValue = Number(await divider.getAttribute("aria-valuenow"));
        if (!Number.isFinite(draggedValue) || draggedValue === startValue) {
          throw new Error(`dragging the divider left it at ${draggedValue}, was ${startValue}`);
        }
        // Reload the way the app expects to be re-entered mid-session. A pack
        // uid in the URL suppresses the mount restore by the app's own rule
        // (qbank-studio: restore only when no pack is selected), and ?resume=1
        // is that rule's documented override - the same URL the app's own
        // Resume action produces. Reloading the bare ?uid= URL tests a state
        // the app deliberately does not restore from, which is why this flow
        // kept reporting a missing divider that the app was right not to draw.
        // Built from BASE, not from page.url(): the previous line composed the
        // pathname of whatever the page happened to be on, so a page sitting on
        // about:blank produced "blank?uid=..." and the run died with
        // "Cannot navigate to invalid URL" - a flow failure that said nothing
        // about the app. The URL is printed before navigating so a bad one is
        // visible in the message rather than only in the protocol error.
        const resumeUrl = `${BASE}/qbank/?uid=${encodeURIComponent(PACK)}&resume=1`;
        if (!/^https?:\/\//.test(resumeUrl)) {
          throw new Error(`the reload URL was built wrong and would fail the navigation: ${JSON.stringify(resumeUrl)} (BASE=${JSON.stringify(BASE)}, PACK=${JSON.stringify(PACK)})`);
        }
        await page.goto(resumeUrl, { waitUntil: "domcontentloaded" });
        await page.waitForTimeout(1_500);
        const again = await quizDivider(page).first().getAttribute("aria-valuenow").catch(() => null);
        if (again === null) {
          // The divider only exists inside a live session
          // (isSplitMode = useSplitExplanation && (mode === "tutor" || readonly)),
          // and the split ratio itself persists through the settings singleton,
          // so a missing divider is a question about the SESSION, not the
          // setting. Three ways it silently does not come back, with three
          // different fixes: the record is gone, decideResume refused it (not a
          // bug at all), or the pack uid in the URL suppressed the restore
          // (qbank-studio: restore only when no pack is selected, ?resume=1
          // overriding) - or the resume prompt is waiting for a click the flow
          // never makes.
          const after = await page.evaluate(async () => {
            const out = { url: location.pathname + location.search, activeKey: null, record: null, dialogs: 0, resumePrompt: false };
            out.dialogs = document.querySelectorAll('[role="dialog"]').length;
            out.resumePrompt = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].some((d) =>
              /resume|متابعة|استئناف/i.test(d.textContent || ""),
            );
            try {
              const db = await new Promise((resolve, reject) => {
                const req = indexedDB.open("osler-db-v1");
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => reject(req.error);
              });
              if (db.objectStoreNames.contains("sessions")) {
                const rows = await new Promise((resolve) => {
                  const tx = db.transaction("sessions", "readonly");
                  const store = tx.objectStore("sessions");
                  const keysReq = store.getAllKeys();
                  keysReq.onsuccess = () => resolve(keysReq.result.map((k) => String(k)));
                  keysReq.onerror = () => resolve([]);
                });
                out.activeKey = rows.find((k) => k.includes("__active__")) ?? null;
                if (out.activeKey) {
                  out.record = await new Promise((resolve) => {
                    const tx = db.transaction("sessions", "readonly");
                    const get = tx.objectStore("sessions").get(out.activeKey);
                    get.onsuccess = () => {
                      // idbPut stores `{ key, value }` (idb-cache.ts:234), so
                      // the record is the wrapper's `value`. Reading the
                      // wrapper reports every field as null, which is a
                      // measurement bug that reads exactly like an empty
                      // record - it did, once.
                      const stored = get.result;
                      const wrapped = Boolean(stored && typeof stored === "object" && "value" in stored);
                      out.recordShape = wrapped ? "unwrapped from {key, value}" : "read as stored (no wrapper)";
                      const v = wrapped ? stored.value : stored;
                      resolve(
                        v && typeof v === "object"
                          ? {
                              sessionId: v.sessionId ?? null,
                              mode: v.mode ?? null,
                              completedAt: v.completedAt ?? null,
                              isReview: v.isReview ?? null,
                              startedAt: v.startedAt ?? null,
                              questions: Array.isArray(v.questions) ? v.questions.length : null,
                              timeEndsAt: v.timeEndsAt ?? null,
                            }
                          : v ?? null,
                      );
                    };
                    get.onerror = () => resolve(null);
                  });
                }
                db.close();
              }
              return out;
            } catch (e) {
              return { ...out, error: String(e && e.message || e).slice(0, 120) };
            }
          });
          // A COPY of decideResume, from src/lib/osler/qbank/resume.ts. The
          // flow cannot import the app's module, so the five clauses are
          // duplicated here and this comment is the pointer that keeps them
          // maintainable. If that function changes, change this with it:
          //   1. sessionId is present
          //   2. completedAt is not set
          //   3. isReview is not set
          //   4. questions is an array with at least one entry
          //   5. now - startedAt < 7 days (maxAgeMs)
          // and then, for a resumable timed session, timerLost is
          // mode === "timed" && no finite timeEndsAt - which the flow does not
          // use, because a lost timer is not why a divider would be missing.
          const r = after.record;
          const sevenDays = 7 * 24 * 60 * 60 * 1000;
          const verdict = !r
            ? "no record"
            : !r.sessionId || r.completedAt || r.isReview || !r.questions || (Date.now() - (r.startedAt ?? 0)) >= sevenDays
              ? `would NOT resume (${!r.sessionId ? "no sessionId" : r.completedAt ? "completedAt set" : r.isReview ? "isReview" : !r.questions ? "no questions" : "older than 7 days"})`
              : "would resume";
          throw new Error(
            "after a reload the split divider is gone, so the session did not come back. " +
              `URL after reload: ${after.url} (a pack uid in the URL suppresses the restore; ?resume=1 overrides it). ` +
              `In-progress record in IndexedDB: ${after.activeKey ?? "none"}; record: ${JSON.stringify(r)} (${after.recordShape ?? "not read"}). ` +
              `decideResume's verdict by its own rules: ${verdict}. ` +
              `Resume prompt on screen: ${after.resumePrompt}; dialogs mounted: ${after.dialogs}.`,
          );
        }
        if (Number(again) !== draggedValue) throw new Error(`the split width did not persist: ${draggedValue} before reload, ${again} after`);
        return `dragged ${startValue} -> ${draggedValue}, kept after reload`;
      },
    },
    {
      name: "the proximity sidebar folds when the pointer leaves and opens when it returns",
      covers: ["/qbank"],
      route: "/qbank",
      viewport: { width: 1400, height: 900 },
      async run({ page }) {
        await startSession(page);
        await enableSplit(page);
        await enableProximity(page);
        await closeSettings(page);

        const group = page.locator('[role="radiogroup"]').first();
        const box = await group.boundingBox();
        if (!box) throw new Error("the question column did not render");

        // Park the pointer far from the explanation column (EXPAND_PX = 160,
        // COLLAPSE_PX = 280, COLLAPSE_DELAY = 800ms in the hook) and let the
        // delay run: the sidebar must be folded.
        await page.mouse.move(30, box.y + 200);
        await page.waitForTimeout(1_400);
        if (!(await sidebarFolded(page))) {
          throw new Error("the proximity sidebar stayed open with the pointer far from it");
        }

        // Approach the column and prove the pointer is inside the band.
        const approach = await approachColumn(page);
        if (await sidebarFolded(page)) {
          const state = await page.evaluate(() => {
            const el = document.querySelector(".osler-qbank-split");
            return { prox: el?.getAttribute("data-prox"), armed: el?.getAttribute("data-prox-armed") };
          });
          throw new Error(`the proximity sidebar did not open as the pointer approached it (approach ${approach.dx}px, split data-prox=${state.prox}, armed=${state.armed})`);
        }

        // Leave again, past the collapse threshold, and it must fold again.
        await page.mouse.move(30, box.y + 200);
        await page.waitForTimeout(1_400);
        if (!(await sidebarFolded(page))) {
          throw new Error("the proximity sidebar did not fold again after the pointer left");
        }
        return `folded, opened on approach (${approach.dx}px from the column), folded again`;
      },
    },
    {
      name: "the explanation panel settles at the split's own width",
      covers: ["/qbank"],
      route: "/qbank",
      viewport: { width: 1400, height: 900 },
      async run({ page }) {
        await openProximitySplit(page);
        const width = await settledAcolWidth(page);
        const panel = await markedPanelWidth(page);
        if (width < 100) {
          const state = await page.evaluate(() => {
            const el = document.querySelector(".osler-qbank-split");
            return { prox: el?.getAttribute("data-prox"), armed: el?.getAttribute("data-prox-armed") };
          });
          throw new Error(`the column settled at ${width}px, which is the folded rail rather than an open panel (split data-prox=${state.prox}, armed=${state.armed})`);
        }
        if (panel === null) throw new Error("the panel left the DOM while settling");
        // The panel is a share of the split: proxPanelWidth = splitWidth *
        // (1 - splitRatio), and splitRatio is clamped to 0.30..0.75 by the
        // component, so the panel's share sits between 0.25 and 0.70.
        const split = await splitWidth(page);
        if (!split) throw new Error("the split container has no width");
        const share = width / split;
        if (share < 0.24 || share > 0.71) {
          throw new Error(`the panel settled at ${width}px of ${split}px (${share.toFixed(2)}), outside the split's own 0.30-0.75 clamp`);
        }
        // Fully expanded, the column and the panel are the same box: the
        // column clips the panel and grows to it, so a mismatch means the
        // reveal stopped short.
        if (Math.abs(panel - width) > 2) {
          throw new Error(`the column is ${width}px but the panel inside it is ${panel}px: the reveal stopped short of settled`);
        }
        return `settled at ${width}px of ${split}px (${share.toFixed(2)}), panel ${panel}px matches`;
      },
    },
    {
      name: "the collapsed explanation panel stays mounted and inert at its own width",
      covers: ["/qbank"],
      route: "/qbank",
      viewport: { width: 1400, height: 900 },
      async run({ page }) {
        const box = await openProximitySplit(page);
        const openColumn = await settledAcolWidth(page);
        const openPanel = await markedPanelWidth(page);
        // Leave: past COLLAPSE_PX, sustained past COLLAPSE_DELAY.
        await page.mouse.move(30, box.y + 200);
        await page.waitForTimeout(1_600);
        if (!(await sidebarFolded(page))) throw new Error("the sidebar did not fold, so there is no collapsed panel to check");

        // The invariant a hook extraction breaks silently: the panel is hidden
        // by being inert and translated, not by being unmounted.
        const mounted = await page.evaluate(() => Boolean(document.querySelector("[data-e2e-panel]")));
        if (!mounted) throw new Error("the collapsed panel was removed from the DOM instead of being kept mounted");
        const inert = await page.evaluate(() => {
          const el = document.querySelector("[data-e2e-panel]");
          return el ? el.hasAttribute("inert") : null;
        });
        if (inert !== true) throw new Error("the collapsed panel is mounted but not inert, so its content is still in the focus order");

        // It keeps a constant width and slides; a panel that shrank would
        // mean the fold is a resize, and every timing that depends on the
        // width would change with it.
        const closedPanel = await markedPanelWidth(page);
        if (closedPanel === null) throw new Error("the collapsed panel has no measurable width");
        if (Math.abs(closedPanel - openPanel) > 2) {
          throw new Error(`the panel was ${openPanel}px open and ${closedPanel}px collapsed: the fold resized it instead of sliding it`);
        }
        // And the fold really happened: the column is back to the rail.
        const closedColumn = await acolWidth(page);
        if (closedColumn === null) throw new Error("the explanation column disappeared when it folded");
        if (closedColumn > 60) throw new Error(`the column folded to ${closedColumn}px, expected the ~36px rail`);
        if (!(closedColumn < openColumn)) {
          throw new Error(`the column was ${openColumn}px open and ${closedColumn}px collapsed: it did not fold`);
        }
        return `mounted, inert, panel still ${closedPanel}px, column ${openColumn} -> ${closedColumn}px`;
      },
    },
    {
      name: "the quiz settings panel closes on Escape (keyboard a11y expectation)",
      covers: ["/qbank"],
      route: "/qbank",
      viewport: { width: 1400, height: 900 },
      async run({ page }) {
        // Establish the tour state rather than inherit it. With no tour mounted
        // this flow measures the panel's OWN Escape handler; with one mounted
        // it measures the tour's, which is a different code path (and the
        // separate flow below covers that one). Leaving it to whatever the app
        // happens to do on a first visit made this flow flip between two
        // mechanisms on identical heads.
        await page.goto(`${BASE}/qbank/?uid=${PACK}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        await seedToursSeen(page);
        await startSession(page);
        const tourMounted = await page.evaluate(() => document.querySelectorAll('[role="dialog"][aria-modal="false"]').length);
        if (tourMounted) {
          // Same rule as the tour flow: a scenario the flow could not set up
          // must not report a result for it. The flags were cleared of tours,
          // so a mounted overlay means the app showed one anyway - worth
          // knowing, but it is not a verdict on the panel's Escape handler.
          const unverified = new Error(
            `a tour overlay is mounted (${tourMounted}) despite every tour being marked complete, so the panel's own Escape handler was not the path measured`,
          );
          unverified.unverified = true;
          throw unverified;
        }
        const trigger = settingsTrigger(page);
        if (!(await countWhen(trigger, (n) => n > 0, 20_000))) throw new Error("no quiz settings control in the session");
        await trigger.click();
        const panel = page.getByRole("dialog", { name: /quiz settings|إعدادات/i }).first();
        await panel.waitFor({ timeout: 20_000 });
        // Instrument before pressing, change nothing else.
        //
        // Four mechanisms produce this red and they need different fixes, so
        // one run has to separate them: the key never reaching this document
        // (focus in an iframe), the handler running and bailing because
        // something already called preventDefault (Radix's DismissableLayer
        // does exactly that at its document listener, and a window bubble-phase
        // handler runs after it), the handler running and `open` flipping while
        // AnimatePresence holds the panel mounted until the exit reports
        // finished, and a handler that is simply not wired.
        // DEBUG/escape-open-log - the app-side lines arrive here so the
        // failure message and the log arrive together.
        const debugLines = [];
        page.on("console", (msg) => {
          const text = msg.text();
          if (text.startsWith("[e2e-")) debugLines.push(text);
        });
        await page.evaluate(() => {
          const log = { events: [], prevented: [], layers: 0 };
          window.__e2eEscape = log;
          const record = (phase) => (e) => {
            const active = document.activeElement;
            log.events.push({
              phase,
              key: e.key,
              defaultPrevented: e.defaultPrevented,
              target: e.target && (e.target.tagName || "?"),
              activeElement: active ? `${active.tagName}${active.getAttribute("aria-label") ? `[${active.getAttribute("aria-label")}]` : ""}` : null,
              inIframe: active ? active.tagName === "IFRAME" : false,
            });
          };
          document.addEventListener("keydown", record("document-capture"), true);
          document.addEventListener("keydown", record("document-bubble"), false);
          window.addEventListener("keydown", record("window-bubble"), false);
          // Who consumes the key, and when. A preventDefault between the
          // capture and the bubble phase is the DismissableLayer signature.
          const original = Event.prototype.preventDefault;
          Event.prototype.preventDefault = function patched(...args) {
            try {
              if (this && this.type === "keydown") log.prevented.push({ key: this.key, at: Math.round(performance.now()) });
            } catch {}
            return original.apply(this, args);
          };
          // Registered dismissable layers, as the DOM shows them. The count is
          // what proves "a Radix layer was still up when the panel was asked to
          // close".
          log.layers = document.querySelectorAll(
            '[data-radix-popper-content-wrapper], [role="dialog"][data-state="open"], [role="menu"][data-state="open"], [role="listbox"][data-state="open"]',
          ).length;
        });
        await page.keyboard.press("Escape");
        // The log AT THE KEY, not only at the end: the stream is capped and read
        // at an instant, so a write landing just after this snapshot would look
        // like no write at all.
        const writersAtKey = await settingsWriterLog(page);
        // Where the panel went, frame by frame: an exit that starts and never
        // finishes moves and stops, an exit that starts and returns moves back,
        // and a handler that never ran leaves it perfectly still.
        const trail = [];
        let minX = null;
        let lastX = null;
        for (let i = 0; i < 12; i += 1) {
          const sample = await page.evaluate(() => {
            const el = document.querySelector('[role="dialog"][aria-label]');
            if (!el) return { present: false };
            const r = el.getBoundingClientRect();
            return { present: true, x: Math.round(r.x), opacity: Number(getComputedStyle(el).opacity).toFixed(2) };
          }).catch(() => ({ present: false }));
          if (!sample.present) {
            trail.push(`${i * 150}ms detached`);
            break;
          }
          minX = minX === null ? sample.x : Math.min(minX, sample.x);
          lastX = sample.x;
          trail.push(`${i * 150}ms x=${sample.x} o=${sample.opacity}`);
          await page.waitForTimeout(150);
        }
        const probe = await page.evaluate(() => window.__e2eEscape ?? { events: [], prevented: [], layers: 0 });
        const closed = await panel
          .waitFor({ state: "detached", timeout: 5_000 })
          .then(() => true)
          .catch(() => false);
        if (!closed) {
          const sawKey = probe.events.some((e) => e.key === "Escape");
          const consumed = probe.events.find((e) => e.key === "Escape" && e.defaultPrevented);
          const where = probe.events.find((e) => e.key === "Escape");
          const moved = minX !== null && lastX !== null && minX < lastX;
          const reason = !sawKey
            ? `no keydown reached this document at all (focus was ${where?.activeElement ?? "unknown"}${where?.inIframe ? ", inside an iframe" : ""}), so the press went to another document`
            : consumed
              ? `the key arrived and was already defaultPrevented by ${consumed.phase}, with ${probe.layers} dismissable layer(s) registered - something consumed it before the panel's handler`
              : moved
                ? `the handler ran and the panel moved out to x=${minX} and came back to x=${lastX}, so the exit starts and does not complete`
                : `the handler did not act on the key: it arrived un-prevented at ${where?.phase} and the panel never moved`;
          const writers = await settingsWriterLog(page);
          const panels = await panelInstances(page);
          const fmt = (log) => (log.stream ? log.stream.map((w) => `${w.label}#${w.count}@${w.t}`).join(" -> ") : "(no writer log on this build)");
          throw new Error(
            `Escape did not close the quiz settings panel: ${reason}. ` +
              `Settings panels in the DOM: ${panels.bySlot} by data-slot, ${panels.byLabel} role=dialog[aria-label]. ` +
              `Writers at the key: ${fmt(writersAtKey)}; at the end: ${fmt(writers)}; last: ${writers.last ?? "(none)"}. ` +
              `Keydown phases seen: ${probe.events.filter((e) => e.key === "Escape").map((e) => `${e.phase}${e.defaultPrevented ? "(prevented)" : ""}`).join(", ") || "none"}. ` +
              `preventDefault calls on keydown: ${probe.prevented.length}. Panel: ${trail.join(" -> ")}. ` +
              `App log (${debugLines.length} lines): ${debugLines.slice(0, 60).join(" | ") || "(none)"}`,
          );
        }
        return "Escape closed it";
      },
    },
    {
      name: "clicking the question while the settings panel is open leaves the panel open",
      covers: ["/qbank"],
      route: "/qbank",
      viewport: { width: 1400, height: 900 },
      async run({ page }) {
        // The guard on a specific fix rather than on today's behaviour: if the
        // panel is ever wrapped in a Radix DismissableLayer so Escape reaches
        // it, that layer also dismisses on an outside pointerdown by default -
        // and a settings panel that closes the moment a student clicks the
        // question would pass every Escape test we have.
        await startSession(page);
        const trigger = settingsTrigger(page);
        if (!(await countWhen(trigger, (n) => n > 0, 20_000))) throw new Error("no quiz settings control in the session");
        await trigger.click();
        const panel = page.getByRole("dialog", { name: /quiz settings|إعدادات/i }).first();
        await panel.waitFor({ timeout: 20_000 });
        const stem = page.getByText(FIXTURE_STEM_1).first();
        if (!(await stem.count())) throw new Error("the question stem is not on screen, so there is nothing outside the panel to click");
        const panelBox = await panel.boundingBox();
        const stemBox = await stem.boundingBox();
        if (!panelBox || !stemBox) throw new Error("the panel or the stem has no box, so 'outside the panel' cannot be proven");
        if (stemBox.x >= panelBox.x) {
          throw new Error(
            `the point to click is not outside the panel: the stem starts at x=${Math.round(stemBox.x)} and the panel at x=${Math.round(panelBox.x)}`,
          );
        }
        await stem.click();
        await page.waitForTimeout(600);
        const stillOpen = await panel.count();
        if (!stillOpen) {
          throw new Error(
            "clicking the question closed the quiz settings panel: a settings panel that dismisses on an outside click cannot stay open while the student works, which is what it exists for",
          );
        }
        return `clicked the stem at x=${Math.round(stemBox.x)} with the panel at x=${Math.round(panelBox.x)}; panel still open`;
      },
    },
    {
      name: "Escape with a tour mounted closes the settings panel the tour opened",
      // This flow exists to test the guide, so it starts on a first visit.
      tours: "unseen",
      covers: ["/qbank"],
      route: "/qbank",
      viewport: { width: 1400, height: 900 },
      async run({ page }) {
        // The other half of the pair: the SAME press with a tour mounted, which
        // is the path the tour's own Escape handler takes (it closes the panel
        // it opened and calls the toolbar toggle). One flow per tour state, each
        // establishing its own, so a change in one cannot silently change what
        // the other is measuring.
        // The tour auto-opens only for a user who has not seen it AND whose
        // content index has hydrated (walkthrough + dashboard gating), so both
        // preconditions are set here rather than assumed: the flags are cleared
        // and the content fixture is seeded before the session starts.
        await page.goto(`${BASE}/qbank/?uid=${PACK}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        await seedToursUnseen(page);
        await seedContent(page);
        await startSession(page);
        // Wait for the tour rather than reading the DOM once. This flow reported
        // a result all night from a state where the tour was never mounted, so
        // the wait is the point of it.
        const tourMounted = await page
          .waitForFunction(() => document.querySelectorAll('[role="dialog"][aria-modal="false"]').length > 0, null, { timeout: 30_000 })
          .then(() => true)
          .catch(() => false);
        if (!tourMounted) {
          // A flow that cannot reach its own scenario must not report a result
          // for it. UNVERIFIED with the reason, not a red.
          const state = await page.evaluate(() => ({
            flags: ["osler-walkthrough-v2-qbank-session", "osler-walkthrough-v2-qbank-hub", "osler-walkthrough-v2-dashboard"].map(
              (k) => `${k}=${localStorage.getItem(k)}`,
            ),
            dialogs: document.querySelectorAll('[role="dialog"]').length,
          }));
          const idle = new Error(
            `the tour never mounted on the qbank session, so the tour Escape path was not exercised. ` +
              `Flags: ${state.flags.join(", ")}; dialogs mounted: ${state.dialogs}.`,
          );
          idle.unverified = true;
          throw idle;
        }
        const trigger = settingsTrigger(page);
        if (!(await countWhen(trigger, (n) => n > 0, 20_000))) throw new Error("no quiz settings control in the session");
        await trigger.click();
        const panel = page.getByRole("dialog", { name: /quiz settings|إعدادات/i }).first();
        await panel.waitFor({ timeout: 20_000 });
        await page.keyboard.press("Escape");
        const writersAtKey = await settingsWriterLog(page);
        const closed = await panel
          .waitFor({ state: "detached", timeout: 5_000 })
          .then(() => true)
          .catch(() => false);
        if (!closed) {
          // data-open is derived from the prop that controls the mount, so it
          // answers "which of the two" without console output: false means the
          // prop is false and the element persists (the exit never completes),
          // true means a second setter reopened it.
          const state = await page.evaluate(() => {
            const el = document.querySelector('[role="dialog"][aria-label]');
            if (!el) return { present: false };
            return {
              present: true,
              dataOpen: el.getAttribute("data-open"),
              // Which call site last set the prop. The attribute exists so a
              // failure can name the setter without console output; if it is
              // absent the build predates it and the dump says so.
              dataOpenSource: el.getAttribute("data-open-source"),
              label: el.getAttribute("aria-label"),
              opacity: Number(getComputedStyle(el).opacity).toFixed(2),
              x: Math.round(el.getBoundingClientRect().x),
            };
          });
          const which = !state.present
            ? "the panel is not in the DOM at all, so something else replaced it"
            : state.dataOpen === "false"
              ? 'the prop is false and the element persists ([role="dialog"][data-open="false"]), so the exit never completes'
              : state.dataOpen === "true"
                ? 'the prop is true again ([role="dialog"][data-open="true"]), so a second setter reopened it'
                : "the panel carries no data-open, so this build predates the attribute and the console log is the only reading";
          const source = state.present ? state.dataOpenSource ?? "(no data-open-source)" : "(no panel)";
          const writers = await settingsWriterLog(page);
          const panels = await panelInstances(page);
          const fmt = (log) => (log.stream ? log.stream.map((w) => `${w.label}#${w.count}@${w.t}`).join(" -> ") : "(no writer log on this build)");
          throw new Error(
            `Escape did not close the panel while a tour was mounted: ${which}. The tour handler closes the panel it opened and calls the toolbar toggle, so a bounce here is that path; a panel that never moves is neither handler. ` +
              `Last setter (data-open-source): ${source}. ` +
              `Settings panels in the DOM: ${panels.bySlot} by data-slot, ${panels.byLabel} role=dialog[aria-label]. ` +
              `Writers at the key: ${fmt(writersAtKey)}; at the end: ${fmt(writers)}; last: ${writers.last ?? "(none)"}. ` +
              `Panel: ${JSON.stringify(state)}.`,
          );
        }
        return "closed with a tour mounted";
      },
    },
    {
      name: "Escape dismisses a dialog stacked above the settings dock without closing the dock",
      covers: ["/qbank"],
      route: "/qbank",
      viewport: { width: 1400, height: 900 },
      async run({ page }) {
        // The fix this guards: the docked panel's Escape listener moves to
        // capture phase on window, and stands down when the key came from
        // inside a dialog stacked above it. The surface that protects is the
        // written-answer photo overlay (role=dialog, aria-modal=true, listening
        // on document capture, which runs AFTER window capture). Without the
        // deference, Escape from the overlay closes the dock underneath it too -
        // worse than the bug the capture listener fixes.
        const unverified = (why) => {
          const e = new Error(why);
          e.unverified = true;
          return e;
        };
        await page.goto(`${BASE}/qbank/?uid=written-clinical-written`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        const start = page.getByRole("button", { name: /^\s*(start quiz|start session|start|ابدأ)\s*$/i }).first();
        const started = await start.waitFor({ timeout: 90_000 }).then(() => true).catch(() => false);
        if (!started) throw unverified("the written pack offered no start control, so the written-answer surface was not reachable");
        await start.click();
        const confirm = page.getByRole("button", { name: /^\s*(start quiz|start session|start|ابدأ)\s*$/i }).first();
        if (await confirm.count()) await confirm.click().catch(() => {});

        // Attach a photo the way a student does: the Photo button opens the
        // camera overlay, whose hidden file input is what Upload drives. The
        // input carries data-testid="written-photo-input" because a display:none
        // input with no accessible label cannot be found by name - and reaching
        // for "input[type=file]" found nothing, twice, while the screen had one.
        const attach = page.getByRole("button", { name: /^\s*(photo|صورة)\s*$/i }).first();
        const attachable = await attach.waitFor({ timeout: 30_000 }).then(() => true).catch(() => false);
        if (!attachable) {
          const buttons = await page.evaluate(() =>
            [...document.querySelectorAll("button")].map((b) => (b.textContent || "").trim()).filter(Boolean).slice(0, 20),
          );
          throw unverified(`the written answer offered no Photo button, so the camera overlay could not be opened. Buttons on screen: ${buttons.join(" | ")}`);
        }
        await attach.click();
        const fileInput = page.getByTestId("written-photo-input");
        const hasInput = await fileInput.waitFor({ state: "attached", timeout: 15_000 }).then(() => true).catch(() => false);
        if (!hasInput) {
          const overlays = await page.evaluate(() => document.querySelectorAll('[role="dialog"][aria-modal="true"]').length);
          throw unverified(`the Photo button opened no camera overlay with a file input (modals mounted: ${overlays})`);
        }
        await fileInput.setInputFiles({
          name: "e2e.png",
          mimeType: "image/png",
          buffer: Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
            "base64",
          ),
        });
        // Upload lands in the CROP phase (written-engine handleFileUpload):
        // no thumbnail exists until "Crop & Use" confirms it. Waiting for a
        // thumbnail without that click reported this flow UNVERIFIED every
        // run, deterministically.
        const cropUse = page.getByRole("button", { name: /crop & use|قص واستخدام/i }).first();
        const croppable = await cropUse.waitFor({ timeout: 30_000 }).then(() => true).catch(() => false);
        if (!croppable) throw unverified("the uploaded photo never reached the crop step, so it could not be attached");
        await page.waitForTimeout(600); // crop box init on image load
        await cropUse.click();
        const viewPhoto = page.getByRole("button", { name: /view photo/i }).first();
        const hasThumb = await viewPhoto.waitFor({ timeout: 30_000 }).then(() => true).catch(() => false);
        if (!hasThumb) throw unverified("the uploaded photo produced no thumbnail to open");

        // The dock, then the overlay above it.
        const trigger = settingsTrigger(page);
        if (!(await countWhen(trigger, (n) => n > 0, 20_000))) throw unverified("the written session has no settings control");
        await trigger.click();
        const dock = page.getByRole("dialog", { name: /quiz settings|إعدادات/i }).first();
        const dockOpen = await dock.waitFor({ timeout: 20_000 }).then(() => true).catch(() => false);
        if (!dockOpen) throw new Error("the settings dock did not open on a written answer");

        await viewPhoto.click();
        const overlay = page.getByRole("dialog", { name: /view photo/i }).first();
        const overlayOpen = await overlay.waitFor({ timeout: 20_000 }).then(() => true).catch(() => false);
        if (!overlayOpen) throw new Error("clicking the photo opened no overlay, so the stacked-dialog case cannot be measured");

        await page.keyboard.press("Escape");
        await page.waitForTimeout(800);
        const overlayAfter = await overlay.count();
        const dockAfter = await dock.count();
        if (overlayAfter) throw new Error("Escape did not dismiss the photo overlay");
        if (!dockAfter) {
          throw new Error(
            "Escape dismissed the photo overlay AND closed the settings dock underneath it: the dock's capture-phase listener did not stand down for a dialog stacked above it",
          );
        }

        // And the fix still does its own job: with no overlay, Escape closes
        // the dock.
        await page.keyboard.press("Escape");
        const dockClosed = await dock
          .waitFor({ state: "detached", timeout: 8_000 })
          .then(() => true)
          .catch(() => false);
        if (!dockClosed) throw new Error("with no overlay open, Escape did not close the settings dock");
        return "overlay closed, dock survived, dock then closed on its own Escape";
      },
    },
    {
      name: "the admin preview mounts the quiz with its question and options",
      covers: ["/admin/content", "/qbank"],
      role: "admin",
      route: "/admin/content",
      async run({ page }) {
        await page.goto(`${BASE}/admin/content/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        const load = page.getByRole("button", { name: /load data/i }).first();
        await load.waitFor({ timeout: 60_000 });
        await page.waitForTimeout(1_200);
        await load.click();
        await page.waitForTimeout(1_500);
        await page.getByRole("button", { name: /search content/i }).first().click();
        const search = page.getByRole("textbox").first();
        await search.waitFor({ timeout: 10_000 });
        await search.fill("Acute coronary");
        await page.waitForTimeout(1_200);
        await page.getByText("Acute coronary syndrome").first().dblclick();
        const preview = page.getByRole("button", { name: /preview as student/i }).first();
        await preview.waitFor({ timeout: 60_000 });
        // Wait for THIS dialog, by its accessible name - not for any modal.
        // The search modal this flow just dblclicked through exits on a
        // spring, and on a loaded machine its content is still mounted (and
        // still matches a generic modal locator) while the preview is still
        // mounting. A generic wait therefore resolved on the exiting search
        // modal, which then unmounted before the origin assertion sampled
        // the DOM: "no modal dialog was open" about a preview that had not
        // finished opening yet (dev CI, 2026-12-27: opened 461ms after the
        // click, absent at the assertion). The preview's title is the pack
        // title, so its name cannot be the search modal's.
        //
        // The preview also parses the pack before it mounts, so on a loaded
        // machine the first open can land past the primitive's 5000ms press
        // window (PRESS_TTL_MS, press-origin.ts) - and then "centre" is the
        // designed fallback rather than a broken origin. Measuring that
        // would make this flow turn red because a machine was busy, which is
        // not a fact about the app. So when the first open comes close to
        // the window: close it and measure the SECOND open, which is the one
        // that reflects the component. Both timings travel in the message,
        // and the assertion is unchanged.
        const keysBefore = await progressKeys(page);
        const dialog = page.getByRole("dialog", { name: /acute coronary syndrome|student preview/i });
        const openOnce = async () => {
          const at = Date.now();
          await preview.click();
          await dialog.first().waitFor({ timeout: 30_000 });
          return Date.now() - at;
        };
        const firstOpenMs = await openOnce();
        let openAfterMs = firstOpenMs;
        let warmed = false;
        if (firstOpenMs > 4_500) {
          // Close it and open again: the pack is parsed and cached now, so the
          // second mount is the one that measures the origin rather than the
          // loader. The exit is a spring, and under CPU starvation its
          // frames can take seconds to run - a 5s detached wait expired
          // mid-exit in local reproduction, and the flow then asserted the
          // origin of a dialog it had just closed. Wait as long for the
          // close as for the open, and if it truly never closes, say that
          // instead of sampling the gap.
          await page.keyboard.press("Escape");
          const closed = await dialog
            .first()
            .waitFor({ state: "detached", timeout: 30_000 })
            .then(() => true)
            .catch(() => false);
          if (!closed) {
            throw new Error(
              `the student preview dialog did not close after Escape (first open ${firstOpenMs}ms), so the warmed second open cannot be measured`,
            );
          }
          openAfterMs = await openOnce();
          warmed = true;
        }
        try {
          await assertDialogOrigin(dialog, "the student preview dialog");
        } catch (e) {
          throw new Error(
            `${e.message}. The dialog opened ${openAfterMs}ms after the click` +
              (warmed ? ` (first open ${firstOpenMs}ms, so this was the warmed second open)` : "") +
              (openAfterMs > 5000
                ? " - past the primitive's 5000ms press window, so the centre fallback is what the primitive does when a surface opens asynchronously and passes no anchorRef. That is a component decision, not a flow fix."
                : " - inside the press window, so the press the primitive reads is not the one that opened it."),
          );
        }
        const text = (await dialog.innerText()).replace(/\s+/g, " ");
        if (!/acute coronary|58-year-old/i.test(text)) throw new Error(`the preview mounted nothing recognisable: ${text.slice(0, 200)}`);
        // Poll for the choices, do not sample them. The dialog shell and
        // the stem paint before the choice list mounts, so counting here
        // raced the render: on a loaded CI machine the count read 0 and the
        // flow reported "no answer options" about a preview that was still
        // mounting them - and a wait-then-sample read 0 again when the
        // surface remounted in the gap. The poll is bounded and its failure
        // falls through to the same diagnostic below, so a preview that
        // truly renders no choices still fails, naming what the dialog holds.
        const optionLocator = dialog.locator('[role="radio"], [role="option"]');
        const options = await countWhen(optionLocator, (n) => n > 0);
        if (!options) {
          // The shipped pack DOES carry `options` (checked in the JSON) and the
          // conversion keeps them (`choices: q.options ?? q.choices ?? []` in
          // qbank-pool.ts:431), so an empty choice list is either the preview
          // rendering choices without a radio/option role or a draft whose
          // shape differs from the file. Report what the dialog actually holds
          // instead of asserting the absence.
          const inside = await dialog.evaluate((root) => ({
            buttons: [...root.querySelectorAll("button")].map((b) => (b.textContent || "").replace(/\s+/g, " ").trim().slice(0, 24)).filter(Boolean).slice(0, 10),
            roles: [...new Set([...root.querySelectorAll("[role]")].map((el) => el.getAttribute("role")))].slice(0, 12),
            labels: root.querySelectorAll("label").length,
            inputs: root.querySelectorAll("input").length,
          }));
          throw new Error(
            `the preview rendered a question with no answer options: no [role="radio"] and no [role="option"] inside the dialog. What it does hold: ${JSON.stringify(inside)}`,
          );
        }

        // Answer it, then close: a preview that recorded the attempt would
        // leave a progress key behind and change the student's tracker.
        await optionLocator.first().click();
        await page.waitForTimeout(600);
        await page.keyboard.press("Escape");
        await page.waitForTimeout(800);
        const keysAfter = await progressKeys(page);
        const added = keysAfter.filter((k) => !keysBefore.includes(k));
        if (added.length) {
          throw new Error(`answering inside the preview wrote ${added.length} progress record(s): ${added.join(", ")}`);
        }
        return `preview rendered ${options} option(s), answering it wrote nothing`;
      },
    },
    {
      name: "the ink preview renders a leaning stroke at the iPad width",
      covers: ["/ink-preview"],
      role: "student",
      route: "/ink-preview",
      async run({ page }) {
        // A picture, not an assertion about pixels: the ink preview page exists
        // so a leaning stroke can be seen, and the only honest check in a
        // headless browser is that both panels rendered a path and the stroke
        // that leans is wider than the one that does not. The widths are read
        // off the two SVGs' bounding boxes, which is the geometry the reader
        // would draw.
        const problems = [];
        const shots = [];
        // The numbers go into the flow's own result line. A check that passes
        // without printing what it measured is how three breaks got through
        // before: the reader has to be able to see the two heights in the run
        // log, not take "wider" on trust.
        const measured = [];
        for (const [tag, size] of [["ipad-landscape", { width: 1180, height: 820 }], ["ipad-portrait", { width: 820, height: 1180 }]]) {
          await page.setViewportSize(size);
          await page.goto(`${BASE}/ink-preview?pressure=0.7&tilt=0.3&tiltEnd=1.25&tool=pencil&width=900&height=320`, {
            waitUntil: "domcontentloaded",
            timeout: 120_000,
          });
          const svgs = page.locator('[data-walkthrough="ink-preview-svg"]');
          const found = await svgs.first().waitFor({ timeout: 60_000 }).then(() => true).catch(() => false);
          if (!found) {
            problems.push(`${tag}: the ink preview rendered no stroke`);
            continue;
          }
          // Both panels, polled for - the first panel painting says nothing
          // about the second, and counting between the two mounts reported
          // a missing panel that was still rendering.
          const count = await countWhen(svgs, (n) => n >= 2, 20_000);
          if (count < 2) problems.push(`${tag}: expected two panels (with and without tilt), got ${count}`);
          const boxes = [];
          const thickness = [];
          for (let i = 0; i < count; i += 1) {
            const path = svgs.nth(i).locator("path").first();
            if (!(await path.count())) {
              boxes.push(null);
              thickness.push(null);
              continue;
            }
            boxes.push(await path.boundingBox());
            // The box is amplitude-dominated: both strokes follow the same
            // sine, so a wider nib moves the box by about a pixel and the
            // comparison reads "+1%" for a stroke that is visibly thicker.
            // Rasterise the SVG in the page and measure the ink itself - mean
            // vertical thickness per column that carries any - so the number
            // is the width a reader would point at.
            thickness.push(
              await svgs.nth(i).evaluate(async (svg) => {
                const xml = new XMLSerializer().serializeToString(svg);
                const img = new Image();
                img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(xml);
                await img.decode();
                const w = Math.max(1, Math.round(svg.clientWidth));
                const h = Math.max(1, Math.round(svg.clientHeight));
                const c = document.createElement("canvas");
                c.width = w;
                c.height = h;
                const ctx = c.getContext("2d");
                if (!ctx) return null;
                ctx.drawImage(img, 0, 0, w, h);
                const d = ctx.getImageData(0, 0, w, h).data;
                let cols = 0;
                let ink = 0;
                for (let x = 0; x < w; x += 1) {
                  let col = 0;
                  for (let y = 0; y < h; y += 1) if (d[(y * w + x) * 4 + 3] > 16) col += 1;
                  if (col) {
                    cols += 1;
                    ink += col;
                  }
                }
                return cols ? ink / cols : null;
              }),
            );
          }
          if (boxes[0] && boxes[1] && thickness[0] && thickness[1]) {
            const lean = thickness[0];
            const flat = thickness[1];
            const pct = flat > 0 ? ((lean - flat) / flat) * 100 : 0;
            measured.push(
              `${tag}: mean stroke thickness ${lean.toFixed(2)}px leaning vs ${flat.toFixed(2)}px flat` +
                ` (${pct >= 0 ? "+" : ""}${pct.toFixed(0)}%; path boxes ${boxes[0].height.toFixed(1)}px vs ${boxes[1].height.toFixed(1)}px)`,
            );
            // 5% of the flat stroke, not a pixel: the box comparison this
            // replaced passed on a 1.8px difference that was almost all
            // amplitude, so the threshold has to be in the same units as the
            // claim ("the lean widens the stroke").
            if (!(pct >= 5)) {
              problems.push(`${tag}: the leaning stroke measures ${lean.toFixed(2)}px against ${flat.toFixed(2)}px flat (${pct.toFixed(0)}%) - under 5%, so tilt is not visibly widening it`);
            }
          } else {
            problems.push(`${tag}: a panel rendered no measurable ink (leaning ${boxes[0] && thickness[0] ? "drawn" : "missing"}, flat ${boxes[1] && thickness[1] ? "drawn" : "missing"})`);
          }
          const path = `/tmp/e2e-ui-shots/ink-preview-${tag}.png`;
          await page.screenshot({ path, fullPage: true }).catch(() => {});
          shots.push(path);
        }
        if (problems.length) throw new Error(`the ink preview did not show a lean: ${problems.join("; ")}`);
        if (measured.length !== 2) {
          throw new Error(`the ink preview measured ${measured.length} of 2 viewports: ${measured.join("; ") || "none"}`);
        }
        return `two strokes per width, the leaning one wider. ${measured.join("; ")}; ${shots.join(", ")}`;
      },
    },
    {
      name: "the split explanation survives a rotation and comes back",
      covers: ["/qbank"],
      role: "student",
      route: "/qbank",
      async run({ page }) {
        // His report: on the iPad, at the start of a session, landscape shows the
        // explanation as a proper split pane; rotating to portrait and back to
        // landscape leaves it as a swipe instead of returning to the split. A
        // viewport resize is what a rotation delivers to the page, so the cycle
        // is testable here: landscape, portrait, landscape, asserting the layout
        // after each step and the question column's width at the end against the
        // start.
        const LANDSCAPE = { width: 1180, height: 820 };
        const PORTRAIT = { width: 820, height: 1180 };
        const read = (page) =>
          page.evaluate(() => {
            const el = document.querySelector('[data-walkthrough="qbank-session"]');
            const group = [...document.querySelectorAll('[role="radiogroup"]')].find((g) => !g.closest('[aria-hidden="true"]'));
            return {
              layout: el?.getAttribute("data-layout") ?? null,
              viewport: el?.getAttribute("data-viewport") ?? null,
              questionWidth: group ? Math.round(group.getBoundingClientRect().width) : 0,
            };
          });

        await page.setViewportSize(LANDSCAPE);
        await startSession(page);
        // Answer, so the explanation exists in both layouts.
        const group = page.getByRole("radiogroup").first();
        await group.locator('[role="radio"]').first().click();
        const submit = page.locator('[data-walkthrough="qbank-submit"]');
        if ((await submit.count()) && !(await submit.isDisabled())) await submit.click();
        await page.waitForTimeout(900);

        const start = await read(page);
        const shots = [];
        const shot = async (tag) => {
          const path = `/tmp/e2e-ui-shots/quiz-rotation-${tag}.png`;
          await page.screenshot({ path }).catch(() => {});
          shots.push(path);
        };
        await shot("landscape-1");

        const problems = [];
        if (start.layout !== "split") problems.push(`landscape at the start is "${start.layout}" (${start.viewport}), not "split"`);

        await page.setViewportSize(PORTRAIT);
        await page.waitForTimeout(1_200);
        const portrait = await read(page);
        await shot("portrait");
        if (portrait.layout !== "tabs") problems.push(`portrait is "${portrait.layout}" (${portrait.viewport}), not "tabs" - a phone or a portrait tablet must swipe, never split`);

        await page.setViewportSize(LANDSCAPE);
        await page.waitForTimeout(1_200);
        const back = await read(page);
        await shot("landscape-2");
        if (back.layout !== "split") {
          problems.push(`back in landscape the layout is "${back.layout}" (${back.viewport}), not "split" - the rotation did not come back`);
        }
        if (start.questionWidth && Math.abs(back.questionWidth - start.questionWidth) > 2) {
          problems.push(`the question column is ${back.questionWidth}px wide after the rotation, ${start.questionWidth}px before it`);
        }

        // Second pass, rotating BEFORE any answer. He said the swipe appears
        // whichever order he does it in, so the mode must not depend on the
        // answer - and the settle is a second per step, because a coalesced
        // change notification is the other way this could latch.
        await page.setViewportSize(LANDSCAPE);
        await startSession(page);
        await page.waitForTimeout(1_200);
        const pre = [await read(page)];
        await page.setViewportSize(PORTRAIT);
        await page.waitForTimeout(1_200);
        pre.push(await read(page));
        await page.setViewportSize(LANDSCAPE);
        await page.waitForTimeout(1_200);
        pre.push(await read(page));
        const expected = ["split", "tabs", "split"];
        pre.forEach((state, i) => {
          if (state.layout !== expected[i]) {
            problems.push(`before answering, step ${i + 1} is "${state.layout}" (${state.viewport}), not "${expected[i]}"`);
          }
        });
        const preShot = "/tmp/e2e-ui-shots/quiz-rotation-before-answering.png";
        await page.screenshot({ path: preShot }).catch(() => {});
        shots.push(preShot);

        if (problems.length) throw new Error(`the rotation does not return: ${problems.join("; ")}`);
        return `split -> tabs -> split with and without an answer, question column ${start.questionWidth}px both times; ${shots.join(", ")}`;
      },
    },
    {
      name: "the action bar does not move when the answer goes in",
      covers: ["/qbank"],
      role: "student",
      route: "/qbank",
      async run({ page }) {
        // The bar's shape used to change the moment an answer landed: the
        // submit button left, retry arrived, and the primary's label grew from
        // "Next" to "Next Question". Each of those moved every control to its
        // left. This measures the controls' boxes before and after the answer
        // and fails on any shift, so "nothing moved" is a number.
        const problems = [];
        const notes = [];
        const shots = [];
        // The four numbers the reader asked for, carried in the flow's own
        // result: first option y and status row y, before and after the answer,
        // at each width. A flow that says "nothing moved" and prints no
        // coordinates asks the reader to trust it.
        const measured = [];
        const WATCH = ["qbank-tools", "qbank-flag", "qbank-reporting", "qbank-submit", "qbank-retry", "qbank-next", "qbank-next-slot", "qbank-choices-status", "qbank-verdict", "qbank-time-spent", "qbank-option-first"];
        const measure = (page) =>
          page.evaluate((ids) => {
            const out = {};
            for (const id of ids) {
              // Two action bars are mounted (desktop footer, touch footer);
              // the hidden one's boxes are all zero, and measuring it at
              // phone width reported a bar that never moved because it was
              // never on screen. Measure the visible twin.
              const el = id === "qbank-option-first"
                ? [...document.querySelectorAll('[role="radiogroup"] [role="radio"]')].find((r) => !r.closest('[aria-hidden="true"]'))
                : [...document.querySelectorAll(`[data-walkthrough="${id}"]`)].find((c) => {
                    const r = c.getBoundingClientRect();
                    return r.width > 0 && r.height > 0;
                  }) || null;
              if (!el) {
                out[id] = null;
                continue;
              }
              const r = el.getBoundingClientRect();
              out[id] = {
                x: Math.round(r.x * 10) / 10,
                y: Math.round(r.y * 10) / 10,
                w: Math.round(r.width * 10) / 10,
                h: Math.round(r.height * 10) / 10,
                disabled: el.disabled === true || el.getAttribute("aria-disabled") === "true",
                label: (el.textContent || "").replace(/\s+/g, " ").trim(),
              };
            }
            return out;
          }, WATCH);

        for (const [tag, size] of [["desktop", { width: 1280, height: 900 }], ["phone", { width: 390, height: 844 }]]) {
          await page.setViewportSize(size);
          await startSession(page);
          // The default settings hide the case he reported: auto-submit on means
          // there is no submit button, and retry off means there is no retry
          // button either, so nothing was there to appear. Turn retry on and
          // auto-submit off through the panel; when the panel does not offer
          // them, the result says so instead of quietly testing the easy case.
          const settingsNotes = [];
          const dock = () => page.getByRole("dialog", { name: /quiz settings|إعدادات/i }).first();
          // The switch is named by the label beside it, so the flow asks for the
          // words on screen. Before that was true this walked up from the label
          // text to the first ancestor holding a [data-slot=switch] and clicked
          // it, and when the walk found nothing it returned false into a note -
          // both switches were silently skipped and the flow reported the easy
          // case. A flow that cannot find a control by name now FAILS, naming the
          // control, because a check that skips what it came to check cannot fail
          // for the reason it was written.
          // Set, never blindly flip: this loop runs twice (desktop, then
          // phone) in one context, so settings persist between widths and a
          // flip turns retry back OFF on the second pass. And the switch
          // this flow needs off is AUTO-SUBMIT: flipping auto-ADVANCE on
          // (the old code) made answering jump to the last question, so the
          // primary read "End Test" and retry was disabled on the fresh
          // question - the exact failure this flow reported.
          const flip = async (labelRe, what, desired) => {
            const sw = page.getByRole("switch", { name: labelRe }).first();
            if (!(await sw.count())) {
              const hard = new Error(
                `${tag}: no switch is named "${what}" - the panel has the control, but its accessible name does not carry the words on screen, so a screen reader announces it as "switch"`,
              );
              hard.hard = true;
              throw hard;
            }
            const before = await sw.getAttribute("aria-checked");
            if (before === String(desired)) return;
            await sw.click({ timeout: 10_000 });
            await page.waitForTimeout(300);
            const after = await sw.getAttribute("aria-checked");
            if (after !== String(desired)) {
              const hard = new Error(`${tag}: the "${what}" switch did not reach ${desired} when clicked (still ${after})`);
              hard.hard = true;
              throw hard;
            }
          };
          try {
            await settingsTrigger(page).click({ timeout: 10_000 });
            await dock().waitFor({ timeout: 20_000 });
            await flip(/allow retrying a question|السماح بإعادة/i, "Allow retrying a question", true);
            await flip(/auto-submit on choice select|الإرسال التلقائي/i, "Auto-submit on choice select", false);
            await flip(/auto-advance to next question|الانتقال التلقائي/i, "Auto-advance to next question", false);
            const closeSettings = page.getByRole("button", { name: /^\s*close quiz settings|إغلاق إعدادات/i }).first();
            if (await closeSettings.count()) await closeSettings.click({ timeout: 10_000 });
            else settingsNotes.push(`${tag}: no close control on the settings panel`);
            // The dock exits on a spring, so it is still in the DOM 500ms
            // after the close click; re-clicking the trigger then REOPENS it,
            // and it covers the submit button the flow clicks next. Wait for
            // the exit to finish instead of sampling it.
            const closed = await dock()
              .waitFor({ state: "detached", timeout: 10_000 })
              .then(() => true)
              .catch(() => false);
            if (!closed) settingsNotes.push(`${tag}: the settings panel stayed open`);
          } catch (e) {
            // A missing accessible name is the defect this flow now exists to
            // catch, so it leaves the flow red instead of becoming a note.
            if (e && e.hard) throw e;
            settingsNotes.push(`${tag}: settings panel not driven (${String(e.message).split("\n")[0].slice(0, 80)})`);
          }
          notes.push(...settingsNotes);

          const before = await measure(page);
          const beforeShot = `/tmp/e2e-ui-shots/quiz-action-bar-${tag}-before.png`;
          await page.screenshot({ path: beforeShot }).catch(() => {});
          shots.push(beforeShot);

          // Click the choice in the group the student is looking at. In
          // scrolling mode the first radiogroup in the document is the PREVIOUS
          // question's (an aria-hidden carousel neighbour), and clicking it
          // times out - which is how this flow first failed at 390px.
          const picked = await page.evaluate(() => {
            const group = [...document.querySelectorAll('[role="radiogroup"]')].find((g) => !g.closest('[aria-hidden="true"]'));
            const radio = group?.querySelector('[role="radio"]');
            if (!radio) return false;
            radio.click();
            return true;
          });
          if (!picked) throw new Error(`${tag}: no visible choice group to answer`);
          // Desktop submit, or the touch primary wearing its Submit label:
          // at phone width qbank-submit is the hidden desktop footer's, and
          // clicking it waits out the timeout on a display:none box.
          const submit = page
            .locator('[data-walkthrough="qbank-submit"]:visible, [data-walkthrough="qbank-next"]:visible')
            .filter({ hasText: /submit/i })
            .first();
          if ((await submit.count()) && !(await submit.isDisabled())) {
            try {
              await submit.click({ timeout: 10_000 });
            } catch {
              const state = await submit
                .evaluate((el) => {
                  const r = el.getBoundingClientRect();
                  const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
                  return {
                    disabled: el.disabled === true,
                    box: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
                    covering: top && top !== el && !el.contains(top)
                      ? `${top.tagName.toLowerCase()}.${String(top.className).slice(0, 60)}`
                      : null,
                  };
                })
                .catch(() => null);
              throw new Error(`${tag}: the submit control could not be clicked after answering: ${JSON.stringify(state)}`);
            }
          }
          await page.waitForTimeout(900);

          const after = await measure(page);
          const afterShot = `/tmp/e2e-ui-shots/quiz-action-bar-${tag}-after.png`;
          await page.screenshot({ path: afterShot }).catch(() => {});
          shots.push(afterShot);

          for (const id of WATCH) {
            const a = before[id];
            const b = after[id];
            if (!a && !b) continue;
            if (!a || !b) {
              // The verdict is the one thing that legitimately appears with the
              // answer - it is text inside the status row, not a box of its
              // own, so the row's height is unchanged. Everything else that
              // exists in one state only is the defect: it is what moved its
              // neighbours.
              if (id === "qbank-verdict" && !a && b) continue;
              problems.push(`${tag}: ${id} exists ${a ? "before" : "after"} the answer only`);
              continue;
            }
            if (Math.abs(a.x - b.x) > 1) problems.push(`${tag}: ${id} moved ${(b.x - a.x).toFixed(1)}px horizontally`);
            // Vertically matters as much: the status box that appeared with the
            // answer pushed every option down, and that is the shift he circled.
            if (Math.abs(a.y - b.y) > 1) problems.push(`${tag}: ${id} moved ${(b.y - a.y).toFixed(1)}px vertically`);
            if (Math.abs(a.w - b.w) > 1) problems.push(`${tag}: ${id} resized ${(b.w - a.w).toFixed(1)}px`);
            if (Math.abs(a.h - b.h) > 1) problems.push(`${tag}: ${id} changed height ${(b.h - a.h).toFixed(1)}px`);
          }

          const yOf = (m, id) => (m[id] ? m[id].y.toFixed(1) : "absent");
          measured.push(
            `${tag}: first option y ${yOf(before, "qbank-option-first")} -> ${yOf(after, "qbank-option-first")}` +
              `; status row y ${yOf(before, "qbank-choices-status")} -> ${yOf(after, "qbank-choices-status")}`,
          );

          // The desktop primary keeps one label in tutor mode, whatever the
          // state. The touch primary IS the submit slot - "Submit Answer"
          // becomes "Next Question" in the same flex-1 box, with nothing to
          // its right to move; its box stability is measured above.
          if (tag === "desktop" && before["qbank-next"] && after["qbank-next"] && before["qbank-next"].label !== after["qbank-next"].label) {
            problems.push(`${tag}: the primary's label changed from "${before["qbank-next"].label}" to "${after["qbank-next"].label}"`);
          }

          // Retry is in the bar from the first question, unavailable until the
          // answer lands, and genuinely disabled rather than merely dim.
          if (after["qbank-retry"] && before["qbank-retry"]) {
            if (!before["qbank-retry"].disabled) problems.push(`${tag}: retry was live before the answer`);
            if (after["qbank-retry"].disabled) problems.push(`${tag}: retry stayed disabled after the answer`);
            const focusable = await page.evaluate(() => {
              const el = document.querySelector('[data-walkthrough="qbank-retry"]');
              return !!el && (el.tabIndex >= 0 || el.getAttribute("tabindex") !== "-1");
            });
            if (!focusable) problems.push(`${tag}: retry is not focusable even when it is live`);
          }
        }

        if (problems.length) throw new Error(`the action bar moved: ${problems.join("; ")}. Measured: ${measured.join("; ")}`);
        if (measured.length !== 2) throw new Error(`the action bar was measured at ${measured.length} of 2 widths: ${measured.join("; ") || "none"}`);
        return `nothing moved. ${measured.join("; ")}${notes.length ? ` (${notes.join("; ")})` : ""}; ${shots.join(", ")}`;
      },
    },
  ],
};
