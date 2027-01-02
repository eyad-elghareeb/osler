import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { blockedSourcePacks } from "../apkg/builder";
import { lookupRef } from "../ref-lookup";
import { clearPublishedCache, ensureSearchSchema, refreshCategory, searchContent } from "../search-index";
import { mergeKind } from "../sync-docs";
import { invalidateWorkerPlan, refreshWorkerPlan } from "../worker-plan";

/**
 * Round 4 (uploads/content/search/sync): two leaks of the same shape — a
 * guard that exists on the obvious door and not on the side doors.
 *
 * 1. A disabled engine is "gone", not hidden: the content and manifest
 *    routes 404 its category. Search snippets, exact-number lookup and the
 *    .apkg download re-check never asked, so switching flashcards/OSCE off
 *    still served their stems (and, via apkg, whole card backs) to students.
 * 2. The sync merge heals far-future ordering stamps so a poisoned record
 *    cannot pin itself against deletion — but only numeric ones. A
 *    string-encoded stamp ("9999999999999", as a crafted backup/P2P import
 *    carries) ranked through Number() and was stored verbatim, pinning the
 *    record forever.
 */

const db = () => (env as any).DB as D1Database;
const bucket = () => (env as any).CONTENT as R2Bucket;

async function setEngines(engines: Record<string, { enabled: boolean }>) {
  await bucket().put("_osler.config.json", JSON.stringify({ engines }));
  invalidateWorkerPlan();
  await refreshWorkerPlan(env as any);
}

beforeEach(async () => {
  await ensureSearchSchema(db());
  for (const table of ["search_fts", "search_docs", "search_state"]) {
    await db().prepare(`DELETE FROM ${table}`).run().catch(() => {});
  }
  clearPublishedCache();
});

afterEach(async () => {
  await bucket().delete("_osler.config.json");
  invalidateWorkerPlan();
});

describe("a disabled engine does not leak through search", () => {
  it("withholds flashcard hits once the flashcard engine is off", async () => {
    const manifest = {
      type: "flashcard",
      items: [{
        uid: "flashcard-cardio", title: "Cardiology", path: "cardio/", files: ["cards.json"],
        images: [], items: [], itemCount: 1,
      }],
    };
    await bucket().put("content-manifests/flashcard/manifest.json", JSON.stringify(manifest));
    await bucket().put("content-files/flashcard/cardio/cards.json", JSON.stringify({
      cards: [{ id: "c1", front: "Digoxin toxicity antidote?", back: "Fab fragments", tags: ["digoxin"] }],
    }));
    await refreshCategory(env as any, "flashcard");

    const on = await searchContent(env as any, { query: "digoxin" });
    expect(on.ok && on.page.total).toBe(1);

    await setEngines({ flashcard: { enabled: false } });
    const off = await searchContent(env as any, { query: "digoxin" });
    expect(off.ok).toBe(true);
    if (!off.ok) return;
    expect(off.page.total).toBe(0);
    expect(off.page.items).toEqual([]);
    // A typo of a term that only exists in the disabled deck must not be
    // suggested back either ("showing results for digoxin").
    const typo = await searchContent(env as any, { query: "digoxni" });
    expect(typo.ok).toBe(true);
    if (!typo.ok) return;
    expect(typo.page.corrected).toEqual([]);
    expect(typo.page.total).toBe(0);
  });

  it("withholds exact-number hits in a disabled category", async () => {
    const objects: Record<string, string> = {
      "content-files/osce/qid-index.json": JSON.stringify({ version: 1, entries: { "1042": ["cardio/station", "s1"] } }),
      "content-manifests/osce/manifest.json": JSON.stringify({
        items: [{ uid: "osce-cardio", title: "Cardio station", path: "cardio/station/", files: ["station.json"], items: [] }],
      }),
    };
    const fake = {
      CONTENT: {
        async get(key: string) {
          const text = objects[key];
          return text === undefined ? null : { size: text.length, async text() { return text; } };
        },
      },
      DB: { prepare: () => ({ bind: () => ({ first: async () => null }) }) },
    } as any;

    const on = await lookupRef(fake, { input: "1042", categories: ["osce"] });
    expect(on.questions).toHaveLength(1);

    await setEngines({ osce: { enabled: false } });
    const off = await lookupRef(fake, { input: "1042", categories: ["osce"] });
    expect(off.questions).toEqual([]);
    // Gone, not unreadable: the answer is complete, just empty.
    expect(off.incomplete).toBe(false);
  });

  it("blocks an .apkg download whose flashcard engine was switched off", async () => {
    await setEngines({ flashcard: { enabled: false } });
    const row = {
      id: "exp-r4", user_id: "student-1", cohort_id: "default", semester_id: null,
      source_packs: JSON.stringify(["flashcard/cardio"]),
    } as any;
    expect(await blockedSourcePacks(env as any, row)).toEqual(["flashcard/cardio"]);
  });
});

describe("a string-encoded future stamp cannot pin a sync record", () => {
  const future = Date.now() + 10 * 365 * 86_400_000;

  it("heals a string-stamped note on entry, then a tombstone deletes it", () => {
    const entered = mergeKind({}, { n1: { id: "n1", text: "pinned", updatedAt: String(future) } }, "notes");
    expect(Number(entered.records.n1.updatedAt)).toBeLessThanOrEqual(Date.now());
    const now = Date.now() + 1;
    const deleted = mergeKind(entered.records, { n1: { id: "n1", deletedAt: now, updatedAt: now } }, "notes");
    expect(deleted.records.n1.deletedAt).toBe(now);
  });

  it("heals a pre-poisoned stored string stamp on the next push", () => {
    const healed = mergeKind({ n1: { id: "n1", text: "pinned", updatedAt: String(future) } }, {}, "notes");
    expect(healed.changed).toBe(true);
    expect(Number(healed.records.n1.updatedAt)).toBeLessThanOrEqual(Date.now());
  });

  it("heals string stamps on flashcards and sessions too", () => {
    const card = mergeKind({}, { "d:c1": { ease: 2.5, lastReviewed: String(future) } }, "flashcards");
    expect(Number(card.records["d:c1"].lastReviewed)).toBeLessThanOrEqual(Date.now());
    const session = mergeKind({}, { s1: { id: "s1", completedAt: String(future), updatedAt: String(future) } }, "sessions");
    expect(Number(session.records.s1.completedAt)).toBeLessThanOrEqual(Date.now());
    expect(Number(session.records.s1.updatedAt)).toBeLessThanOrEqual(Date.now());
  });

  it("heals a string deletedAt so the tombstone can age out", () => {
    const now = Date.now();
    const entered = mergeKind({}, { n1: { id: "n1", deletedAt: String(future), updatedAt: now } }, "notes");
    expect(Number(entered.records.n1.deletedAt)).toBeLessThanOrEqual(now);
  });

  it("leaves a legitimate string stamp within the skew allowance alone", () => {
    const slightlyAhead = Date.now() + 60_000;
    const r = mergeKind({}, { n1: { id: "n1", text: "skewed", updatedAt: String(slightlyAhead) } }, "notes");
    expect(r.records.n1.updatedAt).toBe(String(slightlyAhead));
  });
});
