import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { applySyncPush, SyncPushError } from "../index";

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

    const server = accepted[0].value.response.tracker;
    const losingRecord = outcomes.find((result) => result.status === "rejected") === outcomes[0]
      ? { "device-a": { value: "A" } }
      : { "device-b": { value: "B" } };
    const retried = await push({ ...server.records, ...losingRecord }, server.updatedAt);
    expect(Object.keys(retried.response.tracker.records).sort()).toEqual(["device-a", "device-b"]);
  });
});
