/**
 * Efficiency round 115: three paths paid sequential D1 statements
 * where fewer carry the answer.
 *
 * 1. Exam start read the running attempt, then counted the attempts
 *    against the cap — two sequential reads when a whole hall presses
 *    Start at once. One statement now (LEFT JOIN + scalar count), and
 *    the guard-refused path folds its raced-attempt read the same way
 *    (3 → 2 there; the stale-attempt finalize keeps its post-settle
 *    count read).
 * 2. An exam folder's depth was walked parent by parent — five
 *    sequential point reads at the nesting cap on every create and
 *    move. One recursive statement now, with the walk's answers kept
 *    exactly: a missing folder is one level, a missing parent is the
 *    level above its child, a cycle bails at cap + 2.
 * 3. A qbank-analysis step read the scoped run, the bank row again
 *    (the scope join had just touched it), the admin's stored key and
 *    the resume point — four sequential reads per batch, stepped
 *    until the run is done. One statement now.
 *
 * Counted at the D1 boundary against a real D1, with the same
 * answers and refusals throughout.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { folderDepth, readExamStartState } from "../exams";
import { loadAnalysisStepState } from "../qbank-analysis";
import type { CohortScope } from "../question-banks";

const seen: string[] = [];
const countingDb = {
  prepare(sql: string) {
    seen.push(sql.replace(/\s+/g, " "));
    return (env.DB as any).prepare(sql);
  },
  batch: (statements: unknown[]) => (env.DB as any).batch(statements),
} as any;

const scope = (over: Partial<CohortScope>): CohortScope => ({
  all: false,
  cohort: "eff115-2027",
  clause: "",
  params: [],
  ...over,
});

beforeAll(async () => {
  const db = env.DB as any;
  for (const t of [
    "exam_attempts",
    "exam_folders",
    "qbank_analysis_runs",
    "qbank_analysis_checks",
    "question_banks",
    "users",
  ]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db.prepare(
    `CREATE TABLE exam_attempts (
       id TEXT PRIMARY KEY, exam_id TEXT, user_id TEXT, attempt_number INTEGER,
       status TEXT, started_at INTEGER, deadline_at INTEGER, submitted_at INTEGER,
       time_spent_ms INTEGER, question_order TEXT, option_order TEXT,
       answers BLOB, answers_compressed INTEGER, score_percent REAL,
       correct_count REAL, total_questions INTEGER, auto_submitted INTEGER,
       grading_status TEXT, graded_at INTEGER, answer_key TEXT)`,
  ).run();
  await db.prepare("CREATE TABLE exam_folders (id TEXT PRIMARY KEY, parent_id TEXT)").run();
  await db.prepare(
    "CREATE TABLE qbank_analysis_runs (id TEXT PRIMARY KEY, bank_id TEXT, bank_slug TEXT, bank_name TEXT, status TEXT)",
  ).run();
  await db.prepare(
    "CREATE TABLE qbank_analysis_checks (run_id TEXT, question_id TEXT, PRIMARY KEY (run_id, question_id))",
  ).run();
  await db.prepare(
    "CREATE TABLE question_banks (id TEXT PRIMARY KEY, cohort_id TEXT, db_binding TEXT, table_name TEXT, name TEXT)",
  ).run();
  await db.prepare("CREATE TABLE users (id TEXT PRIMARY KEY, gemini_api_key TEXT)").run();

  // Attempts: one submitted, one abandoned, another student's running
  // attempt on the same exam, and a running attempt of our own on a
  // second exam.
  await db.prepare(
    `INSERT INTO exam_attempts (id, exam_id, user_id, status, started_at, deadline_at) VALUES
       ('eff115-a1', 'eff115-exam', 'eff115-user', 'submitted', 100, 200),
       ('eff115-a2', 'eff115-exam', 'eff115-user', 'abandoned', 200, 300),
       ('eff115-a3', 'eff115-exam', 'eff115-other', 'in_progress', 300, 400),
       ('eff115-a4', 'eff115-exam2', 'eff115-user', 'in_progress', 400, 500)`,
  ).run();

  // Folders: a chain at the cap (f5), a legacy chain past it (g9), a
  // cycle, an orphan whose parent is missing, and an empty parent id.
  const folders: Array<[string, string | null]> = [
    ["eff115-f1", null],
    ["eff115-f2", "eff115-f1"],
    ["eff115-f3", "eff115-f2"],
    ["eff115-f4", "eff115-f3"],
    ["eff115-f5", "eff115-f4"],
    ["eff115-orphan", "eff115-ghost"],
    ["eff115-empty", ""],
    ["eff115-x", "eff115-y"],
    ["eff115-y", "eff115-x"],
  ];
  for (let i = 1; i <= 9; i += 1) {
    folders.push([`eff115-g${i}`, i === 1 ? null : `eff115-g${i - 1}`]);
  }
  for (const [id, parent] of folders) {
    await db.prepare("INSERT INTO exam_folders (id, parent_id) VALUES (?, ?)").bind(id, parent).run();
  }

  await db.prepare(
    `INSERT INTO question_banks (id, cohort_id, db_binding, table_name, name) VALUES
       ('eff115-bank', 'eff115-2027', 'DB', 'eff115_bank_q', 'Bank One'),
       ('eff115-bank2', 'eff115-2028', 'DB', 'eff115_bank2_q', 'Bank Two')`,
  ).run();
  await db.prepare(
    `INSERT INTO qbank_analysis_runs (id, bank_id, bank_slug, bank_name, status) VALUES
       ('eff115-run', 'eff115-bank', 'bank-one', 'Bank One', 'running'),
       ('eff115-run2', 'eff115-bank2', 'bank-two', 'Bank Two', 'running'),
       ('eff115-run-fresh', 'eff115-bank', 'bank-one', 'Bank One', 'running')`,
  ).run();
  await db.prepare("INSERT INTO users (id, gemini_api_key) VALUES ('eff115-admin', 'stored-encrypted')").run();
  await db.prepare(
    `INSERT INTO qbank_analysis_checks (run_id, question_id) VALUES
       ('eff115-run', 'q10'), ('eff115-run', 'q99'), ('eff115-run2', 'q01')`,
  ).run();
});

describe("exam start state fold", () => {
  it("running attempt and cap count ride one statement", async () => {
    seen.length = 0;
    const state = await readExamStartState(countingDb, "eff115-exam", "eff115-user");
    // Submitted counts, abandoned does not, the other student's
    // running attempt is not ours to resume.
    expect(state.active).toBeNull();
    expect(state.priorCount).toBe(1);
    expect(seen).toHaveLength(1);
  });

  it("a running attempt resumes with its count in the same statement", async () => {
    seen.length = 0;
    const state = await readExamStartState(countingDb, "eff115-exam2", "eff115-user");
    expect(state.active?.id).toBe("eff115-a4");
    expect(state.active?.prior_count).toBeUndefined();
    expect(state.priorCount).toBe(1);
    expect(seen).toHaveLength(1);
  });

  it("no attempts at all answers empty, still one statement", async () => {
    seen.length = 0;
    const state = await readExamStartState(countingDb, "eff115-none", "eff115-user");
    expect(state).toEqual({ active: null, priorCount: 0 });
    expect(seen).toHaveLength(1);
  });

  it("a second in-progress row still resumes the latest", async () => {
    const db = env.DB as any;
    await db.prepare(
      "INSERT INTO exam_attempts (id, exam_id, user_id, status, started_at, deadline_at) VALUES ('eff115-a5', 'eff115-exam2', 'eff115-user', 'in_progress', 500, 600)",
    ).run();
    try {
      const state = await readExamStartState(countingDb, "eff115-exam2", "eff115-user");
      expect(state.active?.id).toBe("eff115-a5");
      expect(state.priorCount).toBe(2);
    } finally {
      await db.prepare("DELETE FROM exam_attempts WHERE id = 'eff115-a5'").run();
    }
  });
});

describe("exam folder depth fold", () => {
  it("no id is depth zero and sends nothing", async () => {
    seen.length = 0;
    expect(await folderDepth(countingDb, null)).toBe(0);
    expect(seen).toHaveLength(0);
  });

  it("a folder at the cap answers in one statement, not five", async () => {
    seen.length = 0;
    expect(await folderDepth(countingDb, "eff115-f5")).toBe(5);
    expect(seen).toHaveLength(1);
    expect(await folderDepth(countingDb, "eff115-f1")).toBe(1);
    expect(await folderDepth(countingDb, "eff115-f3")).toBe(3);
  });

  it("missing folders keep the walk's answers", async () => {
    expect(await folderDepth(countingDb, "eff115-missing")).toBe(1);
    expect(await folderDepth(countingDb, "eff115-orphan")).toBe(2);
    expect(await folderDepth(countingDb, "eff115-empty")).toBe(2);
  });

  it("a cycle and a legacy chain past the cap bail at cap + 2", async () => {
    seen.length = 0;
    expect(await folderDepth(countingDb, "eff115-x")).toBe(7);
    expect(await folderDepth(countingDb, "eff115-g9")).toBe(7);
    expect(await folderDepth(countingDb, "eff115-g7")).toBe(7);
    expect(seen).toHaveLength(3);
  });
});

describe("qbank-analysis step state fold", () => {
  it("run, bank, key and resume point ride one statement", async () => {
    seen.length = 0;
    const state = await loadAnalysisStepState(countingDb, "eff115-run", scope({}), "eff115-admin");
    expect(state?.run.id).toBe("eff115-run");
    expect(state?.run.status).toBe("running");
    expect(state?.bank).toEqual({ db_binding: "DB", table_name: "eff115_bank_q", name: "Bank One" });
    expect(state?.encryptedKey).toBe("stored-encrypted");
    expect(state?.last).toBe("q99");
    expect(seen).toHaveLength(1);
  });

  it("another cohort's run is still not found", async () => {
    seen.length = 0;
    expect(await loadAnalysisStepState(countingDb, "eff115-run", scope({ cohort: "eff115-2028" }), "eff115-admin")).toBeNull();
    expect(seen).toHaveLength(1);
  });

  it("batch and all scopes keep their answers", async () => {
    const batched = await loadAnalysisStepState(
      countingDb,
      "eff115-run2",
      scope({ cohort: "eff115-2027", batches: ["eff115-2027", "eff115-2028"] }),
      "eff115-admin",
    );
    expect(batched?.run.id).toBe("eff115-run2");
    expect(batched?.last).toBe("q01");
    const all = await loadAnalysisStepState(countingDb, "eff115-run2", scope({ all: true }), "eff115-admin");
    expect(all?.run.id).toBe("eff115-run2");
    const noBatches = await loadAnalysisStepState(countingDb, "eff115-run", scope({ batches: [] }), "eff115-admin");
    expect(noBatches).toBeNull();
  });

  it("a database without the users table still refuses another cohort first", async () => {
    const db = env.DB as any;
    await db.prepare("ALTER TABLE users RENAME TO users_eff115").run();
    try {
      // The folded statement touches the key table; the fallback keeps
      // the scope refusal ahead of it, as the separate reads did.
      expect(await loadAnalysisStepState(countingDb, "eff115-run", scope({ cohort: "eff115-2028" }), "eff115-admin")).toBeNull();
    } finally {
      await db.prepare("ALTER TABLE users_eff115 RENAME TO users").run();
    }
  });

  it("no stored key and no checks answer nulls, not refusals", async () => {
    const state = await loadAnalysisStepState(countingDb, "eff115-run-fresh", scope({}), "eff115-nobody");
    expect(state?.encryptedKey).toBeNull();
    expect(state?.last).toBeNull();
    const anonymous = await loadAnalysisStepState(countingDb, "eff115-run-fresh", scope({}), null);
    expect(anonymous?.encryptedKey).toBeNull();
  });
});
