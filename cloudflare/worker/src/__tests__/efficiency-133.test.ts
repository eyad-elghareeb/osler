/**
 * Efficiency round 133: spending a login code read the live row,
 * then claimed the guess against it, then consumed it — three
 * sequential statements for a correct code, two for a wrong one.
 * The claim now selects the newest live row itself
 * (`UPDATE ... WHERE id = (SELECT ...) RETURNING id, code_hash,
 * attempts`), so the pre-read is gone: correct 3 -> 2 statements,
 * wrong 2 -> 1, with identical rows read/written on those paths
 * (correct 4/3, wrong 3/1, measured). The claim guards are
 * the verdict's conditions, so an expired/exhausted/missing code
 * still claims nothing and the refusal is named by the same fresh
 * read the claim-failure path always ran — that naming now costs
 * the failed claim probe plus the read (2 statements) where the
 * pre-read alone answered it in 1; the verify route is IP
 * rate-limited, and every guess against a live code saves one.
 *
 * Counted at the D1 boundary against a real D1 holding 2,000 other
 * accounts' codes. Semantics pinned alongside: the five-guess cap
 * under parallel guesses, a correct code on the last claimed
 * attempt, the kill on the last wrong guess, and a newest expired
 * code shadowing an older usable one exactly as the pre-read did.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { loginCodeHash, spendLoginCode } from "../login-codes";

let statements = 0;
let rowsRead = 0;
let rowsWritten = 0;
const countingDb = {
  prepare(sql: string) {
    statements += 1;
    const stmt: any = (env.DB as any).prepare(sql);
    const wrap = (s: any): any => ({
      bind: (...args: unknown[]) => wrap(s.bind(...args)),
      all: async () => {
        const r = await s.all();
        rowsRead += Number(r.meta?.rows_read ?? 0);
        rowsWritten += Number(r.meta?.rows_written ?? 0);
        return r;
      },
      // first() answers the row alone; its meta rides only through
      // all(), so run the same statement through all() and hand
      // back the first row, exactly as first() would.
      first: async () => {
        const r = await s.all();
        rowsRead += Number(r.meta?.rows_read ?? 0);
        rowsWritten += Number(r.meta?.rows_written ?? 0);
        return r.results?.[0] ?? null;
      },
      run: async () => {
        const r = await s.run();
        rowsRead += Number(r.meta?.rows_read ?? 0);
        rowsWritten += Number(r.meta?.rows_written ?? 0);
        return r;
      },
    });
    return wrap(stmt);
  },
  batch: (s: unknown[]) => (env.DB as any).batch(s),
} as any;

const NOW = 1_000_000;

async function seed(id: string, userId: string, code: string, opts: {
  attempts?: number; expiresAt?: number; consumedAt?: number | null; createdAt?: number;
} = {}) {
  await (env.DB as any).prepare(
    `INSERT INTO login_codes (id, user_id, purpose, code_hash, attempts, expires_at, consumed_at, created_at)
     VALUES (?, ?, 'login', ?, ?, ?, ?, ?)`,
  ).bind(
    id, userId, await loginCodeHash(userId, "login", code),
    opts.attempts ?? 0, opts.expiresAt ?? NOW + 600_000,
    opts.consumedAt ?? null, opts.createdAt ?? NOW - 1000,
  ).run();
}

async function spend(userId: string, code: string) {
  statements = 0;
  rowsRead = 0;
  rowsWritten = 0;
  const result = await spendLoginCode(countingDb, { userId, purpose: "login", code, nowMs: NOW });
  return { result, statements, rowsRead, rowsWritten };
}

beforeAll(async () => {
  const db = env.DB as any;
  await db.prepare("DROP TABLE IF EXISTS login_codes").run();
  await db.prepare(
    `CREATE TABLE login_codes (
       id TEXT PRIMARY KEY, user_id TEXT NOT NULL, purpose TEXT NOT NULL
         CHECK (purpose IN ('login', 'verify_address')),
       code_hash TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
       expires_at INTEGER NOT NULL, consumed_at INTEGER, created_at INTEGER NOT NULL)`,
  ).run();
  await db.prepare(
    "CREATE INDEX login_codes_active ON login_codes(user_id, purpose, consumed_at, created_at)",
  ).run();
  // 2,000 codes of other accounts: the claim must stay a point
  // update however full the table is.
  for (let start = 0; start < 2000; start += 25) {
    const chunk = Array.from({ length: 25 }, (_, j) => start + j);
    await db.prepare(
      `INSERT INTO login_codes (id, user_id, purpose, code_hash, attempts, expires_at, consumed_at, created_at)
       VALUES ${chunk.map(() => "(?, ?, 'login', 'x', 0, ?, NULL, ?)").join(", ")}`,
    ).bind(...chunk.flatMap((n) => [`eff133-other-${n}`, `eff133-user-${n}`, NOW + 600_000, NOW - 1000])).run();
  }
  await seed("eff133-correct", "eff133-a", "123456");
  await seed("eff133-wrong", "eff133-b", "123456");
  await seed("eff133-last-ok", "eff133-c", "123456", { attempts: 4 });
  await seed("eff133-last-bad", "eff133-d", "123456", { attempts: 4 });
  await seed("eff133-expired", "eff133-e", "123456", { expiresAt: NOW - 1 });
  await seed("eff133-exhausted", "eff133-f", "123456", { attempts: 5 });
  await seed("eff133-consumed", "eff133-g", "123456", { consumedAt: NOW - 500 });
  await seed("eff133-shadow-old", "eff133-h", "123456", { createdAt: NOW - 2000 });
  await seed("eff133-shadow-new", "eff133-h", "654321", { createdAt: NOW - 1000, expiresAt: NOW - 1 });
  await seed("eff133-parallel", "eff133-i", "123456");
});

describe("efficiency-133: login-code claim folds the pre-read", () => {
  it("a correct code spends in 2 statements, not 3", async () => {
    const { result, statements: n, rowsWritten: written } = await spend("eff133-a", "123456");
    expect(result).toEqual({ ok: true });
    expect(n).toBe(2);
    expect(written).toBeGreaterThan(0);
    // Single-use: the same code again is refused, never re-spent.
    const again = await spend("eff133-a", "123456");
    expect(again.result.ok).toBe(false);
  });

  it("a wrong guess claims in 1 statement, not 2", async () => {
    const { result, statements: n } = await spend("eff133-b", "000000");
    expect(result).toEqual({ ok: false, reason: "mismatch" });
    expect(n).toBe(1);
    const row = await (env.DB as any)
      .prepare("SELECT attempts, consumed_at FROM login_codes WHERE id = 'eff133-wrong'").first();
    expect(row.attempts).toBe(1);
    expect(row.consumed_at).toBeNull();
  });

  it("a correct code on the last claimed attempt still spends", async () => {
    const { result, statements: n } = await spend("eff133-c", "123456");
    expect(result).toEqual({ ok: true });
    expect(n).toBe(2);
  });

  it("the last wrong guess kills the code", async () => {
    const { result, statements: n } = await spend("eff133-d", "000000");
    expect(result).toEqual({ ok: false, reason: "mismatch" });
    expect(n).toBe(2);
    const row = await (env.DB as any)
      .prepare("SELECT attempts, consumed_at FROM login_codes WHERE id = 'eff133-last-bad'").first();
    expect(row.attempts).toBe(5);
    expect(row.consumed_at).not.toBeNull();
    const right = await spend("eff133-d", "123456");
    expect(right.result.ok).toBe(false);
  });

  it("expired, exhausted, consumed and missing keep their refusals and claim nothing", async () => {
    expect((await spend("eff133-e", "123456")).result).toEqual({ ok: false, reason: "expired" });
    expect((await spend("eff133-f", "123456")).result).toEqual({ ok: false, reason: "exhausted" });
    expect((await spend("eff133-g", "123456")).result.ok).toBe(false);
    expect((await spend("eff133-nobody", "123456")).result).toEqual({ ok: false, reason: "missing" });
    const rows = await (env.DB as any).prepare(
      "SELECT id, attempts FROM login_codes WHERE id IN ('eff133-expired', 'eff133-exhausted') ORDER BY id",
    ).all();
    expect(rows.results.map((r: any) => r.attempts)).toEqual([5, 0]);
  });

  it("a newest expired code shadows an older usable one, as the pre-read did", async () => {
    expect((await spend("eff133-h", "123456")).result).toEqual({ ok: false, reason: "expired" });
  });

  it("parallel guesses still claim at most five comparisons", async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        spendLoginCode(env.DB as any, { userId: "eff133-i", purpose: "login", code: "000000", nowMs: NOW })),
    );
    expect(results.filter((r) => !r.ok && r.reason === "mismatch")).toHaveLength(5);
    const row = await (env.DB as any)
      .prepare("SELECT attempts FROM login_codes WHERE id = 'eff133-parallel'").first();
    expect(row.attempts).toBe(5);
  });
});
