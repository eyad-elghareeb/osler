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

function planPressure(daysToExam: number | null): StudyPlanMix["pressure"] {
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

  // Largest-remainder allocation: the three slices sum to the session size
  // exactly, instead of independent rounding inventing a 31st item.
  const raw = {
    due: size * shares.due,
    weak: input.weakTopics > 0 ? size * shares.weak : 0,
    fresh: size * shares.fresh,
  };
  const mix = {
    due: Math.floor(raw.due),
    weak: Math.floor(raw.weak),
    fresh: Math.floor(raw.fresh),
  };
  let unassigned = size - mix.due - mix.weak - mix.fresh;
  const byRemainder = (Object.keys(raw) as Array<keyof typeof raw>)
    .filter((key) => raw[key] > 0)
    .sort((a, b) => (raw[b] - Math.floor(raw[b])) - (raw[a] - Math.floor(raw[a])));
  for (const key of byRemainder) {
    if (unassigned <= 0) break;
    mix[key] += 1;
    unassigned -= 1;
  }

  const dueAvailable = Math.max(0, Math.floor(input.dueReviews));
  if (mix.due > dueAvailable) mix.due = dueAvailable;

  // Redistribute slots a slice cannot fill. Near an exam weak topics absorb
  // first; with no weak topics, fresh material fills a near session rather
  // than leaving it a third of its size. On exam eve fresh stays zero and a
  // shorter honest session beats inventing new material.
  let spare = size - mix.due - mix.weak - mix.fresh;
  const absorb = (key: keyof typeof mix, cap = Number.POSITIVE_INFINITY) => {
    if (spare <= 0) return;
    const add = Math.min(spare, cap);
    mix[key] += add;
    spare -= add;
  };
  if (pressure === "none" || pressure === "far") {
    absorb("fresh");
    if (input.weakTopics > 0) absorb("weak");
  } else if (pressure === "near") {
    if (input.weakTopics > 0) absorb("weak");
    absorb("fresh");
  } else if (input.weakTopics > 0) {
    absorb("weak");
  }
  absorb("due", Math.max(0, dueAvailable - mix.due));

  return { ...mix, total: mix.due + mix.weak + mix.fresh, pressure };
}
