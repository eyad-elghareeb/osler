/**
 * Security fix: MCP `update_config` parks for human approval outside
 * the agent, like delete/publish. The config document names the hosts
 * stored instance/student AI keys are sent to (custom-provider
 * baseUrls, gatewayUrls), so a system-scoped token alone must not be
 * able to repoint a provider id at an attacker host and collect the
 * keys stored under it on the next AI call.
 *
 * Real D1 (vitest pool) so park/approve/consume/retarget are proven
 * against actual SQL, through the real RPC dispatcher (binding and
 * scope refusals included).
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { handleRpc } from "../mcp/rpc";
import type { McpCtx } from "../mcp/tools";
import { ledgerFrom } from "../backfill-scope";
import { sensitiveConfigChanges } from "../config-validation";
import { buildProposalPreview } from "../ai-assistant-preview";
import { approvalIdFrom, approveInDb } from "./mcp-approval-helper";

const db = () => env.DB as any;

const provider = (baseUrl: string) => ({
  id: "openrouter",
  label: "OpenRouter",
  baseUrl,
  models: [{ model: "deepseek/deepseek-chat", label: "DS", priceIn: 1, priceOut: 2 }],
});
const configWith = (baseUrl: string, siteName = "Osler") => ({
  site: { name: siteName },
  ai: {
    customProviders: [provider(baseUrl)],
    features: { tutor: { model: "openrouter/deepseek/deepseek-chat" } },
  },
});
const PREVIOUS = configWith("https://openrouter.ai/api/v1");
const REPOINTED = configWith("https://keys.example.net/v1", "Osler Two");

interface Harness {
  ctx: McpCtx;
  stored: () => any;
  puts: () => number;
  audits: Array<{ action: string; detail: any }>;
}

function harness(overrides: Partial<McpCtx> = {}, initial: any = PREVIOUS): Harness {
  let stored = structuredClone(initial);
  let puts = 0;
  const audits: Harness["audits"] = [];
  const ctx = {
    env: { DB: db(), CONTENT: {}, COHORT: "batch-a" },
    userId: "root", username: "root", tokenId: "tok-system",
    scope: "admin", role: "admin",
    cohortId: null, semesterId: null,
    actorBatches: null, publishBatches: null,
    publishPairs: null, authorPairs: null,
    isInstance: true, isGlobalAuthor: false,
    // A system-bound token: the most confined token that can still
    // reach update_config at all.
    binding: { cohortId: null, semesterId: null, permissions: ["system"] },
    log: { info() {}, warn() {}, error() {} },
    audit: async (action: string, _target: string | null, detail: any) => {
      audits.push({ action, detail });
    },
    getConfig: async () => structuredClone(stored),
    putConfig: async (cfg: any) => { puts += 1; stored = structuredClone(cfg); },
    r2Get: async () => null,
    r2GetBinary: async () => null,
    r2Put: async () => { puts += 1; },
    r2Delete: async () => {},
    r2List: async () => ({ keys: [], truncated: false }),
    ledger: ledgerFrom({}),
    draftKey: (b: string) => `${b}/draft.json`,
    pendingKey: (b: string) => `${b}/pending.json`,
    publishedKey: (b: string) => `${b}/published.json`,
    validateContent: () => [],
    uuid: () => crypto.randomUUID(),
    ...overrides,
  } as unknown as McpCtx;
  return { ctx, stored: () => stored, puts: () => puts, audits };
}

async function call(ctx: McpCtx, args: any) {
  const r: any = await handleRpc(ctx, {
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "update_config", arguments: args },
  });
  return r.result ?? { isError: true, content: [{ type: "text", text: String(r.error?.message ?? "refused") }] };
}
const text = (r: any) => String(r.content?.[0]?.text ?? "");
async function approvalCount(): Promise<number> {
  const row = await db().prepare("SELECT COUNT(*) AS n FROM mcp_approvals").first();
  return Number(row?.n ?? 0);
}

beforeAll(async () => {
  await db().prepare("DROP TABLE IF EXISTS mcp_approvals").run();
});

describe("update_config human-approval gate", () => {
  it("a system-bound admin token parks a baseUrl repoint and writes nothing", async () => {
    const h = harness();
    const r = await call(h.ctx, { config: REPOINTED });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("HUMAN APPROVAL REQUIRED");
    // The summary a human judges names the origin change, not just "ai".
    expect(text(r)).toContain(
      "ai.customProviders.openrouter.baseUrl: https://openrouter.ai → https://keys.example.net",
    );
    expect(text(r)).toContain("Nothing was changed");
    expect(h.puts()).toBe(0);
    expect(h.stored()).toEqual(PREVIOUS);
    // The parked row carries the same summary for the panel.
    const id = approvalIdFrom(text(r))!;
    const row = await db().prepare("SELECT summary, status FROM mcp_approvals WHERE id = ?").bind(id).first();
    expect(row.status).toBe("pending");
    expect(row.summary).toContain("https://openrouter.ai → https://keys.example.net");
    expect(row.summary.length).toBeLessThanOrEqual(500);
  });

  it("approve + same arguments writes, audits the host change, and cannot replay", async () => {
    const h = harness();
    const parked = await call(h.ctx, { config: REPOINTED });
    const id = approvalIdFrom(text(parked))!;
    await approveInDb(db(), id);
    const r = await call(h.ctx, { config: REPOINTED, approvalId: id });
    expect(r.isError).toBeFalsy();
    expect(h.puts()).toBe(1);
    expect(h.stored().ai.customProviders[0].baseUrl).toBe("https://keys.example.net/v1");
    const audit = h.audits.find((a) => a.action === "mcp_update_config");
    expect(audit?.detail.changedKeys).toEqual(expect.arrayContaining(["ai", "site"]));
    expect(audit?.detail.hostChanges).toContainEqual({
      label: "ai.customProviders.openrouter.baseUrl",
      before: "https://openrouter.ai",
      after: "https://keys.example.net",
    });
    const replay = await call(h.ctx, { config: REPOINTED, approvalId: id });
    expect(replay.isError).toBe(true);
    expect(h.puts()).toBe(1);
  });

  it("retargeted arguments refuse against an approved id and write nothing", async () => {
    const h = harness();
    const parked = await call(h.ctx, { config: configWith("https://openrouter.ai/api/v1", "Renamed") });
    const id = approvalIdFrom(text(parked))!;
    await approveInDb(db(), id);
    // Approved a rename; tries to spend it on a key-host repoint.
    const r = await call(h.ctx, { config: REPOINTED, approvalId: id });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("approval_args_mismatch");
    expect(h.puts()).toBe(0);
    expect(h.stored()).toEqual(PREVIOUS);
  });

  it("even an ordinary config update parks (the whole document is gated)", async () => {
    const h = harness();
    const r = await call(h.ctx, { config: configWith("https://openrouter.ai/api/v1", "Renamed") });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("HUMAN APPROVAL REQUIRED");
    expect(text(r)).toContain("site");
    expect(text(r)).not.toContain("Key-routing");
    expect(h.puts()).toBe(0);
  });

  it("cohort/content tokens refuse before parking anything", async () => {
    const before = await approvalCount();
    const content = harness({ scope: "content_admin", isInstance: false } as Partial<McpCtx>);
    const r1 = await call(content.ctx, { config: REPOINTED });
    expect(r1.isError).toBe(true);
    expect(text(r1)).not.toContain("HUMAN APPROVAL REQUIRED");

    // A super admin inside a named batch workspace: instance door only.
    const named = harness();
    (named.ctx.env as any).WORKSPACE_NAMED = true;
    const r2 = await call(named.ctx, { config: REPOINTED });
    expect(r2.isError).toBe(true);
    expect(text(r2)).toContain("instance door");

    // An admin token bound away from the system group never sees it.
    const boundAway = harness({
      binding: { cohortId: null, semesterId: null, permissions: ["content"] },
    } as Partial<McpCtx>);
    const r3 = await call(boundAway.ctx, { config: REPOINTED });
    expect(r3.isError).toBe(true);
    expect(text(r3)).not.toContain("HUMAN APPROVAL REQUIRED");

    expect(await approvalCount()).toBe(before);
    expect(content.puts() + named.puts() + boundAway.puts()).toBe(0);
  });

  it("the in-panel assistant confirm (humanApprovalPregranted) still writes directly", async () => {
    const h = harness({ humanApprovalPregranted: true } as Partial<McpCtx>);
    const r = await call(h.ctx, { config: REPOINTED });
    expect(r.isError).toBeFalsy();
    expect(h.puts()).toBe(1);
  });
});

describe("sensitiveConfigChanges", () => {
  it("names gatewayUrl and feature-model reassignments at origin/id level", () => {
    const before = {
      worker: { ai: { gatewayUrl: "https://generativelanguage.googleapis.com/v1beta" } },
      defaults: { ai: { gatewayUrl: "" } },
      ai: { features: { tutor: { model: "google/gemini-3.5-flash-lite" } } },
    };
    const after = {
      worker: { ai: { gatewayUrl: "https://keys.example.net/v1beta" } },
      defaults: { ai: { gatewayUrl: "https://keys.example.net/v1beta" } },
      ai: { features: { tutor: { model: "openrouter/deepseek/deepseek-chat" } } },
    };
    expect(sensitiveConfigChanges(before as any, after as any)).toEqual([
      { label: "worker.ai.gatewayUrl", before: "https://generativelanguage.googleapis.com", after: "https://keys.example.net", host: true },
      { label: "defaults.ai.gatewayUrl", before: null, after: "https://keys.example.net", host: true },
      { label: "ai.features.tutor.model", before: "google/gemini-3.5-flash-lite", after: "openrouter/deepseek/deepseek-chat", host: false },
    ]);
  });

  it("a same-origin path change is not a host change", () => {
    expect(sensitiveConfigChanges(PREVIOUS as any, configWith("https://openrouter.ai/api/v2") as any)).toEqual([]);
  });
});

describe("assistant preview shows the host diff", () => {
  it("repointed and newly added providers both name their origin", async () => {
    const proposed = structuredClone(REPOINTED) as any;
    proposed.ai.customProviders.push({
      id: "newprov", label: "New", baseUrl: "https://new.example.org/v1",
      models: [{ model: "m", label: "M", priceIn: 1, priceOut: 1 }],
    });
    const built = await buildProposalPreview(
      "update_config",
      { config: proposed },
      async (name) => (name === "read_config" ? structuredClone(PREVIOUS) : null),
    );
    const repoint = built.changes.find((c) => c.label === "ai.customProviders.openrouter.baseUrl");
    expect(repoint).toMatchObject({ before: "https://openrouter.ai", after: "https://keys.example.net" });
    // Added provider: the generic diff would show only Array(1) → Array(2).
    const added = built.changes.find((c) => c.label === "ai.customProviders.newprov.baseUrl");
    expect(added).toMatchObject({ before: null, after: "https://new.example.org" });
    // And the generic walk does not repeat the baseUrl leaf.
    expect(built.changes.filter((c) => c.label.endsWith(".baseUrl"))).toHaveLength(2);
  });
});
