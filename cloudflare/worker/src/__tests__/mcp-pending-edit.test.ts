import { describe, it, expect } from "vitest";
import { handleRpc } from "../mcp/rpc";
import { type McpCtx } from "../mcp/tools";
import { ledgerFrom } from "../backfill-scope";

// Authors may edit their own submission while it is under review. The whole
// slice is the snapshot: the pending copy a reviewer approves must always be
// what the author believes they submitted. These tests are about that and
// nothing else.

const OBJ = { id: "11111111-1111-4111-8111-111111111111", r2_key_base: "content/quiz/obj1", content_type: "quiz", title: "Cardio", language: "en", status: "pending", created_by: "user-1", updated_at: 1730000000000 };
const PACK = JSON.stringify({ title: "Cardio", questions: [{ id: "q1", question: "2+2?", options: ["3", "4"], correct: 1 }] }, null, 2);

function makeCtx(opts: { obj?: any; draft?: string; pending?: string; changes?: number; scope?: "admin" | "content_admin"; failPendingWrite?: boolean; failDraftWrite?: boolean; failRestore?: boolean } = {}) {
  const stored = new Map<string, string>();
  const obj = opts.obj ?? OBJ;
  if (opts.draft !== undefined) stored.set(`${obj.r2_key_base}/draft.json`, opts.draft);
  if (opts.pending !== undefined) stored.set(`${obj.r2_key_base}/pending.json`, opts.pending);
  const stmt = (sql: string) => ({
    first: async () => (sql.includes("SELECT updated_at") ? { updated_at: obj.updated_at } : obj),
    all: async () => ({ results: [] }),
    run: async () => ({ meta: { changes: opts.changes ?? 1 } }),
  });
  const db = { prepare: (sql: string) => { const s: any = stmt(sql); s.bind = () => stmt(sql); return s; } } as any;
  const audits: any[] = [];
  let pendingWrites = 0;
  const ctx = {
    env: { DB: db, CONTENT: { get: async (k: string) => (stored.has(k) ? { text: async () => stored.get(k)! } : null), put: async () => {}, delete: async () => {}, list: async () => ({ objects: [], truncated: false }) } },
    userId: "user-1",
    username: "author",
    tokenId: "tok",
    scope: opts.scope ?? "content_admin",
    log: { info() {}, warn() {}, error() {} },
    audit: async (action: string, target: string | null, detail: any) => void audits.push({ action, target, detail }),
    r2Get: async (k: string) => stored.get(k) ?? null,
    r2GetBinary: async () => null,
    r2Put: async (k: string, v: any) => {
      if (opts.failPendingWrite && k.endsWith("/pending.json")) throw new Error("R2 put failed");
      if (opts.failDraftWrite && k.endsWith("/draft.json")) throw new Error("R2 put failed");
      // The restore path writes the candidate a second time; this makes only
      // that second write fail, so the message has to be honest about it.
      if (k.endsWith("/pending.json")) {
        pendingWrites += 1;
        if (opts.failRestore && pendingWrites > 1) throw new Error("R2 put failed");
      }
      stored.set(k, typeof v === "string" ? v : new TextDecoder().decode(v));
    },
    r2Delete: async (k: string) => void stored.delete(k),
    ledger: ledgerFrom({}),
    draftKey: (b: string) => `${b}/draft.json`,
    pendingKey: (b: string) => `${b}/pending.json`,
    publishedKey: (b: string) => `${b}/published.json`,
    validateContent: () => [],
    uuid: () => "u",
  } as unknown as McpCtx;
  return { ctx, stored, audits };
}

async function call(ctx: McpCtx, name: string, args: any) {
  const r: any = await handleRpc(ctx, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  return r.result;
}

const NEW_BODY = JSON.stringify({ title: "Cardio", questions: [{ id: "q1", question: "2+2?", options: ["3", "4", "5"], correct: 1 }] }, null, 2);

describe("editing a submission that is under review", () => {
  it("moves the draft and the candidate together, and says it happened during review", async () => {
    const { ctx, stored, audits } = makeCtx({ draft: PACK, pending: PACK });
    const r = await call(ctx, "update_draft_body", { id: OBJ.id, body: NEW_BODY, expectedUpdatedAt: OBJ.updated_at });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent.duringReview).toBe(true);
    expect(stored.get(`${OBJ.r2_key_base}/draft.json`)).toBe(NEW_BODY);
    expect(stored.get(`${OBJ.r2_key_base}/pending.json`)).toBe(NEW_BODY);
    expect(audits.find((a) => a.action === "mcp_update_draft")?.detail).toMatchObject({ duringReview: true });
  });

  it("never leaves the reviewer looking at a candidate that differs from the draft", async () => {
    // The mid-review case: a submission was made, then the author fixed a typo.
    const { ctx, stored } = makeCtx({ draft: PACK, pending: PACK });
    await call(ctx, "update_draft_body", { id: OBJ.id, body: NEW_BODY, expectedUpdatedAt: OBJ.updated_at });
    expect(stored.get(`${OBJ.r2_key_base}/pending.json`)).toBe(stored.get(`${OBJ.r2_key_base}/draft.json`));
  });

  it("creates the candidate when a pending pack has none, rather than diverging", async () => {
    const { ctx, stored } = makeCtx({ draft: PACK });
    const r = await call(ctx, "update_draft_body", { id: OBJ.id, body: NEW_BODY, expectedUpdatedAt: OBJ.updated_at });
    expect(r.isError).toBeUndefined();
    expect(stored.get(`${OBJ.r2_key_base}/pending.json`)).toBe(NEW_BODY);
  });

  it("refuses a stale edit and moves neither file", async () => {
    const { ctx, stored } = makeCtx({ draft: PACK, pending: PACK, changes: 0 });
    const r = await call(ctx, "update_draft_body", { id: OBJ.id, body: NEW_BODY, expectedUpdatedAt: 1729999999999 });
    expect(r.isError).toBe(true);
    expect(String(r.content[0].text)).toContain("changed since you read it");
    expect(stored.get(`${OBJ.r2_key_base}/draft.json`)).toBe(PACK);
    expect(stored.get(`${OBJ.r2_key_base}/pending.json`)).toBe(PACK);
  });

  it("writes the candidate FIRST, so a candidate failure leaves nothing moved", async () => {
    const { ctx, stored } = makeCtx({ draft: PACK, pending: PACK, failPendingWrite: true });
    const r = await call(ctx, "update_draft_body", { id: OBJ.id, body: NEW_BODY, expectedUpdatedAt: OBJ.updated_at });
    expect(r.isError).toBe(true);
    expect(String(r.content[0].text)).toContain("Nothing was changed");
    // Neither file moved: the draft is exactly what the author had.
    expect(stored.get(`${OBJ.r2_key_base}/draft.json`)).toBe(PACK);
    expect(stored.get(`${OBJ.r2_key_base}/pending.json`)).toBe(PACK);
  });

  it("restores the candidate when the draft write fails, so the reviewer sees what was saved", async () => {
    const { ctx, stored } = makeCtx({ draft: PACK, pending: PACK, failDraftWrite: true });
    const r = await call(ctx, "update_draft_body", { id: OBJ.id, body: NEW_BODY, expectedUpdatedAt: OBJ.updated_at });
    expect(r.isError).toBe(true);
    expect(String(r.content[0].text)).toContain("Nothing was changed");
    expect(stored.get(`${OBJ.r2_key_base}/draft.json`)).toBe(PACK);
    // The candidate was written then rolled back to its previous bytes.
    expect(stored.get(`${OBJ.r2_key_base}/pending.json`)).toBe(PACK);
  });

  it("still refuses another author's pending pack", async () => {
    const { ctx, stored } = makeCtx({ obj: { ...OBJ, created_by: "someone-else" }, draft: PACK, pending: PACK });
    const r = await call(ctx, "update_draft_body", { id: OBJ.id, body: NEW_BODY, expectedUpdatedAt: OBJ.updated_at });
    expect(r.isError).toBe(true);
    expect(String(r.content[0].text)).toContain("Content object not found");
    expect(stored.get(`${OBJ.r2_key_base}/pending.json`)).toBe(PACK);
  });

  it("lets an admin edit someone else's pending pack and keeps the candidate in step", async () => {
    const { ctx, stored } = makeCtx({ obj: { ...OBJ, created_by: "someone-else" }, draft: PACK, pending: PACK, scope: "admin" });
    const r = await call(ctx, "update_draft_body", { id: OBJ.id, body: NEW_BODY, expectedUpdatedAt: OBJ.updated_at });
    expect(r.isError).toBeUndefined();
    expect(stored.get(`${OBJ.r2_key_base}/pending.json`)).toBe(NEW_BODY);
  });

  it("leaves a non-pending pack's draft alone in the candidate slot", async () => {
    const { ctx, stored } = makeCtx({ obj: { ...OBJ, status: "draft" }, draft: PACK });
    const r = await call(ctx, "update_draft_body", { id: OBJ.id, body: NEW_BODY, expectedUpdatedAt: OBJ.updated_at });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent.duringReview).toBe(false);
    expect(stored.has(`${OBJ.r2_key_base}/pending.json`)).toBe(false);
  });
});

describe("when the restore itself fails", () => {
  it("does not claim the candidate was restored", async () => {
    const { ctx, stored } = makeCtx({ draft: PACK, pending: PACK, failDraftWrite: true, failRestore: true });
    const r = await call(ctx, "update_draft_body", { id: OBJ.id, body: NEW_BODY, expectedUpdatedAt: OBJ.updated_at });
    expect(r.isError).toBe(true);
    const msg = String(r.content[0].text);
    expect(msg).toContain("could not be restored");
    expect(msg).not.toContain("Nothing was changed");
    expect(stored.get(`${OBJ.r2_key_base}/draft.json`)).toBe(PACK);
  });

  it("deletes the candidate it created when the pack had none and the draft write fails", async () => {
    const { ctx, stored } = makeCtx({ draft: PACK, failDraftWrite: true });
    const r = await call(ctx, "update_draft_body", { id: OBJ.id, body: NEW_BODY, expectedUpdatedAt: OBJ.updated_at });
    expect(r.isError).toBe(true);
    // The candidate was created by this call and then removed again.
    expect(stored.has(`${OBJ.r2_key_base}/pending.json`)).toBe(false);
    expect(stored.get(`${OBJ.r2_key_base}/draft.json`)).toBe(PACK);
  });
});
