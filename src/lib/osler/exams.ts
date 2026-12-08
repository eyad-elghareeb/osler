"use client";

/**
 * Exam mode client store — local-first state around the cloud exam API.
 *
 * Nothing here syncs through /v1/sync: exam data is server-authoritative
 * (attempts, scores, release state). The only local state is:
 *  - the ACTIVE attempt (so a hard refresh mid-exam resumes with the exact
 *    question order and last answers), kept account-scoped in the settings
 *    store like the notification state;
 *  - a small cache of the exam list + released results, refreshed on poll /
 *    realtime poke, which the QBank tracker card and the notification diff
 *    read without each opening their own request.
 */

import {
  type ExamSummary,
  type ExamFolderInfo,
  type ExamStartPayload,
  type ExamResultSummary,
  type ExamAnswerValue,
  listExams,
  fetchExamResults,
} from "@/lib/osler/cloud";
import { resolvedCloudApiUrlSync } from "@/lib/osler/cloud";
import { accountScopedKey, getAccountScopedSetting, settings, type WrittenDraft, type HighlightItem } from "@/lib/osler/storage";
import type { ContentImage } from "@/lib/osler/types";
import type { SessionData, SessionQuestion } from "@/components/osler/qbank/shared";

/** Shared eligibility rule for the Exams hub and the dashboard "next exam"
 *  card. Keeping one predicate prevents a dashboard entry that opens a hub
 *  page where the exam is not actually startable. */
export function canStartExam(exam: ExamSummary, now: number): boolean {
  if (exam.myActiveAttempt) return false;
  if (exam.status !== "active") return false;
  if (exam.availableFrom != null && now < exam.availableFrom) return false;
  if (exam.availableUntil != null && now > exam.availableUntil) return false;
  if (exam.attemptsPolicy === "single") return exam.myAttempts === 0;
  if (exam.maxAttempts != null) return exam.myAttempts < exam.maxAttempts;
  return true;
}

/** Accept-after-deadline grace, mirroring the worker's SUBMIT_GRACE_MS. The
 *  worker keeps serving an in-progress attempt for two minutes past its
 *  deadline so a submit racing the countdown still lands; after that it grades
 *  what was autosaved and answers 410, and 409 once the attempt is submitted.
 *  The client has to draw the same boundary, or it offers Resume for an
 *  attempt the worker has already closed. */
export const EXAM_SUBMIT_GRACE_MS = 120_000;

/** Whether the worker would still serve this attempt's live pack: it must be
 *  in progress and inside deadline + grace. `clockSkewMs` is the runner's
 *  measured skew, added to the local clock the same way the exam timer does. */
export function attemptIsResumable(
  attempt: { deadlineAt: number } | null | undefined,
  now: number,
  clockSkewMs = 0,
): boolean {
  if (!attempt) return false;
  return attempt.deadlineAt + EXAM_SUBMIT_GRACE_MS > now + clockSkewMs;
}

/* ── Types ─────────────────────────────────────────────────────────────── */

/** Everything the runner needs to drive an in-progress attempt. */
export interface ActiveExamState {
  examId: string;
  attemptId: string;
  title: string;
  language: string;
  /** Server-issued absolute deadline (ms epoch, server clock). The clock never pauses. */
  deadlineAt: number;
  startedAt: number;
  attemptNumber: number;
  questions: ExamStartPayload["questions"];
  assetBase: string;
  assetTicket: string;
  /** serverTime − Date.now() at fetch time; added to the local clock so the
   *  countdown matches the server's grading clock (which is what enforces the
   *  deadline), not this device's wall clock. */
  clockSkewMs: number;
  /** questionId → chosen option index (MCQ/EMQ/passage) or written text.
   *  DISPLAY space: the index the student picked on screen. */
  answers: Record<string, ExamAnswerValue>;
  /** questionId → flagged for review. */
  flagged: Record<string, boolean>;
  /**
   * Option permutation when the exam shuffles answer choices: questionId →
   * perm where `perm[displayIndex] = originalIndex`. The server grades in
   * original space, so the chosen display index is converted on the wire.
   */
  optionOrder?: Record<string, number[]>;
  /** 0-based index the student last viewed. */
  currentIndex: number;
  /** Elimination marks: question index → choice indices struck through. */
  strikethroughs?: Record<number, number[]>;
  /** Session-bound highlights: question index → HighlightItem[]. */
  highlights?: Record<number, HighlightItem[]>;
}

/* ── Change event ──────────────────────────────────────────────────────── */

export const EXAMS_EVENT = "osler-exams-changed";

export function notifyExamsChanged(): void {
  if (typeof window === "undefined") return;
  try {
    window.dispatchEvent(new CustomEvent(EXAMS_EVENT));
  } catch {}
}

/* ── Active attempt persistence ────────────────────────────────────────── */

const ACTIVE_KEY = "osler-exam-active-v1";

export async function loadActiveExam(): Promise<ActiveExamState | null> {
  try {
    const raw = await getAccountScopedSetting(ACTIVE_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw) as ActiveExamState;
    if (!value || typeof value !== "object" || !value.examId || !value.attemptId || !Array.isArray(value.questions)) return null;
    return value;
  } catch {
    return null;
  }
}

export async function saveActiveExam(state: ActiveExamState): Promise<void> {
  try {
    await settings.set(accountScopedKey(ACTIVE_KEY), JSON.stringify(state));
  } catch {}
}

export async function clearActiveExam(): Promise<void> {
  try {
    await settings.delete(accountScopedKey(ACTIVE_KEY));
  } catch {}
}

/** Convert a worker start/resume payload into the persisted runner state. */
export function activeExamFromPayload(payload: ExamStartPayload, previous?: ActiveExamState | null): ActiveExamState {
  const sameAttempt = previous?.attemptId === payload.attempt.id;
  return {
    examId: payload.exam.id,
    attemptId: payload.attempt.id,
    title: payload.exam.title,
    language: payload.exam.language ?? "en",
    deadlineAt: payload.attempt.deadlineAt,
    startedAt: payload.attempt.startedAt,
    attemptNumber: payload.attempt.attemptNumber,
    questions: payload.questions,
    assetBase: payload.assetBase,
    assetTicket: payload.assetTicket,
    clockSkewMs: payload.serverTime - Date.now(),
    answers: sameAttempt && previous ? { ...previous.answers, ...(payload.savedAnswers ?? {}) } : { ...(payload.savedAnswers ?? {}) },
    flagged: sameAttempt && previous ? { ...previous.flagged } : {},
    optionOrder: payload.optionOrder ?? (sameAttempt && previous ? previous.optionOrder : undefined),
    currentIndex: sameAttempt && previous ? Math.min(previous.currentIndex ?? 0, Math.max(0, payload.questions.length - 1)) : 0,
  };
}

/* ── Session bridge ──────────────────────────────────────────────────────
 * Exam attempts run inside the standard QBank quiz engine (QuizView) — the
 * converters below map the sanitized attempt payload into SessionData and
 * back, so the exam UX is byte-identical to a timed quiz session.
 * ─────────────────────────────────────────────────────────────────────── */

/** Normalize the sanitized `images` field (object | array | string) to a list. */
function examImagesOf(raw: unknown): ContentImage[] {
  if (raw == null) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  return list
    .map((item) => (typeof item === "string" ? { src: item } : (item as ContentImage)))
    .filter((item) => !!item?.src);
}

/** Map a sanitized attempt payload into the standard session question shape.
 *  Correct answers stay -1 (never known client-side); written items are
 *  marked `examWritten` since sanitized payloads carry no rubric/model answer. */
export function examSessionQuestions(
  questions: ExamStartPayload["questions"],
  assets: Pick<ActiveExamState, "assetBase" | "assetTicket">,
): SessionQuestion[] {
  const resolve = (raw: unknown) => examImagesOf(raw).map((img) => ({ ...img, src: examAssetRef(img.src, assets) }));
  const text = (value: string) => examRewriteAssetText(value, assets);
  const exhibits = (raw: unknown) => (Array.isArray(raw) ? raw : [])
    .filter((ex): ex is Record<string, any> => !!ex && typeof ex === "object")
    .map((ex) => ({
      ...ex,
      id: String(ex.id ?? ""),
      type: String(ex.type ?? "document") as never,
      ...(typeof ex.title === "string" ? { title: text(ex.title) } : {}),
      ...(typeof ex.content === "string" ? { content: text(ex.content) } : {}),
      ...(typeof ex.src === "string" ? { src: examAssetRef(ex.src, assets) } : {}),
      ...(ex.images != null ? { images: resolve(ex.images) } : {}),
    }));
  return questions.map((q) => {
    const images = resolve(q.images);
    const base: SessionQuestion = {
      id: q.id,
      stem: text(q.question),
      images: images.length ? images : undefined,
      choices: (q.options ?? []).map(text),
      correct: -1,
      explanation: "",
      exhibits: exhibits(q.exhibits).length ? exhibits(q.exhibits) : undefined,
    };
    if (q.type === "written") return { ...base, choices: [], examWritten: true };
    if (q.type === "emq" && q.emq) {
      return {
        ...base,
        emqSetId: q.emq.setId,
        emqTheme: text(q.emq.theme),
        emqInstruction: text(q.emq.instruction ?? ""),
        emqIndex: q.emq.index,
        emqTotal: q.emq.total,
      };
    }
    if (q.type === "passage" && q.passage) {
      return {
        ...base,
        stem: `${text(q.passage.content)}\n\n${base.stem}`,
        images: resolve(q.passage.images).length ? resolve(q.passage.images) : base.images,
      };
    }
    return base;
  });
}

/** Build the live quiz session for an exam attempt. */
export function examSessionFromState(state: ActiveExamState): SessionData {
  return {
    itemId: state.examId,
    itemTitle: state.title,
    packLang: state.language,
    engine: "quiz",
    mode: "timed",
    questions: examSessionQuestions(state.questions, state),
    // Only the ANSWERED questions get an entry — the same shape a normal
    // quiz session has. Seeding every index with -1 made the navigator read
    // an unanswered question as answered (the cell keys off `!== undefined`).
    answers: Object.fromEntries(
      state.questions.flatMap((q, i) => {
        const picked = state.answers[q.id];
        return typeof picked === "number" && picked >= 0 ? [[i, picked] as const] : [];
      }),
    ),
    revealed: {},
    flagged: Object.fromEntries(state.questions.map((q, i) => [i, !!state.flagged[q.id]])),
    current: Math.min(state.currentIndex ?? 0, Math.max(0, state.questions.length - 1)),
    startedAt: state.startedAt,
    examTimeRemaining: 0,
    examPaused: false,
    timeEndsAt: state.deadlineAt + state.clockSkewMs,
    sessionId: `exam-${state.attemptId}`,
    writtenDrafts: Object.fromEntries(
      state.questions
        .filter((q) => q.type === "written" && typeof state.answers[q.id] === "string")
        .map((q) => [q.id, { text: state.answers[q.id] as string, rubricChecked: [], submitted: false } as WrittenDraft]),
    ),
    rubricState: {},
    ratings: {},
    strikethroughs: state.strikethroughs ?? {},
    highlights: state.highlights ?? {},
    examAttempt: { examId: state.examId, attemptId: state.attemptId, deadlineAt: state.deadlineAt, clockSkewMs: state.clockSkewMs },
    examOptionOrder: state.optionOrder,
  };
}

/** Mirror the live session back into the persisted attempt state (autosave). */
export function examSessionToState(session: SessionData, base: ActiveExamState): ActiveExamState {
  const answers: Record<string, ExamAnswerValue> = {};
  const flagged: Record<string, boolean> = {};
  session.questions.forEach((q, i) => {
    if (q.examWritten) {
      const draft = session.writtenDrafts[q.id];
      if (draft?.text) answers[q.id] = draft.text;
    } else {
      const picked = session.answers[i];
      if (typeof picked === "number" && picked >= 0) answers[q.id] = picked;
    }
    if (session.flagged[i]) flagged[q.id] = true;
  });
  return {
    ...base,
    answers,
    flagged,
    currentIndex: session.current,
    strikethroughs: session.strikethroughs ?? {},
    highlights: session.highlights ?? {},
  };
}

/** Answers payload for the worker's progress/submit endpoints.
 *
 * The session holds DISPLAY indexes (the option the student picked on
 * screen); the worker grades against the pack's ORIGINAL option order. When
 * the exam shuffles answer choices the two differ, so the picked index is
 * mapped back through the attempt's permutation on the way out. */
export function examAnswersFromSession(session: SessionData): Record<string, ExamAnswerValue> {
  const out: Record<string, ExamAnswerValue> = {};
  session.questions.forEach((q, i) => {
    if (q.examWritten) {
      const draft = session.writtenDrafts[q.id];
      if (draft?.text?.trim()) out[q.id] = draft.text;
    } else {
      const picked = session.answers[i];
      if (typeof picked === "number" && picked >= 0) {
        const perm = session.examOptionOrder?.[q.id];
        out[q.id] = perm && typeof perm[picked] === "number" ? perm[picked] : picked;
      }
    }
  });
  return out;
}

/* ── Exam list + results cache ─────────────────────────────────────────── */

const CACHE_KEY = "osler-exam-cache-v1";

export interface ExamCache {
  exams: ExamSummary[];
  results: ExamResultSummary[];
  /** Browsable folder tree (top folders + ancestors of referenced ones).
   *  Empty for exam-less instances and for pre-0002 caches. */
  folders?: ExamFolderInfo[];
  serverTime: number;
  fetchedAt: number;
  /** True when the worker reports the dedicated exams DB as unbound — the
   *  hub renders a "not configured" state instead of the empty-exams one. */
  notConfigured?: boolean;
}

let memoryCache: ExamCache | null = null;
let inflight: Promise<ExamCache | null> | null = null;

export function getCachedExamsSync(): ExamCache | null {
  return memoryCache;
}

/** Pull the exam list + released results, refresh the cache, and notify
 *  listeners (exams hub, tracker card, notifications diff). Returns the
 *  fresh cache, or null when cloud is off / the request failed. */
export async function refreshExamsCache(): Promise<ExamCache | null> {
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const [list, results] = await Promise.all([listExams(), fetchExamResults()]);
      if (!list && !results) return null;
      const cache: ExamCache = {
        exams: list?.exams ?? [],
        results: results?.results ?? [],
        folders: list?.folders ?? [],
        serverTime: Math.max(list?.serverTime ?? 0, results?.serverTime ?? 0, Date.now()),
        fetchedAt: Date.now(),
        notConfigured: !!(list as { notConfigured?: boolean } | null)?.notConfigured,
      };
      memoryCache = cache;
      try {
        await settings.set(accountScopedKey(CACHE_KEY), JSON.stringify(cache));
      } catch {}
      notifyExamsChanged();
      return cache;
    } catch {
      return null;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/** Hydrate the memory cache from storage (called once on app boot). */
export async function hydrateExamCache(): Promise<void> {
  if (memoryCache) return;
  try {
    const raw = await getAccountScopedSetting(CACHE_KEY);
    if (raw) {
      const value = JSON.parse(raw) as ExamCache;
      if (value && Array.isArray(value.exams) && Array.isArray(value.results)) memoryCache = value;
    }
  } catch {}
}

/* ── Asset URL resolution ──────────────────────────────────────────────── */

/**
 * Resolve a pack-relative image reference for an in-progress or released
 * exam. External URLs and data URIs pass through untouched; bare filenames
 * resolve against the worker's ticket-authed exam asset route.
 */
type ExamAssets = Pick<ActiveExamState, "assetBase" | "assetTicket">;

/** Match the admin preview's relative-ref rule so exam assets resolve the
 *  same way draft assets do in the studio. */
function isRelativeExamRef(ref: string): boolean {
  return !!ref && !/^(https?:)?\/\//i.test(ref) && !ref.startsWith("data:") && !ref.startsWith("blob:") &&
    !ref.startsWith("/") && !/^[a-z][a-z0-9+.-]*:/i.test(ref);
}

export function examAssetUrl(src: string, state: ExamAssets): string {
  if (!isRelativeExamRef(src)) return src;
  const base = resolvedCloudApiUrlSync();
  if (!base || !state.assetBase || !state.assetTicket) return src;
  const clean = src.split(/[?#]/)[0].trim();
  const rel = clean.includes("/")
    ? clean.split("/").map(encodeURIComponent).join("/")
    : `images/${encodeURIComponent(clean)}`;
  return `${base.replace(/\/$/, "")}${state.assetBase}${rel}?t=${encodeURIComponent(state.assetTicket)}`;
}

/** Bare or admin-relative asset ref → ticket-authed exam URL. */
export function examAssetRef(src: string, assets: ExamAssets): string {
  if (!src || !isRelativeExamRef(src)) return src;
  const clean = src.split(/[?#]/)[0].trim();
  return examAssetUrl(clean.includes("/") ? clean : `images/${clean}`, assets);
}

const MARKDOWN_IMAGE = /!\[([^\]]*)\]\(\s*(<[^>]+>|[^\s)]+)((?:\s+["'][^"']*["'])?\s*)\)/g;
const HTML_IMAGE_SRC = /(<img\b[^>]*\bsrc=)(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi;

/** Rewrite markdown/HTML image references inside authored text. This mirrors
 *  the admin student preview: by render time every image is an absolute URL
 *  that the normal renderer passes through untouched. */
export function examRewriteAssetText(text: string, assets: ExamAssets): string {
  return text
    .replace(MARKDOWN_IMAGE, (whole, alt: string, dest: string, tail: string) => {
      const src = dest.startsWith("<") && dest.endsWith(">") ? dest.slice(1, -1) : dest;
      const uri = examAssetRef(src, assets);
      return uri === src ? whole : `![${alt}](${uri}${tail})`;
    })
    .replace(HTML_IMAGE_SRC, (whole, before: string, dq?: string, sq?: string, bare?: string) => {
      const src = dq ?? sq ?? bare ?? "";
      const uri = examAssetRef(src, assets);
      if (uri === src) return whole;
      const quoted = dq !== undefined ? `"${uri}"` : sq !== undefined ? `'${uri}'` : uri;
      return `${before}${quoted}`;
    });
}
