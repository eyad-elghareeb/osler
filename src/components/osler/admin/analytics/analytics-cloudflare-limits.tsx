"use client";

import { readLocal, writeLocal } from "@/lib/osler/local";
import * as React from "react";
import { formatNumber, formatPercent } from "@/lib/number-format";
import {
  Cloud,
  Clock,
  AlertTriangle,
  CheckCircle2,
  Database,
  HardDrive,
  Cpu,
  ShieldCheck,
  Layers,
  Activity,
  Zap,
  Unplug,
  X,
} from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { Badge } from "@/components/ui/badge";
import { quotaStatusOf } from "./cloudflare-quota-status";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import type { CloudflareLimitsData, CloudflareLimitMetric } from "@/components/osler/admin/admin-api";
import { CloudflareLiveActivity } from "./analytics-cloudflare-live";
import { EmptyState, LoadingState } from "@/components/osler/ui-primitives";

interface AnalyticsCloudflareLimitsProps {
  data: CloudflareLimitsData | null;
  loading?: boolean;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const val = bytes / Math.pow(1024, i);
  return `${val < 10 ? val.toFixed(1) : Math.round(val)} ${units[i]}`;
}

function formatCountdown(ms: number): string {
  if (ms <= 0) return "0m";
  const hours = Math.floor(ms / (1000 * 60 * 60));
  const minutes = Math.floor((ms % (1000 * 60 * 60)) / (1000 * 60));
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

function getStatusColor(status: CloudflareLimitMetric["status"]): {
  text: string;
  badge: string;
  progress: string;
  icon: string;
} {
  switch (status) {
    case "exceeded":
      return {
        text: "text-destructive",
        badge: "bg-destructive-soft text-destructive border-destructive/30",
        progress: "bg-destructive",
        icon: "text-destructive",
      };
    case "critical":
      return {
        text: "text-destructive",
        badge: "bg-destructive-soft text-destructive border-destructive/30",
        progress: "bg-destructive",
        icon: "text-destructive",
      };
    case "warning":
      return {
        text: "text-warning",
        badge: "bg-warning-soft text-warning border-warning/30",
        progress: "bg-warning",
        icon: "text-warning",
      };
    case "healthy":
    default:
      return {
        text: "text-success",
        badge: "bg-success-soft text-success border-success/30",
        progress: "bg-success",
        icon: "text-success",
      };
  }
}

/** localStorage flag for the dismissible estimates notice (UI pref, same
 *  precedent as the studio view-mode / analytics opt-out flags). */
const CONNECT_BANNER_DISMISSED_KEY = "osler-cf-connect-banner-dismissed";

export function AnalyticsCloudflareLimitsPanel({ data, loading }: AnalyticsCloudflareLimitsProps) {
  const { t, lang } = useI18n();
  const [connectBannerDismissed, setConnectBannerDismissed] = React.useState(() => {
    try {
      return readLocal(CONNECT_BANNER_DISMISSED_KEY) === "1";
    } catch {
      return false;
    }
  });

  function dismissConnectBanner() {
    haptic("light");
    try {
      writeLocal(CONNECT_BANNER_DISMISSED_KEY, "1");
    } catch {}
    setConnectBannerDismissed(true);
  }

  if (loading && !data) {
    return <LoadingState label={t("admin.analytics.cf.loading")} />;
  }

  if (!data) {
    return (
      <EmptyState
        icon={Cloud}
        title={t("admin.analytics.noData")}
        description={t("admin.analytics.cf.noDataHint")}
      />
    );
  }

  const { metrics, caps, resetAt, d1Tables, safetyThrottles } = data;
  // Physical database table: core first, then the sync pool (numeric order),
  // then telemetry. Only present when the token carries D1 Read.
  const d1Databases = [...(data.d1Databases ?? [])].sort((a, b) => {
    const order = (role: string) => (role === "core" ? 0 : role === "sync" ? 1 : role === "telemetry" ? 2 : 3);
    return order(a.role) - order(b.role) || a.name.localeCompare(b.name, undefined, { numeric: true });
  });
  // Older Workers omit `connected`/`sources` — treat everything as estimated.
  const hasLiveSource = Boolean(
    data.sources && (
      data.sources.workerRequests === "live" ||
      data.sources.d1Storage === "live" ||
      data.sources.r2Storage === "live" ||
      data.sources.r2ClassAOps === "live" ||
      data.sources.r2ClassBOps === "live" ||
      data.sources.workerCpuTime === "live"
    )
  );
  const connected = data.connected === true || hasLiveSource;
  const diag = data.diagnostics;
  const cpuLive = data.sources?.workerCpuTime === "live";
  // One verdict for the whole panel. The banner and both badges read it, so
  // they cannot disagree - which they did: "All Limits Healthy" sat above the
  // warning banner because the badges trusted the Worker's status while the
  // banner evaluated the cards. See cloudflare-quota-status.ts.
  const quotaStatus = quotaStatusOf(data);
  const isApproachingLimits = quotaStatus !== "healthy";

  const msToReset = Math.max(0, resetAt - Date.now());

  return (
    <div className="space-y-6">
      {/* Top Banner: Status + UTC Countdown */}
      <div className="flex flex-wrap items-center justify-between gap-3 p-3.5 rounded-xl bg-muted/40 border border-border">
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
          <div className="size-8 rounded-lg bg-primary/10 border border-primary/20 flex items-center justify-center text-primary shrink-0">
            <Cloud className="size-4" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold text-foreground">
                {t("admin.analytics.cf.freePlan")}
              </span>
              <Badge
                variant="outline"
                className={cn("text-xs font-medium border", getStatusColor(quotaStatus).badge)}
              >
                {quotaStatus === "healthy" && <CheckCircle2 className="size-3 me-1" />}
                {quotaStatus !== "healthy" && <AlertTriangle className="size-3 me-1" />}
                {t(`admin.analytics.cf.status.${quotaStatus}`)}
              </Badge>
              <Badge
                variant="outline"
                // The badge itself is the always-visible signal, so it carries
                // the diagnosis on hover. Someone who has already dismissed
                // the banner still needs to learn *why* it is stuck on
                // "Estimated" without re-reading the docs.
                title={!connected && diag?.error ? diag.error : undefined}
                className={cn(
                  "text-xs font-medium border",
                  connected
                    ? "bg-success-soft text-success border-success/30"
                    : diag?.error
                      ? "bg-warning-soft text-warning border-warning/30"
                      : "bg-muted/60 text-muted-foreground border-border",
                )}
              >
                {connected ? <Activity className="size-3 me-1" /> : <Unplug className="size-3 me-1" />}
                {t(connected ? "admin.analytics.cf.source.live" : "admin.analytics.cf.source.estimated")}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground mt-0.5">
              {t("admin.analytics.cf.resetAtUtc")}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 text-xs text-muted-foreground bg-background/80 px-3 py-1.5 rounded-lg border border-border max-w-full">
          <Clock className="size-3.5 text-primary shrink-0" />
          <span className="truncate tabular-nums font-mono">{t("admin.analytics.cf.resetIn", { time: formatCountdown(msToReset) })}</span>
        </div>
      </div>

      {/* Connect banner when serving estimates — dismissible via the X.
          Leads with the Worker's actual diagnosis when there is one. The
          generic step list was the whole answer before, so an admin staring
          at "Estimated" after doing everything the steps said had no way to
          tell a typo from a missing scope. */}
      {!connected && !connectBannerDismissed && (
        <div className="flex items-start gap-3 p-4 rounded-xl bg-info-soft border border-info/30 text-foreground">
          <Unplug className="size-5 text-info shrink-0 mt-0.5" />
          <div className="text-xs leading-relaxed min-w-0 flex-1">
            <h3 className="font-semibold text-sm text-info mb-0.5">
              {t("admin.analytics.cf.connect.title")}
            </h3>
            {diag?.error ? (
              <>
                <p className="text-muted-foreground mb-1.5">
                  {t("admin.analytics.cf.connect.reason")}
                </p>
                <p className="rounded-lg border border-warning/30 bg-warning-soft px-2.5 py-1.5 font-mono text-2xs leading-relaxed text-warning break-words">
                  {diag.error}
                </p>
                {diag.status != null && (
                  <p className="mt-1 font-mono text-2xs text-muted-foreground">
                    {t("admin.analytics.cf.connect.httpStatus", { status: String(diag.status) })}
                  </p>
                )}
              </>
            ) : (
              <p className="text-muted-foreground mb-1.5">
                {t("admin.analytics.cf.connect.desc")}
              </p>
            )}
            <ol className="list-decimal ms-4 mt-1.5 space-y-1 text-muted-foreground">
              <li>{t("admin.analytics.cf.connect.step1")}</li>
              <li>{t("admin.analytics.cf.connect.step2")}</li>
              <li>{t("admin.analytics.cf.connect.step3")}</li>
            </ol>
            <p className="mt-1.5 font-mono text-2xs text-muted-foreground">docs/cloudflare-analytics.md</p>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="iconSm"
            onClick={dismissConnectBanner}
            aria-label={t("admin.analytics.cf.connect.dismiss")}
            title={t("admin.analytics.cf.connect.dismiss")}
            className="shrink-0 text-muted-foreground hover:text-foreground"
          >
            <X className="size-4" />
          </Button>
        </div>
      )}

      {/* Warning Banner if approaching limits */}
      {isApproachingLimits && (
        <div className="flex items-start gap-3 p-4 rounded-xl bg-warning-soft border border-warning/30 text-foreground">
          <AlertTriangle className="size-5 text-warning shrink-0 mt-0.5" />
          <div className="text-xs leading-relaxed">
            <h3 className="font-semibold text-sm text-warning mb-0.5">
              {t("admin.analytics.cf.alertTitle")}
            </h3>
            <p className="text-muted-foreground">
              {t("admin.analytics.cf.alertDesc")}
            </p>
          </div>
        </div>
      )}

      {/* Main Quota Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
        {/* 1. Workers Daily Requests */}
        <QuotaCard
          source={data.sources?.workerRequests}
          title={t("admin.analytics.cf.workerReqs")}
          subtitle={t("admin.analytics.cf.workerReqsDesc")}
          current={formatNumber(metrics.workerRequests.current)}
          limit={formatNumber(metrics.workerRequests.limit)}
          unit="reqs"
          percentage={metrics.workerRequests.percentage}
          status={metrics.workerRequests.status}
          icon={Zap}
        />

        {/* 2. D1 Database Writes */}
        <QuotaCard
          source={data.sources?.d1Writes}
          title={t("admin.analytics.cf.d1Writes")}
          subtitle={t("admin.analytics.cf.d1WritesDesc")}
          current={formatNumber(metrics.d1Writes.current)}
          limit={formatNumber(metrics.d1Writes.limit)}
          unit="writes"
          percentage={metrics.d1Writes.percentage}
          status={metrics.d1Writes.status}
          icon={Database}
          extraInfo={
            <div className="mt-3 pt-2.5 border-t border-border text-2xs text-muted-foreground space-y-1">
              {/* The label wraps and the number does not: at 820 the label
                  column squeezed to "Analytics Daily / Write Cap:" over two
                  lines while the value held its own line, which read as broken
                  rather than compact. */}
              <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
                <span className="min-w-0">{t("admin.analytics.cf.analyticsCap")}:</span>
                <span className="font-medium tabular-nums text-foreground text-end whitespace-nowrap">
                  {formatNumber(caps.analyticsWriteCap.current)} / {formatNumber(caps.analyticsWriteCap.cap)} ({formatPercent(lang, caps.analyticsWriteCap.percentage)})
                </span>
              </div>
              <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
                <span className="min-w-0">{t("admin.analytics.cf.qstatsCap")}:</span>
                <span className="font-medium tabular-nums text-foreground text-end whitespace-nowrap">
                  {formatNumber(caps.qstatsWriteCap.current)} / {formatNumber(caps.qstatsWriteCap.cap)} ({formatPercent(lang, caps.qstatsWriteCap.percentage)})
                </span>
              </div>
            </div>
          }
        />

        {/* 3. D1 Database Reads */}
        <QuotaCard
          source={data.sources?.d1Reads}
          title={t("admin.analytics.cf.d1Reads")}
          subtitle={t("admin.analytics.cf.d1ReadsDesc")}
          current={formatNumber(metrics.d1Reads.current)}
          limit={formatNumber(metrics.d1Reads.limit)}
          unit="reads"
          percentage={metrics.d1Reads.percentage}
          status={metrics.d1Reads.status}
          icon={Activity}
        />

        {/* 4. D1 Database Storage */}
        <QuotaCard
          source={data.sources?.d1Storage}
          title={t("admin.analytics.cf.d1Storage")}
          subtitle={t("admin.analytics.cf.d1StorageDesc")}
          current={formatBytes(metrics.d1Storage.current)}
          limit={formatBytes(metrics.d1Storage.limit)}
          unit=""
          percentage={metrics.d1Storage.percentage}
          status={metrics.d1Storage.status}
          icon={HardDrive}
          extraInfo={
            <div className="mt-3 pt-2.5 border-t border-border flex justify-between gap-2 text-2xs text-muted-foreground">
              <span className="min-w-0 truncate">{t("admin.analytics.cf.totalRows", { count: formatNumber(data.totalD1Rows) })}</span>
              <span className="font-medium text-foreground shrink-0">{formatBytes(data.totalD1EstimatedBytes)}</span>
            </div>
          }
        />

        {/* 5. R2 Object Storage */}
        <QuotaCard
          source={data.sources?.r2Storage}
          title={t("admin.analytics.cf.r2Storage")}
          subtitle={t("admin.analytics.cf.r2StorageDesc")}
          current={formatBytes(metrics.r2Storage.current)}
          limit={formatBytes(metrics.r2Storage.limit)}
          unit=""
          percentage={metrics.r2Storage.percentage}
          status={metrics.r2Storage.status}
          icon={Layers}
          extraInfo={
            <div className="mt-3 pt-2.5 border-t border-border text-2xs text-muted-foreground space-y-1">
              <div className="flex justify-between gap-2">
                <span className="min-w-0">{t("admin.analytics.cf.r2ClassA")}:</span>
                <span className="font-medium tabular-nums text-foreground text-end shrink-0">
                  {formatNumber(metrics.r2ClassAOps.current)} / 1M ({formatPercent(lang, metrics.r2ClassAOps.percentage)})
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="min-w-0">{t("admin.analytics.cf.r2ClassB")}:</span>
                <span className="font-medium tabular-nums text-foreground text-end shrink-0">
                  {formatNumber(metrics.r2ClassBOps.current)} / 10M ({formatPercent(lang, metrics.r2ClassBOps.percentage)})
                </span>
              </div>
            </div>
          }
        />

        {/* 6. Worker Execution CPU & Subrequests */}
        <QuotaCard
          source={data.sources?.workerCpuTime}
          title={t("admin.analytics.cf.cpuLimit")}
          subtitle={t("admin.analytics.cf.cpuLimitDesc")}
          current={cpuLive ? `${metrics.workerCpuTime.current} ms` : `${data.executionLatency.p50 ?? "—"} ms`}
          limit={cpuLive ? "10 ms CPU" : t("admin.analytics.cf.latencyMedian")}
          unit=""
          percentage={cpuLive ? metrics.workerCpuTime.percentage : 0}
          status={metrics.workerCpuTime.status}
          icon={Cpu}
          badgeText={cpuLive ? undefined : t("admin.analytics.cf.p95badge", { ms: data.executionLatency.p95 ?? "—" })}
          extraInfo={
            <div className="mt-3 pt-2.5 border-t border-border text-2xs text-muted-foreground space-y-1">
              <div className="flex justify-between gap-2">
                <span className="min-w-0">{t("admin.analytics.cf.latencySpread")}</span>
                <span className="font-medium tabular-nums text-foreground text-end shrink-0">
                  {data.executionLatency.p50 ?? "—"}ms / {data.executionLatency.p95 ?? "—"}ms
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="min-w-0">{t("admin.analytics.cf.subrequests")}:</span>
                <span className="font-medium tabular-nums text-success text-end shrink-0">
                  {t("admin.analytics.cf.subrequestsBounded")}
                </span>
              </div>
            </div>
          }
        />
      </div>

      {/* The three questions the quota cards cannot answer: is it failing,
          are visitors being turned away, did the deploy land. */}
      <CloudflareLiveActivity sections={data.sections} />

      {/* D1 Tables & Safety Throttles Row */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 min-w-0">
        {/* D1 Storage & Row Breakdown */}
        <div className="rounded-xl border border-border bg-card p-4 min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <h3 className="text-sm font-semibold text-foreground flex items-center gap-2 min-w-0">
              <Database className="size-4 text-primary shrink-0" />
              <span className="truncate">{t("admin.analytics.cf.d1Breakdown")}</span>
            </h3>
            <span className="text-xs text-muted-foreground tabular-nums shrink-0">
              {t("admin.analytics.cf.totalSize", { size: formatBytes(data.d1MeasuredBytes ?? data.totalD1EstimatedBytes) })}
              {(data.d1Shards ?? 1) > 1 ? ` · ${t("admin.analytics.cf.d1ShardCount", { count: data.d1Shards ?? 1 })}` : ""}
              {data.d1MeasuredBytes != null ? ` · ${t("admin.analytics.cf.d1Measured")}` : ""}
            </span>
          </div>
          <div className="max-h-64 overflow-auto rounded-lg border border-border">
            <table className="w-full min-w-[600px] text-xs">
              {/* Opaque thead: this table scrolls under a sticky header, so a
                  translucent bg lets rows bleed through the column labels. */}
              <thead className="bg-muted text-muted-foreground sticky top-0 border-b border-border">
                <tr>
                  <th className="py-2 px-3 text-start font-medium">{t("admin.analytics.cf.col.table")}</th>
                  <th className="py-2 px-3 text-start font-medium">{t("admin.analytics.cf.col.shard")}</th>
                  <th className="py-2 px-3 text-end font-medium">{t("admin.analytics.cf.col.rows")}</th>
                  <th className="py-2 px-3 text-end font-medium">{t("admin.analytics.cf.col.size")}</th>
                  <th className="py-2 px-3 text-end font-medium">{t("admin.analytics.cf.col.retention")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {d1Tables.map((tbl) => (
                  <tr key={tbl.table} className="hover:bg-muted/30">
                    <td className="py-1.5 px-3 font-mono text-2xs text-foreground">{tbl.table}</td>
                    <td className="py-1.5 px-3 font-mono text-2xs text-muted-foreground">{tbl.shard ?? "core"}</td>
                    <td className="py-1.5 px-3 text-end tabular-nums text-muted-foreground">{formatNumber(tbl.rowCount)}</td>
                    <td className="py-1.5 px-3 text-end tabular-nums text-muted-foreground">{formatBytes(tbl.estimatedBytes)}</td>
                    <td className="py-1.5 px-3 text-end text-2xs text-muted-foreground">{tbl.retention}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {d1Databases.length > 0 ? (
            <div className="mt-4">
              <div className="flex items-center justify-between mb-2">
                <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  {t("admin.analytics.cf.d1Databases")}
                </h4>
                <span className="text-2xs text-muted-foreground tabular-nums">
                  {t("admin.analytics.cf.d1StorageDesc")}
                </span>
              </div>
              <div className="overflow-x-auto osler-scroll-x rounded-lg border border-border">
              <table className="w-full min-w-[460px] text-xs">
                <thead className="bg-muted text-muted-foreground border-b border-border">
                  <tr>
                    <th className="py-1.5 px-3 text-start font-medium">{t("admin.analytics.cf.col.database")}</th>
                    <th className="py-1.5 px-3 text-start font-medium">{t("admin.analytics.cf.col.role")}</th>
                    <th className="py-1.5 px-3 text-end font-medium">{t("admin.analytics.cf.col.size")}</th>
                    <th className="py-1.5 px-3 text-end font-medium w-[32%]">{t("admin.analytics.cf.col.usage")}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {d1Databases.map((db) => {
                    const limit = data.d1DatabaseLimitBytes ?? 500 * 1024 * 1024;
                    const share = db.bytes / limit;
                    const pct = Math.min(100, Math.round(share * 1000) / 10);
                    return (
                      <tr key={db.name} className="hover:bg-muted/30">
                        <td className="py-1.5 px-3 font-mono text-2xs text-foreground">{db.name}</td>
                        <td className="py-1.5 px-3 font-mono text-2xs text-muted-foreground">{db.role}</td>
                        <td className="py-1.5 px-3 text-end tabular-nums text-muted-foreground">{formatBytes(db.bytes)}</td>
                        <td className="py-1.5 px-3">
                          <div className="flex items-center gap-2">
                            <div className="h-1.5 flex-1 rounded-full bg-muted overflow-hidden">
                              <div
                                className={`h-full rounded-full ${share >= 1 ? "bg-destructive" : share >= 0.85 ? "bg-warning" : "bg-primary"}`}
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                            <span className="text-2xs tabular-nums text-muted-foreground w-10 text-end">{formatPercent(lang, pct)}</span>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              </div>
            </div>
          ) : null}
        </div>

        {/* Safety Defenses & Throttles */}
        <div className="rounded-xl border border-border bg-card p-4 min-w-0">
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-sm font-semibold text-foreground flex items-center gap-2 min-w-0">
              <ShieldCheck className="size-4 text-success shrink-0" />
              <span className="truncate">{t("admin.analytics.cf.safetyThrottles")}</span>
            </h3>
          </div>
          <div className="max-h-64 overflow-auto rounded-lg border border-border">
            <table className="w-full min-w-[460px] text-xs">
              {/* Opaque thead: sticky + translucent bg showed scrolled rows
                  through the header (column labels overlapping body text). */}
              <thead className="bg-muted text-muted-foreground sticky top-0 border-b border-border">
                <tr>
                  <th className="py-2 px-3 text-start font-medium">{t("admin.analytics.cf.col.defense")}</th>
                  <th className="py-2 px-3 text-start font-medium">{t("admin.analytics.cf.col.threshold")}</th>
                  <th className="py-2 px-3 text-end font-medium">{t("admin.analytics.cf.col.protects")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {safetyThrottles.map((sec, idx) => (
                  <tr key={idx} className="hover:bg-muted/30">
                    <td className="py-2 px-3 font-medium text-foreground flex items-center gap-1.5">
                      <span className="size-1.5 rounded-full bg-success inline-block shrink-0" />
                      {sec.name}
                    </td>
                    <td className="py-2 px-3 font-mono text-2xs text-muted-foreground">{sec.threshold}</td>
                    <td className="py-2 px-3 text-end text-2xs text-muted-foreground">{sec.protectedQuota}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}

interface QuotaCardProps {
  title: string;
  subtitle: string;
  current: string;
  limit: string;
  unit: string;
  percentage: number;
  status: CloudflareLimitMetric["status"];
  icon: React.ElementType;
  extraInfo?: React.ReactNode;
  /** Overrides the `{percentage}%` badge — used when the headline number has
   *  no quota to percent against (e.g. client-measured latency). */
  badgeText?: string;
  /** Where this number came from. Each card states it, because "estimated"
   *  on the D1 write counter is a different risk from "estimated" on R2
   *  storage and the one global badge could not say which card it meant. */
  source?: "live" | "estimated";
}

function QuotaCard({
  title,
  subtitle,
  current,
  limit,
  percentage,
  status,
  icon: Icon,
  extraInfo,
  badgeText,
  source,
}: QuotaCardProps) {
  const { t, lang } = useI18n();
  const colors = getStatusColor(status);

  return (
    <div className="rounded-xl border border-border bg-card p-4 min-w-0 transition-[border-color,box-shadow,background-color,transform,width] hover:border-primary/30">
      <div className="flex items-start justify-between gap-2 mb-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <Icon className={cn("size-4 shrink-0", colors.icon)} />
            <h4 className="text-sm font-semibold tracking-tight text-foreground truncate">{title}</h4>
          </div>
          {/* Two lines, not one: the subtitle names the limit the card exists to
              communicate ("10ms CPU time limit per request"), and a single clamped
              line cut it to "10ms CPU time limit per..." at 820 - truncating the
              one fact the card is for. */}
          <p className="text-2xs text-muted-foreground mt-0.5 line-clamp-2">{subtitle}</p>
          {source ? (
            <span
              className={cn(
                "inline-block mt-1 rounded-xs border px-1 py-px text-2xs font-medium",
                source === "live"
                  ? "border-success/30 bg-success-soft text-success"
                  : "border-border bg-muted/60 text-muted-foreground",
              )}
            >
              {t(source === "live" ? "admin.analytics.cf.chip.live" : "admin.analytics.cf.chip.estimated")}
            </span>
          ) : null}
        </div>
        <Badge
          variant="outline"
          className={cn("text-2xs font-bold tabular-nums shrink-0", colors.badge)}
        >
          {badgeText ?? formatPercent(lang, percentage)}
        </Badge>
      </div>

      <div className="my-2.5">
        <div className="flex items-baseline justify-between gap-2 text-xs mb-1.5">
          <span className="font-bold text-base tabular-nums text-foreground truncate">{current}</span>
          <span className="text-muted-foreground tabular-nums text-xs shrink-0">/ {limit}</span>
        </div>
        <Progress value={Math.min(100, percentage)} className="h-1.5" />
      </div>

      {extraInfo}
    </div>
  );
}

