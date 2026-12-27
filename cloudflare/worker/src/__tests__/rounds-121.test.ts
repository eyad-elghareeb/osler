/**
 * Round 121: a cohort/semester date edit must land on the window it read.
 *
 * PATCH /v1/admin/cohorts/:id and /v1/admin/semesters/:id write only
 * the named fields, but a patch naming one end of the window is
 * validated against the stored other end — and that validation read
 * was never repeated by the write. Two admins moving opposite ends
 * each validated against the old window and together stored an
 * inverted one (endsOn before startsOn) answering ok. The write also
 * ignored its own row count: a row deleted between the read and the
 * write answered 200 with cohort/semester null and an audit row for
 * an edit that landed nowhere.
 *
 * A date-touching patch now guards the UPDATE on the window it read
 * (starts_on/ends_on, IS-compared so a cleared end compares); a row
 * that moved under it changes zero rows and refuses 409
 * cohort_changed/semester_changed — nothing written, no audit. A
 * zero-row write is re-read to tell gone (the 404 it always was,
 * now also for a delete racing any patch) from changed. A patch
 * naming no date keeps landing beside a racing rename: only the
 * window the validation read is guarded, not the whole row.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Webhook dispatcher remains deferred; main/osler-mu61 untouched.
 */
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { handleAdmin } from "../admin";
import { adoptCohortSchema } from "./helpers/schema";

const origin = "https://worker.test";
const log = { requestId: "r121", info() {}, warn() {}, error() {} } as any;
const session = { user: { id: "admin-121", username: "admin-121", role: "admin" } } as any;
const COHORT = "batch-121";
const SEMESTER = "batch-121-s9";

beforeEach(async () => {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT,
       email TEXT, cohort_id TEXT, sync_shard INTEGER, created_at INTEGER, updated_at INTEGER,
       has_password INTEGER DEFAULT 1, email_verified_at INTEGER)`,
  ).run();
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at INTEGER,
       created_at INTEGER, revoked_at INTEGER, user_agent TEXT, last_seen_at INTEGER)`,
  ).run();
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS admin_audit (id TEXT PRIMARY KEY, actor_id TEXT, action TEXT, target_id TEXT,
       detail TEXT, prev_hash TEXT, row_hash TEXT, created_at INTEGER)`,
  ).run();
  await adoptCohortSchema(env.DB);
  for (const t of ["semesters", "user_cohorts", "cohorts", "admin_audit"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await env.DB.prepare(
    `INSERT INTO cohorts (id, label, kind, status, listed, guest_open, starts_on, ends_on, sort_order, created_at, updated_at)
     VALUES (?, 'Batch 121', 'batch', 'active', 1, 1, '2026-09-01', '2027-06-01', 0, 1000, 1000)`,
  ).bind(COHORT).run();
  await env.DB.prepare(
    `INSERT INTO semesters (id, cohort_id, slug, label, status, listed, guest_open, starts_on, ends_on, sort_order, created_at, updated_at)
     VALUES (?, ?, 's9', 'Semester 9', 'active', 1, 1, '2026-09-01', '2027-01-15', 0, 1000, 1000)`,
  ).bind(SEMESTER, COHORT).run();
});

/** Real D1, except the first UPDATE cohorts/semesters run first lets
 *  the racing edit land — the exact interleaving the guard must survive. */
function racedDb(race: () => Promise<void>) {
  let raced = false;
  const wrap = (stmt: any, sql: string): any => ({
    bind: (...args: unknown[]) => wrap(stmt.bind(...args), sql),
    first: (...a: unknown[]) => stmt.first(...a),
    all: (...a: unknown[]) => stmt.all(...a),
    run: async () => {
      if (!raced && /^UPDATE (cohorts|semesters) SET /i.test(sql.trim())) {
        raced = true;
        await race();
      }
      return stmt.run();
    },
  });
  return {
    prepare: (sql: string) => wrap(env.DB.prepare(sql), sql),
    batch: (stmts: unknown[]) => (env.DB as any).batch(stmts),
  } as any;
}

async function patch(path: string, body: unknown, db: unknown) {
  const url = new URL(`${origin}${path}`);
  const res = await handleAdmin(
    new Request(url.toString(), {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { DB: db, JWT_SECRET: "test-secret" } as any,
    session, url, origin, log, { waitUntil() {} } as any,
  );
  return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any };
}

const cohortRow = () =>
  env.DB.prepare("SELECT label, starts_on, ends_on FROM cohorts WHERE id = ?").bind(COHORT).first<any>();
const semesterRow = () =>
  env.DB.prepare("SELECT label, starts_on, ends_on FROM semesters WHERE id = ?").bind(SEMESTER).first<any>();
const auditActions = async () =>
  ((await env.DB.prepare("SELECT action FROM admin_audit").all<any>()).results ?? []).map((r: any) => r.action);

describe("cohort PATCH must land on the window it read", () => {
  it("moving startsOn racing a moved endsOn does not store an inverted window", async () => {
    const db = racedDb(async () => {
      // Valid against the stored startsOn; the patch below was valid
      // against the stored endsOn. Together they invert the window.
      await env.DB.prepare("UPDATE cohorts SET ends_on = '2026-12-01', updated_at = 2000 WHERE id = ?")
        .bind(COHORT).run();
    });
    const res = await patch(`/v1/admin/cohorts/${COHORT}`, { startsOn: "2027-02-01" }, db);
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("cohort_changed");
    const row = await cohortRow();
    expect(row.starts_on).toBe("2026-09-01");
    expect(row.ends_on).toBe("2026-12-01");
    expect(await auditActions()).toEqual([]);
  });

  it("a date edit racing a delete answers the 404, not 200 with a null cohort", async () => {
    const db = racedDb(async () => {
      await env.DB.prepare("DELETE FROM semesters WHERE cohort_id = ?").bind(COHORT).run();
      await env.DB.prepare("DELETE FROM cohorts WHERE id = ?").bind(COHORT).run();
    });
    const res = await patch(`/v1/admin/cohorts/${COHORT}`, { startsOn: "2026-10-01" }, db);
    expect(res.status).toBe(404);
    expect(res.json.code).toBe("cohort_unknown");
    expect(await auditActions()).toEqual([]);
  });

  it("a label-only edit racing a delete also answers the 404, with no audit", async () => {
    const db = racedDb(async () => {
      await env.DB.prepare("DELETE FROM semesters WHERE cohort_id = ?").bind(COHORT).run();
      await env.DB.prepare("DELETE FROM cohorts WHERE id = ?").bind(COHORT).run();
    });
    const res = await patch(`/v1/admin/cohorts/${COHORT}`, { label: "Renamed" }, db);
    expect(res.status).toBe(404);
    expect(res.json.code).toBe("cohort_unknown");
    expect(await auditActions()).toEqual([]);
  });

  it("a label-only edit racing a date move still lands beside it", async () => {
    const db = racedDb(async () => {
      await env.DB.prepare("UPDATE cohorts SET ends_on = '2027-07-01', updated_at = 2000 WHERE id = ?")
        .bind(COHORT).run();
    });
    const res = await patch(`/v1/admin/cohorts/${COHORT}`, { label: "Renamed" }, db);
    expect(res.status).toBe(200);
    const row = await cohortRow();
    expect(row.label).toBe("Renamed");
    expect(row.ends_on).toBe("2027-07-01");
    expect(await auditActions()).toEqual(["update_cohort"]);
  });

  it("an unraced date edit lands and answers the cohort", async () => {
    const res = await patch(`/v1/admin/cohorts/${COHORT}`, { startsOn: "2026-10-01" }, env.DB);
    expect(res.status).toBe(200);
    expect(res.json.cohort.startsOn).toBe("2026-10-01");
    expect((await cohortRow()).starts_on).toBe("2026-10-01");
    expect(await auditActions()).toEqual(["update_cohort"]);
  });
});

describe("semester PATCH must land on the window it read", () => {
  it("moving endsOn racing a moved startsOn does not store an inverted window", async () => {
    const db = racedDb(async () => {
      await env.DB.prepare("UPDATE semesters SET starts_on = '2026-12-01', updated_at = 2000 WHERE id = ?")
        .bind(SEMESTER).run();
    });
    const res = await patch(`/v1/admin/semesters/${SEMESTER}`, { endsOn: "2026-11-01" }, db);
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("semester_changed");
    const row = await semesterRow();
    expect(row.starts_on).toBe("2026-12-01");
    expect(row.ends_on).toBe("2027-01-15");
    expect(await auditActions()).toEqual([]);
  });

  it("a date edit racing a delete answers the 404, not 200 with a null semester", async () => {
    const db = racedDb(async () => {
      await env.DB.prepare("DELETE FROM semesters WHERE id = ?").bind(SEMESTER).run();
    });
    const res = await patch(`/v1/admin/semesters/${SEMESTER}`, { endsOn: "2027-02-01" }, db);
    expect(res.status).toBe(404);
    expect(res.json.code).toBe("semester_unknown");
    expect(await auditActions()).toEqual([]);
  });

  it("an unraced date edit lands and answers the semester", async () => {
    const res = await patch(`/v1/admin/semesters/${SEMESTER}`, { endsOn: "2027-02-01" }, env.DB);
    expect(res.status).toBe(200);
    expect(res.json.semester.endsOn).toBe("2027-02-01");
    expect((await semesterRow()).ends_on).toBe("2027-02-01");
    expect(await auditActions()).toEqual(["update_semester"]);
  });
});
