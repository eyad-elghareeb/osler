"use client";

/**
 * Q-Bank next actions for the hub landing pane, rendered through the
 * shared NextActionStrip shell (@/components/osler/next-action-strip).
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
import { ClipboardCheck, PenTool, PlayCircle, Target } from "lucide-react";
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
import { NextActionStrip } from "@/components/osler/next-action-strip";
import { haptic } from "@/lib/osler/native";
import { formatPercent } from "@/lib/number-format";
import { remapSessionIndexMaps, type PackEntry, type SessionData, type StartCustomSession } from "./shared";

const TRAIN_CAPS: Record<NextActionFamily, number> = { quiz: 10, written: 5 };

export function QbankNextActionStrip({
  className,
  activeSession,
  resumable,
  onResumeActive,
  writtenDraft,
  weakest,
  records,
  items,
  onStartCustomSession,
}: {
  /** Placement spacing from the host tab (the strip now sits last, under
   *  the tab's content, so the host owns the gap above it). */
  className?: string;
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
    <NextActionStrip
      icon={PlayCircle}
      eyebrow={activeSession.engine === "written" ? t("qbank.next.writtenDraft") : t("qbank.tracker.inProgress")}
      title={activeSession.itemTitle}
      titleLang={activeSession.packLang}
      progress={{
        value: activePct,
        label: t("qbank.tracker.attempted"),
        detail: (
          <>
            {activeSession.engine === "written"
              ? t("qbank.next.drafted", { n: activeTouched, total: activeTotal })
              : `${activeTouched}/${activeTotal} ${t("qbank.tracker.attempted").toLowerCase()}`}
            {" · "}{formatPercent(lang, activePct)}
          </>
        ),
      }}
      actionLabel={t("qbank.tracker.continue")}
      actionAriaLabel={`${t("qbank.tracker.continue")} — ${activeSession.itemTitle}`}
      onAction={() => {
        if (!onResumeActive?.()) toast({ title: t("qbank.tracker.noActive") });
      }}
    />
  ) : showWrittenDraft && writtenDraft && draftCounts ? (
    <NextActionStrip
      icon={PenTool}
      eyebrow={t("qbank.next.writtenDraft")}
      title={writtenDraft.packTitle}
      titleLang={writtenDraft.packLang}
      progress={{
        value: draftPct,
        label: t("qbank.next.writtenDraft"),
        detail: (
          <>
            {t("qbank.next.drafted", { n: draftCounts.drafted, total: writtenDraft.totalQuestions })}
            {" · "}{formatPercent(lang, draftPct)}
          </>
        ),
      }}
      actionLabel={t("qbank.next.continueDraft")}
      actionAriaLabel={`${t("qbank.next.continueDraft")} — ${writtenDraft.packTitle}`}
      actionBusy={busy === "draft"}
      actionDisabled={busy !== null}
      onAction={() => { void continueWrittenDraft(); }}
    />
  ) : null;

  return (
    <section aria-label={t("qbank.next.title")} className={cn("space-y-4", className)}>
        {resumeRow}
        {focusCards.length > 0 && (
          <div className={cn("grid gap-4", focusCards.length > 1 && "sm:grid-cols-2")}>
            {focusCards.map((family) => {
              const topic = weakest[family]!;
              return (
                <NextActionStrip
                  key={family}
                  tone="neutral"
                  icon={family === "written" ? PenTool : ClipboardCheck}
                  eyebrow={t(family === "written" ? "qbank.next.writtenFocus" : "qbank.next.quizFocus")}
                  eyebrowIcon={Target}
                  title={topic.label}
                  description={
                    <>
                      {formatPercent(lang, topic.accuracy ?? 0)} {t("qbank.tracker.accuracy").toLowerCase()}
                      {" · "}{t("qbank.tracker.attemptsCount", { n: topic.attempts })}
                    </>
                  }
                  descriptionClassName="text-2xs"
                  actionLabel={t("qbank.next.train")}
                  actionAriaLabel={t("qbank.next.trainAria", { topic: topic.label })}
                  actionIcon={null}
                  actionVariant="outline"
                  actionBusy={busy === family}
                  actionDisabled={busy !== null}
                  onAction={() => { void trainWeakest(family, topic); }}
                />
              );
            })}
          </div>
        )}
    </section>
  );
}
