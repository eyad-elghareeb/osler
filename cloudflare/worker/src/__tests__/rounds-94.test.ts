import { describe, it, expect } from "vitest";
import { handleRpc } from "../mcp/rpc";
import type { McpCtx } from "../mcp/tools";
import { ledgerFrom } from "../backfill-scope";

// Round 94: an MCP window argument that is present but unusable must
// refuse, not clamp or fall back. limit:999 quietly read 100 rows,
// limit:"10"/1.5/null read the default, page:0 read page 1, days:14
// read a 7-day analytics window answering ok, and maxPages:-5 read the
// full 120-page parse — the HTTP windows learned to refuse in rounds
// 75-77, the MCP twins still clamped. Selectors beside those windows
// (audit action, list_users filters, article metadata, sync kinds,
// search categories, resume cursors) dropped or coerced the same way.

function makeCtx() {
  const stored = new Map<string, string>();
  const calls = { audit: [] as any[], analytics: [] as number[], jsErrors: [] as any[], syncRead: [] as string[][] };
  const db = {
    prepare: (sql: string) => ({
      bind: () => ({
        first: async () => (sql.includes("SELECT role FROM users") ? { role: "admin" } : { n: 0 }),
        all: async () => ({ results: [] }),
        run: async () => ({ meta: { changes: 1 } }),
      }),
    }),
  } as unknown as McpCtx["env"]["DB"];
  const ctx = {
    env: {
      DB: db,
      CONTENT: {
        put: async (key: string, value: any) => void stored.set(key, String(value)),
        get: async () => null,
        delete: async () => {},
        list: async () => ({ objects: [], truncated: false }),
      },
    } as unknown as McpCtx["env"],
    userId: "user-1",
    username: "tester",
    tokenId: "tok-1",
    scope: "admin",
    humanApprovalPregranted: true, // article-metadata gate pinned in security-20270101-mcp-r2
    log: { info() {}, warn() {}, error() {} },
    audit: async () => {},
    getAuditTrail: async (opts: any) => { calls.audit.push(opts); return { items: [], total: 0 }; },
    getAnalyticsOverview: async (days: number) => { calls.analytics.push(days); return {}; },
    getJsErrors: async (opts: any) => { calls.jsErrors.push(opts); return []; },
    syncRead: async (kinds: readonly string[]) => {
      calls.syncRead.push([...kinds]);
      return { docs: {}, quota: { usedBytes: 0, limitBytes: 1000 } };
    },
    syncWrite: async () => ({ response: {}, quota: { usedBytes: 0, limitBytes: 1000 } }),
    r2Get: async (key: string) => stored.get(key) ?? null,
    r2GetBinary: async () => null,
    r2Put: async (key: string, text: any) => void stored.set(key, String(text)),
    r2Delete: async () => {},
    r2List: async () => ({ keys: [], truncated: false }),
    ledger: ledgerFrom({}),
    draftKey: (base: string) => `${base}/draft.json`,
    pendingKey: (base: string) => `${base}/pending.json`,
    publishedKey: (base: string) => `${base}/published.json`,
    validateContent: () => [],
    uuid: () => "uuid-test",
    regenerateManifestScope: async () => ({ manifest: {}, partial: false, staleFolders: [] }),
  } as unknown as McpCtx;
  return { ctx, stored, calls };
}

async function call(ctx: McpCtx, name: string, args: any) {
  const r: any = await handleRpc(ctx, {
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
  });
  return r.result;
}
async function callError(ctx: McpCtx, name: string, args: any) {
  const result = await call(ctx, name, args);
  expect(result.isError).toBe(true);
  return String(result.content?.[0]?.text ?? "");
}

const BAD_WINDOWS: Array<[string, unknown]> = [
  ["zero", 0], ["negative", -5], ["over the cap", 9999], ["fractional", 1.5],
  ["a numeric string", "10"], ["null", null], ["a boolean", true],
];

describe("MCP windows must refuse, not clamp or fall back", () => {
  it.each(BAD_WINDOWS)("list_content_objects refuses limit=%s", async (_l, limit) => {
    const { ctx } = makeCtx();
    expect(await callError(ctx, "list_content_objects", { limit })).toContain("limit must be an integer from 1 to 100");
  });
  it.each(BAD_WINDOWS.filter(([l]) => l !== "over the cap"))("list_content_objects refuses page=%s", async (_l, page) => {
    const { ctx } = makeCtx();
    expect(await callError(ctx, "list_content_objects", { page })).toContain("page must be an integer");
  });
  it("omitted and in-range windows behave as before", async () => {
    const { ctx } = makeCtx();
    const r = await call(ctx, "list_content_objects", { page: 2, limit: 100 });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ page: 2, limit: 100 });
    const d = await call(ctx, "list_content_objects", {});
    expect(d.structuredContent).toMatchObject({ page: 1, limit: 50 });
  });
  it.each(BAD_WINDOWS)("search_content refuses limit=%s", async (_l, limit) => {
    const { ctx } = makeCtx();
    expect(await callError(ctx, "search_content", { query: "cardio", limit })).toContain("limit must be an integer from 1 to 100");
  });
  it.each(["parse_pdf", "parse_qbank_pdf", "parse_written_pdf"])(
    "%s refuses a bad maxPages before decoding the PDF", async (name) => {
      const { ctx } = makeCtx();
      // Garbage PDF too: the window error must win, proving refusal
      // happens before the expensive decode/parse.
      expect(await callError(ctx, name, { pdfDataUri: "not-a-pdf", maxPages: -5 })).toContain("maxPages must be an integer from 1 to 400");
      expect(await callError(ctx, name, { pdfDataUri: "not-a-pdf", maxPages: "10" })).toContain("maxPages");
    });
  it.each([
    ["backfill_folder", { prefix: "content-files/qbank/cardio/", limit: 41 }, "limit must be an integer from 1 to 40"],
    ["backfill_folder", { prefix: "content-files/qbank/cardio/", maxRuns: 201 }, "maxRuns must be an integer from 1 to 200"],
    ["adopt_folder", { prefix: "content-files/qbank/cardio/", limit: 0 }, "limit must be an integer from 1 to 40"],
    ["copy_prefix", { from: "content-files/qbank/a/", to: "content-files/qbank/b/", limit: 1.5 }, "limit must be an integer from 1 to 40"],
  ])("%s refuses %o", async (name, args, msg) => {
    const { ctx, stored } = makeCtx();
    expect(await callError(ctx, name, args)).toContain(msg);
    expect(stored.size).toBe(0); // no copy marker written before refusal
  });
  it.each([["adopt_folder", { prefix: "content-files/qbank/cardio/", cursor: 123 }],
           ["copy_prefix", { from: "content-files/qbank/a/", to: "content-files/qbank/b/", cursor: 123 }]])(
    "%s refuses a non-string cursor instead of rescanning from the top", async (name, args) => {
      const { ctx } = makeCtx();
      expect(await callError(ctx, name, args)).toContain("cursor must be a non-empty string");
    });
});

describe("analytics/audit/ticket windows", () => {
  it.each([14, 0, -1, 7.5, "7", null])("get_analytics_overview refuses days=%s, never reads 7", async (days) => {
    const { ctx, calls } = makeCtx();
    expect(await callError(ctx, "get_analytics_overview", { days })).toContain("days must be 1, 7 or 30");
    expect(calls.analytics).toEqual([]);
  });
  it("get_analytics_overview omitted/valid days behave as before", async () => {
    const { ctx, calls } = makeCtx();
    await call(ctx, "get_analytics_overview", {});
    await call(ctx, "get_analytics_overview", { days: 30 });
    expect(calls.analytics).toEqual([7, 30]);
  });
  it.each(BAD_WINDOWS)("get_js_errors refuses days=%s", async (_l, days) => {
    const { ctx, calls } = makeCtx();
    expect(await callError(ctx, "get_js_errors", { days })).toContain("days must be an integer from 1 to 30");
    expect(calls.jsErrors).toEqual([]);
  });
  it("get_js_errors refuses an over-cap limit", async () => {
    const { ctx } = makeCtx();
    expect(await callError(ctx, "get_js_errors", { limit: 101 })).toContain("limit must be an integer from 1 to 100");
  });
  it("get_audit_trail refuses a bad page and a non-string action, not widen", async () => {
    const { ctx, calls } = makeCtx();
    expect(await callError(ctx, "get_audit_trail", { page: 0 })).toContain("page must be an integer");
    expect(await callError(ctx, "get_audit_trail", { action: 123 })).toContain("action must be a non-empty string");
    expect(await callError(ctx, "get_audit_trail", { action: "  " })).toContain("action must be a non-empty string");
    expect(calls.audit).toEqual([]);
    const ok = await call(ctx, "get_audit_trail", { action: " mcp_publish_content " });
    expect(ok.isError).toBeFalsy();
    expect(calls.audit).toEqual([{ page: 1, action: "mcp_publish_content" }]);
  });
  it.each(BAD_WINDOWS)("list_tickets refuses limit=%s", async (_l, limit) => {
    const { ctx } = makeCtx();
    expect(await callError(ctx, "list_tickets", { limit })).toContain("limit must be an integer from 1 to 50");
  });
});

describe("article metadata must refuse, not coerce or drop", () => {
  it.each([
    [{ readTimeMin: 0 }, "readTimeMin"], [{ readTimeMin: 601 }, "readTimeMin"],
    [{ readTimeMin: "5" }, "readTimeMin"], [{ title: 123 }, "title"],
    [{ specialty: null }, "specialty"], [{ tags: "cardio" }, "tags"],
    [{ tags: ["ok", 7] }, "tags"], [{ lang: "fr" }, "lang"], [{ lang: 7 }, "lang"],
  ])("refuses %o before writing the sidecar", async (extra, field) => {
    const { ctx, stored } = makeCtx();
    expect(await callError(ctx, "update_article_metadata", { path: "cardio/asthma.md", ...extra })).toContain(field);
    expect(stored.size).toBe(0);
  });
  it("valid metadata still writes", async () => {
    const { ctx, stored } = makeCtx();
    const r = await call(ctx, "update_article_metadata",
      { path: "cardio/asthma.md", title: " Asthma ", readTimeMin: 5, tags: ["lungs"], lang: "ar" });
    expect(r.isError).toBeFalsy();
    expect(JSON.parse([...stored.values()][0])).toMatchObject({ title: "Asthma", readTimeMin: 5, tags: ["lungs"], lang: "ar" });
  });
});

describe("admin/student windows and selectors", () => {
  it.each(BAD_WINDOWS)("list_users refuses limit=%s", async (_l, limit) => {
    const { ctx } = makeCtx();
    expect(await callError(ctx, "list_users", { limit })).toContain("limit must be an integer from 1 to 100");
  });
  it.each([
    [{ page: 0 }, "page"], [{ q: 123 }, "q"], [{ role: "superuser" }, "role"],
    [{ sort: "random" }, "sort"], [{ cohortId: 123 }, "cohortId"], [{ cohortId: " " }, "cohortId"],
  ])("list_users refuses %o instead of widening", async (args, field) => {
    const { ctx } = makeCtx();
    expect(await callError(ctx, "list_users", args)).toContain(field);
  });
  it("list_users valid call behaves as before", async () => {
    const { ctx } = makeCtx();
    const r = await call(ctx, "list_users", { role: "student", sort: "name", limit: 10, page: 1 });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ page: 1, limit: 10 });
  });
  it.each([
    ["sync_read", { limitPerKind: 501 }, "limitPerKind"],
    ["sync_read", { kinds: "notes" }, "kinds"],
    ["sync_read", { kinds: [] }, "kinds"],
    ["sync_read", { kinds: ["notes", 7] }, "kinds"],
    ["tracker_summary", { itemLimit: 0 }, "itemLimit"],
    ["tracker_summary", { boardId: 123 }, "boardId"],
    ["notes_search", { query: "x", limit: "10" }, "limit"],
    ["content_search", { query: "x", limit: 41 }, "limit"],
    ["content_search", { query: "x", categories: "qbank" }, "categories"],
    ["content_search", { query: "x", categories: [] }, "categories"],
    ["search_published_questions", { query: "x", limit: 0 }, "limit"],
    ["search_published_questions", { query: "x", offset: -1 }, "offset"],
    ["search_published_questions", { query: "x", categories: "qbank" }, "categories"],
    ["question_read", { category: "qbank", packPath: "a/b", count: 0 }, "count"],
    ["question_read", { category: "qbank", packPath: "a/b", offset: 1.5 }, "offset"],
    ["attempt_summary", { limit: null }, "limit"],
    ["attempt_summary", { packUid: 123 }, "packUid"],
  ])("%s refuses %o", async (name, args, field) => {
    const { ctx, calls } = makeCtx();
    expect(await callError(ctx, name, args)).toContain(field);
    expect(calls.syncRead).toEqual([]); // refused before reading personal data
  });
  it("sync_read omitted kinds/limit still defaults to all kinds", async () => {
    const { ctx, calls } = makeCtx();
    const r = await call(ctx, "sync_read", {});
    expect(r.isError).toBeFalsy();
    expect(calls.syncRead[0].length).toBeGreaterThan(1);
  });
});
