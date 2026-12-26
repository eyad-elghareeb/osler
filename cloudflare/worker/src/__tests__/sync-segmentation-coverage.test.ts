import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { applySyncPush, getDocument } from "../sync-store";
import { SYNC_KINDS, MAX_DOCUMENT_BYTES } from "../sync-docs";
import { SEGMENTED_KINDS, PLAIN_ROW_WHILE_SINGLE } from "../sync-orchestrator";

/**
 * Every sync kind must survive its own growth.
 *
 * An unsegmented kind whose merged document passes MAX_DOCUMENT_BYTES 400s, and
 * the merge only ever unions records — so the document cannot shrink itself
 * back under the cap, the student's new records never reach the server, and the
 * client quarantines that kind with a visible sync error until enough content is
 * deleted to write tombstones. Four kinds were segmented (qbank, sessions,
 * tracker, annotations); notes, flashcards and the other five were not, and
 * notes in particular reach 2MB over a term of normal use.
 *
 * These tests pin the coverage (every kind, not just the ones that bit first)
 * and the row behaviour a student actually depends on: a light document keeps
 * the plain row it always had, a heavy one grows a numbered sibling instead of
 * failing, and shrinking back returns to the plain row with no stale segments.
 */

const userId = `seg-${crypto.randomUUID()}`;
const user = { id: userId, sync_shard: 1 } as any;

async function ensureTables() {
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS progress_documents (user_id TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, compressed INTEGER NOT NULL DEFAULT 0, raw_bytes INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, record_count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, kind))").run();
  await env.DB.prepare("ALTER TABLE progress_documents ADD COLUMN record_count INTEGER NOT NULL DEFAULT 0").run().catch(() => {});
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS sync_document_snapshots (user_id TEXT NOT NULL, kind TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, kind))").run();
}

async function rows(kind: string) {
  const result = await env.DB.prepare(
    "SELECT kind, raw_bytes FROM progress_documents WHERE user_id = ? AND (kind = ? OR kind LIKE ?) ORDER BY kind",
  ).bind(userId, kind, `${kind}:%`).all<any>();
  return (result.results ?? []).map((r) => r.kind as string);
}

async function push(kind: string, records: Record<string, unknown>) {
  return applySyncPush(env as any, user, { [kind]: { records } }, { waitUntil: () => {} });
}

function notesOf(bytes: number, from = 0) {
  const out: Record<string, unknown> = {};
  let i = from;
  while (JSON.stringify(out).length < bytes) {
    out[`n${i}`] = { id: `n${i}`, title: `n${i}`, body: "x".repeat(100_000), updatedAt: Date.now() + i };
    i += 1;
  }
  return out;
}

afterEach(async () => {
  // The pure coverage case never creates the tables; cleanup must not fail it.
  await env.DB.prepare("DELETE FROM progress_documents WHERE user_id = ?").bind(userId).run().catch(() => {});
  await env.DB.prepare("DELETE FROM sync_document_snapshots WHERE user_id = ?").bind(userId).run().catch(() => {});
});

describe("segmented sync kinds", () => {
  it("covers every sync kind, so no kind can outgrow one row", () => {
    const unsegmented = SYNC_KINDS.filter((kind) => !SEGMENTED_KINDS.has(kind));
    expect(unsegmented).toEqual([]);
    // Every segmented kind that was ever stored as a plain row must keep that
    // row while it fits in one segment, or the first push after this change
    // would rewrite every user's document for no gain.
    for (const kind of ["annotations", "notes", "flashcards", "articleHighlights", "bookmarks", "videos", "videoProgress", "achievements", "settings"]) {
      expect(PLAIN_ROW_WHILE_SINGLE.has(kind)).toBe(true);
    }
  });

  it("keeps a light notes document on its plain row", async () => {
    await ensureTables();
    await push("notes", { n1: { id: "n1", title: "one", body: "short", updatedAt: 1 } });
    expect(await rows("notes")).toEqual(["notes"]);
  });

  it("splits a 2.1MB notes document into segments instead of refusing it", async () => {
    await ensureTables();
    const big = notesOf(2_100_000);
    expect(JSON.stringify(big).length).toBeGreaterThan(MAX_DOCUMENT_BYTES);
    const res = await push("notes", big);
    expect(res.response.notes.updatedAt).toBeGreaterThan(0);
    const stored = await rows("notes");
    expect(stored).toEqual(["notes:1", "notes:2"]);
    // The whole document still round-trips: the next push merges against every
    // segment, so the stored document (read back — the push response carries
    // only the snapshot token) holds the old records AND the new one.
    await push("notes", { nNew: { id: "nNew", title: "new", body: "short", updatedAt: Date.now() + 10_000_000 } });
    const mergedRecords = (await getDocument(env as any, user, "notes")).records as Record<string, unknown>;
    expect(mergedRecords.nNew).toBeTruthy();
    expect(Object.keys(mergedRecords).length).toBe(Object.keys(big).length + 1);
  });

  it("deletes gapped and malformed zombie rows on the next push, keeping their records", async () => {
    await ensureTables();
    // A zombie layout the contiguous-count cleanup could never remove:
    // notes:3 with no notes:1/notes:2, plus a malformed sibling. The read
    // predicate serves both, so their records are part of the document —
    // the re-pack must fold them into the plain row and delete the rows by
    // their actual names, or they resurrect on every pull forever.
    const seed = async (kind: string, records: Record<string, unknown>) => {
      const payload = JSON.stringify(records);
      await env.DB.prepare(
        "INSERT INTO progress_documents (user_id, kind, payload, compressed, raw_bytes, record_count, updated_at) VALUES (?, ?, ?, 0, ?, ?, 1)",
      ).bind(userId, kind, payload, payload.length, Object.keys(records).length).run();
    };
    await seed("notes", { n0: { id: "n0", title: "plain", body: "short", updatedAt: 1 } });
    await seed("notes:3", { z1: { id: "z1", title: "zombie", body: "short", updatedAt: 1 } });
    await seed("notes:abc", { z2: { id: "z2", title: "malformed", body: "short", updatedAt: 1 } });
    await push("notes", { n1: { id: "n1", title: "new", body: "short", updatedAt: Date.now() } });
    expect(await rows("notes")).toEqual(["notes"]);
    const records = (await getDocument(env as any, user, "notes")).records as Record<string, unknown>;
    expect(Object.keys(records).sort()).toEqual(["n0", "n1", "z1", "z2"]);
  });

  it("returns to the plain row when the document shrinks again, leaving no stale segment", async () => {
    await ensureTables();
    await push("notes", notesOf(2_100_000));
    expect((await rows("notes")).length).toBeGreaterThan(1);
    // Tombstones are what the app writes on delete: the record is replaced by a
    // tiny one with a newer updatedAt, so the merged document really shrinks.
    const tombstoned: Record<string, unknown> = {};
    for (const key of Object.keys(notesOf(2_100_000))) {
      tombstoned[key] = { id: key, title: "", body: "", updatedAt: Date.now() + 1_000_000, deletedAt: Date.now() };
    }
    await push("notes", tombstoned);
    expect(await rows("notes")).toEqual(["notes"]);
  });
});
