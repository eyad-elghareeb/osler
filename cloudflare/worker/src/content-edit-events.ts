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
 * A `silent` publish skips this module entirely: no extra R2 read, no diff, no
 * D1 write — that is the resource saving for minor fixes.
 */

import { queueContentEditPush } from "./push";
import { DEFAULT_COHORT } from "./tenant";

export type EditField =
  | "stem"
  | "context"
  | "choices"
  | "correct"
  | "explanation"
  | "modelAnswer"
  | "rubric";

/** The cohort a feed row belongs to. The request's own cohort is the
 *  authority, exactly as it is for storage keys: a row is written and read for
 *  the host that carried the request, never for the caller's account. */
function editCohort(env: any): string {
  const raw = typeof env?.COHORT === "string" ? env.COHORT.trim().toLowerCase() : "";
  return raw || DEFAULT_COHORT;
}

/** The semester a feed row belongs to, or null for a batch-wide publish.
 *  A semester publish names its pack title and changed stems; serving it
 *  to the batch's other semesters leaked another semester's content and
 *  alerted students about a pack they do not have. */
function editSemester(env: any): string | null {
  const raw = typeof env?.SEMESTER === "string" ? env.SEMESTER.trim() : "";
  return raw || null;
}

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
const MAX_STORED_EVENTS = 2_000;
const MAX_LIST = 50;

/** Synthetic keys attached to a question while walking its container, so a
 *  passage or an EMQ option list can be compared through the same field loop. */
const CONTEXT_KEY = "__context";
const EMQ_OPTIONS_KEY = "__emqOptions";
/** The answer OPTION TEXT, resolved from the numeric `correct` index at walk
 *  time. A student cannot read "0 → 1"; they need "Pneumothorax → PE". */
const CORRECT_LABEL_KEY = "__correctLabel";

/** Marks a pack where more questions changed than the payload carries; the
 *  client expands it against its own solved records. */
export const WILDCARD_QID = "*";

/** Logical field → raw keys, first present key wins (raw bodies vary by engine). */
const FIELD_KEYS: Array<{ field: EditField; keys: string[] }> = [
  { field: "stem", keys: ["question", "stem", "prompt", "text"] },
  // Synthetic: a bank passage's vignette / an EMQ set's theme+instructions.
  // Editing those changes what every sub-question means, so they must count.
  { field: "context", keys: [CONTEXT_KEY] },
  { field: "choices", keys: ["options", "choices", EMQ_OPTIONS_KEY] },
  { field: "correct", keys: [CORRECT_LABEL_KEY, "correct"] },
  { field: "explanation", keys: ["explanation"] },
  { field: "modelAnswer", keys: ["modelAnswer", "sampleAnswer", "back"] },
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

/** Canonical comparison form. Key order is not content: a raw-JSON reformat
 *  must not look like an edit. Array order IS content (option order matters),
 *  so only object keys sort. Never shown to a student — see displayText(). */
function canonical(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(canonical).filter((v): v is string => v != null).join("\n");
  try {
    return stableStringify(value);
  } catch {
    return null;
  }
}

/** Rich text can carry <img>/<b> markup. Keep an image as a visible placeholder
 *  (an image-only edit must still read as a change), strip the rest. */
function displayString(value: string): string {
  return value
    .replace(/<img\b[^>]*>/gi, " [image] ")
    // Only real HTML tags: a bare "< 5 mg" or "> 10%" in clinical text must
    // survive intact. The old /<[^>]*>/ ate anything between two brackets.
    .replace(/<\/?[a-zA-Z][^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .replace(/\s+([?.!,;:])/g, "$1")
    .trim();
}

function humanKey(key: string): string {
  return key
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/^./, (c) => c.toUpperCase());
}

/** Student-facing form of the SAME value `canonical()` compared. Objects become
 *  labelled lines, never `{"criterion":"…","maxPoints":5}` JSON. Deterministic
 *  (keys sorted) but used only for display, never for change detection. */
function displayText(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === "string") return displayString(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    return value.map(displayText).filter((v): v is string => v != null).join("\n");
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const lines = Object.keys(obj)
      .sort()
      .filter((key) => key !== "id" && key !== "qid")
      .map((key) => `${humanKey(key)}: ${displayText(obj[key]) ?? ""}`)
      .filter((line) => !line.endsWith(": "));
    return lines.length > 0 ? lines.join("\n") : null;
  }
  return null;
}

/** The "correct" field displays option text when a label could be resolved.
 *  Without one, "0 -> 1" is meaningless — name the option position instead. */
function correctDisplay(raw: unknown): string | null {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) return `Option ${raw + 1}`;
  return displayText(raw);
}

function clip(value: string | null, max = MAX_FIELD_CHARS): string {
  if (value == null) return "";
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/** First present raw value, so a change can show BOTH its comparable form and
 *  its human form without re-deriving which key won. */
function firstField(source: Record<string, unknown>, keys: string[]): { raw: unknown } | null {
  for (const key of keys) {
    const raw = source[key];
    if (raw != null) return { raw };
  }
  return null;
}

/** Resolve a numeric answer index against the option list into readable text. */
function correctLabel(item: any, options: unknown): string | null {
  const index = Number(item?.correct);
  if (!Number.isInteger(index) || index < 0 || !Array.isArray(options)) return null;
  const text = options[index];
  return typeof text === "string" && text.trim() ? displayString(text) : null;
}

/** Join the parts of a question's container (passage vignette, EMQ theme)
 *  into one comparable string. */
function contextText(...parts: unknown[]): string | null {
  const text = parts
    .map((part) => canonical(part))
    .filter((part): part is string => !!part)
    .join("\n\n");
  return text || null;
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
  const add = (item: any, extra?: Record<string, unknown>) => {
    if (!item || typeof item !== "object" || typeof item.id !== "string" || !item.id) return;
    const merged = { ...item, ...extra } as Record<string, unknown>;
    const options = item.options ?? item.choices ?? extra?.[EMQ_OPTIONS_KEY];
    const label = correctLabel(item, options);
    if (label) merged[CORRECT_LABEL_KEY] = label;
    out.set(item.id, merged);
  };
  if (Array.isArray(doc.questions)) doc.questions.forEach((item: any) => add(item));
  if (Array.isArray(doc.passages)) {
    for (const passage of doc.passages) {
      if (!passage || !Array.isArray(passage.questions)) continue;
      const context = contextText(passage.title, passage.content);
      const extra = context ? { [CONTEXT_KEY]: context } : undefined;
      passage.questions.forEach((item: any) => add(item, extra));
    }
  }
  if (Array.isArray(doc.emqs)) {
    for (const set of doc.emqs) {
      if (!set || !Array.isArray(set.stems)) continue;
      const extra: Record<string, unknown> = {};
      const context = contextText(set.theme, set.instruction);
      if (context) extra[CONTEXT_KEY] = context;
      // Every stem answers from the set's shared option list, so an option
      // edit changes what all of them mean.
      if (Array.isArray(set.options)) extra[EMQ_OPTIONS_KEY] = set.options;
      const hasExtra = Object.keys(extra).length > 0;
      set.stems.forEach((item: any) => add(item, hasExtra ? extra : undefined));
    }
  }
  if (Array.isArray(doc.prompts)) doc.prompts.forEach((item: any) => add(item));
  return out;
}

/**
 * Return the changed questions between two published bodies, or null when
 * nothing a student would recognise changed (including a first publish).
 *
 * Comparison is per field rather than a whole-object hash on purpose: a
 * tags/difficulty/formatting edit is noise, and reporting it as an opaque
 * "something changed" alert trains students to ignore the feature.
 */
export function diffPublishedBodies(
  oldBody: string | null,
  newBody: string,
): QuestionEdit[] | null {
  if (!oldBody) return null;
  const before = collectQuestions(oldBody);
  const after = collectQuestions(newBody);
  if (before.size === 0 || after.size === 0) return null;

  const edits: QuestionEdit[] = [];
  for (const [qid, next] of after) {
    const prev = before.get(qid);
    if (!prev) continue; // newly added — no one could have solved it

    const changes: QuestionEdit["changes"] = [];
    for (const { field, keys } of FIELD_KEYS) {
      const prevField = firstField(prev, keys);
      const nextField = firstField(next, keys);
      const beforeValue = prevField ? canonical(prevField.raw) : null;
      const afterValue = nextField ? canonical(nextField.raw) : null;
      if (beforeValue !== afterValue) {
        changes.push({
          field,
          before: clip(field === "correct" ? correctDisplay(prevField?.raw) : displayText(prevField?.raw)),
          after: clip(field === "correct" ? correctDisplay(nextField?.raw) : displayText(nextField?.raw)),
        });
      }
    }
    if (changes.length === 0) continue;
    edits.push({
      qid,
      stem: clip(displayText(firstField(next, FIELD_KEYS[0].keys)?.raw) ?? qid, MAX_STEM_CHARS),
      changes,
    });
  }
  return edits.length > 0 ? edits : null;
}

/** Keep the stored/served payload bounded while preserving every changed qid.
 *  The first 20 carry a field-level diff; the next 180 carry just the id so a
 *  student who solved only q24 still gets an alert; past that a single
 *  wildcard tells the client to check the pack's own records. */
export function capEdits(edits: QuestionEdit[]): QuestionEdit[] {
  if (edits.length <= MAX_CHANGED_QUESTIONS) return edits;
  const head = edits.slice(0, MAX_CHANGED_QUESTIONS);
  const tail: QuestionEdit[] = edits.slice(MAX_CHANGED_QUESTIONS, MAX_STORED_QIDS).map((edit) => ({
    qid: edit.qid,
    stem: clip(edit.stem, 80),
    changes: [],
  }));
  const overflow: QuestionEdit[] = edits.length > MAX_STORED_QIDS
    ? [{ qid: WILDCARD_QID, stem: "", changes: [] }]
    : [];
  return [...head, ...tail, ...overflow];
}

/** Persist one edit event and keep the table bounded. Best-effort. */
export async function recordContentEditEvent(
  env: EditEnv,
  input: {
    packUid: string;
    packTitle: string;
    /** The pack id (`category/pack`) for the push paid check; absent
     *  genericizes the push whenever the instance sells anything. */
    packId?: string | null;
    category: string;
    contentVersion: string;
    edits: QuestionEdit[];
    changedTotal: number;
  },
): Promise<void> {
  try {
    const values = [
      input.packUid,
      input.packTitle,
      input.category,
      input.contentVersion,
      JSON.stringify(capEdits(input.edits)),
      input.changedTotal,
      Date.now(),
      editCohort(env),
    ];
    try {
      await env.DB.prepare(
        `INSERT INTO content_edit_events
          (pack_uid, pack_title, category, content_version, changes_json, changed_total, created_at, cohort_id, semester_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(...values, editSemester(env)).run();
    } catch (e) {
      // Pre-0060 database: no semester column yet. The row is written
      // batch-wide, exactly as before the column existed.
      if (!/no such column/i.test(String((e as Error)?.message ?? e))) throw e;
      await env.DB.prepare(
        `INSERT INTO content_edit_events
          (pack_uid, pack_title, category, content_version, changes_json, changed_total, created_at, cohort_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(...values).run();
    }
    // Corrections push too (one per pack per day, same slice as the
    // feed row) — best-effort inside the same guard as the row.
    await queueContentEditPush(env, {
      packUid: input.packUid,
      packTitle: input.packTitle,
      packId: input.packId ?? null,
      cohortId: editCohort(env),
      semesterId: editSemester(env),
    }).catch(() => {});
    await env.DB.prepare(
      `DELETE FROM content_edit_events
        WHERE id <= (SELECT COALESCE(MAX(id), 0) - ${MAX_STORED_EVENTS} FROM content_edit_events)`,
    ).run();
  } catch (e) {
    console.error("content edit event insert failed:", e);
  }
}

/** Public, cursor-based read used by the client notification refresh.
 *
 * One statement either way (efficiency 130). The watermark read and
 * the row window were two sequential statements whenever anything had
 * changed — and after a publish every student's next poll is a
 * changed one. The window now carries the watermark as a scalar
 * subquery over the same visible predicate, and an empty window (the
 * common unchanged poll) never evaluates the scalar at all. An empty
 * window is exactly "no visible row past the cursor", which is the
 * old `latestId <= since` answer with the same `latestId: since`.
 */
export async function listContentEditEvents(
  env: EditEnv,
  since: number,
): Promise<{ events: ContentEditEventRow[]; latestId: number; unchanged: boolean } | null> {
  try {
    // Both the watermark and the window are the request cohort's. A global
    // MAX(id) would also make another cohort's publish look like "something
    // changed" to a reader whose own feed did not move.
    const cohort = editCohort(env);
    const semester = editSemester(env);
    // Visible = batch-wide rows plus this semester's own; a reader with
    // no semester resolved sees batch-wide only (the announcements rule).
    const visible = semester ? "(semester_id IS NULL OR semester_id = ?)" : "semester_id IS NULL";
    const scopeBinds = semester ? [semester] : [];
    const latest = `(SELECT MAX(id) FROM content_edit_events WHERE cohort_id = ? AND ${visible})`;
    const latestBinds = [cohort, ...scopeBinds];
    let rows: Array<ContentEditEventRow & { __latest_id: number | null }>;
    try {
      const result = await env.DB.prepare(
        `SELECT *, ${latest} AS __latest_id FROM content_edit_events
          WHERE id > ? AND cohort_id = ? AND ${visible} ORDER BY id ASC LIMIT ?`,
      )
        .bind(...latestBinds, since, cohort, ...scopeBinds, MAX_LIST)
        .all<ContentEditEventRow & { __latest_id: number | null }>();
      rows = result.results ?? [];
    } catch (e) {
      if (!/no such column/i.test(String((e as Error)?.message ?? e))) throw e;
      // Pre-0060: every row is batch-wide by construction.
      const result = await env.DB.prepare(
        `SELECT *, (SELECT MAX(id) FROM content_edit_events WHERE cohort_id = ?) AS __latest_id
           FROM content_edit_events WHERE id > ? AND cohort_id = ? ORDER BY id ASC LIMIT ?`,
      ).bind(cohort, since, cohort, MAX_LIST).all<ContentEditEventRow & { __latest_id: number | null }>();
      rows = result.results ?? [];
    }
    if (!rows.length) return { events: [], latestId: since, unchanged: true };
    const latestId = rows[0].__latest_id ?? since;
    // The watermark column is this read's own scaffolding; the events
    // keep exactly the stored columns the two-read answer carried.
    const events = rows.map(({ __latest_id: _latestId, ...row }) => row);
    return { events, latestId, unchanged: false };
  } catch {
    return null;
  }
}
