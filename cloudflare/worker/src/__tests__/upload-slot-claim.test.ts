/**
 * The in-flight upload cap has to hold under concurrency.
 *
 * Every open R2 multipart upload bills the parts staged into it until it is
 * completed or aborted, so `init` is capped per admin. The cap used to be a
 * COUNT followed by an INSERT: two init calls racing for the last slot both
 * read MAX-1, both passed the check, and both minted an upload, which is how a
 * looping client could hold an unbounded number of billable uploads open while
 * every individual request looked compliant. The count now lives inside the
 * insert, so the loser writes nothing.
 *
 * The race test below is the point of the file: the same admin fires twice the
 * cap's worth of init calls at once and exactly MAX survive.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { claimUploadSlot } from "../upload-slots";
import { MAX_INFLIGHT_UPLOADS } from "../upload-multipart";

/** Mirrors migrations/0013 + 0080 (scope columns) (the suite starts from a bare
 *  database, so each file creates what it needs). */
async function ensureTable(): Promise<void> {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS content_uploads (
       upload_id TEXT PRIMARY KEY,
       r2_key TEXT NOT NULL,
       admin_user_id TEXT NOT NULL,
       declared_size INTEGER NOT NULL,
       cohort_id TEXT,
       semester_id TEXT,
       created_at INTEGER NOT NULL,
       touched_at INTEGER NOT NULL
     )`,
  ).run();
}

function claim(n: number, adminUserId = "admin-a"): Promise<boolean> {
  return claimUploadSlot(env.DB, {
    uploadId: `up-${n}`,
    key: `content-staging/file-${n}.bin`,
    adminUserId,
    declaredSize: 1024,
    cohortId: "batch-61",
    semesterId: null,
    now: 1_800_000_000_000,
  });
}

async function countFor(adminUserId: string): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM content_uploads WHERE admin_user_id = ?")
    .bind(adminUserId)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

describe("claimUploadSlot", () => {
  beforeEach(async () => {
    await ensureTable();
    await env.DB.prepare("DELETE FROM content_uploads").run();
  });

  it("admits exactly the cap when one admin fires init calls concurrently", async () => {
    const results = await Promise.all(
      Array.from({ length: MAX_INFLIGHT_UPLOADS * 2 }, (_, i) => claim(i)),
    );
    expect(results.filter(Boolean)).toHaveLength(MAX_INFLIGHT_UPLOADS);
    expect(await countFor("admin-a")).toBe(MAX_INFLIGHT_UPLOADS);
  });

  it("refuses a claim past the cap and writes no row", async () => {
    for (let i = 0; i < MAX_INFLIGHT_UPLOADS; i += 1) expect(await claim(i)).toBe(true);
    expect(await claim(999)).toBe(false);
    expect(await countFor("admin-a")).toBe(MAX_INFLIGHT_UPLOADS);
  });

  it("keeps the cap per admin", async () => {
    for (let i = 0; i < MAX_INFLIGHT_UPLOADS; i += 1) await claim(i, "admin-a");
    expect(await claim(1000, "admin-b")).toBe(true);
    expect(await countFor("admin-a")).toBe(MAX_INFLIGHT_UPLOADS);
    expect(await countFor("admin-b")).toBe(1);
  });

  it("frees the slot when an upload row is removed", async () => {
    for (let i = 0; i < MAX_INFLIGHT_UPLOADS; i += 1) await claim(i);
    expect(await claim(1001)).toBe(false);
    await env.DB.prepare("DELETE FROM content_uploads WHERE upload_id = ?").bind("up-0").run();
    expect(await claim(1001)).toBe(true);
  });
});
