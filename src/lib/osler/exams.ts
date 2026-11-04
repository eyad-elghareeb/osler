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
  type ExamStartPayload,
  type ExamResultSummary,
  type ExamAnswerValue,
  listExams,
  fetchExamResults,
} from "@/lib/osler/cloud";
import { resolvedCloudApiUrlSync } from "@/lib/osler/cloud";
import { accountScopedKey, getAccountScopedSetting, settings } from "@/lib/osler/storage";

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
  /** questionId → chosen option index (MCQ/EMQ/passage) or written text. */
  answers: Record<string, ExamAnswerValue>;
  /** questionId → flagged for review. */
  flagged: Record<string, boolean>;
  /** 0-based index the student last viewed. */
  currentIndex: number;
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
    currentIndex: sameAttempt && previous ? Math.min(previous.currentIndex ?? 0, Math.max(0, payload.questions.length - 1)) : 0,
  };
}

/* ── Exam list + results cache ─────────────────────────────────────────── */

const CACHE_KEY = "osler-exam-cache-v1";

export interface ExamCache {
  exams: ExamSummary[];
  results: ExamResultSummary[];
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
export function examAssetUrl(src: string, state: Pick<ActiveExamState, "assetBase" | "assetTicket">): string {
  if (/^(https?:)?\/\//i.test(src) || src.startsWith("data:") || src.startsWith("blob:")) return src;
  const base = resolvedCloudApiUrlSync();
  if (!base) return src;
  return `${base.replace(/\/$/, "")}${state.assetBase}${src.startsWith("images/") || src.startsWith("media/") ? src : `images/${encodeURIComponent(src)}`}?t=${encodeURIComponent(state.assetTicket)}`;
}
