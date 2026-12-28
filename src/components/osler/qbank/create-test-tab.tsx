"use client";

import * as React from "react";
import { AnimatePresence, m as Motion, useReducedMotion } from "framer-motion";
import { MOTION_DURATION, MOTION_SPRING } from "@/lib/osler/motion";
import { Minus, Flag, X, Clock, RotateCcw, Plus, ListChecks, Timer as TimerIcon, Sparkles, FileText, Folder, Layers, ArrowUpDown, Tag } from "lucide-react";
import { ENGINE_META } from "@/lib/osler/content";
import { buildQuestionPool, filterPoolByTags, filterPoolByProgress, filterPoolByChapters, filterPoolByQuestionType, filterPoolByDifficulty, getChapters, isProgressFilterActive, pickQuestions, poolFamilyForEngine, poolHasSolvedQuestions, sharedPoolFamily, canPoolTogether, toggleProgressFilter, type ChapterSummary, type PoolQuestion, type OnlyMode, type OrderMode, type ProgressResolution } from "@/lib/osler/qbank-pool";
import type { AnyContent, EngineType, ContentTreeNode } from "@/lib/osler/types";
import { quizSettings, type WrittenDraft } from "@/lib/osler/storage";
import { cn } from "@/lib/utils";
import { toast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { haptic } from "@/lib/osler/native";
import { useI18n } from "@/components/osler/i18n-provider";
import { SectionHeading, HubSkeleton, OslerCard, SelectableCard, Pill, SegmentedControl } from "@/components/osler/ui-primitives";
import { ContentFolderBrowser } from "@/components/osler/content-folder-browser";
import { Checkbox } from "@/components/ui/checkbox";

import { TestMode, PackEntry, findNodeByUid, Lightbulb, SummaryRow, countQuestions } from "./shared";
import { IdBuilder } from "./id-builder";
import { D1CustomBuilder, type D1CustomSummary, type D1PoolFetcher } from "./d1-custom-builder";
import type { AutoBlockRun } from "@/lib/osler/session-options";
import { Switch } from "@/components/ui/switch";

/** The engine families QBank owns — the source browser only offers these. */
const QBANK_LEAF_TYPES = ["quiz", "bank", "written", "mixed"] as const;

export function CreateTestTab({
  data,
  onLoadPack,
  testMode,
  onTestModeChange,
  onOpenPack,
  onSetQuestionLimit,
  initialSourceUid,
  onConsumeInitialSource,
  initialBankId,
  onConsumeInitialBank,
  onStartCustomSession,
}: {
  data: { items: PackEntry[]; trees: Record<string, ContentTreeNode[]> } | null;
  onLoadPack: (node: ContentTreeNode) => Promise<AnyContent | null>;
  testMode: TestMode;
  onTestModeChange: (m: TestMode) => void;
  onOpenPack?: (item: ContentTreeNode) => void;
  onSetQuestionLimit?: (n: number) => void;
  /** P2-2: uid of a pack picked in Content tab — pre-check it in the source picker. */
  initialSourceUid?: string | null;
  /** Called once the pre-selection has been consumed (so a remount doesn't re-apply it). */
  onConsumeInitialSource?: () => void;
  /** Id of a question bank tapped in the Content tab — pre-tick it here. */
  initialBankId?: string | null;
  onConsumeInitialBank?: () => void;
  /** P2-4: start a custom multi-pack session from a built question pool. */
  onStartCustomSession?: (
    pool: PoolQuestion[],
    meta: {
      title: string;
      engine: EngineType;
      mode?: TestMode;
      timerMinutes?: number;
      tagsFilter?: string[];
      onlyMode?: OnlyMode;
      progressResolution?: ProgressResolution;
      autoBlocks?: AutoBlockRun;
      savedDrafts?: Record<string, WrittenDraft>;
      savedRubricState?: Record<string, boolean[]>;
    }
  ) => void;
}) {
  const { t } = useI18n();
  const reduceMotion = useReducedMotion() ?? false;
  const sourceTransition = reduceMotion
    ? { duration: MOTION_DURATION.fast }
    : MOTION_SPRING.snappy;
  // Source picker state — list of selected pack uids (any folder; the
  // qbank families quiz/bank/written/mixed combine freely in one session).
  const [selectedSourceUids, setSelectedSourceUids] = React.useState<string[]>([]);
  // Tag filter operates on question-level tags (P2-3).
  const [selectedTags, setSelectedTags] = React.useState<string[]>([]);
  // Tag row containment: capped height, vertical scroll, fade only where there
  // is more to see. data-scrollable is the handle a flow can target without
  // walking the DOM.
  const tagScrollRef = React.useRef<HTMLDivElement | null>(null);
  const [tagFade, setTagFade] = React.useState("");
  const updateTagFade = React.useCallback(() => {
    const el = tagScrollRef.current;
    if (!el) return;
    const scrollable = el.scrollHeight > el.clientHeight + 2;
    const atTop = el.scrollTop <= 2;
    const atEnd = el.scrollTop + el.clientHeight >= el.scrollHeight - 2;
    const cls = !scrollable
      ? ""
      : [atTop ? "" : "osler-tag-scroll--fade-top", atEnd ? "" : "osler-tag-scroll--fade-bottom"]
          .filter(Boolean)
          .join(" ");
    el.dataset.scrollable = scrollable ? "true" : "false";
    setTagFade((prev) => (prev === cls ? prev : cls));
  }, []);
  // Progress filters are combined as a union; "all" clears the selection.
  // Default to "all" so finished packs can always start a new cycle — a
  // "new only" default filters to zero matches after the first full pass and
  // leaves the Start button disabled with no obvious way back.
  const [onlyMode, setOnlyMode] = React.useState<OnlyMode>("all");
  // Order: sequential | random.
  const [order, setOrder] = React.useState<OrderMode>("sequential");
  // Stepper value (P4-1).
  const [countInput, setCountInput] = React.useState("20");
  const [timerMinutes, setTimerMinutes] = React.useState("20");
  const timerEditedRef = React.useRef(false);
  // Tree search (mirrors the Content tab pattern).
  // Chapter filter — populated when selected sources have chapters defined.
  const [selectedChapterIds, setSelectedChapterIds] = React.useState<string[]>([]);
  // Question type filter for mixed/chapterized packs.
  const [questionType, setQuestionType] = React.useState<"all" | "mcq" | "written">("all");
  // Difficulty filter.
  const [difficulty, setDifficulty] = React.useState<"all" | "easy" | "medium" | "hard">("all");
  // D1 banks are sources like packs: their selection feeds the same
  // summary, count, order, mode and Start button below.
  const [d1Summary, setD1Summary] = React.useState<D1CustomSummary>({ bankCount: 0, bankNames: [], available: 0, ready: false });
  const d1FetchRef = React.useRef<D1PoolFetcher | null>(null);
  const [starting, setStarting] = React.useState(false);
  const handleD1Selection = React.useCallback((summary: D1CustomSummary, fetchPool: D1PoolFetcher | null) => {
    d1FetchRef.current = fetchPool;
    setD1Summary((prev) =>
      prev.bankCount === summary.bankCount && prev.available === summary.available && prev.ready === summary.ready && prev.bankNames.join("\0") === summary.bankNames.join("\0")
        ? prev
        : summary,
    );
  }, []);
  // Auto sessions (armed toggle, mirrors the launch dialog's Auto): when on,
  // Start splits the filtered pool into back-to-back blocks of `countInput`
  // questions — session-by-session, no repeats — instead of one session.
  const [autoSplit, setAutoSplit] = React.useState(false);
  // Progress resolution (override | accumulate) — default hydrated from the
  // user's quiz settings; relevant whenever a wrong/flagged filter is active.
  const [progressResolution, setProgressResolution] = React.useState<ProgressResolution>(
    quizSettings.getSync().progressResolution ?? "override"
  );
  // uid → {node, content} map for O(1) lookup.
  const entryByUid = React.useMemo(() => {
    const map = new Map<string, PackEntry>();
    if (!data) return map;
    for (const entry of data.items) map.set(entry.node.uid, entry);
    return map;
  }, [data]);

  // The qbank tree — all packs share one folder, types are in the JSON.
  // All qbank engine types (quiz/bank/written) share the same tree, so
  // we only read one key to avoid duplicating content.
  const qbankTree = React.useMemo(() => {
    if (!data) return [] as ContentTreeNode[];
    return data.trees.quiz ?? data.trees.bank ?? data.trees.written ?? [];
  }, [data]);

  /**
   * Recursively filter the tree by a search substring AND by
   * enabled engine family (so we don't show flashcard/osce leaves QBank
   * doesn't own).
   */
  const filteredTree = React.useMemo(() => {
    if (!qbankTree.length) return [] as ContentTreeNode[];
    const qbankEngineTypes = new Set(["quiz", "bank", "written", "mixed"]);
    function walk(list: ContentTreeNode[]): ContentTreeNode[] {
      const out: ContentTreeNode[] = [];
      for (const node of list) {
        if (!qbankEngineTypes.has(node.type)) continue;
        if (node.items.length === 0) {
          out.push(node);
        } else {
          const children = walk(node.items);
          if (children.length > 0) {
            out.push({ ...node, items: children });
          }
        }
      }
      return out;
    }
    return walk(qbankTree);
  }, [qbankTree]);

  // P2-2: when `initialSourceUid` changes, pre-check that source and load
  // it. Consume the prop so a remount doesn't re-trigger.
  //
  // `qbankTree` comes from an async fetch (HomeView's `data` state) and is
  // empty on first mount — which is exactly when this fires, since "More
  // options" on the launch dialog is usually clicked before that fetch
  // resolves. We must NOT consume `initialSourceUid` (or mark it selected)
  // until the node is actually found: consuming it early means the source
  // never gets checked/loaded, and once the tree finishes loading there's
  // no `initialSourceUid` left to retry with — the pre-selection is
  // silently dropped. Instead, bail out and let the effect re-run (via the
  // `qbankTree` dependency) once the tree has loaded far enough to contain
  // this node.
  //
  // The SCROLL and the consume belong to the shared browser, which opens the
  // folders that hold the pack and scrolls it into view — the old inline
  // picker could only scroll the root view, so a nested pack was never
  // actually revealed.
  React.useEffect(() => {
    if (!initialSourceUid) return;
    const node = findNodeByUid(qbankTree, initialSourceUid);
    if (!node) return; // tree not loaded yet — retry on the next qbankTree update
    setSelectedSourceUids((prev) =>
      prev.includes(initialSourceUid) ? prev : [...prev, initialSourceUid],
    );
    void onLoadPack(node);
  }, [initialSourceUid, onLoadPack, qbankTree]);

  // Selected pack entries (resolved from uids).
  const selectedEntries = React.useMemo(
    () =>
      selectedSourceUids
        .map((uid) => entryByUid.get(uid))
        .filter((e): e is PackEntry => !!e && !!e.content),
    [selectedSourceUids, entryByUid],
  );

  // Engine types currently selected — used to check pool compatibility
  // (quiz/bank/written/mixed combine freely; other families are excluded).
  const selectedEngineTypes = React.useMemo(
    () => Array.from(new Set(selectedEntries.map((e) => e.node.type as EngineType))),
    [selectedEntries],
  );

  // The shared pool family — "mcq" (quiz/bank only), "written" (written
  // only), "mixed" (mixed only), or null (no selection yet, or a
  // cross-family selection). The session engine itself is derived from the
  // final pool's composition in handleCreateTest.
  const sharedFamily = React.useMemo(
    () => sharedPoolFamily(selectedEngineTypes),
    [selectedEngineTypes],
  );

  // Build the merged question pool from selected sources (question-level stamped).
  const mergedPool = React.useMemo(
    () => buildQuestionPool(selectedEntries),
    [selectedEntries],
  );

  // Available chapters across selected sources (populated when chapters are defined).
  const availableChapters = React.useMemo(() => {
    const chapters: ChapterSummary[] = [];
    for (const entry of selectedEntries) {
      if (!entry.content) continue;
      const chs = getChapters(entry.content);
      for (const ch of chs) {
        if (!chapters.find((c) => c.id === ch.id)) chapters.push(ch);
      }
    }
    return chapters;
  }, [selectedEntries]);
  const showChapterFilter = selectedSourceUids.length <= 1 && availableChapters.length > 0;

  React.useEffect(() => {
    if (selectedSourceUids.length > 1 && selectedChapterIds.length > 0) {
      setSelectedChapterIds([]);
    }
  }, [selectedSourceUids.length, selectedChapterIds.length]);

  // Prune selectedChapterIds when source selection changes.
  React.useEffect(() => {
    if (selectedChapterIds.length === 0) return;
    const available = new Set(availableChapters.map((c) => c.id));
    const next = selectedChapterIds.filter((id) => available.has(id));
    if (next.length !== selectedChapterIds.length) setSelectedChapterIds(next);
  }, [availableChapters, selectedChapterIds]);

  // Available question-level tags across the selected sources only (P2-3).
  // Recomputed when selection changes.
  const availableTags = React.useMemo(() => {
    const set = new Set<string>();
    for (const q of mergedPool) {
      if (q.tags) for (const tag of q.tags) set.add(tag);
    }
    return Array.from(set).sort();
  }, [mergedPool]);

  // Prune selectedTags if they're no longer in the available set (e.g. user
  // removed the only source that had a given tag).
  React.useEffect(() => {
    if (selectedTags.length === 0) return;
    const available = new Set(availableTags);
    const next = selectedTags.filter((t) => available.has(t));
    if (next.length !== selectedTags.length) setSelectedTags(next);
  }, [availableTags, selectedTags]);

  // Keep the pre-progress pool to distinguish an empty progress selection
  // from other filters that have no matching questions.
  const poolBeforeProgress = React.useMemo(() => {
    let pool = filterPoolByTags(mergedPool, selectedTags);
    if (selectedSourceUids.length <= 1 && selectedChapterIds.length > 0) {
      pool = filterPoolByChapters(pool, selectedChapterIds);
    }
    if (questionType !== "all") pool = filterPoolByQuestionType(pool, questionType);
    if (difficulty !== "all") pool = filterPoolByDifficulty(pool, difficulty);
    return pool;
  }, [mergedPool, selectedTags, selectedChapterIds, selectedSourceUids.length, questionType, difficulty]);

  const filteredPool = React.useMemo(() => (
    filterPoolByProgress(poolBeforeProgress, onlyMode, undefined, progressResolution)
  ), [poolBeforeProgress, onlyMode, progressResolution]);

  // Show the wrong/flagged resolution picker whenever the selection includes
  // previously-solved questions — re-attempts land in those pools regardless
  // of which progress filter picked the session.
  const poolHasSolved = React.useMemo(
    () => poolHasSolvedQuestions(poolBeforeProgress),
    [poolBeforeProgress],
  );

  const progressEmptied = poolBeforeProgress.length > 0 && filteredPool.length === 0;

  const packAvailable = filteredPool.length;
  const totalAvailable = packAvailable + d1Summary.available;
  const sourceCount = selectedEntries.length + d1Summary.bankCount;
  const desiredCount = Math.max(1, Math.min(parseInt(countInput) || 1, Math.max(1, totalAvailable)));
  React.useEffect(() => {
    if (!timerEditedRef.current) setTimerMinutes(String(desiredCount));
  }, [desiredCount]);
  // Auto sessions: with the toggle armed, the count stepper is the
  // per-session size and the pool becomes that many back-to-back blocks.
  const sessionSize = desiredCount;
  const plannedSessions = packAvailable > 0 ? Math.ceil(packAvailable / sessionSize) : 0;
  // Clamp the stepper value if it overshoots the new pool size.
  React.useEffect(() => {
    const parsed = parseInt(countInput) || 0;
    if (parsed > totalAvailable && totalAvailable > 0) {
      setCountInput(String(totalAvailable));
    }
  }, [totalAvailable, countInput]);

  // Toggle a leaf source on/off, allowing mcq+written mixing.
  const toggleSource = React.useCallback(
    async (uid: string) => {
      const entry = entryByUid.get(uid);
      if (!entry) return;
      if (!entry.content && !await onLoadPack(entry.node)) return;
      const engine = entry.node.type as EngineType;
      const newFamily = poolFamilyForEngine(engine);
      if (!newFamily) return;
      const isSelected = selectedSourceUids.includes(uid);
      if (!isSelected && selectedSourceUids.length > 0) {
        const existingEngines = selectedSourceUids
          .map((sourceUid) => entryByUid.get(sourceUid)?.node.type as EngineType)
          .filter(Boolean);
        if (!canPoolTogether([...existingEngines, engine])) return;
        setSelectedChapterIds([]);
      }

      haptic("selection");
      setSelectedSourceUids((prev) => {
        if (prev.includes(uid)) {
          return prev.filter((x) => x !== uid);
        }
        // Adding — check compatibility with the existing selection.
        if (prev.length > 0) {
          const existingEngines = prev
            .map((u) => entryByUid.get(u)?.node.type as EngineType)
            .filter(Boolean);
          const candidateEngines = [...existingEngines, engine];
          if (!canPoolTogether(candidateEngines)) {
            return prev;
          }
        }
        return [...prev, uid];
      });
    },
    [entryByUid, onLoadPack, selectedSourceUids],
  );

  // Folder-scoped bulk selection, mirroring the admin export picker. The
  // browser resolves the currently visible folder's descendant uids; content
  // is loaded once per new uid and the ordered selection is updated in one
  // pass so a folder tap can never add the same pack twice.
  const toggleAllSources = React.useCallback(
    async (uids: string[], select: boolean) => {
      if (!select) {
        setSelectedSourceUids((prev) => prev.filter((uid) => !uids.includes(uid)));
        setSelectedChapterIds([]);
        return;
      }
      const loaded: string[] = [];
      for (const uid of uids) {
        if (selectedSourceUids.includes(uid)) continue;
        const entry = entryByUid.get(uid);
        if (!entry) continue;
        if (!entry.content && !await onLoadPack(entry.node)) continue;
        loaded.push(uid);
      }
      if (loaded.length === 0) return;
      setSelectedSourceUids((prev) => [...prev, ...loaded.filter((uid) => !prev.includes(uid))]);
      setSelectedChapterIds([]);
    },
    [entryByUid, onLoadPack, selectedSourceUids],
  );

  // Build & start a custom session.
  const handleCreateTest = async () => {
    if (!onStartCustomSession) {
      // Fallback for legacy single-pack path (no callback wired up).
      onSetQuestionLimit?.(desiredCount);
      const first = selectedEntries[0];
      if (first) onOpenPack?.(first.node);
      return;
    }
    if (sourceCount === 0 || totalAvailable === 0) return;
    if (d1Summary.bankCount > 0 && !d1FetchRef.current) return;
    const workingPool = filteredPool;
    const effectiveCount = Math.max(1, Math.min(parseInt(countInput) || totalAvailable, totalAvailable));
    const title =
      sourceCount === 1
        ? (selectedEntries[0]?.node.title ?? d1Summary.bankNames[0] ?? t("qbank.create.sources"))
        : `${sourceCount} ${t("qbank.create.sources")}`;
    const timerFor = () => (testMode === "timed" ? Math.max(1, Math.min(720, parseInt(timerMinutes, 10) || effectiveCount)) : undefined);

    // Auto sessions (armed): split the whole filtered pool into back-to-back
    // blocks of `effectiveCount` questions (order applied first), start block
    // 1 now, and hand the run plan to the session so the results screen
    // chains the next block exactly like the packaged chapters Auto run.
    // The chosen progress setting has to survive this session or the next
    // test silently reverts. A rejected write is reported, not swallowed.
    quizSettings.save({ progressResolution }).catch((err: unknown) => {
      toast({
        title: t("qbank.create.settingsSaveFailed"),
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    });
    if (autoSplit && d1Summary.bankCount === 0 && workingPool.length > effectiveCount) {
      const ordered = pickQuestions(workingPool, workingPool.length, order);
      const blockPools: PoolQuestion[][] = [];
      for (let i = 0; i < ordered.length; i += effectiveCount) {
        blockPools.push(ordered.slice(i, i + effectiveCount));
      }
      const first = blockPools[0];
      const poolHasMcq = first.some((q) => q.correct >= 0 || q.d1BankId);
      const poolHasWritten = first.some((q) => q.correct < 0 && !q.d1BankId);
      const engine: EngineType = poolHasMcq && poolHasWritten
        ? "mixed"
        : sharedFamily === "written" ? "written" : (selectedEntries[0]?.node.type as EngineType) ?? (d1Summary.bankCount > 0 ? "bank" : "quiz");
      const run: AutoBlockRun = {
        chapterIds: [],
        titles: blockPools.map((_, i) => t("qbank.create.autoBlockTitle", { n: i + 1 })),
        index: 0,
        mode: testMode,
        order,
        onlyMode,
        progressResolution,
        questionType,
        difficulty,
        timerMinutes: timerFor(),
        // Composite `<sourceUid>|<qid>` keys — bare ids collide across packs
        // (every pack numbers its questions q1, q2, …), and the rebuild in
        // startNextAutoBlock selects blocks by these exact keys.
        customBlockKeys: blockPools.map((block) => block.map((q) => `${q.sourceUid}|${q.id ?? ""}`)),
        customSourceUids: selectedSourceUids,
        customTags: selectedTags.length > 0 ? selectedTags : undefined,
      };
      onStartCustomSession(first, {
        title,
        engine,
        mode: testMode,
        timerMinutes: timerFor(),
        tagsFilter: selectedTags,
        onlyMode,
        progressResolution,
        autoBlocks: run,
      });
      return;
    }

    // One test from every selected source: split the count across packs
    // and D1 banks in proportion to what each side has available.
    let d1Pool: PoolQuestion[] = [];
    if (d1Summary.bankCount > 0 && d1FetchRef.current) {
      const d1Share = workingPool.length === 0
        ? effectiveCount
        : Math.max(1, Math.min(effectiveCount - 1, Math.round((effectiveCount * d1Summary.available) / totalAvailable)));
      setStarting(true);
      try {
        d1Pool = await d1FetchRef.current(d1Share, order, testMode === "tutor" ? "tutor" : "exam");
      } catch {
        toast({ title: t("qbank.banks.runnerFailed"), description: t("qbank.banks.loadFailedBody"), variant: "destructive" });
        return;
      } finally {
        setStarting(false);
      }
      if (d1Pool.length === 0 && workingPool.length === 0) {
        toast({ title: t("qbank.create.filterEmptyTitle"), description: t("qbank.create.filterEmptyDesc") });
        return;
      }
    }
    const packPool = pickQuestions(workingPool, Math.max(0, effectiveCount - d1Pool.length), order);
    const finalPool: PoolQuestion[] = [];
    for (let i = 0; i < Math.max(packPool.length, d1Pool.length); i++) {
      if (packPool[i]) finalPool.push(packPool[i]);
      if (d1Pool[i]) finalPool.push(d1Pool[i]);
    }
    if (order === "random") {
      for (let i = finalPool.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [finalPool[i], finalPool[j]] = [finalPool[j], finalPool[i]];
      }
    }
    if (finalPool.length === 0) return;
    // The session's engine — derived from the final pool's composition so
    // mixed packs (and any mcq+written combination) land on "mixed".
    // Per-question rendering is driven by qIsMCQ (correct >= 0).
    const poolHasMcq = finalPool.some((q) => q.correct >= 0 || q.d1BankId);
    const poolHasWritten = finalPool.some((q) => q.correct < 0 && !q.d1BankId);
    const engine: EngineType = poolHasMcq && poolHasWritten
      ? "mixed"
      : sharedFamily === "written" ? "written" : (selectedEntries[0]?.node.type as EngineType) ?? (d1Summary.bankCount > 0 ? "bank" : "quiz");
    onStartCustomSession(finalPool, {
      title,
      engine,
      mode: testMode,
      timerMinutes: timerFor(),
      tagsFilter: selectedTags,
      onlyMode,
      progressResolution,
    });
  };

  if (!data) {
    return (
      <HubSkeleton statCount={0} cardCount={4} />
    );
  }

  // Step numbers follow the sections actually on screen: Tags and Chapters
  // are conditional, so a fixed number would skip (1, 2, 4) before a source
  // is picked.
  const onlyStep = availableTags.length > 0 ? 4 : 3;
  const chaptersStep = onlyStep + 1;
  const typeStep = chaptersStep + (showChapterFilter ? 1 : 0);
  const countStep = typeStep + 1;

  return (
    <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 lg:gap-6">
      {/* Builder column */}
      <div className="lg:col-span-2 space-y-4 sm:space-y-5">
        {/* Source packs — flashcard-style deck browser with folder hierarchy */}
        <OslerCard>
          <SectionHeading
            number={1}
            icon={Folder}
            description={t("qbank.create.sourceHint")}
          >
            {t("qbank.create.sources")}
          </SectionHeading>
          <Motion.div layout={!reduceMotion} transition={sourceTransition} className="mt-4 space-y-3">
            {/* Folder hierarchy browser — shared with the admin export so both
                surfaces navigate the content tree the same way. */}
            <ContentFolderBrowser
              tree={filteredTree}
              selected={selectedSourceUids}
              onToggle={toggleSource}
              onToggleAll={toggleAllSources}
              leafTypes={QBANK_LEAF_TYPES}
              questionCount={(node) => {
                const entry = entryByUid.get(node.uid);
                return entry?.content ? countQuestions(entry.content) : node.questionCount ?? 0;
              }}
              revealUid={initialSourceUid}
              onRevealHandled={onConsumeInitialSource}
              labels={{
                back: t("qbank.home.allPacks"),
                empty: t("qbank.home.noItems"),
                folderCount: (n) => (n === 1 ? t("qbank.home.packsCountOne") : t("qbank.home.packsCount", { n })),
                questionCount: (n) => (n === 1 ? t("qbank.home.questionsOne") : t("qbank.home.questions", { n })),
                selectAll: t("qbank.home.selectAll"),
                clearAll: t("qbank.create.clearSelection"),
              }}
            />

            {selectedEntries.length > 0 && (
              <Motion.div layout={!reduceMotion} transition={sourceTransition} className="flex flex-wrap gap-1.5">
                <AnimatePresence initial={false}>
                  {selectedEntries.map(({ node }) => (
                    <Motion.span
                      key={node.uid}
                      layout={!reduceMotion}
                      initial={{ opacity: 0, scale: reduceMotion ? 1 : 0.96 }}
                      animate={{ opacity: 1, scale: 1 }}
                      exit={{ opacity: 0, scale: reduceMotion ? 1 : 0.96 }}
                      transition={sourceTransition}
                      className="inline-flex items-center gap-1.5 px-2 py-1 rounded-full bg-primary/10 text-primary-bright text-xs font-medium"
                    >
                      {node.title}
                      <button
                        onClick={() => toggleSource(node.uid)}
                        className="hover:bg-primary/20 rounded-full size-4 flex items-center justify-center"
                        aria-label={t("common.remove")}
                      >
                        <X className="size-3" />
                      </button>
                    </Motion.span>
                  ))}
                </AnimatePresence>
              </Motion.div>
            )}
          </Motion.div>

          {/* D1 banks are sources in this same card: topic selector instead
              of a pack tree, server-graded in the normal quiz view, and
              counted by the shared summary / Start on the right. */}
          <D1CustomBuilder
            difficulty={difficulty}
            onSelectionChange={handleD1Selection}
            initialBankId={initialBankId}
            onConsumeInitialBank={onConsumeInitialBank}
          />
        </OslerCard>

        {/* Test Mode */}
        <OslerCard data-walkthrough="qbank-create-mode">
          <SectionHeading
            number={2}
            icon={TimerIcon}
          >
            {t("qbank.home.testMode")}
          </SectionHeading>
          <div className="grid grid-cols-2 gap-2 mt-3">
            <SelectableCard
              active={testMode === "timed"}
              onClick={() => { haptic("selection"); onTestModeChange("timed"); }}
              icon={TimerIcon}
              label={t("qbank.home.timed")}
              description={t("qbank.home.timedDesc")}
            />
            <SelectableCard
              active={testMode === "tutor"}
              onClick={() => { haptic("selection"); onTestModeChange("tutor"); }}
              icon={Sparkles}
              label={t("qbank.home.tutor")}
              description={t("qbank.home.tutorDesc")}
            />
          </div>
        </OslerCard>

        {/* Build a test from a pasted list of question IDs. Same session
            callback as the source picker, so mode/timer/engine rules stay in
            one place; the ID format and the lookup live behind
            lib/osler/question-refs and question-ref-index. */}
        <IdBuilder
          tree={filteredTree}
          onLoadPack={onLoadPack}
          testMode={testMode}
          timerMinutes={testMode === "timed" ? Math.max(1, Math.min(720, parseInt(timerMinutes, 10) || desiredCount)) : undefined}
          order={order}
          onStartCustomSession={onStartCustomSession}
        />

        {/* Tag filter (P2-3) — question-level tags from selected sources */}
        {availableTags.length > 0 && (
          <OslerCard>
            <SectionHeading number={3} icon={Tag} description={t("qbank.home.tagsTopics")}>
              {t("qbank.create.tagQuestionLevel")}
            </SectionHeading>
            {/* Capped at about three rows and scrolled, not grown. A pack can
                carry hundreds of tags and this block used to push the rest of
                the tab off the bottom of the screen. The cap is harmless for a
                short list - a dozen chips never reach it, so nothing scrolls
                and no fade is shown - and the fade only appears while there is
                more to scroll, in the direction there is more.
                The mask is the affordance, not a shadow: a shadow inside a
                scrolling box travels with the content and disappears exactly
                at the bottom, which is when it is least needed. Same treatment
                as the page's scroll edge (globals.css, .osler-page--fade-*). */}
            <div
              ref={tagScrollRef}
              data-slot="custom-tags"
              data-scrollable="false"
              onScroll={updateTagFade}
              className={cn("mt-4 flex flex-wrap gap-2 osler-tag-scroll", tagFade)}
            >
              {availableTags.map((tag) => (
                <Pill
                  key={tag}
                  active={selectedTags.includes(tag)}
                  onClick={() =>
                    setSelectedTags((prev) =>
                      prev.includes(tag) ? prev.filter((x) => x !== tag) : [...prev, tag],
                    )
                  }
                >
                  {tag}
                </Pill>
              ))}
            </div>
          </OslerCard>
        )}

        {/* Progress-mode filter (P4-2) */}
        <OslerCard>
          <SectionHeading number={onlyStep} icon={Flag} description={t("qbank.tracker.wrongAndFlagged")}>
            {t("qbank.create.onlyMode")}
          </SectionHeading>
          <p className="mt-2 text-xs text-muted-foreground">{t("qbank.create.onlyModeHint")}</p>
          <div className="mt-4 flex flex-wrap gap-2">
            {([
              { id: "all" as const, label: t("qbank.create.onlyAll"), icon: Layers },
              { id: "new" as const, label: t("qbank.create.onlyNew"), icon: FileText },
              { id: "wrong" as const, label: t("qbank.create.onlyWrong"), icon: RotateCcw },
              { id: "flagged" as const, label: t("qbank.create.onlyFlagged"), icon: Flag },
            ]).map((opt) => (
              <Pill
                key={opt.id}
                active={opt.id === "all" ? onlyMode === "all" : isProgressFilterActive(onlyMode, opt.id)}
                icon={opt.icon}
                onClick={() => { haptic("selection"); setOnlyMode(opt.id === "all" ? "all" : toggleProgressFilter(onlyMode, opt.id)); }}
              >
                {opt.label}
              </Pill>
            ))}
          </div>
          {poolHasSolved && (
            <div className="mt-4">
              <p className="text-xs font-medium text-foreground">{t("qbank.progressResolution")}</p>
              <p className="mt-1 text-xs text-muted-foreground">{t("qbank.progressResolutionHint")}</p>
              <div className="mt-2 flex flex-wrap gap-2">
                {([
                  { id: "override" as const, label: t("qbank.progressResolutionOverride") },
                  { id: "accumulate" as const, label: t("qbank.progressResolutionAccumulate") },
                ]).map((opt) => (
                  <Pill
                    key={opt.id}
                    active={progressResolution === opt.id}
                    onClick={() => { haptic("selection"); setProgressResolution(opt.id); }}
                  >
                    {opt.label}
                  </Pill>
                ))}
              </div>
            </div>
          )}
        </OslerCard>

        {/* Chapter filter — only shown when selected sources have chapters */}
        {showChapterFilter && (
          <OslerCard>
            <SectionHeading number={chaptersStep} icon={Layers}
              description={t("qbank.create.chapters")}
              actions={
                <div className="flex items-center gap-1">
                  <Button variant="ghost" size="sm" className="h-6 text-xs px-2"
                    onClick={() => { haptic("selection"); setSelectedChapterIds(availableChapters.map((c) => c.id)); }}
                  >
                    {t("qbank.chapters.selectAll")}
                  </Button>
                  <Button variant="ghost" size="sm" className="h-6 text-xs px-2"
                    onClick={() => { haptic("selection"); setSelectedChapterIds([]); }}
                  >
                    {t("qbank.chapters.clear")}
                  </Button>
                </div>
              }
            >
              {t("qbank.chapters.title")}
            </SectionHeading>
            <div className="mt-3 max-h-56 overflow-y-auto osler-scroll space-y-1">
              {availableChapters.map((ch) => {
                return (
                  <label
                    key={ch.id}
                    className={cn(
                      "flex items-center gap-3 px-3 py-2 rounded-lg cursor-pointer transition-colors",
                      selectedChapterIds.includes(ch.id) ? "bg-primary/8" : "hover:bg-muted/60",
                    )}
                  >
                    <Checkbox aria-label={ch.title}
                      checked={selectedChapterIds.length === 0 || selectedChapterIds.includes(ch.id)}
                      onCheckedChange={() => {
                        haptic("light");
                        setSelectedChapterIds((prev) =>
                          prev.includes(ch.id)
                            ? prev.filter((x) => x !== ch.id)
                            : [...prev, ch.id],
                        );
                      }}
                      className="size-4"
                    />
                    <span className="text-sm flex-1 truncate">{ch.title}</span>
                    <span className="text-2xs text-muted-foreground tabular-nums shrink-0">({ch.count})</span>
                  </label>
                );
              })}
            </div>
          </OslerCard>
        )}

        {/* Question type + difficulty */}
        <OslerCard>
          <SectionHeading number={typeStep} icon={ListChecks}
            description={t("qbank.create.questionType") + " / " + t("qbank.create.difficulty")}
          >
            {t("qbank.create.questionType")}
          </SectionHeading>
          <div className="mt-3 space-y-3">
            <div className="flex flex-wrap gap-2">
              {([
                { id: "all" as const, label: t("qbank.create.questionTypeAll") },
                { id: "mcq" as const, label: t("qbank.create.questionTypeMcq") },
                { id: "written" as const, label: t("qbank.create.questionTypeWritten") },
              ]).map((opt) => (
                <Pill key={opt.id} active={questionType === opt.id}
                  onClick={() => { haptic("selection"); setQuestionType(opt.id); }}
                >
                  {opt.label}
                </Pill>
              ))}
            </div>
            <div className="border-t border-border pt-3">
              <p className="text-xs text-muted-foreground mb-2">{t("qbank.create.difficulty")}</p>
              <div className="flex flex-wrap gap-2">
                {([
                  { id: "all" as const, label: t("qbank.create.difficultyAll") },
                  { id: "easy" as const, label: t("qbank.create.difficultyEasy") },
                  { id: "medium" as const, label: t("qbank.create.difficultyMedium") },
                  { id: "hard" as const, label: t("qbank.create.difficultyHard") },
                ]).map((opt) => (
                  <Pill key={opt.id} active={difficulty === opt.id}
                    onClick={() => { haptic("selection"); setDifficulty(opt.id); }}
                  >
                    {opt.label}
                  </Pill>
                ))}
              </div>
            </div>
          </div>
        </OslerCard>

        {/* Count + order (P4-1) */}
        <OslerCard>
          <SectionHeading number={countStep} icon={ArrowUpDown} description={t("qbank.home.questionOrder")}>
            {t("qbank.create.countStepper")}
          </SectionHeading>
          <div className="mt-3 flex flex-wrap items-center gap-3">
            {/* Quick count presets + "select-all-available" chip */}
            <div className="flex items-center gap-1">
              {[10, 20, 40].filter((n) => n <= totalAvailable).map((n) => (
                <button
                  key={n}
                  onClick={() => { haptic("light"); setCountInput(String(n)); if (!timerEditedRef.current) setTimerMinutes(String(n)); }}
                  className={cn(
                    "px-2.5 py-1 rounded-lg text-xs font-medium border transition-colors",
                    desiredCount === n ? "border-primary bg-primary/10 text-primary-bright" : "border-border bg-card text-muted-foreground hover:border-primary/40 hover:text-foreground",
                  )}
                >
                  {n}
                </button>
              ))}
              {totalAvailable > 0 && (
                <button
                  onClick={() => {
                    haptic("light");
                    setCountInput(String(totalAvailable));
                    if (!timerEditedRef.current) setTimerMinutes(String(totalAvailable));
                  }}
                  className={cn(
                    "px-2.5 py-1 rounded-lg text-xs font-medium border transition-colors",
                    desiredCount === totalAvailable ? "border-primary bg-primary/10 text-primary-bright" : "border-border bg-card text-muted-foreground hover:border-primary/40 hover:text-foreground",
                  )}
                  aria-label={t("qbank.create.countAllLabel")}
                >
                  {t("qbank.create.countAll")}
                </button>
              )}
            </div>
            {/* Stepper */}
            <div className="flex items-center gap-1">
              <button
                onClick={() => {
                  haptic("light");
                  const nextCount = Math.max(1, desiredCount - 5);
                  setCountInput(String(nextCount));
                  if (!timerEditedRef.current) setTimerMinutes(String(nextCount));
                }}
                disabled={desiredCount <= 1}
                className="size-9 rounded-lg border border-border bg-card hover:bg-muted/60 flex items-center justify-center disabled:opacity-40 disabled:cursor-not-allowed transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                aria-label={t("qbank.home.decrementCount")}
              >
                <Minus className="size-3.5" />
              </button>
              <input aria-label={t("qbank.create.countStepper")}
                type="number"
                inputMode="numeric"
                min={1}
                max={totalAvailable > 0 ? totalAvailable : 1}
                value={countInput}
                onChange={(e) => {
                  const v = parseInt(e.target.value);
                  if (isNaN(v)) setCountInput("");
                  else {
                    const nextCount = Math.max(1, Math.min(v, totalAvailable || 1));
                    setCountInput(String(nextCount));
                    if (!timerEditedRef.current) setTimerMinutes(String(nextCount));
                  }
                }}
                className="w-20 h-9 rounded-lg border border-border bg-card text-sm text-center font-medium tabular-nums focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
              />
              <button
                onClick={() => {
                  haptic("light");
                  const nextCount = Math.min(totalAvailable || 1, desiredCount + 5);
                  setCountInput(String(nextCount));
                  if (!timerEditedRef.current) setTimerMinutes(String(nextCount));
                }}
                disabled={desiredCount >= totalAvailable || totalAvailable === 0}
                className="size-9 rounded-lg border border-border bg-card hover:bg-muted/60 flex items-center justify-center disabled:opacity-40 disabled:cursor-not-allowed transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                aria-label={t("qbank.home.incrementCount")}
              >
                <Plus className="size-3.5" />
              </button>
            </div>
            <span className="text-xs text-muted-foreground">
              {t("qbank.create.availableAfterFilter", { n: totalAvailable })}
            </span>

            {/* Order toggle */}
            <div className="ms-auto flex items-center gap-2">
              <span className="text-xs text-muted-foreground">{t("qbank.home.questionOrder")}:</span>
              <SegmentedControl
                label={t("qbank.home.questionOrder")}
                value={order}
                onChange={(next) => {
                  haptic("selection");
                  setOrder(next);
                }}
                options={[
                  { value: "sequential" as const, label: t("qbank.home.defaultOrder") },
                  { value: "random" as const, label: t("qbank.home.randomized") },
                ]}
              />
            </div>

            {testMode === "timed" && (
              <div className="flex basis-full items-center gap-2 border-t border-border pt-3">
                <Clock className="size-3.5 shrink-0 text-primary" />
                <label htmlFor="create-timer-minutes" className="text-xs font-medium text-foreground">
                  {t("qbank.launch.timerMinutes")}
                </label>
                <input
                  id="create-timer-minutes"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={720}
                  value={timerMinutes}
                  onChange={(event) => {
                    timerEditedRef.current = true;
                    setTimerMinutes(String(Math.max(1, Math.min(720, parseInt(event.target.value, 10) || 1))));
                  }}
                  className="ms-auto h-8 w-16 rounded-lg border border-border bg-card text-center text-sm font-semibold tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                />
                <span className="text-xs text-muted-foreground">{t("qbank.launch.minutes")}</span>
              </div>
            )}

            {/* Auto sessions toggle — the Create tab's version of the launch
                dialog's chapter Auto run. When armed, the count above becomes
                the per-session size and Start splits the whole pool into
                back-to-back blocks; results offer the next one each time. */}
            {d1Summary.bankCount === 0 && (
            <div className="flex basis-full items-center gap-3 border-t border-border pt-3">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-foreground">{t("qbank.create.autoSplit")}</p>
                <p className="text-xs text-muted-foreground mt-0.5">{t("qbank.create.autoSplitDesc")}</p>
              </div>
              <Switch aria-label={t("qbank.create.autoSplit")}
                checked={autoSplit}
                onCheckedChange={(v) => { haptic("selection"); setAutoSplit(v); }}
              />
            </div>
            )}
            {autoSplit && d1Summary.bankCount === 0 && plannedSessions > 0 && (
              <div className="flex basis-full items-start gap-2 rounded-xl border border-primary/20 bg-primary/[0.03] px-3 py-2.5">
                <Layers className="mt-0.5 size-3.5 shrink-0 text-primary" />
                <div className="min-w-0">
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {t("qbank.create.autoSplitPreview", { n: plannedSessions, size: sessionSize, total: packAvailable })}
                  </p>
                  {testMode === "timed" && (
                    <p className="mt-1 text-xs font-medium tabular-nums text-foreground">
                      {t("qbank.create.autoSplitTimer", { min: Math.max(1, parseInt(timerMinutes, 10) || sessionSize) })}
                    </p>
                  )}
                </div>
              </div>
            )}
          </div>
        </OslerCard>
      </div>

      {/* Right rail — Test Summary */}
      <div className="lg:col-span-1">
        <div className="lg:sticky lg:top-6 space-y-4">
          <OslerCard>
            <h3 className="text-base font-semibold text-foreground flex items-center gap-2">
              <FileText className="size-4 text-primary" />
              {t("qbank.home.testSummary")}
            </h3>
            <div className="mt-4 space-y-2.5 text-sm">
              <SummaryRow label={t("qbank.home.testMode")} value={testMode === "timed" ? t("qbank.home.timed") : t("qbank.home.tutor")} />
              <SummaryRow
                label={t("qbank.home.questionsLabel")}
                value={totalAvailable > 0 ? String(desiredCount) : "—"}
              />
              {autoSplit && d1Summary.bankCount === 0 && (
                <SummaryRow
                  label={t("qbank.create.autoSessions")}
                  value={totalAvailable > 0 ? `${plannedSessions} × ${sessionSize}` : "0"}
                />
              )}
              {testMode === "timed" && (
                <SummaryRow
                  label={t("qbank.launch.timerMinutes")}
                  value={`${Math.max(1, Math.min(720, parseInt(timerMinutes, 10) || desiredCount))} ${t("qbank.launch.minutes")}`}
                />
              )}
              <SummaryRow
                label={t("qbank.home.packs")}
                value={String(selectedEntries.length)}
              />
              {d1Summary.bankCount > 0 && (
                <SummaryRow
                  label={t("qbank.banks.title")}
                  value={String(d1Summary.bankCount)}
                />
              )}
              <SummaryRow
                label={t("qbank.home.totalAvailable")}
                value={String(totalAvailable)}
              />
              {selectedEntries.length > 0 && (
              <>
              <SummaryRow
                label={t("qbank.home.tags")}
                value={selectedTags.length > 0 ? t("qbank.home.selected", { n: selectedTags.length }) : t("qbank.home.all")}
              />
              <SummaryRow
                label={t("qbank.create.onlyMode")}
                value={onlyMode === "all" ? t("qbank.create.onlyAll") : [
                  isProgressFilterActive(onlyMode, "new") && t("qbank.create.onlyNew"),
                  isProgressFilterActive(onlyMode, "wrong") && t("qbank.create.onlyWrong"),
                  isProgressFilterActive(onlyMode, "flagged") && t("qbank.create.onlyFlagged"),
                ].filter(Boolean).join(" · ")}
              />
              </>
              )}
            </div>

            <div className="mt-5 pt-4 border-t border-border">
              <Button
                onClick={() => void handleCreateTest()}
                disabled={sourceCount === 0 || totalAvailable === 0 || starting || (d1Summary.bankCount > 0 && !d1Summary.ready)}
                className="w-full h-11 text-sm font-semibold rounded-xl"
              >
                <Plus className="size-4 me-2" />
                {t("qbank.create.startCustom")}
              </Button>
              <p className="text-2xs text-muted-foreground text-center mt-2">
                {sourceCount > 0
                  ? t("qbank.create.availableAfterFilter", { n: totalAvailable })
                  : t("qbank.home.noItems")}
              </p>
            </div>
          </OslerCard>

          {/* Selected packs preview */}
          {sourceCount > 0 && (
          <OslerCard data-walkthrough="qbank-create-start">
              <h3 className="text-sm font-semibold text-foreground flex items-center gap-2 mb-3">
                <ListChecks className="size-4 text-primary" />
                {t("qbank.create.matchingPacks")}
              </h3>
              <div className="space-y-2 max-h-64 overflow-y-auto osler-scroll">
                {d1Summary.bankNames.map((name) => (
                  <div key={`d1:${name}`} className="flex items-center gap-2 px-2 py-1.5 rounded-lg bg-muted/30">
                    <div className="size-6 rounded-xs flex items-center justify-center bg-primary/15 text-primary shrink-0">
                      <ListChecks className="size-3" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <span className="text-xs font-medium truncate block">{name}</span>
                      <span className="text-2xs text-muted-foreground">{t("qbank.banks.cardLabel")}</span>
                    </div>
                  </div>
                ))}
                {selectedEntries.slice(0, 20).map(({ node, content }) => (
                  <div
                    key={node.uid}
                    className="flex items-center gap-2 px-2 py-1.5 rounded-lg bg-muted/30"
                  >
                    <div className="size-6 rounded-xs flex items-center justify-center bg-primary/15 text-primary shrink-0">
                      <ListChecks className="size-3" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <span className="text-xs font-medium truncate block">{node.title}</span>
                      <span className="text-2xs text-muted-foreground">
                        {ENGINE_META[node.type as EngineType].label}
                        {content && ` · ${countQuestions(content)} questions`}
                      </span>
                    </div>
                  </div>
                ))}
                {selectedEntries.length > 20 && (
                  <p className="text-xs text-muted-foreground text-center pt-1">
                    +{selectedEntries.length - 20} more
                  </p>
                )}
          </div>
          {progressEmptied && (
            <div className="mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-warning/30 bg-warning/10 px-3 py-2.5">
              <p className="text-xs text-muted-foreground flex-1 min-w-40">
                {t("qbank.create.filterEmptyTitle")} — {t("qbank.create.filterEmptyDesc")}
              </p>
              <Button
                variant="outline"
                size="sm"
                className="h-7 text-xs"
                onClick={() => { haptic("selection"); setOnlyMode("all"); }}
              >
                {t("qbank.create.filterEmptyShowAll")}
              </Button>
            </div>
          )}
        </OslerCard>
          )}

          <OslerCard>
            <h3 className="text-sm font-semibold text-foreground flex items-center gap-2">
              <Lightbulb className="size-4 text-warning" />
              {t("qbank.home.tip")}
            </h3>
            <p className="text-xs text-muted-foreground mt-2 leading-relaxed">
              {t("qbank.home.tipTutor")} {t("qbank.home.tipTimed")}
            </p>
          </OslerCard>
        </div>
      </div>
    </div>
  );
}
