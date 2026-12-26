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
    // Two statements per pass: elapsed+publishable as one UNION ALL of the
    // two capped index ranges, then the unpublish range.
    expect(scheduled.length).toBeGreaterThanOrEqual(2);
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
