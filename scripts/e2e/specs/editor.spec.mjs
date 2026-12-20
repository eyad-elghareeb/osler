/**
 * The content editor - the admin surface with the most ways to lose work.
 *
 * `src/components/osler/admin/content-editor.tsx` is the file a separate
 * branch is splitting, and the hooks that split has to keep are exactly the
 * ones nothing rendered before this spec: the debounced autosave, the flush
 * when the editor unmounts, the dialogs, and the capability gates. Each flow
 * here drives the real editor against the stubbed Worker and asserts on what
 * the Worker received, because an editor that shows "Draft saved" without
 * POSTing is the failure a screenshot cannot see.
 */
import { BASE } from "../lib/harness.mjs";

const DRAFT_TITLE = "Acute coronary syndrome";

async function openStudio(page, { timeout = 90_000 } = {}) {
  await page.goto(`${BASE}/admin/content/`, { waitUntil: "domcontentloaded", timeout });
  // The studio does not fetch on arrival: an idle visit costs the database
  // nothing, and the page asks before it reads (admin/opt-in-data.tsx). A flow
  // that skipped this would assert against a screen that never loaded.
  const load = page.getByRole("button", { name: /load data|تحميل البيانات/i }).first();
  // The button is in the server-rendered HTML before React attaches to it, so
  // a click in that window loads nothing and reads as an empty studio. Click,
  // give it a moment, and click again if the list did not arrive.
  for (let attempt = 0; attempt < 3; attempt++) {
    // A real click, not a forced one: if the admin top bar covers this button,
    // a student hits the same wall and the flow must say so rather than click
    // through it. Playwright's actionability check is that user's-eye view.
    if (await load.count()) {
      const clicked = await load.click({ timeout: 5_000 }).then(() => true).catch(() => false);
      if (!clicked) {
        throw new Error("the studio's Load data button could not be clicked: it is covered by the admin top bar (a usability defect, not a test bug)");
      }
    }
    const listed = await page.getByText(DRAFT_TITLE).first().waitFor({ timeout: attempt === 2 ? timeout : 6_000 }).then(() => true).catch(() => false);
    if (listed) return;
  }
  await page.getByText(DRAFT_TITLE).first().waitFor({ timeout });
}

/** Open the fixture draft and wait for the editor to hold its body. */
async function openDraft(page, { timeout = 60_000 } = {}) {
  await openStudio(page, { timeout });
  await page.getByText(DRAFT_TITLE).first().click();
  const editor = page.locator("textarea").first();
  const save = page.getByRole("button", { name: /save draft|حفظ المسودة/i }).first();
  await Promise.race([
    editor.waitFor({ timeout }).catch(() => {}),
    save.waitFor({ timeout }).catch(() => {}),
  ]);
  if (!(await save.count())) throw new Error("the editor never showed its save control");
  return { editor, save };
}

/** Type a marker into whatever the editor exposes for the raw body. */
async function typeIntoBody(page, marker) {
  // The editor's code mode is the honest way to change the body: form mode
  // serializes on a debounce of its own, which would hide whether the save
  // path works or the form just re-rendered.
  const codeToggle = page.getByRole("button", { name: /code|json|raw/i }).first();
  if (await codeToggle.count()) await codeToggle.click().catch(() => {});
  const area = page.locator("textarea").first();
  if (!(await area.count())) throw new Error("no textarea in the editor");
  await area.click();
  await area.press("End");
  await page.keyboard.type(`\n/* ${marker} */`);
  return area;
}

const savedBodies = (world) => world.saves.map((s) => s.body).join("\n");

export const editorSpec = {
  name: "editor",
  role: "admin",
  flows: [
    {
      name: "the studio lists drafts, pending and published content",
      covers: ["/admin/content"],
      route: "/admin/content",
      async run({ page, waitForText }) {
        await openStudio(page);
        const text = await waitForText(page, DRAFT_TITLE, { timeout: 30_000 });
        for (const title of ["Nephrology: acid-base", "Cardiology overview"]) {
          if (!text.includes(title)) throw new Error(`the list is missing ${title}: ${text.slice(0, 240)}`);
        }
        return "three content objects listed";
      },
    },
    {
      name: "opening a draft loads its body into the editor",
      covers: ["/admin/content"],
      route: "/admin/content",
      async run({ page }) {
        await openDraft(page);
        const text = (await page.locator("body").innerText()).replace(/\s+/g, " ");
        if (!text.includes("58-year-old")) {
          throw new Error(`the editor did not load the draft body: ${text.slice(0, 300)}`);
        }
        return "draft body loaded";
      },
    },
    {
      name: "an edit reaches the Worker on its own, without pressing save",
      covers: ["/admin/content"],
      route: "/admin/content",
      async run({ page, world }) {
        await openDraft(page);
        const marker = `autosave-${Date.now()}`;
        await typeIntoBody(page, marker);
        // The editor debounces the body for 2.5s; give the request room to
        // leave the browser and land in the stub.
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline) {
          if (savedBodies(world).includes(marker)) return "autosave POSTed the edit";
          await page.waitForTimeout(500);
        }
        throw new Error(`no autosave carried the edit (${world.saves.length} save(s), last ${world.saves.at(-1)?.body?.slice(-60) ?? "none"})`);
      },
    },
    {
      name: "leaving the editor flushes a pending edit instead of dropping it",
      covers: ["/admin/content", "/admin/dashboard"],
      route: "/admin/content",
      async run({ page, world }) {
        await openDraft(page);
        const marker = `flush-${Date.now()}`;
        await typeIntoBody(page, marker);
        // Navigate immediately: a debounce that never fires because the
        // component unmounted is exactly the lost-work bug.
        const dashboard = page.getByRole("link", { name: /dashboard/i }).first();
        if (await dashboard.count()) await dashboard.click();
        else await page.goto(`${BASE}/admin/dashboard/`, { waitUntil: "domcontentloaded" });
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline) {
          if (savedBodies(world).includes(marker)) return "pending edit flushed on unmount";
          await page.waitForTimeout(500);
        }
        throw new Error(`the pending edit was dropped on navigation (${world.saves.length} save(s))`);
      },
    },
    {
      name: "a content admin cannot publish directly",
      covers: ["/admin/content"],
      role: "content_admin",
      route: "/admin/content",
      async run({ page }) {
        await openDraft(page);
        const publish = page.getByRole("button", { name: /publish directly|نشر مباشر/i });
        if (await publish.count()) throw new Error("a content admin was offered direct publishing");
        const save = page.getByRole("button", { name: /save draft|حفظ المسودة/i });
        if (!(await save.count())) throw new Error("a content admin cannot even save a draft");
        return "no publish control, save kept";
      },
    },
    {
      name: "a super admin is offered direct publishing",
      covers: ["/admin/content"],
      role: "admin",
      route: "/admin/content",
      async run({ page }) {
        await openDraft(page);
        const publish = page.getByRole("button", { name: /publish directly|نشر مباشر/i }).first();
        await publish.waitFor({ timeout: 15_000 }).catch(() => {});
        if (!(await publish.count())) {
          const text = (await page.locator("body").innerText()).replace(/\s+/g, " ");
          throw new Error(`a super admin has no publish control: ${text.slice(0, 300)}`);
        }
        return "publish control present";
      },
    },
    {
      name: "the delete confirmation can be opened and dismissed without deleting",
      covers: ["/admin/content"],
      route: "/admin/content",
      async run({ page, world }) {
        await openDraft(page);
        const del = page.getByRole("button", { name: /^delete$|^حذف$/i }).first();
        if (!(await del.count())) return "no delete control on a draft";
        await del.click();
        const dialog = page.getByRole("dialog").first();
        await dialog.waitFor({ timeout: 10_000 });
        await page.keyboard.press("Escape");
        await dialog.waitFor({ state: "detached", timeout: 10_000 }).catch(() => {});
        if (await dialog.count()) throw new Error("the delete dialog stayed open after Escape");
        if (world.deletes.length) throw new Error("dismissing the dialog deleted the content anyway");
        return "dialog opened, Escape closed it, nothing deleted";
      },
    },
  ],
};
