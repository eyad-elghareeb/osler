/**
 * Efficiency round 118: three paths paid several D1 statements where
 * fewer carry the answer.
 *
 * 1. The AI usage screen point-read five of today's daily counters
 *    sequentially — one `name IN (...)` statement now (5 -> 1).
 * 2. Every instance-funded allowance check (chat, assistant,
 *    decisions) read its tokens and cost counters as two parallel
 *    strict point reads — one strict IN read now (2 -> 1), with the
 *    corrupt-row refusal naming its counter exactly as before.
 * 3. The audit trail page and its COUNT ran as two parallel
 *    statements, in two duplicated copies (MCP host, admin
 *    assistant) — one statement now (2 -> 1), and an empty page past
 *    the end still answers the honest total.
 *
 * Counted at the D1 boundary against a real D1, with the same
 * answers and refusals throughout.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { readAuditTrail } from "../admin-reads";
import { readDailyCountersFor } from "../ai";
import {
  readDailyCounters,
  readDailyCountersStrict,
  utcDateString,
} from "../shared/daily";

const seen: string[] = [];
const countingDb = {
  prepare(sql: string) {
    seen.push(sql.replace(/\s+/g, " "));
    return (env.DB as any).prepare(sql);
  },
  batch: (statements: unknown[]) => (env.DB as any).batch(statements),
} as any;
const countingEnv = { DB: countingDb } as any;

const today = utcDateString(Date.now());
const yesterday = utcDateString(Date.now() - 86_400_000);

beforeAll(async () => {
  const db = env.DB as any;
  for (const t of ["daily_counters", "admin_audit", "users"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db.prepare(
    "CREATE TABLE daily_counters (name TEXT, day TEXT, n INTEGER, PRIMARY KEY (name, day))",
  ).run();
  await db.prepare(
    `INSERT INTO daily_counters (name, day, n) VALUES
       ('eff118:tokens-inst', ?, 1200),
       ('eff118:tokens-own', ?, 300),
       ('eff118:micros', ?, 45000),
       ('eff118:calls-inst', ?, 7),
       ('eff118:tokens-inst', ?, 9999),
       ('eff118:negative', ?, -5),
       ('eff118:text', ?, 'abc')`,
  ).bind(today, today, today, today, yesterday, today, today).run();
  await db.prepare(
    "CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT)",
  ).run();
  await db.prepare(
    "INSERT INTO users (id, username, display_name) VALUES ('eff118-admin', 'eyad', 'Eyad')",
  ).run();
  await db.prepare(
    `CREATE TABLE admin_audit (
       id TEXT PRIMARY KEY, actor_id TEXT, action TEXT, target_id TEXT,
       detail TEXT, created_at INTEGER)`,
  ).run();
  await db.prepare(
    `INSERT INTO admin_audit (id, actor_id, action, target_id, detail, created_at) VALUES
       ('eff118-a1', 'eff118-admin', 'publish', 'pack-1', NULL, 1000),
       ('eff118-a2', 'eff118-gone', 'publish', 'pack-2', NULL, 3000),
       ('eff118-a3', 'eff118-admin', 'delete', 'pack-3', NULL, 2000)`,
  ).run();
});

describe("efficiency 118: daily counters in one statement", () => {
  it("reads five counters in one statement, in the order asked", async () => {
    seen.length = 0;
    const values = await readDailyCounters(countingEnv, [
      "eff118:tokens-inst",
      "eff118:tokens-own",
      "eff118:micros",
      "eff118:calls-inst",
      "eff118:calls-own",
    ]);
    // Yesterday's 9999 for tokens-inst is not today's answer, and the
    // missing calls-own counter is zero, as the point reads answered.
    expect(values).toEqual([1200, 300, 45000, 7, 0]);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("name IN (?, ?, ?, ?, ?)");
  });

  it("asks nothing for no counters", async () => {
    seen.length = 0;
    expect(await readDailyCounters(countingEnv, [])).toEqual([]);
    expect(await readDailyCountersStrict(countingEnv, [])).toEqual([]);
    expect(seen).toHaveLength(0);
  });

  it("reads the allowance pair strictly in one statement", async () => {
    seen.length = 0;
    const [tokens, micros] = await readDailyCountersStrict(countingEnv, [
      "eff118:tokens-inst",
      "eff118:micros",
    ]);
    expect([tokens, micros]).toEqual([1200, 45000]);
    expect(seen).toHaveLength(1);
  });

  it("a corrupt counter still refuses, naming itself", async () => {
    await expect(
      readDailyCountersStrict(countingEnv, ["eff118:tokens-inst", "eff118:negative"]),
    ).rejects.toThrow("daily counter eff118:negative is corrupt");
    await expect(
      readDailyCountersStrict(countingEnv, ["eff118:text"]),
    ).rejects.toThrow("daily counter eff118:text is corrupt");
  });

  it("falls back to single reads when the ctx has no plural", async () => {
    const singles: string[] = [];
    const values = await readDailyCountersFor(
      {
        readDailyCounter: async (_env: any, name: string) => {
          singles.push(name);
          return name.length;
        },
      } as any,
      countingEnv,
      ["aa", "bbb"],
    );
    expect(values).toEqual([2, 3]);
    expect(singles).toEqual(["aa", "bbb"]);
  });
});

describe("efficiency 118: audit trail page and total in one statement", () => {
  it("answers the newest page with actor names and the total", async () => {
    seen.length = 0;
    const { items, total } = await readAuditTrail(countingDb, { limit: 2, offset: 0 });
    expect(total).toBe(3);
    expect(items.map((row) => row.id)).toEqual(["eff118-a2", "eff118-a3"]);
    // A deleted actor still lists, with null names, as the JOIN did.
    expect(items[0].actor_username).toBeNull();
    expect(items[1].actor_username).toBe("eyad");
    expect(items[1].actor_display_name).toBe("Eyad");
    expect(items[0]).not.toHaveProperty("__total");
    expect(seen).toHaveLength(1);
  });

  it("filters by action in the page and the total alike", async () => {
    seen.length = 0;
    const { items, total } = await readAuditTrail(countingDb, {
      action: "publish",
      limit: 50,
      offset: 0,
    });
    expect(total).toBe(2);
    expect(items.map((row) => row.id)).toEqual(["eff118-a2", "eff118-a1"]);
    expect(seen).toHaveLength(1);
  });

  it("an empty page past the end still answers the honest total", async () => {
    seen.length = 0;
    const { items, total } = await readAuditTrail(countingDb, { limit: 2, offset: 10 });
    expect(items).toEqual([]);
    expect(total).toBe(3);
    expect(seen).toHaveLength(1);
  });
});
