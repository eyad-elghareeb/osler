/**
 * The quiz surface's layout and input behaviour.
 *
 * `components/osler/qbank/quiz-view.tsx` is ~3,000 lines and the three cuts
 * queued on it move exactly the parts nothing tested: the two-column choice
 * rule, the draggable split with its proximity reveal, and the `preview` mount
 * the admin dialog uses. These flows exist so those cuts are safe rather than
 * hopeful.
 *
 * They assert computed layout, not class names: the rule is "two columns when
 * six or more short choices fit and the viewport is at least 380px", and the
 * only honest way to test it is to read what the browser laid out.
 */
import { BASE } from "../lib/harness.mjs";

const PACK = "quiz-ui-fixture";

/** Open the fixture pack and start a tutor session on its first question. */
async function startSession(page) {
  await page.goto(`${BASE}/qbank/?uid=${PACK}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
  const start = page.getByRole("button", { name: /^\s*(start quiz|start session|start|ابدأ)\s*$/i }).first();
  await start.waitFor({ timeout: 90_000 });
  await start.click();
  const confirm = page.getByRole("button", { name: /^\s*(start quiz|start session|ابدأ)\s*$/i }).first();
  if (await confirm.count()) await confirm.click().catch(() => {});
  await page.getByRole("radiogroup").first().waitFor({ timeout: 60_000 });
}

/** The number of tracks the choice group actually laid out in. */
async function choiceColumns(page) {
  return page.evaluate(() => {
    const group = document.querySelector('[role="radiogroup"]');
    if (!group) return 0;
    const value = getComputedStyle(group).gridTemplateColumns;
    if (!value || value === "none") return 1;
    return value.trim().split(/\s+/).length;
  });
}

const questionCounter = async (page) => {
  const text = (await page.locator("body").innerText()).replace(/\s+/g, " ");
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
        await page.waitForTimeout(700);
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
        // Split mode is the explanation layout setting; the divider only
        // exists in it, and it is revealed as the pointer approaches.
        const settings = page.getByRole("button", { name: /quiz settings|إعدادات/i }).first();
        if (!(await settings.count())) throw new Error("no quiz settings control in the session");
        await settings.click();
        const split = page.getByRole("radio", { name: /split|مقسّم/i }).first();
        const splitButton = page.getByRole("button", { name: /split|مقسّم/i }).first();
        const target = (await split.count()) ? split : splitButton;
        if (!(await target.count())) throw new Error("the quiz settings panel has no split explanation layout");
        await target.click();
        await page.keyboard.press("Escape");
        await page.waitForTimeout(500);

        const box = await page.locator('[role="radiogroup"]').first().boundingBox();
        if (!box) throw new Error("the question column did not render");
        // Approach the right edge of the question column: the divider is a
        // proximity reveal, so it exists only near the pointer.
        await page.mouse.move(box.x + box.width + 4, box.y + 200);
        await page.waitForTimeout(700);
        const divider = page.locator('[role="separator"][aria-orientation="vertical"]').first();
        if (!(await divider.count())) throw new Error("the split divider never appeared as the pointer approached");
        const startValue = Number(await divider.getAttribute("aria-valuenow"));
        const dbox = await divider.boundingBox();
        if (!dbox) throw new Error("the divider has no box to drag");
        await page.mouse.move(dbox.x + dbox.width / 2, dbox.y + dbox.height / 2);
        await page.mouse.down();
        await page.mouse.move(dbox.x - 120, dbox.y + dbox.height / 2, { steps: 8 });
        await page.mouse.up();
        await page.waitForTimeout(700);
        const draggedValue = Number(await divider.getAttribute("aria-valuenow"));
        if (!Number.isFinite(draggedValue) || draggedValue === startValue) {
          throw new Error(`dragging the divider left it at ${draggedValue}, was ${startValue}`);
        }
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.waitForTimeout(1_500);
        const again = await page.locator('[role="separator"][aria-orientation="vertical"]').first().getAttribute("aria-valuenow").catch(() => null);
        if (again === null) throw new Error("after a reload the split divider is gone");
        if (Number(again) !== draggedValue) throw new Error(`the split width did not persist: ${draggedValue} before reload, ${again} after`);
        return `dragged ${startValue} -> ${draggedValue}, kept after reload`;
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
        await preview.click();
        const dialog = page.getByRole("dialog").first();
        await dialog.waitFor({ timeout: 30_000 });
        const text = (await dialog.innerText()).replace(/\s+/g, " ");
        if (!/acute coronary|58-year-old/i.test(text)) throw new Error(`the preview mounted nothing recognisable: ${text.slice(0, 200)}`);
        const options = await dialog.locator('[role="radio"], [role="option"]').count();
        if (!options) throw new Error("the preview rendered a question with no answer options");
        return `preview rendered ${options} option(s)`;
      },
    },
  ],
};
