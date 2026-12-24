import type { RetiredQid } from "./qid";

/**
 * Osler content schemas — TypeScript types matching Osler v1 content packs.
 * Each engine (quiz, bank, flashcard, written, osce) has its own content shape.
 */export type EngineType =
  | "quiz"
  | "bank"
  | "flashcard"
  | "written"
  | "osce"
  | "library"
  | "video"
  | "mixed"
  | "exam";

/** Content language. `en` is the default when omitted. */
export type ContentLang = "en" | "ar";

/**
 * How a newer attempt resolves against a question's stored wrong/flagged
 * state when progress filters (wrong/flagged pools, retakes) read it:
 * "override" — the latest attempt replaces the outcome (a question answered
 * correctly in a retake leaves the wrong pool);
 * "accumulate" — the sets only grow: anything ever wrong (`attempts >
 * correctCount`) and anything ever flagged (`everFlagged`) stays eligible.
 */
export type ProgressResolution = "override" | "accumulate";

export interface ContentMeta {
  uid: string;
  title: string;
  description?: string;
  icon?: string;
  tags?: string[];
  schemaVersion?: string;
  createdAt?: string;
  updatedAt?: string;
  /** Language this content was authored in. Drives `dir` on the rendered body. */
  lang?: ContentLang;
  /**
   * Library articles this item is linked to, as library-relative paths
   * ("cardiology/ischemic-syndrome/st-elevation-mi.md"; the extension and
   * folders may be omitted and are resolved against the library tree).
   * The quiz view surfaces them as "Related articles" and pins them at the
   * top of the article picker. Absent means no explicit link — the picker
   * then falls back to tag/title matching.
   */
  relatedArticles?: string[];
}

/* ── Content Chapters ─────────────────────────────────────────────── */

/**
 * Root-level chapter definition for a chapterized content pack.
 * Supports:
 *  - 1-based question index ranges: `start: 1, end: 40` or `from: 1, to: 40`
 *  - range string: `range: "1-40"` or `range: "q1-q40"`
 *  - explicit question ids: `questionIds: ["q-001", "q-002"]`
 *  - explicit passage ids: `passageIds: ["p-001"]`
 */
export interface ContentChapter {
  id: string;
  title: string;
  description?: string;
  start?: number;
  end?: number;
  from?: number;
  to?: number;
  range?: string;
  questionIds?: string[];
  passageIds?: string[];
  /**
   * Library articles this item is linked to, as library-relative paths
   * ("cardiology/ischemic-syndrome/st-elevation-mi.md"; the extension and
   * folders may be omitted and are resolved against the library tree).
   * The quiz view surfaces them as "Related articles" and pins them at the
   * top of the article picker. Absent means no explicit link — the picker
   * then falls back to tag/title matching.
   */
  relatedArticles?: string[];
}

/* ── Content Tree (folder-based discovery) ─────────────────────────── */

/** A node in the content tree derived from folder structure. */
export interface ContentTreeNode {
  uid: string;
  title: string;
  type: EngineType;
  description?: string;
  /** Relative path from the category root (with trailing /). */
  path: string;
  /** Data JSON files in this folder (present only on leaf nodes). */
  files?: string[];
  /** Image asset filenames in this folder's `images/` subfolder (leaf nodes only). */
  images?: string[];
  /** Number of study questions represented by this pack or its descendants. */
  questionCount?: number;
  /** Number of source items represented by this pack or its descendants. */
  itemCount?: number;
  /** Number of leaf packs represented by this node. */
  packCount?: number;
  /**
   * Admin-assigned icon name from the curated set (`@/lib/osler/folder-icons`),
   * copied by the manifest generators from the config's `folderIcons` map.
   * Absent means the app's default folder glyph. The name is resolved to a
   * component at render time, so an icon retired from the set degrades to the
   * default instead of breaking the node.
   */
  icon?: string;
  /**
   * Admin-assigned display order among siblings (ascending). Nodes without
   * an order keep the default alphabetical position and sort after any node
   * that does have one. See config `contentOrder`.
   */
  order?: number;
  /**
   * Admin review weight for this pack, 0-100, copied by the manifest
   * generators from the pack's own data file (`reviewWeight` at its top level
   * or in its `meta` block). Absent means the file is not exam material and
   * contributes nothing to the review list's weighted tier.
   *
   * It rides the file rather than an instance setting on purpose: a weight in
   * the config is a second channel that can go stale against the content it
   * describes, and the config's own admin route rejects unknown top-level
   * sections anyway.
   */
  reviewWeight?: number;
  /**
   * The folder's own weight, 0-100, read from a `folder.json` beside the packs
   * it governs. Present only on folder nodes that have one, and only for the
   * admin UI: a pack's effective `reviewWeight` is already resolved by the
   * generator (its own number, else the nearest folder's), so nothing in the
   * student path has to walk ancestors to answer "what will this score".
   *
   * It is a separate key from `reviewWeight` on purpose - the folder states a
   * default, the pack states a decision, and showing them as one number would
   * hide which one an admin is looking at.
   */
  folderWeight?: number;
  /** Pack-level topic tags, generated from the underlying content. */
  tags?: string[];
  /** Child nodes — empty array for leaf (content-having) nodes. */
  items: ContentTreeNode[];
  /**
   * Language this pack's content is authored in (BCP-47 subset: `en` | `ar`).
   * When set on a parent folder, children inherit unless they override.
   * Defaults to `en` if absent.
   */
  lang?: ContentLang;

  /* ── OSCE station summary (manifest-only, no full pack fetch needed) ── */

  /** Lightweight per-station preview for OSCE packs (id/title/specialty/difficulty/type/time). */
  stationSummary?: OsceStationSummary[];
  /** Distinct station specialties across this pack and its descendants. */
  stationSpecialties?: string[];
  /** Distinct station difficulty labels (e.g. "Easy", "Medium", "Hard"). */
  stationDifficulties?: string[];
  /** Distinct station types ("history" | "data-interp"). */
  stationTypes?: string[];
  /** Longest station time (minutes) under this node — drives lobby duration hints. */
  stationTimeMax?: number;
}

/** Station preview embedded in the manifest for OSCE packs. Excludes patient
 *  profiles, rubrics, and hidden info so the manifest stays small and the
 *  lobby can render without fetching the full stations.json. */
export interface OsceStationSummary {
  id?: string;
  title?: string;
  specialty?: string;
  difficulty?: string;
  type?: string;
  time?: number;
}

/** Per-category manifest listing the full tree. */
export interface CategoryManifest {
  type: EngineType;
  items: ContentTreeNode[];
}

/* ── Quiz ────────────────────────────────────────────────────────────── */
/** An image attached to a question. `src` resolves like flashcard assets —
 *  a bare filename is looked up in the pack's `images/` subfolder.
 *  Can also be an external CDN link (http://, https://, //). */
export interface ContentImage {
  src: string;
  alt?: string;
  caption?: string;
}

/** UWorld-style supporting material attached to a question. Exhibits may be
 *  HTML/Markdown tables, documents, audio, video or an iframe, and a question
 *  can carry several behind a tab strip. */
export type ExhibitType = "image" | "html" | "table" | "document" | "audio" | "video" | "iframe";

export interface Exhibit {
  id: string;
  title?: string;
  type: ExhibitType;
  /** Rich text, HTML, Markdown/GFM table or document body. */
  content?: string;
  /** Pack-relative asset path or absolute URL for media/iframe exhibits. */
  src?: string;
  /** Extra images rendered alongside the exhibit content. */
  images?: ContentImage | ContentImage[] | string | string[];
  /** Format hint for documents (pdf, csv, txt, …). */
  mime?: string;
}

export interface QuizQuestion {
  id: string;
  /**
   * Site-wide question number, authored here rather than assigned by a
   * database at import (see `qid.ts` for the rules). Bare digits, no prefix:
   * the word beside it ("سؤال 1042") carries the meaning. It never changes —
   * not on edit, not on reorder, not when the item moves pack — and a number
   * is never reissued after its item is removed.
   */
  qid?: string;
  question: string;
  /** Optional image(s) shown above the stem (resolved against the pack folder or direct CDN URL). */
  images?: ContentImage | ContentImage[] | string | string[];
  options: string[];
  /** Single-answer index, or the correct indices for a multi-select item. */
  correct: number | number[];
  /** Explicit multi-select marker — set by importers and the structured editor. */
  multiple?: boolean;
  minSelect?: number;
  maxSelect?: number;
  /** Scoring rule for a multi-select item. */
  scoring?: "all-or-nothing" | "partial";
  explanation: string;
  /** Optional image(s) shown below the explanation. */
  explanationImages?: ContentImage | ContentImage[] | string | string[];
  tags?: string[];
  /**
   * Library articles this item is linked to, as library-relative paths
   * ("cardiology/ischemic-syndrome/st-elevation-mi.md"; the extension and
   * folders may be omitted and are resolved against the library tree).
   * The quiz view surfaces them as "Related articles" and pins them at the
   * top of the article picker. Absent means no explicit link — the picker
   * then falls back to tag/title matching.
   */
  relatedArticles?: string[];
  difficulty?: number;
  chapter?: string;
  chapterId?: string;
  exhibits?: Exhibit[];
}

/* ── EMQ (Extended Matching Questions) ──────────────────────────────────── */

/**
 * One scored stem inside an EMQ set. Behaves like a passage sub-question:
 * it renders as its own MCQ in the session pool, but shares the parent
 * set's option list and stays linked to its siblings via `emqSetId`.
 * `correct` is the zero-based index into the parent set's `options`.
 */
export interface EmqStem {
  id: string;
  /**
   * Site-wide question number, authored here rather than assigned by a
   * database at import (see `qid.ts` for the rules). Bare digits, no prefix:
   * the word beside it ("سؤال 1042") carries the meaning. It never changes —
   * not on edit, not on reorder, not when the item moves pack — and a number
   * is never reissued after its item is removed.
   */
  qid?: string;
  question: string;
  /** Optional image(s) shown above the stem; falls back to the set image. */
  images?: ContentImage | ContentImage[] | string | string[];
  correct: number;
  explanation: string;
  /** Optional image(s) shown below the explanation. */
  explanationImages?: ContentImage | ContentImage[] | string | string[];
  tags?: string[];
  /**
   * Library articles this item is linked to, as library-relative paths
   * ("cardiology/ischemic-syndrome/st-elevation-mi.md"; the extension and
   * folders may be omitted and are resolved against the library tree).
   * The quiz view surfaces them as "Related articles" and pins them at the
   * top of the article picker. Absent means no explicit link — the picker
   * then falls back to tag/title matching.
   */
  relatedArticles?: string[];
  difficulty?: number;
  chapter?: string;
  chapterId?: string;
}

/**
 * An extended-matching set: one shared option list (typically 6–12
 * options) answering several clinical stems (typically 2–5). Each option
 * may be used once, more than once, or not at all; each stem scores 1 point.
 */
export interface EmqSet {
  id: string;
  /** The theme naming the shared list, e.g. "Causes of acute chest pain". */
  theme: string;
  /** Per-set instruction; falls back to the standard reuse sentence when omitted. */
  instruction?: string;
  /** Shared option list — every stem in `stems` answers from this list. */
  options: string[];
  /** Optional image(s) shown with the theme; a stem image overrides it. */
  images?: ContentImage | ContentImage[] | string | string[];
  tags?: string[];
  /**
   * Library articles this item is linked to, as library-relative paths
   * ("cardiology/ischemic-syndrome/st-elevation-mi.md"; the extension and
   * folders may be omitted and are resolved against the library tree).
   * The quiz view surfaces them as "Related articles" and pins them at the
   * top of the article picker. Absent means no explicit link — the picker
   * then falls back to tag/title matching.
   */
  relatedArticles?: string[];
  difficulty?: number;
  chapter?: string;
  chapterId?: string;
  stems: EmqStem[];
}

export interface QuizContent {
  meta: ContentMeta;
  /**
   * Numbers whose items are gone but whose number must never be reused.
   * Carried on the pack root so the trace travels with the content (see
   * `RetiredQid` in `qid.ts`).
   */
  retiredQids?: RetiredQid[];
  type: "quiz";
  chapters?: ContentChapter[];
  questions: QuizQuestion[];
  prompts?: WrittenPrompt[];
  emqs?: EmqSet[];
}

/* ── Bank (passage-based) ────────────────────────────────────────────── */
export interface BankQuestion {
  id: string;
  /**
   * Site-wide question number, authored here rather than assigned by a
   * database at import (see `qid.ts` for the rules). Bare digits, no prefix:
   * the word beside it ("سؤال 1042") carries the meaning. It never changes —
   * not on edit, not on reorder, not when the item moves pack — and a number
   * is never reissued after its item is removed.
   */
  qid?: string;
  /** Present for passage-backed questions; omitted for flat bank questions. */
  passageId?: string;
  question: string;
  /** Optional image(s) shown above the question stem. */
  images?: ContentImage | ContentImage[] | string | string[];
  options: string[];
  correct: number | number[];
  multiple?: boolean;
  minSelect?: number;
  maxSelect?: number;
  scoring?: "all-or-nothing" | "partial";
  explanation: string;
  /** Optional image(s) shown below the explanation. */
  explanationImages?: ContentImage | ContentImage[] | string | string[];
  tags?: string[];
  /**
   * Library articles this item is linked to, as library-relative paths
   * ("cardiology/ischemic-syndrome/st-elevation-mi.md"; the extension and
   * folders may be omitted and are resolved against the library tree).
   * The quiz view surfaces them as "Related articles" and pins them at the
   * top of the article picker. Absent means no explicit link — the picker
   * then falls back to tag/title matching.
   */
  relatedArticles?: string[];
  difficulty?: number;
  chapter?: string;
  chapterId?: string;
  exhibits?: Exhibit[];
}

export interface BankPassage {
  id: string;
  content: string;
  /** Optional image(s) shown alongside the passage text. */
  images?: ContentImage | ContentImage[] | string | string[];
  questions: BankQuestion[];
  chapter?: string;
  chapterId?: string;
  /**
   * Library articles this item is linked to, as library-relative paths
   * ("cardiology/ischemic-syndrome/st-elevation-mi.md"; the extension and
   * folders may be omitted and are resolved against the library tree).
   * The quiz view surfaces them as "Related articles" and pins them at the
   * top of the article picker. Absent means no explicit link — the picker
   * then falls back to tag/title matching.
   */
  relatedArticles?: string[];
}

export interface BankContent {
  meta: ContentMeta;
  /**
   * Numbers whose items are gone but whose number must never be reused.
   * Carried on the pack root so the trace travels with the content (see
   * `RetiredQid` in `qid.ts`).
   */
  retiredQids?: RetiredQid[];
  type: "bank";
  chapters?: ContentChapter[];
  /** Passage-backed questions are optional so banks can also be flat. */
  passages?: BankPassage[];
  /** Flat bank questions used when a source has no passages. */
  questions?: BankQuestion[];
  prompts?: WrittenPrompt[];
  emqs?: EmqSet[];
}

/* ── Mixed (MCQ + Written) ───────────────────────────────────────────── */
export interface MixedQuestion {
  id: string;
  type?: "mcq" | "written";
  question?: string;
  prompt?: string;
  images?: ContentImage | ContentImage[] | string | string[];
  options?: string[];
  correct?: number | number[];
  multiple?: boolean;
  minSelect?: number;
  maxSelect?: number;
  scoring?: "all-or-nothing" | "partial";
  explanation?: string;
  explanationImages?: ContentImage | ContentImage[] | string | string[];
  modelAnswer?: string;
  rubric?: RubricItem[];
  maxScore?: number;
  wordLimit?: number;
  tags?: string[];
  /**
   * Library articles this item is linked to, as library-relative paths
   * ("cardiology/ischemic-syndrome/st-elevation-mi.md"; the extension and
   * folders may be omitted and are resolved against the library tree).
   * The quiz view surfaces them as "Related articles" and pins them at the
   * top of the article picker. Absent means no explicit link — the picker
   * then falls back to tag/title matching.
   */
  relatedArticles?: string[];
  difficulty?: number;
  chapter?: string;
  chapterId?: string;
  children?: WrittenPromptChild[];
  exhibits?: Exhibit[];
}

export interface MixedContent {
  meta: ContentMeta;
  /**
   * Numbers whose items are gone but whose number must never be reused.
   * Carried on the pack root so the trace travels with the content (see
   * `RetiredQid` in `qid.ts`).
   */
  retiredQids?: RetiredQid[];
  type: "mixed";
  chapters?: ContentChapter[];
  passages?: BankPassage[];
  questions?: (QuizQuestion | BankQuestion | MixedQuestion)[];
  prompts?: WrittenPrompt[];
  emqs?: EmqSet[];
}

/* ── Flashcard Subdeck ─────────────────────────────────────────────── */
export interface FlashcardSubdeck {
  id: string;
  title: string;
  description?: string;
  parentId?: string;
  icon?: string;
}

/* ── Flashcard ───────────────────────────────────────────────────────── */

/**
 * Card format, Anki-style.
 *  - "basic"  — a front/back card (default when omitted).
 *  - "cloze"  — a single `text` field with `{{c1::hidden}}` deletions.
 *               Each distinct cloze index (c1, c2 …) becomes its own review
 *               card so the same passage can hide different terms.
 */
export type FlashcardType = "basic" | "cloze";

/**
 * An image attached to a card face. `src` is resolved relative to the pack's
 * folder (e.g. `ecg.png` → `/osler-content/flashcard/<path>/ecg.png`) unless
 * it is already an absolute URL or a `data:` URI.
 */
export interface FlashcardImage {
  src: string;
  alt?: string;
  caption?: string;
}

export interface Flashcard {
  id: string;
  /** Card format. Defaults to "basic" when omitted. */
  type?: FlashcardType;
  /** Front face (basic cards). Markdown is supported. */
  front?: string;
  /** Back face (basic cards). Markdown is supported. */
  back?: string;
  /**
   * Cloze source text (cloze cards). Uses Anki `{{c1::answer::hint}}` syntax.
   * The hint (`::hint`) is optional.
   */
  text?: string;
  /** Extra info shown under the answer on cloze cards. Markdown supported. */
  extra?: string;
  /** Image(s) shown on the front / question face. */
  image?: FlashcardImage | FlashcardImage[];
  /** Image(s) shown on the back / answer face. */
  backImage?: FlashcardImage | FlashcardImage[];
  /** Optional audio clip URL (resolved like images). */
  audio?: string;
  tags?: string[];
  subdeckId?: string;
}

export interface FlashcardContent {
  meta: ContentMeta;
  type: "flashcard";
  cards: Flashcard[];
  subdecks?: FlashcardSubdeck[];
}

/* ── Written ─────────────────────────────────────────────────────────── */
/** One self-marking criterion. Plain strings are the legacy shape and score 1 point each. */
export type RubricItem = string | { criterion: string; points: number };

/** Total points available in a rubric — plain-string rows score one each. */
export function rubricTotalPoints(rubric: RubricItem[] | undefined): number {
  if (!rubric?.length) return 0;
  return rubric.reduce((sum, item) => sum + (typeof item === "string" ? 1 : Math.max(0, item.points || 0)), 0);
}

/** Points earned by the checked rows of a self-marking rubric. */
export function rubricEarnedPoints(
  rubric: RubricItem[] | undefined,
  checked: boolean[] | undefined,
): number {
  if (!rubric?.length || !checked?.length) return 0;
  return rubric.reduce(
    (sum, item, i) => sum + (checked[i] ? (typeof item === "string" ? 1 : Math.max(0, item.points || 0)) : 0),
    0,
  );
}

export interface WrittenPromptChild {
  id: string;
  label?: string;
  question?: string;
  modelAnswer?: string;
  rubric?: string;
  explanation?: string;
}

export interface WrittenPrompt {
  id: string;
  /**
   * Site-wide question number, authored here rather than assigned by a
   * database at import (see `qid.ts` for the rules). Bare digits, no prefix:
   * the word beside it ("سؤال 1042") carries the meaning. It never changes —
   * not on edit, not on reorder, not when the item moves pack — and a number
   * is never reissued after its item is removed.
   */
  qid?: string;
  prompt: string;
  modelAnswer?: string;
  /** Legacy plain strings (1 point each) or structured { criterion, points } rows. */
  rubric: RubricItem[];
  /** Declared full credit; falls back to the sum of rubric points. */
  maxScore?: number;
  wordLimit?: number;
  explanation?: string;
  tags?: string[];
  /**
   * Library articles this item is linked to, as library-relative paths
   * ("cardiology/ischemic-syndrome/st-elevation-mi.md"; the extension and
   * folders may be omitted and are resolved against the library tree).
   * The quiz view surfaces them as "Related articles" and pins them at the
   * top of the article picker. Absent means no explicit link — the picker
   * then falls back to tag/title matching.
   */
  relatedArticles?: string[];
  chapter?: string;
  chapterId?: string;
  children?: WrittenPromptChild[];
}

export interface WrittenContent {
  meta: ContentMeta;
  /**
   * Numbers whose items are gone but whose number must never be reused.
   * Carried on the pack root so the trace travels with the content (see
   * `RetiredQid` in `qid.ts`).
   */
  retiredQids?: RetiredQid[];
  type: "written";
  chapters?: ContentChapter[];
  prompts: WrittenPrompt[];
  questions?: QuizQuestion[];
}

/* ── OSCE ────────────────────────────────────────────────────────────── */
export interface OscePatient {
  name: string;
  age: number;
  gender: string;
  avatarSeed: string;
  opening: string;
}

export interface OsceHiddenProfile {
  diagnosis: string;
  keySymptoms: string[];
  redFlags: string[];
  pastHistory: string[];
  vitalSigns: string;
}

export interface OsceRubric {
  mustAsk: string[];
  bonus: string[];
}

export interface OsceExaminer {
  name: string;
  title: string;
}

export interface OsceDataTable {
  title?: string;
  headers?: string[];
  rows?: string[][];
}

export interface OsceDataImage {
  title?: string;
  caption?: string;
  src?: string;
  url?: string;
  data?: string;
  alt?: string;
}

export interface OsceDataPresented {
  scenario?: string;
  tables?: OsceDataTable[];
  images?: OsceDataImage[];
}

export interface OsceQuestion {
  question: string;
  answer?: string;
  rubric?: string;
}

export interface OsceStation {
  id: string;
  title: string;
  type: "history" | "data-interp";
  specialty: string;
  difficulty: string;
  task: string;
  time: number;
  examiner: OsceExaminer;
  dataPresented?: OsceDataPresented | null;
  questions: OsceQuestion[];
  patient: OscePatient;
  hiddenProfile: OsceHiddenProfile;
  rubric: OsceRubric;
}

export interface OsceContent {
  meta: ContentMeta;
  type: "osce";
  stations: OsceStation[];
}

/* ── Video ─────────────────────────────────────────────────────────── */

/**
 * A single video resource.
 *
 * The platform supports a "facade" player that hides the upstream provider
 * completely — the user never sees YouTube branding, controls, or links.
 * The `source` field is intentionally provider-agnostic so future CDN-hosted
 * videos can be added without breaking existing manifests.
 */
export interface VideoSource {
  /**
   * Upstream provider. Currently supported:
   *  - "youtube"   — uses YouTube IFrame Player API under a custom UI
   *  - "mp4"       — direct video file (CDN or same-origin)
   *  - "hls"       — HLS stream (.m3u8)
   *  - "r2"        — instance-hosted media in the video's own pack folder
   *    (e.g. `media/lecture.mp4`), uploaded via the admin video editor and
   *    streamed from R2 with HTTP Range support. Resolved at runtime against
   *    the instance's content base URL so packs stay portable.
   */
  type: "youtube" | "mp4" | "hls" | "r2";
  /** YouTube video ID (when type === "youtube") */
  id?: string;
  /** Direct URL for mp4/hls streams */
  url?: string;
  /** Pack-relative media path for r2 sources (e.g. `media/lecture.mp4`) */
  key?: string;
}

export interface VideoChapter {
  /** Chapter start time in seconds. */
  time: number;
  title: string;
}

export interface VideoResource {
  id: string;
  title: string;
  description?: string;
  /** Medical specialty (e.g., "Cardiology"). */
  specialty?: string;
  /** Sub-topic for grouping within a folder (e.g., "ECG Interpretation"). */
  topic?: string;
  /** Duration in seconds (used for display; the actual duration comes from the player). */
  duration?: number;
  /** Optional custom poster/thumbnail URL. Falls back to a provider thumbnail when omitted. */
  thumbnail?: string;
  source: VideoSource;
  /** Optional instructor / presenter. */
  instructor?: string;
  /** Optional list of tags for search & filtering. */
  tags?: string[];
  /** Optional chapter markers for the timeline. */
  chapters?: VideoChapter[];
  /** Optional list of related article file paths in the library. */
  relatedArticles?: string[];
  /** Language the video audio/title is in. Defaults to "en". */
  lang?: ContentLang;
}

export interface VideoContent {
  meta: ContentMeta;
  type: "video";
  videos: VideoResource[];
}

/* ── Exam (proctored, cloud-scheduled) ───────────────────────────────── */

/**
 * An exam pack. Authored like a quiz pack (flat MCQ questions, same image
 * conventions) but NEVER published to the student content routes — the
 * worker serves it through /v1/exams/* with the answer key stripped, and
 * grades it server-side (see cloudflare/worker/src/exams.ts).
 *
 * `examConfig` is advisory pack-level metadata only; the authoritative
 * schedule (duration, attempts, window, release policy) lives on the exam
 * row the admin creates, not in the pack.
 */
export interface ExamContent {
  meta: ContentMeta;
  type: "exam";
  chapters?: ContentChapter[];
  questions: QuizQuestion[];
  /** Optional pack-level hints for the admin when scheduling an exam. */
  examConfig?: {
    suggestedDurationMinutes?: number;
    suggestedPassingPercent?: number;
  };
}

export type AnyContent =
  | QuizContent
  | BankContent
  | FlashcardContent
  | WrittenContent
  | OsceContent
  | VideoContent
  | MixedContent
  | ExamContent;
