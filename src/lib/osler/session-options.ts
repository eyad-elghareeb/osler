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
  questionType?: "all" | "mcq" | "written";
  difficulty?: "all" | "easy" | "medium" | "hard";
}
