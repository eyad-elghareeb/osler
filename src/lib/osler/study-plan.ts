/**
 * Daily study plan mix.
 *
 * The session is sized from what is actually due and how close the next
 * exam is: due reviews always come first, weak topics grow as the exam
 * approaches, and new material shrinks to zero in the final two days so
 * the plan never asks a student to open fresh content on exam eve.
 */

export interface StudyPlanInput {
  dueReviews: number;
  weakTopics: number;
  /** Days until the next exam, or null when none is scheduled. */
  daysToExam: number | null;
  /** Target session length in items. */
  sessionSize?: number;
}

export interface StudyPlanMix {
  due: number;
  weak: number;
  fresh: number;
  total: number;
  /** Exam pressure band that produced the mix. */
  pressure: "none" | "far" | "near" | "imminent";
}

export function planPressure(daysToExam: number | null): StudyPlanMix["pressure"] {
  if (daysToExam == null || !Number.isFinite(daysToExam)) return "none";
  if (daysToExam <= 2) return "imminent";
  if (daysToExam <= 14) return "near";
  return "far";
}

export function buildStudyPlan(input: StudyPlanInput): StudyPlanMix {
  const size = Math.max(5, Math.min(100, Math.round(input.sessionSize ?? 30)));
  const pressure = planPressure(input.daysToExam);
  const shares = {
    none: { due: 0.4, weak: 0.3, fresh: 0.3 },
    far: { due: 0.4, weak: 0.3, fresh: 0.3 },
    near: { due: 0.45, weak: 0.4, fresh: 0.15 },
    imminent: { due: 0.55, weak: 0.45, fresh: 0 },
  }[pressure];

  let due = Math.min(Math.max(0, input.dueReviews), Math.round(size * shares.due));
  let weak = input.weakTopics > 0 ? Math.round(size * shares.weak) : 0;
  let fresh = Math.round(size * shares.fresh);

  // Redistribute unused due/weak slots so the session stays full-sized:
  // fresh material absorbs first, then weak, then due beyond its share.
  let spare = size - due - weak - fresh;
  // Fresh material never grows past its share when an exam is near: spare
  // slots go to weak topics first, and only a no-exam/far plan lets new
  // material absorb them.
  if (spare > 0 && input.weakTopics > 0) {
    weak += spare;
    spare = 0;
  }
  if (spare > 0 && (pressure === "none" || pressure === "far")) {
    fresh += spare;
    spare = 0;
  }
  if (spare > 0) {
    const extraDue = Math.min(spare, Math.max(0, input.dueReviews - due));
    due += extraDue;
    spare -= extraDue;
  }
  if (spare > 0 && pressure === "imminent" && input.weakTopics === 0) {
    // Nothing weak and nothing new allowed: a shorter honest session.
    fresh = 0;
  }

  return { due, weak, fresh, total: due + weak + fresh, pressure };
}
