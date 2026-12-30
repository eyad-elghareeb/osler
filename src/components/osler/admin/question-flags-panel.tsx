"use client";

/**
 * Suspicious-question flags: questions almost nobody answers correctly,
 * auto-flagged by the worker (question-flags.ts) from tutor and exam
 * aggregates separately. This panel is the workflow: review the stats,
 * jump into the editor (the same resolution the ticket dialog uses),
 * then confirm a real problem, mark it fixed, or hide it as a false
 * positive — which stays hidden permanently until manually reopened
 * from the hidden tab. Threshold, minimum attempts and the instance
 * on/off switch are instance-admin settings; scoped staff see and act
 * only inside their own cohorts (the Worker enforces it).
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import {
  CircleCheck, EyeOff, Flag, Loader2, Pencil, RefreshCw, Save,
  TriangleAlert,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { useI18n } from "@/components/osler/i18n-provider";
import { EmptyState, LoadingState } from "@/components/osler/ui-primitives";
import { choiceLetter, dateLocale, type StringKey } from "@/lib/osler/i18n";
import { formatNumber, formatPercent } from "@/lib/number-format";
import { cn } from "@/lib/utils";
import { useToast } from "@/hooks/use-toast";
import { haptic } from "@/lib/osler/native";
import { loadNodeByUid } from "@/lib/osler/content";
import { rovingKeyDown } from "@/lib/osler/roving-focus";
import {
  adminApi, errText, questionFlagsApi,
  type QuestionFlagList, type QuestionFlagRow, type QuestionFlagStatus,
} from "@/components/osler/admin/admin-api";

type Tab = "active" | "confirmed" | "fixed" | "false_positive" | "all";

const TABS: Array<{ id: Tab; labelKey: StringKey }> = [
  { id: "active", labelKey: "admin.questionFlags.tab.active" },
  { id: "confirmed", labelKey: "admin.questionFlags.tab.confirmed" },
  { id: "fixed", labelKey: "admin.questionFlags.tab.fixed" },
  { id: "false_positive", labelKey: "admin.questionFlags.tab.false_positive" },
  { id: "all", labelKey: "admin.questionFlags.tab.all" },
];

const STATUS_BADGE: Record<QuestionFlagStatus, string> = {
  open: "bg-warning-soft text-warning border-warning/30",
  confirmed: "bg-destructive-soft text-destructive border-destructive/30",
  fixed: "bg-success-soft text-success border-success/30",
  false_positive: "bg-muted text-muted-foreground border-border",
};

function flagKey(flag: QuestionFlagRow): string {
  return [flag.source, flag.cohortId, flag.semesterId, flag.packUid, flag.itemId].join("|");
}

export function QuestionFlagsPanel() {
  const { t, lang } = useI18n();
  const { toast } = useToast();
  const router = useRouter();
  const [tab, setTab] = useState<Tab>("active");
  const [data, setData] = useState<QuestionFlagList | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [recomputing, setRecomputing] = useState(false);
  const [notes, setNotes] = useState<Record<string, string>>({});
  // Settings draft, seeded from the server on every load.
  const [enabledDraft, setEnabledDraft] = useState(true);
  const [thresholdDraft, setThresholdDraft] = useState("10");
  const [minDraft, setMinDraft] = useState("30");
  const [savingSettings, setSavingSettings] = useState(false);

  const load = useCallback(async (which: Tab) => {
    setLoading(true);
    try {
      const next = await questionFlagsApi.list(which);
      setData(next);
      setLoadError(null);
      setEnabledDraft(next.settings.enabled);
      setThresholdDraft(String(Math.round(next.settings.threshold * 1000) / 10));
      setMinDraft(String(next.settings.minAttempts));
      setNotes(Object.fromEntries(next.flags.map((flag) => [flagKey(flag), flag.note ?? ""])));
    } catch (err) {
      setLoadError(errText(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(tab);
  }, [load, tab]);

  const counts = data?.counts;
  const tabCount = (id: Tab): number | null => {
    if (!counts) return null;
    if (id === "active") return counts.open + counts.confirmed;
    if (id === "all") return counts.open + counts.confirmed + counts.fixed + counts.false_positive;
    return counts[id];
  };

  const pct = useCallback(
    (fraction: number) => formatPercent(lang, Math.round(fraction * 1000) / 10),
    [lang],
  );

  const applyStatus = async (flag: QuestionFlagRow, status: QuestionFlagStatus, note?: string | null) => {
    const key = flagKey(flag);
    setBusyKey(key);
    haptic("selection");
    try {
      await questionFlagsApi.setStatus(flag, status, note);
      haptic("success");
      toast({ title: t("admin.questionFlags.statusSaved") });
      await load(tab);
    } catch (err) {
      haptic("error");
      toast({ title: t("admin.questionFlags.actionFailed"), description: errText(err), variant: "destructive" });
    } finally {
      setBusyKey(null);
    }
  };

  const saveSettings = async () => {
    const threshold = Number(thresholdDraft);
    const minAttempts = Number(minDraft);
    if (!Number.isFinite(threshold) || threshold <= 0 || threshold >= 100
      || !Number.isInteger(minAttempts) || minAttempts < 1) {
      haptic("error");
      toast({ title: t("admin.questionFlags.actionFailed"), variant: "destructive" });
      return;
    }
    setSavingSettings(true);
    haptic("selection");
    try {
      await questionFlagsApi.updateSettings({
        enabled: enabledDraft,
        threshold: threshold / 100,
        minAttempts,
      });
      haptic("success");
      toast({ title: t("admin.questionFlags.settings.saved") });
      await load(tab);
    } catch (err) {
      haptic("error");
      toast({ title: t("admin.questionFlags.actionFailed"), description: errText(err), variant: "destructive" });
    } finally {
      setSavingSettings(false);
    }
  };

  const recompute = async () => {
    setRecomputing(true);
    haptic("selection");
    try {
      const result = await questionFlagsApi.recompute();
      if (result.disabled) {
        toast({ title: t("admin.questionFlags.recomputeDisabled") });
      } else {
        haptic("success");
        toast({
          title: t("admin.questionFlags.recomputeDone", {
            created: formatNumber(result.created),
            reopened: formatNumber(result.reopened),
            scanned: formatNumber(result.scanned),
          }),
        });
      }
      await load(tab);
    } catch (err) {
      haptic("error");
      toast({ title: t("admin.questionFlags.actionFailed"), description: errText(err), variant: "destructive" });
    } finally {
      setRecomputing(false);
    }
  };

  /** Edit-question jump, the ticket way: a managed pack opens by id;
   *  otherwise packUid → manifest node → data file → managed object or
   *  raw editor, focused on the item. */
  const openInEditor = async (flag: QuestionFlagRow) => {
    const key = flagKey(flag);
    setBusyKey(key);
    haptic("selection");
    try {
      const focus = `&focus=${encodeURIComponent(flag.itemId)}`;
      // Exam packs and managed tutor packs are content objects already.
      try {
        const managed = await adminApi.getContent(flag.packUid);
        if (managed?.id) {
          router.push(`/admin/content?id=${encodeURIComponent(managed.id)}${focus}`);
          return;
        }
      } catch {
        // Not a managed object id — resolve through the manifest below.
      }
      const node = await loadNodeByUid(flag.packUid).catch(() => null);
      let candidates = (node?.files ?? []).map((f) => `content-files/qbank/${node!.path}${f}`);
      if (node && candidates.length === 0) {
        const listing = await adminApi.listR2Keys(`qbank/${node.path}`).catch(() => null);
        candidates = (listing?.items ?? []).map((it) => it.key).filter((k) => k.endsWith(".json"));
      }
      if (candidates.length > 1) {
        for (const candidate of candidates) {
          const body = await adminApi.getR2Content(candidate).catch(() => null);
          if (body?.body.includes(`"${flag.itemId}"`)) {
            candidates = [candidate];
            break;
          }
        }
      }
      const fileKey = candidates[0];
      if (fileKey) {
        const lookup = await adminApi.lookupByR2Key(fileKey).catch(() => null);
        if (lookup?.found && lookup.object) {
          router.push(`/admin/content?id=${encodeURIComponent(lookup.object.id)}${focus}`);
        } else {
          router.push(`/admin/content/raw?key=${encodeURIComponent(fileKey)}${focus}`);
        }
        return;
      }
      haptic("error");
      toast({ title: t("admin.questionFlags.editResolveFailed"), variant: "destructive" });
    } finally {
      setBusyKey(null);
    }
  };

  const settings = data?.settings;
  const ruleText = useMemo(() => {
    if (!settings) return "";
    return t("admin.questionFlags.rule", {
      min: formatNumber(settings.minAttempts),
      threshold: pct(settings.threshold),
    });
  }, [settings, t, pct]);

  if (loading && !data) return <LoadingState />;
  if (loadError && !data) {
    return (
      <EmptyState
        icon={TriangleAlert}
        title={t("admin.questionFlags.loadFailed")}
        description={loadError}
        actions={(
          <Button type="button" className="min-h-11" onClick={() => void load(tab)}>
            {t("admin.questionFlags.refresh")}
          </Button>
        )}
      />
    );
  }
  if (!data || !settings) return <LoadingState />;

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">{ruleText}</p>

      {!settings.enabled ? (
        <Card className="flex flex-row items-start gap-3 border-warning/40 bg-warning-soft p-4">
          <EyeOff className="mt-0.5 size-5 shrink-0 text-warning" />
          <p className="text-sm text-foreground">{t("admin.questionFlags.disabledBanner")}</p>
        </Card>
      ) : null}

      <Card className="space-y-4 p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-base font-semibold">{t("admin.questionFlags.settings.title")}</h2>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={recomputing}
              onClick={() => void recompute()}
            >
              {recomputing ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}
              {recomputing ? t("admin.questionFlags.recomputing") : t("admin.questionFlags.recompute")}
            </Button>
            <Button
              type="button"
              variant="ghost"
              className="min-h-11"
              disabled={loading}
              onClick={() => { haptic("selection"); void load(tab); }}
            >
              <RefreshCw className={cn("size-4", loading && "animate-spin")} />
              {t("admin.questionFlags.refresh")}
            </Button>
          </div>
        </div>

        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <p className="text-sm font-medium">{t("admin.questionFlags.settings.enabled")}</p>
            <p className="mt-1 text-xs text-muted-foreground">{t("admin.questionFlags.settings.enabledDesc")}</p>
          </div>
          <Switch
            checked={enabledDraft}
            disabled={!data.canConfigure || savingSettings}
            aria-label={t("admin.questionFlags.settings.enabled")}
            onCheckedChange={(checked) => { haptic("selection"); setEnabledDraft(checked); }}
          />
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <label className="block">
            <span className="text-sm font-medium">{t("admin.questionFlags.settings.threshold")}</span>
            <Input
              type="number"
              inputMode="decimal"
              min={1}
              max={99}
              step={1}
              className="mt-2 min-h-11"
              value={thresholdDraft}
              disabled={!data.canConfigure || savingSettings}
              onChange={(event) => setThresholdDraft(event.target.value)}
            />
            <span className="mt-1 block text-xs text-muted-foreground">
              {t("admin.questionFlags.settings.thresholdDesc")}
            </span>
          </label>
          <label className="block">
            <span className="text-sm font-medium">{t("admin.questionFlags.settings.minAttempts")}</span>
            <Input
              type="number"
              inputMode="numeric"
              min={1}
              step={1}
              className="mt-2 min-h-11"
              value={minDraft}
              disabled={!data.canConfigure || savingSettings}
              onChange={(event) => setMinDraft(event.target.value)}
            />
            <span className="mt-1 block text-xs text-muted-foreground">
              {t("admin.questionFlags.settings.minAttemptsDesc")}
            </span>
          </label>
        </div>

        {data.canConfigure ? (
          <Button type="button" className="min-h-11" disabled={savingSettings} onClick={() => void saveSettings()}>
            {savingSettings ? <Loader2 className="size-4 animate-spin" /> : <Save className="size-4" />}
            {t("admin.questionFlags.settings.save")}
          </Button>
        ) : (
          <p className="text-xs text-muted-foreground">{t("admin.questionFlags.settings.instanceOnly")}</p>
        )}
      </Card>

      <div className="flex flex-wrap gap-2" role="tablist" aria-label={t("admin.nav.questionFlags")} onKeyDown={rovingKeyDown('[role="tab"]')}>
        {TABS.map(({ id, labelKey }) => {
          const count = tabCount(id);
          return (
            <Button
              key={id}
              type="button"
              role="tab"
              id={`question-flags-tab-${id}`}
              aria-controls="question-flags-panel"
              aria-selected={tab === id}
              tabIndex={tab === id ? 0 : -1}
              variant={tab === id ? "default" : "outline"}
              className="min-h-11"
              onClick={() => { haptic("selection"); setTab(id); }}
            >
              {t(labelKey)}
              {count !== null ? <Badge variant="secondary">{formatNumber(count)}</Badge> : null}
            </Button>
          );
        })}
      </div>

      <div id="question-flags-panel" role="tabpanel" aria-labelledby={`question-flags-tab-${tab}`} className="space-y-3">
      {tab === "false_positive" ? (
        <p className="text-sm text-muted-foreground">{t("admin.questionFlags.hiddenNote")}</p>
      ) : null}

      {data.flags.length === 0 ? (
        <EmptyState
          icon={Flag}
          title={t("admin.questionFlags.empty")}
          description={t("admin.questionFlags.emptyBody")}
        />
      ) : (
        <div className="space-y-3">
          {data.flags.map((flag) => {
            const key = flagKey(flag);
            const busy = busyKey === key;
            const scope = !flag.cohortId
              ? t("admin.questionFlags.scopeUnknown")
              : flag.semesterId
                ? t("admin.questionFlags.scope", { cohort: flag.cohortId, semester: flag.semesterId })
                : t("admin.questionFlags.scopeBatch", { cohort: flag.cohortId });
            return (
              <Card key={key} className="space-y-4 p-4 sm:p-5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="truncate text-base font-semibold">
                      {flag.packTitle ?? flag.packUid}
                    </p>
                    <p className="mt-1 text-sm text-muted-foreground">
                      {t("admin.questionFlags.item", { item: flag.itemId })} · {scope}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Badge variant="outline">{t(`admin.questionFlags.source.${flag.source}` as StringKey)}</Badge>
                    <Badge
                      variant="outline"
                      className={flag.severity === "high"
                        ? "border-destructive/30 bg-destructive-soft text-destructive"
                        : "border-warning/30 bg-warning-soft text-warning"}
                    >
                      {t(`admin.questionFlags.severity.${flag.severity}` as StringKey)}
                    </Badge>
                    <Badge variant="outline" className={STATUS_BADGE[flag.status]}>
                      {t(`admin.questionFlags.status.${flag.status}` as StringKey)}
                    </Badge>
                    <Badge variant="outline">
                      {flag.stillSuspicious
                        ? t("admin.questionFlags.stillSuspicious")
                        : t("admin.questionFlags.noLongerSuspicious")}
                    </Badge>
                  </div>
                </div>

                <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-3 lg:grid-cols-6">
                  <div>
                    <dt className="text-xs text-muted-foreground">{t("admin.questionFlags.stat.correctRate")}</dt>
                    <dd className="mt-1 text-lg font-semibold">{pct(flag.correctRate)}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">{t("admin.questionFlags.stat.answered")}</dt>
                    <dd className="mt-1 text-lg font-semibold">
                      {formatNumber(flag.answered)}
                      <span className="text-xs font-normal text-muted-foreground">
                        {" "}({formatNumber(Math.round(flag.correct * 10) / 10)})
                      </span>
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">{t("admin.questionFlags.stat.attempts")}</dt>
                    <dd className="mt-1 text-lg font-semibold">{formatNumber(flag.attempts)}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">{t("admin.questionFlags.stat.wilson")}</dt>
                    <dd className="mt-1 font-medium">{pct(flag.wilsonLow)} – {pct(flag.wilsonHigh)}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">{t("admin.questionFlags.stat.discrimination")}</dt>
                    <dd className="mt-1 font-medium">
                      {flag.discrimination === null ? "—" : formatNumber(flag.discrimination, { maximumFractionDigits: 2 })}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">{t("admin.questionFlags.stat.upper")}</dt>
                    <dd className="mt-1 font-medium">
                      {flag.upperCorrectRate === null
                        ? t("admin.questionFlags.stat.upperUnknown")
                        : `${pct(flag.upperCorrectRate)} (${formatNumber(flag.upperAnswered ?? 0)})`}
                    </dd>
                  </div>
                </dl>

                {flag.options.length ? (
                  <div>
                    <p className="text-xs font-medium text-muted-foreground">{t("admin.questionFlags.options")}</p>
                    <div className="mt-2 space-y-2">
                      {flag.options.map((option) => (
                        <div key={option.index} className="flex items-center gap-3 text-sm">
                          <span className="w-20 shrink-0">
                            {t("admin.questionFlags.option", { letter: choiceLetter(option.index, lang) })}
                          </span>
                          <div className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-muted">
                            <div
                              className="h-full rounded-full bg-primary"
                              style={{ width: `${Math.min(100, Math.max(0, option.share * 100))}%` }}
                            />
                          </div>
                          <span className="w-16 shrink-0 text-end font-medium">{pct(option.share)}</span>
                          <span className="hidden w-44 shrink-0 text-end text-xs text-muted-foreground sm:block">
                            {t("admin.questionFlags.optionsUpper", { value: pct(option.upperShare) })}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}

                <div className="flex flex-wrap gap-2">
                  {flag.reasons.map((reason) => (
                    <Badge key={reason} variant="secondary">
                      {t(`admin.questionFlags.reason.${reason}` as StringKey)}
                    </Badge>
                  ))}
                </div>

                <p className="text-xs text-muted-foreground">
                  {t("admin.questionFlags.stat.firstSeen")}:{" "}
                  {new Date(flag.firstSeenAt).toLocaleString(dateLocale(lang), { dateStyle: "medium", timeStyle: "short" })}
                  {" · "}
                  {t("admin.questionFlags.stat.lastSeen")}:{" "}
                  {new Date(flag.lastSeenAt).toLocaleString(dateLocale(lang), { dateStyle: "medium", timeStyle: "short" })}
                </p>

                <label className="block">
                  <span className="text-sm font-medium">{t("admin.questionFlags.note")}</span>
                  <Textarea
                    className="mt-2 min-h-11"
                    value={notes[key] ?? ""}
                    placeholder={t("admin.questionFlags.notePlaceholder")}
                    disabled={busy}
                    onChange={(event) => setNotes((prev) => ({ ...prev, [key]: event.target.value }))}
                  />
                </label>

                <div className="flex flex-wrap gap-2">
                  <Button type="button" className="min-h-11" disabled={busy} onClick={() => void openInEditor(flag)}>
                    {busy ? <Loader2 className="size-4 animate-spin" /> : <Pencil className="size-4" />}
                    {t("admin.questionFlags.action.edit")}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11"
                    disabled={busy}
                    onClick={() => void applyStatus(flag, flag.status, (notes[key] ?? "").trim() || null)}
                  >
                    <Save className="size-4" />
                    {t("admin.questionFlags.noteSave")}
                  </Button>
                  {flag.status !== "confirmed" ? (
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-11"
                      disabled={busy}
                      onClick={() => void applyStatus(flag, "confirmed", (notes[key] ?? "").trim() || null)}
                    >
                      <TriangleAlert className="size-4" />
                      {t("admin.questionFlags.action.confirm")}
                    </Button>
                  ) : null}
                  {flag.status !== "fixed" ? (
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-11"
                      disabled={busy}
                      onClick={() => void applyStatus(flag, "fixed", (notes[key] ?? "").trim() || null)}
                    >
                      <CircleCheck className="size-4" />
                      {t("admin.questionFlags.action.fixed")}
                    </Button>
                  ) : null}
                  {flag.status !== "false_positive" ? (
                    <Button
                      type="button"
                      variant="ghost"
                      className="min-h-11"
                      disabled={busy}
                      onClick={() => void applyStatus(flag, "false_positive", (notes[key] ?? "").trim() || null)}
                    >
                      <EyeOff className="size-4" />
                      {t("admin.questionFlags.action.falsePositive")}
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-11"
                      disabled={busy}
                      onClick={() => void applyStatus(flag, "open", (notes[key] ?? "").trim() || null)}
                    >
                      <Flag className="size-4" />
                      {t("admin.questionFlags.action.reopen")}
                    </Button>
                  )}
                  {flag.status === "fixed" || flag.status === "confirmed" ? (
                    <Button
                      type="button"
                      variant="ghost"
                      className="min-h-11"
                      disabled={busy}
                      onClick={() => void applyStatus(flag, "open", (notes[key] ?? "").trim() || null)}
                    >
                      <Flag className="size-4" />
                      {t("admin.questionFlags.action.reopen")}
                    </Button>
                  ) : null}
                </div>
              </Card>
            );
          })}
        </div>
      )}
      </div>
    </div>
  );
}
