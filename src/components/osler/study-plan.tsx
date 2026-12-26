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

export function StudyPlan() {
  const { t } = useI18n();
  const { navigate } = useOslerRouter();
  const [exam, setExam] = React.useState<{ title: string; days: number | null } | null>(null);

  const due = React.useMemo(() => {
    const now = Date.now();
    return Object.values(flashcardReview.getAll()).filter(
      (r) => r.deletedAt == null && r.dueDate <= now,
    ).length;
  }, []);

  const weak = React.useMemo(() => {
    const stats = summarizeMetrics(storage.allRecords());
    return weakestTopics(stats.topicStats, 3, 3);
  }, []);

  React.useEffect(() => {
    let alive = true;
    let cleanup: (() => void) | undefined;
    const refresh = () => {
      const cache = getCachedExamsSync();
      const now = Date.now();
      const next = cache?.exams
        .filter((candidate) => canStartExam(candidate, now))
        .sort((a, b) => (a.availableFrom ?? 0) - (b.availableFrom ?? 0))[0];
      if (!alive) return;
      if (!next) {
        setExam(null);
        return;
      }
      const at = next.availableFrom ?? next.availableUntil ?? null;
      setExam({
        title: next.title,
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
        <PageHeader title={t("plan.title")} subtitle={t("plan.subtitle")} />
        <FadeIn y={8}>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <StatTile label={t("plan.due")} value={plan.due} icon={BookOpenCheck} color="warning" />
            <StatTile label={t("plan.weak")} value={plan.weak} icon={Target} color="destructive" />
            <StatTile label={t("plan.fresh")} value={plan.fresh} icon={Sparkles} color="info" />
            <StatTile
              label={t("plan.examIn")}
              value={exam?.days == null ? "—" : t("plan.days", { n: exam.days })}
              icon={CalendarClock}
              color="primary"
            />
          </div>
        </FadeIn>

        <FadeIn y={8} delay={0.05}>
          <OslerCard padding="roomy" className="mt-4">
            <SectionHeading icon={Target}>{t("plan.sessionTitle", { n: plan.total })}</SectionHeading>
            <p className="text-sm text-muted-foreground">
              {t(`plan.pressure.${plan.pressure}` as never)}
            </p>
            {exam && (
              <p className="mt-2 text-sm font-medium">
                {t("plan.nextExam", { title: exam.title })}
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
            <div className="mt-4 flex flex-wrap gap-2">
              <Button onClick={() => start("flashcards")} disabled={plan.due === 0}>
                {t("plan.startDue", { n: plan.due })}
              </Button>
              <Button variant="outline" onClick={() => start("qbank", "review")} disabled={plan.weak === 0}>
                {t("plan.startWeak", { n: plan.weak })}
              </Button>
              <Button variant="outline" onClick={() => start("library")} disabled={plan.fresh === 0}>
                {t("plan.startFresh", { n: plan.fresh })}
              </Button>
            </div>
          </OslerCard>
        </FadeIn>
      </div>
    </div>
  );
}
