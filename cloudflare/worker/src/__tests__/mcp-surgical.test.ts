import { describe, it, expect, vi } from "vitest";
import { handleRpc } from "../mcp/rpc";
import { findTool, toolForScope, type McpCtx } from "../mcp/tools";
import { ledgerFrom } from "../backfill-scope";
import { approvalIdFrom, approveInDb } from "./mcp-approval-helper";

// The search tool delegates to the worker's D1-backed content index, which has
// its own suite (search-index). What is pinned here is the TOOL's contract:
// the response shape, the three index states, and the rule that a failed search
// is never reported as "no results".
const searchState = vi.hoisted(() => ({ outcome: null as any, lastParams: null as any }));
vi.mock("../search-index", () => ({
  searchContent: async (_env: any, params: any) => {
    searchState.lastParams = params;
    return searchState.outcome;
  },
}));

const OBJ = {
  id: "11111111-1111-4111-8111-111111111111",
  r2_key_base: "content/quiz/obj1",
  content_type: "quiz",
  title: "Cardio",
  language: "en",
  status: "draft",
  created_by: "user-1",
  updated_at: 1730000000000,
};

const PACK = JSON.stringify(
  {
    title: "Cardio",
    questions: [
      { id: "q1", question: "2+2?", options: ["3", "4"], correct: 1, explanation: "four" },
      { id: "q2", question: "Rate control?", options: ["A", "B"], correct: 0, explanation: "beta blocker" },
    ],
    meta: { v: 3 },
  },
  null,
  2,
);

function makeCtx(opts: { obj?: any; draft?: string; changes?: number; scope?: "admin" | "content_admin" | "student"; slot?: "draft" | "pending" | "published"; stored?: Map<string, string> } = {}) {
  const stored = opts.stored ?? new Map<string, string>();
  const obj = opts.obj ?? OBJ;
  const slot = opts.slot ?? "draft";
  if (opts.draft !== undefined) stored.set(`${obj.r2_key_base}/${slot}.json`, opts.draft);
  // Minimal D1 stand-in: the ownership read returns the row, the optimistic
  // UPDATE reports the change count the guard branches on.
  const db = {
    prepare: (sql: string) => ({
      run: async () => ({ meta: { changes: 1 } }),
      bind: (..._args: unknown[]) => ({
        first: async () => (sql.includes("SELECT updated_at") ? { updated_at: obj.updated_at } : obj),
        all: async () => ({ results: [] }),
        run: async () => ({ meta: { changes: opts.changes ?? 1 } }),
      }),
    }),
  } as unknown as McpCtx["env"]["DB"];
  return {
    ctx: {
      env: {
        DB: db,
        CONTENT: {
          put: async (key: string, value: any) => void stored.set(key, String(value)),
          get: async (key: string) => (stored.has(key) ? { text: async () => stored.get(key)!, httpMetadata: {} } : null),
          delete: async (key: string) => void stored.delete(key),
          list: async () => ({ objects: [], truncated: false }),
        },
      } as unknown as McpCtx["env"],
      userId: "user-1",
      username: "tester",
      tokenId: "tok-1",
      scope: opts.scope ?? "content_admin",
      log: { info() {}, warn() {}, error() {} },
      audit: async () => {},
      r2Get: async (key: string) => stored.get(key) ?? null,
      r2GetBinary: async () => null,
      r2Put: async (key: string, text: any) => void stored.set(key, typeof text === "string" ? text : new TextDecoder().decode(text)),
      r2Delete: async (key: string) => void stored.delete(key),
      ledger: ledgerFrom({}),
      draftKey: (base: string) => `${base}/draft.json`,
      pendingKey: (base: string) => `${base}/pending.json`,
      publishedKey: (base: string) => `${base}/published.json`,
      validateContent: () => [],
      uuid: () => "uuid-test",
    } as unknown as McpCtx,
    stored,
  };
}

async function call(ctx: McpCtx, name: string, args: any) {
  const r: any = await handleRpc(ctx, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  return r.result;
}

async function callError(ctx: McpCtx, name: string, args: any) {
  const result = await call(ctx, name, args);
  expect(result.isError).toBe(true);
  return String(result.content?.[0]?.text ?? "");
}

describe("get_content_object jsonPointer", () => {
  it("returns one slice, the object's updated_at and the body size — never the body", async () => {
    const { ctx } = makeCtx({ draft: PACK });
    const r = await call(ctx, "get_content_object", { id: OBJ.id, jsonPointer: "/questions/1" });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent.value).toEqual({ id: "q2", question: "Rate control?", options: ["A", "B"], correct: 0, explanation: "beta blocker" });
    expect(r.structuredContent.body).toBeUndefined();
    expect(r.structuredContent.bodyChars).toBe(PACK.length);
    expect(r.structuredContent.updatedAt).toBe(1730000000000);
    // The slice is what makes the call cheap: a fraction of the body.
    expect(r.structuredContent.valueChars).toBeLessThan(PACK.length / 3);
  });

  it("reads a published slot through the same pointer (the remix path)", async () => {
    const { ctx } = makeCtx({ obj: { ...OBJ, status: "published" }, slot: "published", draft: PACK });
    const r = await call(ctx, "get_content_object", { id: OBJ.id, jsonPointer: "/meta" });
    expect(r.structuredContent.slot).toBe("published");
    expect(r.structuredContent.value).toEqual({ v: 3 });
  });

  it("refuses a pointer on a non-JSON body instead of returning garbage", async () => {
    const { ctx } = makeCtx({ draft: "# Markdown article\n\nbody" });
    const msg = await callError(ctx, "get_content_object", { id: OBJ.id, jsonPointer: "/questions/0" });
    expect(msg).toContain("jsonPointer applies only to JSON bodies");
  });

  it("keeps the ownership rule: another author's draft is not readable by a content_admin", async () => {
    const { ctx } = makeCtx({ obj: { ...OBJ, created_by: "user-2" }, draft: PACK });
    const msg = await callError(ctx, "get_content_object", { id: OBJ.id, jsonPointer: "/questions/0" });
    expect(msg).toContain("Content object not found");
  });

  it("bulk read applies one pointer across every id (a QA sweep without the bodies)", async () => {
    const { ctx } = makeCtx({ draft: PACK });
    const r = await call(ctx, "bulk_get_content_objects", { ids: [OBJ.id], jsonPointer: "/meta/v" });
    expect(r.structuredContent.succeeded).toBe(1);
    expect(r.structuredContent.results[0].value).toBe(3);
  });
});

describe("patch_draft_body", () => {
  it("edits one field and leaves the rest of the body byte-identical", async () => {
    const { ctx, stored } = makeCtx({ draft: PACK });
    const r = await call(ctx, "patch_draft_body", {
      id: OBJ.id,
      ops: [{ op: "set", pointer: "/questions/1/explanation", value: "rate control first" }],
      expectedUpdatedAt: 1730000000000,
    });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent.applied).toEqual(["set /questions/1/explanation"]);
    const after = stored.get(`${OBJ.r2_key_base}/draft.json`)!;
    const parsed = JSON.parse(after);
    expect(parsed.questions[1].explanation).toBe("rate control first");
    // The untouched question is identical, and the 2-space style survives, so a
    // one-field edit is a one-line diff rather than a whole-file reflow.
    expect(parsed.questions[0]).toEqual(JSON.parse(PACK).questions[0]);
    expect(after.split("\n").length).toBe(PACK.split("\n").length);
    expect(r.structuredContent.afterChars).toBe(after.length);
  });

  it("supports replace ops on a markdown draft", async () => {
    const { ctx, stored } = makeCtx({ draft: "# Title\n\nold sentence here." });
    const r = await call(ctx, "patch_draft_body", {
      id: OBJ.id,
      ops: [{ op: "replace", find: "old sentence", replace: "new sentence" }],
      expectedUpdatedAt: 1730000000000,
    });
    expect(r.isError).toBeUndefined();
    expect(stored.get(`${OBJ.r2_key_base}/draft.json`)).toBe("# Title\n\nnew sentence here.");
  });

  it("refuses a patch built on a stale read", async () => {
    const { ctx, stored } = makeCtx({ draft: PACK, changes: 0 });
    const msg = await callError(ctx, "patch_draft_body", {
      id: OBJ.id,
      ops: [{ op: "set", pointer: "/meta/v", value: 4 }],
      expectedUpdatedAt: 1729999999999,
    });
    expect(msg).toContain("changed since you read it");
    expect(stored.get(`${OBJ.r2_key_base}/draft.json`)).toBe(PACK);
  });

  it("requires the guard rather than silently overwriting", async () => {
    const { ctx } = makeCtx({ draft: PACK });
    const msg = await callError(ctx, "patch_draft_body", { id: OBJ.id, ops: [{ op: "set", pointer: "/meta/v", value: 4 }] });
    expect(msg).toContain("expectedUpdatedAt is required");
  });

  it("rejects a mixed pointer/replace call", async () => {
    const { ctx } = makeCtx({ draft: PACK });
    const msg = await callError(ctx, "patch_draft_body", {
      id: OBJ.id,
      ops: [{ op: "set", pointer: "/meta/v", value: 4 }, { op: "replace", find: "Cardio", replace: "Cardio " }],
      expectedUpdatedAt: 1730000000000,
    });
    expect(msg).toContain("either JSON-pointer ops or replace ops");
  });

  it("rejects a no-op patch", async () => {
    const { ctx } = makeCtx({ draft: PACK });
    const msg = await callError(ctx, "patch_draft_body", {
      id: OBJ.id,
      ops: [{ op: "set", pointer: "/meta/v", value: 3 }],
      expectedUpdatedAt: 1730000000000,
    });
    expect(msg).toContain("no-op");
  });

  it("dryRun reports the result and writes nothing", async () => {
    const { ctx, stored } = makeCtx({ draft: PACK });
    const r = await call(ctx, "patch_draft_body", {
      id: OBJ.id,
      ops: [{ op: "remove", pointer: "/questions/0" }],
      expectedUpdatedAt: 1730000000000,
      dryRun: true,
    });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent.dryRun).toBe(true);
    expect(r.structuredContent.deltaChars).toBeLessThan(0);
    expect(stored.get(`${OBJ.r2_key_base}/draft.json`)).toBe(PACK);
  });

  it("lets an author patch their own pending pack, and the candidate follows", async () => {
    const { ctx, stored } = makeCtx({ obj: { ...OBJ, status: "pending" }, draft: PACK });
    const r = await call(ctx, "patch_draft_body", {
      id: OBJ.id,
      ops: [{ op: "set", pointer: "/meta/v", value: 9 }],
      expectedUpdatedAt: 1730000000000,
    });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent.duringReview).toBe(true);
    // The draft and the review candidate are the same document afterwards.
    expect(stored.get(`${OBJ.r2_key_base}/pending.json`)).toBe(stored.get(`${OBJ.r2_key_base}/draft.json`));
    expect(JSON.parse(stored.get(`${OBJ.r2_key_base}/pending.json`)!).meta.v).toBe(9);
  });

  it("lets an admin patch a pending pack (the review-edit path)", async () => {
    const { ctx, stored } = makeCtx({ obj: { ...OBJ, status: "pending" }, draft: PACK, scope: "admin" });
    const r = await call(ctx, "patch_draft_body", {
      id: OBJ.id,
      ops: [{ op: "set", pointer: "/meta/v", value: 9 }],
      expectedUpdatedAt: 1730000000000,
    });
    expect(r.isError).toBeUndefined();
    expect(JSON.parse(stored.get(`${OBJ.r2_key_base}/draft.json`)!).meta.v).toBe(9);
  });

  it("refuses prototype-polluting pointer segments and writes nothing", async () => {
    const pointers = [
      "/__proto__/oslerPolluted",
      "/meta/__proto__/oslerPolluted",
      "/constructor/prototype/oslerPolluted",
      "/meta/constructor/prototype/oslerPolluted",
      "/__proto__",
      "/constructor",
      "/meta/prototype",
    ];
    try {
      for (const pointer of pointers) {
        const { ctx, stored } = makeCtx({ draft: PACK });
        const msg = await callError(ctx, "patch_draft_body", {
          id: OBJ.id,
          ops: [{ op: "set", pointer, value: { oslerPolluted: "yes" } }],
          expectedUpdatedAt: 1730000000000,
        });
        expect(msg, pointer).toContain("not allowed");
        expect(stored.get(`${OBJ.r2_key_base}/draft.json`)).toBe(PACK);
        const removeMsg = await callError(ctx, "patch_draft_body", {
          id: OBJ.id,
          ops: [{ op: "remove", pointer }],
          expectedUpdatedAt: 1730000000000,
        });
        expect(removeMsg, pointer).toContain("not allowed");
        expect(stored.get(`${OBJ.r2_key_base}/draft.json`)).toBe(PACK);
      }
      expect(({} as any).oslerPolluted).toBeUndefined();
      expect(Object.hasOwn(Object.prototype, "oslerPolluted")).toBe(false);
    } finally {
      delete (Object.prototype as any).oslerPolluted;
    }
  });

  it("never resolves inherited properties, but own fields with those names still work", async () => {
    const { ctx, stored } = makeCtx({ draft: PACK });
    // Reads: /toString and /meta/hasOwnProperty exist only on the prototype
    // chain, so the file does not contain them.
    for (const jsonPointer of ["/toString", "/meta/hasOwnProperty", "/__proto__", "/constructor"]) {
      const msg = await callError(ctx, "get_content_object", { id: OBJ.id, jsonPointer });
      expect(msg, jsonPointer).toMatch(/not allowed|does not resolve/);
    }
    // A remove of an inherited name must not report a deletion that never
    // happened, and a walk through one must not reach the prototype.
    const removeMsg = await callError(ctx, "patch_draft_body", {
      id: OBJ.id,
      ops: [{ op: "remove", pointer: "/toString" }],
      expectedUpdatedAt: 1730000000000,
    });
    expect(removeMsg).toContain('no "toString" to remove');
    const walkMsg = await callError(ctx, "patch_draft_body", {
      id: OBJ.id,
      ops: [{ op: "set", pointer: "/toString/oslerPolluted", value: "yes" }],
      expectedUpdatedAt: 1730000000000,
    });
    expect(walkMsg).toContain("does not resolve");
    expect(stored.get(`${OBJ.r2_key_base}/draft.json`)).toBe(PACK);

    // The same names as the file's OWN fields are ordinary content.
    const own = JSON.stringify({ title: "Cardio", toString: "mine", meta: { hasOwnProperty: 7 } }, null, 2);
    const ownCtx = makeCtx({ draft: own });
    const read = await call(ownCtx.ctx, "get_content_object", { id: OBJ.id, jsonPointer: "/toString" });
    expect(read.structuredContent.value).toBe("mine");
    const patched = await call(ownCtx.ctx, "patch_draft_body", {
      id: OBJ.id,
      ops: [{ op: "set", pointer: "/meta/hasOwnProperty", value: 8 }],
      expectedUpdatedAt: 1730000000000,
    });
    expect(patched.isError).toBeUndefined();
    expect(JSON.parse(ownCtx.stored.get(`${OBJ.r2_key_base}/draft.json`)!).meta.hasOwnProperty).toBe(8);
  });

  it("explains itself when the pack has no draft body yet", async () => {
    const { ctx } = makeCtx();
    const msg = await callError(ctx, "patch_draft_body", {
      id: OBJ.id,
      ops: [{ op: "set", pointer: "/meta/v", value: 1 }],
      expectedUpdatedAt: 1730000000000,
    });
    expect(msg).toContain("update_draft_body");
  });
});

describe("search_published_questions", () => {
  const page = (over: Record<string, unknown> = {}) => ({
    ok: true,
    page: {
      items: [
        { kind: "question", category: "qbank", packUid: "pk-1", packTitle: "Cardio", itemId: "q7", itemIndex: 7, title: "Digoxin toxicity", snippet: "…digoxin toxicity presents with…", score: 3 },
      ],
      total: 1,
      built: true,
      stale: false,
      indexedAt: 1730000000000,
      corrected: [],
      ...over,
    },
  });

  it("shapes a hit and passes the query through", async () => {
    searchState.outcome = page();
    const { ctx } = makeCtx({ scope: "student" });
    const r = await call(ctx, "search_published_questions", { query: "digoxin toxicity" });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent.total).toBe(1);
    expect(r.structuredContent.results[0]).toMatchObject({ packUid: "pk-1", packTitle: "Cardio", category: "qbank", itemIndex: 7 });
    expect(searchState.lastParams).toMatchObject({ query: "digoxin toxicity", limit: 10, offset: 0 });
  });

  it("caps the page size regardless of what the caller asks for", async () => {
    searchState.outcome = page();
    const { ctx } = makeCtx({ scope: "student" });
    await call(ctx, "search_published_questions", { query: "afib", limit: 500 });
    expect(searchState.lastParams.limit).toBe(20);
  });

  it("surfaces typo corrections only when the index made one", async () => {
    searchState.outcome = page({ corrected: ["digoxin"] });
    const { ctx } = makeCtx({ scope: "student" });
    const r = await call(ctx, "search_published_questions", { query: "digoxen" });
    expect(r.structuredContent.corrected).toEqual(["digoxin"]);
  });

  it("says 'not indexed' rather than 'no results' when the index was never built", async () => {
    searchState.outcome = page({ items: [], total: 0, built: false, indexedAt: null });
    const { ctx } = makeCtx({ scope: "student" });
    const r = await call(ctx, "search_published_questions", { query: "anything" });
    expect(r.structuredContent.built).toBe(false);
    expect(r.structuredContent.note).toContain("never built");
  });

  it("turns an unreadable index into an error, never an empty page", async () => {
    searchState.outcome = { ok: false, error: "publication state unavailable" };
    const { ctx } = makeCtx({ scope: "student" });
    const msg = await callError(ctx, "search_published_questions", { query: "afib" });
    expect(msg).toContain("NOT \"no results\"");
  });
});

describe("scope gating for the new tools", () => {
  it("gives students the published search and never the authoring patch", () => {
    expect(toolForScope(findTool("search_published_questions")!, "student")).toBe(true);
    expect(toolForScope(findTool("patch_draft_body")!, "student")).toBe(false);
    expect(toolForScope(findTool("patch_draft_body")!, "content_admin")).toBe(true);
  });

  it("advertises both to an authoring token with a usable schema", async () => {
    const { ctx } = makeCtx();
    const r: any = await handleRpc(ctx, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    const names = r.result.tools.map((t: any) => t.name);
    expect(names).toContain("patch_draft_body");
    expect(names).toContain("search_published_questions");
    const patch = r.result.tools.find((t: any) => t.name === "patch_draft_body");
    expect(patch.inputSchema.required).toEqual(["id", "ops", "expectedUpdatedAt"]);
  });
});

describe("set_review_weight", () => {
  const KEY = "content-files/qbank/ent/final-2024/questions.json";
  const BODY = JSON.stringify(
    { type: "quiz", questions: [{ id: "q1", question: "2+2?", options: ["3", "4"], correct: 1 }] },
    null,
    2,
  );

  /** Read the file the way an agent must: the tool requires the sha it read. */
  async function shaOf(ctx: McpCtx) {
    const read = await call(ctx, "read_content_file", { key: KEY });
    return read.structuredContent.bodySha1 as string;
  }

  /** set_review_weight parks for human approval (2027-01-01): park,
   *  approve in D1 the way the panel would, re-call with the id. */
  async function approvedCall(ctx: McpCtx, args: any) {
    const parked = await call(ctx, "set_review_weight", args);
    expect(parked.isError).toBe(true);
    const approvalId = approvalIdFrom(String(parked.content?.[0]?.text ?? ""))!;
    expect(approvalId).toBeTruthy();
    await approveInDb(ctx.env.DB, approvalId);
    return call(ctx, "set_review_weight", { ...args, approvalId });
  }

  it("writes the weight into the file body, which is what the manifest is rebuilt from", async () => {
    const { ctx, stored } = makeCtx({ scope: "admin" });
    await ctx.r2Put(KEY, BODY);
    const r = await approvedCall(ctx, { key: KEY, weight: 80, expectedCurrentBody: await shaOf(ctx), silent: true });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent.reviewWeight).toBe(80);
    // In the body, not beside it: the student app reads the weight off the
    // manifest node, and the manifest is generated from these bytes.
    expect(JSON.parse(stored.get(KEY)!).reviewWeight).toBe(80);
  });

  it("rounds and clamps nothing silently: 0 removes the field entirely", async () => {
    const { ctx, stored } = makeCtx({ scope: "admin" });
    await ctx.r2Put(KEY, JSON.stringify({ type: "quiz", reviewWeight: 40, questions: [] }, null, 2));
    const r = await approvedCall(ctx, { key: KEY, weight: 0, expectedCurrentBody: await shaOf(ctx), silent: true });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent.reviewWeight).toBeNull();
    expect("reviewWeight" in JSON.parse(stored.get(KEY)!)).toBe(false);
  });

  it("treats clearing a file that has no weight as already done, not as a failure", async () => {
    const { ctx } = makeCtx({ scope: "admin" });
    await ctx.r2Put(KEY, BODY);
    const r = await approvedCall(ctx, { key: KEY, weight: 0, expectedCurrentBody: await shaOf(ctx), silent: true });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent.changed).toBe(false);
  });

  it("refuses a weight outside 0-100", async () => {
    const { ctx } = makeCtx({ scope: "admin" });
    await ctx.r2Put(KEY, BODY);
    const msg = await callError(ctx, "set_review_weight", { key: KEY, weight: 150, expectedCurrentBody: await shaOf(ctx) });
    expect(msg).toContain("0 to 100");
  });

  it("refuses a write without the sha it read", async () => {
    const { ctx } = makeCtx({ scope: "admin" });
    await ctx.r2Put(KEY, BODY);
    const msg = await callError(ctx, "set_review_weight", { key: KEY, weight: 10 });
    expect(msg).toContain("expectedCurrentBody");
  });
});
