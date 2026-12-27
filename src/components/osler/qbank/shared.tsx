"use client";

import { readSession, writeSession, removeSession } from "@/lib/osler/local";
import * as React from "react";
import { ClipboardCheck, Check, Sparkles, BookOpen, PenTool, Activity, Layers, Video as VideoIcon, FileBadge } from "lucide-react";
import { contentToQuestions as poolContentToQuestions, countQuestions as poolCountQuestions, type OnlyMode, type PoolQuestion } from "@/lib/osler/qbank-pool";
import type { AnyContent, ContentImage, EngineType, ContentTreeNode, Exhibit, RubricItem } from "@/lib/osler/types";
import { sessions, type SavedSession, type WrittenDraft, type HighlightItem } from "@/lib/osler/storage";
import { resolveContentAsset } from "@/lib/osler/richtext";
import { ensureMediaToken } from "@/lib/osler/media-token";
import { cn } from "@/lib/utils";
import { parseBinding, chordMatches } from "@/lib/osler/shortcuts";
import { useLightbox } from "@/components/osler/lightbox-provider";
import type { SessionMode, AutoBlockRun } from "@/lib/osler/session-options";
import { rubricVerdict } from "@/lib/osler/grading";
// Choice indicators are content-language driven (English packs use A–Z, Arabic
// packs the Abjad sequence أ,ب,ج…); the sequences live in the i18n language
// table. Re-exported here because every session renderer imports it from this
// module.
export { choiceLetter } from "@/lib/osler/i18n";

/** How many saved sessions the Tracker tab shows before collapsing into the
 *  "View all sessions" link to /qbank/history. */
export const RECENT_SESSION_PREVIEW_COUNT = 5;

/** Resolve the action a keydown event matches against a scope's single-chord
 *  bindings (Settings → Keyboard). Multi-chord (sequence) bindings are not
 *  handled here — the qbank session only binds single keys. */
export function matchSingleChordBinding(
  e: KeyboardEvent,
  bindings: Record<string, string>,
  scope: string,
): string | null {
  for (const [actionId, binding] of Object.entries(bindings)) {
    if (!actionId.startsWith(`${scope}.`)) continue;
    const chords = parseBinding(binding);
    if (chords.length !== 1) continue;
    if (chordMatches(e, chords[0])) return actionId;
  }
  return null;
}

/**
 * Resolve the content-relative base (category + folder) for a question.
 *
 * Every renderer — the full-GFM `MarkdownContent` and the synchronous previews —
 * resolves images through this, so a bare `image.png` always lands in the pack's
 * own images/ folder regardless of which renderer produced the markup.
 */
export function questionAssetBase(q: SessionQuestion, item?: ContentTreeNode): {
  category: string;
  path: string;
} {
  if (q.sourceCategory && q.sourcePath) {
    return { category: q.sourceCategory, path: q.sourcePath };
  }
  if (!item) return { category: "qbank", path: "" };
  const category =
    item.type === "flashcard"
      ? "flashcard"
      : item.type === "osce"
        ? "osce"
        : item.type === "library"
          ? "library"
          : item.type === "exam"
            ? "exam"
            : "qbank";
  return { category, path: item.path };
}

/** Normalize a ContentImage field (single, array, or string/string[]) to an array of ContentImage. */
export function imageListOf(
  field?: ContentImage | ContentImage[] | string | string[],
): ContentImage[] {
  if (!field) return [];
  const list = Array.isArray(field) ? field : [field];
  return list
    .map((item) => (typeof item === "string" ? { src: item } : item))
    .filter((item): item is ContentImage => Boolean(item?.src));
}

/** A content image that opens the lightbox when tapped/clicked. Used for stem,
 * choice and explanation images so they work even inside the swipe gallery,
 * where pointer capture can swallow the synthetic click. */
export function ContentImageFigure({
  img,
  category,
  path,
  className,
  onOpenExhibit,
}: {
  img: ContentImage;
  category: string;
  path: string;
  className: string;
  /** Optional UWorld-style exhibit opener; falls back to Osler's lightbox. */
  onOpenExhibit?: (src: string, alt: string) => void;
}) {
  const { openLightbox } = useLightbox();
  const [loadError, setLoadError] = React.useState(false);
  const [loaded, setLoaded] = React.useState(false);
  const [src, setSrc] = React.useState(() => resolveContentAsset(img.src, category, path));
  const retriedRef = React.useRef(false);
  // A new image (question navigation reuses this component) starts clean:
  // fresh URL, fresh one-retry budget, no stale placeholder.
  React.useEffect(() => {
    retriedRef.current = false;
    setLoadError(false);
    setLoaded(false);
    setSrc(resolveContentAsset(img.src, category, path));
  }, [img.src, category, path]);

  // The first error is usually a credential, not a missing file: the URL was
  // built before a media token existed, or the token/session died since.
  // The global media-token listener retries by rewriting the element's src,
  // but replacing the <img> with the placeholder on that same error event
  // unmounted it before the retry could land, so one transient 401 hid the
  // image for the rest of the question. Mint once, rebuild the URL, and only
  // show the placeholder when the retry fails too.
  const handleError = () => {
    if (retriedRef.current) {
      setLoadError(true);
      return;
    }
    retriedRef.current = true;
    void ensureMediaToken(true).then(() => {
      const next = resolveContentAsset(img.src, category, path);
      if (next && next !== src) {
        setSrc(next);
      } else {
        setLoadError(true);
      }
    });
  };

  return (
    <figure key={img.src} className="m-0">
      {loadError ? (
        <div className="flex flex-col items-center justify-center p-4 rounded-lg border border-border bg-muted/30 text-xs text-muted-foreground my-2">
          <span className="font-mono text-2xs truncate max-w-xs">{img.src}</span>
          <span className="text-2xs opacity-70 mt-0.5">{img.alt || "Image could not be loaded"}</span>
        </div>
      ) : (
        // Reserved min-h until decode: without it the stem/choices below
        // jump when a late image pops in (no width/height metadata ships
        // with pack images, so aspect-ratio reservation isn't possible).
        <div className={cn(!loaded && "min-h-24 grid place-items-center rounded-lg bg-muted/30")}>
          <img
            src={src}
            alt={img.alt ?? ""}
            loading="lazy"
            decoding="async"
            onLoad={() => setLoaded(true)}
            onError={handleError}
            onClick={(e) => {
              e.stopPropagation();
              if (onOpenExhibit) {
                // The global lightbox delegates on document click; without
                // preventDefault it opens alongside the UWorld exhibit.
                e.preventDefault();
                onOpenExhibit(src, img.alt ?? "");
              } else {
                openLightbox(src, img.alt ?? "");
              }
            }}
            className={cn(className, "cursor-zoom-in")}
          />
        </div>
      )}
      {img.caption && (
        <figcaption className="text-center text-xs text-muted-foreground mt-1.5">
          {img.caption}
        </figcaption>
      )}
    </figure>
  );
}
export function nodeFromPack(uid: string, content: AnyContent): ContentTreeNode {
  return {
    uid,
    title: content.meta?.title || uid,
    type: content.type,
    path: "",
    items: [],
    lang: content.meta?.lang,
  };
}
export type QuizMode = "home" | "quiz" | "results" | "review";
export type TestMode = SessionMode;
export type HomeTab = "content" | "create" | "tracker" | "review" | "exams";

/** Start a custom session from a built pool — the one signature the hub,
 *  Create Test, Tracker and the next-action strip all hand to the studio.
 *  Awaitable on purpose: the studio archives the displaced active session
 *  before the new one exists, so a caller retiring the archived copy it
 *  just reopened must await this first or it can delete the only copy of
 *  the work before the replacement session is guaranteed. */
export type StartCustomSession = (
  pool: PoolQuestion[],
  meta: {
    title: string;
    engine: EngineType;
    mode?: TestMode;
    timerMinutes?: number;
    dismissAfterCorrect?: boolean;
    tagsFilter?: string[];
    onlyMode?: OnlyMode;
    progressResolution?: import("@/lib/osler/types").ProgressResolution;
    autoBlocks?: AutoBlockRun;
    isReview?: boolean;
    /** Landing question index (continuing a draft opens where it stopped). */
    current?: number;
    packLang?: string;
    savedDrafts?: Record<string, WrittenDraft>;
    savedRubricState?: Record<string, boolean[]>;
    savedAnswers?: Record<number, number>;
    savedMultiAnswers?: Record<number, number[]>;
    savedRevealed?: Record<number, boolean>;
    savedFlagged?: Record<number, boolean>;
    savedRatings?: Record<string, "easy" | "hard" | "unknown">;
    savedQuestionTimes?: Record<string, number>;
    savedHighlights?: Record<number, HighlightItem[]>;
  },
) => Promise<void>;

export interface SessionData {
  itemId: string;
  itemTitle: string;
  /** Declared language of the pack — drives content direction (RTL for
   *  Arabic packs regardless of the UI language) and PDF export language. */
  packLang?: string;
  engine: EngineType;
  mode: TestMode;
  questions: SessionQuestion[];
  answers: Record<number, number>;
  /** Selected index sets for multi-select questions, keyed by question index. */
  multiAnswers?: Record<number, number[]>;
  revealed: Record<number, boolean>;
  /** D1 bank questions whose server grading is in flight, by index.
   *  Transient: stripped before the session is persisted, so a refresh
   *  mid-grade never resumes into a stuck "grading" state. */
  d1Grading?: Record<number, boolean>;
  flagged: Record<number, boolean>;
  current: number;
  startedAt: number;
  completedAt?: number;
  examTimeRemaining: number;
  examPaused: boolean;
  /** Wall-clock instant the current pause began (undefined while running).
   *  Persisted with the session, so a refresh mid-pause keeps the frozen
   *  countdown and still credits the pause back on resume. */
  pauseStartedAt?: number;
  /** Completed pause time (ms), advanced on every resume so the elapsed clock,
   *  per-question times, and reported totals never count paused time. */
  pausedMs?: number;
  /** Absolute wall-clock expiry (ms) for timed exams, pause-adjusted. Survives hard refresh so a resumed countdown doesn't restart. */
  timeEndsAt?: number;
  sessionId: string;
  // Written drafts: questionId → { text, rubricChecked, submitted }
  writtenDrafts: Record<string, WrittenDraft>;
  // OSCE/Flashcard rubric state: questionId → boolean[]
  rubricState: Record<string, boolean[]>;
  // Flashcard ratings: questionId → "easy" | "hard" | "unknown"
  ratings: Record<string, "easy" | "hard" | "unknown">;
  // Strikethroughs: questionIdx → number[] (choice indices)
  strikethroughs: Record<number, number[]>;
  tagsFilter?: string[];
  onlyMode?: OnlyMode;
  /** Progress resolution this session started under (carried into saved sessions + auto-block runs). */
  progressResolution?: import("@/lib/osler/types").ProgressResolution;
  dismissAfterCorrect?: boolean;
  isReview?: boolean;
  /** Auto-block run state — set only when the session was launched via the
   *  chapters-section Auto button. Drives the "next block" affordance on the
   *  results screen. */
  autoBlocks?: AutoBlockRun;
  /** Pause-adjusted wall-clock duration (ms) per question id, captured at reveal. */
  questionTimes?: Record<string, number>;
  /** Session-bound highlights per question index. */
  highlights?: Record<number, HighlightItem[]>;
  /** Present when this session IS a scheduled exam attempt (exam mode).
   *  Exam sessions never touch the local sessions store — their persistence
   *  lives in ActiveExamState (exams.ts) and the worker's autosave. */
  examAttempt?: ExamAttemptRef;
  /**
   * Exam mode only: the attempt's option permutation (questionId → perm
   * where `perm[displayIndex] = originalIndex`). Present when the exam
   * shuffles answer choices — the session's own indexes are DISPLAY space,
   * the worker grades in ORIGINAL space.
   */
  examOptionOrder?: Record<string, number[]>;
}

/** Exam-mode marker carried on a live session. */
export interface ExamAttemptRef {
  examId: string;
  attemptId: string;
  /** Server-issued absolute deadline (ms epoch, server clock). */
  deadlineAt: number;
  /** serverTime − Date.now() captured at attempt start; added to the local
   *  clock so the countdown matches the server's grading clock. */
  clockSkewMs: number;
}

export interface SessionQuestionChild {
  id: string;
  label?: string;
  question?: string;
  modelAnswer?: string;
  rubric?: string[];
  explanation?: string;
}

/** Pool questions from different packs routinely share bare ids (q1, q2…).
 *  Stamp times under a composite key; fall back to the legacy bare key when
 *  reading sessions saved before this change. */
export function questionTimeKey(q: { id: string; sourceUid?: string }): string {
  return q.sourceUid ? `${q.sourceUid}|${q.id}` : q.id;
}

export function readQuestionTimeMs(
  times: Record<string, number> | undefined,
  q: { id: string; sourceUid?: string },
): number | null {
  if (!times) return null;
  return times[questionTimeKey(q)] ?? times[q.id] ?? null;
}

export interface SessionQuestion {
  id: string;
  /** The question's site-wide number (bare digits), carried from its content
   *  file. Absent on content published before the corpus was numbered. */
  qid?: string;
  stem: string;
  images?: ContentImage | ContentImage[];
  choiceImages?: (ContentImage | ContentImage[] | undefined)[];
  choices: string[];
  correct: number;
  multiple?: boolean;
  correctOptions?: number[];
  minSelect?: number;
  maxSelect?: number;
  scoring?: "all-or-nothing" | "partial";
  explanation: string;
  /** Released exam item the student left blank — verdict stays neutral. */
  skipped?: boolean;
  explanationImages?: ContentImage | ContentImage[];
  exhibits?: Exhibit[];
  modelAnswer?: string;
  tags?: string[];
  /** Library articles linked to this question (authored; see types.ts). */
  relatedArticles?: string[];
  difficulty?: string;
  rubric?: RubricItem[];
  /** Declared full credit; defaults to the summed rubric points. */
  maxScore?: number;
  redFlags?: string[];
  differential?: string[];
  children?: SessionQuestionChild[];
  sourceUid?: string;
  sourceTitle?: string;
  sourcePath?: string;
  sourceCategory?: string;
  /**
   * EMQ linkage — present when this session item is a stem of an
   * extended-matching set (mirrors PoolQuestion; the pool is cast to
   * SessionQuestion when a session starts, so the fields must exist here
   * for the theme banner to render).
   */
  emqSetId?: string;
  emqTheme?: string;
  emqInstruction?: string;
  /** 0-based position of this stem inside its set. */
  emqIndex?: number;
  /** Number of stems in the set. */
  emqTotal?: number;
  /** Exam-only marker: a sanitized written item (no rubric/model answer is
   *  ever sent to the browser during an attempt). */
  examWritten?: boolean;
  /** D1 bank origin: graded and recorded by the server answer endpoint.
   *  Tutor sittings carry the key from the start for instant feedback;
   *  timed sittings are key-stripped like an exam item and `correct` is
   *  patched in only after grading. */
  d1BankId?: string;
  /** Source bank's published pass rate, revealed with the verdict. */
  d1SourceRate?: { passRate: number; sample: number | null } | null;
}

/** An MCQ either carries its key locally or is key-stripped and graded by
 *  the server (scheduled exam, D1 bank). Both render and submit as MCQ. */
export function questionIsMcq(
  q: { correct: number; choices: string[]; d1BankId?: string } | undefined | null,
  examAttempt?: unknown,
): boolean {
  if (!q) return false;
  return q.correct >= 0 || (!!examAttempt && q.choices.length > 0) || (!!q.d1BankId && q.choices.length > 0);
}
export type PackEntry = { node: ContentTreeNode; content: AnyContent | null };

/**
 * Whether a question has actually been answered, across every engine and mode.
 * MCQs carry a stored `answers[i]` from selection (including timed attempts
 * that reveal only at the end); non-MCQs are answered once revealed with a
 * rating/rubric/draft. Using `revealed` alone misreports both an in-progress
 * timed attempt (0 answered) and a completed one with skipped MCQs (all answered).
 */
/** Selected indices for a multi-select item (falls back to the legacy single answer). */
export function multiSelectAnswer(session: SessionData, idx: number): number[] {
  if (session.multiAnswers?.[idx]?.length) return session.multiAnswers[idx];
  return session.answers[idx] !== undefined ? [session.answers[idx]] : [];
}

/** Earned fraction for a multi-select item: exact-set or partial credit. */
export function multiSelectScore(session: SessionData, q: SessionQuestion, idx: number): number {
  const picked = multiSelectAnswer(session, idx);
  const correct = q.correctOptions ?? (q.multiple && q.correct >= 0 ? [q.correct] : []);
  if (correct.length === 0 || picked.length === 0) return 0;
  const hits = picked.filter((i) => correct.includes(i)).length;
  if (q.scoring !== "partial") return hits === correct.length && picked.length === correct.length ? 1 : 0;
  const wrong = picked.length - hits;
  return Math.max(0, Math.min(1, (hits - wrong) / correct.length));
}

export function questionIsAnswered(session: SessionData, q: SessionQuestion, idx: number): boolean {
  if (q.multiple) return multiSelectAnswer(session, idx).length > 0;
  // Key-stripped bank MCQ: only a stored pick counts, never the wholesale
  // timed-end reveal (a skipped bank question is unanswered, not written).
  if (q.d1BankId) return session.answers[idx] !== undefined;
  // A stored selection is an answer in every mode — including scheduled exams,
  // whose questions are key-stripped (correct:-1) and never reveal locally.
  if (session.answers[idx] !== undefined) return true;
  // A key-stripped exam written question carries its answer in the draft.
  if (q.examWritten && session.writtenDrafts[q.id]?.text?.trim()) return true;
  // A normal MCQ with no stored selection was skipped. `revealed` is set
  // wholesale at the end of a timed test, so it must NOT count as answered.
  if (q.correct >= 0) return false;
  if (!session.revealed[idx]) return false;
  if (session.engine === "flashcard" && !q.rubric?.length) return session.ratings[q.id] != null;
  if (q.rubric && q.rubric.length > 0) return (session.rubricState[q.id] ?? []).some(Boolean);
  return true; // written/OSCE: a revealed response counts as answered
}

/** Fraction of a written item's self-marking credit earned. */
export function rubricScoreRatio(session: SessionData, q: SessionQuestion): number {
  return rubricVerdict(q.rubric, session.rubricState[q.id], q.maxScore)?.ratio ?? 0;
}

/**
 * The verdict a written item's grader recorded, or null when nothing has graded it.
 *
 * A written answer is graded either by the AI or by the student's own pass/fail
 * marking, and either way the verdict lands in `writtenDrafts[id].evaluation`
 * (`quiz-view.tsx` stores it on submit, and again when the manual verdict is
 * chosen). Nothing else records it: the rubric ticks are self-marking, and a
 * written item can be passed without a single tick.
 *
 * This exists because every surface used to derive "correct" for a written item
 * from the rubric alone, so a graded PASS with no rubric ticks painted the
 * question red in the navigator rail - telling a student to go back and redo
 * work they had already got right, which is worse than showing nothing.
 */
export function writtenVerdict(session: SessionData, q: SessionQuestion): boolean | null {
  const evaluation = session.writtenDrafts[q.id]?.evaluation;
  if (!evaluation) return null;
  const manual = evaluation.source === "Manual grade" && evaluation.manualVerdict;
  const passed = manual ? evaluation.manualVerdict === "pass" : evaluation.passed;
  return typeof passed === "boolean" ? passed : null;
}

/** Unified per-question outcome — MCQ, written/OSCE rubric, or flashcard rating. */
export function questionIsCorrect(session: SessionData, q: SessionQuestion, idx: number): boolean {
  if (!session.revealed[idx]) return false;
  if (q.multiple) return multiSelectScore(session, q, idx) >= 0.5;
  if (q.correct >= 0) return session.answers[idx] === q.correct;
  if (session.engine === "flashcard" && !q.rubric?.length) return session.ratings[q.id] === "easy";
  // The grader's verdict wins when there is one: it is what the panel beside the
  // answer says, and the rail must not disagree with the panel.
  const graded = writtenVerdict(session, q);
  if (graded !== null) return graded;
  if (q.rubric && q.rubric.length > 0) {
    // Same rule as the manual card and the stored mark: one threshold, read
    // from rubricVerdict, so the rail cell cannot disagree with the card.
    return rubricVerdict(q.rubric, session.rubricState[q.id], q.maxScore)?.passed ?? false;
  }
  return false;
}
/* ─────────────────────────────────────────────────────────────────────────
 * CONTENT TAB — Grid of premade content packs grouped by engine type
 * ───────────────────────────────────────────────────────────────────────── */
export const ENGINE_ICONS: Record<
  EngineType,
  React.ComponentType<{ className?: string; style?: React.CSSProperties }>
> = {
  quiz: ClipboardCheck,
  bank: BookOpen,
  flashcard: Layers,
  written: PenTool,
  osce: Activity,
  library: BookOpen,
  video: VideoIcon,
  mixed: Layers,
  exam: FileBadge,
};

/** Single tool row inside the mobile session tools sheet. */
export function SessionToolRow({
  icon: Icon,
  label,
  active,
  onClick,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  active?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "w-full text-start px-3 py-2.5 hover:bg-muted flex items-center gap-3 rounded-lg text-sm transition-colors",
        // Selected: label stays at foreground weight — the tint chip + check
        // carry the hue (Apple §12/§15). Fill-primary running text only
        // reaches ~2.7:1 on dark cards, so a full blue label fails contrast.
        active ? "text-foreground font-medium" : "text-foreground",
      )}
    >
      <span
        className={cn(
          "size-9 rounded-lg flex items-center justify-center shrink-0",
          active ? "bg-primary/10 text-primary-bright" : "bg-muted/60 text-muted-foreground",
        )}
      >
        <Icon className="size-4" />
      </span>
      <span className="flex-1 min-w-0 truncate">{label}</span>
      {active && <Check className="size-4 text-primary shrink-0" />}
    </button>
  );
}
// Tree lookup and time formatting live in the shared lib layer — re-exported
// here so qbank modules keep a single import site.
export { findNodeByUid } from "@/lib/osler/content";
export { formatTime, formatMs, sessionDurationSec } from "@/lib/osler/format";

export function Lightbulb({ className }: { className?: string }) {
  return <Sparkles className={className} />;
}

export function SummaryRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between">
      <span className="text-muted-foreground">{label}</span>
      <span className="font-semibold tabular-nums">{value}</span>
    </div>
  );
}

export function countQuestions(content: AnyContent): number {
  return poolCountQuestions(content);
}

export function contentToQuestions(
  content: AnyContent,
  sourceUid?: string,
  sourceTitle?: string,
  sourceNode?: ContentTreeNode,
): SessionQuestion[] {
  // Delegate to the shared module. Note: sourceUid/sourceTitle are NOT
  // stamped here — single-pack paths still rely on `session.itemId` for
  // progress recording. The multi-pack path (buildQuestionPool) stamps them
  // explicitly when constructing the pool.
  return poolContentToQuestions(content, sourceUid, sourceTitle, sourceNode) as SessionQuestion[];
}

/**
 * Preserve a genuinely in-progress active session as a saved record before a
 * fresh session overwrites it. Called when a start attempt could NOT resume
 * the active record (different pack, or the same pack with a different
 * question set) — so starting another test never silently destroys unresolved
 * progress. Skip conditions: no sessionId, completed, review replays, stale
 * (>7 days), or zero progress so the tracker stays free of noise. Re-saving
 * is idempotent (the store keys by sessionId).
 */
export async function archiveDisplacedActive() {
  try {
    const active = (await sessions.getActiveFromDb()) as SessionData | null;
    // A typed written draft counts as progress — an essay in flight is work
    // worth preserving when another session displaces this one.
    const hasDraftProgress = Object.values(active?.writtenDrafts ?? {}).some(
      (d) => !!d && !d.deletedAt && !!d.text.trim()
    );
    const hasProgress =
      Object.keys(active?.answers ?? {}).some(
        (k) => active?.answers[+k] !== undefined
      ) ||
      Object.values(active?.multiAnswers ?? {}).some((v) => v?.length > 0) ||
      hasDraftProgress ||
      (active?.current ?? 0) > 0 ||
      Object.values(active?.flagged ?? {}).some(Boolean);
    if (
      active &&
      active.sessionId &&
      !active.completedAt &&
      !active.isReview &&
      Array.isArray(active.questions) &&
      active.questions.length > 0 &&
      hasProgress &&
      Date.now() - (active.startedAt ?? 0) < 7 * 24 * 60 * 60 * 1000
    ) {
      saveSession(active);
    }
  } catch {} // Non-fatal — the session still starts regardless.
}

/**
 * Remap a saved session's index-keyed maps (answers / revealed / flagged /
 * highlights) onto a freshly rebuilt pool via question ids.
 *
 * Saved sessions persist answers by position, but the review pool is rebuilt
 * from the CURRENT content filtered by `questionRefs`. When a question was
 * edited out / deleted after the session, positional copying shifts every
 * later answer onto the wrong question. Resolving old-index → qid (via
 * `questionRefs`) → new-index keeps surviving answers pinned to their
 * question on every device. Deleted questions are dropped.
 *
 * Legacy sessions without `questionRefs` fall back to positional copying.
 */
export function remapSessionIndexMaps(
  s: SavedSession,
  pool: Pick<PoolQuestion, "id">[],
): {
  answers: Record<number, number>;
  multiAnswers: Record<number, number[]> | undefined;
  revealed: Record<number, boolean>;
  flagged: Record<number, boolean>;
  highlights: Record<number, HighlightItem[]> | undefined;
} {
  const refs = s.questionRefs ?? [];
  const answers: Record<number, number> = {};
  const multiAnswers: Record<number, number[]> = {};
  const revealed: Record<number, boolean> = {};
  const flagged: Record<number, boolean> = {};
  let highlights: Record<number, HighlightItem[]> | undefined;
  if (refs.length === 0) {
    for (const [k, v] of Object.entries(s.answers ?? {})) {
      const idx = +k;
      if (Number.isInteger(idx) && idx >= 0 && idx < pool.length) answers[idx] = v;
    }
    for (const [k, v] of Object.entries(s.revealed ?? {})) {
      const idx = +k;
      if (Number.isInteger(idx) && idx >= 0 && idx < pool.length) revealed[idx] = v;
    }
    for (const [k, v] of Object.entries(s.flagged ?? {})) {
      const idx = +k;
      if (Number.isInteger(idx) && idx >= 0 && idx < pool.length) flagged[idx] = v;
    }
    for (const [k, v] of Object.entries(s.multiAnswers ?? {})) {
      const idx = +k;
      if (Number.isInteger(idx) && idx >= 0 && idx < pool.length && Array.isArray(v)) multiAnswers[idx] = v;
    }
    return { answers, multiAnswers: Object.keys(multiAnswers).length ? multiAnswers : undefined, revealed, flagged, highlights: s.highlights };
  }
  const newIndexById = new Map<string, number>();
  pool.forEach((q, i) => {
    if (!newIndexById.has(q.id)) newIndexById.set(q.id, i);
  });
  for (const [k, v] of Object.entries(s.answers ?? {})) {
    const qid = refs[+k]?.id;
    const next = qid != null ? newIndexById.get(qid) : undefined;
    if (next !== undefined) answers[next] = v;
  }
  for (const [k, v] of Object.entries(s.revealed ?? {})) {
    const qid = refs[+k]?.id;
    const next = qid != null ? newIndexById.get(qid) : undefined;
    if (next !== undefined) revealed[next] = v;
  }
  for (const [k, v] of Object.entries(s.flagged ?? {})) {
    const qid = refs[+k]?.id;
    const next = qid != null ? newIndexById.get(qid) : undefined;
    if (next !== undefined) flagged[next] = v;
  }
  for (const [k, v] of Object.entries(s.multiAnswers ?? {})) {
    const qid = refs[+k]?.id;
    const next = qid != null ? newIndexById.get(qid) : undefined;
    if (next !== undefined && Array.isArray(v)) multiAnswers[next] = v;
  }
  if (s.highlights) {
    highlights = {};
    for (const [k, v] of Object.entries(s.highlights)) {
      const qid = refs[+k]?.id;
      const next = qid != null ? newIndexById.get(qid) : undefined;
      if (next !== undefined) highlights[next] = v;
    }
  }
  return { answers, multiAnswers: Object.keys(multiAnswers).length ? multiAnswers : undefined, revealed, flagged, highlights };
}

export function saveSession(s: SessionData) {
  const total = s.questions.length;
  let answeredCount = 0;
  let correctCount = 0;
  s.questions.forEach((q, i) => {
    if (questionIsAnswered(s, q, i)) answeredCount++;
    if (questionIsCorrect(s, q, i)) correctCount++;
  });
  const incorrectCount = answeredCount - correctCount;
  const flaggedCount = Object.values(s.flagged).filter(Boolean).length;

  // P2-6: persist questionRefs (id+sourceUid parallel to the questions array),
  // the deduped source uids, and the filters that were active when the session
  // was built. Lets Previous Tests / Tracker reopen & retake accurately.
  const questionRefs = s.questions.map((q) => ({
    id: q.id,
    sourceUid: q.sourceUid ?? s.itemId,
  }));
  const sources = Array.from(new Set(questionRefs.map((r) => r.sourceUid)));

  const saved: SavedSession = {
    id: s.sessionId,
    packUid: s.itemId,
    packTitle: s.itemTitle,
    packLang: s.packLang,
    engine: s.engine,
    mode: s.mode,
    totalQuestions: total,
    answeredCount,
    correctCount,
    incorrectCount,
    flaggedCount,
    startedAt: s.startedAt,
    completedAt: s.completedAt,
    answers: s.answers,
    multiAnswers: s.multiAnswers,
    revealed: s.revealed,
    flagged: s.flagged,
    current: s.current,
    examTimeRemaining: s.examTimeRemaining,
    pausedMs: s.pausedMs,
    timeEndsAt: s.timeEndsAt,
    writtenDrafts: s.writtenDrafts,
    rubricState: s.rubricState,
    ratings: s.ratings,
    questionTimes: s.questionTimes,
    questionRefs,
    bankQuestions: s.questions.some((q) => q.d1BankId)
      ? s.questions.filter((q) => q.d1BankId)
      : undefined,
    sources,
    tagsFilter: s.tagsFilter,
    onlyMode: s.onlyMode,
    progressResolution: s.progressResolution,
    highlights: s.highlights,
  };
  sessions.save(saved);
}
/* ── Last-visited QBank folder (session-scoped) ─────────────────────────
 * ContentTab persists the innermost folder uid it is showing; the studio
 * reads it on exit so "back to QBank" lands in the same folder the user
 * was browsing instead of resetting to the root grid. Session storage
 * only — reopening the app starts fresh at the root.
 */
const LAST_FOLDER_KEY = "osler_qbank_last_folder";

export function getLastFolderUid(): string | null {
  return readSession(LAST_FOLDER_KEY);
}

export function setLastFolderUid(uid: string | null): void {
  if (uid) writeSession(LAST_FOLDER_KEY, uid);
  else removeSession(LAST_FOLDER_KEY);
}
