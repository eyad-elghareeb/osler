/**
 * Round 120: a folder edit must land on the folder it read.
 *
 * PATCH /v1/admin/exams/folders/:id fills every absent field from the
 * row it read — absent name keeps the stored name, absent parentId
 * keeps the stored parent — then wrote both back with an UPDATE
 * guarded only against a sibling-name clash. An edit landing between
 * the read and the write was overwritten by the stale snapshot:
 *
 * - a rename-only edit racing another admin moving the folder under
 *   a new parent moved it back to the old parent, answering ok;
 * - a move-only edit racing a rename restored the old name;
 * - the audit trail recorded the stale edit's previous values, so
 *   the racing edit vanished from history as well as from the tree.
 *
 * The write is now guarded on the snapshot it read (name, parent,
 * cohort and updated_at — the fields, not updated_at alone, so a
 * race inside the same millisecond is still caught); a row that
 * moved under it changes zero rows and the edit refuses with 409
 * folder_changed — nothing written, no audit. A zero-row write is
 * re-read to tell the three refusals apart: gone is the 404 it
 * always was, a changed snapshot is folder_changed, and an unchanged
 * snapshot means the sibling clash the guard already refused.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Webhook dispatcher remains deferred; main/osler-mu61 untouched.
 */
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureExamSchema, handleExamAdminRoutes } from "../exams";

const suffix = crypto.randomUUID();
const adminId = `admin-${suffix}`;
const folderId = `folder-${suffix}`;
const parentId = `parent-${suffix}`;
const siblingId = `sibling-${suffix}`;
const audits: string[] = [];

function ctxFor(body: unknown, examsDb: unknown) {
  const request = new Request(`https://worker.test/v1/admin/exams/folders/${folderId}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return {
    request,
    env: { ...env, EXAMS_DB: examsDb, JWT_SECRET: "test-secret" } as any,
    session: { user: { id: adminId, username: adminId, role: "admin" }, sessionId: "s" },
    url: new URL(request.url),
    origin: "https://worker.test",
    log: { requestId: suffix, info() {}, warn() {}, error() {} },
    isAdmin: true,
    json: (payload: unknown, status = 200) => Response.json(payload, { status }),
    readJson: (req: Request) => req.json(),
    r2Get: async () => null,
    r2Put: async () => {},
    auditLog: async (_env: unknown, _actor: unknown, action: string) => {
      audits.push(action);
    },
    id: () => `id-${suffix}`,
    now: () => Date.now(),
    rateLimitUser: () => true,
    waitUntil: () => {},
  } as any;
}

/** Real EXAMS_DB, except the first UPDATE exam_folders run first lets
 *  the racing edit land — the exact interleaving the guard must survive. */
function racedDb(race: () => Promise<void>) {
  let raced = false;
  const wrap = (stmt: any, sql: string): any => ({
    __stmt: stmt,
    bind: (...args: unknown[]) => wrap(stmt.bind(...args), sql),
    first: (...a: unknown[]) => stmt.first(...a),
    all: (...a: unknown[]) => stmt.all(...a),
    run: async () => {
      if (!raced && /^UPDATE exam_folders SET /i.test(sql.trim())) {
        raced = true;
        await race();
      }
      return stmt.run();
    },
  });
  return {
    prepare: (sql: string) => wrap(env.EXAMS_DB.prepare(sql), sql),
    batch: (stmts: any[]) => (env.EXAMS_DB as any).batch(stmts.map((s) => s.__stmt ?? s)),
  } as any;
}

async function seed() {
  audits.length = 0;
  await ensureExamSchema(env as any);
  for (const [id, name] of [
    [folderId, "Rounds 120"],
    [parentId, "Rounds 120 parent"],
    [siblingId, "Rounds 120 sibling"],
  ] as const) {
    await env.EXAMS_DB.prepare(
      `INSERT OR REPLACE INTO exam_folders (id, cohort_id, parent_id, name, position, created_by, created_at, updated_at)
       VALUES (?, 'default', NULL, ?, 0, ?, 1000, 1000)`,
    ).bind(id, name, adminId).run();
  }
}

const folderRow = () =>
  env.EXAMS_DB.prepare("SELECT name, parent_id, cohort_id FROM exam_folders WHERE id = ?")
    .bind(folderId).first<any>();

async function patch(body: unknown, db: unknown) {
  const res = await handleExamAdminRoutes(ctxFor(body, db));
  return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any };
}

beforeEach(seed);
afterEach(async () => {
  for (const id of [folderId, parentId, siblingId]) {
    await env.EXAMS_DB.prepare("DELETE FROM exam_folders WHERE id = ?").bind(id).run();
  }
});

describe("folder PATCH must land on the folder it read", () => {
  it("a rename-only edit racing a move does not move the folder back", async () => {
    const db = racedDb(async () => {
      // Same updated_at as the snapshot: the guard must read the
      // fields, not the clock.
      await env.EXAMS_DB.prepare(
        "UPDATE exam_folders SET parent_id = ?, updated_at = 1000 WHERE id = ?",
      ).bind(parentId, folderId).run();
    });
    const res = await patch({ name: "Stale rename" }, db);
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("folder_changed");
    const row = await folderRow();
    expect(row.name).toBe("Rounds 120");
    expect(row.parent_id).toBe(parentId);
    expect(audits).toEqual([]);
  });

  it("a move-only edit racing a rename does not restore the old name", async () => {
    const db = racedDb(async () => {
      await env.EXAMS_DB.prepare(
        "UPDATE exam_folders SET name = 'Racing name', updated_at = 2000 WHERE id = ?",
      ).bind(folderId).run();
    });
    const res = await patch({ parentId }, db);
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("folder_changed");
    const row = await folderRow();
    expect(row.name).toBe("Racing name");
    expect(row.parent_id).toBeNull();
    expect(audits).toEqual([]);
  });

  it("an edit racing a delete still answers the 404 it always did", async () => {
    const db = racedDb(async () => {
      await env.EXAMS_DB.prepare("DELETE FROM exam_folders WHERE id = ?").bind(folderId).run();
    });
    const res = await patch({ name: "Stale rename" }, db);
    expect(res.status).toBe(404);
    expect(await folderRow()).toBeNull();
    expect(audits).toEqual([]);
  });

  it("an unraced sibling clash still answers the sibling 409, not folder_changed", async () => {
    const res = await patch({ name: "Rounds 120 sibling" }, env.EXAMS_DB);
    expect(res.status).toBe(409);
    expect(res.json.code).toBeUndefined();
    expect(res.json.error).toContain("sibling folder");
    const row = await folderRow();
    expect(row.name).toBe("Rounds 120");
    expect(audits).toEqual([]);
  });

  it("an unraced rename that also moves lands both halves", async () => {
    const res = await patch({ name: "Renamed", parentId }, env.EXAMS_DB);
    expect(res.status).toBe(200);
    const row = await folderRow();
    expect(row.name).toBe("Renamed");
    expect(row.parent_id).toBe(parentId);
    expect(audits).toEqual(["exam_folder_update"]);
  });
});
