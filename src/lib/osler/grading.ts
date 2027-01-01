/**
 * Written-answer grading via Gemini API.
 * Mirrors the grading logic from written-engine.js.
 */

import type { WrittenEvaluation, WrittenGradeMode } from "./storage";
import { rubricEarnedPoints, rubricTotalPoints, type RubricItem } from "./types";
import { rubricText } from "./qbank-pool";
import { geminiRequest, hasGeminiAccess } from "./gemini-transport";
import { gradeWithDecisions } from "./decision-grade";
import { readLocal, writeLocal, removeLocal } from "@/lib/osler/local";
import { getConfig } from "./config";

// Resolve at CALL time: config may load after this module is evaluated.
export const WRITTEN_PASSING_PERCENT = 50;

/**
 * Fast or full written grading.
 *
 * Fast asks for the decision only - a score and, where the question has a
 * rubric, one met/not-met per criterion - and no prose. The prose is most of
 * the model's output, so this is the difference between roughly 62 output
 * tokens per answer and roughly 22. Full keeps the strengths, gaps and
 * feedback paragraph. Decisions is the default for every student (owner decision,
 * 2026-12-23) and fast/full are still there; the mode is a student setting (QuizSettings.writtenGradeMode)
 * that an admin default seeds, not a lock.
 */
export type { WrittenGradeMode };
export const DEFAULT_WRITTEN_GRADE_MODE: WrittenGradeMode = "decisions";

/**
 * The letter grade bands, in ONE place.
 *
 * Derived from the score in the app, never asked of the model: a model that
 * returns 82 and "A" is a contradiction nobody can arbitrate, and a letter
 * computed from the number cannot disagree with it. Anything that shows a
 * grade reads these bands, so the admin default and the student's card cannot
 * drift apart.
 */
export const WRITTEN_GRADE_BANDS: ReadonlyArray<{ min: number; grade: string }> = [
  { min: 90, grade: "A" },
  { min: 80, grade: "B" },
  { min: 70, grade: "C" },
  { min: 60, grade: "D" },
  { min: 0, grade: "F" },
];

/** The letter for a score, or null when the answer could not be assessed. */
export function writtenGrade(score: number | null): string | null {
  if (score === null || !Number.isFinite(score)) return null;
  const band = WRITTEN_GRADE_BANDS.find((b) => score >= b.min);
  return band ? band.grade : "F";
}

import { GEMINI_MODELS as GRADING_MODELS, DEFAULT_GEMINI_MODEL } from "./gemini-models";

const SYSTEM_PROMPT = [
  "You are an expert medical education grading assistant. Your role is to evaluate student written exam answers fairly, consistently, and constructively.",
  "",
  "# GRADING PHILOSOPHY",
  "This is a formative LEARNING TOOL, not a high-stakes summative exam. You are a generous grader.",
  "Core rule: when uncertain whether the student has covered a point, give them the benefit of the doubt.",
  "Partial understanding is valuable and must be rewarded.",
  "",
  "# OUTPUT REQUIREMENTS",
  "You MUST respond with a single raw JSON object and absolutely nothing else.",
  "No markdown fences, no backticks, no preamble, no explanation, no trailing text.",
  'The JSON object must contain exactly these keys:',
  '  "score"         : integer 0–100, or null if the answer cannot be assessed at all',
  `  "passed"        : boolean — true when final score >= ${WRITTEN_PASSING_PERCENT}`,
  '  "strengths"     : array of strings, minimum 2 items; name specific things the student got right',
  '  "gaps"          : array of strings; missing points phrased constructively ("Could also mention…"); use [] if fully correct',
  '  "feedback"      : string; 1–2 sentences of encouraging, personalised advice',
  "",
  "# GRADING METHODOLOGY — FOLLOW THESE STEPS IN ORDER",
  "Step 1. Decompose the model answer into N distinct key points.",
  "Step 2. For each key point, determine whether the student covered it. Accept synonyms, paraphrases, and clinical equivalents.",
  "Step 3. Compute raw score = (number of covered key points ÷ N) × 100.",
  "Step 4. Round the raw score UP to the nearest multiple of 5.",
  "Step 5. Apply a GENEROSITY BONUS of +5 points, capped at 100.",
  `Step 6. Set passed = true if final score >= ${WRITTEN_PASSING_PERCENT}.`,
  "",
  "# NEVER PENALISE",
  "• Paraphrasing or using simpler language that conveys the same meaning",
  "• Reordering list items",
  "• Including additional correct information not in the model answer",
  "• Minor spelling errors",
  "• Missing obscure details from a long comprehensive model answer",
  "• Using clinically accepted abbreviations or acronyms",
  "• Writing in bullet points or numbered lists instead of prose",
  "",
  "# FIELD GUIDANCE",
  "strengths: Be concrete and specific — reference the student's actual wording.",
  "gaps: Frame constructively — 'Could also mention…', 'A stronger answer would include…'.",
  "feedback: Open with a positive observation, then point to what to review. Keep under 60 words.",
].join("\n");

/**
 * The fast prompt: the decision, and nothing to read.
 *
 * Same philosophy as the full prompt - generous, reward partial understanding -
 * but the output is a score and a verdict per rubric criterion. There is no
 * instruction to write strengths, gaps or feedback, because asking for them and
 * throwing them away still costs the tokens.
 */
const FAST_SYSTEM_PROMPT = [
  "You are an expert medical education grading assistant. Decide how well a student's written answer covers a model answer.",
  "",
  "# GRADING PHILOSOPHY",
  "This is a formative LEARNING TOOL. You are a generous grader: when uncertain whether the student covered a point, give them the benefit of the doubt, and reward partial understanding.",
  "",
  "# OUTPUT REQUIREMENTS",
  "You MUST respond with a single raw JSON object and absolutely nothing else.",
  "No markdown fences, no backticks, no preamble, no explanation, no trailing text.",
  'The JSON object must contain exactly these keys:',
  '  "score"  : integer 0–100, or null if the answer cannot be assessed at all',
  '  "rubric" : array of {"index": integer, "met": boolean}, one entry for every rubric criterion you were given, where index is the bracketed number the criterion was labelled with (the first criterion is [0]), or [] when no rubric was supplied',
  "",
  "# METHOD",
  "Step 1. Decompose the model answer into distinct key points.",
  "Step 2. For each key point, decide whether the student covered it. Accept synonyms, paraphrases and clinical equivalents.",
  "Step 3. Score = (covered points ÷ total points) × 100, rounded up to the nearest multiple of 5, plus a generosity bonus of 5 capped at 100.",
  "Step 4. For each rubric criterion, decide met or not met on the same generous standard.",
  "Do not write any prose. The score and the rubric decisions are the whole answer.",
].join("\n");

const STORAGE_KEYS = {
  apiKey: "osler_gemini_api_key",
  model: "osler_gemini_model",
} as const;

export function getApiKey(): string {
  if (typeof window === "undefined") return "";
  return readLocal(STORAGE_KEYS.apiKey) ?? "";
}

/** Returns false when the browser refused the write. */
export function setApiKey(key: string): boolean {
  return writeLocal(STORAGE_KEYS.apiKey, key);
}

export function getSelectedModel(): string {
  if (typeof window === "undefined") return DEFAULT_GEMINI_MODEL;
  const stored = readLocal(STORAGE_KEYS.model);
  if (stored) return stored;
  // No student choice yet: the instance default (`defaults.ai.model`),
  // then the built-in. A stored choice always wins.
  try {
    return getConfig().defaults.ai.model || DEFAULT_GEMINI_MODEL;
  } catch {
    return DEFAULT_GEMINI_MODEL;
  }
}

/** Exported for the test that pins the rubric numbering (see below). */
export function buildUserPrompt(
  question: string,
  modelAnswer: string,
  rubric: string[],
  userAnswer: string,
): string {
  const parts = [
    "## QUESTION",
    question,
    "",
    "## MODEL ANSWER",
    modelAnswer || "(No model answer supplied.)",
    "",
  ];
  if (rubric && rubric.length > 0) {
    parts.push("## RUBRIC");
    // Criteria are labelled with their 0-based index, in brackets, because
    // that index is what the model echoes back and what the verdict stores
    // and the card looks up (`r.index === i`). Numbering them 1..N here
    // shifted every tick one criterion down: the first line showed the
    // second criterion's verdict and the last line never showed at all.
    // The Decisions path already stores 0-based indices; this keeps the
    // text paths on the same numbering.
    parts.push(rubric.map((r, i) => `[${i}] ${r}`).join("\n"));
    parts.push("");
  }
  parts.push("## STUDENT'S ANSWER");
  parts.push(userAnswer);
  parts.push("");
  parts.push("Apply your grading methodology now and return the JSON object only.");
  return parts.join("\n");
}

export function parseJsonResponse(text: string): Record<string, unknown> {
  const cleaned = String(text).trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start !== -1 && end > start) {
      const sliced = cleaned.slice(start, end + 1);
      try { return JSON.parse(sliced); } catch { /* fall through */ }
    }
    throw new Error("Could not parse Gemini response as JSON");
  }
}

export function normalizeEvaluation(
  raw: Record<string, unknown>,
  source: string,
  mode: WrittenGradeMode = "full",
): WrittenEvaluation {
  let rawScore = raw.score;
  let score: number | null;
  if (rawScore === null || rawScore === undefined || rawScore === "" || rawScore === "N/A") {
    score = null;
  } else {
    // A model that answers "85%" or "85/100" means 85, and `Number()` turns
    // that into NaN - which used to hand the student "not assessed" for a
    // perfectly good grade. Accept the integer with an optional percentage
    // suffix; anything genuinely ambiguous (a 0-1 fraction, "high", "1/2")
    // still reads as ungradable rather than a guess.
    const text = typeof rawScore === "string" ? rawScore.trim() : "";
    const match = text ? /^(\d{1,3}(?:\.\d+)?)\s*(?:%|percent|points?|\/\s*100)?$/i.exec(text) : null;
    const n = match ? Number(match[1]) : Number(rawScore);
    // Only a value strictly between 0 and 1 is ambiguous (a fraction whose
    // scale we cannot know); 0, negatives and anything >= 1 go through and are
    // clamped below.
    const plausible = isFinite(n) && !(n > 0 && n < 1);
    score = plausible ? n : null;
  }
  if (score !== null) score = Math.max(0, Math.min(100, Math.round(score)));

  const passed = score !== null && score >= WRITTEN_PASSING_PERCENT;

  // Only strings survive: `map(String)` turned a null entry into the word
  // "null" and an object entry into "[object Object]" on the student's card.
  const lines = (value: unknown): string[] =>
    Array.isArray(value)
      ? value.filter((v): v is string => typeof v === "string").map((s) => s.trim()).filter(Boolean)
      : typeof value === "string"
        ? value.split("\n").map((s) => s.replace(/^[-*•]\s*/, "").trim()).filter(Boolean)
        : [];
  const strengths = lines(raw.strengths);
  const gaps = lines(raw.gaps);

  // Trim before the emptiness check: a reply of "   " used to pass the truthy
  // test and then trim to "", leaving the card with a blank feedback body.
  const feedbackText = raw.feedback ? String(raw.feedback).trim() : "";
  // In fast mode there is deliberately no feedback: the fallback sentence
  // exists for a full-mode reply that forgot one, and printing it on a fast
  // verdict would be the card inventing prose the mode exists to avoid.
  const feedback = mode === "fast"
    ? ""
    : feedbackText || "Review the model answer and adjust your final mark if needed.";

  // Per-criterion decisions, when the mode asks for them. Indexed by the
  // question's own rubric order so the panel can put a tick beside the line the
  // student already reads. A malformed entry is dropped rather than guessed.
  const rubric = Array.isArray(raw.rubric)
    ? raw.rubric
        .map((entry) => {
          const row = entry as Record<string, unknown>;
          const index = Number(row?.index);
          if (!Number.isInteger(index) || index < 0) return null;
          return { index, met: row?.met === true };
        })
        .filter((row): row is { index: number; met: boolean } => row !== null)
        // A duplicated index keeps its first verdict: the card looks rows up
        // by index, so a second row for the same criterion is dead weight
        // that could only disagree with the one actually shown.
        .filter((row, i, rows) => rows.findIndex((r) => r.index === row.index) === i)
    : null;

  // `grade` is derived here, from the score, and never read from the model.
  return { score, passed, grade: writtenGrade(score), rubric, strengths, gaps, feedback, source };
}

export interface GradeOptions {
  question: string;
  modelAnswer?: string;
  rubric?: string[];
  userAnswer: string;
  /** Decisions is the default; fast/full remain student choices. */
  mode?: WrittenGradeMode;
  signal?: AbortSignal;
  onProgress?: (model: string) => void;
}

export async function gradeWithAI(options: GradeOptions): Promise<WrittenEvaluation> {
  const apiKey = getApiKey();
  if (!hasGeminiAccess(apiKey)) throw new Error("No Gemini API key saved.");

  // The Decisions API path, when the student's setting selects it. A model the
  // account cannot use is the one failure that falls back: it says nothing
  // about this answer, and grading a student's work is not the place to fail
  // for a reason the student cannot act on. A content refusal and a refused key
  // are both about this answer or this account, so they are thrown with the
  // classifier's own message rather than silently retried on another model.
  if ((options.mode ?? DEFAULT_WRITTEN_GRADE_MODE) === "decisions") {
    const decision = await gradeWithDecisions({
      question: options.question,
      modelAnswer: options.modelAnswer,
      rubric: rubricText(options.rubric) ?? [],
      userAnswer: options.userAnswer,
      signal: options.signal,
      localKey: apiKey,
    });
    if (decision.evaluation && !decision.uncertain) return decision.evaluation;
    if (
      !decision.uncertain &&
      decision.failure?.kind !== "unavailable" &&
      decision.failure?.kind !== "rate_limited"
    ) {
      throw new Error(decision.failure?.message ?? "the Decisions API could not grade this answer");
    }
    // Fall through to the text model, in fast mode: the prose would cost more
    // and the student asked for the cheap path. Three roads lead here - the
    // model is unavailable to this account, its quota is exhausted (the text
    // model has its own), or the rubric mean and the level mark disagreed
    // widely enough that neither reading should be trusted alone.
  }
  const model = getSelectedModel();
  // Reaching here with mode "decisions" means the Decisions model was
  // unavailable and the call fell through above: the text model runs in fast
  // mode, as the comment there promises, not in the full-prose shape the
  // "decisions" value would otherwise select below.
  const mode: WrittenGradeMode =
    (options.mode ?? DEFAULT_WRITTEN_GRADE_MODE) === "decisions"
      ? "fast"
      : (options.mode ?? DEFAULT_WRITTEN_GRADE_MODE);

  const userPrompt = buildUserPrompt(
    options.question,
    options.modelAnswer || "",
    rubricText(options.rubric) ?? [],
    options.userAnswer,
  );

  // Try selected model first, then fall back to default
  const attempts = [
    { model, jsonMode: true },
    { model, jsonMode: false },
  ];
  if (model !== DEFAULT_GEMINI_MODEL) {
    attempts.push({ model: DEFAULT_GEMINI_MODEL, jsonMode: true });
    attempts.push({ model: DEFAULT_GEMINI_MODEL, jsonMode: false });
  }

  let lastError: Error | null = null;
  for (const attempt of attempts) {
    if (options.signal?.aborted) throw new DOMException("Grading cancelled.", "AbortError");
    try {
      options.onProgress?.(attempt.model);
      const result = await callGemini(userPrompt, apiKey, attempt.model, attempt.jsonMode, mode, options.signal);
      return normalizeEvaluation(result, `Gemini ${attempt.model}${attempt.jsonMode ? "" : " (compat)"}`, mode);
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (lastError.name === "AbortError") throw lastError;
    }
  }
  throw lastError || new Error("All grading attempts failed.");
}

async function callGemini(
  userPrompt: string,
  apiKey: string,
  model: string,
  jsonMode: boolean,
  mode: WrittenGradeMode,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const body: Record<string, unknown> = {
    systemInstruction: { parts: [{ text: mode === "fast" ? FAST_SYSTEM_PROMPT : SYSTEM_PROMPT }] },
    contents: [{ parts: [{ text: userPrompt }] }],
  };

  const genConfig: Record<string, unknown> = { temperature: 0.1 };
  if (jsonMode) {
    genConfig.responseMimeType = "application/json";
    // The schema follows the mode: in fast the model is not even given a field
    // to write prose into, which is what makes the saving real rather than a
    // request it can ignore.
    genConfig.responseSchema = mode === "fast"
      ? {
          type: "object",
          properties: {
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
          required: ["score", "rubric"],
        }
      : {
          type: "object",
          properties: {
            score: { type: "integer", nullable: true },
            passed: { type: "boolean" },
            strengths: { type: "array", items: { type: "string" } },
            gaps: { type: "array", items: { type: "string" } },
            feedback: { type: "string" },
          },
          required: ["score", "passed", "strengths", "gaps", "feedback"],
        };
  }
  body.generationConfig = genConfig;

  const controller = new AbortController();
  const timeout = 30000; // 30s default
  const timeoutId = setTimeout(() => controller.abort(), timeout);

  const combinedSignal = signal
    ? combineSignals(signal, controller.signal)
    : controller.signal;

  try {
    const response = await geminiRequest({
      endpoint: "generateContent",
      feature: "grade",
      model,
      localKey: apiKey,
      body,
      signal: combinedSignal,
    });

    const text = await response.text();
    let payload: Record<string, unknown> | null = null;
    try { payload = text ? JSON.parse(text) as Record<string, unknown> : null; } catch { /* ignore */ }

    if (!response.ok) {
      const msg = payload && (payload.error as Record<string, unknown>)?.message
        ? String((payload.error as Record<string, unknown>).message)
        : text;
      throw new Error(`Gemini ${model} returned HTTP ${response.status}: ${msg}`);
    }

    const candidateText = extractGeminiText(payload);
    return parseJsonResponse(candidateText);
  } finally {
    clearTimeout(timeoutId);
  }
}

function extractGeminiText(payload: Record<string, unknown> | null): string {
  if (!payload) return "";
  try {
    const candidates = payload.candidates as Array<Record<string, unknown>> | undefined;
    if (!candidates || candidates.length === 0) return "";
    const content = candidates[0].content as Record<string, unknown> | undefined;
    if (!content) return "";
    const parts = content.parts as Array<Record<string, unknown>> | undefined;
    if (!parts || parts.length === 0) return "";
    return String(parts[0].text || "");
  } catch {
    return "";
  }
}

function combineSignals(...signals: AbortSignal[]): AbortSignal {
  const controller = new AbortController();
  for (const signal of signals) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      return controller.signal;
    }
    signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

/**
 * A written item's mark, derived from its own rubric ticks.
 *
 * This is THE rule for a rubric-marked written answer. The rail colour
 * (`questionIsCorrect`), the stored evaluation and the manual card all read
 * it, so they cannot disagree, and `WRITTEN_PASSING_PERCENT` is the only
 * threshold in the app: no caller may introduce a second one.
 *
 * Returns null when there is nothing to derive from - no rubric at all, or a
 * rubric whose points are all zero or absent (`total <= 0`). Those items keep
 * the old behaviour instead (createManualEvaluation's hasContent, with the
 * Pass/Fail buttons), because a rubric that scores nothing cannot mark
 * anything, and a silent 0% would fail a student who wrote a good answer.
 */
export function rubricVerdict(
  rubric: RubricItem[] | undefined,
  checked: boolean[] | undefined,
  maxScore?: number,
): { earned: number; total: number; ratio: number; score: number; passed: boolean } | null {
  const total = maxScore ?? rubricTotalPoints(rubric);
  if (!(total > 0)) return null;
  const earned = rubricEarnedPoints(rubric, checked);
  const ratio = earned / total;
  return {
    earned,
    total,
    ratio,
    score: Math.round(ratio * 100),
    passed: ratio >= WRITTEN_PASSING_PERCENT / 100,
  };
}

/**
 * The card a written answer gets when it is marked without the AI.
 *
 * With a rubric the mark comes from the ticks, by `rubricVerdict`, so
 * "Passed" means the rubric's own passing percentage and not "there is some
 * text in the box" - which is what it used to mean, and what the Pass/Fail
 * buttons then overrode. Without a rubric (or with one that carries no
 * points) there is nothing to derive from, so the old rule stands: an
 * attempted answer counts as passed and the student sets the final mark with
 * the buttons.
 */
export function createManualEvaluation(
  userAnswer: string,
  hasPhoto = false,
  rubric?: { earned: number; total: number; score: number; passed: boolean } | null,
): WrittenEvaluation {
  const hasContent = (userAnswer || "").trim().length > 0 || hasPhoto;
  if (rubric) {
    return {
      score: rubric.score,
      passed: rubric.passed,
      strengths: [],
      gaps: [],
      feedback: `Marked from the rubric: ${rubric.earned} of ${rubric.total} points (${rubric.score}%). Tick or untick the criteria above to change the mark.`,
      source: "Manual grade",
    };
  }
  return {
    score: null,
    passed: hasContent,
    strengths: hasContent ? ["Answer attempted and ready for self review."] : [],
    gaps: hasContent ? [] : ["No answer was provided before self grading."],
    feedback: "Compare your response with the model answer, then choose Pass or Fail for the final mark.",
    source: "Manual grade",
  };
}

const TRANSCRIPTION_PROMPT = [
  "You are an OCR and formatting assistant. Transcribe ALL handwritten or printed text from this photo of a written answer.",
  "Return the transcribed text using Markdown formatting:",
  "- Tables must be formatted as Markdown tables with pipe separators and header rows (| Col1 | Col2 |\\n|---|---|\\n| ... |).",
  "- Bullet lists should use - or * syntax.",
  "- Numbered lists should use 1. 2. 3. syntax.",
  "- Headings/section titles should use ## or ### syntax if visually prominent.",
  "- Bold text (underlined or circled) should use **bold** syntax.",
  "- Preserve line breaks and paragraph structure.",
  "- Code-like text or diagrams should be wrapped in ``` code blocks.",
  "- If the photo contains multiple sections or numbered parts, separate them with blank lines.",
  "Do NOT add commentary, labels, or wrapping outside the transcribed content.",
  "Preserve the student's original wording exactly. Do not correct spelling or grammar.",
  "Output only the Markdown-formatted transcription — nothing else.",
].join("\n");

export interface TranscribeOptions {
  photoBase64: string;
  mimeType?: string;
  signal?: AbortSignal;
}

export async function transcribePhoto(options: TranscribeOptions): Promise<string> {
  const apiKey = getApiKey();
  if (!hasGeminiAccess(apiKey)) throw new Error("No Gemini API key saved.");
  const model = getSelectedModel();

  const attempts = [model, DEFAULT_GEMINI_MODEL];
  const unique = [...new Set(attempts)];

  let lastError: Error | null = null;
  for (const m of unique) {
    if (options.signal?.aborted) throw new DOMException("Transcription cancelled.", "AbortError");
    try {
      const body: Record<string, unknown> = {
        systemInstruction: { parts: [{ text: TRANSCRIPTION_PROMPT }] },
        contents: [{
          parts: [
            { text: "Transcribe all text in this image, formatting tables as Markdown tables, lists as Markdown lists, and preserving structure:" },
            { inlineData: { mimeType: options.mimeType || "image/jpeg", data: options.photoBase64 } },
          ],
        }],
      };
      body.generationConfig = { temperature: 0 };

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 30000);
      const combinedSignal = options.signal
        ? combineSignals(options.signal, controller.signal)
        : controller.signal;

      try {
        const response = await geminiRequest({
          endpoint: "generateContent",
          feature: "grade",
          model: m,
          localKey: apiKey,
          body,
          signal: combinedSignal,
        });
        const text = await response.text();
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        let payload: Record<string, unknown> | null = null;
        try { payload = JSON.parse(text); } catch { /* ignore */ }
        const result = extractGeminiText(payload).trim();
        if (result) return result;
        throw new Error("Empty transcription response");
      } finally {
        clearTimeout(timeoutId);
      }
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (lastError.name === "AbortError") throw lastError;
    }
  }
  throw lastError || new Error("Transcription failed on all models.");
}
