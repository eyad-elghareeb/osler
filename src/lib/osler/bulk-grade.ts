/**
 * Grading a whole written pack in one pass, in chunks.
 *
 * The failure this file is written against is not slowness, it is a silent
 * mismatch: 19 answers coming back as 19 verdicts and landing on the wrong
 * questions. So every verdict is matched by the question's own id, never by its
 * position, and a chunk that returns fewer verdicts than it was given leaves the
 * rest ungraded with a reason rather than inferring anything.
 *
 * A chunk also bounds the damage: the reply is one JSON array, and one truncated
 * or malformed entry costs that chunk, not the pack. Ten is the size because
 * with fast grading the output is a handful of booleans per answer, so the
 * constraint is not context - it is how much one bad response can cost.
 */
import type { WrittenEvaluation, WrittenGradeMode } from "./storage";
import { geminiRequest } from "./gemini-transport";
import { getApiKey, getSelectedModel, gradeWithAI, parseJsonResponse, normalizeEvaluation } from "./grading";
import { DEFAULT_GEMINI_MODEL } from "./gemini-models";

/** Answers per request. See the note at the top of this file. */
export const BULK_CHUNK_SIZE = 10;

export interface BulkItem {
  /** The question's own id: the only thing a verdict is ever matched by. */
  id: string;
  question: string;
  modelAnswer?: string;
  rubric?: string[];
  userAnswer: string;
}

export interface BulkVerdict {
  id: string;
  evaluation: WrittenEvaluation;
}

export interface BulkMiss {
  id: string;
  reason: string;
}

export function chunkItems<T>(items: T[], size: number = BULK_CHUNK_SIZE): T[][] {
  const step = Math.max(1, Math.floor(size));
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += step) out.push(items.slice(i, i + step));
  return out;
}

/** The prompt for one chunk. Each answer is labelled with its own id. */
export function buildBulkPrompt(items: BulkItem[]): string {
  const parts = [
    "Grade each answer below on its own. Answer every one of them.",
    "",
  ];
  for (const item of items) {
    parts.push(`### ANSWER id=${item.id}`);
    parts.push("QUESTION:");
    parts.push(item.question);
    parts.push("MODEL ANSWER:");
    parts.push(item.modelAnswer || "(No model answer supplied.)");
    if (item.rubric && item.rubric.length > 0) {
      parts.push("RUBRIC:");
      // 0-based bracketed labels, as in grading.ts: the index the model
      // echoes back is stored and looked up 0-based, so numbering the
      // criteria 1..N shifted every tick one line down.
      parts.push(item.rubric.map((r, i) => `[${i}] ${r}`).join("\n"));
    }
    parts.push("STUDENT'S ANSWER:");
    parts.push(item.userAnswer);
    parts.push("");
  }
  parts.push(
    `Return a JSON array with one object per answer, each carrying its id back: {"id": "<the id you were given>", "score": <integer 0-100>, "rubric": [{"index": <the bracketed criterion number, starting at 0>, "met": <true|false>}]}. Return nothing else.`,
  );
  return parts.join("\n");
}

/**
 * Turn a chunk's reply into verdicts, matched by id.
 *
 * Anything the model did not answer stays ungraded with a reason; anything it
 * answered that was not asked is ignored and reported. Nothing is ever matched
 * by position, and a verdict is never invented for a missing id.
 */
export function matchBulkResponse(
  requested: BulkItem[],
  raw: unknown,
  source: string,
  mode: WrittenGradeMode,
): { verdicts: BulkVerdict[]; missing: BulkMiss[]; ignored: string[] } {
  const wanted = new Map(requested.map((item) => [item.id, item]));
  const verdicts: BulkVerdict[] = [];
  const seen = new Set<string>();
  const ignored: string[] = [];

  const rows = Array.isArray(raw) ? raw : [];
  for (const row of rows) {
    const entry = row as Record<string, unknown>;
    const id = typeof entry?.id === "string" ? entry.id : "";
    if (!id || !wanted.has(id) || seen.has(id)) {
      ignored.push(id || "(no id)");
      continue;
    }
    seen.add(id);
    verdicts.push({ id, evaluation: normalizeEvaluation(entry, source, mode) });
  }

  const missing: BulkMiss[] = requested
    .filter((item) => !seen.has(item.id))
    .map((item) => ({ id: item.id, reason: "no verdict returned for this question" }));

  return { verdicts, missing, ignored };
}

export interface GradePackOptions {
  items: BulkItem[];
  mode: WrittenGradeMode;
  signal?: AbortSignal;
  /** Called once per validated verdict, as it lands. */
  onVerdict: (verdict: BulkVerdict) => void;
  /** Called with the running counts, and with any per-question miss. */
  onProgress?: (state: { done: number; total: number; misses: BulkMiss[] }) => void;
  chunkSize?: number;
}

export interface GradePackResult {
  graded: number;
  total: number;
  misses: BulkMiss[];
  ignored: string[];
}

async function requestChunk(items: BulkItem[], apiKey: string, model: string, mode: WrittenGradeMode, signal?: AbortSignal) {
  const body: Record<string, unknown> = {
    contents: [{ parts: [{ text: buildBulkPrompt(items) }] }],
    generationConfig: {
      temperature: 0.1,
      responseMimeType: "application/json",
      responseSchema: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            score: { type: "integer", nullable: true },
            rubric: {
              type: "array",
              items: {
                type: "object",
                properties: { index: { type: "integer" }, met: { type: "boolean" } },
                required: ["index", "met"],
              },
            },
          },
          required: ["id", "score"],
        },
      },
    },
  };
  const response = await geminiRequest({ endpoint: "generateContent", feature: "grade", model, localKey: apiKey, body, signal });
  const text = await response.text();
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const payload = JSON.parse(text) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
  const reply = payload.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
  const parsed = parseJsonResponse(reply);
  // A bare array parses to an object with numeric keys through parseJsonResponse
  // only when it is an object; an array is returned as-is by JSON.parse, so take
  // whichever shape arrived.
  if (Array.isArray(parsed)) return parsed;
  const maybeArray = Object.values(parsed).find((v) => Array.isArray(v));
  if (Array.isArray(maybeArray)) return maybeArray;
  throw new Error("the reply was not a JSON array of verdicts");
}

/**
 * Grade every item, chunk by chunk.
 *
 * Each chunk is its own try/catch: a chunk that fails marks its own items
 * ungraded with the reason and the pack carries on. Every verdict is handed to
 * `onVerdict` the moment it is validated, so stopping keeps what landed.
 */
/** Decisions calls in flight at once in bulk mode. Each is one answer, so
 *  the bound is what keeps a 100-answer pack from opening 100 sockets - and
 *  from spending a free-tier key's per-minute quota in one burst. */
export const BULK_DECISIONS_CONCURRENCY = 5;

export async function gradePack(options: GradePackOptions): Promise<GradePackResult> {
  // Decisions mode grades per answer through gradeWithAI - the same path,
  // calibration and fallbacks as single grading. It used to fall into the
  // text chunk path below regardless of mode, so a Decisions-default student
  // silently got text-model verdicts in bulk, with a third calibration (no
  // system prompt) and no fallback.
  if (options.mode === "decisions") return gradePackWithDecisions(options);
  const apiKey = getApiKey();
  const model = getSelectedModel() || DEFAULT_GEMINI_MODEL;
  const misses: BulkMiss[] = [];
  const ignored: string[] = [];
  let graded = 0;
  const total = options.items.length;

  for (const chunk of chunkItems(options.items, options.chunkSize ?? BULK_CHUNK_SIZE)) {
    if (options.signal?.aborted) {
      for (const item of chunk) misses.push({ id: item.id, reason: "stopped before this question was graded" });
      break;
    }
    try {
      const raw = await requestChunk(chunk, apiKey, model, options.mode, options.signal);
      const matched = matchBulkResponse(chunk, raw, `Gemini ${model}`, options.mode);
      for (const verdict of matched.verdicts) {
        options.onVerdict(verdict);
        graded++;
      }
      misses.push(...matched.missing);
      ignored.push(...matched.ignored);
    } catch (err) {
      const reason = (err as Error)?.name === "AbortError" ? "stopped" : `could not be graded: ${(err as Error)?.message ?? "unknown error"}`;
      for (const item of chunk) misses.push({ id: item.id, reason });
    }
    options.onProgress?.({ done: graded, total, misses });
  }

  return { graded, total, misses, ignored };
}

async function gradePackWithDecisions(options: GradePackOptions): Promise<GradePackResult> {
  const misses: BulkMiss[] = [];
  let graded = 0;
  const total = options.items.length;
  let next = 0;
  const worker = async () => {
    while (next < options.items.length) {
      const item = options.items[next++];
      if (options.signal?.aborted) {
        misses.push({ id: item.id, reason: "stopped before this question was graded" });
        continue;
      }
      try {
        const evaluation = await gradeWithAI({
          question: item.question,
          modelAnswer: item.modelAnswer,
          rubric: item.rubric,
          userAnswer: item.userAnswer,
          mode: "decisions",
          signal: options.signal,
        });
        options.onVerdict({ id: item.id, evaluation });
        graded++;
      } catch (err) {
        const reason =
          (err as Error)?.name === "AbortError"
            ? "stopped"
            : `could not be graded: ${(err as Error)?.message ?? "unknown error"}`;
        misses.push({ id: item.id, reason });
      }
      options.onProgress?.({ done: graded, total, misses });
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(BULK_DECISIONS_CONCURRENCY, Math.max(1, total)) }, () => worker()),
  );
  return { graded, total, misses, ignored: [] };
}
