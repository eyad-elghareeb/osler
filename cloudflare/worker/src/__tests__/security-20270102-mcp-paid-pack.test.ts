/**
 * Security round 6B (2027-01-02): set_paid_pack mutated the worker
 * billing config on the token's say-so alone. update_config parks
 * for human approval because it rewrites instance config, and
 * update_question_flag_settings / set_folder_icon park as config
 * writes — but this tool reached the same config document through
 * mutateWorkerConfig and could un-paywall a sold pack
 * (paid:false), lock a free pack, or rewrite its price/protection
 * switches live for every student in the batch, with no human
 * decision. The approval now parks like the other config writes:
 * the summary names cohort, pack, current and requested state
 * (paid, price, protection), the slice is the pack's cohort, and
 * a billing state changed after approval cannot ride the spend.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { handleRpc } from "../mcp/rpc";
import type { McpCtx } from "../mcp/tools";
import { ledgerFrom } from "../backfill-scope";
import { approvalIdFrom, approveInDb } from "./mcp-approval-helper";

const db = () => env.DB as any;
const log = { info() {}, warn() {}, error() {} };
const CONFIG_KEY = "_osler.config.json";

const stored = new Map<string, { text: string; etag: string }>();
let version = 0;
const bucket = {
  put: async (key: string, value: any, opts?: any) => {
    const existing = stored.get(key);
    if (opts?.onlyIf?.etagMatches && existing?.etag !== opts.onlyIf.etagMatches) return null;
    if (opts?.onlyIf?.etagDoesNotMatch === "*" && existing) return null;
    version += 1;
    const etag = `etag-${version}`;
    stored.set(key, { text: typeof value === "string" ? value : new TextDecoder().decode(value), etag });
    return { etag };
  },
  get: async (key: string) => {
    const hit = stored.get(key);
    return hit ? { text: async () => hit.text, etag: hit.etag } : null;
  },
  delete: async (key: string) => void stored.delete(key),
  list: async ({ prefix }: { prefix: string }) => ({
    objects: [...stored.keys()].filter((k) => k.startsWith(prefix))
      .map((key) => ({ key, size: stored.get(key)!.text.length, uploaded: Date.now() })),
    truncated: false,
  }),
};

function seedConfig(priceLabel = "EGP 500") {
  version += 1;
  stored.set(CONFIG_KEY, {
    etag: `etag-${version}`,
    text: JSON.stringify({
      worker: {
        billing: {
          plans: [], paidPacks: [],
          cohortPaidPacks: { "batch-a": ["qbank/cardio"] },
          packPrices: { "batch-a|qbank/cardio": priceLabel },
          packProtection: {}, protection: {},
        },
      },
    }),
  });
}
const billing = () => JSON.parse(stored.get(CONFIG_KEY)!.text).worker.billing;

function toolCtx(): McpCtx {
  return {
    env: {
      DB: db(), CONTENT: bucket, COHORT: "batch-a",
      WORKSPACE_EXPLICIT: true, WORKSPACE_NAMED: true,
      WORKSPACE_SEMESTER_NAMED: false, WORKSPACE_SEMESTER: null,
    },
    userId: "user-1", username: "root", tokenId: "tok-1",
    scope: "admin", role: "admin", cohortId: "batch-a", semesterId: null,
    log, audit: async () => {},
    r2Get: async (k: string) => stored.get(k)?.text ?? null,
    r2GetBinary: async () => null,
    r2Put: async (k: string, v: any) => void bucket.put(k, v),
    r2Delete: async (k: string) => void stored.delete(k),
    r2List: async (prefix: string) => ({
      keys: [...stored.keys()].filter((k) => k.startsWith(prefix)), truncated: false,
    }),
    ledger: ledgerFrom({}),
    draftKey: (b: string) => `${b}/draft.json`,
    pendingKey: (b: string) => `${b}/pending.json`,
    publishedKey: (b: string) => `${b}/published.json`,
    validateContent: () => [],
    uuid: () => crypto.randomUUID(),
  } as unknown as McpCtx;
}

async function call(args: Record<string, unknown>) {
  const r: any = await handleRpc(toolCtx(), {
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "set_paid_pack", arguments: args },
  });
  return r.result ?? { isError: true, content: [{ type: "text", text: String(r.error?.message ?? "") }] };
}
const text = (r: any) => String(r.content?.[0]?.text ?? "");

beforeAll(async () => {
  for (const t of ["mcp_approvals", "users", "user_scopes", "staff_grants"]) {
    await db().prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db().prepare("CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT, cohort_id TEXT, semester_id TEXT, sync_shard INTEGER)").run();
  await db().prepare("CREATE TABLE user_scopes (user_id TEXT, scope TEXT)").run();
  await db().prepare("CREATE TABLE staff_grants (id TEXT PRIMARY KEY, user_id TEXT, cohort_id TEXT, semester_id TEXT, role TEXT, revoked_at INTEGER)").run();
  await db().prepare("INSERT INTO users VALUES ('user-1','root','Root','admin','batch-a',NULL,NULL)").run();
});

describe("set_paid_pack parks for human approval", () => {
  it("un-paywalling a sold pack parks, changes nothing, then lands after approval", async () => {
    seedConfig();
    const args = { cohortId: "batch-a", packId: "qbank/cardio", paid: false };
    const parked = await call(args);
    expect(parked.isError).toBe(true);
    expect(text(parked)).toContain("HUMAN APPROVAL REQUIRED");
    expect(text(parked)).toContain("qbank/cardio");
    expect(billing().cohortPaidPacks["batch-a"]).toEqual(["qbank/cardio"]);

    const approvalId = approvalIdFrom(text(parked));
    expect(approvalId).toBeTypeOf("string");
    const row = await db().prepare("SELECT summary, cohort_id, semester_id FROM mcp_approvals WHERE id = ?")
      .bind(approvalId).first<any>();
    expect(row.cohort_id).toBe("batch-a");
    expect(row.semester_id).toBeNull();
    expect(row.summary).toContain("EGP 500");

    await approveInDb(db(), approvalId!);
    const done = await call({ ...args, approvalId });
    expect(done.isError).not.toBe(true);
    expect(billing().cohortPaidPacks["batch-a"]).toBeUndefined();
  });

  it("a billing state changed after approval cannot ride the spend", async () => {
    seedConfig();
    const args = { cohortId: "batch-a", packId: "qbank/cardio", paid: false };
    const parked = await call(args);
    const approvalId = approvalIdFrom(text(parked));
    expect(approvalId).toBeTypeOf("string");
    await approveInDb(db(), approvalId!);
    // A human reprices the pack in the panel after approving.
    seedConfig("EGP 900");
    const spent = await call({ ...args, approvalId });
    expect(spent.isError).toBe(true);
    expect(billing().cohortPaidPacks["batch-a"]).toEqual(["qbank/cardio"]);
    expect(billing().packPrices["batch-a|qbank/cardio"]).toBe("EGP 900");
  });
});
