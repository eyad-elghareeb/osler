import { describe, it, expect } from "vitest";
import { handleRpc } from "../mcp/rpc";
import type { McpCtx } from "../mcp/tools";
import { ledgerFrom } from "../backfill-scope";

// Round 114: the MCP decide_access_request door must claim the request it
// decides, like the HTTP door already does. Both doors read the pending
// row, then UPDATE ... WHERE status = 'pending' — but the MCP door never
// looked at how many rows that update changed. A decision landing between
// the read and the update (another admin denying, or approving first)
// made the claim touch zero rows while the tool still answered ok: a deny
// reported success over an approval, and an approve returned a working
// single-use invite code for a request that had just been denied — or a
// second code beside the first approver's. The tool's own description
// promises a retried call reports the conflict instead of minting again.

function makeCtx(opts: { raceOn?: "insert" | "deny-update"; raceStatus?: string } = {}) {
  const request = { id: "r1", email: "a@b.c", cohort_id: "default", status: "pending", invite_id: null as string | null };
  const invites = new Map<string, { id: string; uses: number }>();
  const audits: string[] = [];
  let raced = false;
  const race = () => {
    if (raced) return;
    raced = true;
    request.status = opts.raceStatus ?? "denied";
  };

  const statement = (sql: string, args: unknown[]) => ({
    first: async () => {
      if (/SELECT role FROM users/i.test(sql)) return { role: "admin" };
      if (/FROM access_requests WHERE id = \? AND status = 'pending'/i.test(sql)) {
        return request.id === args[0] && request.status === "pending" ? { ...request } : null;
      }
      return null;
    },
    all: async () => ({ results: [] }),
    run: async () => {
      if (/INSERT INTO invites/i.test(sql)) {
        invites.set(String(args[0]), { id: String(args[0]), uses: 0 });
        // The other admin's decision lands after our read, while the
        // invite is being minted — before the claim update below.
        if (opts.raceOn === "insert") race();
        return { meta: { changes: 1 } };
      }
      if (/UPDATE access_requests SET status = 'denied'/i.test(sql)) {
        if (opts.raceOn === "deny-update") race();
        if (request.status !== "pending") return { meta: { changes: 0 } };
        request.status = "denied";
        return { meta: { changes: 1 } };
      }
      if (/UPDATE access_requests SET status = 'approved'/i.test(sql)) {
        if (request.status !== "pending") return { meta: { changes: 0 } };
        request.status = "approved";
        request.invite_id = String(args[2]);
        return { meta: { changes: 1 } };
      }
      if (/DELETE FROM invites WHERE id = \? AND uses = 0/i.test(sql)) {
        const invite = invites.get(String(args[0]));
        if (!invite || invite.uses !== 0) return { meta: { changes: 0 } };
        invites.delete(invite.id);
        return { meta: { changes: 1 } };
      }
      return { meta: { changes: 1 } };
    },
  });
  const db = {
    prepare: (sql: string) => {
      const stmt: any = statement(sql, []);
      stmt.bind = (...args: unknown[]) => statement(sql, args);
      return stmt;
    },
    batch: async (stmts: Array<{ run: () => Promise<unknown> }>) => {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
  } as unknown as McpCtx["env"]["DB"];
  const ctx = {
    env: { DB: db, CONTENT: { head: async () => null, get: async () => null, put: async () => {}, delete: async () => {}, list: async () => ({ objects: [], truncated: false }) } } as unknown as McpCtx["env"],
    userId: "user-admin", username: "admin", tokenId: "tok", scope: "admin", role: "admin",
    log: { info() {}, warn() {}, error() {} },
    audit: async (action: string) => void audits.push(action),
    r2Get: async () => null, r2GetBinary: async () => null,
    r2Put: async () => {}, r2Delete: async () => {},
    r2List: async () => ({ keys: [], truncated: false }),
    ledger: ledgerFrom({}),
    draftKey: (b: string) => `${b}/draft.json`,
    pendingKey: (b: string) => `${b}/pending.json`,
    publishedKey: (b: string) => `${b}/published.json`,
    validateContent: () => [],
    regenerateManifestScope: async () => ({ manifest: {}, partial: false, staleCategories: [] }),
    uuid: () => "invite-minted",
  } as unknown as McpCtx;
  return { ctx, request, invites, audits };
}

async function call(ctx: McpCtx, args: any) {
  const r: any = await handleRpc(ctx, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "decide_access_request", arguments: args } });
  return r.result;
}
async function callError(ctx: McpCtx, args: any) {
  const result = await call(ctx, args);
  expect(result.isError).toBe(true);
  return String(result.content?.[0]?.text ?? "");
}

describe("decide_access_request must land on the pending row it read", () => {
  it("approve racing a deny returns no code and leaves no invite behind", async () => {
    const { ctx, request, invites, audits } = makeCtx({ raceOn: "insert", raceStatus: "denied" });
    const msg = await callError(ctx, { id: "r1", decision: "approve" });
    expect(msg).toContain("already decided");
    expect(request.status).toBe("denied");
    expect(invites.size).toBe(0);
    expect(audits).not.toContain("mcp_approve_access_request");
  });

  it("approve racing another approve mints no second code", async () => {
    const { ctx, request, invites, audits } = makeCtx({ raceOn: "insert", raceStatus: "approved" });
    const msg = await callError(ctx, { id: "r1", decision: "approve" });
    expect(msg).toContain("already decided");
    expect(request.status).toBe("approved");
    expect(invites.size).toBe(0);
    expect(audits).not.toContain("mcp_approve_access_request");
  });

  it("deny racing an approve reports the conflict instead of ok", async () => {
    const { ctx, request, audits } = makeCtx({ raceOn: "deny-update", raceStatus: "approved" });
    const msg = await callError(ctx, { id: "r1", decision: "deny" });
    expect(msg).toContain("already decided");
    expect(request.status).toBe("approved");
    expect(audits).not.toContain("mcp_deny_access_request");
  });

  it("an unraced approve still mints and claims", async () => {
    const { ctx, request, invites, audits } = makeCtx();
    const r = await call(ctx, { id: "r1", decision: "approve" });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.code).toBeTruthy();
    expect(request.status).toBe("approved");
    expect(request.invite_id).toBe("invite-minted");
    expect(invites.size).toBe(1);
    expect(audits).toContain("mcp_approve_access_request");
  });

  it("an unraced deny still denies", async () => {
    const { ctx, request, audits } = makeCtx();
    const r = await call(ctx, { id: "r1", decision: "deny" });
    expect(r.isError).toBeFalsy();
    expect(request.status).toBe("denied");
    expect(audits).toContain("mcp_deny_access_request");
  });
});
