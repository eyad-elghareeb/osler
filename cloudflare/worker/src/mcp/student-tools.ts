/**
 * Student-scope MCP tools — the self-service study-assistant suite.
 *
 * Three hard guarantees, enforced by construction:
 * 1. Everything touches ONLY the token owner's own data. Organize tools go
 *    through the real sync write path (ctx.syncWrite → the worker's
 *    applySyncPush), so they converge with the app's own pushes, honor the
 *    same per-record merge and quota, and poke the student's devices.
 * 2. Published-content reads are capped: content_search lists manifest
 *    indexes only (titles/counts, never bodies); question_read returns a
 *    bounded number of stems with correct answers redacted unless explicitly
 *    revealed. No tool in this suite exposes a whole pack, an article body,
 *    or an unbounded record set.
 * 3. All of it shares the invocation subrequest ledger with the authoring
 *    tools — a study agent can't burn more per call than any other handler.
 *
 * Scope rule (the superset): the suite is visible to authoring scopes too.
 * Every data touch is owner-bound (auth.userId → their own shard), so an
 * admin or content_admin token sees the SAME own-data-only surface — its
 * own planner, its own notes — never another user's. Students keep the
 * suite as their only toolkit; authoring tools stay barred from them.
 */

import { SYNC_KINDS } from "../sync-docs";
import { CATEGORY_TYPE_MAP } from "../r2-keys";
import { ToolError, type McpCtx, type ToolDef } from "./tools";

const str = (description: string) => ({ type: "string", description });
const int = (description: string) => ({ type: "integer", description });

const SYNC_KIND_SET = new Set<string>(SYNC_KINDS);

/** Subrequest-ledger spend for one R2/D1-touching call — student tools obey
 *  the same invocation budget the authoring tools do. */
function spend(ctx: McpCtx, n = 1): void {
  if (ctx.ledger.used + n > ctx.ledger.cap) {
    throw new ToolError(`Out of budget for this invocation (cap ${ctx.ledger.cap} operations) — narrow the request and retry`);
  }
  ctx.ledger.used += n;
}

function requireSync(ctx: McpCtx) {
  if (!ctx.syncRead || !ctx.syncWrite) {
    throw new ToolError("The student sync store is not wired on this instance (missing host binding)");
  }
  return { read: ctx.syncRead, write: ctx.syncWrite };
}

/** Parse + validate a kinds subset against SYNC_KINDS; defaults to all. */
function parseKinds(raw: unknown): string[] {
  if (raw == null) return [...SYNC_KINDS];
  if (!Array.isArray(raw) || raw.length === 0) return [...SYNC_KINDS];
  const kinds = raw.map(String).filter((k) => SYNC_KIND_SET.has(k));
  if (!kinds.length) throw new ToolError(`kinds must be a subset of: ${SYNC_KINDS.join(", ")}`);
  return [...new Set(kinds)];
}

function sanitizeSince(raw: unknown): Record<string, number> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (SYNC_KIND_SET.has(k) && typeof v === "number" && Number.isFinite(v) && v >= 0) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

function clampIntArg(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : NaN;
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

type SyncDoc = { records: Record<string, any>; updatedAt: number };

/** Live (non-tombstoned) record ids of a doc, newest-updated first. */
function liveRows(doc: SyncDoc | undefined): Array<[string, any]> {
  return Object.entries(doc?.records ?? {})
    .filter(([, r]) => r && !r.deletedAt)
    .sort((a, b) => (Number(b[1]?.updatedAt) || 0) - (Number(a[1]?.updatedAt) || 0));
}

const liveCount = (doc: SyncDoc | undefined) => liveRows(doc).length;

/** Publish-destination path guard — manifest node paths only. */
function safePackPath(raw: unknown): string {
  const p = String(raw ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!p || p.includes("..") || p.includes("//")) throw new ToolError("packPath must be a manifest node `path` under the category");
  return p.endsWith("/") ? p : `${p}/`;
}

export const STUDENT_TOOLS: ToolDef[] = [
  {
    name: "sync_state",
    scopes: ["admin", "content_admin", "student"],
    description:
      "Snapshot of the token owner's own synced study data: per-kind live record counts, last-updated tokens and storage quota. Read this FIRST — every other tool works on these kinds, and this tells you which exist.",
    inputSchema: { type: "object", properties: {} },
    async run(ctx) {
      const { read } = requireSync(ctx);
      spend(ctx);
      const { docs, quota } = await read([...SYNC_KINDS]);
      return {
        kinds: SYNC_KINDS.map((kind) => ({ kind, records: liveCount(docs[kind]), updatedAt: docs[kind]?.updatedAt ?? 0 })),
        quota,
        note: "Counts skip deleted rows. updatedAt is the ms token to echo on writes; 0 = never synced.",
      };
    },
  },
  {
    name: "sync_read",
    scopes: ["admin", "content_admin", "student"],
    description:
      "Read the token owner's OWN synced records (personal data — safe to quote). Rows are per-record last-writer-wins protocol records; choose the kinds and a limit rather than looping: tracker items/boards, notes, sessions (attempt history), qbank/flashcards progress, bookmarks/video state, settings, achievements.",
    inputSchema: {
      type: "object",
      properties: {
        kinds: { type: "array", description: `Subset of kinds to read (default all): ${SYNC_KINDS.join(", ")}`, items: str("kind name") },
        limitPerKind: int("Max rows per kind, 1-500 (default 200), newest-updated first"),
      },
    },
    async run(ctx, args) {
      const { read } = requireSync(ctx);
      const kinds = parseKinds(args.kinds);
      const limit = clampIntArg(args.limitPerKind, 1, 500, 200);
      spend(ctx);
      const { docs, quota } = await read(kinds);
      const out: Record<string, unknown> = { quotaNote: "quota.usedBytes covers the kinds read here", quota };
      for (const kind of kinds) {
        if (!docs[kind]) {
          out[kind] = { records: [], updatedAt: 0 };
          continue;
        }
        const rows = liveRows(docs[kind]).slice(0, limit);
        out[kind] = {
          records: rows.map(([id, r]) => ({ id, ...r })),
          liveCount: liveCount(docs[kind]),
          truncated: rows.length < liveCount(docs[kind]),
          updatedAt: docs[kind].updatedAt,
        };
      }
      return out;
    },
  },
  {
    name: "sync_write",
    scopes: ["admin", "content_admin", "student"],
    description:
      "Write records into the token owner's OWN synced documents through the app's own push path — records merge per-row last-writer-wins and the owner's devices pick the change up within seconds. Touch only the rows you change; give each a fresh updatedAt (ms) and copy the rest verbatim from sync_read, echoing the doc's updatedAt in sinceByKind so a concurrent device write is refused (409) instead of overwritten.",
    inputSchema: {
      type: "object",
      properties: {
        records: { type: "object", description: "kind → { recordId: record }, e.g. { notes: { 'nt-abc': { ...rowFromSyncRead, updatedAt: 1730000000000 } } }" },
        sinceByKind: { type: "object", description: "Optional optimistic token per kind: { tracker: <updatedAt you last read> }" },
      },
      required: ["records"],
    },
    async run(ctx, args) {
      const { write } = requireSync(ctx);
      const body = args.records;
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new ToolError("records must be a kind → { id: record } object");
      for (const [kind, rows] of Object.entries(body as Record<string, unknown>)) {
        if (!SYNC_KIND_SET.has(kind)) throw new ToolError(`Unknown kind '${kind}' — one of: ${SYNC_KINDS.join(", ")}`);
        if (!rows || typeof rows !== "object" || Array.isArray(rows)) throw new ToolError(`records['${kind}'] must be an id → record object`);
      }
      spend(ctx);
      try {
        const out = await write(body as Record<string, Record<string, any>>, { sinceByKind: sanitizeSince(args.sinceByKind) });
        return { ok: true, ...out.response, quota: out.quota };
      } catch (e: any) {
        if (e && typeof e.status === "number" && e.payload) {
          throw new ToolError(
            `Sync push refused (HTTP ${e.status}): ${e.message}` +
              ((e.payload as any)?.serverUpdatedAt ? ` — re-read with sync_read; server updatedAt: ${JSON.stringify((e.payload as any).serverUpdatedAt)}` : ""),
          );
        }
        throw e;
      }
    },
  },
  {
    name: "tracker_summary",
    scopes: ["admin", "content_admin", "student"],
    description:
      "Structured view of the token owner's study planner: boards with their lanes, live item counts per lane, scheduled date ranges, overdue items and done counts. Board rows carry ids like 'bd-*' (a lanes[] array), item rows 'it-*' (title, laneId, optional boardId, done, from/to date-times, order for lane sorting, optional parentId for one level of subtasks). Read before organizing.",
    inputSchema: { type: "object", properties: {} },
    async run(ctx) {
      const { read } = requireSync(ctx);
      spend(ctx);
      const { docs } = await read(["tracker"]);
      const rows = liveRows(docs.tracker).map(([id, r]) => ({ id, ...r }));
      const boards = rows.filter((r: any) => Array.isArray(r.lanes));
      const items = rows.filter((r: any) => typeof r.id === "string" && r.id.startsWith("it-"));
      const boardViews = boards.map((b: any) => {
        const boardItems = items.filter((i: any) => i.boardId === b.id || (!i.boardId && boards.length === 1));
        const lanes = Array.isArray(b.lanes)
          ? b.lanes.map((lane: any) => {
              const laneId = typeof lane === "string" ? lane : lane?.id;
              const inLane = boardItems.filter((i: any) => i.laneId === laneId);
              return { laneId, title: (typeof lane === "string" ? null : lane?.title) ?? laneId, items: inLane.length, done: inLane.filter((i: any) => i.done).length };
            })
          : [];
        const scheduled = boardItems.filter((i: any) => i.to || i.from);
        const overdue = scheduled.filter((i: any) => i.to && !i.done && Number(new Date(String(i.to)).getTime() || 0) < Date.now());
        return { id: b.id, title: b.title ?? b.name ?? b.id, lanes, items: boardItems.length, due: scheduled.length, overdue: overdue.length };
      });
      return {
        boards: boardViews,
        totalItems: items.length,
        overdueTotal: boardViews.reduce((s, b) => s + b.overdue, 0),
        unattachedItems: items.filter((i: any) => !boards.some((b: any) => i.boardId === b.id) && boards.length > 0 && i.boardId).length,
        now: Date.now(),
      };
    },
  },
  {
    name: "tracker_organize",
    scopes: ["admin", "content_admin", "student"],
    description:
      "Bulk-organize the token owner's planner with validated row edits: move between lanes, reschedule, rename, complete, delete (tombstone), promote a subtask to a full item. Reads the tracker doc, applies the operations, and writes back through the app's own sync path with the doc's current token — no manual record assembly. Item ids look like 'it-*', board ids 'bd-*'. Only set `order` from values read via sync_read (lane items sort by fractional `order`).",
    inputSchema: {
      type: "object",
      properties: {
        move: { type: "array", description: "Re-assign lanes (and optionally order): { id, laneId, order? }", items: { type: "object", additionalProperties: true } },
        reschedule: { type: "array", description: "Set planner dates: { id, from?, to? } (ISO date-times; omit a field to keep it, null to clear)", items: { type: "object", additionalProperties: true } },
        rename: { type: "array", description: "{ id, title }", items: { type: "object", additionalProperties: true } },
        setDone: { type: "array", description: "{ id, done: boolean }", items: { type: "object", additionalProperties: true } },
        promote: { type: "array", description: "Subtask ids to promote into full lane items (parentId cleared, gets its own lane/order from its parent)", items: str("subtask record id") },
        delete: { type: "array", description: "Record ids to delete (tombstones; deleting a board deletes its items too)", items: str("record id") },
      },
    },
    async run(ctx, args) {
      const { read, write } = requireSync(ctx);
      spend(ctx, 2);
      const { docs } = await read(["tracker"]);
      const doc: SyncDoc = docs.tracker ?? { records: {}, updatedAt: 0 };
      const next: Record<string, any> = { ...doc.records };
      const now = Date.now();
      const applied: string[] = [];
      const skipped: Array<{ id: string; reason: string }> = [];
      const skip = (id: string, reason: string) => skipped.push({ id, reason });
      const patch = (rawId: unknown, fn: (row: any) => any) => {
        const id = String(rawId ?? "");
        const row = next[id];
        if (!id || !row || row.deletedAt) return skip(id || "(missing)", "no such live record");
        next[id] = { ...row, ...fn(row), updatedAt: now };
        applied.push(id);
      };
      for (const op of Array.isArray(args.move) ? args.move : []) {
        patch(op?.id, () => ({
          ...(typeof op?.laneId === "string" ? { laneId: op.laneId } : {}),
          ...(typeof op?.order === "number" && Number.isFinite(op.order) ? { order: op.order } : {}),
        }));
      }
      for (const op of Array.isArray(args.reschedule) ? args.reschedule : []) patch(op?.id, (row) => ({ 
        from: op.from === undefined ? row.from : op.from, 
        to: op.to === undefined ? row.to : op.to,
      }));
      for (const op of Array.isArray(args.rename) ? args.rename : []) patch(op?.id, () => (typeof op.title === "string" && op.title.trim() ? { title: op.title.trim() } : (skip(op?.id, "rename needs a non-empty title"), {})));
      for (const op of Array.isArray(args.setDone) ? args.setDone : []) patch(op?.id, () => ({ done: !!op.done }));
      for (const id of Array.isArray(args.promote) ? args.promote : []) {
        const parentId = String(id ?? "");
        const row = next[parentId];
        if (!row?.parentId) { skip(parentId, "not a subtask (no parentId)"); continue; }
        const parent = next[row.parentId];
        next[parentId] = { ...row, parentId: undefined, laneId: row.laneId ?? parent?.laneId, order: (parent?.order ?? 0) * 10 + 5, updatedAt: now, from: parent?.from, to: parent?.to };
        applied.push(parentId);
        if (parent) {
          // Drop the promoted subtask from whichever of the two subtask shapes the row uses.
          if (Array.isArray(parent.subtasks) && parent.subtasks.includes(parentId)) {
            next[row.parentId] = { ...parent, subtasks: parent.subtasks.filter((s: string) => s !== parentId), updatedAt: now };
          }
          if (Array.isArray(parent.todos) && parent.todos.some((s: any) => s?.id === parentId)) {
            next[row.parentId] = { ...next[row.parentId], todos: parent.todos.filter((s: any) => s?.id !== parentId), updatedAt: now };
          }
        }
      }
      for (const rawId of Array.isArray(args.delete) ? args.delete : []) {
        const id = String(rawId ?? "");
        const row = next[id];
        if (!id || !row) { skip(id, "no such record"); continue; }
        next[id] = { ...row, deletedAt: now, updatedAt: now };
        if (typeof id === "string" && (row.lanes || id.startsWith("bd-"))) {
          for (const [childId, child] of Object.entries(next)) {
            if (child && !child.deletedAt && (child.boardId === id || child.parentId === id)) {
              next[childId] = { ...child, deletedAt: now, updatedAt: now };
              applied.push(childId);
            }
          }
        }
        applied.push(id);
      }
      if (!applied.length) return { ok: true, applied, skipped, note: "Nothing changed." };
      const touched: Record<string, any> = {};
      for (const id of applied) touched[id] = next[id];
      try {
        const out = await write({ tracker: touched }, { sinceByKind: { tracker: doc.updatedAt } });
        return { ok: true, applied, skipped, trackerUpdatedAt: out.response?.updatedAt ?? null, quota: out.quota };
      } catch (e: any) {
        if (e && typeof e.status === "number" && e.payload) {
          throw new ToolError(`Sync push refused (HTTP ${e.status}): ${e.message} — someone else wrote to the tracker since your read; re-read with tracker_summary and re-apply.`);
        }
        throw e;
      }
    },
  },
  {
    name: "notes_search",
    scopes: ["admin", "content_admin", "student"],
    description:
      "Full-text search of the token owner's OWN notes (title, body, tags) — their content, safe to quote in your answers. Prefer distillation: fetch one note back via sync_read(kinds=['notes']) when they ask for it verbatim.",
    inputSchema: {
      type: "object",
      properties: {
        query: str("Text to find (case-insensitive substring in title/body/tags); empty lists the most recent notes"),
        limit: int("Max notes, 1-50 (default 20)"),
      },
    },
    async run(ctx, args) {
      const { read } = requireSync(ctx);
      const limit = clampIntArg(args.limit, 1, 50, 20);
      const q = String(args.query ?? "").toLowerCase();
      spend(ctx);
      const { docs } = await read(["notes"]);
      const all = liveRows(docs.notes).map(([id, r]) => ({ id, ...r }));
      const hits = q
        ? all.filter((n: any) => String(n.title ?? "").toLowerCase().includes(q) || String(n.body ?? "").toLowerCase().includes(q) || (Array.isArray(n.tags) && n.tags.some((t: any) => String(t).toLowerCase().includes(q))))
        : all;
      const rows = hits.slice(0, limit);
      return {
        query: args.query ?? "",
        total: hits.length,
        truncated: rows.length < hits.length,
        notes: rows.map((n: any) => ({ id: n.id, title: n.title, tags: n.tags ?? [], folderId: n.folderId ?? null, packUid: n.packUid ?? null, updatedAt: n.updatedAt, body: n.body ?? "" })),
      };
    },
  },
  {
    name: "content_search",
    scopes: ["admin", "content_admin", "student"],
    description:
      "Search the instance's PUBLISHED study content index by title — question packs, decks, clinical cases, videos, library articles. Manifest-driven metadata only: ids, titles, paths and counts; never content bodies. Pair question_read (capped stems) for a specific question pack.",
    inputSchema: {
      type: "object",
      properties: {
        query: str("Title or uid substring; omit to browse the top of every category"),
        categories: { type: "array", description: "Defaults to all published categories", items: str("qbank | flashcard | osce | library | videos") },
        limit: int("Max results total, 1-40 (default 20)"),
      },
    },
    async run(ctx, args) {
      const cats: string[] = (Array.isArray(args.categories) ? args.categories.map(String) : []).filter((c: string) => c in CATEGORY_TYPE_MAP);
      for (const c of (Array.isArray(args.categories) ? args.categories.map(String) : [])) {
        if (typeof c === "string" && !(c in CATEGORY_TYPE_MAP)) throw new ToolError(`Unknown category '${c}' — one of: ${Object.keys(CATEGORY_TYPE_MAP).join(", ")}`);
      }
      const useCats = cats.length ? cats : Object.keys(CATEGORY_TYPE_MAP);
      const limit = clampIntArg(args.limit, 1, 40, 20);
      const q = String(args.query ?? "").toLowerCase();
      const results: any[] = [];
      for (const cat of useCats) {
        if (results.length >= limit) break;
        spend(ctx);
        const raw = await ctx.r2Get(`content-manifests/${cat}/manifest.json`);
        if (!raw) continue;
        let manifest: any;
        try {
          manifest = JSON.parse(raw);
        } catch {
          continue;
        }
        // Walk the manifest tree breadth-first: leaf nodes (no nested items)
        // are publishable packs; branch nodes are grouping folders.
        const stack = Array.isArray(manifest?.items) ? [...manifest.items] : [];
        while (stack.length && results.length < limit) {
          const node = stack.shift();
          if (!node || typeof node !== "object") continue;
          // Branch nodes — grouping folders — are never results; leaves are.
          if (Array.isArray(node.items)) {
            stack.push(...node.items);
            continue;
          }
          const title = String(node.title ?? "");
          if (q && !title.toLowerCase().includes(q) && !String(node.uid ?? "").toLowerCase().includes(q)) continue;
          results.push({
            category: cat,
            uid: node.uid,
            title,
            engine: node.type ?? null,
            path: node.path ?? "",
            counts: { questions: node.questionCount ?? null, items: node.itemCount ?? null },
          });
        }
      }
      return { results, note: "Titles/counts only — content bodies stay in the app. Use question_read for a capped peek at one pack." };
    },
  },
  {
    name: "question_read",
    scopes: ["admin", "content_admin", "student"],
    description:
      "Read a few questions from ONE published quiz/bank pack for an interactive study session. Capped by construction: 2 stems per call (max 5), correct answers and explanations redacted unless `reveal: true` — use reveal only when reviewing an attempt the student has already made in the app. Not a bulk-extraction path: a large pack takes many calls, on purpose.",
    inputSchema: {
      type: "object",
      properties: {
        category: str("Published category of the pack (qbank | flashcard | osce | library | videos); questions usually live in qbank"),
        packPath: str("The content_search result's `path` (e.g. 'cardiology/atrial-fib/')"),
        offset: int("Stem offset to start from (default 0)"),
        count: int("Stems this call, 1-5 (default 2)"),
        reveal: { type: "boolean", description: "Include correct answers + explanations (default false)" },
      },
      required: ["category", "packPath"],
    },
    async run(ctx, args) {
      const cat = String(args.category ?? "");
      if (!(cat in CATEGORY_TYPE_MAP)) throw new ToolError(`Unknown category '${cat}' — one of: ${Object.keys(CATEGORY_TYPE_MAP).join(", ")}`);
      const packPath = safePackPath(args.packPath);
      const budget = clampIntArg(args.count, 1, 5, 2);
      const offset = clampIntArg(args.offset, 0, 10_000, 0);
      const reveal = !!args.reveal;
      spend(ctx);
      const listed = await ctx.r2List(`content-files/${cat}/${packPath}`, 50);
      const files = listed.keys.filter((k) => k.endsWith(".json") && !k.endsWith(".meta.json")).sort();
      if (!files.length) throw new ToolError(`No pack files at content-files/${cat}/${packPath} — check content_search for the exact path.`);
      interface Stem { question: string; options: string[] | null; correct?: number; explanation?: string; id?: string }
      const stems: Stem[] = [];
      let total = 0;
      let truncated = false;
      for (const key of files) {
        spend(ctx);
        // Anti-bulk sizing: stop reading pack files as soon as the requested
        // page window is satisfied — regardless of reveal. A truncated walk is
        // reported via `truncated` + null `totalStems` instead of a bogus
        // exhaustive total.
        if (stems.length >= offset + budget) {
          truncated = true;
          break;
        }
        const raw = await ctx.r2Get(key);
        if (!raw) continue;
        let parsed: any;
        try {
          parsed = JSON.parse(raw);
        } catch {
          continue;
        }
        // Assemble the same flat pool the app counts: top-level questions,
        // passage sub-questions, then EMQ stems in set order.
        for (const q of Array.isArray(parsed?.questions) ? parsed.questions : []) {
          if (q && typeof q.question === "string") {
            stems.push({ id: q.id, question: q.question, options: Array.isArray(q.options) ? q.options.map(String) : null, ...(reveal ? { correct: q.correct, explanation: q.explanation } : {}) });
          }
        }
        for (const p of Array.isArray(parsed?.passages) ? parsed.passages : []) {
          for (const q of Array.isArray(p?.questions) ? p.questions : []) {
            if (q && typeof q.question === "string") {
              stems.push({ id: q.id, question: q.question, options: Array.isArray(q.options) ? q.options.map(String) : null, ...(reveal ? { correct: q.correct, explanation: q.explanation } : {}) });
            }
          }
        }
        for (const set of Array.isArray(parsed?.emqs) ? parsed.emqs : []) {
          for (const s of Array.isArray(set?.stems) ? set.stems : []) {
            if (s && typeof s.question === "string") {
              const options = Array.isArray(set.options) ? set.options.map(String) : null;
              stems.push({ id: s.id, question: s.question, options, ...(reveal ? { correct: s.correct, explanation: s.explanation } : {}) });
            }
          }
        }
      }
      total = stems.length;
      const page = stems.slice(offset, offset + budget);
      return {
        category: cat,
        packPath,
        ...(truncated ? { truncated: true } : {}),
        totalStems: truncated ? null : total,
        offset,
        returned: page.length,
        stems: page,
        note: (truncated ? "Stem count is a lower bound — the pack walk stopped once the requested page was filled; read further offsets for more. " : "") + (reveal ? "Revealed — for reviewing an already-attempted item." : "Answers redacted. Set reveal:true only when reviewing something the student already attempted; quiz them on the rest."),
      };
    },
  },
  {
    name: "attempt_summary",
    scopes: ["admin", "content_admin", "student"],
    description:
      "The token owner's own performance history from their synced sessions: per-attempt accuracy, mode (tutor/timed), duration and counts, plus running aggregates — the material for weak-area coaching. Per-question answer detail rides inside the sessions doc; fetch it with sync_read(kinds=['sessions']).",
    inputSchema: {
      type: "object",
      properties: {
        limit: int("Max attempts, 1-100 (default 25), newest first"),
        packUid: str("Optional: only attempts of one pack"),
      },
    },
    async run(ctx, args) {
      const { read } = requireSync(ctx);
      const limit = clampIntArg(args.limit, 1, 100, 25);
      const packUid = typeof args.packUid === "string" && args.packUid ? args.packUid : null;
      spend(ctx);
      const { docs } = await read(["sessions"]);
      const rows = liveRows(docs.sessions)
        .map(([id, r]) => ({ id, ...r }))
        .filter((s: any) => !packUid || s.packUid === packUid);
      const newest = rows.slice(0, limit);
      const attempts = newest.map((s: any) => {
        const started = Number(s.startedAt) || 0;
        const completed = Number(s.completedAt) || 0;
        const answered = Number(s.answeredCount) || 0;
        const correct = Number(s.correctCount) || 0;
        return {
          id: s.id,
          packUid: s.packUid,
          packTitle: s.packTitle,
          engine: s.engine,
          mode: s.mode,
          totalQuestions: Number(s.totalQuestions) || 0,
          answered,
          correct,
          accuracy: answered ? Math.round((correct / answered) * 100) : null,
          durationMs: completed && started ? Math.max(0, completed - started - (Number(s.pausedMs) || 0)) : null,
          at: completed || started,
          inProgress: !completed,
        };
      });
      const done = attempts.filter((a) => !a.inProgress);
      const sum = (key: "correct" | "answered") => done.reduce((s, a) => s + (Number(a[key]) || 0), 0);
      return {
        attempts,
        completedShown: done.length,
        aggregates: {
          accuracy: sum("answered") ? Math.round((sum("correct") / sum("answered")) * 100) : null,
          attemptedPacks: new Set(rows.map((s: any) => s.packUid)).size,
          note: "Aggregates cover the shown attempts; totalSessions is all-time.",
        },
        totalSessions: rows.length,
        ...(packUid ? { packUid } : {}),
      };
    },
  },
];
