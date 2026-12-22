/**
 * Public types — every config/options/result contract surfaced by the PDF
 * module. Types only; no runtime behavior lives here.
 */
import type { UiLang } from "@/lib/osler/i18n";
import type { StyleMode, PdfPageConfig } from "./layout";

/**
 * The UI language to use for PDF template strings (QUESTION, EXPLANATION,
 * CHAPTER, etc.). Defaults to "en" if not specified. When set to "ar",
 * all chrome text is translated to Arabic and rendered RTL.
 */
export type PdfLang = UiLang;

export interface CoverConfig {
  title: string;
  subtitle?: string;
  author?: string;
  date?: string;
  description?: string;
  eyebrow?: string;
  features?: string[];
  footerNote?: string;
  /** Optional second line under the footer note, e.g. a collaboration credit. */
  collaborationText?: string;
  /**
   * PNG data URL of the app logo, preloaded once per export by the pdf
   * barrel (`index.ts`). When absent the cover falls back to the drawn
   * vector mark — the cover never breaks offline.
   */
  logoDataUrl?: string;
  /**
   * The instance the document was printed from.
   *
   * Drawn in a small box at the foot of the cover, and clickable: a
   * booklet that leaves the building should say where it came from.
   */
  instanceUrl?: string;

  /**
   * The noun for the cover's first stat tile. The default counts CHAPTERS;
   * the advanced booklet's top level is a SOURCE, so it overrides this.
   * The forms mirror English one/many and Arabic one/dual/paucal/plural.
   */
  countUnit?: { one: string; two: string; few: string; many: string };
}

export interface ScoreSummaryData {
  pct: number;
  correct: number;
  total: number;
  answered: number;
  incorrect: number;
  flagged: number;
  percentile: number;
  totalTime: string;
  avgTime: string;
}

export interface QuestionReviewItem {
  num: number;
  stem: string;
  correct: boolean;
  unanswered: boolean;
}

/**
 * A rasterized image, ready for the page.
 *
 * jsPDF embeds raster formats only, so an SVG asset (an ECG trace, a
 * diagram) is rasterized to PNG before it reaches the document. The pixel
 * dimensions are carried alongside the data so the layout can size the
 * image WITHOUT measuring it again — the estimate and the draw must agree
 * on the box, or the page overflows.
 */
export interface PdfImage {
  /** PNG or JPEG data URL. */
  data: string;
  /** Natural pixel width. */
  width: number;
  /** Natural pixel height. */
  height: number;
  /** Caption text drawn under the image. */
  alt?: string;
}

export interface FullQuestion {
  /** The question's site-wide number (bare digits), when its content has one.
   *  Printed in exports so a spreadsheet row and a correction can cite the
   *  same question the app does. */
  qid?: string;
  stem: string;
  choices: string[];
  correct: number;
  explanation: string;
  modelAnswer?: string;
  isWritten?: boolean;
  difficulty?: string;
  tags?: string[];
  rubric?: import("@/lib/osler/types").RubricItem[];
  /** Images shown above the stem (a clinical figure, an ECG trace). */
  images?: PdfImage[];
}

/**
 * Where answer keys print. `endbook` is the last section of a booklet;
 * `bottom` prints a compact key strip at the foot of every content page
 * that holds a question — the answer is always beside its stem.
 */
export type AnswersMode = "inline" | "endchapter" | "endbook" | "bottom" | "none";

/** Optional branding for exported PDFs — logos and collaboration copy. */
export interface PdfBranding {
  /** PNG/JPEG data URL drawn on the cover in place of the default mark. */
  logoDataUrl?: string;
  /** Replaces the printed footer note on the cover. */
  footerNote?: string;
  /** Extra line under the footer note, e.g. a collaboration credit. */
  collaborationText?: string;
}

export interface PdfExportOptions {
  title: string;
  subtitle?: string;
  author: string;
  includeCover: boolean;
  page: PdfPageConfig;
  styleMode: StyleMode;
  answersMode: AnswersMode;
  branding?: PdfBranding;
  showExplanations: boolean;
  twoCol: boolean;
  showScoreSummary?: boolean;
  showReview?: boolean;
  fontSize?: "small" | "medium" | "large";
  fontType?: "serif" | "sans";
  /** UI language for PDF template strings (QUESTION, EXPLANATION, etc.). Defaults to "en". */
  lang?: PdfLang;
  /**
   * Carries the preloaded cover logo from the pdf barrel into the
   * generators — set in `index.ts`, never by dialog code.
   */
  logoDataUrl?: string;
}

export interface QuestionDrawOpts {
  answersMode: PdfExportOptions["answersMode"];
  showExplanations: boolean;
  styleMode: PdfExportOptions["styleMode"];
  twoCol: boolean;
  /** Index of the chapter this question belongs to (for answer-key links). */
  chapterIdx?: number;
  /**
   * The key the answer-key link is filed under.
   *
   * Defaults to the question's printed number. A booklet that numbers per
   * source prints "1" in every source, so the link needs a key of its own
   * — the document-wide question index.
   */
  linkKey?: number;
  /** Index of the user's chosen choice (session reports) — undefined when untaken. */
  userAnswer?: number;
  /** Whether the question was submitted/revealed in the exported session. */
  revealed?: boolean;
}

export interface PdfExportConfig {
  page: PdfPageConfig;
  cover: CoverConfig;
  includeCover: boolean;
  styleMode: PdfExportOptions["styleMode"];
  answersMode: AnswersMode;
  branding?: PdfBranding;
  showExplanations: boolean;
  twoCol: boolean;
  author?: string;
  fontSize?: "small" | "medium" | "large";
  fontType?: "serif" | "sans";
  lang?: PdfLang;
  chapters: Array<{
    title: string;
    description?: string;
    questions: FullQuestion[];
  }>;
}

/**
 * One chapter (a block of questions) inside a source part.
 *
 * A chapter is normally a SECTION of the book: it gets a numbered opener
 * and a line in the table of contents. A chapter marked `hidden` is only a
 * FLOW SEGMENT — its questions continue whatever came before it, with no
 * opener and no contents entry. Two things produce one: the synthetic
 * chapter that collects the questions no declared chapter claimed, and a
 * pack whose chapters were stripped (the admin asked for a flat booklet).
 */
export interface AdvancedPdfChapter {
  id: string;
  title: string;
  description?: string;
  questions: FullQuestion[];
  /** A flow segment, not a section of the book. */
  hidden?: boolean;
}

/**
 * The id of the synthetic chapter that collects the questions no declared
 * chapter claimed. It is a data carrier, not a real chapter: it gets no
 * numbered opener and no table-of-contents entry — its questions simply
 * continue the flow of the chapter before it.
 */
export const UNASSIGNED_CHAPTER_ID = "chapter-unassigned";

/**
 * One selected source — a content pack — and the chapters inside it.
 *
 * A part is the top level of the booklet: the admin picks several packs and
 * each becomes a numbered part with its own chapters (the pack's own block
 * structure). The table of contents lists both levels.
 */
export interface AdvancedPdfPart {
  id: string;
  title: string;
  description?: string;
  /** Small meta line under the part title (question count, category, …). */
  meta?: string;
  chapters: AdvancedPdfChapter[];
}

/**
 * Config for the advanced booklet: several sources, a two-level table of
 * contents with real page numbers, and answer keys placed inline, at the end
 * of each chapter, at the end of the book, or not at all.
 */
export interface AdvancedPdfConfig {
  page: PdfPageConfig;
  cover: CoverConfig;
  branding?: PdfBranding;
  includeCover: boolean;
  includeToc: boolean;
  /** 1 = parts only, 2 = parts and their chapters. */
  tocDepth: 1 | 2;
  /**
   * How the questions are numbered.
   *
   * `continuous` numbers them 1..N across the whole booklet. `perSource`
   * restarts at 1 in every source — the numbering a student sees in the
   * app, where each pack is its own quiz.
   */
  questionNumbering: "continuous" | "perSource";
  styleMode: StyleMode;
  answersMode: AnswersMode;
  showExplanations: boolean;
  twoCol: boolean;
  author?: string;
  fontSize?: "small" | "medium" | "large";
  fontType?: "serif" | "sans";
  lang?: PdfLang;
  parts: AdvancedPdfPart[];
}

export interface ResultsPdfConfig {
  packTitle: string;
  mode: "tutor" | "timed";
  score: ScoreSummaryData;
  questions: FullQuestion[];
  userAnswers: Record<number, number>;
  revealed: Record<number, boolean>;
  flagged: Record<number, boolean>;
  opts: PdfExportOptions;
}

export interface DashboardPdfConfig {
  username: string;
  stats: { packs: number; attempted: number; correct: number; accuracy: number };
  recentPacks: Array<{
    title: string;
    engine: string;
    attempted: number;
    correct: number;
    lastAttempt: number | null;
  }>;
  opts: PdfExportOptions;
}

export interface ArticlePdfConfig {
  title: string;
  subtitle?: string;
  author?: string;
  content: string;
  opts: PdfExportOptions;
}

