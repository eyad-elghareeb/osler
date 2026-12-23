import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { applySyncPush, getDocumentsBatch } from "../sync-store";

/**
 * The push response is a token envelope, not an echo of the merged
 * documents: per kind only `{ updatedAt }`, plus `errors` for refused kinds
 * and the `quota` the route attaches. No consumer ever read the records
 * that used to ride along — the app client (including the older build on
 * `main`) reads only `updatedAt`/`errors`/`quota` and converges via its
 * pull, and the student MCP tools stripped the records straight back out —
 * so echoing whole documents on every push was pure payload. These tests
 * pin the slim shape on both the changed and the no-op branch, and prove
 * a pre-existing stored document (an old instance's data, written before
 * snapshots/record_count existed) merges exactly as before: this change
 * touches no D1 schema and no stored format.
 */

const userIds: string[] = [];

function freshUser() {
  const user = { id: `push-response-${crypto.randomUUID()}`, sync_shard: 1 } as any;
  userIds.push(user.id);
  return user;
}

async function ensureTables() {
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS progress_documents (user_id TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, compressed INTEGER NOT NULL DEFAULT 0, raw_bytes INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, record_count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, kind))").run();
  await env.DB.prepare("ALTER TABLE progress_documents ADD COLUMN record_count INTEGER NOT NULL DEFAULT 0").run().catch(() => {});
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS sync_document_snapshots (user_id TEXT NOT NULL, kind TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, kind))").run();
}

afterEach(async () => {
  for (const userId of userIds.splice(0)) {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM progress_documents WHERE user_id = ?").bind(userId),
      env.DB.prepare("DELETE FROM sync_document_snapshots WHERE user_id = ?").bind(userId),
    ]).catch(() => {});
  }
});

describe("sync push response shape", () => {
  it("answers { updatedAt } per kind — changed, no-op and refused kinds alike — with errors and quota, and no records anywhere", async () => {
    await ensureTables();
    const user = freshUser();
    const note = { id: "n1", title: "Note", body: "b", updatedAt: 1000 };
    const card = { id: "t1", title: "Card", updatedAt: 1000 };

    const first = await applySyncPush(env as any, user, {
      notes: { records: { n1: note } },
      tracker: { records: { t1: card } },
    }, { waitUntil: () => {} });
    expect(Object.keys(first.response.notes)).toEqual(["updatedAt"]);
    expect(Object.keys(first.response.tracker)).toEqual(["updatedAt"]);
    expect(first.response.notes.updatedAt).toBeGreaterThan(0);
    expect(first.response.tracker.updatedAt).toBeGreaterThan(0);
    expect(first.response.errors).toBeUndefined();
    expect(first.quota.limitBytes).toBeGreaterThan(0);
    expect(first.quota.usedBytes).toBeGreaterThan(0);

    // One push carrying all three fates: notes re-pushed unchanged (the
    // no-op branch), tracker changed (the merged branch), qbank malformed
    // (refused per-kind, riding the errors envelope under the same 200).
    const second = await applySyncPush(env as any, user, {
      notes: { records: { n1: note } },
      tracker: { records: { t1: { ...card, title: "Card v2", updatedAt: 2000 } } },
      qbank: { records: null },
    }, { waitUntil: () => {} });

    expect(second.response.notes).toEqual({ updatedAt: first.response.notes.updatedAt });
    expect(second.response.tracker.updatedAt).toBeGreaterThan(first.response.tracker.updatedAt);
    expect(Object.keys(second.response.tracker)).toEqual(["updatedAt"]);
    expect(second.response.errors?.qbank).toContain("records must be a plain object");
    expect(second.quota.limitBytes).toBe(first.quota.limitBytes);
    expect(second.quota.usedBytes).toBeGreaterThan(0);
    // No records key anywhere in the envelope, on either branch.
    expect(JSON.stringify(second.response)).not.toContain('"records"');
    expect(JSON.stringify(first.response)).not.toContain('"records"');

    // An old client (the build on main) converges on exactly this shape:
    // it reads only updatedAt/errors/quota, clears the kinds that applied
    // and quarantines the refused one. Simulate that read verbatim.
    const dirty = new Set(["notes", "tracker", "qbank"]);
    const serverUpdatedAt: Record<string, number> = {};
    for (const kind of [...dirty]) {
      if (second.response.errors?.[kind]) continue;
      if (second.response[kind]?.updatedAt) serverUpdatedAt[kind] = second.response[kind].updatedAt;
      dirty.delete(kind);
    }
    expect([...dirty]).toEqual(["qbank"]);
    expect(serverUpdatedAt.notes).toBe(first.response.notes.updatedAt);
    expect(serverUpdatedAt.tracker).toBe(second.response.tracker.updatedAt);
  });

  it("answers an empty-body push with {} and the quota, so a ghost-dirty client still converges", async () => {
    await ensureTables();
    const user = freshUser();
    const out = await applySyncPush(env as any, user, {}, { waitUntil: () => {} });
    expect(out.response).toEqual({});
    expect(out.quota.usedBytes).toBe(0);
    expect(out.quota.limitBytes).toBeGreaterThan(0);
  });
});

describe("pre-existing stored data (old instance)", () => {
  it("merges a subset push into a legacy plain row without touching the records it did not carry", async () => {
    await ensureTables();
    const user = freshUser();
    // A document as an older instance stored it: plain (uncompressed) row,
    // record_count never recorded, no snapshot row, an old updated_at.
    const stored = {
      keep1: { id: "keep1", title: "Keep one", body: "untouched", updatedAt: 1000 },
      keep2: { id: "keep2", title: "Keep two", body: "also untouched", updatedAt: 1000 },
      edit1: { id: "edit1", title: "Old title", body: "b", updatedAt: 1000 },
      del1: { id: "del1", title: "To delete", body: "b", updatedAt: 1000 },
    };
    const payload = JSON.stringify(stored);
    await env.DB.prepare(
      "INSERT INTO progress_documents (user_id, kind, payload, compressed, raw_bytes, updated_at, record_count) VALUES (?, 'notes', ?, 0, ?, 1111, 0)",
    ).bind(user.id, payload, new TextEncoder().encode(payload).length).run();

    // A subset push against the legacy token: one edit, one tombstone.
    const out = await applySyncPush(env as any, user, {
      notes: {
        records: {
          edit1: { id: "edit1", title: "New title", body: "b", updatedAt: 2000 },
          del1: { id: "del1", title: "", body: "", updatedAt: 2000, deletedAt: 2000 },
        },
      },
    }, { sinceByKind: { notes: 1111 }, waitUntil: () => {} });
    expect(Object.keys(out.response.notes)).toEqual(["updatedAt"]);
    expect(out.response.notes.updatedAt).toBeGreaterThan(1111);
    expect(out.quota.usedBytes).toBeGreaterThan(0);

    const { docs } = await getDocumentsBatch(env as any, user, ["notes"]);
    expect(docs.notes.updatedAt).toBe(out.response.notes.updatedAt);
    // Untouched records survive byte-for-byte; the edit and the tombstone land.
    expect(docs.notes.records.keep1).toEqual(stored.keep1);
    expect(docs.notes.records.keep2).toEqual(stored.keep2);
    expect(docs.notes.records.edit1.title).toBe("New title");
    expect(docs.notes.records.del1.deletedAt).toBe(2000);
    expect(Object.keys(docs.notes.records).sort()).toEqual(["del1", "edit1", "keep1", "keep2"]);
  });

  it("merges a delta push (one edit + one tombstone per kind) into segmented and plain pre-existing data without touching the rest", async () => {
    await ensureTables();
    const user = freshUser();
    // Segmented kind as an older instance left it: a legacy plain row
    // beside a numbered segment, records disjoint across the two.
    const qbankPlain = {
      "cardio:q1": { uid: "cardio", qid: "q1", correct: true, timestamp: 1000 },
      "cardio:q2": { uid: "cardio", qid: "q2", correct: false, timestamp: 1000 },
    };
    const qbankSegment = {
      "renal:q1": { uid: "renal", qid: "q1", correct: true, timestamp: 1000 },
      "renal:q2": { uid: "renal", qid: "q2", correct: true, timestamp: 1000 },
    };
    // Plain kind, legacy row, no snapshot claim.
    const notesStored = {
      keep: { id: "keep", title: "Keep", body: "untouched", updatedAt: 1000 },
      edit: { id: "edit", title: "Old", body: "b", updatedAt: 1000 },
      del: { id: "del", title: "Gone", body: "b", updatedAt: 1000 },
    };
    const insert = async (kind: string, records: unknown, updatedAt: number) => {
      const payload = JSON.stringify(records);
      await env.DB.prepare(
        "INSERT INTO progress_documents (user_id, kind, payload, compressed, raw_bytes, updated_at, record_count) VALUES (?, ?, ?, 0, ?, ?, 0)",
      ).bind(user.id, kind, payload, new TextEncoder().encode(payload).length, updatedAt).run();
    };
    await insert("qbank", qbankPlain, 1111);
    await insert("qbank:1", qbankSegment, 1111);
    await insert("notes", notesStored, 2222);

    // The delta a hash-baseline client sends: only what changed since
    // the tokens it holds, tombstones included, in the existing
    // { kind: { records } } body. No format change on either side.
    const out = await applySyncPush(env as any, user, {
      qbank: {
        records: {
          "cardio:q2": { uid: "cardio", qid: "q2", correct: true, timestamp: 2000 },
          "renal:q2": { uid: "renal", qid: "q2", correct: true, timestamp: 2000, deletedAt: 2000 },
        },
      },
      notes: {
        records: {
          edit: { id: "edit", title: "New", body: "b", updatedAt: 2000 },
          del: { id: "del", title: "", body: "", updatedAt: 2000, deletedAt: 2000 },
        },
      },
    }, { sinceByKind: { qbank: 1111, notes: 2222 }, waitUntil: () => {} });

    expect(Object.keys(out.response.qbank)).toEqual(["updatedAt"]);
    expect(Object.keys(out.response.notes)).toEqual(["updatedAt"]);
    expect(out.response.qbank.updatedAt).toBeGreaterThan(1111);
    expect(out.response.notes.updatedAt).toBeGreaterThan(2222);

    const { docs } = await getDocumentsBatch(env as any, user, ["qbank", "notes"]);
    // Untouched records survive byte-for-byte in both layouts.
    expect(JSON.stringify(docs.qbank.records["cardio:q1"])).toBe(JSON.stringify(qbankPlain["cardio:q1"]));
    expect(JSON.stringify(docs.qbank.records["renal:q1"])).toBe(JSON.stringify(qbankSegment["renal:q1"]));
    expect(JSON.stringify(docs.notes.records.keep)).toBe(JSON.stringify(notesStored.keep));
    // The edit and the tombstone land in each kind.
    expect(docs.qbank.records["cardio:q2"].correct).toBe(true);
    expect(docs.qbank.records["renal:q2"].deletedAt).toBe(2000);
    expect(docs.notes.records.edit.title).toBe("New");
    expect(docs.notes.records.del.deletedAt).toBe(2000);
    expect(Object.keys(docs.qbank.records).sort()).toEqual([
      "cardio:q1", "cardio:q2", "renal:q1", "renal:q2",
    ]);
    expect(Object.keys(docs.notes.records).sort()).toEqual(["del", "edit", "keep"]);
  });

  it("mints a real token for a legacy document stored at updated_at 0", async () => {
    await ensureTables();
    const user = freshUser();
    const note = { id: "n1", title: "Note", body: "b", updatedAt: 1000 };
    const payload = JSON.stringify({ n1: note });
    await env.DB.prepare(
      "INSERT INTO progress_documents (user_id, kind, payload, compressed, raw_bytes, updated_at, record_count) VALUES (?, ?, ?, 0, ?, 0, 0)",
    ).bind(user.id, "notes", payload, new TextEncoder().encode(payload).length).run();

    // A no-op re-push of the identical record: ack 0 would leave the
    // client unable to baseline the kind, so the identical document is
    // rewritten once under a fresh token.
    const out = await applySyncPush(env as any, user, {
      notes: { records: { n1: note } },
    }, { sinceByKind: { notes: 0 }, waitUntil: () => {} });
    expect(out.response.notes.updatedAt).toBeGreaterThan(0);
    const { docs } = await getDocumentsBatch(env as any, user, ["notes"]);
    expect(docs.notes.records).toEqual({ n1: note });
    expect(docs.notes.updatedAt).toBe(out.response.notes.updatedAt);
  });
});
