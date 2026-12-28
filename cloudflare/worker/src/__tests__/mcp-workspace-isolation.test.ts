import { describe, it, expect, vi } from "vitest";
import { handleRpc } from "../mcp/rpc";
import type { McpCtx } from "../mcp/tools";
import { ledgerFrom } from "../backfill-scope";

/**
 * Phase 1 batch-workspace MCP isolation: a semester-bound batch_admin's
 * token is confined to its (batch, semester) pair on EVERY content path,
 * not only the lists. By-id tools must not publish/reject/unpublish/
 * delete/read a sibling-semester or batch-wide row, and an out-of-scope
 * id must answer exactly like a missing one (no existence oracle).
 * The same token still works inside its slice, a whole-batch grant is
 * unchanged, and the review surfaces (queue/search/overview/diff) answer
 * for the slice the panel would show.
 */

const B1 = "batch-61";
const S1 = "batch-61-s1";
const S2 = "batch-61-s2";
const id = (n: number) => `11111111-1111-4111-8111-${String(n).padStart(12, "0")}`;

function obj(n: number, semester: string | null, status = "pending", cohort = B1, createdBy = "author-1") {
  return {
    id: id(n), r2_key_base: `content/quiz/obj${n}`, content_type: "quiz",
    title: `Pack ${n}`, language: "en", status, created_by: createdBy,
    cohort_id: cohort, semester_id: semester, target_path: `pack-${n}`,
    published_r2_key: status === "published" ? `content-files/qbank/pack-${n}/questions.json` : null,
    rejection_reason: null, submitted_at: 1, created_at: 1, updated_at: 1,
  };
}

const OBJECTS = [
  obj(1, S1),                    // pending, own slice
  obj(2, S2),                    // pending, sibling semester
  obj(3, null),                  // pending, batch-wide
  obj(4, S2, "published"),       // published, sibling
  obj(5, S1, "published"),       // published, own slice
  obj(6, null, "draft", "batch-62"), // other batch draft
  obj(7, S1, "draft"),           // draft, own slice, another author
];

type Captured = { sql: string; args: unknown[] };

function makeCtx(overrides: Partial<McpCtx> = {}) {
  const captured: Captured[] = [];
  const publishObject = vi.fn(async (objectId: string) => ({
    ok: true, hybridKeys: [], moved: false, previousKey: null, publishedKey: `k/${objectId}`,
  }));
  const unpublishObject = vi.fn(async () => ({ ok: true }));
  const deleteObject = vi.fn(async () => ({ ok: true }));
  const statement = (sql: string, args: unknown[]) => ({
    first: async () => {
      captured.push({ sql, args });
      if (/FROM content_objects WHERE id = \?/i.test(sql)) {
        return OBJECTS.find((o) => o.id === args[0]) ?? null;
      }
      return null;
    },
    all: async () => {
      captured.push({ sql, args });
      // Overview counts ride marker rows; answer one pending in-slice.
      if (/UNION ALL/i.test(sql) && /content_objects/i.test(sql)) {
        return { results: [{ kind: "status", k: "pending", n: 1 }] };
      }
      if (/FROM content_objects/i.test(sql)) return { results: [OBJECTS[0]] };
      return { results: [] };
    },
    run: async () => { captured.push({ sql, args }); return { meta: { changes: 1 } }; },
  });
  const db = {
    prepare: (sql: string) => {
      const stmt: any = statement(sql, []);
      stmt.bind = (...args: unknown[]) => statement(sql, args);
      return stmt;
    },
  } as unknown as McpCtx["env"]["DB"];
  const ctx = {
    env: { DB: db, CONTENT: {}, COHORT: B1 } as unknown as McpCtx["env"],
    userId: "sem-admin", username: "sem-admin", tokenId: "tok-1",
    scope: "content_admin", role: "student", cohortId: B1, semesterId: S1,
    actorBatches: [B1],
    publishBatches: [],
    publishPairs: [{ cohortId: B1, semesterId: S1 }],
    authorPairs: [{ cohortId: B1, semesterId: S1 }],
    isInstance: false,
    log: { info() {}, warn() {}, error() {} },
    audit: async () => {},
    r2Get: async () => JSON.stringify({ questions: [] }),
    r2GetBinary: async () => null,
    r2Put: async () => {}, r2Delete: async () => {},
    r2List: async () => ({ keys: [], truncated: false }),
    ledger: ledgerFrom({}),
    draftKey: (b: string) => `${b}/draft.json`,
    pendingKey: (b: string) => `${b}/pending.json`,
    publishedKey: (b: string) => `${b}/published.json`,
    validateContent: () => [],
    publishObject, unpublishObject, deleteObject,
    uuid: () => "uuid-1",
    ...overrides,
  } as unknown as McpCtx;
  return { ctx, captured, publishObject, unpublishObject, deleteObject };
}

async function call(ctx: McpCtx, name: string, args: any = {}) {
  const r: any = await handleRpc(ctx, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  return r.result;
}
const errText = (r: any) => String(r.content?.[0]?.text ?? "");

describe("semester-bound batch_admin MCP token: by-id confinement", () => {
  it("cannot approve/reject a sibling-semester or batch-wide pack, indistinguishably from missing", async () => {
    const { ctx, publishObject } = makeCtx();
    for (const target of [id(2), id(3), id(99)]) {
      const approve = await call(ctx, "approve_content", { id: target });
      expect(approve.isError).toBe(true);
      expect(errText(approve)).toContain("Content object not found");
      expect(errText(approve)).not.toContain(S2);
      const reject = await call(ctx, "reject_content", { id: target, reason: "no" });
      expect(reject.isError).toBe(true);
      expect(errText(reject)).toContain("Content object not found");
    }
    expect(publishObject).not.toHaveBeenCalled();
  });

  it("cannot unpublish or delete a sibling-semester published pack (no damage-report leak)", async () => {
    const { ctx, unpublishObject, deleteObject } = makeCtx();
    const unpub = await call(ctx, "unpublish_content", { id: id(4) });
    expect(unpub.isError).toBe(true);
    expect(errText(unpub)).toContain("Content object not found");
    const del = await call(ctx, "delete_content_object", { id: id(4) });
    expect(del.isError).toBe(true);
    expect(errText(del)).toContain("Content object not found");
    expect(errText(del)).not.toContain("Pack 4");
    expect(unpublishObject).not.toHaveBeenCalled();
    expect(deleteObject).not.toHaveBeenCalled();
  });

  it("cannot read a sibling published pack or another batch's draft by id", async () => {
    const { ctx } = makeCtx();
    for (const target of [id(4), id(6), id(99)]) {
      const read = await call(ctx, "get_content_object", { id: target });
      expect(read.isError).toBe(true);
      expect(errText(read)).toContain("Content object not found");
    }
  });

  it("still approves inside its own semester, and can diff a pending pack it reviews", async () => {
    const { ctx, publishObject } = makeCtx();
    const approve = await call(ctx, "approve_content", { id: id(1) });
    expect(approve.isError).toBeFalsy();
    expect(publishObject).toHaveBeenCalledWith(id(1), "pack-1", expect.anything());
    const diff = await call(ctx, "get_object_diff", { id: id(1) });
    expect(diff.isError).toBeFalsy();
    expect(diff.structuredContent.pending).toContain("questions");
  });

  it("a whole-batch grant and an instance admin are unchanged", async () => {
    const whole = makeCtx({
      semesterId: null, publishBatches: [B1],
      publishPairs: [{ cohortId: B1, semesterId: null }],
      authorPairs: [{ cohortId: B1, semesterId: null }],
    });
    expect((await call(whole.ctx, "approve_content", { id: id(2) })).isError).toBeFalsy();
    expect((await call(whole.ctx, "approve_content", { id: id(3) })).isError).toBeFalsy();
    const inst = makeCtx({ scope: "admin", isInstance: true, actorBatches: null, publishPairs: null, authorPairs: null });
    expect((await call(inst.ctx, "approve_content", { id: id(2) })).isError).toBeFalsy();
  });
});

describe("semester-bound batch_admin MCP token: list surfaces answer for the slice", () => {
  it("review queue, search and overview carry the pair predicate, not own-only/global", async () => {
    const { ctx, captured } = makeCtx();
    await call(ctx, "list_review_queue", {});
    const queue = captured.find((c) => /FROM content_objects/i.test(c.sql) && /status = \?/i.test(c.sql));
    expect(queue).toBeTruthy();
    expect(queue!.sql).toMatch(/semester_id/);
    expect(queue!.args).toContain(S1);

    captured.length = 0;
    await call(ctx, "search_content", { query: "Pack" });
    const search = captured.find((c) => /title LIKE/i.test(c.sql));
    expect(search).toBeTruthy();
    expect(search!.sql).toMatch(/semester_id/);
    expect(search!.args).toContain(S1);

    captured.length = 0;
    const overview = await call(ctx, "get_instance_overview", {});
    expect(overview.isError).toBeFalsy();
    const counts = captured.find((c) => /UNION ALL/i.test(c.sql));
    expect(counts).toBeTruthy();
    expect(counts!.sql).toMatch(/semester_id/);
    expect(counts!.args).toContain(S1);
  });
});

import { resolveCohortContext, DEFAULT_ACCESS_POLICY, type ReaderIdentity } from "../cohort-context";

describe("workspace resolution at the seam (admin/MCP surfaces)", () => {
  const base: ReaderIdentity = {
    kind: "account", userId: "u-grant", memberships: [], grants: [],
    semesterHistory: [], semesterCohorts: {}, emailVerified: true,
  };
  const grantOnly: ReaderIdentity = {
    ...base,
    grants: [{ cohortId: B1, semesterId: S1, role: "batch_admin" }],
  };

  it("a grant-only batch_admin resolves pathless to their grant, not no_membership", () => {
    const r = resolveCohortContext({ identity: grantOnly, policy: DEFAULT_ACCESS_POLICY, staffWorkspace: true });
    expect(r.ok && r.cohortId).toBe(B1);
    expect(r.ok && r.semesterId).toBe(S1);
    expect(r.ok && r.source).toBe("staff");
  });

  it("on a staff surface the grant wins over a wrong-batch membership; the student surface is unchanged", () => {
    const dual: ReaderIdentity = {
      ...grantOnly,
      memberships: [{ cohortId: "batch-62", role: "student", isPrimary: true, semesterId: "batch-62-s1" }],
      activeCohortId: "batch-62", semesterId: "batch-62-s1",
      semesterHistory: ["batch-62-s1"], semesterCohorts: { "batch-62-s1": "batch-62" },
    };
    const staff = resolveCohortContext({ identity: dual, policy: DEFAULT_ACCESS_POLICY, staffWorkspace: true });
    expect(staff.ok && staff.cohortId).toBe(B1);
    expect(staff.ok && staff.semesterId).toBe(S1);
    const student = resolveCohortContext({ identity: dual, policy: DEFAULT_ACCESS_POLICY });
    expect(student.ok && student.cohortId).toBe("batch-62");
  });

  it("a global admin with no workspace named and no home batch cannot write into shared by fallback", () => {
    const global: ReaderIdentity = { ...base, grants: [{ cohortId: null, role: "instance_admin" }] };
    const write = resolveCohortContext({
      identity: global, policy: DEFAULT_ACCESS_POLICY, staffWorkspace: true, requireWorkspace: true,
    });
    expect(write).toEqual({ ok: false, code: "workspace_required" });
    const named = resolveCohortContext({
      identity: global, policy: DEFAULT_ACCESS_POLICY, staffWorkspace: true, requireWorkspace: true, requested: B1,
    });
    expect(named.ok && named.cohortId).toBe(B1);
  });
});
