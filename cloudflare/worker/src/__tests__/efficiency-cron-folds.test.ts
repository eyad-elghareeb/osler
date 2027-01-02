import { describe, expect, it } from "vitest";
import worker from "../index";
import { __setWorkerPlanForTests } from "../worker-plan";
import { runPushCron } from "../push";

/**
 * Efficiency round (from dev 8cb797f): statement folds on the idle cron
 * and the push cleanup, measured at the D1 boundary with a recording DB
 * whose markers are in steady state (rollup finalized, AI aggregate
 * reconciled to yesterday, minute-5 push marker fresh), warm isolate,
 * one cohort, exams DB bound, nothing due, push gate closed.
 *
 * Before: 16 statements for an off-cadence hourly run.
 * After:  15 — the exam open/close pair is one UPDATE, the scheduled
 *         publish/unpublish sweep is one UNION ALL per cohort, the
 *         rollup + AI-aggregate markers ride one read, and the hourly
 *         push-fallback marker read is skipped in the hours where the
 *         fallback could only no-op (gate closed, off slow-sweep).
 *         The last three are the plugin sweep (webhook retries +
 *         Anki reservation expiry + settled-delivery prune in one
 *         batch; the earlier one-statement CTE form was Postgres
 *         syntax D1 rejects, so the sweep never actually ran in cron).
 * Push cleanup (gate closed, slow hour / gate open, idle):
 *         3 statements -> 2 (the 48h and 6h-review stale drops fold).
 */

function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function recordingDb(scheduledTime: number) {
  const seen: string[] = [];
  const nowMs = Date.now();
  const db = {
    prepare(sql: string) {
      const stmt: any = {
        __sql: sql,
        __binds: [] as unknown[],
        bind(...binds: unknown[]) {
          stmt.__binds = binds;
          return stmt;
        },
        async run() {
          seen.push(sql);
          return { success: true, meta: { changes: 0 } };
        },
        async first() {
          seen.push(sql);
          if (/FROM analytics_rollup_state/.test(sql)) {
            // Yesterday finalized: no rollup window, no marker rewrite.
            return { last_day: isoDay(nowMs - 3_600_000 - 86_400_000) };
          }
          if (/FROM analytics_job_state/.test(sql)) {
            if (sql.includes("'push_cron_seen'")) return { value: String(scheduledTime) };
            return { value: isoDay(scheduledTime - 86_400_000) };
          }
          return null;
        },
        async all() {
          seen.push(sql);
          if (/analytics_job_state|analytics_rollup_state/.test(sql)) {
            return {
              results: [
                { k: "rollup", v: isoDay(nowMs - 3_600_000 - 86_400_000) },
                { k: "ai_agg_reconcile", v: isoDay(scheduledTime - 86_400_000) },
              ],
            };
          }
          return { results: [] };
        },
      };
      return stmt;
    },
    async batch(statements: any[]) {
      for (const s of statements) seen.push(s.__sql ?? "?");
      return statements.map(() => ({ success: true, meta: { changes: 0 } }));
    },
  };
  return { db, seen };
}

async function runCron(utcHour: number, cohorts: string[] = ["default"]) {
  __setWorkerPlanForTests(false, 0, undefined, {
    defaultCohort: "default",
    hosts: {},
    ids: cohorts,
  } as any);
  const scheduledTime = Date.UTC(2026, 0, 15, utcHour);
  const { db, seen } = recordingDb(scheduledTime);
  const bucket = {
    async get() { return null; },
    async put() {},
    async delete() {},
    async list() { return { objects: [], truncated: false }; },
  };
  const env = {
    DB: db,
    EXAMS_DB: db,
    CONTENT: bucket,
    COHORT: "default",
    ALLOWED_ORIGIN: "https://example.test",
  } as any;
  const waits: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(p: Promise<unknown>) { waits.push(p); },
    passThroughOnException() {},
  } as any;
  await worker.scheduled({ cron: "0 * * * *", scheduledTime, noRetry() {} } as any, env, ctx);
  await Promise.allSettled(waits);
  return seen;
}

describe("idle hourly cron statement count (steady-state markers)", () => {
  it("an off-cadence hour sends 16 statements", async () => {
    await runCron(5); // warm isolate caches (schema probes) first
    const seen = await runCron(5);
    expect(seen).toHaveLength(16); // +1: round-5 immediate-release sweep SELECT (window-ended settled exams)
  });

  it("the scheduled-content sweep is one statement per cohort", async () => {
    const seen = await runCron(5, ["default", "beta"]);
    const scheduled = seen.filter(
      (sql) => /FROM content_objects/.test(sql) && /scheduled_(publish|unpublish)_at/.test(sql),
    );
    expect(scheduled).toHaveLength(2);
    expect(scheduled.every((sql) => /UNION ALL/.test(sql))).toBe(true);
  });

  it("the exam window sweep is one UPDATE, not an open/close pair", async () => {
    const seen = await runCron(5);
    const flips = seen.filter((sql) => /UPDATE exams SET status/.test(sql));
    expect(flips).toHaveLength(1);
    expect(flips[0]).toMatch(/CASE/);
  });

  it("no push-fallback marker read while the gate is closed off-cadence", async () => {
    const seen = await runCron(5);
    expect(seen.some((sql) => sql.includes("push_cron_seen"))).toBe(false);
    expect(seen.some((sql) => /push_events/.test(sql))).toBe(false);
  });
});

describe("push cleanup statement count", () => {
  it("the stale drops fold: two cleanup statements, not three", async () => {
    const { db, seen } = recordingDb(Date.now());
    await runPushCron({ DB: db } as any, { cleanupDue: true });
    expect(seen).toHaveLength(2);
    expect(seen[0]).toMatch(/UPDATE push_events SET sent_at/);
    expect(seen[0]).toMatch(/kind = 'review'/);
    expect(seen[1]).toMatch(/DELETE FROM push_events/);
  });
});
