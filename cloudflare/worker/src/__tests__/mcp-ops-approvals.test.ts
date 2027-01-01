/**
 * MCP completion (Eyad, 2026-12-29): ops tools mirror the panel,
 * tokens bind to cohort/semester/permission groups, and destructive/
 * publish actions park for human approval outside the agent.
 * Real D1 (vitest pool) so approval consume/replay/retarget and the
 * isolation negatives are proven against actual SQL, not stubs.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { handleRpc } from "../mcp/rpc";
import { findTool, type McpCtx } from "../mcp/tools";
import { ledgerFrom } from "../backfill-scope";
import { bindingAllowsTool, parseTokenPermissions, toolPermissionGroup } from "../mcp/token-binding";
import { approvalIdFrom, approveInDb } from "./mcp-approval-helper";
import { argsHash, createApproval, listApprovals } from "../mcp/approvals";

const db = () => env.DB as any;
const stored = new Map<string, string>();

function makeCtx(overrides: Partial<McpCtx> = {}): McpCtx {
  return {
    env: {
      DB: db(),
      CONTENT: {
        put: async (k: string, v: any) => void stored.set(k, String(v)),
        get: async (k: string) => (stored.has(k) ? { text: async () => stored.get(k)! } : null),
        delete: async (k: string) => void stored.delete(k),
        list: async ({ prefix }: any) => ({
          objects: [...stored.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })),
          truncated: false,
        }),
      },
      COHORT: "batch-a",
    } as any,
    userId: "admin-a", username: "admin-a", tokenId: "tok-a",
    scope: "content_admin", role: "student",
    cohortId: "batch-a", semesterId: null,
    actorBatches: ["batch-a"], publishBatches: ["batch-a"],
    publishPairs: [{ cohortId: "batch-a", semesterId: null }],
    authorPairs: [{ cohortId: "batch-a", semesterId: null }],
    isInstance: false, isGlobalAuthor: false,
    log: { info() {}, warn() {}, error() {} },
    audit: async () => {},
    r2Get: async (k: string) => stored.get(k) ?? null,
    r2GetBinary: async () => null,
    r2Put: async (k: string, v: any) => void stored.set(k, String(v)),
    r2Delete: async (k: string) => void stored.delete(k),
    r2List: async (prefix: string) => ({ keys: [...stored.keys()].filter((k) => k.startsWith(prefix)), truncated: false }),
    ledger: ledgerFrom({}),
    draftKey: (b: string) => `${b}/draft.json`,
    pendingKey: (b: string) => `${b}/pending.json`,
    publishedKey: (b: string) => `${b}/published.json`,
    validateContent: () => [],
    uuid: () => crypto.randomUUID(),
    ...overrides,
  } as McpCtx;
}

async function callRaw(ctx: McpCtx, name: string, args: any = {}) {
  const r: any = await handleRpc(ctx, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  // Dispatcher refusals (scope/binding) are JSON-RPC errors, not tool results.
  return r.result ?? { isError: true, content: [{ type: "text", text: String(r.error?.message ?? "refused") }] };
}
const text = (r: any) => String(r.content?.[0]?.text ?? "");

beforeAll(async () => {
  for (const t of ["mcp_approvals", "announcements", "push_events", "push_subscriptions", "user_cohorts",
    "staff_grants", "cohorts", "semesters", "users", "question_flags", "question_flag_settings"]) {
    await db().prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db().prepare("CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, role TEXT, cohort_id TEXT, semester_id TEXT)").run();
  await db().prepare("CREATE TABLE staff_grants (id TEXT PRIMARY KEY, user_id TEXT, cohort_id TEXT, semester_id TEXT, role TEXT, revoked_at INTEGER)").run();
  await db().prepare("CREATE TABLE cohorts (id TEXT PRIMARY KEY, label TEXT, kind TEXT, parent_id TEXT, listed INTEGER, guest_open INTEGER, starts_on TEXT, ends_on TEXT, sort_order INTEGER, status TEXT DEFAULT 'active', created_at INTEGER, updated_at INTEGER, created_by TEXT)").run();
  await db().prepare("CREATE TABLE semesters (id TEXT PRIMARY KEY, cohort_id TEXT, slug TEXT, label TEXT, status TEXT DEFAULT 'active', listed INTEGER DEFAULT 1, guest_open INTEGER DEFAULT 0, starts_on TEXT, ends_on TEXT, sort_order INTEGER DEFAULT 0)").run();
  await db().prepare(`CREATE TABLE announcements (id TEXT PRIMARY KEY, cohort_id TEXT, semester_id TEXT, title TEXT, body_md TEXT,
    level TEXT, status TEXT, pinned INTEGER, publish_at INTEGER, expires_at INTEGER, created_by TEXT, created_at INTEGER, updated_at INTEGER)`).run();
  await db().prepare("CREATE TABLE push_events (event_key TEXT PRIMARY KEY, kind TEXT, title TEXT, body TEXT, navigate TEXT, cohort_id TEXT, semester_id TEXT, created_at INTEGER, sent_at INTEGER)").run();
  await db().prepare("CREATE TABLE push_subscriptions (id TEXT PRIMARY KEY, user_id TEXT, endpoint TEXT)").run();
  await db().prepare("CREATE TABLE user_cohorts (user_id TEXT, cohort_id TEXT, semester_id TEXT, left_at INTEGER)").run();

  await db().prepare("INSERT INTO users VALUES ('admin-a','admin-a','student','batch-a',NULL),('admin-b','admin-b','student','batch-b',NULL),('root','root','admin','batch-a',NULL)").run();
  await db().prepare("INSERT INTO staff_grants VALUES ('g1','admin-a','batch-a',NULL,'batch_admin',NULL),('g2','admin-b','batch-b',NULL,'batch_admin',NULL)").run();
  await db().prepare("INSERT INTO cohorts (id,label,kind,listed,guest_open,sort_order,created_at,updated_at) VALUES ('batch-a','Batch A','batch',1,0,1,1,1),('batch-b','Batch B','batch',1,0,2,1,1)").run();
  await db().prepare("INSERT INTO semesters (id,cohort_id,slug,label) VALUES ('batch-a-s1','batch-a','s1','S1'),('batch-b-s1','batch-b','s1','S1')").run();
  await db().prepare(`INSERT INTO announcements VALUES
    ('ann-a','batch-a',NULL,'A notice','body','info','draft',0,NULL,NULL,'admin-a',1,1),
    ('ann-b','batch-b',NULL,'B secret','body','info','published',0,NULL,NULL,'admin-b',1,1)`).run();
});

describe("token binding groups", () => {
  it("maps tools to groups and refuses unknown permissions", () => {
    expect(toolPermissionGroup("send_push")).toBe("push");
    expect(toolPermissionGroup("list_announcements")).toBe("announcements");
    expect(toolPermissionGroup("delete_bank_question")).toBe("banks");
    expect(toolPermissionGroup("create_cohort")).toBe("cohorts");
    expect(parseTokenPermissions(["push", "bogus"]).ok).toBe(false);
    expect(parseTokenPermissions([]).ok).toBe(false);
    expect(bindingAllowsTool({ cohortId: "batch-a", semesterId: null, permissions: ["push"] }, "send_push")).toBe(true);
    expect(bindingAllowsTool({ cohortId: "batch-a", semesterId: null, permissions: ["push"] }, "delete_content_object")).toBe(false);
  });

  it("sensitive tools never fall through to the content/read defaults", () => {
    // Regression (security audit 2026-12-29): these names matched no
    // group pattern, so a content-only bound token could appoint
    // staff, score exams and answer support tickets, and a read-only
    // token could read ticket reporter data.
    expect(toolPermissionGroup("grant_staff")).toBe("cohorts");
    expect(toolPermissionGroup("revoke_staff_grant")).toBe("cohorts");
    expect(toolPermissionGroup("list_staff_grants")).toBe("cohorts");
    expect(toolPermissionGroup("grade_attempt")).toBe("exams");
    expect(toolPermissionGroup("import_grades")).toBe("exams");
    expect(toolPermissionGroup("list_tickets")).toBe("people");
    expect(toolPermissionGroup("get_ticket")).toBe("people");
    expect(toolPermissionGroup("update_ticket")).toBe("people");
    const contentOnly = { cohortId: "batch-a", semesterId: null, permissions: ["content" as const] };
    for (const tool of ["grant_staff", "grade_attempt", "import_grades", "update_ticket"]) {
      expect(bindingAllowsTool(contentOnly, tool)).toBe(false);
    }
    const readOnly = { cohortId: "batch-a", semesterId: null, permissions: ["read" as const] };
    for (const tool of ["list_tickets", "get_ticket", "grant_staff"]) {
      expect(bindingAllowsTool(readOnly, tool)).toBe(false);
    }
    // The owning groups still reach them.
    expect(bindingAllowsTool({ cohortId: "batch-a", semesterId: null, permissions: ["cohorts"] }, "grant_staff")).toBe(true);
    expect(bindingAllowsTool({ cohortId: "batch-a", semesterId: null, permissions: ["exams"] }, "grade_attempt")).toBe(true);
    expect(bindingAllowsTool({ cohortId: "batch-a", semesterId: null, permissions: ["people"] }, "update_ticket")).toBe(true);
  });

  it("a content-bound token cannot call grant_staff through the dispatcher", async () => {
    const ctx = makeCtx({ binding: { cohortId: "batch-a", semesterId: null, permissions: ["content", "read"] } });
    const list: any = await handleRpc(ctx, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    const names = list.result.tools.map((t: any) => t.name);
    expect(names).not.toContain("grant_staff");
    expect(names).not.toContain("grade_attempt");
    expect(names).not.toContain("list_tickets");
    const refused = await callRaw(ctx, "grant_staff", { userId: "admin-b", role: "batch_admin", cohortId: "batch-a" });
    expect(refused.isError).toBe(true);
    const grants = await db().prepare("SELECT COUNT(*) AS n FROM staff_grants WHERE user_id = 'admin-b' AND cohort_id = 'batch-a'").first();
    expect(grants.n).toBe(0);
  });

  it("a push-only bound token does not list content tools and cannot call them", async () => {
    const ctx = makeCtx({ binding: { cohortId: "batch-a", semesterId: null, permissions: ["push", "read"] } });
    const list: any = await handleRpc(ctx, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    const names = list.result.tools.map((t: any) => t.name);
    expect(names).toContain("send_push");
    expect(names).not.toContain("delete_content_object");
    expect(names).not.toContain("create_announcement");
    const refused = await callRaw(ctx, "create_announcement", { cohortId: "batch-a", title: "x", bodyMd: "y" });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toMatch(/different token scope|not permitted/);
  });

  it("a batch-bound token cannot act in another batch, even for its owner", async () => {
    const ctx = makeCtx({ binding: { cohortId: "batch-a", semesterId: null, permissions: null } });
    const r = await callRaw(ctx, "create_announcement", { cohortId: "batch-b", title: "x", bodyMd: "y" });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("bound to batch batch-a");
  });
});

describe("announcements isolation + approval", () => {
  it("lists only own batch; other batch's announcement answers not found", async () => {
    const ctx = makeCtx();
    const list = await callRaw(ctx, "list_announcements", {});
    expect(list.structuredContent.announcements.map((a: any) => a.id)).toEqual(["ann-a"]);
    const del = await callRaw(ctx, "delete_announcement", { id: "ann-b" });
    expect(del.isError).toBe(true);
    expect(text(del)).toContain("not found");
    expect(text(del)).not.toContain("B secret");
  });

  it("draft create is free; publish parks, approve+recall publishes, replay refuses", async () => {
    const ctx = makeCtx();
    const draft = await callRaw(ctx, "create_announcement", { cohortId: "batch-a", title: "Exam", bodyMd: "Room 4" });
    expect(draft.structuredContent.status).toBe("draft");
    const id = draft.structuredContent.id;

    const parked = await callRaw(ctx, "update_announcement", { id, status: "published" });
    expect(parked.isError).toBe(true);
    expect(text(parked)).toContain("HUMAN APPROVAL REQUIRED");
    const approvalId = approvalIdFrom(text(parked))!;
    expect(approvalId).toBeTruthy();
    // Still draft, and re-calling while pending refuses.
    const pending = await callRaw(ctx, "update_announcement", { id, status: "published", approvalId });
    expect(text(pending)).toContain("still pending");
    let row = await db().prepare("SELECT status FROM announcements WHERE id = ?").bind(id).first();
    expect(row.status).toBe("draft");

    await approveInDb(db(), approvalId);
    // Retargeted args refuse even with a real approval.
    const retarget = await callRaw(ctx, "update_announcement", { id, status: "published", title: "Changed", approvalId });
    expect(retarget.isError).toBe(true);
    expect(text(retarget)).toContain("cannot authorize");

    const done = await callRaw(ctx, "update_announcement", { id, status: "published", approvalId });
    expect(done.structuredContent.status).toBe("published");
    // Replay: consumed approval authorizes nothing twice.
    const replay = await callRaw(ctx, "update_announcement", { id, status: "published", approvalId });
    expect(replay.isError).toBe(true);
    row = await db().prepare("SELECT status FROM announcements WHERE id = ?").bind(id).first();
    expect(row.status).toBe("published");
  });

  it("another token cannot spend the approval; rejection refuses", async () => {
    const ctx = makeCtx();
    const parked = await callRaw(ctx, "delete_announcement", { id: "ann-a" });
    const approvalId = approvalIdFrom(text(parked))!;
    await approveInDb(db(), approvalId);
    const other = makeCtx({ tokenId: "tok-other" });
    const stolen = await callRaw(other, "delete_announcement", { id: "ann-a", approvalId });
    expect(stolen.isError).toBe(true);
    expect(await db().prepare("SELECT id FROM announcements WHERE id = 'ann-a'").first()).toBeTruthy();

    const parked2 = await callRaw(ctx, "delete_announcement", { id: "ann-a" });
    const id2 = approvalIdFrom(text(parked2))!;
    await db().prepare("UPDATE mcp_approvals SET status = 'rejected' WHERE id = ?").bind(id2).run();
    const rejected = await callRaw(ctx, "delete_announcement", { id: "ann-a", approvalId: id2 });
    expect(rejected.isError).toBe(true);
    expect(text(rejected)).toContain("cannot authorize");
  });
});

describe("push, flags, social, cohort creation", () => {
  it("send_push parks for approval, then queues only for own batch", async () => {
    const ctx = makeCtx();
    const parked = await callRaw(ctx, "send_push", { cohortId: "batch-a", title: "Hi", body: "Exam tomorrow" });
    expect(text(parked)).toContain("HUMAN APPROVAL REQUIRED");
    const approvalId = approvalIdFrom(text(parked))!;
    await approveInDb(db(), approvalId);
    const done = await callRaw(ctx, "send_push", { cohortId: "batch-a", title: "Hi", body: "Exam tomorrow", approvalId });
    expect(done.structuredContent.queued).toBe(true);
    const cross = await callRaw(ctx, "send_push", { cohortId: "batch-b", title: "Hi", body: "x" });
    expect(cross.isError).toBe(true);
  });

  it("an approval parked in one named workspace cannot be spent in another", async () => {
    // Regression (overnight security round 2026-12-30): send_push and
    // create_announcement default cohortId to the NAMED workspace, so
    // the cohort is not in the hashed args. The approval row recorded
    // batch-a (and the human approved a summary naming batch-a), but
    // consumeApproval never compared the stored slice, so re-calling
    // the same args inside batch-b's workspace queued the push there —
    // a batch the approver may not even manage.
    const inWorkspace = (cohortId: string) => {
      const base = makeCtx({
        userId: "root", username: "root", tokenId: "tok-root-ws", scope: "admin", role: "admin",
        actorBatches: null, publishBatches: null, publishPairs: null, authorPairs: null, isInstance: true,
      });
      return { ...base, env: { ...base.env, COHORT: cohortId, WORKSPACE_NAMED: true, WORKSPACE_EXPLICIT: true } } as McpCtx;
    };
    const args = { title: "WS bound", body: "Exam tomorrow" };
    const parked = await callRaw(inWorkspace("batch-a"), "send_push", args);
    expect(text(parked)).toContain("HUMAN APPROVAL REQUIRED");
    expect(text(parked)).toContain("batch-a");
    const approvalId = approvalIdFrom(text(parked))!;
    await approveInDb(db(), approvalId);

    const cross = await callRaw(inWorkspace("batch-b"), "send_push", { ...args, approvalId });
    expect(cross.isError).toBe(true);
    const leaked = await db().prepare(
      "SELECT COUNT(*) AS n FROM push_events WHERE cohort_id = 'batch-b' AND title = 'WS bound'",
    ).first();
    expect(leaked.n).toBe(0);

    // The refused cross-workspace attempt must not burn the approval:
    // re-calling in the approved workspace still lands.
    const done = await callRaw(inWorkspace("batch-a"), "send_push", { ...args, approvalId });
    expect(done.structuredContent.queued).toBe(true);
    expect(done.structuredContent.cohortId).toBe("batch-a");
  });

  it("the stored approval summary is the whole damage report, not a 500-char slice", async () => {
    // A bulk delete of 20 packs lists every target; slicing at 500
    // chars hid most of them from the human approving the deletion.
    const lines = Array.from({ length: 20 }, (_, i) => `• "Pack number ${i} with a reasonably long title" (quiz, status: published)`);
    const summary = `20 item(s):\n${lines.join("\n")}`;
    expect(summary.length).toBeGreaterThan(500);
    const approval = await createApproval(db(), {
      tokenId: "tok-a", userId: "admin-a", tool: "bulk_delete_content_objects",
      args: { ids: ["x"] }, summary, cohortId: "batch-a", semesterId: null,
    });
    const listed = await listApprovals(db(), { status: "pending", pairs: [{ cohortId: "batch-a", semesterId: null }] });
    const row = listed.find((a) => a.id === approval.id)!;
    expect(row.summary).toBe(summary);
  });

  it("identical approval requests dedupe and pending approvals per token are capped", async () => {
    // A token may call 240/min: without dedupe + a pending cap it can
    // bury the human's approval list (and D1) under parked rows.
    const base = {
      tokenId: "tok-flood", userId: "admin-a", tool: "delete_announcement",
      summary: "Delete announcement", cohortId: "batch-a", semesterId: null,
    };
    const first = await createApproval(db(), { ...base, args: { id: "ann-flood-0" } });
    const again = await createApproval(db(), { ...base, args: { id: "ann-flood-0" } });
    expect(again.id).toBe(first.id);
    for (let i = 1; i < 20; i += 1) {
      await createApproval(db(), { ...base, args: { id: `ann-flood-${i}` } });
    }
    await expect(createApproval(db(), { ...base, args: { id: "ann-flood-20" } }))
      .rejects.toThrow(/pending approval limit/i);
    // The identical request still resolves to its parked row at the cap.
    const atCap = await createApproval(db(), { ...base, args: { id: "ann-flood-0" } });
    expect(atCap.id).toBe(first.id);
    const rows = await db().prepare(
      "SELECT COUNT(*) AS n FROM mcp_approvals WHERE token_id = 'tok-flood' AND status = 'pending'",
    ).first();
    expect(Number(rows.n)).toBe(20);
  });

  it("question flags list is scoped; settings update is instance-door only", async () => {
    const ctx = makeCtx();
    const list = await callRaw(ctx, "list_question_flags", {});
    expect(list.isError).toBeFalsy();
    expect(Array.isArray(list.structuredContent.flags)).toBe(true);
    const settings = await callRaw(ctx, "update_question_flag_settings", { enabled: false });
    expect(settings.isError).toBe(true);
  });

  it("social cards stay in their batch; delete parks", async () => {
    const ctx = makeCtx();
    const created = await callRaw(ctx, "create_social_card", { cohortId: "batch-a", template: "square", headline: "Cardio" });
    expect(created.structuredContent.ok).toBe(true);
    const id = created.structuredContent.card.id;
    const list = await callRaw(ctx, "list_social_cards", { cohortId: "batch-a" });
    expect(list.structuredContent.cards.map((c: any) => c.id)).toContain(id);
    const crossList = await callRaw(ctx, "list_social_cards", { cohortId: "batch-b" });
    expect(crossList.isError).toBe(true);
    const parked = await callRaw(ctx, "delete_social_card", { cohortId: "batch-a", id });
    expect(text(parked)).toContain("HUMAN APPROVAL REQUIRED");
  });

  it("create_cohort refuses a batch admin and a bound token; instance admin succeeds", async () => {
    const batchAdmin = makeCtx({ scope: "admin" });
    const refused = await callRaw(batchAdmin, "create_cohort", { id: "batch-c", label: "Batch C" });
    expect(refused.isError).toBe(true);

    const root = makeCtx({
      userId: "root", username: "root", tokenId: "tok-root", scope: "admin", role: "admin",
      actorBatches: null, publishBatches: null, publishPairs: null, authorPairs: null, isInstance: true,
    });
    const bound = { ...root, binding: { cohortId: "batch-a", semesterId: null, permissions: null } } as McpCtx;
    expect((await callRaw(bound, "create_cohort", { id: "batch-c", label: "Batch C" })).isError).toBe(true);
    const done = await callRaw(root, "create_cohort", { id: "batch-c", label: "Batch C" });
    expect(done.structuredContent.ok).toBe(true);
    expect(done.structuredContent.cohort.id).toBe("batch-c");
  });

  it("ops tools are registered with approvalId where destructive/publish", () => {
    for (const name of ["list_announcements", "create_announcement", "send_push", "list_question_flags",
      "list_question_banks", "create_social_card", "create_cohort", "list_mcp_approvals"]) {
      expect(findTool(name), name).toBeTruthy();
    }
    for (const name of ["delete_announcement", "send_push", "delete_bank_question", "delete_social_card", "publish_content"]) {
      expect(findTool(name)!.inputSchema.properties.approvalId, name).toBeTruthy();
    }
  });

  it("approval hash strips gate keys only at the top level, never nested", async () => {
    // update_config hashes a whole nested config document: stripping
    // confirm/approvalId/continueToken at every depth let a nested
    // value change after the human approved a different one.
    const base = { config: { worker: { confirm: "a", approvalId: "x", continueToken: "y" } } };
    const changed = { config: { worker: { confirm: "b", approvalId: "x", continueToken: "y" } } };
    expect(await argsHash("update_config", base)).not.toBe(await argsHash("update_config", changed));
    const inArray = { items: [{ confirm: true }] };
    const inArrayChanged = { items: [{ confirm: false }] };
    expect(await argsHash("bulk", inArray)).not.toBe(await argsHash("bulk", inArrayChanged));
    // The gate keys themselves still do not change the hash: the
    // re-call adds approvalId (and legacy confirm) to the same args.
    expect(await argsHash("update_config", base)).toBe(
      await argsHash("update_config", { ...base, approvalId: "id-1", confirm: true, continueToken: "t" }),
    );
  });

  it("expired approvals leave the pending list and read as expired", async () => {
    const approval = await createApproval(db(), {
      tokenId: "tok-expiry", userId: "admin-a", tool: "delete_announcement",
      args: { id: "ann-expiry" }, summary: "Delete announcement",
      cohortId: "batch-a", semesterId: null,
    });
    await db().prepare("UPDATE mcp_approvals SET expires_at = ? WHERE id = ?")
      .bind(Date.now() - 1000, approval.id).run();
    // The human's pending list must not offer a decision the decide
    // door will refuse as expired, and the full list names it expired.
    const pending = await listApprovals(db(), { status: "pending", pairs: [{ cohortId: "batch-a", semesterId: null }] });
    expect(pending.find((a) => a.id === approval.id)).toBeUndefined();
    const all = await listApprovals(db(), { pairs: [{ cohortId: "batch-a", semesterId: null }] });
    expect(all.find((a) => a.id === approval.id)?.status).toBe("expired");
  });

  it("settled approvals older than 30 days are pruned on the next request", async () => {
    const seed = await createApproval(db(), {
      tokenId: "tok-prune", userId: "admin-a", tool: "delete_announcement",
      args: { id: "ann-prune-seed" }, summary: "Delete announcement",
      cohortId: "batch-a", semesterId: null,
    });
    const old = Date.now() - 31 * 24 * 60 * 60 * 1000;
    const rows: [string, string, number, number][] = [
      ["ap-old-consumed", "consumed", old, old + 1000],
      ["ap-old-expired", "pending", old, old + 1000],
      ["ap-new-consumed", "consumed", Date.now(), Date.now() + 1000],
      ["ap-old-live", "pending", old, Date.now() + 60_000],
    ];
    for (const [id, status, created, expires] of rows) {
      await db().prepare(
        `INSERT INTO mcp_approvals (id, token_id, user_id, tool, args_hash, summary, cohort_id, semester_id, status, created_at, expires_at)
         VALUES (?, 'tok-prune', 'admin-a', 'delete_announcement', ?, 's', 'batch-a', NULL, ?, ?, ?)`,
      ).bind(id, `hash-${id}`, status, created, expires).run();
    }
    await createApproval(db(), {
      tokenId: "tok-prune", userId: "admin-a", tool: "delete_announcement",
      args: { id: "ann-prune-next" }, summary: "Delete announcement",
      cohortId: "batch-a", semesterId: null,
    });
    const left = await db().prepare(
      "SELECT id FROM mcp_approvals WHERE id LIKE 'ap-%' ORDER BY id",
    ).all();
    expect((left.results as any[]).map((r) => r.id)).toEqual(["ap-new-consumed", "ap-old-live"]);
    expect(seed.id).toBeTruthy();
  });
});
