/**
 * Review weights: a folder's weight, and an exam's weight over it.
 *
 * The weight itself stays where it has always been: `reviewWeight` at the top
 * level of a pack's own data file, copied into the manifest by the generators
 * and read by the Review tab. Nothing here moves that, and nothing here adds a
 * second channel that could go stale against the content it describes.
 *
 * What this adds is the act of setting it for a whole subject at once, which is
 * the only granularity an admin can actually reason about: nothing distinguishes
 * mock 01 of a subject from mock 05 of the same subject, and a subject's
 * importance is a fact about the subject. The per-file field remains the escape
 * hatch for the pack that should differ.
 *
 * Two rules the callers depend on:
 *  - Nothing is applied on its own. There is no default weight, no inference
 *    from how often a subject repeats, and no migration: a pack with no
 *    `reviewWeight` keeps having none until an admin picks a number for it.
 *  - Choosing "off" removes the field rather than writing a zero, so an
 *    unweighted file carries no trace of the feature.
 */

export interface ReviewWeightPreset {
  id: string;
  /** i18n key for the label shown next to the number. */
  labelKey: string;
  /** The weight this preset writes. 0 means "remove the field". */
  weight: number;
}

/**
 * The presets are the subject repetition rates measured in the December 1
 * content analysis - Family Medicine ~15%, EBM ~40%, Ophthalmology ~72%,
 * ENT ~80% - rounded to the numbers an admin can read off the screen. They are
 * observed proportions of a real exam, not invented dial positions, which is
 * why the labels name how often a subject comes up rather than "low" and
 * "high".
 */
export const REVIEW_WEIGHT_PRESETS: readonly ReviewWeightPreset[] = [
  { id: "off", labelKey: "admin.content.weights.preset.off", weight: 0 },
  { id: "rare", labelKey: "admin.content.weights.preset.rare", weight: 15 },
  { id: "occasional", labelKey: "admin.content.weights.preset.occasional", weight: 40 },
  { id: "frequent", labelKey: "admin.content.weights.preset.frequent", weight: 72 },
  { id: "everySitting", labelKey: "admin.content.weights.preset.everySitting", weight: 80 },
];

export const REVIEW_WEIGHT_MAX = 100;

/** Clamp a hand-typed weight; anything not a finite number is 0 (off). */
export function clampReviewWeight(value: unknown): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(REVIEW_WEIGHT_MAX, n);
}

export interface WeightablePack {
  uid: string;
  title: string;
  /** Path from the category root, with trailing slash. */
  path: string;
  reviewWeight?: number;
}

/**
 * One folder's weight, as the control reads it.
 *
 * A folder is not an object in the content tree - a node's title is its
 * directory name - so this is the shape the control builds from the tree it is
 * already showing, not a second registry of folders. `folder` is that path.
 */
export interface FolderWeights {
  /** The folder's path in the content tree. */
  folder: string;
  packs: WeightablePack[];
  /** Distinct weights in use across the folder, ascending. Empty = all off. */
  currentWeights: number[];
  /** True when the folder's packs do not all agree, so a bulk apply changes some. */
  mixed: boolean;
}

export interface WeightChange {
  uid: string;
  path: string;
  title: string;
  from: number;
  to: number;
}

/**
 * The writes a bulk apply would make. Returned rather than performed, so the
 * caller can show the count and the admin can see what is about to change
 * before anything is saved - and so a test can assert the plan without a
 * filesystem.
 */
export function planFolderWeight(folder: FolderWeights, weight: number): WeightChange[] {
  const to = clampReviewWeight(weight);
  return folder.packs
    .map((pack) => ({ uid: pack.uid, path: pack.path, title: pack.title, from: clampReviewWeight(pack.reviewWeight), to }))
    .filter((change) => change.from !== change.to);
}

/**
 * Apply a weight to a pack's parsed JSON, the same way the editor's per-file
 * control does: above 0 writes the number, 0 deletes the key so an unweighted
 * file carries no trace.
 */
export function withReviewWeight<T extends Record<string, unknown>>(data: T, weight: number): T {
  const next: Record<string, unknown> = { ...data };
  const value = clampReviewWeight(weight);
  if (value > 0) next.reviewWeight = value;
  else delete next.reviewWeight;
  return next as T;
}

/**
 * How a folder's weight and an exam's weight combine.
 *
 * THE EXAM OVERRIDES THE FOLDER; it does not add to it. Two reasons, both of
 * which an admin can predict without trying it:
 *  - Adding makes the number depend on two values at once, so "what will this
 *    exam score" stops being answerable by reading one row, and a folder at 80
 *    plus an exam at 80 leaves the 0-100 range the rest of the app assumes.
 *  - The folder is a statement about everything inside it; an exam that carries
 *    its own number is a deliberate exception to that statement, and an
 *    exception that only nudges the total is not an exception.
 *
 * An exam with no weight of its own inherits the folder's, because that is what
 * the folder's number means. Only when neither is set is the answer zero, and
 * zero is what keeps a file out of the weighted tier.
 */
export function resolveReviewWeight(examWeight: unknown, folderWeight: unknown): number {
  const exam = clampReviewWeight(examWeight);
  if (exam > 0) return exam;
  return clampReviewWeight(folderWeight);
}
