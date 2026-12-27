/**
 * Efficiency round 113: four gate/claim paths paid sequential
 * statements where one carries the answer.
 *
 * 1. The schema version read the last migration, then counted them —
 *    two scalar subqueries in one statement now.
 * 2. The staff-grant membership check read the membership rows, then
 *    (when there were none) the legacy mirror — one CASE over EXISTS
 *    now, keeping the left-row refusal and the pre-membership-table
 *    fallback.
 * 3. A semester request read "is it requestable?" and then "is it
 *    already open?" — one EXISTS/EXISTS statement now, keeping the
 *    per-table missing answers.
 * 4. The apkg builder read the prior claim, claimed, then re-read the
 *    claimed row — the claim UPDATE RETURNs the row now.
 *
 * Counted at the D1 boundary against a real D1, with the same answers
 * throughout.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { claimApkgExport } from "../apkg/builder";
import { readSchemaVersion } from "../instance-version";
import { readSemesterRequestGate } from "../semester-requests";
import { targetIsCohortMember } from "../staff-scope";

const seen: string[] = [];
const countingDb = {
  prepare(sql: string) {
    seen.push(sql.replace(/\s+/g, " "));
    return (env.DB as any).prepare(sql);
  },
  batch: (statements: unknown[]) => (env.DB as any).batch(statements),
} as any;

const NOW = 10_000_000_000;

beforeAll(async () => {
  const db = env.DB as any;
  for (const t of ["apkg_exports", "user_semesters", "semesters", "user_cohorts", "users", "d1_migrations"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db.prepare("CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT)").run();
  await db.prepare("CREATE TABLE users (id TEXT PRIMARY KEY, cohort_id TEXT)").run();
  await db.prepare("CREATE TABLE user_cohorts (user_id TEXT, cohort_id TEXT, left_at INTEGER)").run();
  await db.prepare("CREATE TABLE semesters (id TEXT PRIMARY KEY, cohort_id TEXT, status TEXT, listed INTEGER)").run();
  await db.prepare("CREATE TABLE user_semesters (user_id TEXT, semester_id TEXT)").run();
  await db.prepare(
    "CREATE TABLE apkg_exports (id TEXT PRIMARY KEY, user_id TEXT, cohort_id TEXT, semester_id TEXT, scope TEXT, scope_ref TEXT, status TEXT, r2_key TEXT, bytes INTEGER, card_count INTEGER, media_count INTEGER, error TEXT, created_at INTEGER, ready_at INTEGER, expires_at INTEGER, include_media INTEGER, source_packs TEXT, claimed_at INTEGER)",
  ).run();

  await db.prepare("INSERT INTO d1_migrations (id, name) VALUES (1, '0001_first.sql'), (2, '0002_second.sql')").run();
  await db.prepare(
    "INSERT INTO users (id, cohort_id) VALUES ('eff113-live', 'c2'), ('eff113-left', 'c1'), ('eff113-mirror', 'c1'), ('eff113-other', 'c2')",
  ).run();
  await db.prepare(
    "INSERT INTO user_cohorts (user_id, cohort_id, left_at) VALUES ('eff113-live', 'c1', NULL), ('eff113-left', 'c1', 5)",
  ).run();
  await db.prepare(
    "INSERT INTO semesters (id, cohort_id, status, listed) VALUES ('s1', 'c1', 'active', 1), ('s2', 'c1', 'active', 0), ('s3', 'c2', 'active', 1)",
  ).run();
  await db.prepare("INSERT INTO user_semesters (user_id, semester_id) VALUES ('eff113-live', 's1')").run();
  await db
    .prepare(
      "INSERT INTO apkg_exports (id, user_id, cohort_id, scope, status, created_at, claimed_at) VALUES ('exp-queued', 'eff113-live', 'c1', 'own', 'queued', ?, NULL), ('exp-stale', 'eff113-live', 'c1', 'own', 'building', ?, ?), ('exp-done', 'eff113-live', 'c1', 'own', 'ready', ?, 123)",
    )
    .bind(NOW - 1_000, NOW - 7_200_000, NOW - 1_800_001, NOW - 1_000)
    .run();
});

describe("schema version fold", () => {
  it("last migration and count ride one statement (was two)", async () => {
    seen.length = 0;
    expect(await readSchemaVersion(countingDb)).toEqual({ last: "0002_second.sql", count: 2 });
    expect(seen).toHaveLength(1);
  });

  it("an empty migrations table answers null and zero in one statement", async () => {
    await (env.DB as any).prepare("DELETE FROM d1_migrations").run();
    seen.length = 0;
    expect(await readSchemaVersion(countingDb)).toEqual({ last: null, count: 0 });
    expect(seen).toHaveLength(1);
  });

  it("a missing migrations table is still a fact, not an error", async () => {
    await (env.DB as any).prepare("DROP TABLE d1_migrations").run();
    seen.length = 0;
    expect(await readSchemaVersion(countingDb)).toEqual({ last: null, count: 0 });
    expect(seen).toHaveLength(1);
  });
});

describe("cohort membership fold", () => {
  it("a live membership answers true in one statement, mirror or not", async () => {
    seen.length = 0;
    expect(await targetIsCohortMember(countingDb, "eff113-live", "c1")).toBe(true);
    expect(seen).toHaveLength(1);
  });

  it("a left membership answers false in one statement; the mirror cannot resurrect it", async () => {
    seen.length = 0;
    expect(await targetIsCohortMember(countingDb, "eff113-left", "c1")).toBe(false);
    expect(seen).toHaveLength(1);
  });

  it("no membership row lets the legacy mirror answer, still one statement (was two)", async () => {
    seen.length = 0;
    expect(await targetIsCohortMember(countingDb, "eff113-mirror", "c1")).toBe(true);
    expect(seen).toHaveLength(1);
    seen.length = 0;
    expect(await targetIsCohortMember(countingDb, "eff113-other", "c1")).toBe(false);
    expect(seen).toHaveLength(1);
    seen.length = 0;
    expect(await targetIsCohortMember(countingDb, "eff113-stranger", "c1")).toBe(false);
    expect(seen).toHaveLength(1);
  });
});

describe("semester request gate fold", () => {
  it("requestable and already-open ride one statement (was two)", async () => {
    seen.length = 0;
    expect(
      await readSemesterRequestGate(countingDb, { userId: "eff113-live", cohortId: "c1", semesterId: "s1" }),
    ).toEqual({ semesterKnown: true, alreadyOpened: true });
    expect(seen).toHaveLength(1);
  });

  it("a requestable semester the student has not opened answers known, not opened", async () => {
    seen.length = 0;
    expect(
      await readSemesterRequestGate(countingDb, { userId: "eff113-other", cohortId: "c1", semesterId: "s1" }),
    ).toEqual({ semesterKnown: true, alreadyOpened: false });
    expect(seen).toHaveLength(1);
  });

  it("unlisted and foreign semesters stay unknown in one statement", async () => {
    for (const semesterId of ["s2", "s3", "s-none"]) {
      seen.length = 0;
      expect(
        await readSemesterRequestGate(countingDb, { userId: "eff113-live", cohortId: "c1", semesterId }),
      ).toEqual({ semesterKnown: false, alreadyOpened: false });
      expect(seen).toHaveLength(1);
    }
  });
});

describe("apkg claim fold", () => {
  it("a queued export claims and answers with its row in two statements (was three)", async () => {
    seen.length = 0;
    const claimed = await claimApkgExport(countingDb, "exp-queued", NOW);
    expect(claimed?.priorClaimedAt).toBeNull();
    expect(claimed?.row).toMatchObject({ id: "exp-queued", status: "building", claimed_at: NOW });
    expect(seen).toHaveLength(2);
  });

  it("a fresh claim elsewhere is not claimable, in the same two statements as before", async () => {
    seen.length = 0;
    expect(await claimApkgExport(countingDb, "exp-queued", NOW + 1_000)).toBeNull();
    expect(seen).toHaveLength(2);
  });

  it("a stale building export reclaims, keeping the prior claim stamp", async () => {
    seen.length = 0;
    const claimed = await claimApkgExport(countingDb, "exp-stale", NOW);
    expect(claimed?.priorClaimedAt).toBe(NOW - 1_800_001);
    expect(claimed?.row).toMatchObject({ id: "exp-stale", status: "building", claimed_at: NOW });
    expect(seen).toHaveLength(2);
  });

  it("done and unknown exports answer null without a re-read", async () => {
    seen.length = 0;
    expect(await claimApkgExport(countingDb, "exp-done", NOW)).toBeNull();
    expect(seen).toHaveLength(2);
    seen.length = 0;
    expect(await claimApkgExport(countingDb, "exp-none", NOW)).toBeNull();
    expect(seen).toHaveLength(1);
  });
});
