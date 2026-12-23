/**
 * The content editor - the admin surface with the most ways to lose work.
 *
 * `src/components/osler/admin/content-editor.tsx` is the file a separate
 * branch is splitting, and the hooks that split has to keep are exactly the
 * ones nothing rendered before this spec: the debounced autosave, the flush
 * when the editor unmounts, the dialogs, and the capability gates.
 *
 * Every flow asserts on what the app sent, not on what it said. A "Draft
 * saved" label with no POST behind it, or a content admin whose screen merely
 * hides a button while the request would still go through, is the failure a
 * screenshot cannot see.
 */
import { BASE } from "../lib/harness.mjs";
import { assertDialogOrigin, dialogLocator } from "../lib/dialogs.mjs";

const DRAFT_TITLE = "Acute coronary syndrome";
const PENDING_TITLE = "Nephrology: acid-base";
const PUBLISHED_TITLE = "Cardiology overview";

/**
 * The studio does not fetch on arrival: an idle visit costs the database
 * nothing and the page asks before it reads (admin/opt-in-data.tsx). The
 * button is in the server-rendered HTML before React attaches, so a click in
 * that window loads nothing - click, wait, click again.
 */
async function loadStudio(page, { timeout = 90_000 } = {}) {
  await page.goto(`${BASE}/admin/content/`, { waitUntil: "domcontentloaded", timeout });
  const load = page.getByRole("button", { name: /load data|تحميل البيانات/i }).first();
  for (let attempt = 0; attempt < 4; attempt++) {
    // A click that does not land is not fatal: the studio may already be
    // loaded from an earlier step, and the readiness check below is the real
    // gate.
    if (await load.count()) await load.click({ timeout: 5_000 }).catch(() => {});
    const ready = await page.getByText(/q-bank/i).first().waitFor({ timeout: attempt === 3 ? timeout : 6_000 }).then(() => true).catch(() => false);
    if (ready) return;
  }
  throw new Error("the studio never loaded its categories after Load data");
}

/** The studio browses by category first; a content object lives one level in. */
async function openCategory(page, name) {
  const rail = page.getByRole("button", { name: new RegExp(name, "i") }).first();
  const card = page.getByText(new RegExp(`^${name}$`, "i")).first();
  const target = (await rail.count()) ? rail : card;
  if (!(await target.count())) throw new Error(`no ${name} category in the studio`);
  await target.click();
  await page.waitForTimeout(900);
}

/**
 * A category holds folders, and a folder holds the objects: clicking Q-Bank
 * shows a "Q-Bank · drafts" card with its item count, and the files are one
 * level below that. Descend until an object title is on screen.
 */
async function descend(page, { attempts = 3 } = {}) {
  for (let i = 0; i < attempts; i++) {
    if (await page.getByText(DRAFT_TITLE).count()) return;
    const asButton = page.getByRole("button", { name: /drafts|published|pending|review/i }).first();
    const asText = page.getByText(/drafts|published|pending|review/i).first();
    const folder = (await asButton.count()) ? asButton : asText;
    if (!(await folder.count())) return;
    // A single click only selects the folder (the studio then offers "Move to
    // folder… / Delete selected"); opening it takes the double-click the
    // preview pane advertises.
    await folder.dblclick({ timeout: 5_000 }).catch(() => {});
    await page.waitForTimeout(1_200);
  }
}

/** Open the fixture draft and wait for the editor to hold its body. */
async function openDraft(page, { timeout = 60_000, world } = {}) {
  await loadStudio(page, { timeout });
  // Search is the honest way in: the category browser nests folders one level
  // deeper (Q-Bank -> "Q-Bank · drafts"), and the studio's own search box
  // reaches the object in one step, which is what an author does.
  // The search field is a command-palette: the button opens it, the textbox
  // arrives with it.
  const openSearch = page.getByRole("button", { name: /search content/i }).first();
  if (!(await openSearch.count())) throw new Error("the studio has no search control");
  await openSearch.click();
  const search = page.getByRole("textbox").first();
  await search.waitFor({ timeout: 10_000 });
  await search.fill("Acute coronary");
  await page.waitForTimeout(1_200);
  // The palette indexes shipped FILES, not DB titles: the qbank row reads
  // "Acute Coronary [qbank] Cardiology / questions.json", while the library
  // and PDF rows read "acute-coronary-syndrome.md". getByText(DRAFT_TITLE)
  // ("Acute coronary syndrome") matches NO row, so this waited out its
  // timeout with the palette open - deterministically for the content
  // admin, and by race for the super admin. Pick the qbank option row.
  const row = page.locator('[role="option"]').filter({ hasText: /\[qbank\]/i }).first();
  try {
    await row.waitFor({ timeout });
  } catch {
    // A draft that never appears is either absent from the list or filtered
    // out for this role. Say which by printing what the palette showed and
    // what the app actually asked for.
    const panel = (await page.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 400);
    const calls = (world?.calls || [])
      .filter((c) => c.path.includes("/admin/content"))
      .slice(-4)
      .map((c) => `${c.method} ${c.path}${c.search || ""}`);
    throw new Error(
      `"${DRAFT_TITLE}" never appeared in the studio after ${timeout}ms. Screen: ${panel} | content requests: ${calls.join(" ; ") || "(none)"}`,
    );
  }
  // A palette row opens on a single click (search-modal onClick).
  await row.click();
  const save = page.getByRole("button", { name: /save draft|حفظ المسودة/i }).first();
  await save.waitFor({ timeout });
  return { save };
}

/**
 * Change the editor's own content. The editor is form-first: there is no raw
 * textarea unless a raw file is open, so the edit lands in the first field it
 * exposes (the title for a managed pack). What matters for these flows is that
 * the change reaches the Worker without pressing Save.
 */
async function typeIntoBody(page, marker) {
  // A question is collapsed when the editor opens: its fields are not in the
  // DOM at all until the row is expanded, which is a deliberate step rather
  // than a read-only screen. Expand the first one and edit its stem.
  const expand = page.getByRole("button", { name: /^expand$/i }).first();
  await expand.waitFor({ timeout: 20_000 }).catch(() => {});
  if (await expand.count()) await expand.click();
  await page.waitForTimeout(800);
  // The stem is a textarea; the first input is the question id, a controlled
  // field that normalises what it accepts and swallows typed characters. Fill
  // rather than type, so the value the editor serialises really changed.
  const field = page
    .locator('textarea, [role="textbox"], .ProseMirror, [contenteditable="true"], input[type="text"], input:not([type]):not([type="file"])')
    .first();
  await field.waitFor({ timeout: 20_000 }).catch(() => {});
  if (!(await field.count())) throw new Error("the editor exposes no editable field even after expanding a question");
  const before = await field.inputValue().catch(() => "");
  await field.fill(`${before} ${marker}`);
}

const sent = (world, path) => world.calls.filter((c) => c.path.includes(path));

export const editorSpec = {
  name: "editor",
  role: "admin",
  flows: [
    {
      name: "the studio lists the fixture objects under their categories",
      covers: ["/admin/content"],
      route: "/admin/content",
      async run({ page }) {
        await loadStudio(page);
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline && !/Q-Bank\s+2\b/.test(await page.locator("body").innerText())) await page.waitForTimeout(400);
        // The counts come from the fixtures the stub serves (two qbank objects,
        // one library object), so a browser that read them shows them.
        const text = (await page.locator("body").innerText()).replace(/\s+/g, " ");
        if (!/Q-Bank\s+2\b/.test(text)) throw new Error(`the Q-Bank category does not show 2 items: ${text.slice(0, 240)}`);
        if (!/Library\s+1\b/.test(text)) throw new Error("the Library category does not show 1 item");
        await openCategory(page, "Q-Bank");
        const opened = (await page.locator("body").innerText()).replace(/\s+/g, " ");
        if (!/2 items/i.test(opened)) throw new Error(`the Q-Bank folder does not report 2 items: ${opened.slice(0, 240)}`);
        if (opened.includes(PUBLISHED_TITLE)) throw new Error("the Q-Bank folder listed the library object");
        return "Q-Bank 2, Library 1, and the Q-Bank folder reports 2";
      },
    },
    {
      name: "opening a draft loads its body into the editor",
      covers: ["/admin/content"],
      route: "/admin/content",
      async run({ page, world }) {
        await openDraft(page, { world });
        // Collapsed question rows truncate the stem ("A 52-year-old male
        // presents with crushing substernal chest p…"), so the ST-elevation
        // half is not in innerText until expanded - asserting it collapsed
        // failed a correctly loaded body every time.
        const expand = page.getByRole("button", { name: /^expand$/i }).first();
        if (await expand.count()) await expand.click().catch(() => {});
        let text = "";
        const bodyDeadline = Date.now() + 30_000;
        while (Date.now() < bodyDeadline) {
          text = (await page.locator("body").innerText()).replace(/\s+/g, " ");
          if (text.includes("52-year-old") && /ST-segment elevation/i.test(text)) break;
          await page.waitForTimeout(500);
        }
        // The draft is the shipped acute-coronary pack, whose first stem is the
        // 52-year-old with inferior ST elevation. This asserted "58-year-old",
        // which is in the PREVIEW fixture and not in the draft - so a correctly
        // loaded body failed a string that was never in it.
        if (!text.includes("52-year-old") || !/ST-segment elevation/i.test(text)) {
          throw new Error(`the editor did not load the draft body (no 52-year-old STEMI stem on screen): ${text.slice(0, 300)}`);
        }
        return "draft body loaded (52-year-old STEMI stem present)";
      },
    },
    {
      name: "an edit reaches the Worker on its own, without pressing save",
      covers: ["/admin/content"],
      route: "/admin/content",
      async run({ page, world }) {
        await openDraft(page, { world });
        const marker = `autosave-${Date.now()}`;
        await typeIntoBody(page, marker);
        // The body is debounced for 2.5s before the POST leaves.
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline) {
          if (world.saves.some((s) => s.body.includes(marker))) return "autosave POSTed the edit";
          await page.waitForTimeout(500);
        }
        throw new Error(`no autosave carried the edit (${world.saves.length} save(s))`);
      },
    },
    {
      name: "typing several characters still autosaves",
      covers: ["/admin/content"],
      route: "/admin/content",
      async run({ page, world }) {
        // The paste path is the one the stale dirty flag breaks; typing makes
        // several change events and each one reschedules the timer from a
        // render where the flag is already true, so this path works today. The
        // fix must not break it.
        await openDraft(page, { world });
        const expand = page.getByRole("button", { name: /^expand$/i }).first();
        await expand.waitFor({ timeout: 20_000 }).catch(() => {});
        if (await expand.count()) await expand.click();
        const field = page.locator('textarea, [role="textbox"], input[type="text"]').first();
        await field.waitFor({ timeout: 20_000 });
        await field.click();
        await field.press("End");
        const marker = `typed-${Date.now()}`;
        await page.keyboard.type(` ${marker}`, { delay: 80 });
        const deadline = Date.now() + 25_000;
        while (Date.now() < deadline) {
          if (world.saves.some((s) => s.body.includes(marker))) return "typing autosaved";
          await page.waitForTimeout(500);
        }
        throw new Error(`typing produced no autosave (${world.saves.length} save(s))`);
      },
    },
    {
      name: "leaving the editor flushes a pending edit instead of dropping it",
      covers: ["/admin/content", "/admin/dashboard"],
      route: "/admin/content",
      async run({ page, world }) {
        await openDraft(page, { world });
        const marker = `flush-${Date.now()}`;
        await typeIntoBody(page, marker);
        // Navigate immediately: a debounce that never fires because the
        // component unmounted is exactly the lost-work bug.
        const dashboard = page.getByRole("link", { name: /dashboard/i }).first();
        if (await dashboard.count()) await dashboard.click();
        else await page.goto(`${BASE}/admin/dashboard/`, { waitUntil: "domcontentloaded" });
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline) {
          if (world.saves.some((s) => s.body.includes(marker))) return "pending edit flushed on unmount";
          await page.waitForTimeout(500);
        }
        throw new Error(`the pending edit was dropped on navigation (${world.saves.length} save(s))`);
      },
    },
    {
      name: "a content admin can save but never publishes",
      covers: ["/admin/content"],
      role: "content_admin",
      route: "/admin/content",
      async run({ page, world }) {
        const { save } = await openDraft(page, { world });
        // Absent, not disabled: absent proves the gate ran, a disabled control
        // proves some other code path ran.
        if (await page.getByRole("button", { name: /publish directly|نشر مباشر/i }).count()) {
          throw new Error("a content admin was offered direct publishing");
        }
        const before = world.saves.length;
        const marker = `cap-${Date.now()}`;
        await typeIntoBody(page, marker);
        await save.click();
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline && world.saves.length === before) await page.waitForTimeout(400);
        const added = world.saves.slice(before);
        if (!added.length) throw new Error("a content admin's Save draft sent nothing");
        if (added.length > 1) throw new Error(`one edit sent ${added.length} saves`);
        if (!added[0].body.includes(marker)) throw new Error("the save did not carry the edit");
        if (sent(world, "/publish").length) throw new Error("a content admin's editor sent a publish request");
        return "one save carrying the edit, no publish request, no publish control";
      },
    },
    {
      name: "a super admin publishing sends the publish request",
      covers: ["/admin/content"],
      role: "admin",
      route: "/admin/content",
      async run({ page, world }) {
        await openDraft(page, { world });
        const publish = page.getByRole("button", { name: /publish directly|نشر مباشر/i }).first();
        await publish.waitFor({ timeout: 15_000 });
        await publish.click();
        // Publishing asks first; the confirmation is part of the flow.
        // Publishing asks first. The assertion is not conditional: a
        // confirmation that never appeared used to skip it entirely, which is
        // a check that reports green for having run nothing.
        const dialog = dialogLocator(page);
        try {
          await dialog.first().waitFor({ timeout: 15_000 });
        } catch {
          // the assertion below names the absence in its own words
        }
        await assertDialogOrigin(dialog, "the publish confirmation");
        const confirm = dialog.getByRole("button", { name: /publish|نشر/i }).last();
        if (await confirm.count()) await confirm.click();
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline) {
          if (world.publishes.length) {
            const published = world.publishes[0];
            if (published.id !== "obj-draft") throw new Error(`published the wrong object: ${published.id}`);
            const call = sent(world, "/publish")[0];
            if (!call || !call.path.includes("obj-draft")) throw new Error(`the publish request did not name the object: ${call?.path}`);
            return `publish request sent for ${published.id}`;
          }
          await page.waitForTimeout(400);
        }
        throw new Error("the publish control never sent a publish request");
      },
    },
    {
      name: "the delete confirmation dismisses without deleting",
      covers: ["/admin/content"],
      route: "/admin/content",
      async run({ page, world }) {
        await openDraft(page, { world });
        const del = page.getByRole("button", { name: /^delete$|^حذف$/i }).first();
        if (!(await del.count())) return "no delete control on a draft";
        await del.click();
        // role="alertdialog", not role="dialog": a locator for one of them
        // matches nothing on the other, which is what the timeout was saying.
        const dialog = dialogLocator(page);
        await dialog.first().waitFor({ timeout: 10_000 });
        await assertDialogOrigin(dialog, "the delete confirmation");
        await page.keyboard.press("Escape");
        await dialog.first().waitFor({ state: "detached", timeout: 10_000 }).catch(() => {});
        if (await dialog.count()) throw new Error("the delete dialog stayed open after Escape");
        if (world.deletes.length) throw new Error("dismissing the dialog deleted the content anyway");
        return "dialog opened, Escape closed it, nothing deleted";
      },
    },
  ],
};
