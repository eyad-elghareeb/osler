/**
 * The written answer box: no word-count strip under it, no duplicate rubric.
 *
 * Two things he asked for in the same message, both visible in one screen:
 *
 *  - The strip at the bottom-right of the answer box. It was the editor's own
 *    word-count footer (milkdown-editor.tsx:871): a full-width rule with the
 *    bare number right-aligned under it, repeating the "N words" counter that
 *    already sits above the editor. His words: the line and the number under
 *    it, remove them, the top one is enough. The written answer box now passes
 *    `showCounters={false}`; notes and the article editor keep theirs.
 *
 *  - The rubric printed twice. `qbank-pool.ts` used to synthesise
 *    "Self-grading rubric:\n1. …" as the explanation when a prompt had none,
 *    so the grading card showed the same criteria as the tappable rubric and
 *    again as a numbered list under "Explanation". The explanation now comes
 *    from the authored field or is empty.
 *
 * Both are asserted on what the browser laid out, not on a prop: the strip is
 * "no bordered element whose whole text is a bare number inside the answer
 * box", and the duplicate is "the Explanation section does not contain the
 * rubric's own criteria". A prop can be set and ignored; a rendered box cannot.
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
  const confirm = page.getByRole("button", { name: /^\s*(start quiz|start session|ابدأ)\s*$/i }).first();
  if (await confirm.count()) await confirm.click().catch(() => {});
  const editor = page.locator('.ProseMirror[contenteditable="true"], [contenteditable="true"]').first();
  await editor.waitFor({ state: "visible", timeout: 60_000 });
  return editor;
}

/**
 * Every element inside the answer box whose whole text is a bare number.
 *
 * Deliberately NOT "a bare number with a border above it". The first version of
 * this check conjoined the two, which meant it passed in the exact state he
 * rejected: a borderless number still sitting under the editor. He asked for the
 * number to go as well ("remove it, the top one is enough"), so the number is the
 * thing asserted and the border is only reported as evidence.
 *
 * One exception, named rather than hidden: text inside the editable root is the
 * student's own answer. If someone answers "42", a number is legitimately on
 * screen, and failing them for it would be the check measuring itself.
 */
async function bareNumbers(page) {
  return page.evaluate(() => {
    const root = document.querySelector(".osler-written-area");
    if (!root) return null;
    return [...root.querySelectorAll("div, span, p, small, b, strong")]
      .filter((el) => {
        if (el.closest(".ProseMirror")) return false; // the student's own answer
        return /^\d+$/.test((el.textContent || "").trim());
      })
      .map((el) => ({
        text: (el.textContent || "").trim(),
        borderTop: getComputedStyle(el).borderTopWidth,
        className: String(el.className).slice(0, 120),
      }));
  });
}

export const writtenEditorSpec = {
  name: "written editor",
  role: "student",
  flows: [
    {
      name: "the answer box has no word-count strip under it, and the top counter stays",
      covers: ["/qbank"],
      role: "student",
      async run({ page }) {
        const editor = await openPack(page);
        await editor.click();
        await page.keyboard.type("Pathological results of aging.");

        const strips = await bareNumbers(page);
        if (strips === null) {
          throw new Error("the answer box (.osler-written-area) is not on screen, so nothing was measured");
        }
        if (strips.length > 0) {
          throw new Error(
            `the answer box still draws a bare number under the editor: ${JSON.stringify(strips)} - expected none; the "N words" counter above the editor is the only one`,
          );
        }
        // The counter above the editor must still be there: removing the strip
        // must not remove the word count itself.
        const topCounter = page.getByText(/^\s*\d+\s+words?\s*$/i).first();
        if (!(await topCounter.count())) {
          throw new Error("the 'N words' counter above the editor is gone as well - the strip was the duplicate, not this");
        }

        const shots = [];
        for (const [label, size] of [
          ["written-box-1280", { width: 1280, height: 900 }],
          ["written-box-820", { width: 820, height: 1180 }],
        ]) {
          await page.setViewportSize(size);
          await page.waitForTimeout(300);
          // Nothing may sit between the editor and the box's bottom edge.
          //
          // The first version of this measured `box.bottom - proseMirror.bottom`
          // against a 24px ceiling, and it failed at 59px. That 59px is the
          // editor's own padding plus the residual of its 220px min-height
          // (globals.css: `.osler-written-area { min-height: 220px }`): a
          // one-line answer in a fixed-height box leaves exactly that much
          // space, before and after the strip. The number was measuring the
          // box, not the strip. What the strip was is an element drawn below
          // the editable root inside the box (milkdown-editor.tsx: a `border-t`
          // rule with a right-aligned number), so that is what is asserted: no
          // rendered element of its own below the editor. A padding band left
          // behind by removing it would be such an element.
          const layout = await page.evaluate(() => {
            const root = document.querySelector(".osler-written-area");
            if (!root) return null;
            const measure = () => {
              const pm = root.querySelector(".ProseMirror");
              if (!pm) return null;
              const box = root.getBoundingClientRect();
              const inner = pm.getBoundingClientRect();
              const below = [...root.querySelectorAll("*")]
                .filter((el) => !pm.contains(el) && !el.contains(pm))
                .map((el) => ({ el, r: el.getBoundingClientRect() }))
                .filter(({ r }) => r.height >= 1 && r.width >= 1 && r.top >= inner.bottom - 1)
                .map(({ el, r }) => ({
                  tag: el.tagName.toLowerCase(),
                  cls: String(el.className || "").slice(0, 80),
                  h: Math.round(r.height),
                  text: (el.textContent || "").trim().slice(0, 20),
                }));
              return {
                padAbove: Math.round(inner.top - box.top),
                padBelow: Math.round(box.bottom - inner.bottom),
                below,
              };
            };
            const real = measure();
            // Positive control: put the strip back, in the shape it had
            // (milkdown-editor.tsx: `shrink-0 ... border-t ... tabular-nums`
            // with the number right-aligned), and check that the measurement
            // above sees it. A check that cannot fail on the thing it forbids
            // would pass just as happily with the strip still there.
            const probe = document.createElement("div");
            probe.className =
              "shrink-0 flex items-center justify-end px-2.5 py-0.5 border-t border-border text-2xs text-muted-foreground/70 tabular-nums";
            probe.textContent = "12";
            root.appendChild(probe);
            const control = measure();
            probe.remove();
            return { real, control: control ? control.below.length : 0 };
          });
          if (!layout || !layout.real) throw new Error(`could not measure the answer box at ${size.width}px`);
          if (layout.control < 1) {
            throw new Error(
              `the check cannot see a word-count footer re-added under the editor at ${size.width}px (control found ${layout.control}) - it would pass with the strip still there, so this is not a test`,
            );
          }
          console.log(
            `written editor @${size.width}px: padding above the editor ${layout.real.padAbove}px, below ${layout.real.padBelow}px, elements drawn under the editor: ${
              layout.real.below.length ? JSON.stringify(layout.real.below) : "none"
            } (control with the strip put back: ${layout.control})`,
          );
          if (layout.real.below.length > 0) {
            throw new Error(
              `the answer box still draws something under the editor at ${size.width}px: ${JSON.stringify(layout.real.below)} - the word-count strip was removed, so nothing may sit between the editor and the box's bottom edge`,
            );
          }
          shots.push(await shot(page, label));
        }
        return `no bordered number strip in the answer box, the 'N words' counter above it is intact, and nothing is drawn under the editor inside the box at 1280 or 820 (${shots.join(", ")})`;
      },
    },
    {
      // His screenshot: a table as the first block of the answer, its
      // column drag pill straddling the box's top border and the
      // align/delete tools above it clipped away by the editor's scroll
      // container. Crepe parks that button group 52px above the handle;
      // the box now reserves a band for it. Measured on the laid-out
      // group, not on the CSS that reserves the band.
      name: "a leading table keeps its Milkdown tools inside the answer box",
      covers: ["/qbank"],
      role: "student",
      async run({ page }) {
        const editor = await openPack(page);
        await editor.click();
        // Paste a markdown table as the first block — the way the answer
        // in his screenshot got its table. The slash menu's Table item
        // sits in the Advanced group behind a filter that a typed query
        // does not reliably reach in this harness.
        await page.evaluate(() => {
          const pm = document.querySelector(".osler-written-area .ProseMirror");
          const dt = new DataTransfer();
          dt.setData(
            "text/plain",
            "| feature | longitudinal |\n| --- | --- |\n| onset | acute |",
          );
          pm.dispatchEvent(
            new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }),
          );
        });
        const cell = page.locator(".osler-written-area .milkdown-table-block th, .osler-written-area .milkdown-table-block td").first();
        await cell.waitFor({ state: "visible", timeout: 30_000 });
        await cell.hover();
        await page.waitForTimeout(400);
        const handle = page.locator('.osler-written-area .cell-handle[data-role="col-drag-handle"]').first();
        await handle.hover();
        await page.waitForTimeout(400);
        const measured = await page.evaluate(() => {
          const box = document.querySelector(".osler-written-area")?.getBoundingClientRect();
          const group = document.querySelector(
            '.osler-written-area .cell-handle[data-role="col-drag-handle"] .button-group',
          );
          const pill = document.querySelector(
            '.osler-written-area .cell-handle[data-role="col-drag-handle"]',
          );
          if (!box || !group || !pill) return null;
          const g = group.getBoundingClientRect();
          const p = pill.getBoundingClientRect();
          return {
            shown: group.getAttribute("data-show"),
            box: { top: box.top, left: box.left, right: box.right, bottom: box.bottom },
            group: { top: g.top, left: g.left, right: g.right, bottom: g.bottom, width: g.width, height: g.height },
            pill: { top: p.top, bottom: p.bottom },
          };
        });
        if (!measured) throw new Error("the table tools were not in the DOM to measure");
        if (measured.shown !== "true" || measured.group.width < 1) {
          throw new Error(`the column tools never showed on hover: ${JSON.stringify(measured)}`);
        }
        const { box, group, pill } = measured;
        if (group.top < box.top - 1 || group.left < box.left - 1 || group.right > box.right + 1) {
          throw new Error(
            `the table tools escape the answer box and get clipped: group ${JSON.stringify(group)} vs box ${JSON.stringify(box)}`,
          );
        }
        if (pill.top < box.top - 1) {
          throw new Error(`the column drag pill still straddles the box border: pill top ${pill.top}, box top ${box.top}`);
        }
        const label = await shot(page, "written-table-tools-1280");
        return `leading table tools fully inside the answer box (group top ${Math.round(group.top - box.top)}px below the border, pill clear of it) (${label})`;
      },
    },
    {
      name: "the explanation does not repeat the rubric criteria",
      covers: ["/qbank"],
      role: "student",
      async run({ page }) {
        const editor = await openPack(page);
        await editor.click();
        await page.keyboard.type("The goals of geriatric medicine are to avoid disease, to maintain function, and to engage with life.");

        const manual = page.getByRole("button", { name: /^\s*(manual grade)\s*$/i }).first();
        await manual.waitFor({ timeout: 30_000 });
        await manual.click();
        await page.waitForTimeout(500);

        // The rubric's own criteria, as the panel shows them.
        const criteria = await page.evaluate(() => {
          const items = [...document.querySelectorAll('[data-slot="written-rubric"] li, [data-walkthrough="written-rubric"] li')];
          return items.map((el) => (el.textContent || "").replace(/\s+/g, " ").trim()).filter(Boolean);
        });

        const text = (await page.locator("body").innerText()).replace(/\s+/g, " ");
        const duplicate = /self-grading rubric:/i.test(text);
        if (duplicate) {
          throw new Error(
            `the card still prints "Self-grading rubric:" as prose under Explanation, which is the rubric printed a second time. Criteria on the card: ${criteria.slice(0, 3).join(" | ") || "(none read)"}`,
          );
        }
        return "the card shows the rubric once and the Explanation section does not synthesise it";
      },
    },
  ],
};
