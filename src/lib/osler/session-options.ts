export type SessionMode = "tutor" | "timed";
export type SessionStrategy = "single" | "split";
export type SessionOrder = "sequential" | "random";

export interface SessionStartOptions {
  mode: SessionMode;
  strategy: SessionStrategy;
  questionCount: number;
  order: SessionOrder;
  timerMinutes?: number;
  onlyMode?: import("./qbank-pool").OnlyMode;
  progressResolution?: import("./types").ProgressResolution;
  chapters?: string[];
  questionType?: "all" | "mcq" | "written";
  difficulty?: "all" | "easy" | "medium" | "hard";
  /** Launch as an auto-block run: block 1 now, the summary offers the next block. */
  autoBlocks?: boolean;
}

/** Lives on SessionData while an auto-block session is in progress. */
export interface AutoBlockRun {
  chapterIds: string[];
  titles: string[];
  /** Zero-based index of the block the current session covers. */
  index: number;
  mode: SessionMode;
  order: SessionOrder;
  onlyMode?: import("./qbank-pool").OnlyMode;
  /** Progress resolution replayed for every block in the run (accumulate keeps ever-wrong questions). */
  progressResolution?: import("./types").ProgressResolution;
  questionType?: "all" | "mcq" | "written";
  difficulty?: "all" | "easy" | "medium" | "hard";
  /** Custom runs only: per-session timer. Chapter runs leave it unset so the
   *  next block recomputes the default (question-count minutes). */
  timerMinutes?: number;
  /**
   * Custom multi-pack run (Create tab auto-split): the filtered pool was
   * split into explicit per-session blocks instead of the pack's own
   * chapters. Keys are composite `<sourceUid>|<qid>` — bare ids collide
   * across packs (every pack numbers its questions q1, q2, …). When
   * present, chapterIds stays empty and startNextAutoBlock rebuilds each
   * block from these sources instead of a single activeItem.
   */
  customBlockKeys?: string[][];
  customSourceUids?: string[];
  customTags?: string[];
}

/** Total blocks in a run — chapter runs use chapterIds, custom runs use customBlockKeys. */
export function autoBlockCount(run: AutoBlockRun): number {
  return run.customBlockKeys?.length ?? run.chapterIds.length;
}
