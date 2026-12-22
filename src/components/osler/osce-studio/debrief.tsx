"use client";

import { m as Motion } from "framer-motion";
import { Activity, AlignLeft, Check, ChevronLeft, Home, Lightbulb, RefreshCw, Stethoscope, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { MOTION_TRANSITION } from "@/lib/osler/motion";
import type { OsceStation } from "@/lib/osler/types";
import { useSwipeBackDismiss } from "@/hooks/use-swipe-back-dismiss";
import { AiMarkdown } from "../ai-markdown";
import { useI18n } from "../i18n-provider";
import { EXAM_TIME, userTurnCount, type ExamResult, type TranscriptEntry } from "../osce/gemini";
import { buildAchievements } from "../osce/session-utils";
import { formatPercent } from "@/lib/number-format";

/**
 * The station debrief: score, domains, covered/missed criteria, feedback and
 * achievements. Presentational — the studio owns the phase transitions and
 * passes them in, so this screen never has to know how a session is torn down.
 */
interface OsceDebriefProps {
  result: ExamResult;
  activeCase: OsceStation;
  timerRemaining: number;
  transcript: TranscriptEntry[];
  dismissProps: ReturnType<typeof useSwipeBackDismiss>;
  onBack: () => void;
  onRetry: () => void;
  onAllScenarios: () => void;
}

export function OsceDebrief({
  result,
  activeCase,
  timerRemaining,
  transcript,
  dismissProps,
  onBack,
  onRetry,
  onAllScenarios,
}: OsceDebriefProps) {
  const { t, rtl, lang } = useI18n();
    const isDataInterp = activeCase.type === "data-interp";
    const stationDuration = activeCase.time || EXAM_TIME;
    const turnCount = userTurnCount(transcript);
    const timeUsedPct = Math.round(((stationDuration - timerRemaining) / stationDuration) * 100);
    const hp = activeCase.hiddenProfile;
    const band = result.score >= 90 ? t("osce.debrief.band.outstanding")
      : result.score >= 75 ? t("osce.debrief.band.strong")
      : result.score >= 60 ? t("osce.debrief.band.clear")
      : result.score >= 40 ? t("osce.debrief.band.improve")
      : t("osce.debrief.band.restart");

    const domainDefs = isDataInterp
      ? [
          { k: "knowledge", l: t("osce.debrief.domain.knowledge"), m: 30 },
          { k: "interpretation", l: t("osce.debrief.domain.interpretation"), m: 30 },
          { k: "reasoning", l: t("osce.debrief.domain.reasoning"), m: 25 },
          { k: "communication", l: t("osce.debrief.domain.communication"), m: 15 },
        ]
      : [
          { k: "communication", l: t("osce.debrief.domain.communication"), m: 25 },
          { k: "infoGathering", l: t("osce.debrief.domain.infoGathering"), m: 25 },
          { k: "clinicalReasoning", l: t("osce.debrief.domain.clinicalReasoning"), m: 25 },
          { k: "professionalism", l: t("osce.debrief.domain.professionalism"), m: 25 },
        ];

    const badges = buildAchievements(result, timeUsedPct, turnCount, t);

    return (
      <Motion.div
        className="fixed inset-0 z-50 bg-background overflow-y-auto osler-scroll safe-pt safe-pb"
        {...dismissProps}
      >
        <div className="max-w-3xl mx-auto px-4 md:px-8 py-8">
          <Motion.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={MOTION_TRANSITION.slow}
            className="space-y-4"
          >
            {/* Back */}
            <button
              onClick={onBack}
              className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors"
            >
              <ChevronLeft className="size-3.5 rtl-flip-x" />
              {t("osce.debrief.back")}
            </button>

            {/* Score banner */}
            <div className="relative overflow-hidden bg-card border border-border rounded-xl p-5 md:p-6">
              <div
                className="absolute top-0 start-0 end-0 h-0.5"
                style={{
                  background: `linear-gradient(${rtl ? 270 : 90}deg, ${
                    result.passed ? "var(--success)" :
                    result.score >= 40 ? "var(--warning)" :
                    "var(--destructive)"
                  }, transparent)`,
                }}
              />
              <div className="flex items-center gap-5 flex-wrap">
                <div className="size-20 rounded-full border-2 border-primary/30 bg-primary/10 flex flex-col items-center justify-center shrink-0">
                  <div className="text-2xl font-bold tracking-tight tabular-nums text-primary-bright leading-none">{result.score}</div>
                  <div className="text-2xs text-muted-foreground mt-0.5">/ 100</div>
                </div>
                <div className="flex-1 min-w-[160px]">
                  <div className="text-lg font-bold tracking-tight mb-1">{band}</div>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className={cn(
                      "text-xs font-semibold px-2 py-0.5 rounded-full border",
                      result.passed
                        ? "border-success/30 text-success bg-success-soft"
                        : "border-destructive/30 text-destructive bg-destructive-soft"
                    )}>
                      {result.passed ? t("osce.debrief.passed") : t("osce.debrief.notPassed")}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {t("osce.debrief.turnsTime", { turns: turnCount, pct: timeUsedPct })}
                    </span>
                  </div>
                </div>
              </div>
            </div>

            {/* Stats row */}
            <div className="grid grid-cols-4 gap-3">
              {[
                { val: formatPercent(lang, timeUsedPct), label: t("osce.debrief.stat.timeUsed"), color: "text-success" },
                { val: String(turnCount), label: t("osce.debrief.stat.turns"), color: "text-primary" },
                { val: String(result.asked.length), label: t("osce.debrief.stat.covered"), color: "text-success" },
                { val: String(result.missed.length), label: t("osce.debrief.stat.missed"), color: "text-destructive" },
              ].map((s) => (
                <div key={s.label} className="bg-card border border-border rounded-xl p-3 text-center">
                  <div className={cn("text-base font-bold tabular-nums", s.color)}>{s.val}</div>
                  <div className="text-2xs text-muted-foreground mt-0.5">{s.label}</div>
                </div>
              ))}
            </div>

            {/* Domain scores */}
            <div className="bg-card border border-border rounded-xl p-4">
              <p className="text-2xs uppercase tracking-wider text-muted-foreground font-bold mb-3 flex items-center gap-1.5">
                <Activity className="size-3" /> {t("osce.debrief.domainScores")}
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {domainDefs.map((dd) => {
                  const v = result.domains[dd.k] || 0;
                  const pct = (v / dd.m) * 100;
                  const q = pct >= 70 ? "good" : pct >= 40 ? "avg" : "low";
                  return (
                    <div key={dd.k}>
                      <div className="flex items-center justify-between mb-1">
                        <span className="text-xs font-medium">{dd.l}</span>
                        <span className={cn(
                          "text-xs font-bold tabular-nums",
                          q === "good" && "text-success",
                          q === "avg" && "text-warning",
                          q === "low" && "text-destructive"
                        )}>
                          {v}/{dd.m}
                        </span>
                      </div>
                      <div className="h-1.5 bg-border/40 rounded-full overflow-hidden">
                        <div
                          className={cn(
                            "h-full rounded-full transition-[border-color,box-shadow,background-color,transform,width]",
                            q === "good" && "bg-success",
                            q === "avg" && "bg-warning",
                            q === "low" && "bg-destructive"
                          )}
                          style={{ width: pct + "%" }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Feedback */}
            <div className="bg-card border border-border rounded-xl p-4">
              <p className="text-2xs uppercase tracking-wider text-muted-foreground font-bold mb-2 flex items-center gap-1.5">
                <Lightbulb className="size-3" /> {t("osce.debrief.feedback")}
              </p>
              <AiMarkdown text={result.feedback} className="text-sm leading-relaxed" />
              {hp.diagnosis && (
                <div className="mt-3 flex items-start gap-2 px-3 py-2 rounded-lg bg-primary/5 border border-primary/20 text-xs">
                  <Stethoscope className="size-3.5 text-primary shrink-0 mt-0.5" />
                  <span><strong className="text-primary">{t("osce.debrief.hiddenDiagnosis")}</strong> {hp.diagnosis}</span>
                </div>
              )}
            </div>

            {/* Criteria review */}
            <div className="bg-card border border-border rounded-xl p-4">
              <p className="text-2xs uppercase tracking-wider text-muted-foreground font-bold mb-3 flex items-center gap-1.5">
                <AlignLeft className="size-3" /> {t("osce.debrief.criteriaReview")}
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <h4 className="text-2xs font-bold uppercase tracking-wider text-success mb-2">
                    {t("osce.debrief.covered", { n: result.asked.length })}
                  </h4>
                  <div className="space-y-1">
                    {(result.asked.length ? result.asked : [t("osce.debrief.noneMatched")]).map((x, i) => (
                      <div key={i} className="flex items-start gap-2 text-xs px-2 py-1.5 rounded-md bg-success-soft border border-success/20 text-success">
                        <Check className="size-3 mt-0.5 shrink-0" /> {x}
                      </div>
                    ))}
                  </div>
                </div>
                <div>
                  <h4 className="text-2xs font-bold uppercase tracking-wider text-destructive mb-2">
                    {t("osce.debrief.missed", { n: result.missed.length })}
                  </h4>
                  <div className="space-y-1">
                    {(result.missed.length ? result.missed : [t("osce.debrief.nothingMissed")]).map((x, i) => (
                      <div key={i} className="flex items-start gap-2 text-xs px-2 py-1.5 rounded-md bg-destructive-soft border border-destructive/20 text-destructive">
                        <X className="size-3 mt-0.5 shrink-0" /> {x}
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>

            {/* Achievements */}
            {badges.length > 0 && (
              <div className="bg-card border border-border rounded-xl p-4">
                <p className="text-2xs uppercase tracking-wider text-muted-foreground font-bold mb-3">
                  {t("osce.achievement.title")}
                </p>
                <div className="flex flex-wrap gap-2">
                  {badges.map((b, i) => (
                    <div
                      key={i}
                      title={b.desc}
                      className={cn(
                        "flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold border text-foreground",
                        b.color === "gold" && "border-warning/30 bg-warning-soft",
                        b.color === "green" && "border-success/30 bg-success-soft",
                        b.color === "blue" && "border-info/30 bg-info-soft",
                        b.color === "purple" && "border-primary/30 bg-primary-soft"
                      )}
                    >
                      <b.icon
                        className={cn(
                          "size-3.5 shrink-0",
                          b.color === "gold" && "text-warning",
                          b.color === "green" && "text-success",
                          b.color === "blue" && "text-info",
                          b.color === "purple" && "text-primary-bright",
                        )}
                        aria-hidden="true"
                      />
                      <span>{b.label}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Actions */}
            <div className="flex items-center gap-3 flex-wrap">
              <button
                onClick={onBack}
                className="h-10 px-4 rounded-md border border-border text-sm font-medium hover:bg-muted/60 transition-colors flex items-center gap-2"
              >
                <ChevronLeft className="size-3.5 rtl-flip-x" /> {t("osce.debrief.back")}
              </button>
              <button
                onClick={onRetry}
                className="h-10 px-4 rounded-lg bg-primary text-primary-foreground text-sm font-medium hover:bg-primary/90 transition-colors flex items-center gap-2 active:scale-[0.98]"
              >
                <RefreshCw className="size-3.5" /> {t("osce.debrief.retry")}
              </button>
              <button
                onClick={onAllScenarios}
                className="h-10 px-4 rounded-md border border-border text-sm font-medium hover:bg-muted/60 transition-colors flex items-center gap-2"
              >
                <Home className="size-3.5" /> {t("osce.debrief.allScenarios")}
              </button>
            </div>
          </Motion.div>
        </div>
      </Motion.div>
    );
}
