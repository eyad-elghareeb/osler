/**
 * The site-wide question number, where a student reads it.
 *
 * The number is bare digits by his choice, exactly like UWorld, which means the
 * word beside it is the only thing carrying the meaning. These flows assert the
 * word, in both states the app can be in:
 *
 *  - a numbered pack, where the UWorld session bar reads "Question 9";
 *  - a pack served without numbers, which is what every pack published before
 *    the corpus was stamped looks like, where the bar must fall back to the
 *    pack-local id and name it as local rather than showing a naked number.
 *
 * The second state is the one his own content is actually in, so it is not a
 * corner case: a fallback that renders a blank, or the string "undefined", or a
 * number that is really a position, would be invisible in the numbered flow.
 *
 * The bar only exists in the UWorld skin, and no shipped pack selects it, so the
 * skin is seeded the way a student's choice is stored - in the settings store -
 * rather than by clicking through settings on every run.
 */
import { BASE } from "../lib/harness.mjs";

const PACK = "quiz-cardiology-acute-coronary";
/** q-ac-001's number in the stamped corpus; the flow reads it back off the bar. */
const NUMBER = "9";
const LOCAL_ID = "q-ac-001";

/**
 * Store the student's skin choice before the app reads it.
 *
 * Quiz settings hydrate from the `settings` store under `quiz-settings-v1`, and
 * the store merges what it finds over its defaults, so writing the one field is
 * enough - and writing it here is the same thing the settings panel does.
 */
async function seedUworldSkin(page) {
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
  await page.evaluate(async () => {
    const dbs = (await indexedDB.databases?.()) ?? [];
    for (const { name } of dbs) {
      if (!name) continue;
      const db = await new Promise((resolve) => {
        const req = indexedDB.open(name);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      });
      if (!db) continue;
      try {
        if (db.objectStoreNames.contains("settings")) {
          await new Promise((resolve) => {
            const tx = db.transaction("settings", "readwrite");
            tx.objectStore("settings").put({ key: "quiz-settings-v1", value: { interfaceMode: "uworld" } });
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => resolve(false);
          });
        }
        if (db.objectStoreNames.contains("sessions")) {
          db.transaction("sessions", "readwrite").objectStore("sessions").delete("session:__active__");
        }
      } catch {
        /* a store this flow does not own */
      }
      db.close();
    }
  });
}

async function startPack(page) {
  await page.goto(`${BASE}/qbank/?uid=${PACK}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
  const start = page.getByRole("button", { name: /^\s*(start quiz|start session|start|ابدأ)\s*$/i }).first();
  await start.waitFor({ timeout: 90_000 });
  await start.click();
  const confirm = page.getByRole("button", { name: /^\s*(start quiz|start session|start|ابدأ)\s*$/i }).first();
  if (await confirm.count()) await confirm.click().catch(() => {});
}


/**
 * Make one pack weighted, so the Review tab exists at all.
 *
 * The tab is gated on the instance having at least one weighted file
 * (`treeHasWeightedFile`), and no shipped pack carries a weight - a student's
 * Review tab is empty on a fresh install by design. Stubbing the manifest is
 * the same thing an admin does by setting a review weight, without the click
 * path through the studio.
 */
async function weightOnePack(page) {
  await page.route("**/osler-content/qbank/manifest.json*", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    const walk = (nodes) => {
      for (const node of Array.isArray(nodes) ? nodes : []) {
        if (Array.isArray(node?.files) && node.files.length && !node.reviewWeight) {
          node.reviewWeight = 60;
          return true;
        }
        if (Array.isArray(node?.items) && walk(node.items)) return true;
      }
      return false;
    };
    walk(body.items);
    await route.fulfill({ response, json: body });
  });
}

/** Serve one pack without any `qid` field: the pre-stamp state. */
async function stripPackNumbers(page, packPath) {
  await page.route(`**/osler-content/qbank/${packPath}/questions.json*`, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    const strip = (item) => {
      if (item && typeof item === "object") {
        delete item.qid;
        for (const value of Object.values(item)) if (Array.isArray(value)) value.forEach(strip);
      }
    };
    strip(body);
    await route.fulfill({ response, json: body });
  });
}

/** Every identity chip the review list is showing, as text. */
async function reviewChips(page) {
  const chip = page.locator("[data-qid-chip]").first();
  await chip.waitFor({ timeout: 60_000 });
  return (await page.locator("[data-qid-chip]").allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim());
}

/** The bar's own line: the small print under "Question N of M". */
async function barLine(page) {
  const bar = page.locator(".tb-info").first();
  await bar.waitFor({ timeout: 60_000 });
  return (await bar.innerText()).replace(/\s+/g, " ").trim();
}

export const qidSurfacesSpec = {
  name: "question number surfaces",
  role: "student",
  flows: [
    {
      name: "the UWorld session bar says which question this is, with its word",
      covers: ["/qbank"],
      role: "student",
      async run({ page }) {
        await seedUworldSkin(page);
        await startPack(page);
        const line = await barLine(page);
        // The word AND the number: "Question 9" or "سؤال 9". A bar showing a
        // naked "9" would read as a page or a position, which is exactly what
        // the number exists to stop.
        const labelled = new RegExp(`(Question|سؤال)\\s*${NUMBER}\\b`, "i").test(line);
        if (!labelled) {
          throw new Error(
            `the UWorld session bar does not name question ${NUMBER} with its word. The bar reads: ${line.slice(0, 200)}`,
          );
        }
        if (new RegExp(`(^|[^\\d])${NUMBER}([^\\d]|$)`).test(line.replace(/(Question|سؤال)\s*\d+/gi, ""))) {
          throw new Error(`the bar shows ${NUMBER} a second time without its word: ${line.slice(0, 200)}`);
        }
        return `the UWorld bar reads "${line.slice(0, 80)}" for a numbered pack`;
      },
    },
    {
      name: "a bare number in search comes back as both a question and a ticket, each labelled",
      covers: ["/"],
      role: "student",
      async run({ page }) {
        // The two spaces collide numerically on purpose, so the panel is where
        // the design either holds or fails: one row must say "Question 1042"
        // and the other "Ticket 1042", in their own groups. A row showing a
        // naked 1042 would be the ambiguity he accepted the design to avoid.
        //
        // The Worker's matching is covered by its own tests (ref-lookup and
        // ticket-numbers); what this asserts is that the panel draws both kinds
        // with their word once the Worker has found them.
        await page.route("**/v1/search*", async (route) => {
          await route.fulfill({
            json: {
              items: [
                { kind: "ticket", ticketId: "t-1", ticketNo: 1042, title: "Written pack will not open" },
                { packUid: "quiz-cardiology-acute-coronary", itemId: "q-ac-001", itemIndex: 0, qid: "1042", snippet: "A 58-year-old man with crushing chest pain", packTitle: "Acute coronary syndrome" },
              ],
              total: 2,
              built: true,
              exact: { kind: "mixed", number: 1042, incomplete: false },
            },
          });
        });

        await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        await page.keyboard.press("Control+K");
        const input = page.getByPlaceholder(/search|ابحث/i).first();
        await input.waitFor({ timeout: 30_000 });
        await input.fill("1042");

        const panel = page.locator('[role="dialog"], [role="listbox"], body').first();
        const found = await page
          .getByText(/Question\s*1042/i)
          .first()
          .waitFor({ timeout: 30_000 })
          .then(() => true)
          .catch(() => false);
        const text = (await panel.innerText()).replace(/\s+/g, " ");
        if (!found) {
          throw new Error(`a question hit for 1042 was not shown with its word. The panel says: ${text.slice(0, 300)}`);
        }
        if (!/Ticket\s*1042/i.test(text)) {
          throw new Error(`the ticket hit for 1042 is missing or unlabelled, so the two spaces would read as one: ${text.slice(0, 300)}`);
        }
        // The groups are what keep them apart even at a glance.
        if (!/Tickets/i.test(text)) {
          throw new Error(`the ticket hit is not in its own group, so a student cannot tell the two kinds apart: ${text.slice(0, 300)}`);
        }
        return `search for 1042 showed "Question 1042" and "Ticket 1042" in separate groups`;
      },
    },
    {
      name: "a pack with no numbers falls back to the local id, and says it is local",
      covers: ["/qbank"],
      role: "student",
      async run({ page }) {
        // Serve this one pack without its qid fields: the state every pack
        // published before the corpus was stamped is in. Stripping at the
        // network layer exercises the component's real branch, rather than a
        // fixture that sets a prop.
        await page.route("**/osler-content/qbank/cardiology/acute-coronary/questions.json*", async (route) => {
          const response = await route.fetch();
          const body = await response.json();
          const strip = (item) => {
            if (item && typeof item === "object") {
              delete item.qid;
              for (const value of Object.values(item)) if (Array.isArray(value)) value.forEach(strip);
            }
          };
          strip(body);
          await route.fulfill({ response, json: body });
        });

        await seedUworldSkin(page);
        await startPack(page);
        const line = await barLine(page);
        if (!line.toLowerCase().includes(LOCAL_ID)) {
          throw new Error(
            `an unnumbered pack did not fall back to its local id (${LOCAL_ID}). The bar reads: ${line.slice(0, 200)}`,
          );
        }
        if (!/Question ID|رقم السؤال/i.test(line)) {
          throw new Error(
            `the fallback shows ${LOCAL_ID} without saying it is the pack-local id, so it reads as a site-wide number: ${line.slice(0, 200)}`,
          );
        }
        if (/undefined|null|NaN/.test(line)) {
          throw new Error(`the fallback rendered a missing value as text: ${line.slice(0, 200)}`);
        }
        return `an unnumbered pack reads "${line.slice(0, 80)}" - the local id, named as local`;
      },
    },
    {
      name: "the review list carries the same number, with its word",
      covers: ["/qbank"],
      role: "student",
      async run({ page }) {
        // The review list is the second place a student meets a question, and
        // a row that shows a different identity from the session bar (or none)
        // is a row they cannot report. It sits behind the review gate, so the
        // gate is opened by weighting a pack rather than skipped.
        await weightOnePack(page);
        await page.goto(`${BASE}/qbank/?tab=review`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        const chips = await reviewChips(page);
        if (!chips.length) throw new Error("the review list rendered no identity chip at all");
        const bad = chips.find((chip) => !/(Question|سؤال)\s*\d+/i.test(chip));
        if (bad) throw new Error(`a review chip shows an identity without its word: "${bad}"`);
        return `${chips.length} review rows carry a labelled number (first: "${chips[0]}")`;
      },
    },
    {
      name: "a review row from an unnumbered pack names the local id as local",
      covers: ["/qbank"],
      role: "student",
      async run({ page }) {
        await weightOnePack(page);
        await stripPackNumbers(page, "cardiology/acute-coronary");
        await page.goto(`${BASE}/qbank/?tab=review`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        const chips = await reviewChips(page);
        if (!chips.length) throw new Error("the review list rendered no identity chip at all");
        for (const chip of chips) {
          if (!/(Question ID|رقم السؤال)/i.test(chip)) {
            throw new Error(`a review row from an unnumbered pack shows "${chip}" without saying it is the local id`);
          }
          if (!/q-ac-\d+/i.test(chip)) {
            throw new Error(`a review row from an unnumbered pack does not show its local id: "${chip}"`);
          }
          if (/undefined|null|NaN/.test(chip)) {
            throw new Error(`a review row rendered a missing value as text: "${chip}"`);
          }
        }
        return `${chips.length} review rows fall back to a local id, named as local (first: "${chips[0]}")`;
      },
    },
    {
      name: "the number a teacher copies out of the editor pastes back in and resolves",
      covers: ["/admin/content", "/qbank"],
      role: "admin",
      async run({ page }) {
        // The round trip: the chip's clipboard payload must be the bare number
        // (nothing appended for display), and pasting that exact string into
        // the ID builder must resolve to a question rather than "not found".
        // The resolver half is pinned over the whole corpus by
        // scripts/test-qid-roundtrip.mjs; this is the browser half.
        await page.addInitScript(() => {
          window.__copiedQid = null;
          const write = async (value) => { window.__copiedQid = String(value); };
          Object.defineProperty(navigator, "clipboard", { value: { writeText: write }, configurable: true });
        });

        // The studio loads on demand (admin/opt-in-data.tsx): click, wait,
        // click again - the button is in the server-rendered HTML first.
        await page.goto(`${BASE}/admin/content/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        const load = page.getByRole("button", { name: /load data|تحميل البيانات/i }).first();
        for (let attempt = 0; attempt < 4; attempt++) {
          if (await load.count()) await load.click({ timeout: 5_000 }).catch(() => {});
          const ready = await page.getByText(/q-bank/i).first().waitFor({ timeout: attempt === 3 ? 60_000 : 6_000 }).then(() => true).catch(() => false);
          if (ready) break;
        }
        const openSearch = page.getByRole("button", { name: /search content/i }).first();
        if (!(await openSearch.count())) throw new Error("the studio has no search control");
        await openSearch.click();
        const box = page.getByRole("textbox").first();
        await box.waitFor({ timeout: 30_000 });
        await box.fill("Acute coronary");
        await page.waitForTimeout(600);
        await page.getByText(/Acute coronary/i).first().click();
        await page.waitForTimeout(1_500);

        const chip = page.locator("[data-qid-copy]").first();
        await chip.waitFor({ timeout: 60_000 });
        const payload = await chip.getAttribute("data-qid-copy");
        if (!/^[1-9][0-9]*$/.test(payload ?? "")) {
          throw new Error(`the editor chip's number is not bare digits: ${JSON.stringify(payload)}`);
        }
        await chip.click();
        const copied = await page.evaluate(() => window.__copiedQid);
        if (copied !== payload) {
          throw new Error(`the chip copied ${JSON.stringify(copied)} but its number is ${JSON.stringify(payload)}`);
        }

        // Paste it back: the builder must resolve it, not call it missing.
        await page.goto(`${BASE}/qbank/?tab=create`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        const ids = page.getByPlaceholder(/q-|id|معرّف/i).first();
        await ids.waitFor({ timeout: 60_000 });
        await ids.fill(copied);
        await page.waitForTimeout(1_500);
        const body = (await page.locator("body").innerText()).replace(/\s+/g, " ");
        if (/not found|غير موجود/i.test(body)) {
          throw new Error(`the copied number ${copied} was reported as not found when pasted back`);
        }
        // Unconditional: the build action must exist and must be enabled, or
        // nothing resolved. Guarding this on the button being present would
        // turn a missing control into a pass.
        const build = page.getByRole("button", { name: /start|ابدأ/i }).last();
        await build.waitFor({ timeout: 30_000 });
        const disabled = await build.isDisabled();
        if (disabled) throw new Error(`the copied number ${copied} left the build action disabled, so nothing resolved`);
        return `the editor chip copied "${copied}" and the builder resolved it`;
      },
    },
  ],
};
