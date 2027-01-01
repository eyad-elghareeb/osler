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

/** Where a /qbank arrival says it is going, from the URL. */
export interface QbankDestination {
  /** ?tab=tracker|create|review|exams|content */
  tab?: string | null;
  /** ?folder=<uid> */
  folder?: string | null;
  /** ?tab=exams&exam=<id> */
  examId?: string | null;
  /** ?review=<session id> */
  reviewSessionId?: string | null;
  /** ?retake=<session id> */
  retakeSessionId?: string | null;
  /** ?examLaunch=1 */
  examLaunch?: boolean;
  /** ?myContent=<spec> — a My Content session launch. */
  myContentSpec?: string | null;
}

const HOME_TABS = new Set(["content", "create", "tracker", "review", "exams"]);

/**
 * Whether the arrival named a destination auto-restore must not override.
 *
 * Auto-restore exists for the bare /qbank arrival - a refresh or a return
 * mid-quiz, where the session IS the destination. An arrival that names one
 * (?tab=tracker from a notification, a folder, an exam result, a review) is
 * an explicit choice, and pulling the student back into the quiz instead
 * makes that link land somewhere it never pointed. Nothing is lost by
 * honouring it: the hub's resume strip and the tracker's in-progress panel
 * both offer the same session, one tap away.
 */
export function hasExplicitQbankDestination(destination: QbankDestination): boolean {
  return Boolean(
    (destination.tab && HOME_TABS.has(destination.tab)) ||
      destination.folder ||
      destination.examId ||
      destination.reviewSessionId ||
      destination.retakeSessionId ||
      destination.examLaunch ||
      destination.myContentSpec,
  );
}
