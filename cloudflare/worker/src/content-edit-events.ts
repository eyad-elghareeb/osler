/**
 * Publish-time detection of edited questions.
 *
 * Called from `hybridPublish` with the bytes that were live at the student
 * key just before the new body was written. It compares questions by their
 * stable `id`, records one row per changed pack, and ships a small
 * before → after payload to students through the public edit-events route.
 *
 * Two deliberate non-goals:
 *  - no history of full bodies (the old bytes are already in hand at publish;
 *    only the changed fields are kept, capped);
 *  - no per-user state on the server (each client checks its own progress).
 *
 * A `silent` publish skips this module entirely: no extra R2 read, no hashes,
 * no D1 write — that is the resource saving for minor fixes.
 */

import { sha1Hex } from "./publish-guard";

export type EditField =
  | "stem"
  | "choices"
  | "correct"
  | "explanation"
  | "modelAnswer"
  | "rubric"
  | "other";

export interface QuestionEdit {
  qid: string;
  /** First ~160 chars of the question, for the notification row. */
  stem: string;
  changes: Array<{ field: EditField; before: string; after: string }>;
}

export interface ContentEditEventRow {
  id: number;
  pack_uid: string;
  pack_title: string;
  category: string;
  content_version: string;
  changes_json: string;
  changed_total: number;
  created_at: number;
}

/** Structural subset of Env — keeps this module free of an index.ts import. */
interface EditEnv {
  DB: D1Database;
  CONTENT?: R2Bucket;
}

const MAX_FIELD_CHARS = 400;
const MAX_STEM_CHARS = 160;
const MAX_CHANGED_QUESTIONS = 20;
/** Beyond the detailed cap, keep a lightweight entry for every other changed
 *  qid so a student who solved only q24 still gets an alert. */
const MAX_STORED_QIDS = 200;
const MAX_STORED_EVENTS = 10_000;
const MAX_LIST = 50;

/** Logical field → raw keys, first present key wins (raw bodies vary by engine). */
const FIELD_KEYS: Array<{ field: Exclude<EditField, "other">; keys: string[] }> = [
  { field: "stem", keys: ["question", "stem", "prompt", "text"] },
  { field: "choices", keys: ["options", "choices"] },
  { field: "correct", keys: ["correct"] },
  { field: "explanation", keys: ["explanation"] },
  { field: "modelAnswer", keys: ["modelAnswer", "back"] },
  { field: "rubric", keys: ["rubric"] },
];

/** Key order is not content: a raw-JSON reformat must not look like an edit.
 *  Array order IS content (option order matters), so only object keys sort. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`).join(",")}}`;
}

function asText(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    return value.map(asText).filter((v): v is string => v != null).join("\n");
  }
  try {
    return stableStringify(value);
  } catch {
    return null;
  }
}

function clip(value: string | null, max = MAX_FIELD_CHARS): string {
  if (value == null) return "";
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function firstField(source: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = asText(source[key]);
    if (value != null) return value;
  }
  return null;
}

/** Walk the QBank engines' question arrays, keyed by the stable item id.
 *  Flashcards/OSCE keep their own review state and are intentionally out of
 *  scope — generating events no student could match would waste the diff. */
export function collectQuestions(body: string): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  let doc: any;
  try {
    doc = JSON.parse(body);
  } catch {
    return out;
  }
  if (!doc || typeof doc !== "object") return out;
  const add = (item: any) => {
    if (item && typeof item === "object" && typeof item.id === "string" && item.id) {
      out.set(item.id, item as Record<string, unknown>);
    }
  };
  if (Array.isArray(doc.questions)) doc.questions.forEach(add);
  if (Array.isArray(doc.passages)) {
    for (const passage of doc.passages) {
      if (passage && Array.isArray(passage.questions)) passage.questions.forEach(add);
    }
  }
  if (Array.isArray(doc.emqs)) {
    for (const set of doc.emqs) {
      if (set && Array.isArray(set.stems)) set.stems.forEach(add);
    }
  }
  if (Array.isArray(doc.prompts)) doc.prompts.forEach(add);
  return out;
}

/**
 * Return the changed questions between two published bodies, or null when
 * nothing meaningful changed (including a first publish with no old body).
 */
export async function diffPublishedBodies(
  oldBody: string | null,
  newBody: string,
): Promise<QuestionEdit[] | null> {
  if (!oldBody) return null;
  const before = collectQuestions(oldBody);
  const after = collectQuestions(newBody);
  if (before.size === 0 || after.size === 0) return null;

  const edits: QuestionEdit[] = [];
  for (const [qid, next] of after) {
    const prev = before.get(qid);
    if (!prev) continue; // newly added — no one could have solved it
    if ((await sha1Hex(stableStringify(prev))) === (await sha1Hex(stableStringify(next)))) continue;

    const changes: QuestionEdit["changes"] = [];
    for (const { field, keys } of FIELD_KEYS) {
      const beforeValue = firstField(prev, keys);
      const afterValue = firstField(next, keys);
      if (beforeValue !== afterValue) {
        changes.push({ field, before: clip(beforeValue), after: clip(afterValue) });
      }
    }
    if (changes.length === 0) changes.push({ field: "other", before: "", after: "" });
    edits.push({
      qid,
      stem: clip(firstField(next, FIELD_KEYS[0].keys) ?? qid, MAX_STEM_CHARS),
      changes,
    });
  }
  return edits.length > 0 ? edits : null;
}

/** Keep the stored/served payload bounded while preserving every changed qid.
 *  The first 20 carry a field-level diff; the rest carry a lightweight marker
 *  so nobody who solved a changed question is silently skipped. */
export function capEdits(edits: QuestionEdit[]): QuestionEdit[] {
  if (edits.length <= MAX_CHANGED_QUESTIONS) return edits;
  const head = edits.slice(0, MAX_CHANGED_QUESTIONS);
  const tail = edits
    .slice(MAX_CHANGED_QUESTIONS, MAX_STORED_QIDS)
    .map((edit) => ({
      qid: edit.qid,
      stem: edit.stem,
      changes: [{ field: "other" as const, before: "", after: "" }],
    }));
  return [...head, ...tail];
}

/** Persist one edit event and keep the table bounded. Best-effort. */
export async function recordContentEditEvent(
  env: EditEnv,
  input: {
    packUid: string;
    packTitle: string;
    category: string;
    contentVersion: string;
    edits: QuestionEdit[];
    changedTotal: number;
  },
): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO content_edit_events
        (pack_uid, pack_title, category, content_version, changes_json, changed_total, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        input.packUid,
        input.packTitle,
        input.category,
        input.contentVersion,
        JSON.stringify(capEdits(input.edits)),
        input.changedTotal,
        Date.now(),
      )
      .run();
    await env.DB.prepare(
      `DELETE FROM content_edit_events
        WHERE id <= (SELECT COALESCE(MAX(id), 0) - ${MAX_STORED_EVENTS} FROM content_edit_events)`,
    ).run();
  } catch (e) {
    console.error("content edit event insert failed:", e);
  }
}

/** Public, cursor-based read used by the client notification refresh.
 *  The common case (nothing new) costs ONE cheap indexed D1 query: the row
 *  window is only read when a newer event actually exists. */
export async function listContentEditEvents(
  env: EditEnv,
  since: number,
): Promise<{ events: ContentEditEventRow[]; latestId: number; unchanged: boolean } | null> {
  try {
    const max = await env.DB.prepare("SELECT MAX(id) AS id FROM content_edit_events").first<{ id: number | null }>();
    const latestId = max?.id ?? since;
    if (latestId <= since) return { events: [], latestId: since, unchanged: true };
    const rows = await env.DB.prepare(
      "SELECT * FROM content_edit_events WHERE id > ? ORDER BY id ASC LIMIT ?",
    )
      .bind(since, MAX_LIST)
      .all<ContentEditEventRow>();
    return { events: rows.results ?? [], latestId, unchanged: false };
  } catch {
    return null;
  }
}
