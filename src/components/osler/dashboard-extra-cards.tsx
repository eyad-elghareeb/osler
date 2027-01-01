"use client";

/**
 * Opt-in dashboard cards, added from Settings → Dashboard. None of them
 * ships visible: the student turns each one on, so unlike the default
 * sections they render an honest empty state instead of hiding themselves
 * when there is nothing to show — a card the student asked for must not
 * silently vanish.
 *
 * Every number here is derived from data the app already keeps on the
 * device (flashcard reviews, tracker tasks, question records, notes, the
 * cached exam list). No new fetches, no invented aggregates.
 */

import * as React from "react";
import {
  ArrowUpRight,
  BookOpenCheck,
  CalendarClock,
  FileBadge,
  ListTodo,
  NotebookPen,
  Target,
  TrendingDown,
} from "lucide-react";
import { flashcardReview, notes, storage, tracker, type NoteRecord } from "@/lib/osler/storage";
import { summarizeMetrics, weakestTopics } from "@/lib/osler/metrics";
import { getCachedExamsSync, hydrateExamCache, canStartExam, EXAMS_EVENT } from "@/lib/osler/exams";
import { loadConfig } from "@/lib/osler/config";
import { todayLocal } from "@plugins/study-tracker/src/lib/logic";
import { dateLocale } from "@/lib/osler/i18n";
import { formatPercent } from "@/lib/number-format";
import { useI18n } from "@/components/osler/i18n-provider";
import { useOslerRouter } from "@/lib/osler/navigation";
import { OslerCard, SectionHeading } from "@/components/osler/ui-primitives";
import { Skeleton } from "@/components/ui/skeleton";
import { FadeIn } from "@/components/osler/motion-primitives";
import { cn } from "@/lib/utils";
import type { LucideIcon } from "lucide-react";
import type { ExamSummary } from "@/lib/osler/cloud";

interface ExtraCardProps {
  /** Bumped by the dashboard whenever stored progress changes. */
  progressRev: number;
}

function CardShell({
  icon,
  title,
  children,
}: {
  icon: LucideIcon;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <FadeIn y={8} delay={0.05}>
      <OslerCard padding="roomy" className="mb-6 @max-[20rem]:p-4">
        <SectionHeading icon={icon}>{title}</SectionHeading>
        <div className="mt-3">{children}</div>
      </OslerCard>
    </FadeIn>
  );
}

function EmptyLine({ children }: { children: React.ReactNode }) {
  return <p className="text-sm text-muted-foreground">{children}</p>;
}

/** While a card's data is still loading it says so with the shared shimmer,
 *  never with its empty state — "no exams" and "not loaded yet" are
 *  different facts, and the empty line flashing first reads as the former. */
function LoadingLines() {
  return (
    <div className="space-y-2" aria-hidden="true">
      <Skeleton className="h-4 w-2/3" />
      <Skeleton className="h-4 w-1/2" />
    </div>
  );
}

function LinkRow({
  icon: Icon,
  label,
  value,
  tone = "primary",
  onClick,
}: {
  icon: LucideIcon;
  label: string;
  value: string;
  tone?: "primary" | "warning" | "info";
  onClick: () => void;
}) {
  const { t } = useI18n();
  const iconTone =
    tone === "warning"
      ? "bg-warning-soft text-warning"
      : tone === "info"
        ? "bg-info-soft text-info"
        : "bg-primary-soft text-primary";
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full items-center gap-3 rounded-lg px-2 py-2 text-start transition-colors hover:bg-accent active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
    >
      <span className={cn("flex size-8 shrink-0 items-center justify-center rounded-lg", iconTone)}>
        <Icon className="size-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-2xs font-medium uppercase tracking-wider text-muted-foreground">{label}</span>
        <span className="block truncate text-sm font-semibold text-foreground" title={value}>{value}</span>
      </span>
      <ArrowUpRight className="size-4 shrink-0 text-muted-foreground rtl-flip-x" />
      <span className="sr-only">{t("dash.today.open")}</span>
    </button>
  );
}

/** Flashcards due now + tracker tasks due today or overdue. */
export function DashboardDueCard({ progressRev }: ExtraCardProps) {
  const { t } = useI18n();
  const { navigate } = useOslerRouter();
  const { dueReviews, dueTasks } = React.useMemo(() => {
    void progressRev;
    const now = Date.now();
    const today = todayLocal();
    return {
      dueReviews: Object.values(flashcardReview.getAll()).filter(
        (r) => r.deletedAt == null && r.dueDate <= now,
      ).length,
      dueTasks: tracker.liveRecords("it-").filter(
        (r): r is Extract<typeof r, { dueDate: string | null }> =>
          "dueDate" in r && r.status !== "done" && r.dueDate != null && r.dueDate <= today,
      ).length,
    };
  }, [progressRev]);

  return (
    <CardShell icon={BookOpenCheck} title={t("dash.section.due")}>
      {dueReviews === 0 && dueTasks === 0 ? (
        <EmptyLine>{t("dash.extra.dueEmpty")}</EmptyLine>
      ) : (
        <div className="space-y-1">
          {dueReviews > 0 && (
            <LinkRow
              icon={BookOpenCheck}
              label={t("dash.qa.flashcards.title")}
              value={t("dash.today.reviewsDue", { n: dueReviews })}
              tone="warning"
              onClick={() => navigate("flashcards")}
            />
          )}
          {dueTasks > 0 && (
            <LinkRow
              icon={ListTodo}
              label={t("dash.insight.tasks")}
              value={t("dash.insight.tasksCount", { n: dueTasks })}
              onClick={() => navigate("study-tracker")}
            />
          )}
        </div>
      )}
    </CardShell>
  );
}

/** The three weakest topics with enough attempts to mean something. */
export function DashboardWeakTopicsCard({ progressRev }: ExtraCardProps) {
  const { t, lang } = useI18n();
  const { navigate } = useOslerRouter();
  const topics = React.useMemo(() => {
    void progressRev;
    const stats = summarizeMetrics(storage.allRecords());
    return weakestTopics(stats.topicStats, 3, 3).filter(
      (topic) => topic.accuracy != null && topic.accuracy < 80,
    );
  }, [progressRev]);

  return (
    <CardShell icon={TrendingDown} title={t("dash.section.weak")}>
      {topics.length === 0 ? (
        <EmptyLine>{t("dash.extra.weakEmpty")}</EmptyLine>
      ) : (
        <div className="space-y-1">
          {topics.map((topic) => (
            <button
              key={topic.label}
              type="button"
              onClick={() => navigate("qbank", { tab: "tracker" })}
              className="flex w-full items-center gap-3 rounded-lg px-2 py-2 text-start transition-colors hover:bg-accent active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-semibold text-foreground" title={topic.label}>
                  {topic.label}
                </span>
                <span className="mt-1.5 block h-1.5 overflow-hidden rounded-full bg-muted/60">
                  <span
                    className="block h-full rounded-full bg-warning"
                    style={{ width: `${Math.max(0, Math.min(100, topic.accuracy ?? 0))}%` }}
                  />
                </span>
              </span>
              <span className="shrink-0 text-sm font-semibold tabular-nums text-warning">
                {formatPercent(lang, topic.accuracy ?? 0)}
              </span>
              <span className="sr-only">{t("dash.today.open")}</span>
            </button>
          ))}
        </div>
      )}
    </CardShell>
  );
}

/** Exams the student can start now, then the next scheduled ones. */
export function DashboardExamsCard() {
  const { t, lang } = useI18n();
  const { navigate } = useOslerRouter();
  const [exams, setExams] = React.useState<ExamSummary[] | null>(null);
  const [examsOff, setExamsOff] = React.useState(false);

  React.useEffect(() => {
    let alive = true;
    let cleanup: (() => void) | undefined;
    const refresh = () => {
      const cache = getCachedExamsSync();
      const now = Date.now();
      // Same eligibility rule as the Exams hub for the open ones; scheduled
      // exams join only while their window has not already closed.
      const open = (cache?.exams ?? []).filter((exam) => canStartExam(exam, now));
      const upcoming = (cache?.exams ?? []).filter(
        (exam) =>
          exam.status === "active" &&
          exam.availableFrom != null &&
          exam.availableFrom > now &&
          (exam.availableUntil == null || exam.availableUntil > now),
      );
      const next = [...open, ...upcoming.sort((a, b) => (a.availableFrom ?? 0) - (b.availableFrom ?? 0))].slice(0, 3);
      if (alive) setExams(next);
    };
    // getConfig() is the DEFAULT before loadConfig() resolves, so gate on
    // the resolved config instead of flashing exams on a disabled instance.
    void loadConfig()
      .then((cfg) => {
        if (!alive) return;
        if (cfg.engines.exam?.enabled !== true) {
          // "No exams right now" would be a lie on an instance with the
          // exam engine off; say which fact it is.
          setExamsOff(true);
          setExams([]);
          return;
        }
        refresh();
        void hydrateExamCache().then(refresh).catch(() => undefined);
        window.addEventListener(EXAMS_EVENT, refresh);
        cleanup = () => window.removeEventListener(EXAMS_EVENT, refresh);
      })
      .catch(() => { if (alive) setExams([]); });
    return () => { alive = false; cleanup?.(); };
  }, []);

  const now = Date.now();
  return (
    <CardShell icon={FileBadge} title={t("dash.section.exams")}>
      {exams === null ? (
        <LoadingLines />
      ) : exams.length === 0 ? (
        <EmptyLine>{t(examsOff ? "dash.extra.examsDisabled" : "dash.extra.examsEmpty")}</EmptyLine>
      ) : (
        <div className="space-y-1">
          {exams.map((exam) => {
            const scheduled = exam.availableFrom != null && exam.availableFrom > now;
            const when = scheduled
              ? new Intl.DateTimeFormat(dateLocale(lang), { dateStyle: "medium", timeStyle: "short" }).format(exam.availableFrom as number)
              : t("dash.extra.examOpenNow");
            return (
              <LinkRow
                key={exam.id}
                icon={scheduled ? CalendarClock : FileBadge}
                label={when}
                value={exam.title}
                tone="info"
                onClick={() => navigate("qbank", { tab: "exams" })}
              />
            );
          })}
        </div>
      )}
    </CardShell>
  );
}

/** The most recently edited notes. */
export function DashboardNotesCard() {
  const { t } = useI18n();
  const { navigate } = useOslerRouter();
  const [recent, setRecent] = React.useState<NoteRecord[] | null>(null);

  React.useEffect(() => {
    let alive = true;
    const load = () => {
      void notes.list()
        .then((all) => { if (alive) setRecent(all.slice(0, 3)); })
        .catch(() => { if (alive) setRecent([]); });
    };
    load();
    window.addEventListener("osler-notes-changed", load);
    return () => { alive = false; window.removeEventListener("osler-notes-changed", load); };
  }, []);

  return (
    <CardShell icon={NotebookPen} title={t("dash.section.notes")}>
      {recent === null ? (
        <LoadingLines />
      ) : recent.length === 0 ? (
        <EmptyLine>{t("dash.extra.notesEmpty")}</EmptyLine>
      ) : (
        <div className="space-y-1">
          {(recent ?? []).map((note) => (
            <LinkRow
              key={note.id}
              icon={NotebookPen}
              label={note.packTitle ?? t("dash.extra.noteLabel")}
              value={note.title || t("dash.extra.untitledNote")}
              onClick={() => navigate("notes", { note: note.id })}
            />
          ))}
        </div>
      )}
    </CardShell>
  );
}

/** Estimated study minutes per day over the last seven days. */
export function DashboardWeeklyCard({ progressRev }: ExtraCardProps) {
  const { t, lang } = useI18n();
  const days = React.useMemo(() => {
    void progressRev;
    return summarizeMetrics(storage.allRecords()).byDay.slice(-7);
  }, [progressRev]);
  const total = Math.round(days.reduce((sum, day) => sum + day.minutes, 0));
  const max = Math.max(1, ...days.map((day) => day.minutes));
  const weekday = new Intl.DateTimeFormat(dateLocale(lang), { weekday: "narrow" });

  return (
    <CardShell icon={Target} title={t("dash.section.weekly")}>
      {total === 0 ? (
        <EmptyLine>{t("dash.extra.weeklyEmpty")}</EmptyLine>
      ) : (
        <div>
          <p className="text-sm text-muted-foreground">
            {t("dash.extra.weeklyTotal", { n: total })}
          </p>
          <div
            className="mt-3 flex h-24 items-end gap-2"
            role="img"
            aria-label={`${t("dash.insight.studyCurve")}: ${t("dash.extra.weeklyTotal", { n: total })}`}
          >
            {days.map((day) => (
              <div key={day.date} className="flex min-w-0 flex-1 flex-col items-center gap-1.5">
                <span className="text-2xs tabular-nums text-muted-foreground">
                  {Math.round(day.minutes)}
                </span>
                <span
                  className={cn(
                    "w-full max-w-10 rounded-t-md",
                    day.minutes > 0 ? "bg-primary" : "bg-muted",
                  )}
                  style={{ height: `${Math.max(4, (day.minutes / max) * 56)}px` }}
                />
                <span className="text-2xs text-muted-foreground">
                  {weekday.format(new Date(`${day.date}T12:00:00`))}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </CardShell>
  );
}
