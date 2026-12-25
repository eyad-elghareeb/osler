import { describe, expect, it } from "vitest";
import worker from "../index";
import { DAILY_ROLLUP_CRON } from "../content";
import { __setWorkerPlanForTests } from "../worker-plan";

/**
 * The cron handler, driven end to end.
 *
 * Nothing else in the suite calls `worker.scheduled`. Every other test reaches
 * a helper directly, so the handler's own wiring - which jobs run on which
 * trigger, how many times, and in which cohort - has no coverage at all. That
 * makes it the one seam where a split can go wrong silently: move the body into
 * a module and leave a stub behind, and the suite stays green while the instance
 * stops doing its nightly work.
 *
 * These tests therefore go through `worker.scheduled` itself and assert what
 * the jobs actually did, read off the SQL they sent. A stubbed handler sends
 * none, and a handler that dropped the per-cohort loop sends half.
 */

interface Seen {
  sql: string;
  binds: unknown[];
}

function recordingDb() {
  const seen: Seen[] = [];
  const db = {
    prepare(sql: string) {
      return {
        bind(...binds: unknown[]) {
          seen.push({ sql, binds });
          return {
            async run() {
              return { success: true, meta: { changes: 0 } };
            },
            async first() {
              return null;
            },
            async all() {
              return { results: [] };
            },
          };
        },
        async run() {
          seen.push({ sql, binds: [] });
          return { success: true, meta: { changes: 0 } };
        },
        async first() {
          seen.push({ sql, binds: [] });
          return null;
        },
        async all() {
          seen.push({ sql, binds: [] });
          return { results: [] };
        },
      };
    },
    async batch(statements: unknown[]) {
      return statements.map(() => ({ success: true, meta: { changes: 0 } }));
    },
  };
  return { db, seen };
}

function contentBucket() {
  return {
    async get() {
      return null;
    },
    async put() {},
    async delete() {},
    async list() {
      return { objects: [], truncated: false };
    },
  };
}

/** Two cohorts, so a sweep that collapses to a single pass is visible. */
function twoCohorts() {
  __setWorkerPlanForTests(false, 0, undefined, {
    defaultCohort: "default",
    hosts: {},
    ids: ["default", "beta"],
  } as any);
}

async function runCron(cron: string, utcHour: number) {
  twoCohorts();
  const { db, seen } = recordingDb();
  const env = { DB: db, CONTENT: contentBucket(), COHORT: "default", ALLOWED_ORIGIN: "https://example.test" } as any;
  const waits: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      waits.push(promise);
    },
    passThroughOnException() {},
  } as any;
  const scheduledTime = Date.UTC(2026, 0, 15, utcHour, 0, 0);
  await worker.scheduled({ cron, scheduledTime, noRetry() {} } as any, env, ctx);
  await Promise.allSettled(waits);
  return { seen, waitCount: waits.length };
}

const scheduledQueries = (seen: Seen[]) =>
  seen.filter((s) => /FROM content_objects/.test(s.sql) && /scheduled_(publish|unpublish)_at/.test(s.sql));

describe("the hourly cron", () => {
  it("runs the scheduled-content sweep once for every configured cohort", async () => {
    const { seen } = await runCron("0 * * * *", 5);
    const cohorts = scheduledQueries(seen).flatMap((q) => q.binds.filter((b) => b === "default" || b === "beta"));
    expect(new Set(cohorts)).toEqual(new Set(["default", "beta"]));
  });

  it("scopes each cohort pass to that cohort, never to the default alone", async () => {
    const { seen } = await runCron("0 * * * *", 5);
    // A loop over no queries passes; the sweep must have produced some.
    expect(scheduledQueries(seen).length).toBeGreaterThanOrEqual(3);
    for (const query of scheduledQueries(seen)) {
      expect(query.sql).toMatch(/cohort_id = \?/);
      expect(query.binds).toContain(query.binds.find((b) => b === "default" || b === "beta"));
    }
  });

  it("does the maintenance sweeps that are not cohort-scoped", async () => {
    // Token/session expiry cleanup is on a 6h cadence (00/06/12/18 UTC):
    // at 05:00 the hourly sweeps run but the token deletes do not —
    // expiry is enforced at read, so the rows are only dead weight.
    const offHour = await runCron("0 * * * *", 5);
    const offDeletes = offHour.seen.map((s) => s.sql).join("\n");
    expect(offDeletes).not.toMatch(/DELETE FROM oauth_states/);
    expect(offDeletes).not.toMatch(/DELETE FROM sessions/);
    // Day-window retention (audit 365d) shares the 6h cadence too.
    expect(offDeletes).not.toMatch(/DELETE FROM admin_audit/);
    const { seen } = await runCron("0 * * * *", 6);
    const deletes = seen.map((s) => s.sql).join("\n");
    expect(deletes).toMatch(/DELETE FROM oauth_states/);
    expect(deletes).toMatch(/DELETE FROM sessions/);
    expect(deletes).toMatch(/DELETE FROM admin_audit/);
  });

  it("does not run the daily rollup's backfill", async () => {
    const { seen } = await runCron("0 * * * *", 5);
    expect(seen.some((s) => /stored_session_quality|quality/i.test(s.sql) && /content_objects/.test(s.sql))).toBe(false);
  });
});

describe("the daily rollup", () => {
  it("does the rollup's own work and returns before the hourly jobs", async () => {
    const { seen, waitCount } = await runCron(DAILY_ROLLUP_CRON, 3);
    // Two waitUntil registrations: the stats refresh and the quality backfill.
    expect(waitCount).toBe(2);
    expect(scheduledQueries(seen).length).toBe(0);
    expect(seen.map((s) => s.sql).join("\n")).not.toMatch(/DELETE FROM oauth_states/);
  });
});

describe("with no database bound", () => {
  it("does nothing at all", async () => {
    twoCohorts();
    const waits: Promise<unknown>[] = [];
    const ctx = { waitUntil(p: Promise<unknown>) { waits.push(p); }, passThroughOnException() {} } as any;
    await worker.scheduled({ cron: "0 * * * *", scheduledTime: Date.UTC(2026, 0, 15, 5), noRetry() {} } as any, {} as any, ctx);
    expect(waits.length).toBe(0);
  });
});
