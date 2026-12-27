/**
 * The scheduled-publish sweep acts for one cohort, and has to say so.
 *
 * The cron runs processScheduledContent once per cohort with a storage-scoped
 * env, but content_objects is one table for the whole instance. With no cohort
 * in the queries, the first pass picked up every cohort's due pack, published
 * it into its own bucket (publishContentObject writes to the scoped CONTENT
 * binding) and stamped it published - so the pack landed in the wrong batch and
 * the cohort it was scheduled for never got it.
 */
import { describe, expect, it } from "vitest";
import { processScheduledContent } from "../cron";

interface Seen {
  sql: string;
  binds: unknown[];
}

function recordingDb() {
  const seen: Seen[] = [];
  const db = {
    prepare(sql: string) {
      const statement = {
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
      };
      return statement;
    },
    async batch() {
      return [];
    },
  };
  return { db, seen };
}

describe("the scheduled-content sweep", () => {
  it("names its cohort in every query that selects scheduled rows", async () => {
    const { db, seen } = recordingDb();
    const env = { DB: db, COHORT: "2027", CONTENT: { async get() { return null; }, async put() {}, async delete() {}, async list() { return { objects: [], truncated: false }; } } } as any;
    await processScheduledContent(env);

    const scheduled = seen.filter((s) => /FROM content_objects/.test(s.sql) && /scheduled_(publish|unpublish)_at/.test(s.sql));
    // One statement per pass: elapsed, publishable and unpublishable as
    // one UNION ALL of the three capped index ranges.
    expect(scheduled.length).toBe(1);
    for (const query of scheduled) {
      expect(query.sql).toMatch(/cohort_id = \?/);
      expect(query.binds).toContain("2027");
    }
  });

  it("does not sweep the default cohort's rows from a cohort pass", async () => {
    const { db, seen } = recordingDb();
    const env = { DB: db, COHORT: "default", CONTENT: { async get() { return null; }, async put() {}, async delete() {}, async list() { return { objects: [], truncated: false }; } } } as any;
    await processScheduledContent(env);
    const publish = seen.find((s) => /FROM content_objects/.test(s.sql) && /scheduled_publish_at IS NOT NULL/.test(s.sql));
    expect(publish).toBeTruthy();
    expect(publish!.binds[0]).toBe("default");
  });
});

describe("the scheduled-content sweep stamp guards (round 50)", () => {
  it("one failed elapsed-window clear does not skip publish and unpublish", async () => {
    const seen: Seen[] = [];
    const elapsed = { id: "elapsed-1", created_by: "u1", title: "Old", scheduled_publish_at: 10, scheduled_unpublish_at: 20, elapsed_window: 1 };
    const db = {
      prepare(sql: string) {
        return {
          bind(...binds: unknown[]) {
            seen.push({ sql, binds });
            return {
              async run() {
                if (/scheduled_publish_at = NULL, scheduled_unpublish_at = NULL/.test(sql)) throw new Error("d1 down");
                return { success: true, meta: { changes: 1 } };
              },
              async first() { return null; },
              async all() {
                if (/UNION ALL/.test(sql)) return { results: [elapsed] };
                return { results: [] };
              },
            };
          },
        };
      },
      async batch() { return []; },
    };
    const env = { DB: db, COHORT: "2027", CONTENT: { async get() { return null; }, async put() {}, async delete() {}, async list() { return { objects: [], truncated: false }; } } } as any;
    const errors: string[] = [];
    const log = { info() {}, warn() {}, error(m: string) { errors.push(m); } } as any;
    await processScheduledContent(env, log);
    // The unpublish branch rode the same statement, so the elapsed
    // clear throwing could not skip its capture.
    expect(seen.some((s) => /scheduled_unpublish_at IS NOT NULL/.test(s.sql) && /status = 'published'/.test(s.sql))).toBe(true);
    expect(errors.some((m) => /elapsed-window/.test(m))).toBe(true);
    // The clear is guarded on the stamps it read, so a reschedule that
    // landed in between is not wiped.
    const clear = seen.find((s) => /scheduled_publish_at = NULL, scheduled_unpublish_at = NULL/.test(s.sql));
    expect(clear!.sql).toMatch(/AND scheduled_publish_at = \? AND scheduled_unpublish_at = \?/);
    expect(clear!.binds).toEqual(["elapsed-1", 10, 20]);
    // And the sweep no longer bills SELECT * for its rows.
    for (const q of seen.filter((s) => /FROM content_objects/.test(s.sql))) {
      expect(q.sql).not.toMatch(/SELECT \* FROM content_objects/);
      expect(q.sql).not.toMatch(/\(SELECT \*,/);
    }
  });
});
