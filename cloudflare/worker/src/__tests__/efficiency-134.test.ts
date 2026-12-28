/**
 * Efficiency round 134: minting a refresh token read every live token
 * the user held, then batched the overflow evictions beside the
 * insert — two sequential round-trips on every login and every
 * refresh-token rotation, including the usual case where there is
 * room under the twelve-device cap and nothing to evict. The cap now
 * rides inside the inserting statement (the shape issueSession
 * already uses), so a mint with room is one statement; only a
 * cap-full or deletion-refused mint pays the old read-then-evict
 * path, one statement more than it cost before.
 *
 * Counted at the D1 boundary against a real D1 holding 2,000 other
 * users' tokens. Semantics pinned alongside: the oldest device is
 * the one evicted at and past the cap, expired/revoked tokens never
 * count toward it, a deleting account mints nothing and loses no
 * token, a database without the deletion-intent table still mints,
 * and two mints racing for the last slot leave the cap standing.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { mintRefreshToken } from "../refresh-tokens";

let statements = 0;
let rowsRead = 0;
let rowsWritten = 0;
function tally(r: any) {
  rowsRead += Number(r?.meta?.rows_read ?? 0);
  rowsWritten += Number(r?.meta?.rows_written ?? 0);
  return r;
}
const countingDb = {
  prepare(sql: string) {
    const stmt: any = (env.DB as any).prepare(sql);
    const wrap = (s: any): any => ({
      bind: (...args: unknown[]) => wrap(s.bind(...args)),
      all: async () => { statements += 1; return tally(await s.all()); },
      first: async () => {
        statements += 1;
        const r = tally(await s.all());
        return r.results?.[0] ?? null;
      },
      run: async () => { statements += 1; return tally(await s.run()); },
      // batch() below unwraps to the real statement.
      __real: s,
    });
    return wrap(stmt);
  },
  batch: async (stmts: any[]) => {
    statements += stmts.length;
    const results = await (env.DB as any).batch(stmts.map((s) => s.__real ?? s));
    for (const r of results) tally(r);
    return results;
  },
} as any;

const NOW = 1_000_000;
const CAP = 12;

async function seed(id: string, userId: string, opts: {
  createdAt?: number; expiresAt?: number; revokedAt?: number | null;
} = {}) {
  await (env.DB as any).prepare(
    `INSERT INTO refresh_tokens (id, user_id, token_hash, session_id, expires_at, created_at, revoked_at, user_agent, last_used_at)
     VALUES (?, ?, ?, NULL, ?, ?, ?, NULL, ?)`,
  ).bind(id, userId, `hash-${id}`, opts.expiresAt ?? NOW + 600_000,
    opts.createdAt ?? NOW - 1000, opts.revokedAt ?? null, NOW - 1000).run();
}

async function mint(userId: string, id: string) {
  statements = 0;
  rowsRead = 0;
  rowsWritten = 0;
  const minted = await mintRefreshToken(countingDb, {
    id, userId, tokenHash: `hash-${id}`, sessionId: `sess-${id}`,
    expiresAt: NOW + 600_000, nowMs: NOW, userAgent: "eff134-agent", cap: CAP,
  });
  return { minted, statements, rowsRead, rowsWritten };
}

async function liveIds(userId: string): Promise<string[]> {
  const rows = await (env.DB as any).prepare(
    "SELECT id FROM refresh_tokens WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at ASC",
  ).bind(userId, NOW).all();
  return (rows.results ?? []).map((r: any) => String(r.id));
}

beforeAll(async () => {
  const db = env.DB as any;
  await db.prepare("DROP TABLE IF EXISTS refresh_tokens").run();
  await db.prepare("DROP TABLE IF EXISTS account_deletion_intents").run();
  await db.prepare(
    `CREATE TABLE refresh_tokens (
       id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL,
       session_id TEXT, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
       revoked_at INTEGER, user_agent TEXT, last_used_at INTEGER NOT NULL DEFAULT 0)`,
  ).run();
  await db.prepare("CREATE INDEX refresh_tokens_user ON refresh_tokens(user_id, revoked_at)").run();
  await db.prepare(
    "CREATE TABLE account_deletion_intents (user_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL)",
  ).run();
  // 2,000 tokens of other users: the mint must stay a point write
  // however full the table is.
  for (let start = 0; start < 2000; start += 20) {
    const chunk = Array.from({ length: 20 }, (_, j) => start + j);
    await db.prepare(
      `INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at, created_at, last_used_at)
       VALUES ${chunk.map(() => "(?, ?, 'x', ?, ?, ?)").join(", ")}`,
    ).bind(...chunk.flatMap((n) => [`eff134-other-${n}`, `eff134-user-${n}`, NOW + 600_000, NOW - 1000, NOW - 1000])).run();
  }
  // Room to spare: three live devices.
  for (let i = 0; i < 3; i++) await seed(`eff134-room-${i}`, "eff134-room", { createdAt: NOW - 3000 + i });
  // Exactly at the cap.
  for (let i = 0; i < CAP; i++) await seed(`eff134-full-${i}`, "eff134-full", { createdAt: NOW - 3000 + i });
  // Past the cap (a legacy overflow): fifteen live.
  for (let i = 0; i < 15; i++) await seed(`eff134-over-${i}`, "eff134-over", { createdAt: NOW - 3000 + i });
  // Twelve dead tokens and nothing live: dead rows never count.
  for (let i = 0; i < 6; i++) await seed(`eff134-dead-exp-${i}`, "eff134-dead", { expiresAt: NOW - 1 });
  for (let i = 0; i < 6; i++) await seed(`eff134-dead-rev-${i}`, "eff134-dead", { revokedAt: NOW - 500 });
  // Deleting, with room; and deleting, at the cap.
  for (let i = 0; i < 2; i++) await seed(`eff134-del-${i}`, "eff134-del", { createdAt: NOW - 3000 + i });
  for (let i = 0; i < CAP; i++) await seed(`eff134-delfull-${i}`, "eff134-delfull", { createdAt: NOW - 3000 + i });
  await db.prepare("INSERT INTO account_deletion_intents (user_id, created_at) VALUES ('eff134-del', ?), ('eff134-delfull', ?)")
    .bind(NOW, NOW).run();
  // One slot left, for the race.
  for (let i = 0; i < CAP - 1; i++) await seed(`eff134-race-${i}`, "eff134-race", { createdAt: NOW - 3000 + i });
});

describe("efficiency-134: refresh-token mint folds the cap pre-read", () => {
  it("mints in one statement when there is room (was two)", async () => {
    const r = await mint("eff134-room", "eff134-room-new");
    expect(r.minted).toBe(true);
    expect(r.statements).toBe(1);
    expect(r.rowsWritten).toBe(3); // the row plus its index entries, as the old insert billed
    // Measured against the old sequence on this fixture: 2 statements,
    // 6 rows read, 3 written. The count reads the live rows in place
    // instead of listing them, so rows read fall with the statement.
    expect(r.rowsRead).toBe(5);
    const row = await (env.DB as any).prepare(
      "SELECT session_id, user_agent, expires_at, created_at, last_used_at FROM refresh_tokens WHERE id = 'eff134-room-new'",
    ).first();
    expect(row).toMatchObject({
      session_id: "sess-eff134-room-new", user_agent: "eff134-agent",
      expires_at: NOW + 600_000, created_at: NOW, last_used_at: NOW,
    });
    expect(await liveIds("eff134-room")).toHaveLength(4);
  });

  it("dead tokens do not count toward the cap", async () => {
    const r = await mint("eff134-dead", "eff134-dead-new");
    expect(r.minted).toBe(true);
    expect(r.statements).toBe(1);
    expect(await liveIds("eff134-dead")).toEqual(["eff134-dead-new"]);
  });

  it("at the cap, evicts only the oldest device", async () => {
    const r = await mint("eff134-full", "eff134-full-new");
    expect(r.minted).toBe(true);
    // Capped insert refuses, then the old read + evict/insert batch:
    // one statement more than the old path's three, on the rare mint
    // that actually evicts.
    expect(r.statements).toBe(4);
    const live = await liveIds("eff134-full");
    expect(live).toHaveLength(CAP);
    expect(live).not.toContain("eff134-full-0");
    expect(live).toContain("eff134-full-1");
    expect(live).toContain("eff134-full-new");
  });

  it("past the cap, evicts the whole overflow oldest-first", async () => {
    const r = await mint("eff134-over", "eff134-over-new");
    expect(r.minted).toBe(true);
    const live = await liveIds("eff134-over");
    expect(live).toHaveLength(CAP);
    expect(live[0]).toBe("eff134-over-4");
    expect(live).toContain("eff134-over-new");
  });

  it("a deleting account mints nothing and loses no token", async () => {
    const room = await mint("eff134-del", "eff134-del-new");
    expect(room.minted).toBe(false);
    expect(await liveIds("eff134-del")).toEqual(["eff134-del-0", "eff134-del-1"]);

    const full = await mint("eff134-delfull", "eff134-delfull-new");
    expect(full.minted).toBe(false);
    const live = await liveIds("eff134-delfull");
    expect(live).toHaveLength(CAP);
    expect(live).toContain("eff134-delfull-0");
  });

  it("two mints racing for the last slot leave the cap standing", async () => {
    const [a, b] = await Promise.all([
      mintRefreshToken(countingDb, {
        id: "eff134-race-a", userId: "eff134-race", tokenHash: "hash-a", sessionId: null,
        expiresAt: NOW + 600_000, nowMs: NOW, userAgent: null, cap: CAP,
      }),
      mintRefreshToken(countingDb, {
        id: "eff134-race-b", userId: "eff134-race", tokenHash: "hash-b", sessionId: null,
        expiresAt: NOW + 600_000, nowMs: NOW, userAgent: null, cap: CAP,
      }),
    ]);
    expect(a).toBe(true);
    expect(b).toBe(true);
    const live = await liveIds("eff134-race");
    expect(live).toHaveLength(CAP);
    expect(live).toContain("eff134-race-a");
    expect(live).toContain("eff134-race-b");
    expect(live).not.toContain("eff134-race-0");
  });

  it("a database without the deletion-intent table still mints", async () => {
    await (env.DB as any).prepare("DROP TABLE account_deletion_intents").run();
    const r = await mint("eff134-room", "eff134-room-legacy");
    expect(r.minted).toBe(true);
    // The guarded attempt fails on the missing table, the unguarded
    // capped insert lands: the pre-0022 mint pays what it always did.
    expect(r.statements).toBe(2);
    expect(await liveIds("eff134-room")).toContain("eff134-room-legacy");
  });
});
