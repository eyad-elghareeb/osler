"use client";

/**
 * Question quality — per-item difficulty, discrimination, distractor uptake
 * and timing, computed from finished study sessions (question_item_stats).
 *
 * Self-loading on purpose: it is the only panel that drills into one pack, and
 * keeping its fetch inside the panel means the dashboard's range/tab machinery
 * stays untouched (the numbers are all-time, like the answer-data panel next to
 * it, so a 24h/7d/30d switch has nothing to re-fetch).
 *
 * Rows expand in place instead of opening a dialog: the detail is a few short
 * bars, it keeps the table's context on screen, and it works at 360px wide
 * without a focus trap.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, ChevronDown, Clock, ListChecks, Target } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { useI18n } from "@/components/osler/i18n-provider";
import { ChartCard, MetricBar, StatTile } from "@/components/osler/ui-primitives";
import { ChartEmpty, ChartLoading } from "@/components/osler/analytics-primitives";
import { cn } from "@/lib/utils";
import { formatNumber, formatPercent } from "@/lib/number-format";
import {
  questionQualityApi,
  type QuestionQualityItem,
  type QuestionQualityPack,
} from "@/components/osler/admin/admin-api";

type Severity = "high" | "medium" | "low";

const SEVERITY_TONE: Record<Severity, string> = {
  high: "bg-destructive/10 text-destructive border-destructive/30",
  medium: "bg-warning/10 text-warning border-warning/30",
  low: "bg-muted text-muted-foreground border-border",
};

function pct(lang: string, value: number | null): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return formatPercent(lang, Math.round(value * 100));
}

function seconds(ms: number | null): string {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return "—";
  const s = ms / 1000;
  return s >= 60 ? `${Math.round(s / 60)}m` : `${Math.round(s)}s`;
}

/** Order: worst first, then the most-attempted, so the top of the list is what
 *  a content author should look at next. */
const SEVERITY_RANK: Record<Severity, number> = { high: 0, medium: 1, low: 2 };

function compareItems(a: QuestionQualityItem, b: QuestionQualityItem): number {
  const sa = a.severity ? SEVERITY_RANK[a.severity] : 3;
  const sb = b.severity ? SEVERITY_RANK[b.severity] : 3;
  if (sa !== sb) return sa - sb;
  return b.attempts - a.attempts;
}

export function AnalyticsQuestionQualityPanel() {
  const { t, lang } = useI18n();
  const [packs, setPacks] = useState<QuestionQualityPack[] | null>(null);
  const [pack, setPack] = useState("");
  const [items, setItems] = useState<QuestionQualityItem[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [problemsOnly, setProblemsOnly] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);

  const loadPacks = useCallback(async () => {
    setFailed(false);
    try {
      const data = await questionQualityApi.packs();
      setPacks(data.packs);
      setPack((current) => current || data.packs[0]?.uid || "");
    } catch {
      setFailed(true);
      setPacks([]);
    }
  }, []);

  useEffect(() => { void loadPacks(); }, [loadPacks]);

  useEffect(() => {
    if (!pack) { setItems(null); return; }
    let cancelled = false;
    setLoading(true);
    setFailed(false);
    setExpanded(null);
    questionQualityApi.items(pack)
      .then((data) => { if (!cancelled) setItems(data.items); })
      .catch(() => { if (!cancelled) { setFailed(true); setItems([]); } })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [pack]);

  const rows = useMemo(() => {
    const list = [...(items ?? [])].sort(compareItems);
    return problemsOnly ? list.filter((item) => item.severity != null) : list;
  }, [items, problemsOnly]);

  const totals = useMemo(() => {
    const list = items ?? [];
    const flagged = list.filter((item) => item.severity != null);
    const high = list.filter((item) => item.severity === "high");
    const judged = list.filter((item) => !item.insufficientSample);
    const meanP = judged.length
      ? judged.reduce((sum, item) => sum + (item.difficulty ?? 0), 0) / judged.length
      : null;
    return { items: list.length, flagged: flagged.length, high: high.length, meanP };
  }, [items]);

  const empty = !loading && (packs?.length ?? 0) === 0;

  return (
    <ChartCard
      title={
        <span className="flex items-center gap-2">
          <Target className="size-4 text-primary" />
          {t("admin.analytics.qq.title")}
        </span>
      }
      subtitle={t("admin.analytics.qq.desc")}
    >
      {empty ? (
        <ChartEmpty
          icon={ListChecks}
          title={t("admin.analytics.qq.noPacks")}
          description={t("admin.analytics.qq.noPacksHint")}
        />
      ) : (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <label className="text-xs text-muted-foreground" htmlFor="qq-pack">
              {t("admin.analytics.qq.pack")}
            </label>
            <select
              id="qq-pack"
              value={pack}
              onChange={(e) => setPack(e.target.value)}
              className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1.5 font-mono text-xs sm:flex-none"
            >
              {(packs ?? []).map((p) => (
                <option key={p.uid} value={p.uid}>
                  {p.uid} · {formatNumber(p.attempts)}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => setProblemsOnly((v) => !v)}
              aria-pressed={problemsOnly}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs transition-colors",
                problemsOnly
                  ? "border-destructive/40 bg-destructive/10 text-destructive"
                  : "border-border text-muted-foreground hover:text-foreground",
              )}
            >
              <AlertTriangle className="size-3.5" />
              {t("admin.analytics.qq.problemOnly")}
            </button>
          </div>

          {!empty && (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <StatTile compact label={t("admin.analytics.qq.kpi.items")} value={formatNumber(totals.items)} icon={ListChecks} color="info" />
              <StatTile compact label={t("admin.analytics.qq.kpi.flagged")} value={formatNumber(totals.flagged)} icon={AlertTriangle} color={totals.flagged > 0 ? "warning" : "success"} />
              <StatTile compact label={t("admin.analytics.qq.kpi.high")} value={formatNumber(totals.high)} icon={Target} color={totals.high > 0 ? "destructive" : "success"} />
              <StatTile compact label={t("admin.analytics.qq.kpi.meanP")} value={pct(lang, totals.meanP)} icon={Target} color="primary" />
            </div>
          )}

          {loading ? (
            <ChartLoading />
          ) : failed ? (
            <ChartEmpty icon={AlertTriangle} title={t("admin.analytics.qq.error")} description={t("admin.analytics.error.unavailableTitle")} />
          ) : rows.length === 0 ? (
            <ChartEmpty
              icon={ListChecks}
              title={problemsOnly ? t("admin.analytics.qq.noProblems") : t("admin.analytics.noData")}
              description={problemsOnly ? t("admin.analytics.qq.noProblemsHint") : t("admin.analytics.qq.desc")}
            />
          ) : (
            <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border">
              {rows.map((item) => {
                const isOpen = expanded === item.itemId;
                const detailId = `analytics-qq-${item.itemId.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
                return (
                  <li key={item.itemId}>
                    <button
                      type="button"
                      onClick={() => setExpanded(isOpen ? null : item.itemId)}
                      aria-expanded={isOpen}
                      aria-controls={isOpen ? detailId : undefined}
                      className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2.5 text-start transition-colors hover:bg-muted/50 active:bg-muted/70"
                    >
                      <ChevronDown className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", isOpen && "rotate-180")} />
                      {/* Full-width on a phone: the badges and numbers beside it
                          would otherwise squeeze the id to nothing, and the id
                          is the one thing the row exists to name. */}
                      <code className="min-w-0 basis-full truncate font-mono text-xs sm:basis-0 sm:flex-1">{item.itemId}</code>
                      {item.severity && (
                        <span className={cn("shrink-0 rounded-xs border px-1.5 py-0.5 text-2xs", SEVERITY_TONE[item.severity])}>
                          {t(`admin.analytics.qq.severity.${item.severity}` as const)}
                        </span>
                      )}
                      <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                        n={formatNumber(item.attempts)}
                      </span>
                      <span className="w-12 shrink-0 text-end font-mono text-xs tabular-nums">{pct(lang, item.difficulty)}</span>
                      <span className="w-14 shrink-0 text-end font-mono text-xs tabular-nums text-muted-foreground">
                        {item.discrimination == null ? "—" : item.discrimination.toFixed(2)}
                      </span>
                    </button>

                    {isOpen && (
                      <div id={detailId} className="space-y-3 border-t border-border bg-muted/30 px-3 py-3">
                        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                          <span>{t("admin.analytics.qq.col.attempts")}: {formatNumber(item.attempts)}</span>
                          <span>{t("admin.analytics.qq.col.skip")}: {pct(lang, item.skipRate)}</span>
                          <span>{t("admin.analytics.qq.col.flag")}: {pct(lang, item.flagRate)}</span>
                          <span>{t("admin.analytics.qq.col.reveal")}: {pct(lang, item.revealRate)}</span>
                          <span className="inline-flex items-center gap-1">
                            <Clock className="size-3" />
                            {t("admin.analytics.qq.col.p50")}: {seconds(item.p50Ms)}
                          </span>
                          <span>{t("admin.analytics.qq.col.p90")}: {seconds(item.p90Ms)}</span>
                          <span>{t("admin.analytics.qq.col.mean")}: {seconds(item.meanMs)}</span>
                          <span className="inline-flex items-center gap-1">
                            {t("admin.analytics.qq.timingSource")}:{" "}
                            {item.timingSource === "ae" ? t("admin.analytics.qq.sourceAe") : t("admin.analytics.qq.sourceD1")}
                          </span>
                          {item.answers24h != null && (
                            <span>{t("admin.analytics.qq.answers24h")}: {formatNumber(item.answers24h)}</span>
                          )}
                        </div>

                        <div className="space-y-1.5">
                          <p className="text-xs font-medium">{t("admin.analytics.qq.bands")}</p>
                          <div className="flex flex-wrap gap-1.5">
                            <Badge variant="outline">{t(`admin.analytics.qq.difficulty.${item.difficultyBand}` as const)}</Badge>
                            <Badge variant="outline">{t(`admin.analytics.qq.r.${item.discriminationBand}` as const)}</Badge>
                            {item.insufficientSample && <Badge variant="outline">{t("admin.analytics.qq.insufficient")}</Badge>}
                            {item.matrixMismatch && (
                              <Badge variant="outline" className="border-warning/40 text-warning">
                                {t("admin.analytics.qq.mismatch")}
                              </Badge>
                            )}
                          </div>
                        </div>

                        <div className="space-y-1.5">
                          <p className="text-xs font-medium">{t("admin.analytics.qq.options")}</p>
                          <ul className="space-y-1.5">
                            {item.options.filter((o) => o.chosen > 0).map((o) => (
                              <li key={o.index} className="flex items-center gap-2">
                                <span className="w-24 shrink-0 font-mono text-2xs text-muted-foreground">
                                  {t("admin.analytics.qq.option", { n: String(o.index + 1) })}
                                </span>
                                <MetricBar value={o.share} max={1} color="primary" label={`${o.index + 1}`} className="min-w-16 flex-1" />
                                <span className="w-10 shrink-0 text-end font-mono text-2xs tabular-nums">{pct(lang, o.share)}</span>
                                <span className="w-20 shrink-0 text-end font-mono text-2xs tabular-nums text-muted-foreground">
                                  {t("admin.analytics.qq.upper")}: {pct(lang, o.upperShare)}
                                </span>
                              </li>
                            ))}
                          </ul>
                        </div>

                        <div className="space-y-1.5">
                          <p className="text-xs font-medium">{t("admin.analytics.qq.flags")}</p>
                          {item.flags.length === 0 ? (
                            <p className="text-xs text-muted-foreground">{t("admin.analytics.qq.healthy")}</p>
                          ) : (
                            <ul className="flex flex-wrap gap-1.5">
                              {item.flags.map((flag) => (
                                <li key={flag.code} className={cn("rounded-xs border px-1.5 py-0.5 text-2xs", SEVERITY_TONE[flag.severity])}>
                                  {t(`admin.analytics.qq.flag.${flag.code}` as const)}
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </ChartCard>
  );
}
