/**
 * The site-wide question number, where a student and a teacher read it.
 *
 * The number is bare digits by his choice, exactly like UrWorld, which means the
 * word beside it is the only thing carrying the meaning. Every flow here
 * asserts the word, in both states the app can be in:
 *
 *  - a numbered pack, where a surface reads "Question 9";
 *  - a pack served without numbers, which is what every pack published before
 *    the corpus was stamped looks like, where the surface must fall back to the
 *    pack-local id and name it as local rather than showing a naked number.
 *
 * The second state is the one older content is actually in, so it is not a
 * corner case: a fallback that renders a blank, or the string "undefined", or a
 * number that is really a position, would be invisible in the numbered flow.
 *
 * Content reaches the app through the Worker (`/v1/content/...`), and the
 * suite's stub serves those from `public/osler-content/` plus one UI fixture
 * pack (`quiz-ui-fixture`, two questions, weighted so the Review tab exists).
 * A flow that wants a different state of a pack therefore stubs the `/v1/`
 * path, not the shipped file path - stubbing the wrong one is a flow that
 * silently tests the state it meant to replace.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BASE } from "../lib/harness.mjs";
import { UI_FIXTURE_PACK } from "../lib/world.mjs";

const PACK_UID = "quiz-cardiology-acute-coronary";
const PACK_PATH = "cardiology/acute-coronary";
/** q-ac-001's number in the stamped corpus. */
const NUMBER = "9";
const LOCAL_ID = "q-ac-001";

/** The UI fixture pack: the only weighted pack. The Review list itself is
 *  every pack on the device (the shipped packs are numbered, so their rows
 *  read "Question 1" and up), so the review flows scope their assertions to
 *  the fixture's own rows, found by stem. Its question ids are `q-six` and
 *  `q-long`. */
const FIXTURE_PACK_PATH = "ui-fixture";
const FIXTURE_QIDS = ["1042", "1043"];

/**
 * Store the student's skin choice before the app reads it.
 *
 * Quiz settings hydrate from the `settings` store under `quiz-settings-v1`, and
 * the store merges what it finds over its defaults, so writing the one field is
 * enough - and writing it here is the same thing the settings panel does.
 */
async function seedUrWorldSkin(page) {
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
  // Wait for the app to create its database before writing into it. The old
  // version enumerated whatever databases existed at domcontentloaded and
  // wrote into any with a settings store - on a loaded box the app had not
  // created one yet, the loop wrote nothing, and the flow then waited 60s
  // for a UrWorld bar on a session running in the Osler skin. Polling
  // `databases()` (never opening by name, which would create an empty v1
  // database and break the app's own upgrade) is the same discipline
  // seedContent uses. The write is read back: a seed that did not land is
  // a harness failure and must say so here, not three screens later.
  const seeded = await page.evaluate(async () => {
    const deadline = Date.now() + 30_000;
    let db = null;
    while (Date.now() < deadline && !db) {
      const dbs = (await indexedDB.databases?.()) ?? [];
      if (dbs.some((d) => d.name === "osler-db-v1")) {
        const candidate = await new Promise((resolve) => {
          const req = indexedDB.open("osler-db-v1");
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => resolve(null);
        });
        if (candidate && candidate.objectStoreNames.contains("settings")) db = candidate;
        else candidate?.close();
      }
      if (!db) await new Promise((r) => setTimeout(r, 200));
    }
    if (!db) return { ok: false, reason: "the app never created its settings store" };
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction("settings", "readwrite");
        tx.objectStore("settings").put({ key: "quiz-settings-v1", value: { interfaceMode: "urworld" } });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
      if (db.objectStoreNames.contains("sessions")) {
        await new Promise((resolve) => {
          const tx = db.transaction("sessions", "readwrite");
          tx.objectStore("sessions").delete("session:__active__");
          tx.oncomplete = resolve;
          tx.onerror = resolve;
          tx.onabort = resolve;
        });
      }
      const readBack = await new Promise((resolve) => {
        const req = db.transaction("settings", "readonly").objectStore("settings").get("quiz-settings-v1");
        req.onsuccess = () => resolve(req.result?.value?.interfaceMode ?? null);
        req.onerror = () => resolve(null);
      });
      return readBack === "urworld"
        ? { ok: true }
        : { ok: false, reason: `the settings write read back as ${JSON.stringify(readBack)}` };
    } finally {
      db.close();
    }
  });
  if (!seeded.ok) throw new Error(`could not seed the UrWorld skin: ${seeded.reason}`);
}

async function startPack(page) {
  await page.goto(`${BASE}/qbank/?uid=${PACK_UID}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
  // ?uid= auto-opens the launch dialog (a lazy chunk); its Start commits the
  // session. The old any-"Start"-then-maybe-confirm dance raced that chunk.
  const start = page.locator('[data-walkthrough="launch-start"]').first();
  await start.waitFor({ timeout: 90_000 });
  await start.click();
}

/** The bar's own line: the small print under "Question N of M". */
async function barLine(page) {
  const bar = page.locator(".tb-info").first();
  const found = await bar.waitFor({ timeout: 60_000 }).then(() => true).catch(() => false);
  if (!found) {
    // A bare locator timeout cannot tell "session never started" from
    // "started in the Osler skin" - the two causes this wait has had. The
    // screen that did paint can.
    const text = (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 300);
    throw new Error(`no UrWorld session bar (.tb-info) after 60s; the screen reads: ${text}`);
  }
  return (await bar.innerText()).replace(/\s+/g, " ").trim();
}

/**
 * Rewrite a pack as the Worker serves it.
 *
 * `edit` gets the parsed body and returns it; the route is fulfilled from that
 * body, so the app sees exactly what a real instance would send.
 *
 * The body comes from the same source the suite's stub serves it from
 * (lib/world.mjs): the shipped file under `public/osler-content/`, or
 * `UI_FIXTURE_PACK` for the fixture pack, which has no file. It is never
 * fetched through the route: `route.fetch()` bypasses every route handler,
 * the stub's included, and asks the static server for
 * `/v1/content/qbank/.../questions.json` - a path only the stub answers. The
 * server replies 404 HTML, and parsing that as JSON is the crash that took
 * the suite down on dev.
 */
async function servePack(page, packPath, edit) {
  const body = packBody(packPath);
  await page.route(`**/v1/content/qbank/${packPath}/questions.json*`, async (route) => {
    // A fresh clone per request: `edit` mutates what it is given, and the
    // app may ask for the pack more than once.
    await route.fulfill({ json: edit(structuredClone(body)) });
  });
}

/** The pack body the stub would serve for `packPath`, read at its source. */
function packBody(packPath) {
  if (packPath === FIXTURE_PACK_PATH) return structuredClone(UI_FIXTURE_PACK.questions);
  const file = join(import.meta.dirname, "../../../public/osler-content/qbank", packPath, "questions.json");
  if (!existsSync(file)) {
    throw new Error(
      `servePack: no shipped pack at ${file}, so /v1/content/qbank/${packPath}/questions.json has no body to rewrite`,
    );
  }
  return JSON.parse(readFileSync(file, "utf8"));
}

/** Strip every number, the way a pack published before the stamp looks. */
function withoutNumbers(body) {
  const strip = (item) => {
    if (item && typeof item === "object") {
      delete item.qid;
      for (const value of Object.values(item)) if (Array.isArray(value)) value.forEach(strip);
    }
  };
  strip(body);
  return body;
}

/** Give each question a number, the way a stamped pack looks. */
function withNumbers(body) {
  let i = 0;
  const stamp = (item) => {
    if (item && typeof item === "object") {
      if (typeof item.id === "string") item.qid = FIXTURE_QIDS[i++] ?? String(2000 + i);
      for (const value of Object.values(item)) if (Array.isArray(value)) value.forEach(stamp);
    }
  };
  stamp(body);
  return body;
}

/** The fixture questions' stems, as the review rows show them. */
const FIXTURE_STEMS = [
  "Which artery supplies the anterior wall of the heart?",
  "Which single option below is the longest",
];

/**
 * The identity chips on the FIXTURE pack's review rows, as text.
 *
 * The review list is every pack on the device, and the shipped packs are
 * numbered - reading every chip and calling the first one the fixture's is
 * how this flow reported "Question 1" (the Arabic pack's first row) as a
 * missing local label. The fixture rows are the ones whose stem is the
 * fixture's; their chips are the only ones these flows may judge.
 */
async function reviewChips(page) {
  const chip = page.locator("[data-qid-chip]").first();
  await chip.waitFor({ timeout: 60_000 });
  const deadline = Date.now() + 30_000;
  let chips = [];
  while (Date.now() < deadline) {
    chips = await page.evaluate((stems) => {
      const rows = [...document.querySelectorAll("li")].filter((li) =>
        stems.some((stem) => (li.textContent || "").includes(stem)),
      );
      return rows
        .map((li) => li.querySelector("[data-qid-chip]")?.textContent?.replace(/\s+/g, " ").trim() ?? null)
        .filter(Boolean);
    }, FIXTURE_STEMS);
    if (chips.length >= FIXTURE_STEMS.length) break;
    await page.waitForTimeout(400);
  }
  if (chips.length < FIXTURE_STEMS.length) {
    throw new Error(
      `the review list shows ${chips.length} fixture row(s), expected ${FIXTURE_STEMS.length}: ${chips.join(" | ") || "(none)"}`,
    );
  }
  return chips;
}

export const qidSurfacesSpec = {
  name: "question number surfaces",
  role: "student",
  flows: [
    {
      name: "the UrWorld session bar says which question this is, with its word",
      covers: ["/qbank"],
      role: "student",
      // The bar retreats its secondary line (the labelled number) below a
      // 1180px container (urworld.css), and at the default 1280 viewport the
      // bar itself is narrower than that - so the number was display:none
      // and innerText read "Item 1 of 6" on a bar that carries it. Measure
      // at a width where the line is on screen.
      viewport: { width: 1600, height: 900 },
      async run({ page }) {
        await seedUrWorldSkin(page);
        await startPack(page);
        const line = await barLine(page);
        // The word AND the number: "Question 9" or "سؤال 9". A bar showing a
        // naked "9" would read as a page or a position, which is exactly what
        // the number exists to stop.
        const labelled = new RegExp(`(Question|سؤال)\\s*${NUMBER}\\b`, "i").test(line);
        if (!labelled) {
          throw new Error(
            `the UrWorld session bar does not name question ${NUMBER} with its word. The bar reads: ${line.slice(0, 200)}`,
          );
        }
        if (new RegExp(`(^|[^\\d])${NUMBER}([^\\d]|$)`).test(line.replace(/(Question|سؤال)\s*\d+/gi, ""))) {
          throw new Error(`the bar shows ${NUMBER} a second time without its word: ${line.slice(0, 200)}`);
        }
        return `the UrWorld bar reads "${line.slice(0, 80)}" for a numbered pack`;
      },
    },
    {
      name: "a pack with no numbers falls back to the local id, and says it is local",
      covers: ["/qbank"],
      role: "student",
      viewport: { width: 1600, height: 900 },
      async run({ page }) {
        await servePack(page, PACK_PATH, withoutNumbers);
        await seedUrWorldSkin(page);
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
                { kind: "ticket", category: "support", packUid: "", packTitle: "", itemId: "t-1", itemIndex: null, title: "Written pack will not open", snippet: "", score: 1, ticketId: "t-1", ticketNo: 1042, ticketStatus: "open", refNumber: 1042, refKind: "ticket" },
                { kind: "question", category: "qbank", packUid: PACK_UID, packTitle: "Acute coronary syndrome", itemId: "q-ac-001", itemIndex: null, title: "Acute coronary syndrome", snippet: "", score: 1, qid: "1042", refNumber: 1042, refKind: "question" },
              ],
              total: 2,
              built: true,
              exact: { kind: "any", number: 1042, incomplete: false },
            },
          });
        });

        await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        // The shell's own control first: pressing the shortcut on a screen
        // that has not mounted its handler opens nothing.
        await page.getByRole("button", { name: /search everything/i }).first().waitFor({ timeout: 60_000 });
        await page.keyboard.press("Control+k");
        const input = page.getByRole("combobox").first();
        await input.waitFor({ timeout: 30_000 });
        await input.fill("1042");

        const panel = page.locator('[data-radix-popper-content-wrapper], [role="dialog"]').first();
        await panel.waitFor({ timeout: 30_000 });
        let text = "";
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline) {
          text = (await panel.innerText()).replace(/\s+/g, " ");
          // Both labels, not the bare number: the empty state echoes the
          // query (No results for "1042") while the remote search is still
          // out, and breaking on that read a working search as broken
          // (CI 160419184023). Poll until the hits themselves land.
          if (/Question\s*1042/i.test(text) && /Ticket\s*1042/i.test(text)) break;
          await page.waitForTimeout(400);
        }
        if (!/Question\s*1042/i.test(text)) {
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
      name: "the review list carries the same number, with its word",
      covers: ["/qbank"],
      role: "student",
      async run({ page }) {
        // The fixture rows come from the weighted UI fixture pack, which
        // ships without numbers - so this flow stamps them at the Worker
        // boundary. (The shipped packs' rows are numbered already and are
        // not this flow's to judge; reviewChips scopes to the fixture.)
        // Without that the surface has nothing numbered to show, and the
        // assertion would be reading the fallback instead of the number.
        await servePack(page, FIXTURE_PACK_PATH, withNumbers);
        await page.goto(`${BASE}/qbank/?tab=review`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        const chips = await reviewChips(page);
        if (!chips.length) throw new Error("the review list rendered no identity chip at all");
        const bad = chips.find((chip) => !/(Question|سؤال)\s*\d+/i.test(chip));
        if (bad) throw new Error(`a review chip shows an identity without its word: "${bad}"`);
        const numbered = chips.filter((chip) => FIXTURE_QIDS.some((qid) => chip.includes(qid)));
        if (!numbered.length) {
          throw new Error(`the stamped numbers ${FIXTURE_QIDS.join("/")} are not on any review row: ${chips.slice(0, 4).join(" | ")}`);
        }
        return `${chips.length} review rows carry a labelled number (first: "${chips[0]}")`;
      },
    },
    {
      name: "a review row from an unnumbered pack names the local id as local",
      covers: ["/qbank"],
      role: "student",
      async run({ page }) {
        // The fixture pack as it ships: no numbers. Its rows are the
        // fallback, and the fallback has to carry the local id AND say that
        // is what it is. The shipped packs' numbered rows sit in the same
        // list and must not be read as the fixture's.
        await page.goto(`${BASE}/qbank/?tab=review`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        const chips = await reviewChips(page);
        if (!chips.length) throw new Error("the review list rendered no identity chip at all");
        for (const chip of chips) {
          if (!/(Question ID|رقم السؤال)/i.test(chip)) {
            throw new Error(`a review row from an unnumbered pack shows "${chip}" without saying it is the local id`);
          }
          if (!/q-[a-z0-9-]+/i.test(chip)) {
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
        await openSearch.waitFor({ timeout: 30_000 });
        await openSearch.click();
        const box = page.getByRole("textbox").first();
        await box.waitFor({ timeout: 30_000 });
        await box.fill("Acute coronary");
        await page.waitForTimeout(800);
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

        // Paste it back into the builder. The field is found by its own
        // placeholder ("12-0042, 12-0043..."), not by position: the create tab
        // has more than one text input, and filling the wrong one is a flow
        // that fails while the feature works.
        await page.goto(`${BASE}/qbank/?tab=create`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        const ids = page.getByPlaceholder(/12-0042/).first();
        await ids.waitFor({ timeout: 60_000 });
        await ids.fill(copied);
        await page.waitForTimeout(2_000);
        const body = (await page.locator("body").innerText()).replace(/\s+/g, " ");
        if (/not found|غير موجود/i.test(body)) {
          throw new Error(`the copied number ${copied} was reported as not found when pasted back`);
        }
        // The builder's own action, by name: "Build test from these IDs". It is
        // disabled until a reference resolves, so its state IS the resolver's
        // verdict on the pasted string.
        const build = page.getByRole("button", { name: /build test from these ids|أنشئ اختبارًا من هذه المعرّفات/i }).first();
        await build.waitFor({ timeout: 30_000 });
        const disabled = await build.isDisabled();
        if (disabled) throw new Error(`the copied number ${copied} left the build action disabled, so nothing resolved`);
        return `the editor chip copied "${copied}" and the builder resolved it`;
      },
    },
  ],
};
