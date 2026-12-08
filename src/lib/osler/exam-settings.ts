/**
 * Which QBank settings may still be changed while a timed attempt is running.
 *
 * A timed session is the app's exam mode: the countdown, the answer flow and
 * the hand-in are all live. A setting is locked here only when the mounted
 * runner reads it during that attempt, so changing it would alter the attempt
 * in progress rather than the next one. Everything else in the panel is a
 * look, a layout or a next-session preference and stays available, because a
 * student mid-exam still needs text size, theme and the explanation layout.
 *
 * Both runners share this list (quiz-view's settings panel and the UWorld
 * runner's settings modal) so the two skins stop disagreeing about what an
 * exam mode allows.
 */
export const EXAM_LOCKED_SETTINGS = [
  "interfaceMode",
  "autoSubmit",
  "autoAdvance",
  "allowRetry",
  "confirmFinish",
  "showTimer",
] as const;

export type ExamLockedSetting = (typeof EXAM_LOCKED_SETTINGS)[number];

/**
 * Why each one is locked, with the read site that makes it live. Kept next to
 * the list so the next person changing a read site can see what depends on it.
 */
export const EXAM_LOCKED_REASONS: Record<ExamLockedSetting, string> = {
  interfaceMode:
    "swaps the mounted runner mid-attempt (uworld-router.tsx:17) and, with it, the End Test flow",
  autoSubmit:
    "read on every answer by the studio (qbank-studio.tsx:1724) and changes whether an answer commits the question",
  autoAdvance:
    "read on every answer by the studio (qbank-studio.tsx:1770) and moves the runner off the question",
  allowRetry:
    "read by the runner's retry control (quiz-view.tsx:1742, :2814) after a submit",
  confirmFinish:
    "read by requestFinish (qbank-studio.tsx:1315) and decides whether the hand-in asks first",
  showTimer:
    "hides the countdown the student is pacing against (uworld-view.tsx:812)",
};

export function settingLockedDuringExam(key: string): boolean {
  return (EXAM_LOCKED_SETTINGS as readonly string[]).includes(key);
}

/** True when this session is a running timed attempt (the app's exam mode). */
export function sessionIsExamMode(session: { mode?: string; isReview?: boolean; completedAt?: number } | null | undefined): boolean {
  if (!session) return false;
  return session.mode === "timed" && !session.isReview && !session.completedAt;
}
