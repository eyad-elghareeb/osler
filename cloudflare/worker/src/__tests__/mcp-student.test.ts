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
      // The planner's real record shape (src/lib/osler/tracker/types.ts):
      // a board carries its grouping + subjects + fields, a card carries a
      // status, ONE due date and its checklist rows inline.
      "bd-1": {
        id: "bd-1",
        type: "board",
        title: "Cardio block",
        subjects: [{ id: "sub-1", label: "Medicine", color: "primary" }],
        fields: [],
        prefs: { groupBy: "status", view: "kanban" },
        createdAt: 1730000000000,
        updatedAt: 1730000000001,
      },
      "it-1": { id: "it-1", type: "item", boardId: "bd-1", title: "AFib pack", status: "not_started", subjectId: "sub-1", fieldValues: {}, dueDate: "2099-01-01", todos: [], links: [], notes: "", order: 1, createdAt: 1730000000001, updatedAt: 1730000000004 },
      "it-2": { id: "it-2", type: "item", boardId: "bd-1", title: "Old overdue item", status: "not_started", subjectId: null, fieldValues: {}, dueDate: "2020-01-01", todos: [{ id: "td-1", text: "Read the chapter", done: false }], links: [], notes: "", order: 2, createdAt: 1730000000002, updatedAt: 1730000000005 },
      "it-3": { id: "it-3", type: "item", boardId: "bd-1", title: "Done item", status: "done", subjectId: "sub-1", fieldValues: {}, dueDate: null, todos: [], links: [], notes: "", order: 3, createdAt: 1730000000003, updatedAt: 1730000000006 },
      "it-4": {
        id: "it-4",
        type: "item",
        boardId: "bd-1",
        title: "Pack with checklist",
        status: "in_progress",
        subjectId: null,
        fieldValues: {},
        dueDate: null,
        todos: [
          { id: "td-2", text: "Watch the lecture", done: false },
          { id: "td-3", text: "Make flashcards", done: false, parentId: "td-2" },
        ],
        links: [],
        notes: "",
        createdAt: 1730000000004,
        updatedAt: 1730000000007,
      },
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
  // Real manifest shape: every node carries items ([] on a leaf), a
  // trailing-slash path, and files (empty on a grouping folder).
  setIntoMap("m1", [
    { title: "Cardiology", path: "cardiology/", files: [], items: [{ title: "AFib essentials", uid: "pk-afib", type: "quiz", path: "cardiology/afib/", files: ["pack.json"], items: [], questionCount: 24 }] },
    { title: "Endocrinology", path: "endocrinology/", files: [], items: [] },
  ], "qbank");
  setIntoMap("m2", [{ title: "Pharm deck", uid: "dc-pharm", type: "flashcard", path: "pharm/", files: ["deck.json"], items: [], itemCount: 40 }], "flashcard");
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

  it("sync_write refuses an unreadable OCC token instead of writing unguarded", async () => {
    // The old sanitize filtered these out and wrote with no guard,
    // while the agent believed a concurrent device write would 409.
    for (const sinceByKind of [{ notes: "1730100000000" }, { Notes: 1730100000000 }, { notes: -1 }]) {
      const write = vi.fn(async () => ({ response: {}, quota: { usedBytes: 1, limitBytes: 10 } }));
      const ctx = makeStudentCtx({ syncWrite: write });
      const r = await call(ctx, "tools/call", {
        name: "sync_write",
        arguments: { records: { notes: { "nt-9": { title: "N", updatedAt: 1 } } }, sinceByKind },
      });
      expect(r.result.isError).toBe(true);
      expect(r.result.content[0].text).toContain("sinceByKind");
      expect(write).not.toHaveBeenCalled();
    }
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

  it("sync_write normalizes a numeric-string updatedAt to a number", async () => {
    // The client's normalizer only accepts a NUMBER updatedAt — a string
    // would be stored on the server and then dropped by every device.
    const write = vi.fn(async () => ({ response: { updatedAt: 99, accepted: { notes: 1 } }, quota: { usedBytes: 1, limitBytes: 10 } }));
    const ctx = makeStudentCtx({ syncWrite: write });
    await tool(ctx, "sync_write", { records: { notes: { "nt-9": { title: "N", updatedAt: "1730000000000" } } } });
    expect(write).toHaveBeenCalledWith({ notes: { "nt-9": expect.objectContaining({ updatedAt: 1730000000000 }) } }, expect.anything());
    const sent = write.mock.calls[0][0].notes["nt-9"].updatedAt;
    expect(typeof sent).toBe("number");
  });

  it("sync_write refuses a tracker row keyed under another id", async () => {
    // The client keys a tracker row by the row's OWN id and drops a record
    // whose key disagrees — such a write would land and never arrive.
    const write = vi.fn(async () => ({ response: { updatedAt: 1, accepted: {} }, quota: { usedBytes: 1, limitBytes: 10 } }));
    const ctx = makeStudentCtx({ syncWrite: write });
    const r = await call(ctx, "tools/call", {
      name: "sync_write",
      arguments: { records: { tracker: { "it-1": { id: "it-2", type: "item", boardId: "bd-1", title: "x", updatedAt: 1 } } } },
    });
    expect(r.result.isError).toBe(true);
    expect(r.result.content[0].text).toContain("it-2");
    expect(write).not.toHaveBeenCalled();
  });

  it("tracker_summary reports the board's own grouping lanes, counts and cards", async () => {
    const out = (await tool(makeCtx(), "tracker_summary")).structuredContent;
    expect(out.boards).toHaveLength(1);
    expect(out.boards[0]).toMatchObject({ id: "bd-1", title: "Cardio block", groupBy: "status", items: 4, done: 1 });
    expect(out.boards[0].lanes).toEqual([
      { lane: "status:not_started", title: "Not started", items: 2, done: 0 },
      { lane: "status:in_progress", title: "In progress", items: 1, done: 0 },
      { lane: "status:done", title: "Done", items: 1, done: 1 },
    ]);
    // The overdue card is flagged by its due date, not by a from/to range.
    expect(out.totals.overdue).toBe(1);
    expect(out.totals.cards).toBe(4);
    const card = out.boards[0].cards.find((c: any) => c.id === "it-4");
    expect(card).toMatchObject({ lane: "status:in_progress", checklist: { done: 0, total: 2 }, subtasks: 1 });
    // The cards carry the ids tracker_organize addresses.
    expect(out.boards[0].cards.map((c: any) => c.id)).toEqual(expect.arrayContaining(["it-1", "it-2", "it-3", "it-4"]));
  });

  it("tracker_summary derives lanes from the board's grouping (subject / due)", async () => {
    const ctx = makeStudentCtx({
      syncRead: async () => ({
        docs: {
          tracker: {
            updatedAt: 1,
            records: {
              "bd-2": { id: "bd-2", type: "board", title: "By subject", subjects: [{ id: "sub-9", label: "Cards" }], fields: [], prefs: { groupBy: "subject" }, updatedAt: 1 },
              "it-9": { id: "it-9", type: "item", boardId: "bd-2", title: "With subject", status: "not_started", subjectId: "sub-9", fieldValues: {}, dueDate: null, todos: [], updatedAt: 1 },
              "it-8": { id: "it-8", type: "item", boardId: "bd-2", title: "No subject", status: "not_started", subjectId: null, fieldValues: {}, dueDate: null, todos: [], updatedAt: 1 },
            },
          },
        },
        quota: { usedBytes: 1, limitBytes: 2 },
      }),
    });
    const out = (await tool(ctx, "tracker_summary")).structuredContent;
    expect(out.boards[0].groupBy).toBe("subject");
    expect(out.boards[0].lanes).toEqual([
      { lane: "subject:sub-9", title: "Cards", items: 1, done: 0 },
      { lane: "subject:unassigned", title: "No subject", items: 1, done: 0 },
    ]);
    expect(out.boards[0].cards.map((c: any) => c.lane)).toEqual(["subject:sub-9", "subject:unassigned"]);
  });

  it("tracker_organize moves a card between lanes, renames, promotes a checklist row and tombstones with cascade", async () => {
    const write = vi.fn(async (body: any) => ({ response: { updatedAt: 1234 }, quota: { usedBytes: 1, limitBytes: 2 } }));
    const ctx = makeStudentCtx({ syncWrite: write });
    const out = (await tool(ctx, "tracker_organize", {
      move: [{ id: "it-1", lane: "status:done" }],
      rename: [{ id: "it-2", title: "Rescued item" }],
      promote: [{ id: "it-4", todoId: "td-2" }],
      delete: ["bd-1"],
    })).structuredContent;
    expect(out.applied).toEqual(expect.arrayContaining(["it-1", "it-2", "it-4", "bd-1"]));
    const body = write.mock.calls[0][0].tracker;
    // A lane move writes the card's real status (the drag ticks the checklist).
    expect(body["it-1"].status).toBe("done");
    expect(body["it-2"].title).toBe("Rescued item");
    // Promoting a checklist row turns it into its own card — the row leaves
    // the source card and its own subtasks travel with it (the app's rule).
    expect(body["it-4"].todos.map((t: any) => t.id)).toEqual([]);
    const spawned = out.applied.find((id: string) => id.startsWith("it-") && !["it-1", "it-2", "it-3", "it-4"].includes(id));
    expect(spawned).toBeTruthy();
    expect(body[spawned]).toMatchObject({ type: "item", boardId: "bd-1", title: "Watch the lecture" });
    expect(body[spawned].id).toBe(spawned);
    expect(body[spawned].todos.map((t: any) => t.id)).toEqual(["td-3"]);
    // Deleting a board cascades to its cards in the SAME write.
    for (const id of ["bd-1", "it-1", "it-2", "it-3", "it-4"]) expect(body[id].deletedAt).toBeTypeOf("number");
    expect(write.mock.calls[0][1]).toEqual({ sinceByKind: { tracker: 1730100001000 } });
  });

  it("tracker_organize refuses edits that do not fit the planner's model", async () => {
    const write = vi.fn(async () => ({ response: { updatedAt: 1 }, quota: { usedBytes: 0, limitBytes: 1 } }));
    const ctx = makeStudentCtx({ syncWrite: write });
    const out = (await tool(ctx, "tracker_organize", {
      setDueDate: [{ id: "it-1", dueDate: "next tuesday" }],
      move: [{ id: "it-2", lane: "subject:sub-1" }],
      reschedule: [{ id: "it-3", from: "2026-01-01", to: "2026-02-01" }],
      promote: ["it-4"],
    })).structuredContent;
    expect(out.applied).toHaveLength(0);
    expect(out.skipped.map((s: any) => s.reason).join(" | ")).toContain("YYYY-MM-DD");
    expect(out.skipped.map((s: any) => s.reason).join(" | ")).toContain("groups by status");
    expect(out.skipped.map((s: any) => s.reason).join(" | ")).toContain("ONE due date");
    expect(write).not.toHaveBeenCalled();
  });

  it("tracker_organize ticks a checklist row and sets a due date", async () => {
    const write = vi.fn(async () => ({ response: { updatedAt: 1 }, quota: { usedBytes: 0, limitBytes: 1 } }));
    const ctx = makeStudentCtx({ syncWrite: write });
    await tool(ctx, "tracker_organize", {
      toggleTodo: [{ id: "it-4", todoId: "td-2", done: true }],
      setDueDate: [{ id: "it-1", dueDate: "2026-12-24" }],
    });
    const body = write.mock.calls[0][0].tracker;
    expect(body["it-4"].todos.find((t: any) => t.id === "td-2").done).toBe(true);
    expect(body["it-1"].dueDate).toBe("2026-12-24");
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
    expect(out.results[0]).toMatchObject({ category: "qbank", uid: "pk-afib", path: "cardiology/afib/", counts: { questions: 24 } });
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
      // An empty path is the CATEGORY ROOT — reading it would sweep every
      // pack in the category instead of the one the caller named.
      { category: "qbank", packPath: "" },
    ]) {
      const r = await call(ctx, "tools/call", { name: "question_read", arguments: args });
      expect(r.result.isError).toBe(true);
    }
  });

  it("question_read stays inside the named pack — a folder path cannot reach the packs below it", async () => {
    const ctx = makeCtx();
    // "cardiology/" holds no data files of its own; the packs live in the
    // folders below it. The listing must not walk into them.
    const r = await call(ctx, "tools/call", { name: "question_read", arguments: { category: "qbank", packPath: "cardiology" } });
    expect(r.result.isError).toBe(true);
    expect(JSON.stringify(r.result.content[0].text)).not.toContain("Mobitz");
  });
});
