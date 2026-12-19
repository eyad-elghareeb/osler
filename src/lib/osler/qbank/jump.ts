/**
 * Where a search hit lands inside a pack.
 *
 * A question search result is one question, not a pack: the student searched
 * for the stem they remember, so the runner has to open ON it. That is a small
 * piece of logic with three ways to be wrong, which is why it lives on its own
 * and is tested rather than inlined in the studio:
 *
 *  - **The id has to match the pool's id.** `contentToQuestions` copies the
 *    pack's own `q.id` onto the pool question, so an exact match is the normal
 *    case. A pool built from several packs carries ids that are unique per
 *    pack, not per pool — hence the suffix match as a second chance.
 *  - **The position is a fallback, never the first answer.** A pack that was
 *    edited since the index was built can have the same question at a different
 *    position; matching by id first means a stale position cannot land the
 *    student on a neighbour's question.
 *  - **Nothing is better than the wrong question.** When neither the id nor a
 *    sane position resolves, this returns null and the caller opens the pack at
 *    its first question. Silently opening at index 0 and pretending it was a
 *    jump is exactly the kind of plausible-but-wrong result this feature exists
 *    to avoid.
 */

export interface QuestionTarget {
  /** The pack's own question id, as the index stored it. */
  itemId?: string | null;
  /** 1-based position inside the pack, when the index knows it. */
  index?: number | null;
}

/** The pool question shape this needs — only the id matters. */
interface PoolQuestionLike {
  id?: string | null;
}

/** `pack::q-12` → `q-12`; `q-12` → `q-12`. */
function tail(id: string): string {
  const at = id.lastIndexOf("::");
  return at >= 0 ? id.slice(at + 2) : id;
}

/**
 * The 0-based index a jump should open at, or null when the target cannot be
 * found in this pool.
 */
export function questionJumpIndex(questions: PoolQuestionLike[], target: QuestionTarget | null | undefined): number | null {
  if (!Array.isArray(questions) || questions.length === 0 || !target) return null;

  const wanted = typeof target.itemId === "string" ? target.itemId.trim() : "";
  if (wanted) {
    const exact = questions.findIndex((q) => typeof q?.id === "string" && q.id === wanted);
    if (exact >= 0) return exact;
    // A pool id may carry the pack uid as a prefix; compare the tail too.
    const wantedTail = tail(wanted);
    const byTail = questions.findIndex((q) => typeof q?.id === "string" && tail(q.id) === wantedTail);
    if (byTail >= 0) return byTail;
  }

  const position = typeof target.index === "number" && Number.isFinite(target.index) ? Math.trunc(target.index) : NaN;
  if (Number.isFinite(position) && position >= 1 && position <= questions.length) return position - 1;

  return null;
}
