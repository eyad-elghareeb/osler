"use client";

import * as React from "react";
import { Archive, ArchiveRestore, GraduationCap, Loader2, Plus, ShieldCheck, Trash2, Users } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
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
import { useAdminIdentityOptional } from "@/components/osler/admin/admin-context";
import { EmptyState, LoadingState } from "@/components/osler/ui-primitives";
import { useToast } from "@/hooks/use-toast";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import {
  adminApi,
  errText,
  type AdminCohort,
  type AdminScope,
  type AdminSemester,
  type AdminStaffGrant,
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
  subject,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  /** The cohort/semester this switch belongs to: every row repeats the
   *  same visible "Listed"/"Guests may enter" labels, so the accessible
   *  name carries the subject or a screen reader hears three identical
   *  switches with no way to tell which slice each one flips. */
  subject: string;
  checked: boolean;
  disabled: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <label className="flex min-h-11 items-center gap-2 text-sm">
      <Switch checked={checked} disabled={disabled} onCheckedChange={onChange} aria-label={`${label} — ${subject}`} />
      <span>{label}</span>
    </label>
  );
}

export function CohortsPanel() {
  const { t } = useI18n();
  const identity = useAdminIdentityOptional();
  const { toast } = useToast();
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [registry, setRegistry] = React.useState<AdminCohort[]>([]);
  const [scope, setScope] = React.useState<AdminScope | null>(null);
  const [grants, setGrants] = React.useState<AdminStaffGrant[]>([]);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [grantUsername, setGrantUsername] = React.useState("");
  const [grantRole, setGrantRole] = React.useState<AdminStaffGrant["role"]>("content_admin");
  const [grantCohort, setGrantCohort] = React.useState("");
  const [grantSemester, setGrantSemester] = React.useState("");

  const [newId, setNewId] = React.useState("");
  const [newLabel, setNewLabel] = React.useState("");
  const [newKind, setNewKind] = React.useState<"batch" | "group">("batch");
  const [semesterDraft, setSemesterDraft] = React.useState<Record<string, { slug: string; label: string }>>({});

  const load = React.useCallback(async () => {
    setError(null);
    try {
      const answer = await adminApi.cohorts();
      setRegistry(answer.registry ?? []);
      setScope(answer.scope ?? null);
      const staff = await adminApi.staffGrants().catch(() => null);
      if (staff) {
        setGrants(staff.grants);
        setScope(staff.scope);
      }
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
    async (key: string, action: () => Promise<void>, successKey: "admin.cohorts.created" | "admin.cohorts.semesterCreated" | "admin.cohorts.updated" | "admin.staff.granted" | "admin.staff.revoked") => {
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
  const isInstance = scope?.instance !== false;
  const manageGrants = (scope?.grants ?? []).filter((g) => g.role === "batch_admin" && g.cohortId);
  const publishBatches = new Set(manageGrants.map((g) => g.cohortId as string));
  const wholeBatches = new Set(manageGrants.filter((g) => !g.semesterId).map((g) => g.cohortId as string));
  const canManageBatch = (id: string) => isInstance || publishBatches.has(id);
  // The Worker confines writes to the slice a grant covers
  // (canManageBatch(cohort) for cohort flags, canManageBatch(cohort,
  // semester) for a semester): a semester-bound batch admin offered the
  // whole-cohort switches, a sibling semester's switches, or the
  // add-semester form only ever met a 403 toast. Mirror the slice here
  // so a control that cannot land is not offered as if it could.
  const canManageCohort = (id: string) => isInstance || wholeBatches.has(id);
  const canManageSemester = (cohortId: string, semesterId: string) =>
    canManageCohort(cohortId) ||
    manageGrants.some((g) => g.cohortId === cohortId && g.semesterId === semesterId);
  const canGrant = isInstance || publishBatches.size > 0;
  // Revoking mirrors the Worker's mayGrant rank, not just the slice:
  // a batch_admin (whole-batch or semester-bound) may revoke only a
  // content_admin below them, never a peer batch_admin — their own
  // grant included. Offering Revoke on a peer row only ever produced
  // the Worker's 403 toast after the confirm dialog.
  const canRevokeGrant = (grant: AdminStaffGrant) =>
    // The Worker also refuses revoking your own instance grant, so an
    // instance admin is not offered it on their own row either.
    !(grant.role === "instance_admin" && !!identity && grant.userId === identity.user.id) &&
    (isInstance ||
    (grant.role === "content_admin" &&
      !!grant.cohortId &&
      (wholeBatches.has(grant.cohortId) ||
        (!!grant.semesterId &&
          manageGrants.some((g) => g.cohortId === grant.cohortId && g.semesterId === grant.semesterId)))));
  const grantableBatches = batches.filter((c) => canManageBatch(c.id));
  const effectiveGrantCohort = grantCohort || grantableBatches[0]?.id || "";
  // Semesters the grant form may bind to: a whole-batch (or instance)
  // admin picks any semester of the batch or the whole batch; a
  // semester admin appoints only inside their own semester.
  const grantCohortRow = grantableBatches.find((c) => c.id === effectiveGrantCohort);
  const ownSemesters = manageGrants.filter((g) => g.cohortId === effectiveGrantCohort && g.semesterId).map((g) => g.semesterId as string);
  const grantableSemesters = (grantCohortRow?.semesters ?? []).filter(
    (sem) => isInstance || wholeBatches.has(effectiveGrantCohort) || ownSemesters.includes(sem.id),
  );
  const mayGrantWholeBatch = isInstance || wholeBatches.has(effectiveGrantCohort);
  const effectiveGrantSemester = grantSemester && grantableSemesters.some((sem) => sem.id === grantSemester)
    ? grantSemester
    : mayGrantWholeBatch ? "" : grantableSemesters[0]?.id ?? "";

  const submitGrant = () =>
    void run(
      "grant-staff",
      async () => {
        await adminApi.grantStaff({
          username: grantUsername.trim(),
          role: grantRole,
          cohortId: grantRole === "instance_admin" ? null : effectiveGrantCohort,
          semesterId: grantRole === "instance_admin" ? null : effectiveGrantSemester || null,
        });
        setGrantUsername("");
      },
      "admin.staff.granted",
    );

  return (
    <div className="space-y-5" data-cohorts-panel>
      {scope ? (
        <p className="text-sm text-muted-foreground" data-staff-scope>
          {t("admin.staff.yourScope", {
            scope: scope.global ? t("admin.staff.scopeGlobal") : t("admin.staff.scopeBatches", { batches: scope.batches.join(", ") }),
          })}
          {scope.cohort ? <> · <span dir="ltr" style={{ unicodeBidi: "isolate" }}>{scope.cohort}{scope.semester ? ` / ${scope.semester}` : ""}</span></> : null}
        </p>
      ) : null}
      {isInstance ? (
      <section className="rounded-xl border border-border bg-card p-4 md:p-5">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground">{t("admin.cohorts.createTitle")}</h2>
        <div className="mt-4 grid gap-4 sm:grid-cols-[1fr_1fr_1fr_auto] sm:items-start">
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
          <Button type="button" disabled={!newId.trim() || busy === "create-cohort"} onClick={createCohort} className="min-h-11 gap-1.5 sm:mt-6">
            {busy === "create-cohort" ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Plus className="size-4" aria-hidden />}
            {t("admin.cohorts.create")}
          </Button>
        </div>
      </section>
      ) : null}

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
                subject={cohort.label}
                checked={cohort.listed}
                disabled={busy === cohort.id || !canManageCohort(cohort.id)}
                onChange={(listed) => void run(cohort.id, async () => { await adminApi.updateCohort(cohort.id, { listed }); }, "admin.cohorts.updated")}
              />
              <FlagSwitch
                label={t("admin.cohorts.guestOpen")}
                subject={cohort.label}
                checked={cohort.guestOpen}
                disabled={busy === cohort.id || !canManageCohort(cohort.id)}
                onChange={(guestOpen) => void run(cohort.id, async () => { await adminApi.updateCohort(cohort.id, { guestOpen }); }, "admin.cohorts.updated")}
              />
              {isInstance ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="min-h-11 gap-1.5"
                aria-label={`${cohort.status === "archived" ? t("admin.cohorts.restore") : t("admin.cohorts.archive")} — ${cohort.label}`}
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
              ) : null}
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
                        subject={`${cohort.label} · ${semester.label}`}
                        checked={semester.listed}
                        disabled={busy === semester.id || !canManageSemester(cohort.id, semester.id)}
                        onChange={(listed) => void run(semester.id, async () => { await adminApi.updateSemester(semester.id, { listed }); }, "admin.cohorts.updated")}
                      />
                      <FlagSwitch
                        label={t("admin.cohorts.guestOpen")}
                        subject={`${cohort.label} · ${semester.label}`}
                        checked={semester.guestOpen}
                        disabled={busy === semester.id || !canManageSemester(cohort.id, semester.id)}
                        onChange={(guestOpen) => void run(semester.id, async () => { await adminApi.updateSemester(semester.id, { guestOpen }); }, "admin.cohorts.updated")}
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="min-h-11 gap-1.5"
                        aria-label={`${semester.status === "archived" ? t("admin.cohorts.restore") : t("admin.cohorts.archive")} — ${cohort.label} · ${semester.label}`}
                        disabled={busy === semester.id || !canManageSemester(cohort.id, semester.id)}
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

            {canManageCohort(cohort.id) ? (
            <div className="mt-4 grid gap-3 border-t border-border pt-4 sm:grid-cols-[10rem_1fr_auto] sm:items-start">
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
                className="min-h-11 gap-1.5 sm:mt-6"
                disabled={!(semesterDraft[cohort.id]?.slug ?? "").trim() || busy === `create-semester-${cohort.id}`}
                onClick={() => createSemester(cohort)}
              >
                {busy === `create-semester-${cohort.id}` ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Plus className="size-4" aria-hidden />}
                {t("admin.cohorts.addSemester")}
              </Button>
            </div>
            ) : null}
          </section>
        ))
      )}

      <section className="rounded-xl border border-border bg-card p-4 md:p-5" data-staff-grants>
        <div className="flex items-center gap-2">
          <ShieldCheck className="size-5 text-primary" aria-hidden />
          <h2 className="text-base font-semibold">{t("admin.staff.title")}</h2>
        </div>
        <p className="mt-1 text-sm text-muted-foreground">{t("admin.staff.subtitle")}</p>
        {canGrant ? (
          <div className="mt-4 grid gap-4 sm:grid-cols-[1fr_1fr_1fr_1fr_auto] sm:items-start">
            <div className="space-y-1.5">
              <Label htmlFor="staff-grant-username">{t("admin.staff.username")}</Label>
              <Input id="staff-grant-username" value={grantUsername} onChange={(e) => setGrantUsername(e.target.value)} dir="ltr" style={{ unicodeBidi: "isolate" }} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="staff-grant-role">{t("admin.staff.role")}</Label>
              <Select value={grantRole} onValueChange={(value) => setGrantRole(value as AdminStaffGrant["role"])}>
                <SelectTrigger id="staff-grant-role" className="min-h-11 w-full" aria-label={t("admin.staff.role")}><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="content_admin">{t("admin.staff.roleContentAdmin")}</SelectItem>
                  {isInstance ? <SelectItem value="batch_admin">{t("admin.staff.roleBatchAdmin")}</SelectItem> : null}
                  {isInstance ? <SelectItem value="instance_admin">{t("admin.staff.roleInstanceAdmin")}</SelectItem> : null}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="staff-grant-cohort">{t("admin.staff.batch")}</Label>
              <Select value={effectiveGrantCohort} onValueChange={setGrantCohort} disabled={grantRole === "instance_admin"}>
                <SelectTrigger id="staff-grant-cohort" className="min-h-11 w-full" aria-label={t("admin.staff.batch")}><SelectValue /></SelectTrigger>
                <SelectContent>
                  {grantableBatches.map((c) => (<SelectItem key={c.id} value={c.id}>{c.label} ({c.id})</SelectItem>))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="staff-grant-semester">{t("admin.staff.semester")}</Label>
              <Select value={effectiveGrantSemester || "whole"} onValueChange={(value) => setGrantSemester(value === "whole" ? "" : value)} disabled={grantRole === "instance_admin"}>
                <SelectTrigger id="staff-grant-semester" className="min-h-11 w-full" aria-label={t("admin.staff.semester")}><SelectValue /></SelectTrigger>
                <SelectContent>
                  {mayGrantWholeBatch ? <SelectItem value="whole">{t("admin.staff.wholeBatch")}</SelectItem> : null}
                  {grantableSemesters.map((sem) => (<SelectItem key={sem.id} value={sem.id}>{sem.label} ({sem.slug})</SelectItem>))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">{t("admin.staff.semesterHint")}</p>
            </div>
            <Button type="button" disabled={!grantUsername.trim() || (grantRole !== "instance_admin" && !effectiveGrantCohort) || busy === "grant-staff"} onClick={submitGrant} className="min-h-11 gap-1.5 sm:mt-6">
              {busy === "grant-staff" ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Plus className="size-4" aria-hidden />}
              {t("admin.staff.grant")}
            </Button>
          </div>
        ) : null}
        <div className="mt-4 space-y-2">
          {grants.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("admin.staff.empty")}</p>
          ) : (
            grants.map((grant) => (
              <div key={grant.id} data-staff-grant={grant.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-background px-3 py-2">
                <span className="font-medium">{grant.displayName || grant.username || grant.userId}</span>
                {grant.username ? <Badge variant="outline"><bdi>@{grant.username}</bdi></Badge> : null}
                <Badge variant="secondary">
                  {grant.role === "instance_admin" ? t("admin.staff.roleInstanceAdmin") : grant.role === "batch_admin" ? t("admin.staff.roleBatchAdmin") : t("admin.staff.roleContentAdmin")}
                </Badge>
                <Badge variant="outline" dir="ltr" style={{ unicodeBidi: "isolate" }}>{grant.cohortId ?? t("admin.staff.global")}</Badge>
                {grant.semesterId ? <Badge variant="outline" dir="ltr" style={{ unicodeBidi: "isolate" }}>{grant.semesterId}</Badge> : null}
                {canGrant && canRevokeGrant(grant) ? (
                  <AlertDialog>
                    <AlertDialogTrigger asChild>
                      <Button type="button" variant="ghost" size="sm" className="ms-auto min-h-11 gap-1.5" aria-label={`${t("admin.staff.revoke")} — ${grant.displayName || grant.username || grant.userId}`} disabled={busy === grant.id}>
                        <Trash2 className="size-4" aria-hidden />{t("admin.staff.revoke")}
                      </Button>
                    </AlertDialogTrigger>
                    <AlertDialogContent>
                      <AlertDialogHeader>
                        <AlertDialogTitle>{t("admin.staff.revokeConfirmTitle")}</AlertDialogTitle>
                        <AlertDialogDescription>
                          {t("admin.staff.revokeConfirmDesc", { name: grant.displayName || grant.username || grant.userId })}
                        </AlertDialogDescription>
                      </AlertDialogHeader>
                      <AlertDialogFooter>
                        <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
                        <AlertDialogAction
                          className={cn(buttonVariants({ variant: "destructive" }))}
                          disabled={busy === grant.id}
                          onClick={() => void run(grant.id, async () => { await adminApi.revokeStaffGrant(grant.id); }, "admin.staff.revoked")}
                        >
                          {t("admin.staff.revoke")}
                        </AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>
                ) : null}
              </div>
            ))
          )}
        </div>
      </section>

      {shared ? <p className="text-xs text-muted-foreground">{t("admin.cohorts.sharedNote")}</p> : null}
    </div>
  );
}
