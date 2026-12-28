import { describe, expect, it, beforeEach } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { shouldRunTokenCleanup } from "../cron";
import { syncDbProgressTotals } from "../d1";
import { examAttemptAggregates } from "../exams";
import { ensureSearchSchema, runMatch } from "../search-index";
import { ADMIN_ANALYTICS_EDGE_TTL_S, ANALYTICS_SERIES_EDGE_TTL_S } from "../shared/edge-json";
import { sourceText } from "./source-text";

// D1 query tax: redundant-index drops, 6h token cleanup, one-scan search
// totals, page-scoped exam aggregates, raw_bytes quota sum, and the 300s
// edge TTL for the three series panels.

const db = () => (testEnv as any).DB as D1Database;

describe("migration 0048 drops only the redundant indexes", () => {
  const all = import.meta.glob("../../migrations/*.sql", {
    query: "?raw",
    import: "default",
    eager: true,
  }) as Record<string, string>;

  it("core migration numbering is contiguous from 0001 and ends at 0071", () => {
    const names = Object.keys(all).map((p) => p.split("/").pop()!).sort();
    expect(names.map((n) => Number(n.slice(0, 4)))).toEqual(names.map((_, i) => i + 1));
    expect(names[names.length - 1]).toMatch(/^0071_/);
  });

  it("0048 is exactly four DROP INDEX IF EXISTS statements", () => {
    const files = Object.entries(all).filter(([p]) => p.includes("/0048_"));
    expect(files).toHaveLength(1);
    const stmts = sourceText(files[0][1])
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n")
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    expect(stmts).toEqual([
      "DROP INDEX IF EXISTS content_objects_status",
      "DROP INDEX IF EXISTS content_objects_user",
      "DROP INDEX IF EXISTS admin_audit_actor",
      "DROP INDEX IF EXISTS user_cohorts_one_primary",
    ]);
  });

  it("0055 is exactly the eleven unserved hot-table index drops", () => {
    const files = Object.entries(all).filter(([p]) => p.includes("/0055_"));
    expect(files).toHaveLength(1);
    const stmts = sourceText(files[0][1])
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n")
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    expect(stmts).toEqual([
      "DROP INDEX IF EXISTS attempt_items_user_time",
      "DROP INDEX IF EXISTS attempt_items_scope_time",
      "DROP INDEX IF EXISTS card_reviews_cohort_time",
      "DROP INDEX IF EXISTS cards_cohort_due",
      "DROP INDEX IF EXISTS sessions_user_active",
      "DROP INDEX IF EXISTS sessions_cohort",
      "DROP INDEX IF EXISTS refresh_tokens_lookup",
      "DROP INDEX IF EXISTS auth_handoffs_active",
      "DROP INDEX IF EXISTS email_verify_active",
      "DROP INDEX IF EXISTS admin_audit_chain",
      "DROP INDEX IF EXISTS question_bank_attempts_question",
    ]);
  });

  it("0069 is exactly four DROP INDEX IF EXISTS statements", () => {
    const files = Object.entries(all).filter(([p]) => p.includes("/0069_"));
    expect(files).toHaveLength(1);
    const stmts = sourceText(files[0][1])
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n")
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    expect(stmts).toEqual([
      "DROP INDEX IF EXISTS attempt_items_scope_item",
      "DROP INDEX IF EXISTS pack_scores_scope_pack",
      "DROP INDEX IF EXISTS cards_due",
      "DROP INDEX IF EXISTS cards_semester_due",
    ]);
  });

  it("0056 is exactly five DROP INDEX IF EXISTS statements", () => {
    const files = Object.entries(all).filter(([p]) => p.includes("/0056_"));
    expect(files).toHaveLength(1);
    const stmts = sourceText(files[0][1])
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n")
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    expect(stmts).toEqual([
      "DROP INDEX IF EXISTS search_docs_pack",
      "DROP INDEX IF EXISTS search_docs_cohort_pack",
      "DROP INDEX IF EXISTS search_docs_kind",
      "DROP INDEX IF EXISTS content_objects_target_path",
      "DROP INDEX IF EXISTS idx_content_edit_events_pack",
    ]);
  });
});

describe("token/session cleanup runs every 6h", () => {
  it("fires at 00/06/12/18 UTC and no other hour", () => {
    const fired = Array.from({ length: 24 }, (_, h) => h)
      .filter((h) => shouldRunTokenCleanup(Date.UTC(2026, 11, 24, h)));
    expect(fired).toEqual([0, 6, 12, 18]);
  });
});

describe("search total rides the bounded pool query", () => {
  beforeEach(async () => {
    await ensureSearchSchema(db());
    await db().prepare("DELETE FROM search_fts").run();
    await db().prepare("DELETE FROM search_docs").run();
    for (let i = 1; i <= 3; i++) {
      await db()
        .prepare(
          `INSERT INTO search_docs (id, doc_key, kind, category, cohort_id, pack_uid, pack_title,
             item_id, item_index, title, title_fold, snippet, updated_at)
           VALUES (?, ?, 'question', 'qbank', 'default', 'pack-1', 'Pack', ?, ?, ?, ?, ?, 1)`,
        )
        .bind(i, `doc-${i}`, `q${i}`, i, `Potassium ${i}`, `potassium ${i}`, `potassium snippet ${i}`)
        .run();
      await db()
        .prepare("INSERT INTO search_fts (rowid, title, body) VALUES (?, ?, ?)")
        .bind(i, `potassium ${i}`, `potassium body ${i}`)
        .run();
    }
  });

  function countingDb() {
    const real = db();
    let matchStatements = 0;
    const fake = {
      prepare(sql: string) {
        if (sql.includes("MATCH")) matchStatements += 1;
        return real.prepare(sql);
      },
    } as unknown as D1Database;
    return { fake, count: () => matchStatements };
  }

  it("a non-empty page costs one MATCH scan and reports the full total", async () => {
    const { fake, count } = countingDb();
    const page = await runMatch(fake, "potassium", ["potassium"], "potassium", 2, 0, { sql: "", binds: [] });
    expect(page.items).toHaveLength(2);
    expect(page.total).toBe(3);
    expect(count()).toBe(1);
  });

  it("an empty page past the end reports the pool total with no fallback count", async () => {
    const { fake, count } = countingDb();
    const page = await runMatch(fake, "potassium", ["potassium"], "potassium", 2, 10, { sql: "", binds: [] });
    expect(page.items).toHaveLength(0);
    expect(page.total).toBe(3);
    expect(page.totalCapped).toBe(false);
    expect(count()).toBe(1);
  });

  it("an empty first page is zero with no fallback count", async () => {
    const { fake, count } = countingDb();
    const page = await runMatch(fake, "nonexistentterm", ["nonexistentterm"], "nonexistentterm", 2, 0, { sql: "", binds: [] });
    expect(page.items).toHaveLength(0);
    expect(page.total).toBe(0);
    expect(count()).toBe(1);
  });
});

describe("admin exams aggregate is scoped to the listed exams", () => {
  beforeEach(async () => {
    const examsDb = (testEnv as any).EXAMS_DB as D1Database;
    await examsDb.prepare("DROP TABLE IF EXISTS exam_attempts").run();
    await examsDb
      .prepare(
        `CREATE TABLE exam_attempts (
           exam_id TEXT NOT NULL, user_id TEXT NOT NULL, status TEXT NOT NULL,
           grading_status TEXT, score_percent REAL)`,
      )
      .run();
    const insert = (exam: string, user: string, status: string, score: number | null) =>
      examsDb
        .prepare("INSERT INTO exam_attempts (exam_id, user_id, status, grading_status, score_percent) VALUES (?, ?, ?, 'auto', ?)")
        .bind(exam, user, status, score)
        .run();
    await insert("listed", "u1", "submitted", 80);
    await insert("listed", "u2", "in_progress", null);
    await insert("listed", "u3", "abandoned", null);
    for (let i = 0; i < 5; i++) await insert("unlisted", `x${i}`, "submitted", 50);
  });

  it("returns aggregates only for listed ids, with the same numbers", async () => {
    const examsDb = (testEnv as any).EXAMS_DB as D1Database;
    const agg = await examAttemptAggregates(examsDb, ["listed"]);
    expect([...agg.keys()]).toEqual(["listed"]);
    expect(agg.get("listed").attempts).toBe(2);
    expect(agg.get("listed").users).toBe(2);
    expect(agg.get("listed").submitted).toBe(1);
    expect(agg.get("listed").in_progress).toBe(1);
    expect(agg.get("listed").avg_score).toBe(80);
  });

  it("chunks ids at 90 binds per statement, each restricted by exam_id IN", async () => {
    const examsDb = (testEnv as any).EXAMS_DB as D1Database;
    const seen: string[] = [];
    const recording = {
      prepare(sql: string) {
        seen.push(sql);
        return examsDb.prepare(sql);
      },
      batch: (stmts: unknown[]) => examsDb.batch(stmts as any),
    } as unknown as D1Database;
    const ids = ["listed", ...Array.from({ length: 199 }, (_, i) => `exam-${i}`)];
    const agg = await examAttemptAggregates(recording, ids);
    expect(agg.get("listed").attempts).toBe(2);
    expect(seen).toHaveLength(3); // 90 + 90 + 20
    for (const sql of seen) {
      expect(sql).toContain("WHERE exam_id IN (");
      expect(sql.split("?").length - 1).toBeLessThanOrEqual(90);
    }
  });

  it("an empty list issues no query", async () => {
    const agg = await examAttemptAggregates(
      { prepare: () => { throw new Error("must not query"); } } as unknown as D1Database,
      [],
    );
    expect(agg.size).toBe(0);
  });
});

describe("cloudflare-limits quota sums raw_bytes, not LENGTH(payload)", () => {
  it("issues SUM(raw_bytes) with no payload walk", async () => {
    const seen: string[] = [];
    const fake = {
      prepare(sql: string) {
        seen.push(sql);
        return { first: async () => ({ total: 2, raw_bytes: 12345 }) };
      },
    };
    const totals = await syncDbProgressTotals({ DB: fake } as any);
    expect(totals).toEqual({ total: 2, raw_bytes: 12345 });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("SUM(raw_bytes)");
    expect(seen[0]).not.toContain("LENGTH(payload)");
  });
});

describe("series panels share a 300s edge TTL", () => {
  it("timeseries/top-pages/web-vitals tier is 300s, the rest stay 60s", () => {
    expect(ANALYTICS_SERIES_EDGE_TTL_S).toBe(300);
    expect(ADMIN_ANALYTICS_EDGE_TTL_S).toBe(60);
    const sources = import.meta.glob("../analytics.ts", {
      query: "?raw",
      import: "default",
      eager: true,
    }) as Record<string, string>;
    const analytics = sourceText(Object.values(sources)[0]);
    // Import + AE and D1 paths for each of the three handlers.
    expect(analytics.split("ANALYTICS_SERIES_EDGE_TTL_S").length - 1).toBe(7);
  });
});

describe("exam panels do not haul answer blobs", () => {
  it("scores and student results name their columns, never SELECT * / a.*", () => {
    const sources = import.meta.glob("../exams.ts", {
      query: "?raw",
      import: "default",
      eager: true,
    }) as Record<string, string>;
    const exams = sourceText(Object.values(sources)[0]);
    expect(exams).not.toContain("SELECT * FROM exam_attempts WHERE exam_id = ? ORDER BY attempt_number");
    expect(exams).not.toContain("SELECT a.*");
    expect(exams).not.toContain("SELECT * FROM exam_question_stats");
  });
});

describe("single-pack adopt does not scan the registry (round 50)", () => {
  it("basename idempotency is a point lookup and the draft insert is guarded", () => {
    const sources = import.meta.glob("../admin.ts", {
      query: "?raw",
      import: "default",
      eager: true,
    }) as Record<string, string>;
    const admin = sourceText(Object.values(sources)[0]);
    // The old check SELECT *'d every object of the type in the cohort
    // and scanned in JS for the id already named by the basename.
    expect(admin).not.toContain("r2_key_base LIKE ? AND cohort_id = ?");
    expect(admin).toContain("WHERE id = ? AND content_type = ? AND cohort_id = ?");
    // Two concurrent adopts of one key: SQLite decides, loser cleans up.
    expect(admin).toContain(
      "WHERE NOT EXISTS (SELECT 1 FROM content_objects WHERE cohort_id = ? AND (origin_r2_key = ? OR published_r2_key = ?))",
    );
    expect(admin).toContain("deleteManagedBase(env, r2Base)");
  });
});
