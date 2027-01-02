"use client";

/**
 * Question analytics for the content editor.
 *
 * The worker already stores anonymous per-question CHOICE counts for QBank
 * sessions. This dialog resolves the pack's manifest uid, fetches those raw
 * counts through the admin endpoint (which deliberately has no minimum-sample
 * gate), and joins them to the editor's live answer key. That join is what
 * turns "choice distribution" into "% correct" — and lets an admin spot an
 * always-wrong question or a stale answer key before publishing.
 *
 * All numbers are aggregates; nothing here is written back automatically.
 */

import * as React from "react";
import { AlertTriangle, BarChart3, CircleCheck, Loader2, Target } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { useI18n } from "@/components/osler/i18n-provider";
import { choiceLetter } from "@/lib/osler/i18n";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import { MetricBar, StatTile } from "@/components/osler/ui-primitives";
import {
  questionStatsApi,
  type AdminQuestionStatsDetail,
  type ContentObject,
} from "@/components/osler/admin/admin-api";
import { studentPathOf, contentTypeToFolder } from "@/components/osler/admin/content-studio/types";
import { flattenTree, loadCategoryTrees } from "@/lib/osler/content";
import { formatPercent } from "@/lib/number-format";

const MIN_SAMPLE = 5;

type QuestionRow = {
  id: string;
  stem: string;
  correct: number;
  options: string[];
};

function extractQuestions(parsed: any): QuestionRow[] {
  const out: QuestionRow[] = [];
  const add = (q: any) => {
    if (!q || typeof q !== "object" || !Number.isInteger(q.correct) || q.correct < 0) return;
    const options = Array.isArray(q.options) ? q.options : Array.isArray(q.choices) ? q.choices : [];
    if (!options.length) return;
    out.push({
      id: String(q.id ?? ""),
      stem: String(q.question ?? q.stem ?? "").trim(),
      correct: q.correct,
      options,
    });
  };
  if (Array.isArray(parsed?.questions)) parsed.questions.forEach(add);
  // EMQ stems carry only the answer index; the option list lives on the set.
  if (Array.isArray(parsed?.emqs)) parsed.emqs.forEach((set: any) =>
    (set.stems ?? []).forEach((stem: any) => add({ ...stem, options: set.options })),
  );
  if (Array.isArray(parsed?.passages)) parsed.passages.forEach((passage: any) => (passage.questions ?? []).forEach(add));
  return out.filter((row) => row.id);
}

/** The manifest uid is the key qstats were written under. Prefer the real
 *  manifest node (its engine prefix can differ from the D1 content type);
 *  fall back to the same buildUid rule when the pack is not published yet. */
async function resolvePackUid(obj: ContentObject): Promise<string | null> {
  const path = studentPathOf(obj);
  if (!path) return null;
  // `published_r2_key` includes the category; `target_path` does not. Only
  // strip the leading segment when it really is the category, otherwise a
  // path like `cardiology/acs` loses its first real folder.
  const category = contentTypeToFolder(obj.content_type);
  let rel = path.replace(/\/+$/, "");
  if (rel.startsWith(`${category}/`)) rel = rel.slice(category.length + 1);
  const parts = rel.split("/").filter(Boolean);
  const folder = parts.length > 1 && parts[parts.length - 1].includes(".")
    ? parts.slice(0, -1).join("/")
    : parts.join("/");
  try {
    const trees = await loadCategoryTrees();
    // Multiple engine trees share the qbank manifest — search only the trees
    // this content type can belong to so a same-named pack in another engine
    // cannot win the lookup.
    const keys = obj.content_type === "mixed"
      ? ["quiz", "bank", "written"]
      : [obj.content_type];
    for (const key of keys) {
      const node = flattenTree(trees[key] ?? []).find(
        (n) => n.path.replace(/\/$/, "") === folder,
      );
      if (node) return node.uid;
    }
  } catch {
    // Manifest unavailable — the derived uid below is still a good guess.
  }
  if (!folder) return null; // category-root pack with no manifest node to match
  // Mirror the manifest generator's buildUid: underscores are significant.
  const sanitize = (s: string) => s.toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9_-]/g, "");
  return `${obj.content_type}-${folder.split("/").map(sanitize).join("-")}`;
}

export interface ContentQuestionStatsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  obj: ContentObject | null;
  /** The editor's CURRENT parsed body (may be unsaved). */
  parsed: unknown;
  /** Scroll the editor to the question row and close this dialog. */
  onFixQuestion: (qid: string) => void;
}

export function ContentQuestionStatsDialog({
  open,
  onOpenChange,
  obj,
  parsed,
  onFixQuestion,
}: ContentQuestionStatsDialogProps) {
  const { t, lang } = useI18n();
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [detail, setDetail] = React.useState<AdminQuestionStatsDetail | null>(null);
  // Guard against one frame of the previous pack's numbers when the editor
  // switches objects while this dialog stays mounted.
  const [detailObjId, setDetailObjId] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!open || !obj) return;
    let cancelled = false;
    setDetail(null);
    setError(null);
    setLoading(true);
    void (async () => {
      try {
        const uid = await resolvePackUid(obj);
        if (!uid) {
          if (!cancelled) setError(t("admin.content.qstats.noPack"));
          return;
        }
        const result = await questionStatsApi.detail(uid);
        if (!cancelled) { setDetail(result); setDetailObjId(obj.id); }
      } catch {
        if (!cancelled) setError(t("admin.content.qstats.error"));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [open, obj, t]);

  const visibleDetail = detailObjId === (obj?.id ?? null) ? detail : null;
  const questions = React.useMemo(() => extractQuestions(parsed), [parsed]);

  type DerivedRow = QuestionRow & {
    responses: number;
    correctPct: number | null;
    distribution: number[];
    flags: string[];
  };

  const rows = React.useMemo<DerivedRow[]>(() => questions.map((q) => {
    const stat = visibleDetail?.stats[q.id];
    const responses = stat?.t ?? 0;
    const counts = stat?.c ?? [];
    const correctPct = responses > 0
      ? Math.round(((counts[q.correct] ?? 0) / responses) * 100)
      : null;
    const distribution = q.options.map((_, i) =>
      responses > 0 ? Math.round(((counts[i] ?? 0) / responses) * 100) : 0,
    );
    const flags: string[] = [];
    if (responses >= MIN_SAMPLE && correctPct === 0) flags.push(t("admin.content.qstats.alwaysWrong"));
    // oc === 0 is legacy/unknown, not "changed". Option-set drift already has
    // its own flag — don't also accuse the answer key when a new option was
    // appended and the correct index moved into it.
    if (stat && stat.oc > 0 && stat.oc !== q.options.length) flags.push(t("admin.content.qstats.optionsChanged"));
    // `c` is dense only up to the highest observed choice: a correct option
    // nobody ever picked is "always wrong", NOT an invalid key.
    if (q.correct >= q.options.length) flags.push(t("admin.content.qstats.badKey"));
    return { ...q, responses, correctPct, distribution, flags };
  }), [questions, visibleDetail, t]);

  const withData = rows.filter((r) => r.responses > 0);
  const flagged = rows.filter((r) => r.flags.length > 0);
  const avgCorrect = withData.length > 0
    ? Math.round(withData.reduce((sum, r) => sum + (r.correctPct ?? 0), 0) / withData.length)
    : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent aria-describedby={undefined} className="flex max-h-[88dvh] sm:max-w-4xl flex-col gap-0 p-0 safe-screen">
        <DialogHeader className="shrink-0 border-b border-border px-4 py-3">
          <DialogTitle className="flex items-center gap-2 text-sm font-semibold">
            <BarChart3 className="size-4 text-primary" />
            {t("admin.content.qstats.title")}
          </DialogTitle>
          <p className="text-xs text-muted-foreground">{t("admin.content.qstats.note")}</p>
        </DialogHeader>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto osler-scroll p-4">
          {loading ? (
            <div role="status" aria-label={t("common.loading")} className="flex items-center justify-center py-12">
              <Loader2 aria-hidden className="size-6 animate-spin text-muted-foreground" />
            </div>
          ) : error ? (
            <div role="alert" className="flex flex-col items-center gap-2 py-12 text-center">
              <AlertTriangle aria-hidden className="size-8 text-warning" />
              <p className="text-sm font-medium">{t("admin.content.qstats.error")}</p>
              <p className="max-w-sm text-xs text-muted-foreground">{error}</p>
            </div>
          ) : rows.length === 0 ? (
            <p className="py-12 text-center text-sm text-muted-foreground">
              {t("admin.content.qstats.noQuestions")}
            </p>
          ) : (
            <>
              <div className="grid grid-cols-3 gap-2">
                <StatTile compact label={t("admin.content.qstats.withData")} value={withData.length} icon={BarChart3} />
                <StatTile compact label={t("admin.content.qstats.avgCorrect")} value={avgCorrect == null ? "—" : formatPercent(lang, avgCorrect)} icon={Target} color="success" />
                <StatTile compact label={t("admin.content.qstats.flagged")} value={flagged.length} icon={AlertTriangle} color={flagged.length ? "warning" : "primary"} />
              </div>

              {withData.length === 0 && (
                <p className="py-6 text-center text-sm text-muted-foreground">
                  {t("admin.content.qstats.noData")}
                </p>
              )}

              <ul className="space-y-2">
                {rows.map((row, rowIndex) => (
                  <li key={`${row.id || "row"}-${rowIndex}`} className={cn(
                    "rounded-xl border p-3",
                    row.flags.length ? "border-warning/30 bg-warning-soft" : "border-border bg-card",
                  )}>
                    <div className="flex items-start gap-2">
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium" dir="auto">{row.stem || row.id}</p>
                        <p className="font-mono text-2xs text-muted-foreground">
                          {row.id} · {t("admin.content.qstats.responses", { n: String(row.responses) })}
                        </p>
                      </div>
                      <Button variant="ghost" size="iconSm" onClick={() => {
                        haptic("selection");
                        // Close first, then scroll on the next frame — Radix
                        // restores focus to the trigger on close, which would
                        // otherwise scroll the editor straight back.
                        onOpenChange(false);
                        requestAnimationFrame(() => onFixQuestion(row.id));
                      }} title={t("admin.content.qstats.fix")} aria-label={t("admin.content.qstats.fix")}>
                        <CircleCheck className="size-3.5" />
                      </Button>
                    </div>

                    {row.correctPct != null && (
                      <div className="mt-2 flex items-center gap-2">
                        <span className={cn(
                          "w-12 shrink-0 text-xs font-semibold tabular-nums",
                          row.correctPct === 0 ? "text-destructive" : "text-success",
                        )}>
                          {formatPercent(lang, row.correctPct)}
                        </span>
                        <MetricBar
                          value={row.correctPct}
                          color={row.correctPct === 0 ? "destructive" : row.correctPct < 40 ? "warning" : "success"}
                          label={t("admin.content.qstats.correct", { n: String(row.correctPct) })}
                          className="flex-1"
                        />
                      </div>
                    )}

                    {row.responses > 0 && (
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {row.distribution.map((pct, i) => (
                          <Badge key={i} variant="outline" className={cn(
                            "tabular-nums",
                            i === row.correct && "border-success/30 bg-success-soft text-success",
                          )}>
                            {choiceLetter(i, obj?.language === "ar" ? "ar" : "en")} {formatPercent(lang, pct)}
                          </Badge>
                        ))}
                      </div>
                    )}

                    {row.flags.length > 0 && (
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {row.flags.map((flag) => (
                          <Badge key={flag} variant="outline" className="border-warning/30 bg-warning-soft text-warning">
                            {flag}
                          </Badge>
                        ))}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
