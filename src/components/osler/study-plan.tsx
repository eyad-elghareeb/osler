"use client";

/**
 * Today's study plan: one session sized from due reviews, weak topics and
 * the next exam. Everything derives from data already on the device, so
 * the page works offline and never fetches on open.
 */

import * as React from "react";
import { BookOpenCheck, CalendarClock, Sparkles, Target } from "lucide-react";
import { storage, flashcardReview } from "@/lib/osler/storage";
import { summarizeMetrics, weakestTopics } from "@/lib/osler/metrics";
import { getCachedExamsSync, hydrateExamCache, canStartExam, EXAMS_EVENT } from "@/lib/osler/exams";
import { loadConfig } from "@/lib/osler/config";
import { buildStudyPlan } from "@/lib/osler/study-plan";
import { useI18n } from "@/components/osler/i18n-provider";
import { useOslerRouter } from "@/lib/osler/navigation";
import { haptic } from "@/lib/osler/native";
import { PageHeader, OslerCard, SectionHeading, StatTile } from "@/components/osler/ui-primitives";
import { FadeIn } from "@/components/osler/motion-primitives";
import { Button } from "@/components/ui/button";
import { PluginActionMenu } from "@plugins/_host/action-menu";

/** A topic only counts as weak below this accuracy; 95% is not a weakness. */
const WEAK_ACCURACY_CEILING = 80;

export function StudyPlan() {
  const { t } = useI18n();
  const { navigate } = useOslerRouter();
  const [exam, setExam] = React.useState<{ title: string; days: number | null; closing: boolean } | null>(null);
  const [dataRev, setDataRev] = React.useState(0);

  // Due/weak must survive hydration and sync: opening /plan directly used to
  // freeze whatever the empty pre-hydration cache said, forever.
  React.useEffect(() => {
    const bump = () => setDataRev((rev) => rev + 1);
    const unsubHydrated = storage.onHydrated(bump);
    const unsubProgress = storage.subscribe(bump);
    window.addEventListener("osler-flashcard-changed", bump);
    return () => {
      unsubHydrated();
      unsubProgress();
      window.removeEventListener("osler-flashcard-changed", bump);
    };
  }, []);

  const due = React.useMemo(() => {
    void dataRev;
    const now = Date.now();
    return Object.values(flashcardReview.getAll()).filter(
      (r) => r.deletedAt == null && r.dueDate <= now,
    ).length;
  }, [dataRev]);

  const weak = React.useMemo(() => {
    void dataRev;
    const stats = summarizeMetrics(storage.allRecords());
    return weakestTopics(stats.topicStats, 3, 3).filter(
      (topic) => topic.accuracy != null && topic.accuracy < WEAK_ACCURACY_CEILING,
    );
  }, [dataRev]);

  React.useEffect(() => {
    let alive = true;
    let cleanup: (() => void) | undefined;
    const refresh = () => {
      const cache = getCachedExamsSync();
      const now = Date.now();
      const exams = cache?.exams ?? [];
      const attemptsLeft = (candidate: (typeof exams)[number]) =>
        candidate.status === "active" &&
        !candidate.myActiveAttempt &&
        (candidate.attemptsPolicy !== "single" || candidate.myAttempts === 0) &&
        (candidate.maxAttempts == null || candidate.myAttempts < candidate.maxAttempts);
      // The next exam is the next one that STARTS. Filtering by
      // canStartExam inverted this: it only accepts exams that already
      // opened, so pressure was permanently "imminent" and a real exam in
      // three days was invisible.
      const upcoming = exams
        .filter((candidate) => attemptsLeft(candidate) && candidate.availableFrom != null && candidate.availableFrom > now)
        .sort((a, b) => (a.availableFrom ?? 0) - (b.availableFrom ?? 0))[0];
      // No future start: an already-open exam only creates pressure when its
      // deadline is actually close, not for a term-long practice window.
      const closing = exams
        .filter((candidate) =>
          canStartExam(candidate, now) &&
          candidate.availableUntil != null &&
          candidate.availableUntil > now &&
          candidate.availableUntil - now <= 14 * 86_400_000)
        .sort((a, b) => (a.availableUntil ?? 0) - (b.availableUntil ?? 0))[0];
      // Whichever date bites first: an exam closing tomorrow outranks one
      // starting in two months.
      const next = closing && (!upcoming || (closing.availableUntil ?? Infinity) < (upcoming.availableFrom ?? Infinity))
        ? closing
        : upcoming;
      if (!alive) return;
      if (!next) {
        setExam(null);
        return;
      }
      const isClosing = next === closing;
      const at = isClosing ? next.availableUntil : next.availableFrom;
      setExam({
        title: next.title,
        closing: isClosing,
        days: at == null ? null : Math.max(0, Math.ceil((at - now) / 86_400_000)),
      });
    };
    void loadConfig()
      .then((cfg) => {
        if (!alive || cfg.engines.exam?.enabled !== true) return;
        refresh();
        void hydrateExamCache().then(refresh).catch(() => undefined);
        window.addEventListener(EXAMS_EVENT, refresh);
        cleanup = () => window.removeEventListener(EXAMS_EVENT, refresh);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      cleanup?.();
    };
  }, []);

  const plan = buildStudyPlan({
    dueReviews: due,
    weakTopics: weak.length,
    daysToExam: exam?.days ?? null,
  });

  const start = (view: "flashcards" | "qbank" | "library", tab?: string) => {
    haptic("light");
    navigate(view, tab ? { tab } : undefined);
  };

  return (
    <div className="osler-page">
      <div className="osler-page__inner">
        <PageHeader
          title={t("plan.title")}
          subtitle={t("plan.subtitle")}
          actions={
            /* Generic plugin actions (plan.actions): renders only when
               an installed plugin consented to ui.planActions; no
               context rides — plan counts, weak topics and exam
               pressure never leave Osler. Hidden in restricted
               sessions by the shared menu. */
            <PluginActionMenu surface="plan" context={{}} />
          }
        />
        <FadeIn y={8}>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <StatTile label={t("plan.due")} value={plan.due} icon={BookOpenCheck} color="warning" />
            <StatTile label={t("plan.weak")} value={plan.weak} icon={Target} color="destructive" />
            <StatTile label={t("plan.fresh")} value={plan.fresh} icon={Sparkles} color="info" />
            <StatTile
              label={t(exam?.closing ? "plan.examClosesIn" : "plan.examIn")}
              value={exam?.days == null ? "—" : t("plan.days", { n: exam.days })}
              icon={CalendarClock}
              color="primary"
            />
          </div>
        </FadeIn>

        <FadeIn y={8} delay={0.05}>
          <OslerCard padding="roomy" className="mt-4">
            <SectionHeading icon={Target}>{t("plan.sessionTitle", { n: plan.total })}</SectionHeading>
            {plan.total === 0 ? (
              <p className="text-sm text-muted-foreground">{t("plan.empty")}</p>
            ) : (
              <p className="text-sm text-muted-foreground">
                {t(`plan.pressure.${plan.pressure}` as never)}
              </p>
            )}
            {due > plan.due && (
              <p className="mt-1 text-xs text-muted-foreground">
                {t("plan.dueTotal", { n: due })}
              </p>
            )}
            {exam && (
              <p className="mt-2 text-sm font-medium">
                {t(exam.closing ? "plan.closingExam" : "plan.nextExam", { title: exam.title })}
              </p>
            )}
            {weak.length > 0 && (
              <ul className="mt-3 space-y-1 text-sm">
                {weak.map((topic) => (
                  <li key={topic.label} className="flex items-center justify-between gap-3">
                    <span className="min-w-0 truncate">{topic.label}</span>
                    <span className="shrink-0 tabular-nums text-muted-foreground">
                      {t("dash.today.weakTopic", { topic: "", percent: topic.accuracy ?? 0 }).replace(/^\s*·\s*/, "")}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {/* The primary fill belongs to the first slice that can
                actually start. It used to sit on due reviews
                unconditionally, so a student with nothing due saw a
                faded disabled primary button as the loudest element and
                the actionable library session as a quiet outline. */}
            <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:flex-wrap">
              <Button
                className="w-full sm:w-auto"
                variant={plan.due > 0 ? "default" : "outline"}
                onClick={() => start("flashcards")}
                disabled={plan.due === 0}
              >
                {t("plan.startDue", { n: plan.due })}
              </Button>
              <Button
                className="w-full sm:w-auto"
                variant={plan.due === 0 && plan.weak > 0 ? "default" : "outline"}
                onClick={() => start("qbank", "tracker")}
                disabled={plan.weak === 0}
              >
                {t("plan.startWeak", { n: plan.weak })}
              </Button>
              <Button
                className="w-full sm:w-auto"
                variant={plan.due === 0 && plan.weak === 0 && plan.fresh > 0 ? "default" : "outline"}
                onClick={() => start("library")}
                disabled={plan.fresh === 0}
              >
                {t("plan.startFresh", { n: plan.fresh })}
              </Button>
            </div>
          </OslerCard>
        </FadeIn>
      </div>
    </div>
  );
}
