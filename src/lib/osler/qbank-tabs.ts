/**
 * Which Q-Bank tab the hub actually shows, given the one the URL asked for and
 * the two gates that can remove a tab.
 *
 * It is a pure function in a module of its own because the interesting case is
 * a three-valued one and the last version of this rule could not express it:
 * `useReviewGate()` returned a boolean, so "the manifest read has not answered
 * yet" and "there is no weighted file" were the same `false`, and a cold deep
 * link to `?tab=review` painted the Content tab for a frame before flipping.
 * The URL asked for Review and the hub showed Content, which reads as the
 * feature being missing rather than as a load in progress.
 *
 * Rules, in order:
 *  - an Exams tab that the engine does not provide falls back to Content (the
 *    engine gate is synchronous, so there is no pending case);
 *  - a Review tab the gate has refused falls back to Content;
 *  - a Review tab the gate has not answered for yet is kept: the tab the URL
 *    named stays on screen, and only a real "no" takes it away.
 */
import type { HomeTab } from "../../components/osler/qbank/shared";

/** `pending` exists so the caller never has to read "not yet" as "no". */
export type ReviewGateState = "pending" | "enabled" | "disabled";

export function resolveHomeTab(
  requested: HomeTab,
  opts: { examsEnabled: boolean; reviewGate: ReviewGateState }
): HomeTab {
  if (requested === "exams" && !opts.examsEnabled) return "content";
  if (requested === "review" && opts.reviewGate === "disabled") return "content";
  return requested;
}

/** Whether the strip draws the Review tab. While the gate is still reading its
 *  manifest, it is drawn only when the URL asked for it - otherwise every hub
 *  load would show a tab for a frame and take it back, which is the same flicker
 *  the fallback caused, just in the other direction. */
export function showsReviewTab(requested: HomeTab, reviewGate: ReviewGateState): boolean {
  return reviewGate === "enabled" || (reviewGate === "pending" && requested === "review");
}
