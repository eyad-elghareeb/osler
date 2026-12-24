"use client";

/**
 * Admin Analytics — three focused themes instead of one flat accordion.
 *
 *   USAGE       → what people actually did (traffic, events, top pages, errors)
 *   PERFORMANCE → how the platform behaved (web vitals, API timings, quotas)
 *   PROGRESS    → how students are doing (content engagement, answer stats, AI)
 *
 * Each theme lazy-loads only its own endpoints and keeps the data cached when
 * you switch away, so moving between tabs is instant after the first visit.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence, m as Motion } from "framer-motion";
import {
  BookOpen,
  Cloud,
  Gauge,
  Globe,
  HelpCircle,
  Sparkles,
  Users,
  BarChart3,
  Activity,
  Target,
} from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { useToast } from "@/hooks/use-toast";
import { Badge } from "@/components/ui/badge";
import { quotaStatusOf } from "./cloudflare-quota-status";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import { MOTION_TRANSITION } from "@/lib/osler/motion";
import {
  analyticsApi,
  questionStatsApi,
  type AnalyticsAi,
  type AnalyticsApiPerformance,
  type AnalyticsContent,
  type AnalyticsErrors,
  type AnalyticsOverview,
  type AnalyticsRange,
  type AnalyticsTimeseries,
  type AnalyticsTopPages,
  type AnalyticsWebVitals,
  type CloudflareLimitsData,
  type QuestionStatsPack,
} from "@/components/osler/admin/admin-api";
import { AdminApiError } from "@/components/osler/admin/admin-api/transport";
import { SegmentedControl, SectionHeading, StatTile } from "@/components/osler/ui-primitives";
import { AnalyticsFilters } from "./analytics-filters";
import { AnalyticsOverviewTiles } from "./analytics-overview-tiles";
import { AnalyticsTimeseriesPanel } from "./analytics-timeseries-chart";
import { AnalyticsVisitorsPanel } from "./analytics-visitors";
import { AnalyticsWebVitalsPanel } from "./analytics-web-vitals";
import { AnalyticsTopPagesPanel } from "./analytics-top-pages";
import { AnalyticsErrorsPanel } from "./analytics-errors";
import { AnalyticsApiPerformancePanel } from "./analytics-api-performance";
import { AnalyticsContentPanel } from "./analytics-content";
import { AnalyticsQuestionStatsPanel } from "./analytics-question-stats";
import { AnalyticsQuestionQualityPanel } from "./analytics-question-quality";
import { AnalyticsCloudflareLimitsPanel } from "./analytics-cloudflare-limits";
import { LoadFailedState } from "@/components/osler/admin/load-failed-state";
import { SectionBoundary } from "./section-boundary";
import { AnalyticsAiPanel } from "./analytics-ai";
import { formatPercent } from "@/lib/number-format";

interface AnalyticsState {
  overview: AnalyticsOverview | null;
  /** Range-scoped total fetched by the Performance tab for its own KPI. */
  perfOverview: AnalyticsOverview | null;
  timeseries: AnalyticsTimeseries | null;
  webVitals: AnalyticsWebVitals | null;
  topPages: AnalyticsTopPages | null;
  errors: AnalyticsErrors | null;
  apiPerformance: AnalyticsApiPerformance | null;
  ai: AnalyticsAi | null;
  content: AnalyticsContent | null;
  qstatsPacks: QuestionStatsPack[] | null;
  cfLimits: CloudflareLimitsData | null;
}

const EMPTY_STATE: AnalyticsState = {
  overview: null,
  perfOverview: null,
  timeseries: null,
  webVitals: null,
  topPages: null,
  errors: null,
  apiPerformance: null,
  ai: null,
  content: null,
  qstatsPacks: null,
  cfLimits: null,
};

const SECTIONS = ["cloudflare", "volume", "performance", "trafficErrors", "ai", "content", "qstats"] as const;
type SectionId = (typeof SECTIONS)[number];
const STATIC_SECTIONS: ReadonlySet<SectionId> = new Set(["cloudflare", "content", "qstats"]);

const TABS = ["usage", "performance", "progress"] as const;
type TabId = (typeof TABS)[number];
const TAB_SECTIONS: Record<TabId, SectionId[]> = {
  usage: ["volume", "trafficErrors"],
  performance: ["performance", "cloudflare"],
  progress: ["content", "qstats", "ai"],
};

function StatusDot({ status }: { status: "healthy" | "warning" | "critical" | "exceeded" | "unchecked" }) {
  return (
    <span className={cn(
      "inline-block size-2 rounded-full shrink-0",
      status === "healthy" && "bg-success",
      status === "warning" && "bg-warning",
      (status === "critical" || status === "exceeded") && "bg-destructive animate-pulse",
      status === "unchecked" && "bg-muted-foreground/50",
    )} />
  );
}

export function AnalyticsDashboard() {
  const { t, lang } = useI18n();
  const { toast } = useToast();
  const [range, setRange] = useState<AnalyticsRange>("24h");
  const [tab, setTab] = useState<TabId>("usage");
  const [data, setData] = useState<AnalyticsState>(EMPTY_STATE);
  const [refreshing, setRefreshing] = useState(false);
  const [pending, setPending] = useState<Set<SectionId>>(new Set());
  const [failed, setFailed] = useState<Set<SectionId>>(new Set());

  const loadedStatic = useRef<Set<SectionId>>(new Set());
  const loadedRange = useRef<Partial<Record<SectionId, AnalyticsRange>>>({});
  const inFlight = useRef<Map<SectionId, { want: AnalyticsRange | "static"; token: symbol }>>(new Map());
  const rangeRef = useRef(range);
  rangeRef.current = range;

  /** The message behind a failed section, so the failure line names the
   *  request and the status instead of saying only that something went wrong. */
  const [failedDetail, setFailedDetail] = useState<Map<SectionId, string>>(() => new Map());
  /** Sections whose render threw, so a heading badge cannot claim otherwise. */
  const [crashed, setCrashed] = useState<Set<SectionId>>(() => new Set());

  const failSection = useCallback((err: unknown, id: SectionId) => {
    const status = err instanceof AdminApiError ? err.status : 0;
    const message = err instanceof Error ? err.message : String(err);
    setFailedDetail((prev) => {
      const next = new Map(prev);
      next.set(id, status ? `${status} ${message}` : message);
      return next;
    });
    toast({
      title: t(status === 503 ? "admin.analytics.error.unavailableTitle" : "admin.analytics.error.title"),
      description: err instanceof Error ? err.message : undefined,
      variant: "destructive",
    });
    setFailed((prev) => new Set(prev).add(id));
  }, [toast, t]);

  const loadSections = useCallback(async (ids: SectionId[], r: AnalyticsRange) => {
    const targets = ids.filter((id) => {
      const want = STATIC_SECTIONS.has(id) ? ("static" as const) : r;
      if (inFlight.current.get(id)?.want === want) return false;
      if (STATIC_SECTIONS.has(id)) return !loadedStatic.current.has(id);
      return loadedRange.current[id] !== r;
    });
    if (targets.length === 0) return;
    for (const id of targets) {
      inFlight.current.set(id, { want: STATIC_SECTIONS.has(id) ? "static" : r, token: Symbol(id) });
    }
    setPending((prev) => new Set([...prev, ...targets]));
    setFailed((prev) => {
      const next = new Set(prev);
      targets.forEach((id) => next.delete(id));
      return next;
    });
    await Promise.all(targets.map(async (id) => {
      const myToken = inFlight.current.get(id)?.token;
      let partial = false;
      try {
        switch (id) {
          case "cloudflare": {
            // Let failSection handle a 503/error — swallowing it marked the
            // section loaded with no data and left an infinite spinner.
            const cfLimits = await analyticsApi.cloudflareLimits();
            // This section is range-independent (a static section), so its
            // response is always applied regardless of a range switch.
            setData((d) => ({ ...d, cfLimits }));
            break;
          }
          case "volume": {
            const [overview, timeseries] = await Promise.all([
              analyticsApi.overview(r),
              analyticsApi.timeseries(r),
            ]);
            if (rangeRef.current !== r) return;
            setData((d) => ({ ...d, overview, timeseries }));
            break;
          }
          case "performance": {
            const [webVitals, apiPerformance] = await Promise.all([
              analyticsApi.webVitals(r),
              analyticsApi.apiPerformance(r, 15),
            ]);
            // The API Calls KPI needs the range-scoped total; the volume
            // section that normally fetches overview is not on this tab.
            // A 503 here must not hide the two panels that did load.
            const perfOverview = await analyticsApi.overview(r).catch(() => null);
            if (rangeRef.current !== r) return;
            if (!perfOverview) {
              // The API Calls KPI cannot be shown for this range. Clear any
              // marker from a previous range so stale panels cannot be
              // rendered under the new range label, and keep it retryable.
              delete loadedRange.current.performance;
              partial = true;
            }
            setData((d) => ({
              ...d,
              webVitals,
              apiPerformance,
              perfOverview,
            }));
            break;
          }
          case "trafficErrors": {
            const [topPages, errors] = await Promise.all([
              analyticsApi.topPages(r, 15),
              analyticsApi.errors(r, 15),
            ]);
            if (rangeRef.current !== r) return;
            setData((d) => ({ ...d, topPages, errors }));
            break;
          }
          case "ai": {
            const ai = await analyticsApi.ai(r);
            if (rangeRef.current !== r) return;
            setData((d) => ({ ...d, ai }));
            break;
          }
          case "content": {
            const content = await analyticsApi.content(15);
            setData((d) => ({ ...d, content }));
            break;
          }
          case "qstats": {
            const packs = await questionStatsApi.packs();
            setData((d) => ({ ...d, qstatsPacks: packs.packs }));
            break;
          }
        }
        if (STATIC_SECTIONS.has(id)) loadedStatic.current.add(id);
        else if (!partial) loadedRange.current[id] = r;
      } catch (err) {
        if (inFlight.current.get(id)?.token === myToken) failSection(err, id);
      } finally {
        // A stale request must not clear the marker of the newer one that
        // replaced it during a range switch — including its pending flag.
        if (inFlight.current.get(id)?.token === myToken) {
          inFlight.current.delete(id);
          setPending((prev) => {
            const next = new Set(prev);
            next.delete(id);
            return next;
          });
        }
      }
    }));
  }, [failSection]);

  useEffect(() => {
    void loadSections(TAB_SECTIONS[tab], range);
  }, [loadSections, tab, range]);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      for (const id of TAB_SECTIONS[tab]) {
        if (STATIC_SECTIONS.has(id)) loadedStatic.current.delete(id);
        else delete loadedRange.current[id];
      }
      await loadSections(TAB_SECTIONS[tab], rangeRef.current);
    } finally {
      setRefreshing(false);
    }
  }, [loadSections, tab]);

  const loading = (id: SectionId, hasData: boolean) => pending.has(id) || (!hasData && !failed.has(id));

  /** A section whose request failed renders its failure, not its empty state:
   *  the panels below treat `data == null && !loading` as "there is no data",
   *  which is a different claim from "we could not find out". */
  const gate = (id: SectionId, node: React.ReactNode) => (
    <SectionBoundary
      label={t(`admin.analytics.section.${id}`)}
      onRetry={() => void loadSections([id], range)}
      onError={() => setCrashed((prev) => (prev.has(id) ? prev : new Set(prev).add(id)))}
    >
      {failed.has(id) && !pending.has(id) ? (
        <LoadFailedState onRetry={() => void loadSections([id], range)} detail={failedDetail.get(id) ?? null} />
      ) : (
        node
      )}
    </SectionBoundary>
  );
  // The badge summarises the section, so it may only claim "healthy" when the
  // rows it summarises are actually readable. A green "All Limits Healthy"
  // over a section whose live readings failed to render asserts a conclusion
  // nothing on screen supports - the same defect as a grey badge that meant two
  // different things, only inverted.
  const sectionState = (value: unknown): string | null => {
    if (!value || typeof value !== "object") return null;
    const state = (value as Record<string, unknown>).state;
    return typeof state === "string" ? state : null;
  };
  const cfSections = data.cfLimits?.sections;
  const liveStates = cfSections
    ? [sectionState(cfSections.d1Rows), sectionState(cfSections.workerErrors), sectionState(cfSections.turnstile)]
    : [];
  const liveUnchecked =
    crashed.has("cloudflare") ||
    (!!data.cfLimits && (!cfSections || liveStates.some((state) => state !== "live" && state !== "empty")));
  // The same verdict the panel computes, so the section header badge and the
  // panel's own badges cannot say different things about the same payload.
  const cfStatus = liveUnchecked ? "unchecked" : quotaStatusOf(data.cfLimits);
  const cfBadge = data.cfLimits ? (
    <Badge variant="outline" className={cn(
      "text-2xs font-medium border gap-1",
      cfStatus === "healthy" && "bg-success-soft text-success border-success/30",
      cfStatus === "warning" && "bg-warning-soft text-warning border-warning/30",
      (cfStatus === "critical" || cfStatus === "exceeded") && "bg-destructive-soft text-destructive border-destructive/30",
      cfStatus === "unchecked" && "bg-muted text-muted-foreground border-border",
    )}>
      <StatusDot status={cfStatus} />
      {t(`admin.analytics.cf.status.${cfStatus}`)}
    </Badge>
  ) : null;

  const overview = data.overview;
  const content = data.content;
  const apiRows = data.apiPerformance?.items ?? [];

  const kpis = tab === "usage" ? [
    // These are the FIXED 24h figures, deliberately labelled as such — the
    // range-scoped totals live in AnalyticsOverviewTiles just below.
    { label: t("admin.analytics.kpi.events24h"), value: overview?.events24h ?? null, icon: Activity, color: "primary" as const },
    { label: t("admin.analytics.kpi.sessions24h"), value: overview?.sessions24h ?? null, icon: Users, color: "info" as const },
    { label: t("admin.analytics.kpi.pagesTracked"), value: data.topPages?.items?.length ?? null, icon: Globe, color: "warning" as const },
    { label: t("admin.analytics.kpi.jsErrors24h"), value: overview?.jsErrors24h ?? null, icon: BarChart3, color: "destructive" as const },
  ] : tab === "performance" ? [
    // The top-15 route table is not the total; this tab fetches its own
    // range-scoped overview so the KPI follows the selected range.
    { label: t("admin.analytics.kpi.apiCalls"), value: data.perfOverview?.apiCalls ?? null, icon: Activity, color: "primary" as const },
    { label: t("admin.analytics.kpi.webVitals"), value: data.webVitals?.metrics?.length ?? null, icon: Gauge, color: "success" as const },
    { label: t("admin.analytics.kpi.apiRoutes"), value: apiRows.length ?? null, icon: BarChart3, color: "info" as const },
    { label: t("admin.analytics.kpi.window"), value: t(`admin.analytics.range.${range}` as const), icon: Cloud, color: "warning" as const },
  ] : [
    { label: t("admin.analytics.progress.learners"), value: content?.totalUsers ?? null, icon: Users, color: "primary" as const },
    { label: t("admin.analytics.progress.attempts"), value: content?.totalAttempts ?? null, icon: BarChart3, color: "info" as const },
    { label: t("admin.analytics.progress.accuracy"), value: content?.avgAccuracy != null ? formatPercent(lang, Math.round(content.avgAccuracy)) : null, icon: Activity, color: "success" as const },
    { label: t("admin.analytics.progress.packs"), value: data.qstatsPacks?.length ?? null, icon: BookOpen, color: "warning" as const },
  ];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="text-sm text-muted-foreground max-w-2xl">{t("admin.analytics.intro")}</p>
        {/* The progress tab's AI section is range-scoped, so keep the
            selector available there too. */}
        <AnalyticsFilters
          range={range}
          onRangeChange={setRange}
          onRefresh={() => void refresh()}
          refreshing={refreshing}
          showRange
        />
      </div>

      <SegmentedControl<TabId>
        label={t("admin.analytics.title")}
        value={tab}
        options={TABS.map((id) => ({ value: id, label: t(`admin.analytics.tab.${id}` as const), icon: id === "usage" ? BarChart3 : id === "performance" ? Gauge : Users }))}
        onChange={(next) => { haptic("selection"); setTab(next); }}
        // Three Arabic tab labels overflow a 390px row at natural width;
        // let the segments share the row and wrap instead of clipping.
        className="w-full sm:w-auto [&>*]:min-w-0 [&>*]:flex-1 sm:[&>*]:flex-none"
      />

      <AnimatePresence mode="wait" initial={false}>
        <Motion.div
          key={tab}
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -4 }}
          transition={MOTION_TRANSITION.quick}
          className="space-y-5"
        >
          {/* Headline numbers move WITH their panels — no new KPI / old panel
              mismatch during the tab transition. */}
          <div className={cn("grid grid-cols-2 gap-3 md:grid-cols-4", pending.size > 0 && "opacity-70")}>
            {kpis.map((kpi) => (
              <StatTile key={kpi.label} label={kpi.label} value={kpi.value ?? "—"} icon={kpi.icon} color={kpi.color} compact />
            ))}
          </div>

          {tab === "usage" && (
            <>
              <section className="space-y-3">
                <SectionHeading icon={BarChart3}>{t("admin.analytics.section.volume")}</SectionHeading>
                <div className="space-y-4">
                  <AnalyticsOverviewTiles data={overview} />
                  {gate("volume", <AnalyticsTimeseriesPanel data={data.timeseries} loading={loading("volume", data.timeseries != null)} />)}
                  {gate("volume", <AnalyticsVisitorsPanel timeseries={data.timeseries} loading={loading("volume", data.timeseries != null)} />)}
                </div>
              </section>
              <section className="space-y-3">
                <SectionHeading icon={Globe}>{t("admin.analytics.section.trafficErrors")}</SectionHeading>
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                  {gate("trafficErrors", <AnalyticsTopPagesPanel data={data.topPages} loading={loading("trafficErrors", data.topPages != null)} />)}
                  {gate("trafficErrors", <AnalyticsErrorsPanel data={data.errors} loading={loading("trafficErrors", data.errors != null)} />)}
                </div>
              </section>
            </>
          )}

          {tab === "performance" && (
            <>
              <section className="space-y-3">
                <SectionHeading icon={Gauge}>{t("admin.analytics.section.performance")}</SectionHeading>
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                  {gate("performance", <AnalyticsWebVitalsPanel data={data.webVitals} loading={loading("performance", data.webVitals != null)} />)}
                  {gate("performance", <AnalyticsApiPerformancePanel data={data.apiPerformance} loading={loading("performance", data.apiPerformance != null)} />)}
                </div>
              </section>
              <section className="space-y-3">
                <SectionHeading icon={Cloud} actions={cfBadge}>{t("admin.analytics.section.cloudflare")}</SectionHeading>
                {gate("cloudflare", <AnalyticsCloudflareLimitsPanel data={data.cfLimits} loading={loading("cloudflare", data.cfLimits != null)} />)}
              </section>
            </>
          )}

          {tab === "progress" && (
            <>
              <section className="space-y-3">
                <SectionHeading icon={BookOpen}>{t("admin.analytics.section.content")}</SectionHeading>
                {gate("content", <AnalyticsContentPanel data={content} loading={loading("content", content != null)} />)}
              </section>
              <section className="space-y-3">
                <SectionHeading icon={HelpCircle}>{t("admin.analytics.section.qstats")}</SectionHeading>
                {gate("qstats", <AnalyticsQuestionStatsPanel packs={data.qstatsPacks} loading={loading("qstats", data.qstatsPacks != null)} />)}
              </section>
              {/* Self-loading: per-pack drill-down with its own fetch, so the
                  range/tab machinery above never re-fetches it. */}
              <section className="space-y-3">
                <SectionHeading icon={Target}>{t("admin.analytics.section.questionQuality")}</SectionHeading>
                <AnalyticsQuestionQualityPanel />
              </section>
              <section className="space-y-3">
                <SectionHeading icon={Sparkles} description={t("admin.analytics.ai.rangeNote", { range: t(`admin.analytics.range.${range}` as const) })}>
                  {t("admin.analytics.section.ai")}
                </SectionHeading>
                {gate("ai", <AnalyticsAiPanel data={data.ai} loading={loading("ai", data.ai != null)} />)}
              </section>
            </>
          )}
        </Motion.div>
      </AnimatePresence>
    </div>
  );
}
