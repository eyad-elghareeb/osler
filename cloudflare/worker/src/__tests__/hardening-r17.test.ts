/**
 * Round-17 hardening proofs. Each test names a door the multi-cohort
 * landing (#565/#566) or the cron sweeps left open:
 *
 *  - PUT /v1/me/semester wrote only the global pointer and the history
 *    row. The seam reads the PER-MEMBERSHIP semester first, so a staff
 *    move inside a secondary cohort (MRCP) never took effect there —
 *    and it clobbered `users.semester_id`, the primary cohort's pointer,
 *    with the secondary cohort's semester.
 *  - The apkg export queue dedupe matched scope/ref/media only, so a
 *    student who switched cohort was handed the pending export built
 *    from the OTHER cohort's cards instead of queueing their own.
 *  - The qstats cache refresh read the whole cache table (one row per
 *    pack uid) on every run just to re-check a watermark its HAVING
 *    clause already enforced; the scheduled-content sweep selected
 *    every due row per cohort with no bound, so one bulk schedule
 *    billed the whole backlog (publish = R2 + manifest rewrites) in
 *    one cron invocation; the exam sweeps took LIMIT without ORDER
 *    BY, so a failing head row could starve every later attempt.
 *  - Migration 0059's backfill UPDATE rewrote every live membership
 *    row (SET NULL where already NULL) instead of only the rows whose
 *    semester actually matched.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { applyBaselineSchema } from "./helpers/schema";
import { setStudentSemester } from "../scope-sync";
import { findExportTwin } from "../announcements";
import { processScheduledContent } from "../cron";
import { deleteUserExportObjects } from "../apkg/builder";
import cronSource from "../cron.ts?raw";
import examsSource from "../exams.ts?raw";
import migration0059 from "../../migrations/0059_multi_cohort_memberships.sql?raw";

const db = () => testEnv.DB as unknown as D1Database;
const at = 3_000;

beforeAll(async () => {
  await applyBaselineSchema(db());
});

describe("setStudentSemester", () => {
  it("moves the per-membership pointer and leaves the primary's global pointer alone", async () => {
    await db()
      .prepare("INSERT INTO users (id, username, display_name, password_hash, password_salt, created_at, updated_at) VALUES ('r17-sem', 'r17-sem', 'r17-sem', 'h', 's', ?, ?)")
      .bind(at, at)
      .run();
    for (const [id, kind] of [["r17-batch", "batch"], ["r17-mrcp", "group"]] as const) {
      await db()
        .prepare("INSERT INTO cohorts (id, label, kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
        .bind(id, id, kind, at, at)
        .run();
    }
    for (const [id, cohort] of [["r17-a1", "r17-batch"], ["r17-a2", "r17-batch"], ["r17-m1", "r17-mrcp"], ["r17-m2", "r17-mrcp"]] as const) {
      await db()
        .prepare("INSERT INTO semesters (id, cohort_id, slug, label, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(id, cohort, id, id, at, at)
        .run();
    }
    await db()
      .prepare("INSERT INTO user_cohorts (user_id, cohort_id, role, is_primary, source, joined_at, semester_id) VALUES ('r17-sem', 'r17-batch', 'student', 1, 'manual', ?, 'r17-a1')")
      .bind(at)
      .run();
    await db()
      .prepare("INSERT INTO user_cohorts (user_id, cohort_id, role, is_primary, source, joined_at, semester_id) VALUES ('r17-sem', 'r17-mrcp', 'student', 0, 'manual', ?, 'r17-m1')")
      .bind(at)
      .run();
    await db().prepare("UPDATE users SET semester_id = 'r17-a1' WHERE id = 'r17-sem'").run();

    // Staff move the student inside the secondary cohort.
    await setStudentSemester(db(), { userId: "r17-sem", cohortId: "r17-mrcp", semesterId: "r17-m2", nowMs: at + 10 });
    const group = await db()
      .prepare("SELECT semester_id FROM user_cohorts WHERE user_id = 'r17-sem' AND cohort_id = 'r17-mrcp'")
      .first<{ semester_id: string }>();
    expect(group?.semester_id).toBe("r17-m2");
    const global1 = await db().prepare("SELECT semester_id FROM users WHERE id = 'r17-sem'").first<{ semester_id: string }>();
    expect(global1?.semester_id).toBe("r17-a1");
    const history = await db()
      .prepare("SELECT semester_id FROM user_semesters WHERE user_id = 'r17-sem' AND semester_id = 'r17-m2'")
      .first<{ semester_id: string }>();
    expect(history?.semester_id).toBe("r17-m2");

    // A move inside the primary cohort moves both pointers.
    await setStudentSemester(db(), { userId: "r17-sem", cohortId: "r17-batch", semesterId: "r17-a2", nowMs: at + 20 });
    const primary = await db()
      .prepare("SELECT semester_id FROM user_cohorts WHERE user_id = 'r17-sem' AND cohort_id = 'r17-batch'")
      .first<{ semester_id: string }>();
    expect(primary?.semester_id).toBe("r17-a2");
    const global2 = await db().prepare("SELECT semester_id FROM users WHERE id = 'r17-sem'").first<{ semester_id: string }>();
    expect(global2?.semester_id).toBe("r17-a2");
  });
});

describe("findExportTwin", () => {
  const pending = [
    { id: "exp-a", scope: "all", scope_ref: null, include_media: 1, cohort_id: "batch-61", semester_id: "s9" },
  ];
  const request = { scope: "all" as const, scopeRef: null, includeMedia: true };

  it("does not hand back another cohort's pending export", () => {
    expect(findExportTwin(pending, request, "mrcp", null)).toBeUndefined();
    expect(findExportTwin(pending, request, "batch-61", "s10")).toBeUndefined();
  });

  it("still dedupes the identical job in the same cohort and semester", () => {
    expect(findExportTwin(pending, request, "batch-61", "s9")?.id).toBe("exp-a");
  });
});

describe("cron bounds", () => {
  it("the scheduled-content sweep bounds every due-row select", async () => {
    const seen: string[] = [];
    const statement = (sql: string): any => ({
      bind: (..._binds: unknown[]) => {
        seen.push(sql);
        return {
          run: async () => ({ success: true, meta: { changes: 0 } }),
          first: async () => null,
          all: async () => ({ results: [] }),
        };
      },
    });
    const fakeDb = { prepare: statement, batch: async () => [] };
    const env = {
      DB: fakeDb,
      COHORT: "2027",
      CONTENT: { async get() { return null; }, async put() {}, async delete() {}, async list() { return { objects: [], truncated: false }; } },
    } as any;
    await processScheduledContent(env);
    const scheduled = seen.filter((sql) => /FROM content_objects/.test(sql) && /scheduled_(publish|unpublish)_at/.test(sql));
    // Two statements since the publish side folded into one UNION ALL
    // (each branch keeps its own LIMIT, asserted below); unpublish is
    // the second. A third would be a due-row select creeping back.
    expect(scheduled.length).toBe(2);
    for (const sql of scheduled) expect(sql).toMatch(/LIMIT \?/);
  });

  it("the qstats refresh does not read the whole cache table to re-check its watermark", () => {
    expect(cronSource).not.toContain("SELECT uid, source_max_updated FROM question_choice_stats_cache\"");
  });

  it("the exam sweeps take the oldest due rows first", () => {
    expect(examsSource).toMatch(/status = 'in_progress' AND deadline_at < \? ORDER BY deadline_at ASC LIMIT 100/);
    expect(examsSource).toMatch(/release_policy = 'manual' AND status != 'converted'\s+ORDER BY release_at ASC\s+LIMIT 20/);
  });
});

describe("deleteUserExportObjects", () => {
  it("removes the R2 files behind a deleted account's export rows", async () => {
    const deleted: string[] = [];
    const rows = [
      { cohort_id: "batch-61", semester_id: "s9", r2_key: "exports/u1/a.apkg" },
      { cohort_id: "mrcp", semester_id: null, r2_key: "exports/u1/b.apkg" },
    ];
    const fakeDb = {
      prepare: (_sql: string) => ({
        bind: (..._binds: unknown[]) => ({ all: async () => ({ results: rows.splice(0) }), run: async () => ({ meta: { changes: 1 } }) }),
      }),
    };
    const env = {
      DB: fakeDb,
      CONTENT: { delete: async (key: string) => { deleted.push(key); } },
    } as any;
    const removed = await deleteUserExportObjects(env, "u1");
    expect(removed).toBe(2);
    expect(deleted.length).toBe(2);
    expect(deleted.join(" ")).toContain("a.apkg");
    expect(deleted.join(" ")).toContain("b.apkg");
  });
});

describe("migration 0059 backfill", () => {
  it("only rewrites membership rows whose semester actually matches", () => {
    const update = migration0059.slice(migration0059.indexOf("UPDATE user_cohorts"));
    expect(update).toMatch(/EXISTS\s*\(\s*SELECT 1 FROM users u\s+JOIN semesters s/);
  });
});
