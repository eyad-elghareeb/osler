import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { writeSessionHeartbeat } from "../shared/session";

const db = (env as unknown as { DB: D1Database }).DB;

async function fixture(values: { seen: number | null; revoked: number | null; expires: number }) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, last_seen_at INTEGER, revoked_at INTEGER, expires_at INTEGER NOT NULL
  )`).run();
  const id = crypto.randomUUID();
  await db.prepare("INSERT INTO sessions (id, last_seen_at, revoked_at, expires_at) VALUES (?, ?, ?, ?)")
    .bind(id, values.seen, values.revoked, values.expires).run();
  return id;
}

describe("session heartbeat write budget (local D1)", () => {
  it("charges one written row when a burst has the same stale snapshot", async () => {
    const at = 900_000;
    const id = await fixture({ seen: 1, revoked: null, expires: at + 900_000 });
    const results = await Promise.all(Array.from({ length: 20 }, () => writeSessionHeartbeat(db, id, at)));
    expect(results.reduce((n, row) => n + row.meta.rows_written, 0)).toBe(1);
    expect(results.reduce((n, row) => n + row.meta.changes, 0)).toBe(1);
    expect((await writeSessionHeartbeat(db, id, at + 299_999)).meta.rows_written).toBe(0);
    expect((await writeSessionHeartbeat(db, id, at + 300_001)).meta.rows_written).toBe(1);
  });

  it("can populate an unseen session but never touches a revoked or expired one", async () => {
    const at = 900_000;
    const unseen = await fixture({ seen: null, revoked: null, expires: at + 1 });
    const revoked = await fixture({ seen: null, revoked: at - 1, expires: at + 1 });
    const expired = await fixture({ seen: null, revoked: null, expires: at });
    expect((await writeSessionHeartbeat(db, unseen, at)).meta.rows_written).toBe(1);
    expect((await writeSessionHeartbeat(db, revoked, at)).meta.rows_written).toBe(0);
    expect((await writeSessionHeartbeat(db, expired, at)).meta.rows_written).toBe(0);
  });
});
