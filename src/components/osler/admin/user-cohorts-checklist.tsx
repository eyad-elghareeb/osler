"use client";

/**
 * The admin membership checklist on a student's page.
 *
 * Check every cohort the student belongs to — their batch, plus any
 * shared-content group (MRCP) — and mark one primary (home: fresh
 * sign-ins land there, legacy mirrors read it). The student switches
 * between the checked cohorts themselves with the top-bar dropdown;
 * only an admin changes this list, and the Worker re-checks every rule
 * (shared refused, archived keep-only, in-progress exam blocks removal)
 * so the panel cannot talk it into a state the seam would refuse.
 *
 * Batches and groups are separate sections on purpose: a batch is where
 * a student lives, a group is content several batches share, and mixing
 * them in one list is how a student ends up primary in MRCP by accident.
 */
import * as React from "react";
import { GraduationCap, Loader2, Users } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { useI18n } from "@/components/osler/i18n-provider";
import { SectionHeading } from "@/components/osler/ui-primitives";
import { useToast } from "@/hooks/use-toast";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import {
  adminApi,
  errText,
  type AdminCohort,
  type AdminMembership,
} from "@/components/osler/admin/admin-api";

export function UserCohortsChecklist({
  userId,
  memberships,
  fallbackCohortId,
  onSaved,
}: {
  userId: string;
  memberships: AdminMembership[] | undefined;
  fallbackCohortId: string | null | undefined;
  onSaved: (memberships: AdminMembership[], primaryId: string) => void;
}) {
  const { t } = useI18n();
  const { toast } = useToast();
  const [registry, setRegistry] = React.useState<AdminCohort[] | null>(null);
  const [loadFailed, setLoadFailed] = React.useState(false);
  const [saving, setSaving] = React.useState(false);

  const initial = React.useMemo(() => {
    const ids = memberships?.map((m) => m.cohortId) ?? [fallbackCohortId || "default"];
    const primary = memberships?.find((m) => m.isPrimary)?.cohortId ?? ids[0];
    return { ids, primary };
  }, [memberships, fallbackCohortId]);
  const [checked, setChecked] = React.useState<string[]>(initial.ids);
  const [primary, setPrimary] = React.useState<string>(initial.primary);

  React.useEffect(() => {
    setChecked(initial.ids);
    setPrimary(initial.primary);
  }, [initial]);

  React.useEffect(() => {
    let cancelled = false;
    adminApi
      .cohorts()
      .then((answer) => {
        if (!cancelled) setRegistry((answer.registry ?? []).filter((c) => c.kind !== "instance"));
      })
      .catch(() => { if (!cancelled) setLoadFailed(true); });
    return () => { cancelled = true; };
  }, []);

  const dirty =
    primary !== initial.primary
    || checked.length !== initial.ids.length
    || checked.some((id) => !initial.ids.includes(id));

  const toggle = (id: string, next: boolean) => {
    haptic("selection");
    setChecked((prev) => {
      const ids = next ? [...prev, id] : prev.filter((c) => c !== id);
      // The primary must stay inside the set: unchecking it promotes the
      // first remaining cohort rather than leaving a dangling pointer.
      if (!next && primary === id && ids.length > 0) setPrimary(ids[0]);
      return ids;
    });
  };

  const save = async () => {
    if (checked.length === 0) {
      toast({ title: t("admin.userDetail.cohorts.needOne"), variant: "destructive" });
      return;
    }
    setSaving(true);
    try {
      const answer = await adminApi.setUserCohorts(userId, { cohortIds: checked, primaryId: primary });
      haptic("success");
      const names = (ids: string[]) =>
        ids.length
          ? ids.map((id) => registry?.find((c) => c.id === id)?.label ?? id).join(", ")
          : t("admin.userDetail.cohorts.none");
      toast({
        title: t("admin.userDetail.cohorts.saved"),
        description: t("admin.userDetail.cohorts.savedDetail", {
          added: names(answer.added),
          removed: names(answer.removed),
        }),
      });
      onSaved(answer.memberships, answer.cohortId);
    } catch (err) {
      haptic("error");
      toast({ title: t("admin.userDetail.cohorts.save"), description: errText(err), variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  const section = (title: string, cohorts: AdminCohort[]) =>
    cohorts.length === 0 ? null : (
      <div className="space-y-2">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{title}</h3>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {cohorts.map((cohort) => {
            const isChecked = checked.includes(cohort.id);
            const archivedNew = cohort.status === "archived" && !initial.ids.includes(cohort.id);
            return (
              <div
                key={cohort.id}
                data-checklist-cohort={cohort.id}
                className={cn(
                  // min-w-0: a grid item's automatic minimum is its content,
                  // and one long cohort name (nowrap-truncated) otherwise
                  // widens the whole column past a phone screen, pushing
                  // the primary radio off the left edge in RTL.
                  "flex min-h-11 min-w-0 items-center gap-3 rounded-lg border px-3 py-2",
                  isChecked ? "border-primary/40 bg-primary/5" : "border-border bg-background",
                  archivedNew && "opacity-60",
                )}
              >
                <Checkbox
                  id={`cohort-check-${cohort.id}`}
                  checked={isChecked}
                  disabled={archivedNew || saving}
                  onCheckedChange={(value) => toggle(cohort.id, value === true)}
                  aria-label={cohort.label}
                />
                <label htmlFor={`cohort-check-${cohort.id}`} className="-my-2 flex min-h-11 min-w-0 flex-1 cursor-pointer flex-col justify-center py-2">
                  <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className="min-w-0 max-w-full truncate text-sm font-medium">{cohort.label}</span>
                    <Badge variant="outline" dir="ltr" className="max-w-full truncate" style={{ unicodeBidi: "isolate" }}>{cohort.id}</Badge>
                    {cohort.status === "archived" ? (
                      <Badge variant="secondary">{t("admin.cohorts.archived")}</Badge>
                    ) : null}
                  </span>
                  <span className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground">
                    <Users className="size-3" aria-hidden />
                    {t("admin.userDetail.cohorts.members", { n: cohort.memberCount })}
                    {archivedNew ? ` · ${t("admin.userDetail.cohorts.archivedHint")}` : ""}
                  </span>
                </label>
                {isChecked ? (
                  <label className="-my-2 flex min-h-11 shrink-0 cursor-pointer items-center gap-1.5 px-1 text-xs text-muted-foreground">
                    <input
                      type="radio"
                      name={`cohort-primary-${userId}`}
                      checked={primary === cohort.id}
                      disabled={saving}
                      onChange={() => { haptic("selection"); setPrimary(cohort.id); }}
                      className="size-[18px] shrink-0 accent-primary"
                    />
                    {t("admin.userDetail.cohorts.primary")}
                  </label>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
    );

  return (
    <div className="rounded-xl border border-border bg-card p-5 md:p-6 space-y-4" data-user-cohorts-checklist>
      <SectionHeading icon={GraduationCap}>{t("admin.userDetail.cohorts.title")}</SectionHeading>
      <p className="text-sm text-muted-foreground">{t("admin.userDetail.cohorts.explain")}</p>
      <p className="text-xs text-muted-foreground">{t("admin.userDetail.cohorts.primaryHint")}</p>
      {loadFailed ? (
        <p className="text-sm text-destructive">{t("admin.userDetail.cohorts.loadFailed")}</p>
      ) : registry === null ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" aria-hidden />
          {t("admin.table.loading")}
        </p>
      ) : (
        <>
          {section(t("admin.userDetail.cohorts.batches"), registry.filter((c) => c.kind !== "group"))}
          {section(t("admin.userDetail.cohorts.groups"), registry.filter((c) => c.kind === "group"))}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button
              type="button"
              className="min-h-11"
              disabled={!dirty || saving || checked.length === 0}
              onClick={() => void save()}
            >
              {saving ? <Loader2 className="me-1.5 size-4 animate-spin" aria-hidden /> : null}
              {t("admin.userDetail.cohorts.save")}
            </Button>
            {checked.length === 0 ? (
              <span className="text-sm text-destructive">{t("admin.userDetail.cohorts.needOne")}</span>
            ) : null}
          </div>
        </>
      )}
    </div>
  );
}
