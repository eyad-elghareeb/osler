/**
 * The student's own surfaces: the numbers about them, and the things they
 * saved.
 *
 * The failure worth catching on these screens is never "it did not render". It
 * is a number that is plausible and wrong, or a save that says it worked and
 * left nothing behind. So each flow asserts the stored record or the value
 * derived from it, not the toast.
 */
import { BASE } from "../lib/harness.mjs";
import { CONTENT_FIXTURE, seedContent, storeRowCount } from "../lib/fixtures.mjs";

const text = async (page) => (await page.locator("body").innerText()).replace(/\s+/g, " ");

export const accountSpec = {
  name: "account",
  role: "student",
  flows: [
    {
      name: "the profile counts the attempts that actually exist",
      covers: ["/profile"],
      route: "/profile",
      async run({ page }) {
        // The fixture seeds exactly one attempt, and it is wrong on purpose.
        // The profile derives its totals from the same progress store, so the
        // numbers it shows are checkable rather than merely plausible.
        await page.goto(`${BASE}/profile/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        await seedContent(page);
        await page.goto(`${BASE}/profile/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        const deadline = Date.now() + 20_000;
        let body = "";
        while (Date.now() < deadline) {
          body = await text(page);
          if (/questions answered/i.test(body)) break;
          await page.waitForTimeout(400);
        }
        if (!/1 questions? answered/i.test(body)) {
          const shown = body.match(/(\d+)\s+questions? answered/i);
          throw new Error(
            `the profile reports "${shown ? shown[0] : "no count at all"}" for the one seeded attempt (${CONTENT_FIXTURE.packUid}:${CONTENT_FIXTURE.qid})`,
          );
        }
        // Wrong, not right: the seeded answer was incorrect, so a profile
        // that shows it as correct is reading a different field.
        // The page renders the label in caps ("WRONG 1"), so a case-sensitive
        // \bWrong\b never matched it - a selector/shape mismatch that read as a
        // missing feature. The count is asserted, not just the word.
        const wrong = body.match(/\bwrong\b\s*[:\s]\s*(\d+)/i);
        if (!wrong) throw new Error(`the profile shows no wrong count: ${body.slice(0, 240)}`);
        if (Number(wrong[1]) !== 1) throw new Error(`the profile reports ${wrong[1]} wrong for the one seeded wrong attempt`);
        return "one attempt, shown as one answered and wrong";
      },
    },
    {
      name: "today's plan slices sum to the session it offers",
      covers: ["/plan"],
      route: "/plan",
      async run({ page }) {
        // The plan is arithmetic on the student's own data: due + weak +
        // fresh must equal the session total it headlines, and a slice
        // of zero must not offer a button into an empty session. A
        // plausible-looking mix that does not add up is the failure.
        await page.goto(`${BASE}/plan/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        const deadline = Date.now() + 20_000;
        let body = "";
        while (Date.now() < deadline) {
          body = await text(page);
          if (/today's session/i.test(body)) break;
          await page.waitForTimeout(400);
        }
        const total = body.match(/today's session[^0-9]*(\d+)\s*items/i);
        if (!total) throw new Error(`the plan headlines no session total: ${body.slice(0, 240)}`);
        const slice = (label) => {
          const m = body.match(new RegExp(`${label}\\s*(\\d+)`, "i"));
          return m ? Number(m[1]) : null;
        };
        const due = slice("due in session");
        const weak = slice("weak practice");
        const fresh = slice("new in session");
        if (due === null || weak === null || fresh === null) {
          throw new Error(`the plan is missing a slice tile: ${body.slice(0, 240)}`);
        }
        if (due + weak + fresh !== Number(total[1])) {
          throw new Error(`plan slices ${due}+${weak}+${fresh} do not sum to the session total ${total[1]}`);
        }
        for (const [name, n] of [["open due reviews", due], ["open qbank tracker", weak], ["open library", fresh]]) {
          const button = page.getByRole("button", { name: new RegExp(name, "i") }).first();
          if ((await button.count()) === 0) throw new Error(`the plan offers no "${name}" button`);
          const disabled = await button.isDisabled();
          if (disabled !== (n === 0)) {
            throw new Error(`"${name}" is ${disabled ? "disabled" : "enabled"} for a slice of ${n}`);
          }
        }
        return `slices ${due}+${weak}+${fresh} = ${total[1]}`;
      },
    },
    {
      name: "bookmarking an article writes the record and survives a reload",
      covers: ["/library"],
      route: "/library",
      async run({ page }) {
        const ARTICLE = "cardiology/ischemic-syndrome/acute-coronary-syndrome.md";
        const KEY = "osler-article-bookmarks";
        // A bookmark that says saved and left nothing behind is the failure
        // this screen has, so the assertion is on the stored record - the
        // live entry, then the tombstone - and the button label is only the
        // second half of it.
        await page.goto(`${BASE}/library/?article=${encodeURIComponent(ARTICLE)}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        const heading = page.locator("h1").first();
        await heading.waitFor({ timeout: 60_000 });
        const title = (await heading.innerText()).trim();
        if (!/Acute Coronary/i.test(title)) {
          throw new Error(`the library did not open the requested article, it showed "${title}"`);
        }

        const stored = () => page.evaluate((k) => JSON.parse(localStorage.getItem(k) || "{}"), KEY);
        const before = await stored();
        if (before[ARTICLE] && (before[ARTICLE].a ?? 0) > (before[ARTICLE].d ?? 0)) {
          // Start from a known state: an already-bookmarked article would make
          // the write below indistinguishable from the state it started in.
          await page.getByRole("button", { name: /remove bookmark/i }).first().click();
          await page.waitForTimeout(400);
        }

        await page.getByRole("button", { name: /^bookmark article$/i }).first().click();
        await page.waitForTimeout(500);
        const afterAdd = await stored();
        const entry = afterAdd[ARTICLE];
        if (!entry || !((entry.a ?? 0) > (entry.d ?? 0))) {
          throw new Error(`bookmarking stored nothing live for ${ARTICLE}: ${JSON.stringify(afterAdd).slice(0, 200)}`);
        }

        await page.reload({ waitUntil: "domcontentloaded" });
        // Wait for the article to reopen, not a fixed sleep: under local
        // prod load the manifest+article fetch outlasted 1.5s and the hub
        // (1 bookmarked, no article yet) read as a lost bookmark.
        const remove = page.getByRole("button", { name: /remove bookmark/i }).first();
        const survived = await remove.waitFor({ timeout: 60_000 }).then(() => true).catch(() => false);
        if (!survived) throw new Error("the bookmark did not survive a reload: the button still offers to bookmark");
        await remove.click();
        await page.waitForTimeout(500);
        const afterRemove = await stored();
        const tomb = afterRemove[ARTICLE];
        if (!tomb || !(tomb.d >= tomb.a)) {
          throw new Error(`removing the bookmark left no tombstone for ${ARTICLE}: ${JSON.stringify(afterRemove).slice(0, 200)}`);
        }
        return `bookmarked "${title}" (a=${entry.a}), survived a reload, removed with a tombstone (a=${tomb.a}, d=${tomb.d})`;
      },
    },
    {
      name: "article text is selectable on desktop and phone, so Copy can appear",
      covers: ["/library"],
      route: "/library",
      async run({ page }) {
        // The library root carries the swipe-back drag, and framer-motion
        // stamps `user-select: none` on a draggable element. The gesture
        // was disarmed with an article open only on mobile, so on desktop
        // article text could not be selected at all: no selection, no Copy
        // item, and the selection-gated Translate item unreachable
        // (measured in Chromium, QC flows r4 — computed user-select was
        // `none` on every article paragraph and a programmatic selection
        // came back empty). The phone reader rides a draggable
        // NavigationStack subpage instead, which stamped the same `none`
        // down to every paragraph at 412px (review r5). Select a real
        // paragraph and open the menu at both widths.
        const ARTICLE = "cardiology/ischemic-syndrome/acute-coronary-syndrome.md";
        const legs = [];
        for (const size of [{ width: 1280, height: 900 }, { width: 412, height: 844 }]) {
          await page.setViewportSize(size);
          await page.goto(`${BASE}/library/?article=${encodeURIComponent(ARTICLE)}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
          await page.locator("h1").first().waitFor({ timeout: 60_000 });
          await page.waitForTimeout(1500);
          const probe = await page.evaluate(() => {
            const el = [...document.querySelectorAll("main p")]
              .filter((e) => e.textContent.trim().length > 80)[0];
            if (!el) return { found: false };
            const range = document.createRange();
            range.selectNodeContents(el);
            const sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
            const rect = el.getBoundingClientRect();
            el.dispatchEvent(new MouseEvent("contextmenu", {
              bubbles: true, cancelable: true,
              clientX: rect.left + 80, clientY: rect.top + 10, button: 2,
            }));
            return {
              found: true,
              userSelect: getComputedStyle(el).userSelect,
              selected: sel.toString().trim().length,
            };
          });
          if (!probe.found) throw new Error(`the article rendered no paragraph to select at ${size.width}px`);
          if (probe.userSelect === "none" || probe.selected === 0) {
            throw new Error(
              `article text is unselectable at ${size.width}px (user-select=${probe.userSelect}, selected=${probe.selected} chars): ` +
                "a swipe-back drag is still stamping user-select: none over the open article",
            );
          }
          await page.waitForTimeout(600);
          const menu = await text(page);
          // "Copy link" alone is the unselectable menu; the selection
          // item is a bare "Copy" beside it.
          if (!/\bcopy\b(?!\s+link\b)/i.test(menu)) {
            throw new Error(`a selection exists at ${size.width}px but the context menu offers no Copy: ${menu.slice(-240)}`);
          }
          await page.keyboard.press("Escape");
          legs.push(`${size.width}px selected ${probe.selected} chars (user-select=${probe.userSelect})`);
        }
        return `${legs.join(", ")}, Copy offered at both`;
      },
    },
    {
      name: "a note is autosaved to the store and survives a reload",
      covers: ["/notes"],
      route: "/notes",
      async run({ page }) {
        const marker = `E2E note ${Date.now()}`;
        // A note that looks saved and is gone after a refresh is this screen's
        // failure, and there is no Save button to blame: the editor autosaves
        // on a debounce, so the flow types, waits past it, and then checks the
        // STORE rather than the editor it just typed into.
        await page.goto(`${BASE}/notes/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        const newNote = page.getByRole("button", { name: /new note/i }).first();
        await newNote.waitFor({ timeout: 60_000 });
        await newNote.click();

        const titleField = page.getByPlaceholder(/note title/i).first();
        await titleField.waitFor({ timeout: 20_000 });
        await titleField.fill(marker);
        const bodyField = page.getByPlaceholder(/write your note in markdown/i).first();
        if (await bodyField.count()) await bodyField.fill(`Body for ${marker}`);
        // Poll the store below instead of sleeping past the debounce: a
        // fixed 1.8s is a load bet, not a condition.

        let stored = { found: false };
        for (let attempt = 0; attempt < 40 && !stored.found; attempt++) {
          if (attempt) await page.waitForTimeout(500);
          stored = await page.evaluate(async (needle) => {
          const open = () =>
            new Promise((resolve, reject) => {
              const req = indexedDB.open("osler-db-v1");
              req.onsuccess = () => resolve(req.result);
              req.onerror = () => reject(req.error);
            });
          const db = await open();
          if (!db.objectStoreNames.contains("notes")) {
            db.close();
            return { found: false, reason: "no notes store" };
          }
          const rows = await new Promise((resolve, reject) => {
            const tx = db.transaction("notes", "readonly");
            const req = tx.objectStore("notes").getAll();
            req.onsuccess = () => resolve(req.result || []);
            req.onerror = () => reject(req.error);
          });
          db.close();
          const hit = rows.find((r) => JSON.stringify(r).includes(needle));
          // The marker is in the BODY the flow typed, so `found` proves the body
          // reached the store and says nothing about the title. Report what the
          // record actually holds, and where it is filed: a note whose title is
          // empty and a note filed in a bucket the list does not open look the
          // same from the outside, and they are different defects.
          return {
            found: Boolean(hit),
            count: rows.length,
            title: hit ? String(hit.title ?? "") : null,
            folderId: hit ? (hit.folderId ?? null) : null,
            bodyHasMarker: hit ? String(hit.body ?? "").includes(needle) : false,
          };
          }, marker);
        }
        if (!stored.found) {
          throw new Error(`the editor shows the note but the notes store does not hold it (${stored.count ?? 0} row(s)): it will be gone after a refresh`);
        }

        await page.reload({ waitUntil: "domcontentloaded" });
        // The store holds it (checked above), so this half is about what the
        // screen shows after a reload. Wait for the note to appear rather than
        // for a fixed sleep, and when it does not, say what the list does show:
        // a note filed somewhere the reload does not open is a different bug
        // from a list that never reads the store, and the message has to tell
        // them apart.
        let shown = false;
        const deadline = Date.now() + 60_000;
        let openedBucket = false;
        while (Date.now() < deadline) {
          if ((await text(page)).includes(marker)) { shown = true; break; }
          // The notes root lists FOLDERS only; a loose note lives inside
          // the Unfiled bucket card, so its title is not on the root at
          // any wait length. Open the bucket the way a student does.
          if (!openedBucket) {
            const bucket = page.getByRole("button", { name: /unfiled/i }).first();
            if (await bucket.count()) { await bucket.click().catch(() => {}); openedBucket = true; }
          }
          await page.waitForTimeout(500);
        }
        if (!shown) {
          const listed = await page.evaluate(() =>
            [...document.querySelectorAll("[data-note-title], li, [role='option'], button")]
              .map((el) => (el.textContent || "").replace(/\s+/g, " ").trim())
              .filter(Boolean)
              .slice(0, 20),
          );
          throw new Error(
            `the note is in the store but the screen does not show it after a reload. ` +
              `Stored record: title=${JSON.stringify(stored.title)} folder=${JSON.stringify(stored.folderId)} ` +
              `bodyHasMarker=${stored.bodyHasMarker} of ${stored.count} row(s). ` +
              `The page lists: ${listed.join(" | ") || "(nothing)"}`,
          );
        }
        return `created "${marker}", found in the notes store, survived a reload`;
      },
    },
    {
      name: "rating a flashcard writes a review, not just a new card on screen",
      covers: ["/flashcards"],
      route: "/flashcards",
      async run({ page }) {
        // The shipped sample deck is two cards, which is enough to grade one.
        // A rating that advances the card and writes nothing leaves a student
        // studying the same card forever, with no error anywhere - so the
        // assertion is the review record, not the card that moved.
        await page.goto(`${BASE}/flashcards/?uid=flashcard-sample-deck`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        const dialog = page.locator('[role="dialog"], [role="alertdialog"]').first();
        await dialog.waitFor({ timeout: 60_000 });
        const start = dialog.getByRole("button", { name: /study\s+\d+\s+cards?/i }).first();
        // The sheet paints before the deck count it labels the start
        // control with; counting once read that gap as no control.
        const startShown = await start.waitFor({ timeout: 30_000 }).then(() => true).catch(() => false);
        if (!startShown) {
          throw new Error("the deck session sheet offers no start control, so grading cannot be reached");
        }
        const before = await storeRowCount(page, "flashcardReviews");
        await start.click();
        await page.waitForTimeout(1_200);

        // Space reveals the card, "1" rates it Again - the app's own bindings
        // (shortcuts.ts: flashcard.flip = space, flashcard.again = 1).
        await page.keyboard.press(" ");
        await page.waitForTimeout(700);
        await page.keyboard.press("1");
        // Poll the store: the review write is async and a fixed sleep
        // under load sampled before it landed.
        let after = await storeRowCount(page, "flashcardReviews");
        const gradeDeadline = Date.now() + 20_000;
        while (after <= before && Date.now() < gradeDeadline) {
          await page.waitForTimeout(400);
          after = await storeRowCount(page, "flashcardReviews");
        }
        if (after < 0) throw new Error("the app has no flashcardReviews store, so no review could be written");
        if (after <= before) {
          throw new Error(`rating a card wrote no review record (${before} before, ${after} after): the card moved and the schedule did not`);
        }
        return `graded one card, flashcardReviews ${before} -> ${after}`;
      },
    },
    {
      name: "Study All on a flashcard folder opens the session sheet, not Deck Not Found",
      covers: ["/flashcards"],
      route: "/flashcards",
      async run({ page }) {
        // A branch folder aggregates its descendant decks. Study All syncs
        // ?uid=<branch>, and the deep-link validator used to load that uid
        // as a leaf pack, throw "No JSON data files", and replace the whole
        // studio with Deck Not Found (QC 2027-01-01). The assertion is the
        // sheet with a start control, and the absence of the error state.
        await page.goto(`${BASE}/flashcards/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        const folder = page.getByRole("button", { name: /acute care/i }).first();
        await folder.waitFor({ timeout: 60_000 });
        await folder.click();
        const studyAll = page.getByRole("button", { name: /study all/i }).first();
        await studyAll.waitFor({ timeout: 30_000 });
        await studyAll.click();
        const dialog = page.locator('[role="dialog"], [role="alertdialog"]').first();
        const opened = await dialog.waitFor({ timeout: 30_000 }).then(() => true).catch(() => false);
        const body = await text(page);
        if (/deck not found/i.test(body)) {
          throw new Error("Study All on a folder landed on Deck Not Found: the branch uid was judged as a leaf pack");
        }
        if (!opened) throw new Error(`Study All opened no session sheet: ${body.slice(0, 240)}`);
        const start = dialog.getByRole("button", { name: /study\s+\d+\s+cards?/i }).first();
        const startShown = await start.waitFor({ timeout: 30_000 }).then(() => true).catch(() => false);
        if (!startShown) throw new Error("the folder session sheet offers no start control");
        return "folder Study All opened the session sheet with a start control";
      },
    },
    {
      name: "a new note takes the first keystrokes without a click into the editor",
      covers: ["/notes"],
      route: "/notes",
      async run({ page }) {
        // Create -> type used to go nowhere: focus stayed on <body>, the
        // empty note autosaved, and the student's first sentence vanished
        // (QC 2027-01-01). Type WITHOUT clicking any field first, then
        // Enter into the body, and assert both reached the store.
        const marker = `E2E focus ${Date.now()}`;
        await page.goto(`${BASE}/notes/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        const newNote = page.getByRole("button", { name: /new note/i }).first();
        await newNote.waitFor({ timeout: 60_000 });
        await newNote.click();
        const titleField = page.getByPlaceholder(/note title/i).first();
        await titleField.waitFor({ timeout: 20_000 });
        await page.keyboard.type(marker);
        const titleValue = await titleField.inputValue();
        if (titleValue !== marker) {
          throw new Error(`typing after New note did not land in the title (title=${JSON.stringify(titleValue)}): focus was not in the editor`);
        }
        await page.keyboard.press("Enter");
        await page.keyboard.type(`Body ${marker}`);
        let stored = false;
        for (let attempt = 0; attempt < 40 && !stored; attempt++) {
          if (attempt) await page.waitForTimeout(500);
          stored = await page.evaluate(async (needle) => {
            const open = () => new Promise((resolve, reject) => {
              const req = indexedDB.open("osler-db-v1");
              req.onsuccess = () => resolve(req.result);
              req.onerror = () => reject(req.error);
            });
            const db = await open();
            if (!db.objectStoreNames.contains("notes")) { db.close(); return false; }
            const rows = await new Promise((resolve, reject) => {
              const req = db.transaction("notes", "readonly").objectStore("notes").getAll();
              req.onsuccess = () => resolve(req.result || []);
              req.onerror = () => reject(req.error);
            });
            db.close();
            return rows.some((r) => String(r.title ?? "") === needle && String(r.body ?? "").includes(needle));
          }, marker);
        }
        if (!stored) throw new Error("the typed title/body never reached the notes store");
        return "new note took title + Enter + body keystrokes with no editor click";
      },
    },
    {
      name: "a study-tracker card is created, stored, and survives a reload",
      covers: ["/study-tracker"],
      route: "/study-tracker",
      async run({ page }) {
        const marker = `E2E task ${Date.now()}`;
        // The tracker keeps its own store, so this cannot ride the progress
        // fixture: the flow creates a card through the UI, which is also the
        // only way to test the write path. The silent failure here is a card
        // that appears in a column and is gone after a refresh.
        await page.goto(`${BASE}/study-tracker/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        const newTask = page.getByRole("button", { name: /new task/i }).first();
        await newTask.waitFor({ timeout: 60_000 });
        await newTask.click();
        const titleInput = page.getByLabel(/task title/i).first();
        const opened = await titleInput
          .waitFor({ timeout: 20_000 })
          .then(() => true)
          .catch(() => false);
        if (!opened) {
          // A bare "Timeout 20000ms exceeded" cannot be classified by anyone:
          // it does not say what was waited for or what was on screen instead.
          const fields = await page.evaluate(() => {
            const dialog = document.querySelector('[role="dialog"], [role="alertdialog"]') || document.body;
            return {
              dialogPresent: Boolean(document.querySelector('[role="dialog"], [role="alertdialog"]')),
              labels: [...dialog.querySelectorAll("label")].map((l) => (l.textContent || "").trim().slice(0, 24)).filter(Boolean).slice(0, 10),
              inputs: [...dialog.querySelectorAll("input, textarea")].map((i) => i.getAttribute("placeholder") || i.getAttribute("aria-label") || i.getAttribute("name") || "(unnamed)").slice(0, 10),
              buttons: [...dialog.querySelectorAll("button")].map((b) => (b.textContent || "").trim().slice(0, 20)).filter(Boolean).slice(0, 8),
            };
          });
          throw new Error(`no field labelled "task title" appeared 20s after clicking New task: ${JSON.stringify(fields)}`);
        }
        await titleInput.fill(marker);
        await page.getByRole("button", { name: /^\s*create\s*$/i }).first().click();

        // Poll for the card: a fixed 1s sample under load read the board
        // before the create settled and called a stored card missing.
        let shown = "";
        const shownDeadline = Date.now() + 30_000;
        while (Date.now() < shownDeadline) {
          shown = await text(page);
          if (shown.includes(marker)) break;
          await page.waitForTimeout(500);
        }
        if (!shown.includes(marker)) {
          throw new Error(`the new card never appeared on the board: ${shown.slice(0, 240)}`);
        }

        // And it must be in the store, not only in React state. The record is
        // one of several in trackerRecords, so the check searches them for the
        // marker rather than assuming an id.
        const stored = await page.evaluate(async (needle) => {
          const open = () =>
            new Promise((resolve, reject) => {
              const req = indexedDB.open("osler-db-v1");
              req.onsuccess = () => resolve(req.result);
              req.onerror = () => reject(req.error);
            });
          const db = await open();
          if (!db.objectStoreNames.contains("trackerRecords")) {
            db.close();
            return false;
          }
          const values = await new Promise((resolve, reject) => {
            const tx = db.transaction("trackerRecords", "readonly");
            const req = tx.objectStore("trackerRecords").getAll();
            req.onsuccess = () => resolve(req.result || []);
            req.onerror = () => reject(req.error);
          });
          db.close();
          return values.some((v) => JSON.stringify(v).includes(needle));
        }, marker);
        if (!stored) {
          throw new Error("the card is on the board but no tracker record holds it: it exists only in memory and the next reload will lose it");
        }

        await page.reload({ waitUntil: "domcontentloaded" });
        // The board re-reads its store async after a reload; sampling at a
        // fixed 1.5s measured the machine, not the card. Poll with a
        // deadline - a card that never comes back still fails, by name.
        let survived = false;
        const reloadDeadline = Date.now() + 30_000;
        while (Date.now() < reloadDeadline) {
          if ((await text(page)).includes(marker)) { survived = true; break; }
          await page.waitForTimeout(500);
        }
        if (!survived) {
          throw new Error("the card did not survive a reload");
        }
        return `created "${marker}", present in trackerRecords, survived a reload`;
      },
    },
    {
      name: "the videos hub lists the shipped videos and opens one with its own chapters",
      covers: ["/videos"],
      route: "/videos",
      async run({ page }) {
        // The shipped videos are YouTube-sourced, so nothing can play in this
        // harness and a flow that claimed playback would be measuring an
        // iframe with no network. What is real: the listing, the opened
        // video's own metadata, and the chapters it ships with.
        //
        // One boot, deep link first, then the shell's own Videos nav back to
        // the hub. This used to goto the hub and then goto ?video= - two app
        // boots and two content-tree loads (the in-memory video cache does
        // not survive a reload), 27.3s on the dev CI run at 8d357a51, the
        // suite's second-slowest flow. Both assertions stand; only the
        // second boot goes.
        await page.goto(`${BASE}/videos/?video=ecg-basic-interpretation`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        // listAllVideos() resolves async; a fixed 2s read the hub (or a
        // half-loaded player) under local load and called it the wrong
        // video. Wait for the opened video's own title + chapters.
        const openedOk = await page
          .waitForFunction(
            () => {
              const body = document.body.innerText || "";
              return /ECG Interpretation/i.test(body) && /\bAxis\b/.test(body);
            },
            null,
            { timeout: 60_000 },
          )
          .then(() => true)
          .catch(() => false);
        const opened = await text(page);
        if (!openedOk && !/ECG Interpretation/i.test(opened)) {
          throw new Error(`opening the ECG video showed a different video: ${opened.slice(0, 240)}`);
        }
        // A chapter title from the shipped JSON: proof the page read the real
        // record rather than rendering the id it was given.
        if (!/\bAxis\b/.test(opened) || !/Rhythm/i.test(opened)) {
          throw new Error(`the opened video does not show its shipped chapters: ${opened.slice(0, 300)}`);
        }
        // Back to the hub through the player's own back control,
        // client-side, no second boot.
        await page
          .getByRole("button", { name: /back to videos/i })
          .or(page.getByRole("link", { name: /back to videos/i }))
          .first()
          .click({ timeout: 30_000 });
        // The hub renders under the player, so Cardiology alone would pass
        // even if the back control did nothing: the player must be gone.
        const hubOk = await page
          .waitForFunction(
            () => {
              const body = document.body.innerText || "";
              return /Cardiology/i.test(body) && !/back to videos/i.test(body);
            },
            null,
            { timeout: 25_000 },
          )
          .then(() => true)
          .catch(() => false);
        // The hub lists FOLDERS, not videos: the shipped ECG video
        // (ecg-basic-interpretation, public/osler-content/videos/cardiology/
        // clinical-skills/videos.json) lives under Cardiology > Clinical
        // Skills. The flow used to look for the video title on the hub and
        // reported a missing video for a hub that was doing its job.
        if (!hubOk) {
          const body = await text(page);
          throw new Error(`the videos hub does not list the shipped Cardiology folder: ${body.slice(0, 240)}`);
        }
        return "hub lists the shipped videos, ?video= opens the right one with its chapters";
      },
    },
  ],
};
