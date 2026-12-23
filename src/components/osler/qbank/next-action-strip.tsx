"use client";

/**
 * Next-action strip for the Q-Bank hub landing pane.
 *
 * The hub used to greet a returning student with a catalogue. The resume
 * strip (critique F1) fixed that for the active session; this strip keeps
 * that row — now counting written drafts as progress, which `answers`
 * alone never did — and adds the two next actions the data already
 * supports: finishing an archived written draft, and training the
 * weakest topic in each question family (quiz / written). Everything is
 * derived from progress records and saved sessions already on the device;
 * no new storage and no backend.
 */

import * as React from "react";
import { ClipboardCheck, Loader2, PenTool, Play, PlayCircle, Target } from "lucide-react";
import { loadContentByUid } from "@/lib/osler/content";
import {
  contentToQuestions as poolContentToQuestions,
  type PoolQuestion,
} from "@/lib/osler/qbank-pool";
import {
  countTouchedQuestions,
  draftProgress,
  type NextActionFamily,
} from "@/lib/osler/qbank/next-action";
import type { TopicStat } from "@/lib/osler/metrics";
import { sessions, type QuestionRecord, type SavedSession } from "@/lib/osler/storage";
import type { EngineType } from "@/lib/osler/types";
import { cn } from "@/lib/utils";
import { useI18n } from "@/components/osler/i18n-provider";
import { useToast } from "@/hooks/use-toast";
import { MetricBar } from "@/components/osler/ui-primitives";
import { Button } from "@/components/ui/button";
import { haptic } from "@/lib/osler/native";
import { formatPercent } from "@/lib/number-format";
import { remapSessionIndexMaps, type PackEntry, type SessionData, type StartCustomSession } from "./shared";

const TRAIN_CAPS: Record<NextActionFamily, number> = { quiz: 10, written: 5 };

export function NextActionStrip({
  activeSession,
  resumable,
  onResumeActive,
  writtenDraft,
  weakest,
  records,
  items,
  onStartCustomSession,
}: {
  activeSession: SessionData | null;
  resumable: boolean;
  onResumeActive?: () => boolean;
  /** Archived written session with an unfinished draft (see next-action.ts). */
  writtenDraft: SavedSession | null;
  weakest: Record<NextActionFamily, TopicStat | null>;
  records: QuestionRecord[];
  items: PackEntry[];
  onStartCustomSession?: StartCustomSession;
}) {
  const { t, lang } = useI18n();
  const { toast } = useToast();
  const [busy, setBusy] = React.useState<string | null>(null);

  const activeTotal = activeSession?.questions?.length ?? 0;
  const activeTouched = activeSession ? countTouchedQuestions(activeSession) : 0;
  const activePct = activeTotal > 0 ? Math.min(100, Math.round((activeTouched / activeTotal) * 100)) : 0;
  const showActiveResume = resumable && !!activeSession && activeTotal > 0;
  // One resume promise at a time: the active session outranks the archived
  // draft, which resurfaces once the active slot is free.
  const showWrittenDraft = !showActiveResume && !!writtenDraft && !!onStartCustomSession;
  const draftCounts = writtenDraft ? draftProgress(writtenDraft.writtenDrafts) : null;
  const draftPct = writtenDraft && writtenDraft.totalQuestions > 0
    ? Math.min(100, Math.round(((draftCounts?.drafted ?? 0) / writtenDraft.totalQuestions) * 100))
    : 0;

  const focusCards = (["quiz", "written"] as const).filter(
    (family) => weakest[family] && onStartCustomSession,
  );

  if (!showActiveResume && !showWrittenDraft && focusCards.length === 0) return null;

  const nodeByUid = new Map(items.map((entry) => [entry.node.uid, entry.node]));

  /** Rebuild a saved session's pool from its questionRefs (Tracker recipe). */
  const buildPoolForSaved = async (s: SavedSession): Promise<PoolQuestion[]> => {
    const bySource = new Map<string, string[]>();
    if (s.questionRefs?.length) {
      for (const ref of s.questionRefs) {
        const list = bySource.get(ref.sourceUid) ?? [];
        list.push(ref.id);
        bySource.set(ref.sourceUid, list);
      }
    } else {
      bySource.set(s.packUid, []);
    }
    const pool: PoolQuestion[] = [];
    for (const [sourceUid, ids] of bySource.entries()) {
      try {
        const content = await loadContentByUid(sourceUid);
        const stamped = poolContentToQuestions(content, sourceUid, content.meta.title, nodeByUid.get(sourceUid));
        if (ids.length === 0) {
          pool.push(...stamped);
        } else {
          const byId = new Map(stamped.map((q) => [q.id, q]));
          for (const id of ids) {
            const q = byId.get(id);
            if (q) pool.push(q);
          }
        }
      } catch (error) {
        console.warn(`[next-action] Failed to load pack ${sourceUid}:`, error);
      }
    }
    return pool;
  };

  const continueWrittenDraft = async () => {
    if (!writtenDraft || !onStartCustomSession || busy) return;
    setBusy("draft");
    try {
      const pool = await buildPoolForSaved(writtenDraft);
      // A pack that failed to load (or a question that vanished from it)
      // leaves the pool short of the saved refs. Starting anyway would
      // reopen a truncated session and then retire the archived draft —
      // the only complete copy. Abort and keep the draft untouched.
      const expected = writtenDraft.questionRefs?.length ?? 0;
      if (pool.length < expected) {
        haptic("error");
        toast({ title: t("qbank.next.continueIncomplete"), variant: "destructive" });
        return;
      }
      if (pool.length === 0) {
        haptic("error");
        toast({ title: t("qbank.next.continueFailed"), variant: "destructive" });
        return;
      }
      const remapped = remapSessionIndexMaps(writtenDraft, pool);
      // Land on the first prompt that is not submitted yet — that is where
      // the student left off, not back at prompt one.
      const firstOpen = pool.findIndex((q) => {
        const draft = writtenDraft.writtenDrafts?.[q.id];
        return !draft?.submitted && !draft?.evaluation;
      });
      // Await the start: it archives the displaced active session before
      // the new session exists, and only once it resolves is the draft
      // guaranteed to live somewhere other than the archived copy below.
      // If it throws, the catch keeps the archived draft intact.
      await onStartCustomSession(pool, {
        title: writtenDraft.packTitle,
        engine: writtenDraft.engine,
        // Tutor, never timed: an archived draft has no honest clock left,
        // and inventing one would turn finishing an essay into an exam.
        mode: "tutor",
        current: firstOpen >= 0 ? firstOpen : 0,
        packLang: writtenDraft.packLang,
        savedDrafts: writtenDraft.writtenDrafts,
        savedRubricState: writtenDraft.rubricState,
        savedAnswers: remapped.answers,
        savedMultiAnswers: remapped.multiAnswers,
        savedRevealed: remapped.revealed,
        savedFlagged: remapped.flagged,
        savedRatings: writtenDraft.ratings,
        savedQuestionTimes: writtenDraft.questionTimes,
        savedHighlights: remapped.highlights,
      });
      // The draft now lives in the new active session; retire the archived
      // copy so the strip does not offer the same work twice. Exiting the
      // new session re-archives it through the usual displaced-active path.
      sessions.delete(writtenDraft.id);
      haptic("success");
    } catch (error) {
      console.error("[next-action] Failed to continue written draft:", error);
      haptic("error");
      toast({ title: t("qbank.next.continueFailed"), variant: "destructive" });
    } finally {
      setBusy(null);
    }
  };

  const trainWeakest = async (family: NextActionFamily, topic: TopicStat) => {
    if (!onStartCustomSession || busy) return;
    setBusy(family);
    try {
      // Only the packs this topic was actually practiced in — loading the
      // whole catalogue to find ten questions would punish the tap.
      const familyRecords = records.filter(
        (r) => (family === "written" ? r.engine === "written" : r.engine === "quiz" || r.engine === "bank")
          && (r.tags ?? []).includes(topic.label),
      );
      const recordByKey = new Map(familyRecords.map((r) => [`${r.uid}|${r.qid}`, r]));
      const sourceUids = [...new Set(familyRecords.map((r) => r.uid))];
      const pool: PoolQuestion[] = [];
      const seen = new Set<string>();
      for (const sourceUid of sourceUids) {
        try {
          const content = await loadContentByUid(sourceUid);
          const stamped = poolContentToQuestions(content, sourceUid, content.meta.title, nodeByUid.get(sourceUid));
          for (const q of stamped) {
            const key = `${sourceUid}|${q.id}`;
            if (seen.has(key)) continue;
            if (!(q.tags ?? []).includes(topic.label)) continue;
            // Family purity: a written focus trains prompts, a quiz focus
            // trains MCQs — mixed packs contribute only their half.
            if (family === "written" ? q.correct >= 0 : q.correct < 0) continue;
            seen.add(key);
            pool.push(q);
          }
        } catch (error) {
          console.warn(`[next-action] Failed to load pack ${sourceUid}:`, error);
        }
      }
      // Wrong first, then unseen, then already-correct: the point of the
      // suggestion is fixing the weakness, not replaying the wins.
      const rank = (q: PoolQuestion) => {
        const record = recordByKey.get(`${q.sourceUid}|${q.id}`);
        if (!record) return 1;
        return record.correct ? 2 : 0;
      };
      const finalPool = pool.sort((a, b) => rank(a) - rank(b)).slice(0, TRAIN_CAPS[family]);
      if (finalPool.length === 0) {
        haptic("error");
        toast({ title: t("qbank.next.trainFailed"), variant: "destructive" });
        return;
      }
      const engine: EngineType = family === "written" ? "written" : "quiz";
      await onStartCustomSession(finalPool, {
        title: t("qbank.next.trainTitle", { topic: topic.label }),
        engine,
        mode: "tutor",
        tagsFilter: [topic.label],
      });
      haptic("success");
    } catch (error) {
      console.error("[next-action] Failed to build practice set:", error);
      haptic("error");
      toast({ title: t("qbank.next.trainFailed"), variant: "destructive" });
    } finally {
      setBusy(null);
    }
  };

  const resumeRow = showActiveResume && activeSession ? (
    <div className="flex flex-wrap items-center gap-3 rounded-xl border border-warning/30 bg-warning/5 px-3.5 py-3">
      <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-warning/15 text-warning" aria-hidden="true">
        <PlayCircle className="size-5" />
      </div>
      <div className="min-w-48 flex-1">
        <p className="text-2xs font-semibold uppercase tracking-wider text-warning">
          {activeSession.engine === "written" ? t("qbank.next.writtenDraft") : t("qbank.tracker.inProgress")}
        </p>
        <p className="truncate text-sm font-semibold text-foreground" title={activeSession.itemTitle}>
          <span dir="auto" lang={activeSession.packLang} className="[unicode-bidi:isolate]">
            {activeSession.itemTitle}
          </span>
        </p>
        <div className="mt-1.5 flex items-center gap-2.5">
          <MetricBar value={activePct} color="warning" label={t("qbank.tracker.attempted")} className="flex-1" />
          <span className="whitespace-nowrap text-2xs tabular-nums text-muted-foreground">
            {activeSession.engine === "written"
              ? t("qbank.next.drafted", { n: activeTouched, total: activeTotal })
              : `${activeTouched}/${activeTotal} ${t("qbank.tracker.attempted").toLowerCase()}`}
            {" · "}{formatPercent(lang, activePct)}
          </span>
        </div>
      </div>
      <Button
        className="min-h-11 w-full shrink-0 rounded-xl motion-safe:active:scale-[0.97] sm:w-auto"
        aria-label={`${t("qbank.tracker.continue")} — ${activeSession.itemTitle}`}
        onClick={() => {
          haptic("selection");
          if (!onResumeActive?.()) toast({ title: t("qbank.tracker.noActive") });
        }}
      >
        <Play className="me-1.5 size-4" aria-hidden="true" /> {t("qbank.tracker.continue")}
      </Button>
    </div>
  ) : showWrittenDraft && writtenDraft && draftCounts ? (
    <div className="flex flex-wrap items-center gap-3 rounded-xl border border-warning/30 bg-warning/5 px-3.5 py-3">
      <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-warning/15 text-warning" aria-hidden="true">
        <PenTool className="size-5" />
      </div>
      <div className="min-w-48 flex-1">
        <p className="text-2xs font-semibold uppercase tracking-wider text-warning">
          {t("qbank.next.writtenDraft")}
        </p>
        <p className="truncate text-sm font-semibold text-foreground" title={writtenDraft.packTitle}>
          <span dir="auto" lang={writtenDraft.packLang} className="[unicode-bidi:isolate]">
            {writtenDraft.packTitle}
          </span>
        </p>
        <div className="mt-1.5 flex items-center gap-2.5">
          <MetricBar value={draftPct} color="warning" label={t("qbank.next.writtenDraft")} className="flex-1" />
          <span className="whitespace-nowrap text-2xs tabular-nums text-muted-foreground">
            {t("qbank.next.drafted", { n: draftCounts.drafted, total: writtenDraft.totalQuestions })}
            {" · "}{formatPercent(lang, draftPct)}
          </span>
        </div>
      </div>
      <Button
        className="min-h-11 w-full shrink-0 rounded-xl motion-safe:active:scale-[0.97] sm:w-auto"
        disabled={busy !== null}
        aria-busy={busy === "draft"}
        aria-label={`${t("qbank.next.continueDraft")} — ${writtenDraft.packTitle}`}
        onClick={() => { haptic("selection"); void continueWrittenDraft(); }}
      >
        {busy === "draft"
          ? <Loader2 className="me-1.5 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
          : <Play className="me-1.5 size-4" aria-hidden="true" />}
        {t("qbank.next.continueDraft")}
      </Button>
    </div>
  ) : null;

  return (
    <section aria-label={t("qbank.next.title")} className="shrink-0 border-b border-border bg-background">
      <div className="mx-auto w-full max-w-5xl space-y-3 px-4 py-3 md:px-6 lg:px-8">
        {resumeRow}
        {focusCards.length > 0 && (
          <div className={cn("grid gap-3", focusCards.length > 1 && "sm:grid-cols-2")}>
            {focusCards.map((family) => {
              const topic = weakest[family]!;
              const Icon = family === "written" ? PenTool : ClipboardCheck;
              return (
                <div
                  key={family}
                  className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-card px-3.5 py-3"
                >
                  <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary" aria-hidden="true">
                    <Icon className="size-5" />
                  </div>
                  <div className="min-w-48 flex-1">
                    <p className="flex items-center gap-1.5 text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
                      <Target className="size-3.5" aria-hidden="true" />
                      {t(family === "written" ? "qbank.next.writtenFocus" : "qbank.next.quizFocus")}
                    </p>
                    <p className="truncate text-sm font-semibold text-foreground" title={topic.label}>
                      <span dir="auto" className="[unicode-bidi:isolate]">
                        {topic.label}
                      </span>
                    </p>
                    <p className="mt-0.5 text-2xs tabular-nums text-muted-foreground">
                      {formatPercent(lang, topic.accuracy ?? 0)} {t("qbank.tracker.accuracy").toLowerCase()}
                      {" · "}{t("qbank.tracker.attemptsCount", { n: topic.attempts })}
                    </p>
                  </div>
                  <Button
                    variant="outline"
                    className="min-h-11 w-full shrink-0 rounded-xl motion-safe:active:scale-[0.97] sm:w-auto"
                    disabled={busy !== null}
                    aria-busy={busy === family}
                    aria-label={t("qbank.next.trainAria", { topic: topic.label })}
                    onClick={() => { haptic("selection"); void trainWeakest(family, topic); }}
                  >
                    {busy === family && (
                      <Loader2 className="me-1.5 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                    )}
                    {t("qbank.next.train")}
                  </Button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
