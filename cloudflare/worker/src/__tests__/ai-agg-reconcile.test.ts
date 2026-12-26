import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import {
  AI_AGG_COST_COUNTER,
  AI_AGG_TOKENS_COUNTER,
  reconcileAiAggregateCounters,
} from "../shared/daily";

// Phase B1 of the aggregate counters: closed days' aggregate rows are
// rebuilt from the per-user truth, today is never touched (dual-write
// owns it), and the marker makes re-runs no-ops. B2 (reading the
// aggregates) must not ship until this has run on an instance and a
// full UTC day of dual-write exists — these tests pin the B1 half.

const db = () => (env as any).DB as D1Database;
const fakeEnv = () => ({ DB: db() }) as any;
const NOW = Date.UTC(2026, 11, 26, 12, 0, 0); // 2026-12-26

async function seed(name: string, day: string, n: number) {
  await db().prepare("INSERT INTO daily_counters (name, day, n) VALUES (?, ?, ?)").bind(name, day, n).run();
}
async function read(name: string, day: string): Promise<number | null> {
  const row = await db().prepare("SELECT n FROM daily_counters WHERE name = ? AND day = ?")
    .bind(name, day).first<{ n: number }>();
  return row?.n ?? null;
}

beforeEach(async () => {
  await db().prepare("DROP TABLE IF EXISTS daily_counters").run();
  await db().prepare("DROP TABLE IF EXISTS analytics_job_state").run();
  await db().prepare("CREATE TABLE daily_counters (name TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (name, day))").run();
  await db().prepare("CREATE TABLE analytics_job_state (name TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)").run();
});

describe("reconcileAiAggregateCounters", () => {
  it("backfills closed days from per-user rows and never touches today", async () => {
    await seed("ai_cost_micros_inst:u1", "2026-12-25", 100);
    await seed("ai_cost_micros_inst:u2", "2026-12-25", 50);
    await seed("ai_tokens_inst:u1", "2026-12-25", 7);
    await seed("ai_cost_micros_inst:u1", "2026-12-26", 999); // today: dual-write's
    await seed(AI_AGG_COST_COUNTER, "2026-12-26", 5); // today's dual-write row
    await seed(AI_AGG_COST_COUNTER, "2026-12-25", 1); // stale closed-day row

    const result = await reconcileAiAggregateCounters(fakeEnv(), NOW);
    expect(result?.toDay).toBe("2026-12-25");
    expect(await read(AI_AGG_COST_COUNTER, "2026-12-25")).toBe(150);
    expect(await read(AI_AGG_TOKENS_COUNTER, "2026-12-25")).toBe(7);
    expect(await read(AI_AGG_COST_COUNTER, "2026-12-26")).toBe(5);
  });

  it("is a no-op once the marker covers yesterday", async () => {
    await seed("ai_cost_micros_inst:u1", "2026-12-25", 100);
    await reconcileAiAggregateCounters(fakeEnv(), NOW);
    await seed("ai_cost_micros_inst:u2", "2026-12-25", 50); // late write, closed day
    const again = await reconcileAiAggregateCounters(fakeEnv(), NOW);
    expect(again).toBeNull();
    expect(await read(AI_AGG_COST_COUNTER, "2026-12-25")).toBe(100);
  });

  it("advances one day at a time after the marker", async () => {
    await seed("ai_cost_micros_inst:u1", "2026-12-25", 100);
    await seed("ai_cost_micros_inst:u1", "2026-12-26", 40);
    await reconcileAiAggregateCounters(fakeEnv(), NOW);
    const next = await reconcileAiAggregateCounters(fakeEnv(), NOW + 86_400_000);
    expect(next).toEqual({ fromDay: "2026-12-26", toDay: "2026-12-26" });
    expect(await read(AI_AGG_COST_COUNTER, "2026-12-26")).toBe(40);
    expect(await read(AI_AGG_COST_COUNTER, "2026-12-25")).toBe(100);
  });
});
