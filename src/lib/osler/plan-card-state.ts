// ---------------------------------------------------------------------------
// What the plan card shows, decided outside the component.
//
// The card used to render nothing at all whenever `plan` was null. That was
// right when `{ plan: null }` meant "this instance sells nothing", and wrong
// the moment the Worker started answering a lapsed plan with the free tier and
// the packs the student still owns: the screen hid a paying student's pack and
// their real allowance, which is the same lie the API used to tell.
//
// So the decision lives here, where a test can reach it without a browser, and
// the component only prints what it is given.
// ---------------------------------------------------------------------------

export interface PlanCardInput {
  plan: { name: string; answersPerDay: number; voiceMinutesPerDay?: number | null; storageBytes: number | null; expiresAt: number | null } | null;
  ai: { answersPerDay: number; answersUsedToday: number; tokensPerDay: number } | null;
  storage: { usedBytes: number; limitBytes: number } | null;
  packs: string[];
}

export type PlanCardView =
  /** Nothing to say: not loaded yet, or an instance that sells nothing. */
  | { kind: "hidden" }
  | {
      kind: "plan";
      name: string;
      answersPerDay: number;
      answersUsed: number;
      voiceMinutesPerDay: number | null;
      storage: { usedBytes: number; limitBytes: number } | null;
      expiresAt: number | null;
    }
  /** No plan in force, but the account still has an allowance, storage and/or
   *  packs: a lapsed plan, or a free account on an instance that sells. */
  | {
      kind: "free";
      answersPerDay: number;
      answersUsed: number;
      storage: { usedBytes: number; limitBytes: number } | null;
      packs: string[];
    };

export function planCardView(loaded: boolean, state: PlanCardInput | null): PlanCardView {
  if (!loaded || !state) return { kind: "hidden" };
  if (state.plan) {
    return {
      kind: "plan",
      name: state.plan.name,
      answersPerDay: state.ai?.answersPerDay ?? state.plan.answersPerDay,
      answersUsed: state.ai?.answersUsedToday ?? 0,
      voiceMinutesPerDay: state.plan.voiceMinutesPerDay ?? null,
      storage: state.storage,
      expiresAt: state.plan.expiresAt,
    };
  }
  // `{plan: null, ai: null, storage: null, packs: []}` is the instance that
  // sells nothing, and it stays silent. Anything else is a real answer about
  // this account and has to be shown.
  const hasAnything = !!state.ai || !!state.storage || state.packs.length > 0;
  if (!hasAnything) return { kind: "hidden" };
  return {
    kind: "free",
    answersPerDay: state.ai?.answersPerDay ?? 0,
    answersUsed: state.ai?.answersUsedToday ?? 0,
    storage: state.storage,
    packs: [...state.packs].sort(),
  };
}
