"use client";

import * as React from "react";
import { BookOpenCheck, ChevronDown, Loader2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/components/osler/i18n-provider";
import { EmptyState } from "@/components/osler/ui-primitives";
import { loadContentForTypes, loadManifestTree } from "@/lib/osler/content";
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
  stem: string;
  answerLabels: string;
  answerText: string;
  why: string;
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

export function ReviewTab({ footer }: { footer?: React.ReactNode } = {}) {
  const { t } = useI18n();
  const [state, setState] = React.useState<"loading" | "ready" | "empty" | "failed">("loading");
  const [attempt, setAttempt] = React.useState(0);
  const [data, setData] = React.useState<ReviewLoad>({ rows: [], packs: 0, failedPacks: 0, failedFolders: 0, counts: { wrong: 0, weightedFile: 0, unseen: 0, rest: 0 }, seen: 0 });
  const [mode, setMode] = React.useState<"order" | "topic">("order");
  const [cursor, setCursor] = React.useState(0);
  const rowRefs = React.useRef<Map<string, HTMLElement>>(new Map());

  React.useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const records = storage.allRecords();
        const byQuestion = recordIndex(records);
        const resolution = quizSettings.getSync().progressResolution;
        const weakTopics = weakTopicSet(records);
        const { items: loaded, failedFolders } = await loadContentForTypes(["quiz", "bank"]);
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
          const question = questionsByKey.get(`${item.candidate.uid}:${item.candidate.id}`);
          const parts = question ? answerParts(question) : { labels: "", text: "" };
          return {
            key: `${item.candidate.uid}:${item.candidate.id}`,
            qid: question?.qid,
            localId: question?.id ?? item.candidate.id,
            ranked: item,
            packTitle: titleByUid.get(item.candidate.uid) ?? "",
            stem: cramStem(question?.stem ?? ""),
            answerLabels: parts.labels,
            answerText: parts.text,
            why: oneLineWhy(question?.explanation),
          };
        });
        if (cancelled) return;
        setData({
          rows,
          packs: packs.length,
          failedPacks,
          failedFolders: failedFolders.length,
          counts: reviewTierCounts(ranked),
          seen: candidates.filter((candidate) => candidate.attempts > 0).length,
        });
        setState(rows.length ? "ready" : failedFolders.length ? "failed" : "empty");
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

  const flat = React.useMemo(() => groups.flatMap((group) => group.rows), [groups]);

  React.useEffect(() => {
    setCursor((current) => (flat.length ? Math.min(current, flat.length - 1) : 0));
  }, [flat.length]);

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

  React.useEffect(() => {
    const row = flat[cursor];
    if (!row) return;
    rowRefs.current.get(row.key)?.scrollIntoView({ block: "nearest" });
  }, [cursor, flat]);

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

  const reasonText = (reason: ReviewReason, packTitle: string) => {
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
  };

  let flatIndex = 0;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3">
        <div className="min-w-0">
          <p className="text-sm font-medium">
            {t("review.counts", {
              total: data.rows.length,
              wrong: data.counts.wrong,
              weighted: data.counts.weightedFile,
              unseen: data.counts.unseen,
            })}
          </p>
          <p className="text-xs text-muted-foreground">{t("review.hint")}</p>
          {/* Day one on a weighted instance: no records at all, so the list is
              the admin's order rather than the student's. Say it, rather than
              leaving them to infer it from a zero. */}
          {data.seen === 0 ? <p className="text-xs text-muted-foreground">{t("review.noHistory")}</p> : null}
          {data.failedPacks > 0 ? <p className="text-xs text-warning">{t("review.failedPacks", { n: data.failedPacks })}</p> : null}
          {data.failedFolders > 0 ? <p className="text-xs text-warning">{t("content.sectionsFailed")}</p> : null}
        </div>
        <div className="flex gap-1 rounded-md border border-border p-0.5">
          {(["order", "topic"] as const).map((option) => (
            <Button
              key={option}
              type="button"
              size="sm"
              variant={mode === option ? "default" : "ghost"}
              onClick={() => setMode(option)}
              className="gap-1.5"
            >
              {t(option === "order" ? "review.order.review" : "review.order.topic")}
            </Button>
          ))}
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {groups.map((group) => (
          <section key={group.key} className="mb-6 last-of-type:mb-0">
            <h2 className="mb-2 flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              <ChevronDown className="h-3.5 w-3.5" aria-hidden />
              {"labelKey" in group ? t(group.labelKey as Parameters<typeof t>[0]) : group.labelText}
              <span className="tabular-nums opacity-70">{group.rows.length}</span>
            </h2>
            <ul className="space-y-1">
              {group.rows.map((row) => {
                const active = flatIndex === cursor;
                flatIndex += 1;
                return (
                  <li
                    key={row.key}
                    ref={(node) => {
                      if (node) rowRefs.current.set(row.key, node);
                      else rowRefs.current.delete(row.key);
                    }}
                    onClick={() => {
                      const index = flat.findIndex((r) => r.key === row.key);
                      if (index >= 0) setCursor(index);
                    }}
                    className={cn(
                      "cursor-pointer rounded-md border px-3 py-2 transition-colors",
                      active ? "border-primary/50 bg-primary/5" : "border-transparent hover:bg-muted/40",
                    )}
                  >
                    <p className="text-sm" dir="auto">{row.stem}</p>
                    <p className="mt-1 flex flex-wrap items-baseline gap-2 text-sm" dir="auto">
                      <span
                        className="inline-flex h-5 min-w-5 items-center justify-center rounded bg-success-soft px-1 text-xs font-semibold text-success"
                        dir="ltr"
                        style={{ unicodeBidi: "isolate" }}
                      >
                        {row.answerLabels || "—"}
                      </span>
                      <span className="text-success" dir="auto">{row.answerText || t("review.noAnswer")}</span>
                    </p>
                    <p className="mt-1 flex flex-wrap items-center gap-2 text-xs">
                      {/* Same identity the session bar shows, in the same
                          words: the number when the pack has one, otherwise
                          the local id, named as local. A review row with no
                          identity is a row a student cannot report. */}
                      <span data-qid-chip className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground" dir="auto">
                        {row.qid ? t("qid.question", { n: row.qid }) : t("qid.localId", { id: row.localId })}
                      </span>
                      <span className="rounded bg-muted px-1.5 py-0.5 text-muted-foreground" dir="auto">
                        {reasonText(row.ranked.reason, row.packTitle)}
                      </span>
                      {row.why ? <span className="text-muted-foreground" dir="auto">{row.why}</span> : null}
                    </p>
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
        {/* Next-action suggestion, last under the review list. */}
        {footer}
      </div>
    </div>
  );
}
