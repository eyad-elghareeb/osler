import { describe, expect, it } from "vitest";
import worker from "../index";
import { shouldRunSlowSweep } from "../cron";
import { __setWorkerPlanForTests } from "../worker-plan";

/**
 * Efficiency round: what an idle hourly cron costs at the D1 boundary.
 *
 * Measured with this recording harness (warm isolate, one cohort, exams
 * DB bound, nothing due): 25 statements at an off-cadence hour before,
 * 19 after (one of the six is the drift state write the fake DB
 * provokes every run; steady state saves five). The five: the exams-schema drift report (a
 * sqlite_master read of every CREATE TABLE plus its state read), the
 * expired-.apkg sweep, and the stale multipart-upload sweep — all three
 * day-window diagnostics now on the existing 6h slow-sweep cadence —
 * and one of the scheduled-content sweep's two publish-side queries,
 * folded into a single UNION ALL that keeps each branch's cap.
 *
 * What must NOT move off the hourly cadence is pinned too: search
 * refresh, scheduled publish/unpublish, the exam sweep, account-deletion
 * reconcile and .apkg builds are things a student or operator waits on.
 */

function recordingDb() {
  const seen: string[] = [];
  const db = {
    prepare(sql: string) {
      const stmt: any = {
        __sql: sql,
        bind(..._binds: unknown[]) {
          return stmt;
        },
        async run() {
          seen.push(sql);
          return { success: true, meta: { changes: 0 } };
        },
        async first() {
          seen.push(sql);
          return null;
        },
        async all() {
          seen.push(sql);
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

async function runCron(utcHour: number, cohorts: string[] = ["default"], cron = "0 * * * *", extraEnv: Record<string, unknown> = {}) {
  __setWorkerPlanForTests(false, 0, undefined, {
    defaultCohort: "default",
    hosts: {},
    ids: cohorts,
  } as any);
  const { db, seen } = recordingDb();
  const bucket = {
    async get() {
      return null;
    },
    async put() {},
    async delete() {},
    async list() {
      return { objects: [], truncated: false };
    },
  };
  const env = {
    DB: db,
    EXAMS_DB: db,
    ...extraEnv,
    CONTENT: bucket,
    COHORT: "default",
    ALLOWED_ORIGIN: "https://example.test",
  } as any;
  const waits: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      waits.push(p);
    },
    passThroughOnException() {},
  } as any;
  await worker.scheduled(
    { cron, scheduledTime: Date.UTC(2026, 0, 15, utcHour), noRetry() {} } as any,
    env,
    ctx,
  );
  await Promise.allSettled(waits);
  return seen;
}

const SLOW_SWEEP_SQL = [
  /FROM sqlite_master WHERE type = 'table'/, // exams-schema drift probe
  /FROM apkg_exports WHERE status = 'ready'/, // expired-export sweep
  /FROM content_uploads WHERE touched_at/, // stale multipart-upload sweep
];

describe("slow sweeps run 6-hourly, not hourly", () => {
  it("cadence matches token cleanup / slow prune", () => {
    for (let hour = 0; hour < 24; hour++) {
      expect(shouldRunSlowSweep(Date.UTC(2026, 0, 15, hour))).toBe(hour % 6 === 0);
    }
  });

  it("an off-cadence hour sends none of the slow-sweep statements", async () => {
    await runCron(5); // warm isolate caches (schema probes) first
    const seen = await runCron(5);
    for (const pattern of SLOW_SWEEP_SQL) {
      expect(seen.some((sql) => pattern.test(sql))).toBe(false);
    }
  });

  it("a cadence hour still sends all of them", async () => {
    const seen = await runCron(6);
    for (const pattern of SLOW_SWEEP_SQL) {
      expect(seen.some((sql) => pattern.test(sql))).toBe(true);
    }
  });

  it("push cleanup rides the slow sweep while PUSH_CRON is off", async () => {
    // The probe env has no VAPID keys and no PUSH_CRON_ENABLED, so the
    // fan-out gate is closed: off-cadence the push queue costs zero
    // statements, on-cadence its two cleanup statements still run so
    // the queue cannot accumulate and flood out when the gate opens.
    // Push owns the minute-5 trigger now; the hourly run sends no
    // push statements at all, and the push trigger's cleanup (three
    // statements: 48h drop, 6h review drop, 30d delete) rides the
    // slow sweep while the gate is closed.
    // No minute-5 marker in the probe DB, so the hourly fallback runs
    // the cleanup itself (old-trigger instances must not lose push).
    const hourly = await runCron(6);
    expect(hourly.filter((sql) => /push_events/.test(sql))).toHaveLength(2);
    const off = await runCron(5, ["default"], "5 * * * *");
    expect(off.some((sql) => /push_events/.test(sql))).toBe(false);
    const on = await runCron(6, ["default"], "5 * * * *");
    expect(on.filter((sql) => /push_events/.test(sql))).toHaveLength(2);
  });

  it("a dead telemetry shard does not lose the hourly push fallback", async () => {
    // The push marker lives on telemetry; push itself is core. If the
    // telemetry binding throws, the marker reads as not-seen and the
    // fallback fan-out still runs (hour 6 is a slow-sweep hour, so
    // the closed-gate cleanup statements are the observable trace).
    const deadTelemetry = {
      prepare() { throw new Error("telemetry down"); },
      async batch() { throw new Error("telemetry down"); },
    };
    const seen = await runCron(6, ["default"], "0 * * * *", { DB_TELEMETRY: deadTelemetry });
    expect(seen.filter((sql) => /push_events/.test(sql))).toHaveLength(2);
  });

  it("the hourly jobs a student waits on stay hourly", async () => {
    const seen = await runCron(5);
    const joined = seen.join("\n");
    expect(joined).toMatch(/FROM search_state WHERE cohort_id = \? AND dirty = 1/);
    expect(joined).toMatch(/FROM content_objects/);
    expect(joined).toMatch(/FROM exam_attempts WHERE status = 'in_progress'/);
    expect(joined).toMatch(/FROM account_deletion_intents/);
    expect(joined).toMatch(/FROM apkg_exports\s+WHERE status = 'queued'/);
  });
});

describe("scheduled-content sweep statement count", () => {
  it("one statement per cohort: elapsed, publish and unpublish as one UNION ALL", async () => {
    const seen = await runCron(5, ["default", "beta"]);
    const scheduled = seen.filter(
      (sql) => /FROM content_objects/.test(sql) && /scheduled_(publish|unpublish)_at/.test(sql),
    );
    expect(scheduled.length).toBe(2);
    expect(scheduled.filter((sql) => /UNION ALL/.test(sql)).length).toBe(2);
  });
});
