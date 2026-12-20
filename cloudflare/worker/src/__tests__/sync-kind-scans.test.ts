import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { applySyncPush } from "../sync-store";
import { listStoredSessionDocuments } from "../analytics";

/**
 * A scan over a segmented kind must not ask for its plain name.
 *
 * Segmentation turned `kind = 'sessions'` into a query that matches nothing:
 * every row is `sessions:1`, `sessions:2`, … The question-quality backfill read
 * exactly that, so the catch-up that fills an instance's item history had been
 * returning zero documents since the day sessions was segmented — no error, no
 * page anyone would notice, just a job that quietly did nothing.
 *
 * This drives the real scan: a user whose sessions document is large enough to
 * split, plus a second user whose document fits in one segment, must both come
 * back whole. It also pins the old query shape as empty, so the failure this
 * file exists for is visible in the test rather than only in a comment.
 */

const bigUser = `seg-sessions-big-${crypto.randomUUID()}`;
const smallUser = `seg-sessions-small-${crypto.randomUUID()}`;

async function ensureTables() {
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS progress_documents (user_id TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, compressed INTEGER NOT NULL DEFAULT 0, raw_bytes INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, record_count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, kind))").run();
  await env.DB.prepare("ALTER TABLE progress_documents ADD COLUMN record_count INTEGER NOT NULL DEFAULT 0").run().catch(() => {});
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS sync_document_snapshots (user_id TEXT NOT NULL, kind TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, kind))").run();
}

function sessions(count: number, bytes: number) {
  const records: Record<string, unknown> = {};
  for (let i = 0; i < count; i += 1) {
    records[`s${i}`] = { id: `s${i}`, packUid: "pack-1", completedAt: 1_700_000_000_000 + i, note: "z".repeat(bytes) };
  }
  return records;
}

afterEach(async () => {
  await env.DB.prepare("DELETE FROM progress_documents WHERE user_id IN (?, ?)").bind(bigUser, smallUser).run().catch(() => {});
  await env.DB.prepare("DELETE FROM sync_document_snapshots WHERE user_id IN (?, ?)").bind(bigUser, smallUser).run().catch(() => {});
});

describe("reading a segmented sync kind", () => {
  it("returns every segment of a split document, merged back into one", async () => {
    await ensureTables();
    const big = sessions(22, 100_000); // ~2.2MB of records: more than one segment
    await applySyncPush(env as any, { id: bigUser, sync_shard: 1 } as any, { sessions: { records: big } }, { waitUntil: () => {} });
    await applySyncPush(env as any, { id: smallUser, sync_shard: 1 } as any, { sessions: { records: sessions(2, 10) } }, { waitUntil: () => {} });

    const storedKinds = await env.DB.prepare("SELECT kind FROM progress_documents WHERE user_id = ? ORDER BY kind").bind(bigUser).all<any>();
    const kinds = (storedKinds.results ?? []).map((row) => row.kind);
    expect(kinds.length).toBeGreaterThan(1);
    expect(kinds.every((kind) => kind.startsWith("sessions:"))).toBe(true);

    const page = await listStoredSessionDocuments(env as any, null, 20);
    const bigRow = page.find((row) => row.user_id === bigUser);
    const smallRow = page.find((row) => row.user_id === smallUser);
    expect(bigRow).toBeTruthy();
    expect(smallRow).toBeTruthy();
    // Every record from every segment is present — nothing lost at the seam.
    expect(Object.keys(bigRow!.payload).sort()).toEqual(Object.keys(big).sort());
    expect(Object.keys(smallRow!.payload).length).toBe(2);
  });

  it("the plain-name query it replaced matches nothing (the bug, pinned)", async () => {
    await ensureTables();
    await applySyncPush(env as any, { id: bigUser, sync_shard: 1 } as any, { sessions: { records: sessions(3, 10) } }, { waitUntil: () => {} });
    const plain = await env.DB.prepare("SELECT COUNT(*) AS n FROM progress_documents WHERE user_id = ? AND kind = 'sessions'").bind(bigUser).first<any>();
    const segmented = await env.DB.prepare("SELECT COUNT(*) AS n FROM progress_documents WHERE user_id = ? AND (kind = 'sessions' OR kind LIKE 'sessions:%')").bind(bigUser).first<any>();
    expect(Number(plain?.n)).toBe(0);
    expect(Number(segmented?.n)).toBe(1);
  });

  it("pages by user, so one user's segments cannot straddle the cursor", async () => {
    await ensureTables();
    const big = sessions(22, 100_000);
    await applySyncPush(env as any, { id: bigUser, sync_shard: 1 } as any, { sessions: { records: big } }, { waitUntil: () => {} });
    await applySyncPush(env as any, { id: smallUser, sync_shard: 1 } as any, { sessions: { records: sessions(2, 10) } }, { waitUntil: () => {} });

    const firstPage = await listStoredSessionDocuments(env as any, null, 1);
    expect(firstPage).toHaveLength(1);
    const firstUser = firstPage[0].user_id;
    // That user came back COMPLETE even though the page held one user.
    const expected = firstUser === bigUser ? Object.keys(big).length : 2;
    expect(Object.keys(firstPage[0].payload).length).toBe(expected);

    const secondPage = await listStoredSessionDocuments(env as any, firstUser, 20);
    expect(secondPage.map((row) => row.user_id)).not.toContain(firstUser);
    expect(secondPage.length).toBe(1);
  });
});
