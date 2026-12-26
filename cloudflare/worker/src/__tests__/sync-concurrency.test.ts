import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { applySyncPush, getDocument, SyncPushError } from "../sync-store";

const userId = `sync-race-${crypto.randomUUID()}`;
const user = { id: userId, sync_shard: 1 } as any;

async function push(records: Record<string, unknown>, since: number) {
  return applySyncPush(env as any, user, { tracker: { records } }, { sinceByKind: { tracker: since }, waitUntil: () => {} });
}

afterEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM progress_documents WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM sync_document_snapshots WHERE user_id = ?").bind(userId),
  ]);
});

describe("sync optimistic concurrency", () => {
  it("serializes a burst of 12 devices and converges after retries", async () => {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS progress_documents (user_id TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, compressed INTEGER NOT NULL DEFAULT 0, raw_bytes INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, record_count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, kind))").run();
    await env.DB.prepare("ALTER TABLE progress_documents ADD COLUMN record_count INTEGER NOT NULL DEFAULT 0").run().catch(() => {});
    const devices = Array.from({ length: 12 }, (_, index) => ({ [`device-${index}`]: { value: index } }));
    const outcomes = await Promise.allSettled(devices.map((records) => push(records, 0)));
    const accepted = outcomes.filter((result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof push>>> => result.status === "fulfilled");
    const conflicted = outcomes.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    expect(accepted).toHaveLength(1);
    expect(conflicted).toHaveLength(11);

    expect(accepted[0].value.response.tracker.updatedAt).toBeGreaterThan(0);
    for (const result of conflicted) {
      expect(result.reason).toMatchObject({ status: 409, payload: { conflict: true, kind: "tracker" } });
    }
    // The stored document is exactly the winner's: a loser's batch must
    // not write through the winner's claim even when both minted the
    // same snapshot token in the same millisecond (the delta client
    // baselines the winner clean and would never re-push the loss).
    let server = await getDocument(env as any, user, "tracker");
    const acceptedKey = Object.keys(server.records)[0];
    expect(Object.keys(server.records)).toHaveLength(1);
    expect(server.updatedAt).toBe(accepted[0].value.response.tracker.updatedAt);
    // The push response carries only the snapshot token, so a conflicted
    // device converges the way the real client does: pull the stored
    // document, merge its record in, and re-push against the pulled token.
    for (const records of devices) {
      const key = Object.keys(records)[0];
      if (key === acceptedKey) continue;
      await push({ ...server.records, ...records }, server.updatedAt);
      server = await getDocument(env as any, user, "tracker");
    }
    expect(Object.keys(server.records).sort()).toEqual(devices.flatMap(Object.keys).sort());
  });

  it("lets one of two devices claim the same snapshot and converges on retry", async () => {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS progress_documents (user_id TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, compressed INTEGER NOT NULL DEFAULT 0, raw_bytes INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, record_count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, kind))").run();
    await env.DB.prepare("ALTER TABLE progress_documents ADD COLUMN record_count INTEGER NOT NULL DEFAULT 0").run().catch(() => {});
    const outcomes = await Promise.allSettled([
      push({ "device-a": { value: "A" } }, 0),
      push({ "device-b": { value: "B" } }, 0),
    ]);
    const accepted = outcomes.filter((result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof push>>> => result.status === "fulfilled");
    const conflicted = outcomes.filter((result): result is PromiseRejectedResult => result.status === "rejected");

    expect(accepted).toHaveLength(1);
    expect(conflicted).toHaveLength(1);
    expect(conflicted[0].reason).toBeInstanceOf(SyncPushError);
    expect(conflicted[0].reason).toMatchObject({
      status: 409,
      payload: { error: "Conflict: data has been modified since last fetch", conflict: true, kind: "tracker" },
    });

    const server = await getDocument(env as any, user, "tracker");
    expect(server.updatedAt).toBe(accepted[0].value.response.tracker.updatedAt);
    // Stored state is the winner's record alone — never the loser's
    // overwrite landing before its 409 (same-millisecond token mint).
    const winningRecord = outcomes[0].status === "fulfilled"
      ? { "device-a": { value: "A" } }
      : { "device-b": { value: "B" } };
    expect(server.records).toEqual(winningRecord);
    const losingRecord = outcomes.find((result) => result.status === "rejected") === outcomes[0]
      ? { "device-a": { value: "A" } }
      : { "device-b": { value: "B" } };
    const retried = await push({ ...server.records, ...losingRecord }, server.updatedAt);
    // >=, not >: two pushes landing in the same millisecond mint the same
    // token, so the retry can be a no-op merge answering the current token.
    expect(retried.response.tracker.updatedAt).toBeGreaterThanOrEqual(server.updatedAt);
    const stored = await getDocument(env as any, user, "tracker");
    expect(Object.keys(stored.records).sort()).toEqual(["device-a", "device-b"]);
  });
});

describe("sync cross-kind quota fence", () => {
  it("concurrent disjoint-kind pushes cannot jointly exceed the ceiling", async () => {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS progress_documents (user_id TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, compressed INTEGER NOT NULL DEFAULT 0, raw_bytes INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, record_count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, kind))").run();
    // Seed 20MB of stored bytes on a non-pushed kind: projection reads
    // raw_bytes, so no real 20MB blob is needed.
    await env.DB.prepare("INSERT INTO progress_documents (user_id, kind, payload, compressed, raw_bytes, updated_at, record_count) VALUES (?, 'sessions:0', '{}', 0, 20000000, 1, 0)").bind(userId).run();
    const big = (label: string) => ({ [label]: { v: "x".repeat(4_000_000) } });
    const outcomes = await Promise.allSettled([
      applySyncPush(env as any, user, { tracker: { records: big("a") } }, { waitUntil: () => {} }),
      applySyncPush(env as any, user, { notes: { records: big("b") } }, { waitUntil: () => {} }),
    ]);
    const accepted = outcomes.filter((r) => r.status === "fulfilled");
    const rejected = outcomes.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    // Exactly one lands; the loser is 409 if truly raced, 413 if the
    // pushes serialized and its projection saw the winner.
    expect(accepted).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect([409, 413]).toContain(rejected[0].reason.status);
    const total = await env.DB.prepare("SELECT COALESCE(SUM(raw_bytes),0) AS n FROM progress_documents WHERE user_id = ?").bind(userId).first<{ n: number }>();
    expect(Number(total?.n)).toBeLessThanOrEqual(25_600_000);
    const claims = await env.DB.prepare("SELECT COUNT(*) AS n FROM sync_document_snapshots WHERE user_id = ? AND kind LIKE '__claim__%'").bind(userId).first<{ n: number }>();
    expect(Number(claims?.n)).toBe(0);
    const quota = await env.DB.prepare("SELECT COUNT(*) AS n FROM sync_document_snapshots WHERE user_id = ? AND kind = '__quota__'").bind(userId).first<{ n: number }>();
    expect(Number(quota?.n)).toBe(1);
    // Retrying the loser now earns a legitimate 413 (winner is stored).
    const loserKind = outcomes[0].status === "rejected" ? "tracker" : "notes";
    await expect(applySyncPush(env as any, user, { [loserKind]: { records: big("retry") } }, { waitUntil: () => {} }))
      .rejects.toMatchObject({ status: 413 });
    // A small push still lands under the ceiling.
    await applySyncPush(env as any, user, { [loserKind]: { records: { small: { v: 1 } } } }, { waitUntil: () => {} });
  });

  it("no-op push claims no quota row", async () => {
    const fresh = { id: `sync-noop-${crypto.randomUUID()}`, sync_shard: 1 } as any;
    await applySyncPush(env as any, fresh, { tracker: { records: {} } }, { waitUntil: () => {} });
    const quota = await env.DB.prepare("SELECT COUNT(*) AS n FROM sync_document_snapshots WHERE user_id = ? AND kind = '__quota__'").bind(fresh.id).first<{ n: number }>();
    expect(Number(quota?.n)).toBe(0);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM progress_documents WHERE user_id = ?").bind(fresh.id),
      env.DB.prepare("DELETE FROM sync_document_snapshots WHERE user_id = ?").bind(fresh.id),
    ]);
  });
});
