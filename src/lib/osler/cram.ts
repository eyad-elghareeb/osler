/**
 * Cram mode: every question and its answer in one scrolling list.
 *
 * Not a quiz. The point is to move fast over a whole topic — question, the
 * correct option, one line of why — and to be able to do it with one hand on
 * the keyboard. That shape is decided here, away from the rendering, because
 * the things that make it usable are rules rather than pixels: what counts as
 * "the answer", what a one-line why is, and how a list is grouped.
 *
 * The question shape is the one the app already loads for a session
 * (`SessionQuestion`), so cram mode reads the packs the client already has and
 * nothing server-side has to change.
 */

/** The fields cram mode needs from a question. Structural on purpose: the real
 *  SessionQuestion satisfies it, and a test can hand in three fields. */
export interface CramSourceQuestion {
  id: string;
  stem: string;
  choices: string[];
  /** A single answer index, or the correct indices for a multi-select item.
   *  Content stores both shapes (`QuizQuestion.correct` is `number | number[]`),
   *  and the pool normalizes the array form onto `correctOptions` — but a
   *  caller reading raw pack JSON hands over the array itself. */
  correct: number | number[];
  correctOptions?: number[];
  multiple?: boolean;
  explanation?: string;
  /** Whatever the caller wants to group by: the pack's topic, or its title. */
  topic?: string | null;
}

export interface CramItem {
  id: string;
  stem: string;
  /** Letters of the correct options, e.g. "B" or "A, C". */
  correctLabels: string[];
  /** The correct option text, or every correct option joined for a multi-select. */
  correctText: string;
  /** One line of why: the first sentence of the explanation, capped. */
  why: string;
  /** Grouping key, already normalised (never empty). */
  topic: string;
  /** The student answered this one wrong in a previous session. */
  missed: boolean;
}

export type CramGroupMode = "topic" | "missed";

export interface CramGroup {
  /** Stable key: the topic string, or "missed"/"rest" for the missed grouping. */
  key: string;
  /** Display label; the caller translates the two special keys. */
  label: string;
  items: CramItem[];
}

/** How long a one-line why may be before it is cut. Long enough for a full
 *  clinical reason, short enough that a list of forty stays scannable. */
export const CRAM_WHY_MAX_CHARS = 160;

/** A question stem that is too long for a list row is shown cut, with the full
 *  text still available to the row's title. */
export const CRAM_STEM_MAX_CHARS = 400;

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

/** 0 → "A", 25 → "Z", 26 → "AA". Never negative, never blank. */
export function optionLetter(index: number): string {
  if (!Number.isFinite(index) || index < 0) return "?";
  let n = Math.floor(index);
  let out = "";
  do {
    out = LETTERS[n % 26] + out;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return out;
}

/**
 * The indices that count as correct.
 *
 * A multi-select question carries `correctOptions`; a single-answer question
 * carries `correct`. Both are read, because content stores a multi-select's
 * answer as `correct: [0, 2]` and only the pool normalizes it — a caller on
 * raw pack JSON would otherwise show "no answer recorded" for every
 * multi-select item, which is a missing answer pretending to be a missing key.
 * An out-of-range index is dropped rather than shown as a letter that does not
 * exist, and an empty result is honest: the caller renders "no answer recorded"
 * instead of inventing option A.
 */
export function correctIndices(question: CramSourceQuestion): number[] {
  const candidates = Array.isArray(question.correctOptions) && question.correctOptions.length > 0
    ? question.correctOptions
    : Array.isArray(question.correct)
      ? question.correct
      : [question.correct];
  const valid = candidates.filter((i) => Number.isInteger(i) && i >= 0 && i < question.choices.length);
  return [...new Set(valid)].sort((a, b) => a - b);
}

/**
 * Pack text as a plain-text list row must show it.
 *
 * Stems, choices and explanations are authored as markdown for the session
 * renderer, but a cram/review row is plain text — so `**58 mmHg**` reached
 * the student verbatim, asterisks and all, in every row that carried
 * emphasis. Strip the inline syntax (keeping the words), the same trade
 * `cardNoteTitle` makes for note titles. Paired markers only: a lone `*`
 * (multiplication, a footnote) and an intra-word `_` (HCO_3) are content,
 * not markup, and stay.
 */
export function cramPlainText(text: string): string {
  return (text ?? "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/\*([^*\n]+)\*/g, "$1")
    .replace(/(?<![\w])_([^_\n]+)_(?![\w])/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The first sentence of an explanation, capped at CRAM_WHY_MAX_CHARS.
 *
 * One line is the whole point: the explanation is written for a results screen
 * where it can run for a paragraph, and a cram list of forty paragraphs is not
 * something anyone scans. The cap cuts on a word boundary and says so with an
 * ellipsis, so a truncated line never looks like a complete sentence.
 */
export function oneLineWhy(explanation: string | undefined): string {
  const text = cramPlainText(explanation ?? "");
  if (!text) return "";
  // A sentence ends at . ! ? or ؟ followed by a space or the end.
  // Abbreviations ("e.g.") end mid-sentence, so a Latin boundary needs a
  // following capital. Arabic has no capitals, so an Arabic letter after
  // the stop is the boundary instead — without it every Arabic explanation
  // read as one sentence and the why carried the whole paragraph. A stop
  // after a one-letter word is a title or an initial ("د. محمد"), never
  // the end of the sentence, so those boundaries are skipped.
  let sentence = text;
  for (const boundary of text.matchAll(/[.!?؟](?=\s+[A-Z(؁-يٮ-ۓ]|\s*$)/g)) {
    const before = text.slice(0, boundary.index);
    const lastWord = before.slice(before.lastIndexOf(" ") + 1);
    if (lastWord.length <= 1) continue;
    sentence = text.slice(0, boundary.index + 1);
    break;
  }
  if (sentence.length <= CRAM_WHY_MAX_CHARS) return sentence;
  const cut = sentence.slice(0, CRAM_WHY_MAX_CHARS);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > 40 ? cut.slice(0, lastSpace) : cut).replace(/[.,;:]$/, "")}…`;
}

/** The stem as a list row shows it: single-spaced, capped, never empty. */
export function cramStem(stem: string): string {
  const text = cramPlainText(stem ?? "");
  if (!text) return "";
  if (text.length <= CRAM_STEM_MAX_CHARS) return text;
  const cut = text.slice(0, CRAM_STEM_MAX_CHARS);
  const lastSpace = cut.lastIndexOf(" ");
  return `${lastSpace > 80 ? cut.slice(0, lastSpace) : cut}…`;
}

/** A topic label that is safe to group on: trimmed, and never empty. */
export function normalizeTopic(topic: string | null | undefined): string {
  const text = (topic ?? "").replace(/\s+/g, " ").trim();
  return text || "Other";
}

/**
 * Build one cram item from a question.
 *
 * `missed` is the caller's answer to "did this student get it wrong before" —
 * cram mode does not know about progress, and making it look it up here would
 * tie a pure function to storage.
 */
export function toCramItem(question: CramSourceQuestion, opts: { topic?: string | null; missed?: boolean } = {}): CramItem {
  const indices = correctIndices(question);
  const labels = indices.map(optionLetter);
  const texts = indices.map((i) => cramPlainText(question.choices[i] ?? "")).filter(Boolean);
  return {
    id: question.id,
    stem: cramStem(question.stem),
    correctLabels: labels,
    correctText: texts.join(" · "),
    why: oneLineWhy(question.explanation),
    topic: normalizeTopic(opts.topic ?? question.topic),
    missed: opts.missed === true,
  };
}

/**
 * Group the list.
 *
 * "topic" groups by the pack's topic, alphabetically, with the biggest group
 * first inside equal names — a stable order matters because the list is read
 * top to bottom more than once.
 *
 * "missed" puts the questions the student got wrong first, then everything
 * else, so the same screen serves "review what I keep getting wrong" without a
 * separate mode.
 */
export function groupCramItems(items: CramItem[], mode: CramGroupMode): CramGroup[] {
  if (mode === "missed") {
    const missed = items.filter((i) => i.missed);
    const rest = items.filter((i) => !i.missed);
    const groups: CramGroup[] = [];
    if (missed.length) groups.push({ key: "missed", label: "missed", items: missed });
    if (rest.length) groups.push({ key: "rest", label: "rest", items: rest });
    return groups;
  }
  const byTopic = new Map<string, CramItem[]>();
  for (const item of items) {
    const bucket = byTopic.get(item.topic);
    if (bucket) bucket.push(item);
    else byTopic.set(item.topic, [item]);
  }
  return [...byTopic.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]) || b[1].length - a[1].length)
    .map(([topic, groupItems]) => ({ key: topic, label: topic, items: groupItems }));
}

/** Every item in reading order, for keyboard stepping across group boundaries. */
export function flattenCramGroups(groups: CramGroup[]): CramItem[] {
  return groups.flatMap((g) => g.items);
}

/**
 * Move the cursor by `delta`, wrapping at both ends.
 *
 * Wrapping is deliberate: the list is read at speed, and running off the bottom
 * back to the top is cheaper than noticing the list stopped.
 */
export function stepCramIndex(current: number, delta: number, total: number): number {
  if (total <= 0) return 0;
  if (!Number.isFinite(current) || current < 0) return 0;
  const next = (Math.trunc(current) + Math.trunc(delta)) % total;
  return next < 0 ? next + total : next;
}

/** How many of these the student has already got wrong, for the header line. */
export function cramCounts(items: CramItem[]): { total: number; missed: number; withWhy: number } {
  let missed = 0;
  let withWhy = 0;
  for (const item of items) {
    if (item.missed) missed += 1;
    if (item.why) withWhy += 1;
  }
  return { total: items.length, missed, withWhy };
}
