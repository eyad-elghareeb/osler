/**
 * Whether a saved qbank session can be resumed as it was stored.
 *
 * A timed session carries an absolute `timeEndsAt` so a resume keeps its real
 * remaining time (and an exam whose deadline passed while the app was closed
 * expires immediately instead of restarting the clock). A session saved by a
 * build that predates that field has no deadline, and the runner's timer falls
 * back to counting elapsed time with no expiry - a timed exam that quietly
 * becomes untimed, which is the one thing a timed exam must never do.
 *
 * The rule here is the honest one: do not invent a deadline to make the resume
 * look clean. A session with no deadline is resumed as what it actually is, an
 * untimed attempt, and the runner says so. Nothing is discarded, because the
 * student's answers are in the record and worth keeping.
 */

export interface ResumeCandidate {
  mode?: string;
  timeEndsAt?: number | null;
  examTimeRemaining?: number;
  completedAt?: number;
  startedAt?: number;
  questions?: unknown[];
  sessionId?: string;
  isReview?: boolean;
}

export interface ResumeDecision {
  resume: boolean;
  /** Timed as stored, but with no deadline: the clock cannot be trusted. */
  timerLost: boolean;
}

/** The resume gate, plus whether the timer survived with the record. */
export function decideResume(
  candidate: ResumeCandidate | null | undefined,
  now: number = Date.now(),
  maxAgeMs: number = 7 * 24 * 60 * 60 * 1000,
): ResumeDecision {
  const resumable =
    !!candidate &&
    !!candidate.sessionId &&
    !candidate.completedAt &&
    !candidate.isReview &&
    Array.isArray(candidate.questions) &&
    candidate.questions.length > 0 &&
    now - (candidate.startedAt ?? 0) < maxAgeMs;
  if (!resumable) return { resume: false, timerLost: false };
  const timed = candidate!.mode === "timed";
  const hasDeadline = typeof candidate!.timeEndsAt === "number" && Number.isFinite(candidate!.timeEndsAt);
  return { resume: true, timerLost: timed && !hasDeadline };
}
