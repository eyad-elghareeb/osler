import { describe, it, expect, vi } from "vitest";
import { handleRpc } from "../mcp/rpc";
import { findTool, type McpCtx } from "../mcp/tools";
import { ledgerFrom } from "../backfill-scope";

// The student-scope suite: pure tests against stub host bindings. The sync
// tools are bound by the host (index.ts wires the worker's real sync
// machinery); here the stubs mirror that contract exactly.

const SYNC_DOCS = {
  notes: {
    updatedAt: 1730100000000,
    records: {
      "nt-1": { title: "Cushing syndrome", body: "hypercortisolism triad: weight gain, striae, buffalo hump", tags: ["endo"], updatedAt: 1730000000001 },
      "nt-2": { title: "TODO", body: "review dKA", tags: [], updatedAt: 1730000000002 },
      "nt-3": { title: "deleted", body: "x", deletedAt: 1730000000003, updatedAt: 1730000000003 },
    },
  },
  tracker: {
    updatedAt: 1730100001000,
    records: {
      "bd-1": { title: "Cardio block", lanes: [{ id: "lane-todo", title: "To do" }, { id: "lane-done", title: "Done" }], updatedAt: 1730000000001 },
      "it-1": { boardId: "bd-1", laneId: "lane-todo", title: "AFib pack", done: false, from: "2027-01-01T09:00", to: "2027-01-08T10:00", order: 1, updatedAt: 1730000000004 },
      "it-2": { boardId: "bd-1", laneId: "lane-todo", title: "Old overdue item", done: false, to: "2020-01-01T08:00", order: 2, updatedAt: 1730000000005 },
      "it-3": { boardId: "bd-1", laneId: "lane-done", title: "Done item", done: true, order: 3, updatedAt: 1730000000006 },
      "it-4": { boardId: "bd-1", laneId: "lane-todo", title: "Subtask", done: false, parentId: "it-1", updatedAt: 1730000000007 },
    },
  },
  sessions: {
    updatedAt: 1730100002000,
    records: {
      "se-1": { packUid: "pk-afib", packTitle: "AFib pack", engine: "quiz", mode: "tutor", totalQuestions: 10, answeredCount: 10, correctCount: 8, startedAt: 1730000100000, completedAt: 1730000300000, updatedAt: 1730000300001 },
      "se-2": { packUid: "pk-afib", packTitle: "AFib pack", engine: "quiz", mode: "timed", totalQuestions: 10, answeredCount: 4, correctCount: 1, startedAt: 1730000400000, completedAt: 1730000700000, updatedAt: 1730000700001 },
      "se-3": { packUid: "pk-cardio", packTitle: "Cardio mix", engine: "quiz", mode: "tutor", totalQuestions: 5, answeredCount: 5, correctCount: 2, startedAt: 1730000800000, completedAt: 1730000900000, updatedAt: 1730000900001 },
    },
  },
};

const PACK_JSON = JSON.stringify({
  questions: [
    { id: "q1", question: "First-line for stable VT?", options: ["Amiodarone", "Adenosine", "Atropine", "Adrenaline"], correct: 0, explanation: "Stable VT: amiodarone." },
    { id: "q2", question: "Peer-reviewed AF rate control", options: ["BB", "None"], correct: 0, explanation: "Beta blockers first." },
  ],
  emqs: [
    {
      id: "emq-1",
      theme: "Arrhythmia dx",
      options: ["AF", "VT", "SVT"],
      stems: [
        { id: "s1", question: "Irregularly irregular, no p waves", correct: 0 },
        { id: "s2", question: "Broad complex regular", correct: 1 },
      ],
    },
  ],
});

function makeEnv() {
  const stored = new Map<string, string>();
  const setIntoMap = (base: string, items: Array<Record<string, unknown>>, category: string) => {
    stored.set(`content-manifests/${category}/manifest.json`, JSON.stringify({ category, items }));
  };
  setIntoMap("m1", [
    { title: "Cardiology", path: "cardiology", items: [{ title: "AFib essentials", uid: "pk-afib", type: "quiz", path: "cardiology/afib", questionCount: 24 }] },
    { title: "Endocrinology", path: "endocrinology", items: [] },
  ], "qbank");
  setIntoMap("m2", [{ title: "Pharm deck", uid: "dc-pharm", type: "flashcard", path: "pharm", itemCount: 40 }], "flashcard");
  stored.set("content-files/qbank/cardiology/afib/pack.json", PACK_JSON);
  stored.set(
    "content-files/qbank/cardiology/blocks/a.json",
    JSON.stringify({
      questions: [
        { id: "bq1", question: "Mobitz I or II?", options: ["I", "II"], correct: 0 },
        { id: "bq2", question: "First block PR interval", options: [">200 ms", "<100 ms"], correct: 0 },
        { id: "bq3", question: "Third-degree block finding", options: ["AV dissociation", "Sinus rhythm"], correct: 0 },
      ],
    }),
  );
  stored.set(
    "content-files/qbank/cardiology/blocks/b.json",
    JSON.stringify({
      questions: [
        { id: "bq4", question: "Block needing a pacemaker?", options: ["Complete", "First"], correct: 0 },
        { id: "bq5", question: "Syncope with block suggests", options: ["High-grade block", "Dehydration"], correct: 0 },
        { id: "bq6", question: "Ischemia-related block", options: ["Possible", "Never"], correct: 0 },
      ],
    }),
  );
  return {
    CONTENT: {
      get: async (key: string) => (stored.has(key) ? { text: async () => stored.get(key)!, httpMetadata: {} } : null),
      put: async (key: string, value: any) => void stored.set(key, String(value)),
      delete: async (key: string) => void stored.delete(key),
      list: async () => ({ objects: Array.from(stored.keys()).filter((k) => k.startsWith("content-files/qbank/cardiology/afib/")).map((k) => ({ key: k })), truncated: false }),
    },
    stored,
  } as unknown as McpCtx["env"];
}

type SyncRead = NonNullable<McpCtx["syncRead"]>;

const defaultWrite = () =>
  vi.fn(async () => ({ response: { updatedAt: 1, accepted: {} }, quota: { usedBytes: 4321, limitBytes: 10_000_000 } }));

function makeHost(overrides: { write?: any } = {}) {
  const read: SyncRead = async (kinds) => {
    const docs: Record<string, any> = {};
    for (const k of kinds) if (SYNC_DOCS[k as keyof typeof SYNC_DOCS]) docs[k] = SYNC_DOCS[k as keyof typeof SYNC_DOCS];
    return { docs, quota: { usedBytes: 4321, limitBytes: 10_000_000 } };
  };
  return { read, write: overrides.write ?? defaultWrite() };
}

function makeCtx(scope: "student" | "admin" = "student", overrides: Partial<McpCtx> = {}): McpCtx {
  const env = makeEnv();
  const host = makeHost({ write: (overrides as any).syncWrite });
  const saved = (env as any).stored;
  return {
    env,
    userId: "user-1",
    username: "tester",
    tokenId: "tok-1",
    scope,
    log: { info() {}, warn() {}, error() {} },
    audit: async () => {},
    r2Get: async (key: string) => saved.get(key) ?? null,
    r2GetBinary: async () => null,
    r2Put: async (key: string, text: any) => void saved.set(key, typeof text === "string" ? text : new TextDecoder().decode(text)),
    r2Delete: async (key: string) => void saved.delete(key),
    r2List: async (prefix: string, limit?: number) => {
      const keys = Array.from(saved.keys()).filter((k: string) => k.startsWith(prefix)).sort().slice(0, limit ?? 100);
      return { keys, truncated: false, cursor: undefined };
    },
    ledger: ledgerFrom({}),
    draftKey: (base) => `${base}/draft.json`,
    pendingKey: (base) => `${base}/pending.json`,
    publishedKey: (base) => `${base}/published.json`,
    validateContent: () => [],
    uuid: () => "u" + Math.random().toString(36).slice(2, 8),
    // Student bindings default to the stub host; overrides (spread last)
    // replace any field — including syncWrite for conflict tests.
    syncRead: scope === "student" ? host.read : undefined,
    syncWrite: scope === "student" ? host.write : undefined,
    ...overrides,
  } as McpCtx;
}

function makeStudentCtx(overrides: Partial<McpCtx> = {}): McpCtx {
  return makeCtx("student", overrides);
}

async function call(ctx: McpCtx, method: string, params?: any) {
  const response = await handleRpc(ctx, { jsonrpc: "2.0", id: 1, method, params });
  return response as any;
}

async function tool(ctx: McpCtx, name: string, args?: any) {
  const r = await call(ctx, "tools/call", { name, arguments: args ?? {} });
  return r.result;
}

describe("student scope gating", () => {
  it("initialize for a student names the study assistant and serves student instructions", async () => {
    const r = await call(makeCtx(), "initialize");
    expect(r.result.serverInfo.name).toBe("osler-study-assistant");
    expect(r.result.instructions).toContain("Student Scope MCP");
    expect(r.result.instructions).toContain("No content dumps");
    expect(r.result.instructions).not.toContain("Content Engine Types");
  });

  it("student tools/list carries only the student suite", async () => {
    const r = await call(makeCtx(), "tools/list");
    const names = r.result.tools.map((t: any) => t.name);
    expect(names).toEqual(expect.arrayContaining(["sync_state", "sync_read", "sync_write", "tracker_summary", "tracker_organize", "notes_search", "content_search", "question_read", "attempt_summary"]));
    expect(names).not.toContain("create_content_pack");
    expect(names).not.toContain("read_content_file");
  });

  it("superset: authoring scopes also see the owner-bound student suite", async () => {
    const r = await call(makeCtx("admin"), "tools/list");
    const names = r.result.tools.map((t: any) => t.name);
    expect(names).toContain("sync_state");
    expect(names).toContain("create_content_pack");
    // every suite tool is available to all three scopes; each call is owner-bound to the
    // token's own user regardless of tier, so higher tiers never read anyone else's data
    expect(findTool("sync_state")!.scopes).toEqual(["admin", "content_admin", "student"]);
    expect(findTool("tracker_organize")!.scopes).toContain("content_admin");
  });
});

describe("sync-backed organizer", () => {
  it("sync_state reports live counts (tombstones excluded) and quota", async () => {
    const ctx = makeCtx();
    const out = await tool(ctx, "sync_state");
    expect(out.structuredContent.kinds.find((k: any) => k.kind === "notes")).toMatchObject({ records: 2 });
    expect(out.structuredContent.kinds.find((k: any) => k.kind === "sessions").records).toBe(3);
    expect(out.structuredContent.quota).toEqual({ usedBytes: 4321, limitBytes: 10_000_000 });
  });

  it("sync_read skips tombstones and honors limitPerKind", async () => {
    const ctx = makeCtx();
    const out = (await tool(ctx, "sync_read", { kinds: ["notes"], limitPerKind: 1 })).structuredContent;
    expect(out.notes.records).toHaveLength(1);
    expect(out.notes.records[0].id).toBe("nt-2"); // newest first
    expect(out.notes.liveCount).toBe(2);
  });

  it("sync_write delegates to the host merge and returns the response", async () => {
    const write = vi.fn(async () => ({ response: { updatedAt: 99, accepted: { notes: 1 } }, quota: { usedBytes: 5000, limitBytes: 10_000_000 } }));
    const ctx = makeStudentCtx({ syncWrite: write });
    const out = (await tool(ctx, "sync_write", { records: { notes: { "nt-9": { title: "New", body: "b", updatedAt: 1 } } }, sinceByKind: { notes: 1730100000000 } })).structuredContent;
    expect(write).toHaveBeenCalledWith({ notes: { "nt-9": expect.objectContaining({ title: "New" }) } }, { sinceByKind: { notes: 1730100000000 } });
    expect(out.ok).toBe(true);
    expect(out.quota.usedBytes).toBe(5000);
  });

  it("sync_write surfaces a 409 as readable guidance, not a silent success", async () => {
    const err: any = new Error("conflict");
    err.status = 409;
    err.payload = { serverUpdatedAt: { notes: 1730100099999 } };
    const write = vi.fn(async () => { throw err; });
    const ctx = makeStudentCtx({ syncWrite: write });
    const r = await call(ctx, "tools/call", { name: "sync_write", arguments: { records: { notes: { "nt-1": { updatedAt: 1 } } } } });
    expect(r.result.isError).toBe(true);
    expect(r.result.content[0].text).toContain("409");
    expect(r.result.content[0].text).toContain("1730100099999");
  });

  it("tracker_summary groups lanes with counts and flags overdue items", async () => {
    const out = (await tool(makeCtx(), "tracker_summary")).structuredContent;
    expect(out.boards).toHaveLength(1);
    expect(out.boards[0].lanes).toEqual([
      { laneId: "lane-todo", title: "To do", items: 3, done: 0 },
      { laneId: "lane-done", title: "Done", items: 1, done: 1 },
    ]);
    expect(out.overdueTotal).toBe(1);
  });

  it("tracker_organize patches lanes, renames, and tombstones with cascade", async () => {
    const write = vi.fn(async (body: any) => ({ response: { updatedAt: 1234 }, quota: { usedBytes: 1, limitBytes: 2 } }));
    const ctx = makeStudentCtx({ syncWrite: write });
    const out = (await tool(ctx, "tracker_organize", {
      move: [{ id: "it-1", laneId: "lane-done" }],
      rename: [{ id: "it-2", title: "Rescued item" }],
      promote: ["it-4"],
      delete: ["bd-1"],
    })).structuredContent;
    expect(out.applied).toEqual(expect.arrayContaining(["it-1", "it-2", "it-4", "bd-1", ...out.applied.filter((id: string) => id.startsWith("it-") && id !== "it-1" && id !== "it-2" && id !== "it-4")]));
    const body = write.mock.calls[0][0].tracker;
    expect(body["it-1"]).toMatchObject({ laneId: "lane-done" });
    expect(body["it-2"].title).toBe("Rescued item");
    expect(body["it-4"].parentId).toBeUndefined();
    for (const id of ["bd-1", "it-1", "it-2", "it-3", "it-4"]) expect(body[id].deletedAt).toBeTypeOf("number");
    expect(write.mock.calls[0][1]).toEqual({ sinceByKind: { tracker: 1730100001000 } });
  });

  it("tracker_organize skips unknown ids instead of inventing records", async () => {
    const write = vi.fn(async () => ({ response: {}, quota: { usedBytes: 0, limitBytes: 1 } }));
    const ctx = makeStudentCtx({ syncWrite: write });
    const out = (await tool(ctx, "tracker_organize", { rename: [{ id: "nope", title: "X" }] })).structuredContent;
    expect(out.applied).toHaveLength(0);
    expect(out.skipped[0]).toMatchObject({ id: "nope" });
    expect(write).not.toHaveBeenCalled();
  });
});

describe("notes + attempts", () => {
  it("notes_search matches title/body/tags and never tombstoned rows", async () => {
    const ctx = makeCtx();
    const out = (await tool(ctx, "notes_search", { query: "cOrTiSoL" })).structuredContent;
    expect(out.notes).toHaveLength(1);
    expect(out.notes[0]).toMatchObject({ id: "nt-1", title: "Cushing syndrome", body: expect.stringContaining("cortisol") });
  });

  it("attempt_summary computes accuracy aggregates and per-attempt rows", async () => {
    const out = (await tool(makeCtx(), "attempt_summary")).structuredContent;
    expect(out.attempts).toHaveLength(3);
    expect(Math.round(out.aggregates.accuracy)).toBe(58); // 11/19
    expect(out.aggregates.attemptedPacks).toBe(2);
    expect(out.attempts.find((a: { id: string }) => a.id === "se-1")).toMatchObject({ packTitle: "AFib pack", accuracy: 80, mode: "tutor" });
  });
});

describe("capped content reads", () => {
  it("content_search walks manifest indexes only — leaf nodes, no bodies", async () => {
    const ctx = makeCtx();
    const out = (await tool(ctx, "content_search", {})).structuredContent;
    const titles = out.results.map((r: any) => r.title);
    expect(new Set(titles)).toEqual(new Set(["AFib essentials", "Pharm deck"]));
    expect(out.results[0]).toMatchObject({ category: "qbank", uid: "pk-afib", path: "cardiology/afib", counts: { questions: 24 } });
  });

  it("content_search filters by title and category", async () => {
    const ctx = makeCtx();
    const out = (await tool(ctx, "content_search", { query: "afib", categories: ["qbank"] })).structuredContent;
    expect(out.results.map((r: any) => r.title)).toEqual(["AFib essentials"]);
  });

  it("question_read returns redacted stems by default, honors count+offset, max 5", async () => {
    const ctx = makeCtx();
    const red = (await tool(ctx, "question_read", { category: "qbank", packPath: "cardiology/afib" })).structuredContent;
    expect(red.returned).toBe(2);
    expect(red.truncated).toBeUndefined(); // one file holds the whole pack — the walk exhausted naturally
    expect(red.totalStems).toBe(4); // 2 questions + 2 EMQ stems, exhaustively known
    const flat = JSON.stringify(red.stems);
    expect(flat).not.toContain("explanation");
    expect(flat).not.toContain('"correct"');
    // offset pages keep walking until the window is served: stem 3 is the first EMQ stem
    expect((await tool(ctx, "question_read", { category: "qbank", packPath: "cardiology/afib", offset: 2 })).structuredContent.stems[0].question).toContain("Irregularly irregular");
    const rev = (await tool(ctx, "question_read", { category: "qbank", packPath: "cardiology/afib", count: 99, reveal: true })).structuredContent;
    expect(rev.returned).toBe(4);
    expect(rev.truncated).toBeUndefined();
    expect(JSON.stringify(rev.stems)).toContain("Beta blockers first");
  });

  it("question_read stops reading pack files once the page window is filled (anti-bulk)", async () => {
    const ctx = makeCtx();
    // blocks/ has two files × 3 stems; a 2-stem page must never see b.json
    const page = (await tool(ctx, "question_read", { category: "qbank", packPath: "cardiology/blocks", count: 2 })).structuredContent;
    expect(page.returned).toBe(2);
    expect(page.truncated).toBe(true);
    expect(page.totalStems).toBeNull();
    expect(JSON.stringify(page.stems)).not.toContain("bq4");
    const full = (await tool(ctx, "question_read", { category: "qbank", packPath: "cardiology/blocks", count: 99 })).structuredContent;
    expect(full.truncated).toBeUndefined();
    expect(full.totalStems).toBe(6);
    expect(full.returned).toBe(5); // hard cap
  });

  it("question_read without reveal cannot be turned into a bulk dump (capped at 5)", async () => {
    const ctx = makeCtx();
    const r = await call(ctx, "tools/call", { name: "question_read", arguments: { category: "qbank", packPath: "cardiology/afib", count: 500 } });
    expect(r.result.structuredContent.returned).toBe(4); // everything the small pack holds, still ≤ the 5-stem cap
  });

  it("rejects unknown categories and unsafe pack paths", async () => {
    const ctx = makeCtx();
    for (const args of [
      { category: "exam", packPath: "x/" },
      { category: "qbank", packPath: "../escape/" },
      { category: "qbank", packPath: "a//b/" },
    ]) {
      const r = await call(ctx, "tools/call", { name: "question_read", arguments: args });
      expect(r.result.isError).toBe(true);
    }
  });
});
