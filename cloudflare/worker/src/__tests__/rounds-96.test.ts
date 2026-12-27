import { describe, it, expect, vi } from "vitest";
import { handleRpc } from "../mcp/rpc";
import type { McpCtx } from "../mcp/tools";
import { ledgerFrom } from "../backfill-scope";

// Round 96: the student MCP suite is the last one whose selectors still
// coerce, drop or widen (exam was #762, admin #763). String(args.query)
// read query:["digoxin"] as a search and query:null as "list my recent
// notes" (bodies included); a typo'd argument beside valid ones answered
// ok doing something else (sync_read {kind:[...]} read EVERY kind of the
// owner's personal data, tracker_organize {delet:[id]} answered ok:true
// "Nothing changed", sync_write with a typo'd OCC token wrote unguarded);
// delete:[["it-1"]] coerced to the real card and deleted it; a setSubject
// op with no subjectId cleared the subject; and a sync_write record whose
// updatedAt was present but unusable ("garbage", null, {}) was stamped
// with Date.now(), so the typo'd row won last-writer-wins over the
// student's newer device data. Omitted stays the one spelling of
// "no selector", documented nulls/empties keep their meaning, and
// validation runs before any sync/R2 read so a refused call costs nothing.

const DOCS: Record<string, any> = {
  notes: {
    updatedAt: 1730100000000,
    records: {
      "nt-1": { id: "nt-1", title: "Cushing syndrome", body: "hypercortisolism", tags: ["endo"], updatedAt: 1730000000001 },
    },
  },
  tracker: {
    updatedAt: 1730100001000,
    records: {
      "bd-1": {
        id: "bd-1", type: "board", title: "Cardio block",
        subjects: [{ id: "sub-1", label: "Medicine", color: "primary" }],
        fields: [{ id: "fld-1", label: "Priority", options: [{ id: "opt-1", label: "High", color: "primary" }] }],
        prefs: { groupBy: "status", view: "kanban" },
        createdAt: 1730000000000, updatedAt: 1730000000001,
      },
      "it-1": {
        id: "it-1", type: "item", boardId: "bd-1", title: "AFib pack", status: "not_started",
        subjectId: "sub-1", fieldValues: { "fld-1": "opt-1" }, dueDate: null,
        todos: [{ id: "td-1", text: "Read", done: false }], links: [], notes: "",
        createdAt: 1730000000001, updatedAt: 1730000000004,
      },
    },
  },
  sessions: {
    updatedAt: 1730100002000,
    records: {
      "se-1": { id: "se-1", packUid: "pk-afib", packTitle: "AFib", engine: "quiz", mode: "tutor", totalQuestions: 10, answeredCount: 10, correctCount: 8, startedAt: 1730000100000, completedAt: 1730000300000, updatedAt: 1730000300001 },
    },
  },
};

function makeCtx() {
  const stored = new Map<string, string>([
    ["content-manifests/qbank/manifest.json", JSON.stringify({ category: "qbank", items: [{ title: "AFib essentials", uid: "pk-afib", type: "quiz", path: "cardiology/afib", questionCount: 24 }] })],
    ["content-files/qbank/cardiology/afib/pack.json", JSON.stringify({ questions: [{ id: "q1", question: "First-line?", options: ["A", "B"], correct: 0 }] })],
  ]);
  const reads: string[][] = [];
  const write = vi.fn(async () => ({ response: { tracker: { updatedAt: 2 }, notes: { updatedAt: 2 } }, quota: { usedBytes: 1, limitBytes: 10 } }));
  const ctx = {
    env: { CONTENT: { get: async () => null, put: async () => {}, delete: async () => {}, list: async () => ({ objects: [], truncated: false }) } },
    userId: "user-1", username: "tester", tokenId: "tok-1", scope: "student", role: "student",
    log: { info() {}, warn() {}, error() {} },
    audit: async () => {},
    r2Get: async (key: string) => stored.get(key) ?? null,
    r2GetBinary: async () => null,
    r2Put: async () => {}, r2Delete: async () => {},
    r2List: async (prefix: string) => ({ keys: [...stored.keys()].filter((k) => k.startsWith(prefix)).sort(), truncated: false }),
    ledger: ledgerFrom({}),
    draftKey: (b: string) => `${b}/draft.json`,
    pendingKey: (b: string) => `${b}/pending.json`,
    publishedKey: (b: string) => `${b}/published.json`,
    validateContent: () => [],
    uuid: () => "uuid-test",
    syncRead: async (kinds: string[]) => {
      reads.push(kinds);
      const docs: Record<string, any> = {};
      for (const k of kinds) if (DOCS[k]) docs[k] = DOCS[k];
      return { docs, quota: { usedBytes: 1, limitBytes: 10 } };
    },
    syncWrite: write,
  } as unknown as McpCtx;
  return { ctx, reads, write };
}

async function call(ctx: McpCtx, name: string, args: any = {}) {
  const r: any = await handleRpc(ctx, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  return r.result;
}
async function callError(ctx: McpCtx, name: string, args: any = {}) {
  const result = await call(ctx, name, args);
  expect(result.isError).toBe(true);
  return String(result.content?.[0]?.text ?? "");
}

describe("student MCP selectors must refuse, not coerce, drop or widen", () => {
  it("a typo'd argument refuses instead of widening or no-oping ok", async () => {
    const { ctx, reads, write } = makeCtx();
    expect(await callError(ctx, "sync_state", { kind: "notes" })).toContain('unknown argument "kind"');
    // kind (singular) used to read every kind of the owner's personal data.
    expect(await callError(ctx, "sync_read", { kind: ["notes"] })).toContain('unknown argument "kind"');
    expect(await callError(ctx, "tracker_summary", { bordId: "bd-1" })).toContain('unknown argument "bordId"');
    // delet used to answer ok:true "Nothing changed".
    expect(await callError(ctx, "tracker_organize", { delet: ["it-1"] })).toContain('unknown argument "delet"');
    expect(await callError(ctx, "notes_search", { qurey: "cushing" })).toContain('unknown argument "qurey"');
    expect(await callError(ctx, "content_search", { categorie: ["qbank"] })).toContain('unknown argument "categorie"');
    expect(await callError(ctx, "search_published_questions", { query: "digoxin", categorie: ["qbank"] })).toContain('unknown argument "categorie"');
    expect(await callError(ctx, "question_read", { category: "qbank", packPath: "cardiology/afib", revea: true })).toContain('unknown argument "revea"');
    expect(await callError(ctx, "attempt_summary", { packUdi: "pk-afib" })).toContain('unknown argument "packUdi"');
    // A typo'd OCC token used to write unguarded while looking guarded.
    expect(await callError(ctx, "sync_write", { records: { notes: { "nt-1": { id: "nt-1", updatedAt: 1730000000009 } } }, since: { notes: 1 } })).toContain('unknown argument "since"');
    expect(reads).toHaveLength(0);
    expect(write).not.toHaveBeenCalled();
  });

  it("sync_read refuses an unknown kind instead of dropping it", async () => {
    const { ctx, reads } = makeCtx();
    expect(await callError(ctx, "sync_read", { kinds: ["notes", "notez"] })).toContain("Unknown kind 'notez'");
    expect(reads).toHaveLength(0);
    const ok = await call(ctx, "sync_read", { kinds: ["notes"] });
    expect(ok.isError).toBeFalsy();
  });

  it("query must be a string: null/array/number never widen or coerce", async () => {
    const { ctx, reads } = makeCtx();
    for (const query of [null, ["cushing"], 42, true, { q: "cushing" }]) {
      expect(await callError(ctx, "notes_search", { query })).toContain("query must be a string");
      expect(await callError(ctx, "content_search", { query })).toContain("query must be a string");
      expect(await callError(ctx, "search_published_questions", { query })).toContain("query must be a string");
    }
    // Blank content_search query is the widen spelling; omit to browse.
    expect(await callError(ctx, "content_search", { query: "  " })).toContain("omit it to browse");
    expect(reads).toHaveLength(0);
    // Documented spellings keep working: notes "" lists recent, omitted
    // content query browses.
    expect((await call(ctx, "notes_search", { query: "" })).isError).toBeFalsy();
    expect((await call(ctx, "content_search", {})).isError).toBeFalsy();
    expect((await call(ctx, "notes_search", { query: "cushing" })).structuredContent.total).toBe(1);
  });

  it("question_read refuses a coerced category/packPath", async () => {
    const { ctx } = makeCtx();
    expect(await callError(ctx, "question_read", { category: ["qbank"], packPath: "cardiology/afib" })).toContain("category must be a string");
    expect(await callError(ctx, "question_read", { category: null, packPath: "cardiology/afib" })).toContain("category must be a string");
    expect(await callError(ctx, "question_read", { category: "qbank", packPath: ["cardiology/afib"] })).toContain("packPath must be a string");
    expect(await callError(ctx, "question_read", { category: "qbank", packPath: 42 })).toContain("packPath must be a string");
    const ok = await call(ctx, "question_read", { category: "qbank", packPath: "cardiology/afib" });
    expect(ok.isError).toBeFalsy();
    expect(ok.structuredContent.returned).toBe(1);
  });

  it("boardId/packUid are exact: padded ids refuse, not trim-match", async () => {
    const { ctx, reads } = makeCtx();
    expect(await callError(ctx, "tracker_summary", { boardId: " bd-1 " })).toContain("boardId must be a non-empty string");
    expect(await callError(ctx, "attempt_summary", { packUid: " pk-afib " })).toContain("packUid must be a non-empty string");
    expect(reads).toHaveLength(0);
    expect((await call(ctx, "tracker_summary", { boardId: "bd-1" })).isError).toBeFalsy();
    expect((await call(ctx, "attempt_summary", { packUid: "pk-afib" })).isError).toBeFalsy();
  });

  it("tracker_organize refuses a non-array op list before reading or writing", async () => {
    const { ctx, reads, write } = makeCtx();
    // delete as a bare string used to drop silently: ok, nothing changed.
    expect(await callError(ctx, "tracker_organize", { delete: "it-1" })).toContain("delete must be an array");
    expect(await callError(ctx, "tracker_organize", { rename: { id: "it-1", title: "X" } })).toContain("rename must be an array");
    expect(await callError(ctx, "tracker_organize", { move: null })).toContain("move must be an array");
    expect(reads).toHaveLength(0);
    expect(write).not.toHaveBeenCalled();
  });

  it("tracker_organize skips coerced ids instead of editing the real card", async () => {
    const { ctx, write } = makeCtx();
    // delete:[["it-1"]] String()-coerced to "it-1" and deleted the card.
    const del = await call(ctx, "tracker_organize", { delete: [["it-1"], 42, null] });
    expect(del.isError).toBeFalsy();
    expect(del.structuredContent.applied).toEqual([]);
    expect(del.structuredContent.skipped).toHaveLength(3);
    const ren = await call(ctx, "tracker_organize", { rename: [{ id: ["it-1"], title: "New" }] });
    expect(ren.structuredContent.applied).toEqual([]);
    expect(ren.structuredContent.skipped[0].reason).toContain("id must be a non-empty string");
    const tog = await call(ctx, "tracker_organize", { toggleTodo: [{ id: "it-1", todoId: ["td-1"], done: true }] });
    expect(tog.structuredContent.applied).toEqual([]);
    expect(write).not.toHaveBeenCalled();
    // The exact spelling still applies.
    const ok = await call(ctx, "tracker_organize", { rename: [{ id: "it-1", title: "New" }] });
    expect(ok.structuredContent.applied).toEqual(["it-1"]);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("a missing subjectId/optionId skips; only documented null clears", async () => {
    const { ctx, write } = makeCtx();
    const noSubject = await call(ctx, "tracker_organize", { setSubject: [{ id: "it-1" }] });
    expect(noSubject.structuredContent.applied).toEqual([]);
    expect(noSubject.structuredContent.skipped[0].reason).toContain("subjectId");
    const blankSubject = await call(ctx, "tracker_organize", { setSubject: [{ id: "it-1", subjectId: "" }] });
    expect(blankSubject.structuredContent.applied).toEqual([]);
    const arraySubject = await call(ctx, "tracker_organize", { setSubject: [{ id: "it-1", subjectId: ["sub-1"] }] });
    expect(arraySubject.structuredContent.applied).toEqual([]);
    const noOption = await call(ctx, "tracker_organize", { setFieldValue: [{ id: "it-1", fieldId: "fld-1" }] });
    expect(noOption.structuredContent.applied).toEqual([]);
    const arrayField = await call(ctx, "tracker_organize", { setFieldValue: [{ id: "it-1", fieldId: ["fld-1"], optionId: null }] });
    expect(arrayField.structuredContent.applied).toEqual([]);
    expect(write).not.toHaveBeenCalled();
    const cleared = await call(ctx, "tracker_organize", { setSubject: [{ id: "it-1", subjectId: null }] });
    expect(cleared.structuredContent.applied).toEqual(["it-1"]);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("an unknown key inside an op skips that op, neighbours still apply", async () => {
    const { ctx, write } = makeCtx();
    const out = await call(ctx, "tracker_organize", {
      move: [{ id: "it-1", lane: "status:done", ordr: 3 }],
      rename: [{ id: "it-1", title: "Renamed" }],
    });
    expect(out.structuredContent.skipped.some((s: any) => s.reason.includes('unknown key "ordr"'))).toBe(true);
    expect(out.structuredContent.applied).toEqual(["it-1"]);
    // Only the rename landed: the written row keeps its old status.
    const body = (write.mock.calls[0] as any[])[0];
    expect(body.tracker["it-1"].title).toBe("Renamed");
    expect(body.tracker["it-1"].status).toBe("not_started");
  });

  it("sync_write refuses a present-but-unusable updatedAt instead of stamping now", async () => {
    const { ctx, write } = makeCtx();
    for (const updatedAt of ["garbage", "", null, true, {}, [], 0, -5, Number.NaN]) {
      expect(
        await callError(ctx, "sync_write", { records: { notes: { "nt-1": { id: "nt-1", title: "X", updatedAt } } } }),
      ).toContain("updatedAt");
    }
    expect(write).not.toHaveBeenCalled();
    // Missing still stamps (documented), numeric string still normalizes.
    const stamped = await call(ctx, "sync_write", { records: { notes: { "nt-1": { id: "nt-1", title: "X" } } } });
    expect(stamped.isError).toBeFalsy();
    expect(stamped.structuredContent.stampedUpdatedAt).toBe(1);
    const numeric = await call(ctx, "sync_write", { records: { notes: { "nt-1": { id: "nt-1", title: "X", updatedAt: "1730000000009" } } } });
    expect(numeric.isError).toBeFalsy();
    expect((write.mock.calls[1] as any[])[0].notes["nt-1"].updatedAt).toBe(1730000000009);
  });

  it("sync_write refuses an empty records payload instead of ok no-op", async () => {
    const { ctx, write } = makeCtx();
    expect(await callError(ctx, "sync_write", { records: {} })).toContain("at least one record");
    expect(await callError(ctx, "sync_write", { records: { notes: {} } })).toContain("at least one record");
    expect(write).not.toHaveBeenCalled();
  });
});
