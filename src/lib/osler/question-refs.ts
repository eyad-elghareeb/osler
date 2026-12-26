/**
 * Question reference parsing for the QBank "build a test from IDs" flow.
 *
 * One question of identity, one place to change it: `normalizeQuestionRef` is
 * the ONLY function that decides what a question ID looks like. The site-wide
 * question ID format is still being settled, so the parser stays deliberately
 * permissive and lives behind that single function. Swapping the format
 * (digits only, a batch prefix, a different length) is a change to this file
 * and nothing else.
 *
 * Paste handling is forgiving on purpose. People copy IDs out of a review
 * screen, a spreadsheet column, a chat message or a support thread, so the
 * list can arrive with newlines, commas, semicolons, tabs, list bullets, a
 * leading "1)" or a trailing full stop. Everything here is pure, so the paste
 * rules are pinned by `scripts/test-question-refs.mjs`.
 */

import { foldRefDigits } from "@/lib/osler/qid";

/** Longest reference the parser will accept, in characters. */
export const QUESTION_REF_MAX_LENGTH = 64;

/**
 * Characters a reference may contain once the paste noise is stripped.
 * Deliberately loose: the current content ids use `-` and `_`, pack paths use
 * `/`, and a path-qualified reference joins the two with `#`. Digits-only
 * ids (the format being discussed) are a subset of this.
 */
const REF_CHARS = /^[A-Z0-9#/._-]+$/;

/** A line that starts with a list marker: "- ", "* ", "1. ", "2) ". */
const LEADING_MARKER_LINE = /^[ \t]*(?:[-•*·]|\d+[).])[ \t]+/gm;
/** Wrapping punctuation around a single token: quotes, backticks, brackets. */
const WRAPPERS = /^["'`([{<]+|["'`)\]}>]+$/g;
/** The word a number is written with, on its own: "سؤال", "question", "تذكرة". */
const LABEL_WORD = /^(?:سؤال|سوال|تذكرة|تذكره|question|ticket)$/i;

/** Sentence punctuation people leave on the last id of a line. */
const TRAILING_PUNCT = /[.,;:]+$/;

/**
 * Canonical form of one reference, or null when the token cannot be a
 * question ID at all.
 *
 * Swap point: when the format lands, tighten this function. The resolver and
 * the UI only ever see its output.
 */
export function normalizeQuestionRef(raw: string): string | null {
  if (typeof raw !== "string") return null;
  // Arabic-Indic digits name the same question as their ASCII form; fold
  // before any rule runs so "١٠٤٢" and "1042" are one reference, not a
  // silently dropped token.
  let value = foldRefDigits(raw.trim());
  if (!value) return null;
  value = value.replace(LEADING_MARKER_LINE, "");
  value = value.replace(WRAPPERS, "");
  value = value.replace(TRAILING_PUNCT, "");
  value = value.trim().toUpperCase();
  if (!value || value.length > QUESTION_REF_MAX_LENGTH) return null;
  if (!REF_CHARS.test(value)) return null;
  // A lone separator is not an id.
  if (!/[A-Z0-9]/.test(value)) return null;
  return value;
}

export interface ParsedRefList {
  /** Every non-empty token found in the paste, in paste order, uncleaned. */
  tokens: string[];
  /** Normalized, valid, de-duplicated references in paste order. */
  refs: string[];
  /** Normalized references that appeared more than once. */
  duplicates: string[];
  /** Tokens that cannot be a question ID. */
  invalid: string[];
}

/**
 * Parse a pasted list of question IDs.
 *
 * Order is preserved: the test is built in the order the IDs were pasted,
 * which is what a person pasting a reading list expects. Repeated IDs collapse
 * to their first position and are reported, never silently dropped.
 */
export function parseQuestionRefList(text: string): ParsedRefList {
  const cleaned = foldRefDigits(String(text ?? "")).replace(LEADING_MARKER_LINE, "");
  const tokens = cleaned
    // Arabic comma/semicolon separate a pasted Arabic list the same way
    // their Latin forms do.
    .split(/[\s,;،؛]+/)
    .map((token) => token.trim())
    // The number is written with its word ("سؤال 1042"), so a list copied out
    // of a screen arrives with label words in it. They are not references and
    // must not be reported as invalid ones.
    .filter((token) => token.length > 0 && !LABEL_WORD.test(token))
    .filter((token) => token.length > 0 && /[A-Za-z0-9]/.test(token));

  const refs: string[] = [];
  const seen = new Set<string>();
  const duplicates: string[] = [];
  const invalid: string[] = [];

  for (const token of tokens) {
    const ref = normalizeQuestionRef(token);
    if (!ref) {
      invalid.push(token);
      continue;
    }
    if (seen.has(ref)) {
      if (!duplicates.includes(ref)) duplicates.push(ref);
      continue;
    }
    seen.add(ref);
    refs.push(ref);
  }

  return { tokens, refs, duplicates, invalid };
}

/* ── Resolution (pure) ───────────────────────────────────────────────── */

/**
 * The generated lookup: `<REF>` → [pack path (category-relative, no trailing
 * slash), item id]. Written next to each category manifest by
 * `scripts/generate-content-manifests.js`.
 */
export interface QuestionRefIndex {
  version: number;
  entries: Record<string, [string, string]>;
}

export interface QuestionRefTarget {
  /** The normalized reference the reader pasted. */
  ref: string;
  category: string;
  /** Category-relative pack folder, no trailing slash. */
  path: string;
  /** The item's id inside that pack. */
  id: string;
}

export interface QuestionRefResolution {
  /** Resolved questions, in paste order, one entry per distinct question. */
  found: QuestionRefTarget[];
  /** References with no index entry. */
  missing: string[];
  /** References that pointed at a question already resolved from this paste. */
  duplicates: string[];
}

function lookupRef(index: QuestionRefIndex, ref: string): [string, string] | null {
  // A pasted `Q-1042` / `Q1042` names question 1042: the prefix is the
  // optional narrowing the search box accepts, and an index keyed by the
  // bare number must answer it. The verbatim key is tried first, so a
  // legacy ID stored in that exact form still wins. `T-1042` is a ticket
  // and never resolves to a question.
  const bare = /^[qQ]\s*[-_ ]?\s*([1-9][0-9]{0,6})$/.exec(ref)?.[1];
  const hit =
    index.entries[ref] ??
    index.entries[ref.toUpperCase()] ??
    (bare ? index.entries[bare] : undefined);
  if (!Array.isArray(hit) || hit.length !== 2) return null;
  const [path, id] = hit;
  if (typeof path !== "string" || typeof id !== "string" || !id) return null;
  return [path, id];
}

/**
 * Resolve parsed references against the index.
 *
 * Two different references can name the same question (an ID and its
 * path-qualified alias). Those collapse to the first occurrence and are
 * reported, so a pasted list of 20 that resolves to 18 questions says so
 * instead of quietly building an 18-question test.
 */
export function resolveQuestionRefs(
  refs: string[],
  index: QuestionRefIndex,
  category = "qbank",
): QuestionRefResolution {
  const found: QuestionRefTarget[] = [];
  const missing: string[] = [];
  const duplicates: string[] = [];
  const seenTargets = new Set<string>();

  for (const raw of refs) {
    const ref = normalizeQuestionRef(raw) ?? raw;
    const hit = lookupRef(index, ref);
    if (!hit) {
      missing.push(ref);
      continue;
    }
    const [path, id] = hit;
    const key = `${path}#${id}`;
    if (seenTargets.has(key)) {
      duplicates.push(ref);
      continue;
    }
    seenTargets.add(key);
    found.push({ ref, category, path, id });
  }

  return { found, missing, duplicates };
}

/**
 * Reverse lookup: the site-wide ID a (pack, item) pair resolves to.
 *
 * The ticket path needs this. A support ticket filed before the corpus had
 * IDs stores the pack-local pair (pack + item id); once that question is
 * stamped with an ID, the ticket resolves to it without rewriting the ticket.
 * A stored `qid` always beats the path-qualified alias for the same item.
 */
export function buildTargetToRefMap(index: QuestionRefIndex): Map<string, string> {
  const map = new Map<string, string>();
  for (const [ref, target] of Object.entries(index.entries)) {
    if (!Array.isArray(target) || target.length !== 2) continue;
    const key = `${target[0]}#${target[1]}`;
    const existing = map.get(key);
    // The alias form is `<path>#<id>`; a real ID has no `#`.
    if (!existing || (existing.includes("#") && !ref.includes("#"))) map.set(key, ref);
  }
  return map;
}
