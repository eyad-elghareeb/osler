"use client";

import * as React from "react";
import { BookOpenCheck, Check, ChevronDown, ChevronUp, Lightbulb, Loader2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/components/osler/i18n-provider";
import { EmptyState, SegmentedControl } from "@/components/osler/ui-primitives";
import { haptic } from "@/lib/osler/native";
import { categoryFolder, flattenTree, isFolderNotPublished, loadManifestTree, loadNodeContent } from "@/lib/osler/content";
import { REVIEW_CHUNK, growVisible, initialVisible, visibleForCursor, windowGroups } from "@/lib/osler/review-window";
import { contentToQuestions, type PoolQuestion } from "@/lib/osler/qbank-pool";
import { quizSettings, storage } from "@/lib/osler/storage";
import { summarizeMetrics } from "@/lib/osler/metrics";
import { cn } from "@/lib/utils";
import { cramPlainText, cramStem, oneLineWhy, optionLetter, stepCramIndex } from "@/lib/osler/cram";
import {
  REVIEW_TIER_ORDER,
  rankReview,
  reviewTierCounts,
  type RankedReview,
  type ReviewReason,
  type ReviewTier,
} from "@/lib/osler/review-order";
import { buildReviewCandidates, recordIndex, treeHasWeightedFile, type ReviewPack } from "@/lib/osler/review-build";
import type { ReviewGateState } from "@/lib/osler/qbank-tabs";

/**
 * Review — the questions on this device, ordered by what to look at next.
 *
 * It replaced Cram, which was the same list with no order to it. The rules
 * live in `review-order.ts` and the join in `review-build.ts`; this file owns
 * only the reading surface: one row per question with the answer, one line of
 * why, and a chip saying why the row is where it is. The keyboard drives it
 * (j/k or the arrows, Home/End, wrapping at both ends) because the point is
 * moving through forty questions without reaching for the mouse.
 *
 * The whole tab is gated on the instance having at least one weighted file: an
 * unconfigured Review is worse than no Review, so it simply is not there.
 *
 * Rendering is windowed (`review-window.ts`): with 1400+ questions, mounting
 * every row at once was tens of thousands of DOM nodes and a full-list
 * re-render per keypress. One chunk mounts on open, more mount as the
 * student scrolls (or asks), rows are memoized so a cursor move re-renders
 * two rows, and each row derives its display text only when it mounts.
 * Pack bodies still all load — the ranking needs every question's id and
 * tags, and packs are static files with no paginated question API — but
 * they load with bounded concurrency and only the qbank manifest is read.
 */

/** Row of the list: the question, its ordered position, and the pack it came
 *  from (the reason chip names the pack, never the weight). */
interface ReviewRow {
  key: string;
  /** The question's site-wide number, when its content carries one. Shown as
   *  a labelled chip so a student can quote the row in a report. */
  qid?: string;
  /** The pack-local id, shown in the same words the session bar uses when the
   *  pack has no number yet - the row must still say which question it is. */
  localId: string;
  ranked: RankedReview;
  packTitle: string;
  /** The pool question itself. Display text (stem, answer, one-line why,
   *  full explanation) is derived by the row when it mounts, so opening the
   *  tab never pays plain-text conversion for questions not yet rendered. */
  question: PoolQuestion | null;
}

interface ReviewLoad {
  rows: ReviewRow[];
  packs: number;
  failedPacks: number;
  /** Category folders that could not be read (not merely unpublished). */
  failedFolders: number;
  counts: Record<ReviewTier, number>;
  /** How many questions on the device have been answered at least once. Zero
   *  means the student is looking at the admin's order, not their own, and the
   *  header has to say so instead of implying it with a 0. */
  seen: number;
}

/** The gate, read from the qbank manifest tree. A manifest is cheap and
 *  memoized; loading every pack to answer "is this configured" would not be. */
export async function loadReviewGate(): Promise<boolean> {
  try {
    return treeHasWeightedFile(await loadManifestTree("qbank"));
  } catch {
    return false;
  }
}

/** The gate as the hub has to read it: not "yes or no" but "not yet".
 *
 *  The manifest read is async, and collapsing "not yet" into "no" painted the
 *  Content tab for a frame on a cold deep link to `?tab=review` - the tab the
 *  URL asked for, briefly replaced by the one it did not. `pending` lets the
 *  hub keep the requested tab while the answer is on its way and only fall
 *  back when the answer is actually "no". */
export function useReviewGate(): ReviewGateState {
  const [state, setState] = React.useState<ReviewGateState>("pending");
  React.useEffect(() => {
    let cancelled = false;
    void loadReviewGate().then((value) => {
      if (!cancelled) setState(value ? "enabled" : "disabled");
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return state;
}

/** Tags whose accuracy is under the weak threshold, from the same metrics the
 *  Profile and the Tracker read. Computed once per build, not per row. */
function weakTopicSet(records: ReturnType<typeof storage.allRecords>): Set<string> {
  const out = new Set<string>();
  for (const topic of summarizeMetrics(records).topicStats) {
    if (topic.attempts >= 3 && topic.accuracy != null && topic.accuracy < 60) out.add(topic.label);
  }
  return out;
}

function answerParts(question: PoolQuestion): { labels: string; text: string } {
  const indices = Array.isArray(question.correctOptions) && question.correctOptions.length > 0
    ? question.correctOptions
    : [question.correct];
  const valid = [...new Set(indices.filter((i) => Number.isInteger(i) && i >= 0 && i < question.choices.length))].sort((a, b) => a - b);
  const labels = valid.map(optionLetter).join(", ");
  const text = valid.map((i) => cramPlainText(question.choices[i] ?? "")).filter(Boolean).join(" · ");
  return { labels, text };
}

/** Map with at most `limit` loads in flight, preserving input order. Pack
 *  bodies are whole JSON files; firing every pack at once made the browser
 *  parse megabytes in one burst on the main thread. Six keeps the pipe full
 *  without the burst, and the ranking still sees packs in manifest order. */
async function mapBounded<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        out[index] = await fn(items[index]);
      }
    }),
  );
  return out;
}

type Translate = ReturnType<typeof useI18n>["t"];

function reasonText(t: Translate, reason: ReviewReason, packTitle: string): string {
  switch (reason.key) {
    case "wrong":
      return t("review.reason.wrong", { n: reason.params.n ?? 1 });
    case "flagged":
      return t("review.reason.flagged");
    case "weightedFile":
      return t("review.reason.weightedFile", { file: packTitle });
    case "unseen":
      return t("review.reason.unseen");
    case "dismissed":
      return t("review.reason.dismissed");
    default:
      return t("review.reason.rest");
  }
}

function reasonTone(reason: ReviewReason): string {
  return reason.key === "wrong" ? "bg-destructive-soft text-destructive"
    : reason.key === "flagged" ? "bg-warning-soft text-warning"
    : reason.key === "weightedFile" ? "bg-info-soft text-info"
    : reason.key === "rest" ? "bg-success-soft text-success"
    : "bg-muted text-muted-foreground";
}

/**
 * One review row, memoized: a cursor move changes `active` on two rows, and
 * only those two re-render. Display text is derived here, on mount, so the
 * plain-text conversion cost is paid per rendered chunk, not per question
 * in the library. `content-visibility: auto` lets the browser skip layout
 * and paint for rendered rows far offscreen, so chunks scrolled past stay
 * mounted (scroll position, find-in-page, expanded state) at no cost.
 */
const ReviewRowItem = React.memo(function ReviewRowItem({
  row,
  index,
  active,
  isExpanded,
  onSelect,
  onToggleWhy,
  registerRef,
}: {
  row: ReviewRow;
  index: number;
  active: boolean;
  isExpanded: boolean;
  onSelect: (index: number) => void;
  onToggleWhy: (key: string) => void;
  registerRef: (key: string, node: HTMLElement | null) => void;
}) {
  const { t } = useI18n();
  const whyId = `review-why-${React.useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const display = React.useMemo(() => {
    const question = row.question;
    const parts = question ? answerParts(question) : { labels: "", text: "" };
    const why = oneLineWhy(question?.explanation);
    const explanation = cramPlainText(question?.explanation ?? "");
    return {
      stem: cramStem(question?.stem ?? ""),
      answerLabels: parts.labels,
      answerText: parts.text,
      why,
      explanation,
      hasMoreWhy: explanation.length > why.length + 1,
    };
  }, [row.question]);

  return (
    <li
      ref={(node) => registerRef(row.key, node)}
      aria-current={active || undefined}
      onClick={() => onSelect(index)}
      className={cn(
        "scroll-mt-14 cursor-pointer rounded-xl border bg-card p-4 transition-[border-color,box-shadow] duration-200 [content-visibility:auto] [contain-intrinsic-size:auto_11rem] motion-reduce:transition-none",
        active
          ? "border-primary/60 shadow-e1 ring-1 ring-primary/30"
          : "border-border hover:border-primary/40 hover:shadow-e1",
      )}
    >
      <div className="flex gap-3">
        <span className={cn(
          "mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold tabular-nums",
          active ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground",
        )}>{index + 1}</span>
        <div className="min-w-0 flex-1">
          <p className="max-w-prose text-base leading-relaxed [text-align:start] [unicode-bidi:isolate]" dir="auto">{display.stem}</p>
          <div className="mt-3 flex items-start gap-2.5 rounded-lg bg-success-soft px-3 py-2.5">
            <span className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-success text-success-foreground">
              <Check className="size-3" aria-hidden />
            </span>
            <p className="min-w-0 text-sm leading-relaxed [text-align:start] [unicode-bidi:isolate]" dir="auto">
              <span
                className="me-2 inline-flex h-5 min-w-5 items-center justify-center rounded-xs bg-card px-1 align-middle text-xs font-bold text-success"
                dir="ltr"
                style={{ unicodeBidi: "isolate" }}
              >
                {display.answerLabels || "—"}
              </span>
              <span className="font-medium">{display.answerText || t("review.noAnswer")}</span>
            </p>
          </div>
          {display.why ? (
            <div className="mt-2.5 flex items-start gap-2 text-sm leading-relaxed text-muted-foreground">
              <Lightbulb className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
              <p id={whyId} className="min-w-0 max-w-prose [text-align:start] [unicode-bidi:isolate]" dir="auto">{isExpanded ? display.explanation : display.why}</p>
            </div>
          ) : null}
          <p className="mt-3 flex flex-wrap items-center gap-1.5 text-xs">
            <span data-qid-chip className="rounded-full bg-muted px-2 py-0.5 font-mono text-2xs text-muted-foreground" dir="auto">
              {row.qid ? t("qid.question", { n: row.qid }) : t("qid.localId", { id: row.localId })}
            </span>
            <span className={cn("rounded-full px-2 py-0.5 font-medium", reasonTone(row.ranked.reason))} dir="auto">
              {reasonText(t, row.ranked.reason, row.packTitle)}
            </span>
            {display.hasMoreWhy ? (
              <button
                type="button"
                aria-expanded={isExpanded}
                aria-controls={whyId}
                onClick={(event) => {
                  event.stopPropagation();
                  haptic("light");
                  onToggleWhy(row.key);
                }}
                className="ms-auto inline-flex min-h-9 items-center gap-1 rounded-full px-2.5 py-1 font-medium text-primary-bright transition-colors hover:bg-primary-soft focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                {t(isExpanded ? "review.collapseWhy" : "review.expandWhy")}
                <ChevronDown className={cn("size-3.5 transition-transform duration-200 motion-reduce:transition-none", isExpanded && "rotate-180")} aria-hidden />
              </button>
            ) : null}
          </p>
        </div>
      </div>
    </li>
  );
});

export function ReviewTab({ footer }: { footer?: React.ReactNode } = {}) {
  const { t } = useI18n();
  const [state, setState] = React.useState<"loading" | "ready" | "empty" | "failed">("loading");
  const [attempt, setAttempt] = React.useState(0);
  const [data, setData] = React.useState<ReviewLoad>({ rows: [], packs: 0, failedPacks: 0, failedFolders: 0, counts: { wrong: 0, weightedFile: 0, unseen: 0, rest: 0 }, seen: 0 });
  const [mode, setMode] = React.useState<"order" | "topic">("order");
  const [cursor, setCursor] = React.useState(0);
  const [collapsed, setCollapsed] = React.useState<ReadonlySet<string>>(new Set());
  const [expanded, setExpanded] = React.useState<ReadonlySet<string>>(new Set());
  // How many rows are rendered. Grows by chunks as the student scrolls,
  // asks for more, or moves the keyboard cursor past the rendered end;
  // never shrinks, so scroll position and expanded rows survive.
  const [visible, setVisible] = React.useState(REVIEW_CHUNK);
  const rowRefs = React.useRef<Map<string, HTMLElement>>(new Map());
  const scrollRef = React.useRef<HTMLDivElement | null>(null);
  const sentinelRef = React.useRef<HTMLDivElement | null>(null);

  React.useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const records = storage.allRecords();
        const byQuestion = recordIndex(records);
        const resolution = quizSettings.getSync().progressResolution;
        const weakTopics = weakTopicSet(records);
        // Only the qbank manifest: quiz and bank share that folder, and the
        // old loadContentForTypes path also fetched every other engine's
        // manifest (flashcards, OSCE, videos) to answer a qbank question,
        // then fired every pack body at once. The leaves and their order
        // are the same; the concurrency is bounded and an unrelated
        // folder's failure no longer warns on this tab. A manifest that is
        // simply not published here is an empty list, not a failure —
        // the same distinction loadContentForTypes made.
        let leaves: ReturnType<typeof flattenTree> = [];
        let failedFolders = 0;
        try {
          leaves = flattenTree(await loadManifestTree(categoryFolder("quiz")));
        } catch (error) {
          if (!isFolderNotPublished(error)) failedFolders = 1;
        }
        if (cancelled) return;
        const loaded = await mapBounded(leaves, 6, async (node) => {
          try {
            return { node, content: await loadNodeContent(node) };
          } catch (error) {
            console.warn(`Failed to load ${node.path}:`, error);
            return { node, content: null };
          }
        });
        if (cancelled) return;

        const packs: ReviewPack[] = [];
        const questionsByKey = new Map<string, PoolQuestion>();
        const titleByUid = new Map<string, string>();
        let failedPacks = 0;
        for (const entry of loaded) {
          if (!entry.content) {
            if (entry.node?.uid) failedPacks += 1;
            continue;
          }
          const uid = entry.node?.uid ?? "";
          const title = entry.node?.title ?? "";
          // The pool is the app's one normalizer for a published pack; reading
          // pack JSON directly is what left the old list empty on every pack.
          const questions = contentToQuestions(entry.content, uid, entry.node?.title);
          const answerable = questions.filter((question) => question.choices.length > 0 && question.correct >= 0);
          if (!answerable.length) continue;
          titleByUid.set(uid, title);
          packs.push({ uid, title, reviewWeight: entry.node?.reviewWeight, questions });
          for (const question of answerable) questionsByKey.set(`${uid}:${question.id}`, question);
        }

        const candidates = buildReviewCandidates(packs, byQuestion, resolution);
        const ranked = rankReview(candidates, { now: Date.now(), weakTopics });
        const rows: ReviewRow[] = ranked.map((item) => {
          const question = questionsByKey.get(`${item.candidate.uid}:${item.candidate.id}`) ?? null;
          return {
            key: `${item.candidate.uid}:${item.candidate.id}`,
            qid: question?.qid,
            localId: question?.id ?? item.candidate.id,
            ranked: item,
            packTitle: titleByUid.get(item.candidate.uid) ?? "",
            question,
          };
        });
        if (cancelled) return;
        setData({
          rows,
          packs: packs.length,
          failedPacks,
          failedFolders,
          counts: reviewTierCounts(ranked),
          seen: candidates.filter((candidate) => candidate.attempts > 0).length,
        });
        setVisible((current) => Math.max(current, initialVisible(rows.length)));
        setState(rows.length ? "ready" : failedFolders ? "failed" : "empty");
      } catch {
        // A failed read is not an empty list: say so, with a retry, rather
        // than telling the student they have nothing to review.
        if (!cancelled) setState("failed");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  // Groups in reading order. "order" is the ranked list cut into its tiers;
  // "topic" keeps the old by-topic grouping and applies the order inside each
  // group, so nothing the previous surface offered is lost.
  const groups = React.useMemo(() => {
    if (mode === "order") {
      return REVIEW_TIER_ORDER
        .filter((tier) => data.counts[tier] > 0)
        .map((tier) => ({ key: tier, labelKey: `review.group.${tier}`, rows: data.rows.filter((row) => row.ranked.tier === tier) }));
    }
    const byTopic = new Map<string, ReviewRow[]>();
    for (const row of data.rows) {
      const label = row.packTitle || "—";
      const bucket = byTopic.get(label);
      if (bucket) bucket.push(row);
      else byTopic.set(label, [row]);
    }
    return [...byTopic.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([label, rows]) => ({ key: `topic:${label}`, labelText: label, rows }));
  }, [data.rows, data.counts, mode]);

  const flat = React.useMemo(() => groups.filter((group) => !collapsed.has(group.key)).flatMap((group) => group.rows), [groups, collapsed]);

  // The rendered slice of each group. Group headers always show the full
  // count; only the rows are windowed.
  const windowed = React.useMemo(() => windowGroups(groups, collapsed, visible), [groups, collapsed, visible]);

  React.useEffect(() => {
    setCursor((current) => (flat.length ? Math.min(current, flat.length - 1) : 0));
  }, [flat.length]);

  // The keyboard cursor is always rendered: stepping past the window grows
  // it, End renders through the last row. Growing never shrinks it back.
  React.useEffect(() => {
    setVisible((current) => visibleForCursor(cursor, current, flat.length));
  }, [cursor, flat.length]);

  // Scrolling near the end of the rendered rows mounts the next chunk,
  // well before the student reaches it. The observer is rebuilt after each
  // growth so a sentinel still in range (a very tall viewport) keeps
  // growing until it is pushed out of range or the list is complete.
  // Where IntersectionObserver is unavailable the Show-more button below
  // the list is the same growth, asked for explicitly.
  const remaining = windowed.remaining;
  const lastRenderedGroup = windowed.groups.reduce(
    (last, slice, index) => (slice.rows.length > 0 ? index : last),
    -1,
  );
  React.useEffect(() => {
    if (remaining <= 0 || typeof IntersectionObserver === "undefined") return;
    const sentinel = sentinelRef.current;
    if (!sentinel) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible((current) => growVisible(current, flat.length));
        }
      },
      { root: scrollRef.current, rootMargin: "800px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [remaining, visible, flat.length, state]);

  const registerRef = React.useCallback((key: string, node: HTMLElement | null) => {
    if (node) rowRefs.current.set(key, node);
    else rowRefs.current.delete(key);
  }, []);
  const selectRow = React.useCallback((index: number) => setCursor(index), []);
  const toggleWhy = React.useCallback((key: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  }, []);

  React.useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      let delta = 0;
      if (event.key === "j" || event.key === "ArrowDown") delta = 1;
      else if (event.key === "k" || event.key === "ArrowUp") delta = -1;
      else if (event.key === "Home") {
        event.preventDefault();
        setCursor(0);
        return;
      } else if (event.key === "End") {
        event.preventDefault();
        setCursor(Math.max(0, flat.length - 1));
        return;
      } else return;
      event.preventDefault();
      setCursor((current) => stepCramIndex(current, delta, flat.length));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [flat.length]);

  // Scroll follows the cursor only when the cursor itself moves. The
  // window also grows while the student simply scrolls (the sentinel
  // mounts the next chunk) or asks for more, and an effect that scrolled
  // on every growth yanked the list back to wherever the cursor had been
  // left — the dynamic load read as a flicker/jump, but only sometimes:
  // only once the cursor had moved off the first row. A cursor jump past
  // the window (End) still needs the growth to land first, so the move
  // records a pending scroll and the growth that mounts the row spends
  // it, exactly once. First paint never scrolls: the cursor starts at 0,
  // which is not a move.
  const lastCursor = React.useRef(0);
  const pendingScroll = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (cursor !== lastCursor.current) {
      lastCursor.current = cursor;
      pendingScroll.current = flat[cursor]?.key ?? null;
    }
    const key = pendingScroll.current;
    if (!key) return;
    if (!flat.some((row) => row.key === key)) {
      pendingScroll.current = null; // its group collapsed before it mounted
      return;
    }
    const node = rowRefs.current.get(key);
    if (!node) return; // window still growing; `visible` re-runs this
    pendingScroll.current = null;
    node.scrollIntoView({ block: "nearest" });
  }, [cursor, flat, visible]);

  if (state === "loading") {
    return (
      <div className="flex items-center gap-2 p-6 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
        {t("review.loading")}
      </div>
    );
  }

  if (state === "failed") {
    return (
      <EmptyState
        icon={BookOpenCheck}
        title={t("review.loadFailed")}
        description={data.failedFolders > 0 ? t("content.sectionsFailed") : t("review.loadFailedHint")}
        actions={
          <Button size="sm" onClick={() => { setState("loading"); setAttempt((n) => n + 1); }}>
            <RefreshCw className="size-3.5 me-1" />
            {t("common.retry")}
          </Button>
        }
      />
    );
  }

  if (state === "empty") {
    return <EmptyState icon={BookOpenCheck} title={t("review.empty")} description={t("review.emptyHint")} />;
  }

  const toggleIn = (set: ReadonlySet<string>, key: string) => {
    const next = new Set(set);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  };
  const step = (delta: number) => {
    haptic("selection");
    setCursor((current) => stepCramIndex(current, delta, flat.length));
  };
  const stats = [
    { label: t("review.stat.total"), value: data.rows.length, tone: "bg-primary-soft text-foreground" },
    { label: t("review.stat.toFix"), value: data.counts.wrong, tone: "bg-destructive-soft text-destructive" },
    { label: t("review.stat.weighted"), value: data.counts.weightedFile, tone: "bg-info-soft text-info" },
    { label: t("review.stat.unseen"), value: data.counts.unseen, tone: "bg-muted text-muted-foreground" },
  ];
  const progress = flat.length ? ((cursor + 1) / flat.length) * 100 : 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Reading column, not the full pane: a review row is prose, and prose
          stretched edge to edge on a wide monitor is the one thing this
          surface must never do. Header and list share the column. */}
      <header className="shrink-0 border-b border-border">
        <div className="mx-auto w-full max-w-4xl px-4 py-3 md:px-6">
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
            <ul className="flex flex-wrap items-center gap-1.5" aria-label={t("review.counts", { total: data.rows.length, wrong: data.counts.wrong, weighted: data.counts.weightedFile, unseen: data.counts.unseen })}>
              {stats.map((stat) => (
                <li key={stat.label} className={cn("inline-flex items-baseline gap-1.5 rounded-full px-2.5 py-1 text-xs", stat.tone)}>
                  <span className="text-sm font-semibold tabular-nums">{stat.value}</span>
                  <span>{stat.label}</span>
                </li>
              ))}
            </ul>
            <div className="flex items-center gap-2">
              <SegmentedControl
                label={t("review.order.review")}
                value={mode}
                onChange={(value) => { haptic("selection"); setMode(value); }}
                options={[
                  { value: "order", label: t("review.order.review") },
                  { value: "topic", label: t("review.order.topic") },
                ]}
              />
              <div className="flex items-center gap-1">
                <Button type="button" size="iconSm" variant="ghost" aria-label={t("review.prev")} onClick={() => step(-1)}>
                  <ChevronUp className="size-4" aria-hidden />
                </Button>
                <span className="min-w-14 text-center text-xs tabular-nums text-muted-foreground" aria-live="polite">
                  {t("review.position", { current: `\u2066${flat.length ? cursor + 1 : 0}\u2069`, total: `\u2066${flat.length}\u2069` })}
                </span>
                <Button type="button" size="iconSm" variant="ghost" aria-label={t("review.next")} onClick={() => step(1)}>
                  <ChevronDown className="size-4" aria-hidden />
                </Button>
              </div>
            </div>
          </div>
          <div className="mt-3 h-1 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuemin={0} aria-valuemax={flat.length} aria-valuenow={flat.length ? cursor + 1 : 0} aria-label={t("review.position", { current: `\u2066${flat.length ? cursor + 1 : 0}\u2069`, total: `\u2066${flat.length}\u2069` })}>
            <div className="h-full rounded-full bg-primary transition-[width] duration-200 motion-reduce:transition-none" style={{ width: `${progress}%` }} />
          </div>
          <p className="mt-2 text-xs text-muted-foreground">{t("review.hint")}</p>
          {data.seen === 0 ? <p className="mt-1 text-xs text-muted-foreground">{t("review.noHistory")}</p> : null}
          {data.failedPacks > 0 ? <p className="mt-1 text-xs text-warning">{t("review.failedPacks", { n: data.failedPacks })}</p> : null}
          {data.failedFolders > 0 ? <p className="mt-1 text-xs text-warning">{t("content.sectionsFailed")}</p> : null}
        </div>
      </header>

      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-4xl px-4 py-4 md:px-6">
        {groups.map((group, groupIndex) => {
          const slice = windowed.groups[groupIndex];
          const groupLabel = "labelKey" in group ? t(group.labelKey as Parameters<typeof t>[0]) : group.labelText;
          const isCollapsed = collapsed.has(group.key);
          return (
          <section key={group.key} className="mb-7 last-of-type:mb-0">
            <h2 className="sticky top-0 z-10 -mx-1 mb-2.5 bg-background/90 px-1 py-1.5 backdrop-blur-sm">
              <button
                type="button"
                aria-expanded={!isCollapsed}
                aria-controls={!isCollapsed ? `review-group-${groupIndex}` : undefined}
                aria-label={t("review.toggleGroup", { group: groupLabel })}
                onClick={() => { haptic("selection"); setCollapsed((current) => toggleIn(current, group.key)); }}
                className="flex min-h-10 w-full items-center gap-2 rounded-md text-start text-xs font-semibold uppercase tracking-wider text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                <ChevronDown className={cn("h-3.5 w-3.5 shrink-0 transition-transform duration-200 motion-reduce:transition-none", isCollapsed && "-rotate-90 rtl:rotate-90")} aria-hidden />
                <span className="min-w-0 truncate">{groupLabel}</span>
                <span className="rounded-full bg-muted px-1.5 py-0.5 tabular-nums">{group.rows.length}</span>
              </button>
            </h2>
            {isCollapsed || !slice || slice.rows.length === 0 ? null : (
            <ul id={`review-group-${groupIndex}`} className="space-y-2.5">
              {slice.rows.map((row, rowIndex) => {
                const index = slice.start + rowIndex;
                return (
                  <ReviewRowItem
                    key={row.key}
                    row={row}
                    index={index}
                    active={index === cursor}
                    isExpanded={expanded.has(row.key)}
                    onSelect={selectRow}
                    onToggleWhy={toggleWhy}
                    registerRef={registerRef}
                  />
                );
              })}
            </ul>
            )}
            {remaining > 0 && groupIndex === lastRenderedGroup ? (
              // Sentinel: scrolling this into range mounts the next chunk.
              // It sits after the last rendered row, not after the list:
              // unrendered group headers below (topic mode has many) must
              // not push it out of the observer's range.
              <div ref={sentinelRef} aria-hidden className="h-px w-full" />
            ) : null}
          </section>
          );
        })}
        {remaining > 0 ? (
          <div className="mt-2 flex flex-col items-center gap-2 pb-2 text-center">
            <p className="text-xs tabular-nums text-muted-foreground">
              {t("review.showing", { shown: `\u2066${windowed.shown}\u2069`, total: `\u2066${flat.length}\u2069` })}
            </p>
            <Button
              type="button"
              variant="outline"
              onClick={() => { haptic("selection"); setVisible((current) => growVisible(current, flat.length)); }}
            >
              {t("review.showMore")}
              <ChevronDown className="size-4" aria-hidden />
            </Button>
          </div>
        ) : null}
        {/* Next-action suggestion, last under the review list. */}
        {footer}
        </div>
      </div>
    </div>
  );
}
