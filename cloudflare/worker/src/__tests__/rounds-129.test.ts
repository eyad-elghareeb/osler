/**
 * Round 129: a folder delete must claim the tree it read.
 *
 * DELETE /v1/admin/exams/folders/:id snapshotted the folder and its
 * subtree, moved the subtree's exams up to the snapshot parent, then
 * deleted the snapshot ids unguarded and audited unconditionally.
 * Anything landing between the snapshot and the writes was silently
 * overridden:
 *
 * - the folder moved under a new parent still deleted, and its exams
 *   were filed under the parent it had just left;
 * - a subfolder created inside an "empty" folder (or inside a cascade
 *   subtree) was silently cascade-deleted with it, past the
 *   folder_not_empty refusal the non-cascade door promises;
 * - a descendant moved out of a cascade subtree was deleted anyway,
 *   from its new home;
 * - a folder already deleted by a racing admin answered ok with an
 *   audit row for a delete that landed nowhere;
 * - the destination parent deleted in the window cascade-deleted the
 *   whole subtree, and the delete still answered ok with an audit.
 *
 * The subtree is now claimed first, in one DELETE guarded on the
 * snapshot's structure (each row's parent/cohort, IS-compared, and no
 * newcomer child attached to the subtree); only a landed claim moves
 * the exams — to the snapshot parent if it still exists, else unfiled
 * — and writes the audit row. A claim that lands nowhere re-reads:
 * gone is the 404 it always was, a non-cascade folder that gained a
 * child is folder_not_empty, anything else that moved is the same
 * 409 folder_changed the PATCH door answers. Only structure is
 * guarded, so a racing rename still lands beside the delete.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Webhook dispatcher remains deferred; main/osler-mu61 untouched.
 */
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureExamSchema, handleExamAdminRoutes } from "../exams";

const suffix = crypto.randomUUID();
const adminId = `admin-${suffix}`;
const parentId = `parent-${suffix}`;
const newParentId = `new-parent-${suffix}`;
const rootId = `root-${suffix}`;
const childId = `child-${suffix}`;
const emptyId = `empty-${suffix}`;
const newcomerId = `newcomer-${suffix}`;
const examId = `exam-${suffix}`;
const audits: string[] = [];

function ctxFor(folderId: string, cascade: boolean, examsDb: unknown) {
  const request = new Request(
    `https://worker.test/v1/admin/exams/folders/${folderId}${cascade ? "?cascade=1" : ""}`,
    { method: "DELETE" },
  );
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

/** Real EXAMS_DB, except the delete's first write first lets the racing
 *  edit land — the exact interleaving the claim must survive. */
function racedDb(race: () => Promise<void>) {
  let raced = false;
  const wrap = (stmt: any, sql: string): any => ({
    __stmt: stmt,
    bind: (...args: unknown[]) => wrap(stmt.bind(...args), sql),
    first: (...a: unknown[]) => stmt.first(...a),
    all: (...a: unknown[]) => stmt.all(...a),
    run: async () => {
      if (!raced && /^(UPDATE exams SET folder_id|DELETE FROM exam_folders|WITH snap AS)/i.test(sql.trim())) {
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
  for (const [id, name, parent] of [
    [parentId, "Rounds 129 parent", null],
    [newParentId, "Rounds 129 new parent", null],
    [rootId, "Rounds 129 root", parentId],
    [childId, "Rounds 129 child", rootId],
    [emptyId, "Rounds 129 empty", parentId],
  ] as const) {
    await env.EXAMS_DB.prepare(
      `INSERT OR REPLACE INTO exam_folders (id, cohort_id, parent_id, name, position, created_by, created_at, updated_at)
       VALUES (?, 'default', ?, ?, 0, ?, 1000, 1000)`,
    ).bind(id, parent, name, adminId).run();
  }
  await env.EXAMS_DB.prepare(
    `INSERT OR REPLACE INTO exams (id, content_id, title, duration_minutes, status, created_by,
       created_at, updated_at, release_policy, show_answers, notify_email, cohort_id, folder_id)
     VALUES (?, ?, 'Rounds 129 exam', 30, 'active', ?, 1000, 1000, 'manual', 'score_only', 0, 'default', ?)`,
  ).bind(examId, `content-${suffix}`, adminId, childId).run();
}

const folderRow = (id: string) =>
  env.EXAMS_DB.prepare("SELECT name, parent_id, cohort_id FROM exam_folders WHERE id = ?")
    .bind(id).first<any>();
const examFolder = async () =>
  (await env.EXAMS_DB.prepare("SELECT folder_id FROM exams WHERE id = ?").bind(examId).first<any>())
    ?.folder_id ?? null;

async function del(folderId: string, cascade: boolean, db: unknown) {
  const res = await handleExamAdminRoutes(ctxFor(folderId, cascade, db));
  return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any };
}

beforeEach(seed);
afterEach(async () => {
  await env.EXAMS_DB.prepare("DELETE FROM exams WHERE id = ?").bind(examId).run();
  for (const id of [parentId, newParentId, rootId, childId, emptyId, newcomerId]) {
    await env.EXAMS_DB.prepare("DELETE FROM exam_folders WHERE id = ?").bind(id).run();
  }
});

describe("folder DELETE must claim the tree it read", () => {
  it("a delete racing the folder's move refuses instead of filing exams under the old parent", async () => {
    const db = racedDb(async () => {
      await env.EXAMS_DB.prepare("UPDATE exam_folders SET parent_id = ? WHERE id = ?")
        .bind(newParentId, rootId).run();
    });
    const res = await del(rootId, true, db);
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("folder_changed");
    expect((await folderRow(rootId)).parent_id).toBe(newParentId);
    expect(await folderRow(childId)).not.toBeNull();
    expect(await examFolder()).toBe(childId);
    expect(audits).toEqual([]);
  });

  it("a subfolder created inside an empty folder is not silently deleted with it", async () => {
    const db = racedDb(async () => {
      await env.EXAMS_DB.prepare(
        `INSERT INTO exam_folders (id, cohort_id, parent_id, name, position, created_by, created_at, updated_at)
         VALUES (?, 'default', ?, 'Rounds 129 newcomer', 0, ?, 1000, 1000)`,
      ).bind(newcomerId, emptyId, adminId).run();
    });
    const res = await del(emptyId, false, db);
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("folder_not_empty");
    expect(await folderRow(emptyId)).not.toBeNull();
    expect((await folderRow(newcomerId)).parent_id).toBe(emptyId);
    expect(audits).toEqual([]);
  });

  it("a descendant moved out of a cascade subtree is not deleted from its new home", async () => {
    const db = racedDb(async () => {
      await env.EXAMS_DB.prepare("UPDATE exam_folders SET parent_id = ? WHERE id = ?")
        .bind(newParentId, childId).run();
    });
    const res = await del(rootId, true, db);
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("folder_changed");
    expect(await folderRow(rootId)).not.toBeNull();
    expect((await folderRow(childId)).parent_id).toBe(newParentId);
    expect(await examFolder()).toBe(childId);
    expect(audits).toEqual([]);
  });

  it("a delete racing another delete answers the 404, not ok with an audit", async () => {
    const db = racedDb(async () => {
      await env.EXAMS_DB.prepare("DELETE FROM exam_folders WHERE id = ?").bind(rootId).run();
    });
    const res = await del(rootId, true, db);
    expect(res.status).toBe(404);
    expect(audits).toEqual([]);
  });

  it("a destination parent deleted in the window cascades the tree; the delete answers 404", async () => {
    const db = racedDb(async () => {
      // parent_id is ON DELETE CASCADE, so this takes root and child too.
      await env.EXAMS_DB.prepare("DELETE FROM exam_folders WHERE id = ?").bind(parentId).run();
    });
    const res = await del(rootId, true, db);
    expect(res.status).toBe(404);
    expect(await folderRow(rootId)).toBeNull();
    expect(await folderRow(childId)).toBeNull();
    expect(audits).toEqual([]);
  });

  it("a delete racing a rename still lands beside it", async () => {
    const db = racedDb(async () => {
      await env.EXAMS_DB.prepare("UPDATE exam_folders SET name = 'Racing name', updated_at = 2000 WHERE id = ?")
        .bind(rootId).run();
    });
    const res = await del(rootId, true, db);
    expect(res.status).toBe(200);
    expect(await folderRow(rootId)).toBeNull();
    expect(await examFolder()).toBe(parentId);
    expect(audits).toEqual(["exam_folder_delete"]);
  });

  it("an unraced cascade moves the exams up and deletes the whole subtree", async () => {
    const res = await del(rootId, true, env.EXAMS_DB);
    expect(res.status).toBe(200);
    expect(res.json.movedExams).toBe(1);
    expect(res.json.deletedFolders).toBe(2);
    expect(await folderRow(rootId)).toBeNull();
    expect(await folderRow(childId)).toBeNull();
    expect(await examFolder()).toBe(parentId);
    expect(audits).toEqual(["exam_folder_delete"]);
  });

  it("an unraced non-cascade delete of an empty folder lands", async () => {
    const res = await del(emptyId, false, env.EXAMS_DB);
    expect(res.status).toBe(200);
    expect(res.json.deletedFolders).toBe(1);
    expect(await folderRow(emptyId)).toBeNull();
    expect(audits).toEqual(["exam_folder_delete"]);
  });
});
