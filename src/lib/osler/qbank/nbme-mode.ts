/**
 * NBME block flow: how a set of questions splits into timed blocks, and when an
 * answer may be revealed.
 *
 * This is the flow half of NBME mode. The skin half (layout, type scale, the
 * navigator's exact look) is a separate piece of work and is not decided here:
 * it needs reference screenshots, and a skin built from memory is the kind of
 * work that gets redone. Everything in this module is behaviour, so the skin
 * can be swapped underneath it without touching the rules.
 *
 * Two rules carry the mode:
 *
 * 1. A block is a run of questions answered without feedback. Explanations stay
 *    shut until the block is submitted, not until each question is answered.
 * 2. Feedback arrives per block, then the next block starts fresh.
 *
 * Nothing here knows about the exam engine's session shape; the caller passes
 * counts and gets numbers back.
 */

/** The block sizes the real exam uses in its own practice material. 40 is the
 *  common one; the smaller sizes exist so a student can rehearse a shorter
 *  sitting without the mode changing shape. */
export const NBME_BLOCK_SIZES = [20, 25, 40] as const;
export const NBME_DEFAULT_BLOCK_SIZE = 40;

export interface NbmeBlock {
  /** 0-based block number. */
  index: number;
  /** 0-based index of the block's first question. */
  first: number;
  /** 0-based index of the block's last question, inclusive. */
  last: number;
  /** How many questions the block holds. The final block may be short. */
  count: number;
}

/**
 * Split `total` questions into blocks of `blockSize`.
 *
 * The last block is whatever is left: a 50-question set at 40 per block is one
 * full block and one of 10, not two of 25. A block size that is not a positive
 * whole number falls back to the default rather than throwing — this runs while
 * a student is sitting an exam, and a bad setting must not take the screen
 * down.
 */
export function planNbmeBlocks(total: number, blockSize: number = NBME_DEFAULT_BLOCK_SIZE): NbmeBlock[] {
  const count = Math.max(0, Math.floor(total));
  const size = Number.isFinite(blockSize) && blockSize >= 1 ? Math.floor(blockSize) : NBME_DEFAULT_BLOCK_SIZE;
  if (count === 0) return [];
  const blocks: NbmeBlock[] = [];
  for (let first = 0, index = 0; first < count; first += size, index += 1) {
    const last = Math.min(first + size, count) - 1;
    blocks.push({ index, first, last, count: last - first + 1 });
  }
  return blocks;
}

/** Which block a question belongs to. Out-of-range indexes return -1. */
export function blockOfQuestion(index: number, blockSize: number = NBME_DEFAULT_BLOCK_SIZE): number {
  if (!Number.isFinite(index) || index < 0) return -1;
  const size = Number.isFinite(blockSize) && blockSize >= 1 ? Math.floor(blockSize) : NBME_DEFAULT_BLOCK_SIZE;
  return Math.floor(index / size);
}

/** The block that holds `index`, or null when it holds nothing. */
export function blockForQuestion(
  index: number,
  total: number,
  blockSize: number = NBME_DEFAULT_BLOCK_SIZE,
): NbmeBlock | null {
  const blocks = planNbmeBlocks(total, blockSize);
  return blocks.find((block) => index >= block.first && index <= block.last) ?? null;
}

/** Whether the last question of a block has been reached, i.e. the point where
 *  the block is ready to submit. */
export function isBlockComplete(block: NbmeBlock, answered: number): boolean {
  return answered >= block.count;
}

/**
 * Whether an explanation may be shown for a question.
 *
 * In NBME mode: only after the block it belongs to has been submitted. Outside
 * NBME mode the caller does not ask this function.
 */
export function canRevealAnswer(input: { blockSubmitted: boolean }): boolean {
  return input.blockSubmitted === true;
}

/**
 * The block to open after a submission: the next one, or null at the end of the
 * set. Review stays on the block just submitted, so this is only the forward
 * move.
 */
export function nextBlock(blocks: NbmeBlock[], current: number): NbmeBlock | null {
  return blocks.find((block) => block.index === current + 1) ?? null;
}
