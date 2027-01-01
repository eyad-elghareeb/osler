"use client";

/**
 * A lightweight "Today" companion to the streak card.
 *
 * Everything here is derived from data the app already keeps in memory — no
 * new fetches on the dashboard. Each row hides itself when empty, so a fresh
 * student gets a tiny card instead of three empty states. The exams row is
 * gated by the opt-in plugin and never triggers a network refresh from here.
 */

import * as React from "react";
import { BookOpenCheck, Target, FileBadge, ArrowUpRight } from "lucide-react";
import { storage, flashcardReview } from "@/lib/osler/storage";
import { summarizeMetrics, weakestTopics } from "@/lib/osler/metrics";
import { getCachedExamsSync, hydrateExamCache, canStartExam, EXAMS_EVENT } from "@/lib/osler/exams";
import { loadConfig } from "@/lib/osler/config";
import { useI18n } from "@/components/osler/i18n-provider";
import { useOslerRouter } from "@/lib/osler/navigation";
import { OslerCard, SectionHeading } from "@/components/osler/ui-primitives";
import { FadeIn } from "@/components/osler/motion-primitives";
import { cn } from "@/lib/utils";
import type { LucideIcon } from "lucide-react";

interface DashboardTodayProps {
  /** Bumped by the dashboard whenever stored progress changes. */
  progressRev: number;
}

function TodayRow({
  icon: Icon,
  label,
  value,
  onClick,
  tone = "primary",
}: {
  icon: LucideIcon;
  label: string;
  value: string;
  onClick?: () => void;
  tone?: "primary" | "warning" | "info";
}) {
  const { t } = useI18n();
  const iconTone = tone === "warning" ? "bg-warning-soft text-warning" : tone === "info" ? "bg-info-soft text-info" : "bg-primary-soft text-primary";
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={!onClick}
      className={cn(
        "flex w-full items-center gap-3 rounded-lg px-2 py-2 text-start transition-colors",
        onClick && "hover:bg-accent active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
      )}
    >
      <span className={cn("flex size-8 shrink-0 items-center justify-center rounded-lg", iconTone)}>
        <Icon className="size-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-2xs font-medium uppercase tracking-wider text-muted-foreground">{label}</span>
        <span className="block truncate text-sm font-semibold text-foreground" title={value}>{value}</span>
      </span>
      {onClick && <ArrowUpRight className="size-4 shrink-0 text-muted-foreground rtl-flip-x" />}
      <span className="sr-only">{t("dash.today.open")}</span>
    </button>
  );
}

export function DashboardToday({ progressRev }: DashboardTodayProps) {
  const { t } = useI18n();
  const { navigate } = useOslerRouter();
  const [examTitle, setExamTitle] = React.useState<string | null>(null);

  const due = React.useMemo(() => {
    void progressRev;
    const now = Date.now();
    return Object.values(flashcardReview.getAll()).filter((r) => r.deletedAt == null && r.dueDate <= now).length;
  }, [progressRev]);

  const weakTopic = React.useMemo(() => {
    void progressRev;
    const stats = summarizeMetrics(storage.allRecords());
    return weakestTopics(stats.topicStats, 3, 3).find((topic) => topic.accuracy != null && topic.accuracy < 80) ?? null;
  }, [progressRev]);

  React.useEffect(() => {
    let alive = true;
    let cleanup: (() => void) | undefined;
    const refresh = () => {
      const cache = getCachedExamsSync();
      const now = Date.now();
      // Use the same eligibility rule as the Exams hub, otherwise the card
      // can advertise closed, exhausted or already-started exams.
      const next = cache?.exams
        .filter((exam) => canStartExam(exam, now))
        .sort((a, b) => (a.availableFrom ?? 0) - (b.availableFrom ?? 0))[0];
      if (alive) setExamTitle(next?.title ?? null);
    };
    // getConfig() is the DEFAULT before loadConfig() resolves (child effects
    // run before ancestor effects), so gate on the resolved config instead.
    void loadConfig()
      .then((cfg) => {
        if (!alive || cfg.engines.exam?.enabled !== true) return;
        refresh();
        void hydrateExamCache().then(refresh).catch(() => undefined);
        window.addEventListener(EXAMS_EVENT, refresh);
        cleanup = () => window.removeEventListener(EXAMS_EVENT, refresh);
      })
      .catch(() => undefined);
    return () => { alive = false; cleanup?.(); };
  }, []);

  // No early return: a brand-new student with nothing due is exactly who
  // the plan row exists for.

  return (
    <FadeIn y={8} delay={0.05}>
      <OslerCard padding="roomy" className="@max-[20rem]:p-4">
        <SectionHeading icon={Target}>{t("dash.today.title")}</SectionHeading>
        <div className="mt-3 space-y-1">
          {due > 0 && (
            <TodayRow
              icon={BookOpenCheck}
              label={t("dash.qa.flashcards.title")}
              value={t("dash.today.reviewsDue", { n: due })}
              tone="warning"
              onClick={() => navigate("flashcards")}
            />
          )}
          {weakTopic && (
            <TodayRow
              icon={Target}
              label={t("dash.today.weakTitle")}
              value={t("dash.today.weakTopic", { topic: weakTopic.label, percent: weakTopic.accuracy ?? 0 })}
              onClick={() => navigate("qbank", { tab: "tracker" })}
            />
          )}
          <TodayRow
            icon={Target}
            label={t("plan.title")}
            value={t("plan.openToday")}
            onClick={() => navigate("plan")}
          />
          {examTitle && (
            <TodayRow
              icon={FileBadge}
              label={t("dash.today.examTitle")}
              value={examTitle}
              tone="info"
              onClick={() => navigate("qbank", { tab: "exams" })}
            />
          )}
        </div>
      </OslerCard>
    </FadeIn>
  );
}
