"use client";

import * as React from "react";
import { Archive, ArchiveRestore, GraduationCap, Loader2, Plus, Users } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useI18n } from "@/components/osler/i18n-provider";
import { EmptyState, LoadingState } from "@/components/osler/ui-primitives";
import { useToast } from "@/hooks/use-toast";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import {
  adminApi,
  errText,
  type AdminCohort,
  type AdminSemester,
} from "@/components/osler/admin/admin-api";

/**
 * Batches and semesters, the admin surface.
 *
 * A cohort is a batch; a semester is a content scope inside it. Until this
 * panel existed both could only be created by hand-run SQL, while invites,
 * guest credentials, content prefixes and search all already keyed off
 * them. Creating is deliberately small: id + name for a batch, slug + name
 * for a semester, and the two visibility switches (listed, guests may
 * enter) the guest picker reads. Archiving hides a batch/semester without
 * touching its members or content.
 */

function FlagSwitch({
  label,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  checked: boolean;
  disabled: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <label className="flex min-h-11 items-center gap-2 text-sm">
      <Switch checked={checked} disabled={disabled} onCheckedChange={onChange} aria-label={label} />
      <span>{label}</span>
    </label>
  );
}

export function CohortsPanel() {
  const { t } = useI18n();
  const { toast } = useToast();
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [registry, setRegistry] = React.useState<AdminCohort[]>([]);
  const [busy, setBusy] = React.useState<string | null>(null);

  const [newId, setNewId] = React.useState("");
  const [newLabel, setNewLabel] = React.useState("");
  const [newKind, setNewKind] = React.useState<"batch" | "group">("batch");
  const [semesterDraft, setSemesterDraft] = React.useState<Record<string, { slug: string; label: string }>>({});

  const load = React.useCallback(async () => {
    setError(null);
    try {
      const answer = await adminApi.cohorts();
      setRegistry(answer.registry ?? []);
    } catch (e) {
      setError(errText(e));
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load]);

  const run = React.useCallback(
    async (key: string, action: () => Promise<void>, successKey: "admin.cohorts.created" | "admin.cohorts.semesterCreated" | "admin.cohorts.updated") => {
      setBusy(key);
      try {
        await action();
        haptic("success");
        toast({ title: t(successKey) });
        await load();
      } catch (e) {
        console.error("admin action failed", e);
        haptic("error");
        toast({ title: errText(e), variant: "destructive" });
      } finally {
        setBusy(null);
      }
    },
    [load, t, toast],
  );

  const createCohort = () =>
    void run(
      "create-cohort",
      async () => {
        await adminApi.createCohort({ id: newId.trim(), label: newLabel.trim() || undefined, kind: newKind });
        setNewId("");
        setNewLabel("");
      },
      "admin.cohorts.created",
    );

  const createSemester = (cohort: AdminCohort) => {
    const draft = semesterDraft[cohort.id] ?? { slug: "", label: "" };
    void run(
      `create-semester-${cohort.id}`,
      async () => {
        await adminApi.createSemester(cohort.id, { slug: draft.slug.trim(), label: draft.label.trim() || undefined });
        setSemesterDraft((prev) => ({ ...prev, [cohort.id]: { slug: "", label: "" } }));
      },
      "admin.cohorts.semesterCreated",
    );
  };

  if (loading) return <LoadingState />;
  if (error) {
    return (
      <EmptyState
        title={error}
        actions={
          <Button type="button" variant="outline" onClick={() => void load()}>
            {t("common.retry")}
          </Button>
        }
      />
    );
  }

  const batches = registry.filter((c) => c.kind !== "instance");
  const shared = registry.find((c) => c.kind === "instance");

  return (
    <div className="space-y-6" data-cohorts-panel>
      <section className="rounded-xl border border-border bg-card p-4 md:p-5">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground">{t("admin.cohorts.createTitle")}</h2>
        <div className="mt-4 grid gap-4 sm:grid-cols-[1fr_1fr_1fr_auto] sm:items-end">
          <div className="space-y-1.5">
            <Label htmlFor="cohort-new-id">{t("admin.cohorts.id")}</Label>
            <Input
              id="cohort-new-id"
              value={newId}
              onChange={(e) => setNewId(e.target.value)}
              placeholder="batch-61"
              dir="ltr"
              style={{ unicodeBidi: "isolate" }}
            />
            <p className="text-xs text-muted-foreground">{t("admin.cohorts.idHint")}</p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cohort-new-label">{t("admin.cohorts.name")}</Label>
            <Input
              id="cohort-new-label"
              value={newLabel}
              onChange={(e) => setNewLabel(e.target.value)}
              placeholder={t("admin.cohorts.namePlaceholder")}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cohort-new-kind">{t("admin.cohorts.kind")}</Label>
            <Select value={newKind} onValueChange={(value) => setNewKind(value as "batch" | "group")}>
              <SelectTrigger id="cohort-new-kind" className="min-h-11 w-full" aria-label={t("admin.cohorts.kind")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="batch">{t("admin.cohorts.kindBatch")}</SelectItem>
                <SelectItem value="group">{t("admin.cohorts.kindGroup")}</SelectItem>
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              {newKind === "group" ? t("admin.cohorts.kindGroupHint") : t("admin.cohorts.kindBatchHint")}
            </p>
          </div>
          <Button type="button" disabled={!newId.trim() || busy === "create-cohort"} onClick={createCohort} className="min-h-11 gap-1.5">
            {busy === "create-cohort" ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Plus className="size-4" aria-hidden />}
            {t("admin.cohorts.create")}
          </Button>
        </div>
      </section>

      {batches.length === 0 ? (
        <EmptyState title={t("admin.cohorts.empty")} />
      ) : (
        batches.map((cohort) => (
          <section key={cohort.id} className="rounded-xl border border-border bg-card p-4 md:p-5" data-cohort={cohort.id}>
            <div className="flex flex-wrap items-center gap-2">
              <GraduationCap className="size-5 text-primary" aria-hidden />
              <h2 className="text-base font-semibold">{cohort.label}</h2>
              <Badge variant="outline" dir="ltr" style={{ unicodeBidi: "isolate" }}>{cohort.id}</Badge>
              <Badge variant={cohort.kind === "group" ? "default" : "secondary"}>
                {cohort.kind === "group" ? t("admin.cohorts.groupBadge") : t("admin.cohorts.batchBadge")}
              </Badge>
              {cohort.status === "archived" ? <Badge variant="secondary">{t("admin.cohorts.archived")}</Badge> : null}
              <span className="ms-auto inline-flex items-center gap-1.5 text-sm text-muted-foreground">
                <Users className="size-4" aria-hidden />
                {t("admin.cohorts.members", { n: cohort.memberCount })}
              </span>
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-x-6 gap-y-1">
              <FlagSwitch
                label={t("admin.cohorts.listed")}
                checked={cohort.listed}
                disabled={busy === cohort.id}
                onChange={(listed) => void run(cohort.id, async () => { await adminApi.updateCohort(cohort.id, { listed }); }, "admin.cohorts.updated")}
              />
              <FlagSwitch
                label={t("admin.cohorts.guestOpen")}
                checked={cohort.guestOpen}
                disabled={busy === cohort.id}
                onChange={(guestOpen) => void run(cohort.id, async () => { await adminApi.updateCohort(cohort.id, { guestOpen }); }, "admin.cohorts.updated")}
              />
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="min-h-11 gap-1.5"
                disabled={busy === cohort.id}
                onClick={() =>
                  void run(
                    cohort.id,
                    async () => {
                      await adminApi.updateCohort(cohort.id, { status: cohort.status === "archived" ? "active" : "archived" });
                    },
                    "admin.cohorts.updated",
                  )
                }
              >
                {cohort.status === "archived" ? <ArchiveRestore className="size-4" aria-hidden /> : <Archive className="size-4" aria-hidden />}
                {cohort.status === "archived" ? t("admin.cohorts.restore") : t("admin.cohorts.archive")}
              </Button>
            </div>

            <div className="mt-4 space-y-2">
              {cohort.semesters.length === 0 ? (
                <p className="text-sm text-muted-foreground">{t("admin.cohorts.noSemesters")}</p>
              ) : (
                cohort.semesters.map((semester: AdminSemester) => (
                  <div
                    key={semester.id}
                    data-semester={semester.id}
                    className={cn(
                      "flex flex-wrap items-center gap-2 rounded-lg border border-border bg-background px-3 py-2",
                      semester.status === "archived" && "opacity-60",
                    )}
                  >
                    <span className="font-medium">{semester.label}</span>
                    <Badge variant="outline" dir="ltr" style={{ unicodeBidi: "isolate" }}>{semester.slug}</Badge>
                    <span className="text-xs text-muted-foreground" dir="ltr" style={{ unicodeBidi: "isolate" }}>{semester.id}</span>
                    {semester.status === "archived" ? <Badge variant="secondary">{t("admin.cohorts.archived")}</Badge> : null}
                    <span className="ms-auto flex flex-wrap items-center gap-x-5">
                      <FlagSwitch
                        label={t("admin.cohorts.listed")}
                        checked={semester.listed}
                        disabled={busy === semester.id}
                        onChange={(listed) => void run(semester.id, async () => { await adminApi.updateSemester(semester.id, { listed }); }, "admin.cohorts.updated")}
                      />
                      <FlagSwitch
                        label={t("admin.cohorts.guestOpen")}
                        checked={semester.guestOpen}
                        disabled={busy === semester.id}
                        onChange={(guestOpen) => void run(semester.id, async () => { await adminApi.updateSemester(semester.id, { guestOpen }); }, "admin.cohorts.updated")}
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="min-h-11 gap-1.5"
                        disabled={busy === semester.id}
                        onClick={() =>
                          void run(
                            semester.id,
                            async () => {
                              await adminApi.updateSemester(semester.id, { status: semester.status === "archived" ? "active" : "archived" });
                            },
                            "admin.cohorts.updated",
                          )
                        }
                      >
                        {semester.status === "archived" ? <ArchiveRestore className="size-4" aria-hidden /> : <Archive className="size-4" aria-hidden />}
                        {semester.status === "archived" ? t("admin.cohorts.restore") : t("admin.cohorts.archive")}
                      </Button>
                    </span>
                  </div>
                ))
              )}
            </div>

            <div className="mt-4 grid gap-3 border-t border-border pt-4 sm:grid-cols-[10rem_1fr_auto] sm:items-end">
              <div className="space-y-1.5">
                <Label htmlFor={`semester-slug-${cohort.id}`}>{t("admin.cohorts.semesterSlug")}</Label>
                <Input
                  id={`semester-slug-${cohort.id}`}
                  value={semesterDraft[cohort.id]?.slug ?? ""}
                  onChange={(e) =>
                    setSemesterDraft((prev) => ({ ...prev, [cohort.id]: { slug: e.target.value, label: prev[cohort.id]?.label ?? "" } }))
                  }
                  placeholder="s10"
                  dir="ltr"
                  style={{ unicodeBidi: "isolate" }}
                />
                <p className="text-xs text-muted-foreground">{t("admin.cohorts.semesterSlugHint")}</p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`semester-label-${cohort.id}`}>{t("admin.cohorts.semesterName")}</Label>
                <Input
                  id={`semester-label-${cohort.id}`}
                  value={semesterDraft[cohort.id]?.label ?? ""}
                  onChange={(e) =>
                    setSemesterDraft((prev) => ({ ...prev, [cohort.id]: { slug: prev[cohort.id]?.slug ?? "", label: e.target.value } }))
                  }
                  placeholder={t("admin.cohorts.semesterNamePlaceholder")}
                />
              </div>
              <Button
                type="button"
                variant="outline"
                className="min-h-11 gap-1.5"
                disabled={!(semesterDraft[cohort.id]?.slug ?? "").trim() || busy === `create-semester-${cohort.id}`}
                onClick={() => createSemester(cohort)}
              >
                {busy === `create-semester-${cohort.id}` ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Plus className="size-4" aria-hidden />}
                {t("admin.cohorts.addSemester")}
              </Button>
            </div>
          </section>
        ))
      )}

      {shared ? <p className="text-xs text-muted-foreground">{t("admin.cohorts.sharedNote")}</p> : null}
    </div>
  );
}
