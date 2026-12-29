import { describe, it, expect, vi } from "vitest";
import { handleRpc } from "../mcp/rpc";
import type { McpCtx } from "../mcp/tools";
import { ledgerFrom } from "../backfill-scope";
import { approveIfParked, approvalIdFrom } from "./mcp-approval-helper";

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

async function callRaw(ctx: McpCtx, name: string, args: any = {}) {
  const r: any = await handleRpc(ctx, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  return r.result;
}

async function call(ctx: McpCtx, name: string, args: any = {}) {
  const first = await callRaw(ctx, name, args);
  const approvalId = await approveIfParked(ctx, first);
  if (!approvalId) return first;
  return callRaw(ctx, name, { ...args, approvalId });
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

import { ALL_TOOLS, INSTANCE_DOOR_TOOLS, OWN_DATA_WRITE_TOOLS, READ_ONLY_TOOLS } from "../mcp/tools";

describe("legacy global content_admin (null-cohort author tier)", () => {
  // The exact ctx verifyApiToken produced for this tier before the
  // flag existed: no pairs can spell "every batch", so both lists
  // were empty and actorBatches null. That read as author-nowhere:
  // canAuthorRow false and the shelf clause AND 1=0 hid own packs
  // even with the workspace named.
  const legacyCtx = (overrides: Partial<McpCtx> = {}) => {
    const made = makeCtx({
      userId: "author-1", scope: "content_admin", role: "content_admin",
      cohortId: B1, semesterId: null, actorBatches: null,
      publishBatches: [], publishPairs: [], authorPairs: [], isInstance: false,
      ...overrides,
    });
    (made.ctx.env as any).WORKSPACE_EXPLICIT = true;
    (made.ctx.env as any).WORKSPACE_NAMED = true;
    return made;
  };

  it("sees and acts on own packs with the workspace named (authorPairs: [], actorBatches: null)", async () => {
    const { ctx, captured, deleteObject } = legacyCtx();
    const list = await call(ctx, "list_content_objects", {});
    expect(list.isError).toBeFalsy();
    const shelf = captured.find((c) => /FROM content_objects/i.test(c.sql));
    expect(shelf!.sql).not.toContain("1 = 0");
    const read = await call(ctx, "get_content_object", { id: id(7) });
    expect(read.isError).toBeFalsy();
    const warn = await callRaw(ctx, "delete_content_object", { id: id(7) });
    expect(warn.isError).toBe(true);
    expect(errText(warn)).toContain("Pack 7");
    expect(errText(warn)).toContain("HUMAN APPROVAL REQUIRED");
    const approvalId = approvalIdFrom(errText(warn));
    await approveIfParked(ctx, warn);
    const del = await callRaw(ctx, "delete_content_object", { id: id(7), approvalId });
    expect(del.isError).toBeFalsy();
    expect(deleteObject).toHaveBeenCalled();
  });

  it("still has no publish tier anywhere", async () => {
    const { ctx, publishObject } = legacyCtx();
    const approve = await call(ctx, "approve_content", { id: id(1) });
    expect(approve.isError).toBe(true);
    expect(publishObject).not.toHaveBeenCalled();
  });

  it("the new flagged shape (authorPairs: null, isGlobalAuthor) behaves the same", async () => {
    const { ctx, captured } = legacyCtx({ authorPairs: null, isGlobalAuthor: true } as Partial<McpCtx>);
    const list = await call(ctx, "list_content_objects", {});
    expect(list.isError).toBeFalsy();
    const shelf = captured.find((c) => /FROM content_objects/i.test(c.sql));
    expect(shelf!.sql).not.toContain("1 = 0");
    expect((await call(ctx, "get_content_object", { id: id(7) })).isError).toBeFalsy();
  });
});

describe("pathless global token: central explicit-workspace gate", () => {
  const pathlessAdmin = () => {
    const made = makeCtx({
      scope: "admin", isInstance: true, actorBatches: null,
      publishPairs: null, authorPairs: null, publishBatches: null,
    });
    (made.ctx.env as any).WORKSPACE_EXPLICIT = false;
    (made.ctx.env as any).WORKSPACE_NAMED = false;
    return made;
  };

  it("refuses every mutating suite before anything runs; reads still work", async () => {
    const { ctx, publishObject, deleteObject } = pathlessAdmin();
    const writes: Array<[string, any]> = [
      ["delete_content_object", { id: id(1) }],
      ["bulk_delete_content_objects", { ids: [id(1)] }],
      ["update_draft_body", { id: id(1), body: "{}" }],
      ["submit_for_review", { id: id(1) }],
      ["sync_draft_from_published", { id: id(5) }],
      ["upload_asset", { id: id(1), path: "images/x.png", text: "x" }],
      ["delete_asset", { id: id(1), path: "images/x.png" }],
      ["stage_upload", { filename: "x.pdf", text: "x" }],
      ["delete_upload", { uploadId: "u1" }],
      ["set_folder_icon", { category: "qbank", path: "cardio", icon: "heart" }],
      ["curriculum_write", { tree: [] }],
      ["create_exam", { contentId: id(1), durationMinutes: 60, attemptsPolicy: "single", releasePolicy: "manual" }],
      ["create_invite", {}],
      ["grant_staff", { userId: "u2", role: "content_admin", cohortId: B1 }],
      ["update_ticket", { id: "t1", status: "resolved" }],
      ["update_user", { id: "u2", displayName: "X" }],
      ["approve_content", { id: id(1) }],
    ];
    for (const [name, args] of writes) {
      const result = await call(ctx, name, args);
      expect(result.isError, name).toBe(true);
      expect(errText(result), name).toContain("named batch workspace");
    }
    expect(publishObject).not.toHaveBeenCalled();
    expect(deleteObject).not.toHaveBeenCalled();
    // Instance-door system tools are the pathless exception: config
    // (AI settings ride it) runs here for a super admin, and refuses
    // inside a named workspace instead.
    const configWrite = await call(ctx, "update_config", { config: { site: { name: "X" } } });
    expect(errText(configWrite)).not.toContain("named batch workspace");
    expect(errText(configWrite)).not.toContain("instance-wide system tool");
    // The instance/global read door stays open pathless.
    expect((await call(ctx, "list_content_objects", {})).isError).toBeFalsy();
    expect((await call(ctx, "get_content_object", { id: id(6) })).isError).toBeFalsy();
  });

  it("classification partition: read/own sets are real tools and disjoint from known writes", () => {
    const names = new Set(ALL_TOOLS.map((t) => t.name));
    for (const name of [...READ_ONLY_TOOLS, ...OWN_DATA_WRITE_TOOLS, ...INSTANCE_DOOR_TOOLS]) {
      expect(names.has(name), name).toBe(true);
    }
    for (const name of OWN_DATA_WRITE_TOOLS) expect(READ_ONLY_TOOLS.has(name)).toBe(false);
    for (const name of ["delete_content_object", "update_config", "stage_upload", "set_folder_icon",
      "create_exam", "create_invite", "grant_staff", "update_ticket", "curriculum_write",
      "bulk_delete_content_objects", "sync_draft_from_published"]) {
      expect(READ_ONLY_TOOLS.has(name), name).toBe(false);
      expect(OWN_DATA_WRITE_TOOLS.has(name), name).toBe(false);
    }
    expect(INSTANCE_DOOR_TOOLS.has("update_config")).toBe(true);
    expect(INSTANCE_DOOR_TOOLS.has("undo_publish_batch")).toBe(true);
  });
});

describe("named workspace confines a super admin", () => {
  const namedAdmin = () => {
    const made = makeCtx({
      scope: "admin", isInstance: true, actorBatches: null,
      publishPairs: null, authorPairs: null, publishBatches: null,
    });
    (made.ctx.env as any).WORKSPACE_EXPLICIT = true;
    (made.ctx.env as any).WORKSPACE_NAMED = true;
    return made;
  };

  it("by-id reads/writes outside the named batch answer not-found; lists carry the batch clause", async () => {
    const { ctx, captured, deleteObject } = namedAdmin();
    const read = await call(ctx, "get_content_object", { id: id(6) });
    expect(read.isError).toBe(true);
    expect(errText(read)).toContain("Content object not found");
    const del = await call(ctx, "delete_content_object", { id: id(6) });
    expect(del.isError).toBe(true);
    expect(deleteObject).not.toHaveBeenCalled();
    expect((await call(ctx, "get_content_object", { id: id(1) })).isError).toBeFalsy();
    captured.length = 0;
    await call(ctx, "list_content_objects", {});
    const shelf = captured.find((c) => /FROM content_objects/i.test(c.sql));
    expect(shelf!.args).toContain(B1);
    captured.length = 0;
    await call(ctx, "search_content", { query: "Pack" });
    const search = captured.find((c) => /title LIKE/i.test(c.sql));
    expect(search!.args).toContain(B1);
    captured.length = 0;
    await call(ctx, "get_instance_overview", {});
    const counts = captured.find((c) => /UNION ALL/i.test(c.sql));
    expect(counts!.args).toContain(B1);
  });
});

describe("semester-bound admin: raw/R2 surfaces need whole-batch publish", () => {
  it("curriculum/hotfix/copy/backfill/adopt/manifest/metadata refuse a semester pair", async () => {
    const { ctx } = makeCtx();
    (ctx.env as any).WORKSPACE_EXPLICIT = true;
    const raw: Array<[string, any]> = [
      ["curriculum_write", { tree: [] }],
      ["update_published_content", { key: "content-files/qbank/x/questions.json", body: "{}", expectedCurrentBody: "abc" }],
      ["patch_published_content", { key: "content-files/qbank/x/questions.json", ops: [], expectedCurrentBody: "abc" }],
      ["copy_prefix", { from: "content-files/qbank/a/", to: "content-files/qbank/b/" }],
      ["backfill_folder", { prefix: "content-files/qbank/a/" }],
      ["adopt_folder", { prefix: "content-files/qbank/a/" }],
      ["smart_update_manifest", { category: "qbank" }],
      ["regenerate_manifest_folder", { prefix: "content-files/qbank/a/" }],
      ["update_article_metadata", { path: "cardio/x.md", title: "X" }],
      ["set_review_weight", { key: "content-files/qbank/x/questions.json", weight: 1, expectedCurrentBody: "abc" }],
    ];
    for (const [name, args] of raw) {
      const result = await call(ctx, name, args);
      expect(result.isError, name).toBe(true);
      expect(errText(result), name).toContain("whole-batch");
    }
  });

  it("duplicate preserves the source semester slice", async () => {
    const made = makeCtx({ userId: "author-1" });
    (made.ctx.env as any).WORKSPACE_EXPLICIT = true;
    (made.ctx.env as any).CONTENT = { list: async () => ({ objects: [], truncated: false }) };
    const result = await call(made.ctx, "duplicate_content_object", { id: id(7) });
    expect(result.isError).toBeFalsy();
    const insert = made.captured.find((c) => /INSERT INTO content_objects/i.test(c.sql));
    expect(insert).toBeTruthy();
    expect(insert!.sql).toContain("semester_id");
    expect(insert!.args).toContain(S1);
    expect(insert!.args).toContain(B1);
  });
});

describe("workspace selection semantics at resolution", () => {
  const base: ReaderIdentity = {
    kind: "account", userId: "u1", memberships: [], grants: [],
    semesterHistory: [], semesterCohorts: {}, emailVerified: true,
  };

  it("multi-grant pathless is not explicit; naming one batch is", () => {
    const multi: ReaderIdentity = {
      ...base,
      grants: [
        { cohortId: B1, semesterId: null, role: "batch_admin" },
        { cohortId: "batch-62", semesterId: null, role: "batch_admin" },
      ],
    };
    const pathless = resolveCohortContext({ identity: multi, policy: DEFAULT_ACCESS_POLICY, staffWorkspace: true });
    expect(pathless.ok && pathless.workspaceExplicit).toBe(false);
    const write = resolveCohortContext({
      identity: multi, policy: DEFAULT_ACCESS_POLICY, staffWorkspace: true, requireExplicitWorkspace: true,
    });
    expect(write).toEqual({ ok: false, code: "workspace_required" });
    const named = resolveCohortContext({
      identity: multi, policy: DEFAULT_ACCESS_POLICY, staffWorkspace: true,
      requireExplicitWorkspace: true, requested: "batch-62",
    });
    expect(named.ok && named.cohortId).toBe("batch-62");
    expect(named.ok && named.workspaceNamed).toBe(true);
  });

  it("a global admin's home/active batch is not an explicit selection", () => {
    const global: ReaderIdentity = {
      ...base,
      grants: [{ cohortId: null, role: "instance_admin" }],
      memberships: [{ cohortId: B1, role: "student", isPrimary: true, semesterId: S1 }],
      activeCohortId: B1, semesterId: S1,
      semesterHistory: [S1], semesterCohorts: { [S1]: B1 },
    };
    const pathless = resolveCohortContext({ identity: global, policy: DEFAULT_ACCESS_POLICY, staffWorkspace: true });
    expect(pathless.ok && pathless.cohortId).toBe(B1);
    expect(pathless.ok && pathless.workspaceExplicit).toBe(false);
    expect(pathless.ok && pathless.workspaceNamed).toBe(false);
    const write = resolveCohortContext({
      identity: global, policy: DEFAULT_ACCESS_POLICY, staffWorkspace: true, requireExplicitWorkspace: true,
    });
    expect(write).toEqual({ ok: false, code: "workspace_required" });
  });

  it("a single grant batch pathless remains explicit (unambiguous)", () => {
    const single: ReaderIdentity = {
      ...base, grants: [{ cohortId: B1, semesterId: S1, role: "batch_admin" }],
    };
    const r = resolveCohortContext({
      identity: single, policy: DEFAULT_ACCESS_POLICY, staffWorkspace: true, requireExplicitWorkspace: true,
    });
    expect(r.ok && r.cohortId).toBe(B1);
    expect(r.ok && r.workspaceExplicit).toBe(true);
  });
});

describe("central workspace gate: batch, fail-closed, heal scoping", () => {
  it("a JSON-RPC batch containing a pathless write refuses whole, before any entry runs", async () => {
    const made = makeCtx({ scope: "admin", actorBatches: null, authorPairs: null, publishPairs: null });
    (made.ctx.env as any).WORKSPACE_EXPLICIT = false;
    const batch: any = await handleRpc(made.ctx, [
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_content_objects", arguments: {} } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "delete_content_object", arguments: { id: id(1), confirm: true } } },
    ]);
    const text = JSON.stringify(batch);
    expect(text).toContain("named batch workspace");
    expect(made.deleteObject).not.toHaveBeenCalled();
    // The read entry did not run either: no content_objects list query.
    expect(made.captured.some((c) => /FROM content_objects/i.test(c.sql))).toBe(false);
  });

  it("seam-bound env missing WORKSPACE_EXPLICIT fails closed for writes, reads still work", async () => {
    const made = makeCtx({ scope: "admin", actorBatches: null, authorPairs: null, publishPairs: null });
    (made.ctx.env as any).COHORT_DEFAULT = "";
    delete (made.ctx.env as any).WORKSPACE_EXPLICIT;
    const write = await call(made.ctx, "delete_content_object", { id: id(1), confirm: true });
    expect(write.isError).toBe(true);
    expect(errText(write)).toContain("named batch workspace");
    const read = await call(made.ctx, "list_content_objects", {});
    expect(read.isError).toBeFalsy();
  });

  it("hotfix heal does not sync or leak an owner from another batch", async () => {
    const made = makeCtx({ scope: "admin", actorBatches: null, authorPairs: null, publishPairs: null });
    (made.ctx.env as any).WORKSPACE_EXPLICIT = true;
    (made.ctx.env as any).WORKSPACE_NAMED = true;
    // Owner row lives in batch-62; the workspace is batch-61.
    const foreign = { ...obj(6, null, "published", "batch-62"), published_r2_key: "content-files/qbank/cardio/questions.json" };
    const db = made.ctx.env.DB as any;
    const origPrepare = db.prepare.bind(db);
    db.prepare = (sql: string) => {
      if (/published_r2_key/.test(sql) && /SELECT id, r2_key_base, cohort_id, semester_id/.test(sql)) {
        const stmt: any = { bind: () => ({ all: async () => ({ results: [foreign] }), first: async () => foreign }) };
        return stmt;
      }
      return origPrepare(sql);
    };
    const files = new Map<string, string>([["content-files/qbank/cardio/questions.json", "{\"live\":true}"]]);
    (made.ctx as any).r2Get = async (k: string) => files.get(k) ?? null;
    (made.ctx as any).r2Put = async (k: string, v: string) => { files.set(k, v); };
    const { createHash } = await import("node:crypto");
    const sha = createHash("sha1").update("{\"live\":true}").digest("hex");
    const result = await call(made.ctx, "update_published_content", {
      key: "content-files/qbank/cardio/questions.json",
      body: "{\"fixed\":true}",
      expectedCurrentBody: sha,
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.objectSynced).toBe(false);
    expect(JSON.stringify(result)).not.toContain(foreign.id);
  });
});
