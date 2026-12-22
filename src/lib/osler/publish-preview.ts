/**
 * Read-only "what would this publish change?" summary for the admin dialog.
 *
 * Runs entirely in the browser over the already-available published body and
 * the live editor buffer, so it reflects unsaved edits and adds no worker
 * surface.
 *
 * IMPORTANT: this mirrors the worker's publish-time diff
 * (`cloudflare/worker/src/content-edit-events.ts`) and the two must agree on
 * which questions count as changed — otherwise the dialog can promise (or
 * hide) a notification the publish will not produce. Field keys, the
 * container context (passage vignette / EMQ theme + shared options), and the
 * "no comparable field changed" rule below are the shared contract; change
 * both files together.
 */

export interface PublishPreview {
  firstPublish: boolean;
  /** Questions present in both bodies whose student-visible fields changed. */
  changedCount: number;
  /** Questions in the draft (added ones included; they cannot be "changed"). */
  total: number;
  /** `qid` is the pack-local item id (the diff's key); `siteQid` is the
   *  question's site-wide number when its content carries one. */
  questions: Array<{ qid: string; siteQid?: string; stem: string; fields: string[] }>;
}

/** Synthetic keys carrying a question's container into the field loop. */
const CONTEXT_KEY = "__context";
const EMQ_OPTIONS_KEY = "__emqOptions";
/** The answer OPTION TEXT, resolved from the numeric `correct` index at walk
 *  time, mirroring the worker. A student reads "Pneumothorax → PE", not
 *  "0 → 1". It has to be resolved on this side too: re-indexing an answer
 *  between two identically worded options changes the index but not what the
 *  student sees, so the worker emits no event — and a dialog that counted the
 *  raw index would promise a notification the publish never sends. */
const CORRECT_LABEL_KEY = "__correctLabel";

const FIELD_KEYS: Array<{ field: string; keys: string[] }> = [
  { field: "stem", keys: ["question", "stem", "prompt", "text"] },
  { field: "context", keys: [CONTEXT_KEY] },
  { field: "choices", keys: ["options", "choices", EMQ_OPTIONS_KEY] },
  { field: "correct", keys: [CORRECT_LABEL_KEY, "correct"] },
  { field: "explanation", keys: ["explanation"] },
  { field: "modelAnswer", keys: ["modelAnswer", "sampleAnswer", "back"] },
  { field: "rubric", keys: ["rubric"] },
];

/** Sort object keys so a raw-JSON reformat is not reported as a change;
 *  array order is preserved because option order is meaningful. */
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
  if (Array.isArray(value)) return value.map(asText).filter((v): v is string => v != null).join("\n");
  try { return stableStringify(value); } catch { return null; }
}

function firstField(source: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = asText(source[key]);
    if (value != null) return value;
  }
  return null;
}

/** Resolve a numeric answer index against its option list into the text the
 *  student reads. The list comes from the question itself, or for an EMQ stem
 *  from the set's shared options carried in `extra`. */
function correctLabel(item: Record<string, unknown>, options: unknown): string | null {
  const index = Number(item.correct);
  if (!Number.isInteger(index) || index < 0 || !Array.isArray(options)) return null;
  const text = asText(options[index]);
  return text && text.trim() ? text : null;
}

function contextText(...parts: unknown[]): string | null {
  const text = parts
    .map((part) => asText(part))
    .filter((part): part is string => !!part)
    .join("\n\n");
  return text || null;
}

function collectQuestions(body: string): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  let doc: any;
  try { doc = JSON.parse(body); } catch { return out; }
  if (!doc || typeof doc !== "object") return out;
  const add = (item: any, extra?: Record<string, unknown>) => {
    if (!item || typeof item !== "object" || typeof item.id !== "string" || !item.id) return;
    const merged = { ...item, ...extra } as Record<string, unknown>;
    const options = item.options ?? item.choices ?? extra?.[EMQ_OPTIONS_KEY];
    const label = correctLabel(merged, options);
    if (label) merged[CORRECT_LABEL_KEY] = label;
    // Carried for display only: the site-wide number is what an author quotes,
    // and the dialog is the last place they see the pack before it publishes.
    // It is not a comparable field, so it never counts as a change.
    if (typeof item.qid === "string" && item.qid) merged.__qid = item.qid;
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
      if (Array.isArray(set.options)) extra[EMQ_OPTIONS_KEY] = set.options;
      const hasExtra = Object.keys(extra).length > 0;
      set.stems.forEach((item: any) => add(item, hasExtra ? extra : undefined));
    }
  }
  if (Array.isArray(doc.prompts)) doc.prompts.forEach((item: any) => add(item));
  return out;
}

export function previewPublishChanges(
  publishedBody: string | null,
  draftBody: string | null,
): PublishPreview {
  if (!draftBody) return { firstPublish: !publishedBody, changedCount: 0, total: 0, questions: [] };
  const draft = collectQuestions(draftBody);
  if (!publishedBody) return { firstPublish: true, changedCount: 0, total: draft.size, questions: [] };
  const published = collectQuestions(publishedBody);

  const questions: PublishPreview["questions"] = [];
  for (const [qid, next] of draft) {
    const prev = published.get(qid);
    if (!prev) continue; // newly added — nobody answered it yet
    const fields = FIELD_KEYS
      .filter(({ keys }) => firstField(prev, keys) !== firstField(next, keys))
      .map(({ field }) => field);
    // A tags/difficulty/formatting-only edit produces no event on the worker
    // and must not produce a change here either.
    if (fields.length === 0) continue;
    questions.push({
      qid,
      siteQid: typeof next.__qid === "string" ? next.__qid : undefined,
      stem: (firstField(next, FIELD_KEYS[0].keys) ?? qid).slice(0, 140),
      fields,
    });
  }
  return {
    firstPublish: false,
    changedCount: questions.length,
    total: draft.size,
    questions: questions.slice(0, 8),
  };
}
