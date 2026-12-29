"use client";

/**
 * Paid items for one student, flipped from their page in Users.
 *
 * This is the one place a student is unlocked (Eyad, 2026-12-29: no Paid
 * tab — pack locks live in Content, plans in Settings). Every
 * plan and paid pack is a switch, and the scope above the switches says
 * where a flip opens: one cohort, one semester inside it, or everywhere
 * (instance admins only — the Worker refuses a batch_admin anything
 * wider than their batch, and the options here mirror that). A switch
 * reflects the grant at exactly the chosen scope; when the item is
 * already open here through another grant (global, cohort-wide, a plan
 * bundle) the row says so, because turning this switch off would not
 * close it. The full grant list below carries each grant's scope label
 * so isolation is visible, not implied.
 */
import * as React from "react";
import Link from "next/link";
import { CreditCard, Loader2, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useI18n } from "@/components/osler/i18n-provider";
import { SectionHeading } from "@/components/osler/ui-primitives";
import { useToast } from "@/hooks/use-toast";
import { haptic } from "@/lib/osler/native";
import { dateLocale } from "@/lib/osler/i18n";
import { cn } from "@/lib/utils";
import {
  packOptionsFromContent,
  withConfiguredPacks,
  type PackOption,
} from "@/lib/osler/pack-options";
import {
  adminApi,
  errText,
  type AdminAccessView,
  type AdminBilling,
  type AdminCohort,
  type AdminEntitlement,
  type AdminMembership,
} from "@/components/osler/admin/admin-api";

export function UserPaidAccess({
  userId,
  memberships,
  fallbackCohortId,
}: {
  userId: string;
  memberships: AdminMembership[] | undefined;
  fallbackCohortId: string | null | undefined;
}) {
  const { t, lang } = useI18n();
  const { toast } = useToast();
  const [billing, setBilling] = React.useState<AdminBilling | null>(null);
  const [access, setAccess] = React.useState<AdminAccessView | null>(null);
  const [registry, setRegistry] = React.useState<AdminCohort[]>([]);
  const [catalog, setCatalog] = React.useState<PackOption[]>([]);
  const [loadFailed, setLoadFailed] = React.useState(false);
  // "" is the global scope; a cohort id scopes every flip below it.
  const [scopeCohort, setScopeCohort] = React.useState<string | null>(null);
  const [scopeSemester, setScopeSemester] = React.useState("");
  const [days, setDays] = React.useState("");
  const [busyKey, setBusyKey] = React.useState<string | null>(null);

  // The checklist above can change the student's cohorts; the scope
  // options and grants must follow without a page reload.
  const membershipKey = (memberships ?? []).map((m) => m.cohortId).join(",");

  const loadAccess = React.useCallback(
    async (cohortId?: string) => {
      const answer = await adminApi.userAccess({
        userId,
        allScopes: true,
        ...(cohortId ? { cohortId } : {}),
      });
      setAccess(answer);
      return answer;
    },
    [userId],
  );

  React.useEffect(() => {
    let cancelled = false;
    setLoadFailed(false);
    Promise.all([
      adminApi.billingPlans(),
      loadAccess(),
    ])
      .then(([plans, answer]) => {
        if (cancelled) return;
        setBilling(plans.billing);
        // Start where the Worker viewed the student: their home cohort,
        // or a managed batch for a batch_admin.
        setScopeCohort((current) => current ?? answer.cohortId ?? "");
      })
      .catch(() => { if (!cancelled) setLoadFailed(true); });
    adminApi.cohorts()
      .then((answer) => { if (!cancelled) setRegistry(answer.registry ?? []); })
      .catch(() => {});
    adminApi.listAllContent("published")
      .then((items) => { if (!cancelled) setCatalog(packOptionsFromContent(items)); })
      .catch(() => {});
    return () => { cancelled = true; };
    // membershipKey: a checklist save re-reads grants for the new set.
  }, [loadAccess, membershipKey]);

  // Arriving from the Users list's Paid access action: the section only
  // exists after the detail fetch, so the browser's own anchor jump
  // already missed it.
  const scrolledRef = React.useRef(false);
  React.useEffect(() => {
    if (!access || scrolledRef.current) return;
    if (window.location.hash === "#paid-access") {
      scrolledRef.current = true;
      document.getElementById("paid-access")?.scrollIntoView({ block: "start" });
    }
  }, [access]);

  const instanceAdmin = access?.actor?.instanceAdmin ?? true;
  const managedCohorts = access?.actor?.managedCohorts ?? [];
  const managedKey = managedCohorts.join(",");
  const cohortOptions = React.useMemo(() => {
    const seen = new Map<string, string>();
    for (const m of access?.memberships ?? memberships ?? []) seen.set(m.cohortId, m.label);
    if (seen.size === 0 && fallbackCohortId) seen.set(fallbackCohortId, fallbackCohortId);
    return [...seen.entries()]
      .filter(([id]) => instanceAdmin || managedKey.split(",").includes(id))
      .map(([id, label]) => ({ id, label }));
  }, [access, memberships, fallbackCohortId, instanceAdmin, managedKey]);

  const cohortLabel = React.useCallback(
    (id: string) =>
      registry.find((c) => c.id === id)?.label ??
      cohortOptions.find((c) => c.id === id)?.label ??
      (access?.memberships ?? memberships ?? []).find((m) => m.cohortId === id)?.label ??
      id,
    [registry, cohortOptions, access, memberships],
  );
  const semesterLabel = React.useCallback(
    (id: string) => {
      for (const cohort of registry) {
        const semester = cohort.semesters.find((s) => s.id === id);
        if (semester) return semester.label || semester.id;
      }
      return id;
    },
    [registry],
  );
  const semesters = React.useMemo(
    () =>
      (registry.find((c) => c.id === scopeCohort)?.semesters ?? []).filter(
        (s) => s.status === "active",
      ),
    [registry, scopeCohort],
  );

  const packLabels = React.useMemo(() => {
    const options = withConfiguredPacks(catalog, [
      ...(billing?.paidPacks ?? []),
      ...Object.values(billing?.cohortPaidPacks ?? {}).flat(),
      ...(billing?.plans.flatMap((plan) => plan.packIds ?? []) ?? []),
      ...(access?.entitlements.filter((e) => e.kind === "pack").map((e) => e.item_key) ?? []),
    ]);
    return new Map(options.map((option) => [option.id, option.label]));
  }, [catalog, billing, access]);
  const planName = React.useCallback(
    (id: string) => billing?.plans.find((plan) => plan.id === id)?.name || id,
    [billing],
  );
  const itemLabel = React.useCallback(
    (kind: "plan" | "pack", itemKey: string) =>
      kind === "plan" ? planName(itemKey) : packLabels.get(itemKey) ?? itemKey,
    [planName, packLabels],
  );

  const scopeLabelOf = React.useCallback(
    (row: AdminEntitlement) => {
      const cohortId = row.subject_type === "cohort" ? row.subject_id : row.cohort_id;
      if (!cohortId) return t("admin.userDetail.paid.scopeGlobal");
      return row.semester_id
        ? t("admin.userDetail.paid.scopeSemesterOnly", {
            cohort: cohortLabel(cohortId),
            semester: semesterLabel(row.semester_id),
          })
        : t("admin.userDetail.paid.scopeCohortOnly", { cohort: cohortLabel(cohortId) });
    },
    [t, cohortLabel, semesterLabel],
  );
  const chosenScopeLabel = !scopeCohort
    ? t("admin.userDetail.paid.scopeGlobal")
    : scopeSemester
      ? t("admin.userDetail.paid.scopeSemesterOnly", {
          cohort: cohortLabel(scopeCohort),
          semester: semesterLabel(scopeSemester),
        })
      : t("admin.userDetail.paid.scopeCohortOnly", { cohort: cohortLabel(scopeCohort) });

  const now = Date.now();
  const isLive = (row: AdminEntitlement) =>
    !row.revoked_at && (row.expires_at === null || row.expires_at > now);
  const rows = access?.entitlements ?? [];
  const liveRows = rows.filter(isLive);

  /** The grant a switch at the chosen scope flips: this student's own,
   *  at exactly this cohort/semester. */
  const exactRow = (kind: "plan" | "pack", itemKey: string) =>
    rows.find(
      (row) =>
        row.subject_type === "user" &&
        row.kind === kind &&
        row.item_key === itemKey &&
        (row.cohort_id ?? "") === (scopeCohort ?? "") &&
        (row.semester_id ?? "") === scopeSemester &&
        !row.revoked_at,
    );

  /** Whether a grant opens in the chosen scope (a broader grant covers
   *  a narrower view; a semester grant does not cover the whole cohort). */
  const coversChosenScope = (row: AdminEntitlement) => {
    if (row.subject_type === "cohort" && row.subject_id !== scopeCohort) return false;
    const cohortId = row.subject_type === "cohort" ? row.subject_id : row.cohort_id;
    if (cohortId && cohortId !== scopeCohort) return false;
    if (row.semester_id && row.semester_id !== scopeSemester) return false;
    return true;
  };

  /** Why the item is already open here without this scope's own grant. */
  const alsoOpenVia = (kind: "plan" | "pack", itemKey: string): string | null => {
    const exact = exactRow(kind, itemKey);
    for (const row of liveRows) {
      if (exact && row.id === exact.id) continue;
      if (!coversChosenScope(row)) continue;
      if (row.kind === kind && row.item_key === itemKey) {
        if (row.subject_type === "cohort") {
          return t("admin.userDetail.paid.viaCohort", { cohort: cohortLabel(row.subject_id) });
        }
        if (!row.cohort_id) return t("admin.userDetail.paid.viaGlobal");
        return t("admin.userDetail.paid.viaScope", { scope: scopeLabelOf(row) });
      }
      if (kind === "pack" && row.kind === "plan") {
        const plan = billing?.plans.find((p) => p.id === row.item_key);
        if (plan?.packIds?.includes(itemKey)) {
          return t("admin.userDetail.paid.viaPlan", { plan: plan.name || plan.id });
        }
      }
    }
    return null;
  };

  const revocable = (row: AdminEntitlement) =>
    instanceAdmin ||
    (row.subject_type === "cohort"
      ? managedCohorts.includes(row.subject_id)
      : !!row.cohort_id && managedCohorts.includes(row.cohort_id));

  async function flip(kind: "plan" | "pack", itemKey: string, next: boolean) {
    const key = `${kind}:${itemKey}`;
    if (busyKey) return;
    const label = itemLabel(kind, itemKey);
    let expiresInDays: number | undefined;
    if (next && days.trim() !== "") {
      const parsed = Number(days);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 730) {
        toast({ title: t("admin.userDetail.paid.daysInvalid"), variant: "destructive" });
        return;
      }
      expiresInDays = parsed;
    }
    haptic("selection");
    setBusyKey(key);
    try {
      if (next) {
        await adminApi.grantEntitlement({
          subjectType: "user",
          subjectId: userId,
          kind,
          ...(kind === "plan" ? { planId: itemKey } : { packId: itemKey }),
          cohortId: scopeCohort || null,
          semesterId: scopeSemester || null,
          ...(expiresInDays ? { expiresInDays } : {}),
        });
      } else {
        const row = exactRow(kind, itemKey);
        if (!row) return;
        await adminApi.revokeEntitlement(row.id);
      }
      await loadAccess(scopeCohort || undefined);
      haptic("success");
      toast({
        title: t(next ? "admin.userDetail.paid.turnedOn" : "admin.userDetail.paid.turnedOff", {
          item: label,
          scope: chosenScopeLabel,
        }),
      });
    } catch (err) {
      haptic("error");
      toast({ title: t("admin.userDetail.paid.failed"), description: errText(err), variant: "destructive" });
    } finally {
      setBusyKey(null);
    }
  }

  async function revokeRow(row: AdminEntitlement) {
    if (busyKey) return;
    haptic("light");
    setBusyKey(`row:${row.id}`);
    try {
      await adminApi.revokeEntitlement(row.id);
      await loadAccess(scopeCohort || undefined);
      haptic("success");
      toast({
        title: t("admin.userDetail.paid.turnedOff", {
          item: itemLabel(row.kind, row.item_key),
          scope: scopeLabelOf(row),
        }),
      });
    } catch (err) {
      haptic("error");
      toast({ title: t("admin.userDetail.paid.failed"), description: errText(err), variant: "destructive" });
    } finally {
      setBusyKey(null);
    }
  }

  const itemRow = (
    kind: "plan" | "pack",
    itemKey: string,
    label: string,
    meta: string[],
  ) => {
    const exact = exactRow(kind, itemKey);
    const on = !!exact && isLive(exact);
    const via = alsoOpenVia(kind, itemKey);
    const busy = busyKey === `${kind}:${itemKey}`;
    return (
      <div
        key={`${kind}:${itemKey}`}
        data-paid-item={`${kind}:${itemKey}`}
        className={cn(
          "flex min-h-11 items-center gap-3 rounded-lg border px-3 py-2",
          on ? "border-primary/40 bg-primary/5" : "border-border bg-background",
        )}
      >
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium" title={label}>{label}</p>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
            {meta.map((part) => <span key={part}>{part}</span>)}
            {on && exact ? (
              <span>
                {exact.expires_at
                  ? t("admin.userDetail.paid.until", {
                      date: new Date(exact.expires_at).toLocaleDateString(dateLocale(lang)),
                    })
                  : t("admin.userDetail.paid.noEnd")}
              </span>
            ) : exact && exact.expires_at ? (
              <span>
                {t("admin.userDetail.paid.expired", {
                  date: new Date(exact.expires_at).toLocaleDateString(dateLocale(lang)),
                })}
              </span>
            ) : null}
          </p>
          {via ? (
            <Badge variant="secondary" className="mt-1 max-w-full whitespace-normal text-start">
              {t("admin.userDetail.paid.alsoOpen", { source: via })}
            </Badge>
          ) : null}
        </div>
        {busy ? <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" aria-hidden /> : null}
        <Switch
          checked={on}
          disabled={busy || scopeCohort === null}
          onCheckedChange={(next) => void flip(kind, itemKey, next)}
          aria-label={`${label} — ${chosenScopeLabel}`}
          className="h-7 w-12 shrink-0 [&_[data-slot=switch-thumb]]:size-5"
        />
      </div>
    );
  };

  const plans = billing?.plans ?? [];
  // Packs locked in the chosen batch (plus legacy instance-wide ones).
  // A namesake locked only in another batch is not sold here, so it is
  // not offered as an unlock here either.
  const paidPacks = [
    ...new Set([
      ...(billing?.paidPacks ?? []),
      ...(scopeCohort
        ? billing?.cohortPaidPacks?.[scopeCohort] ?? []
        : Object.values(billing?.cohortPaidPacks ?? {}).flat()),
    ]),
  ];
  const packPrice = (packId: string) =>
    (scopeCohort ? billing?.packPrices?.[`${scopeCohort}|${packId}`] : undefined) ??
    billing?.packPrices?.[packId] ??
    "";

  return (
    <div
      id="paid-access"
      data-user-paid-access
      className="scroll-mt-20 rounded-xl border border-border bg-card p-5 md:p-6 space-y-4"
    >
      <SectionHeading icon={CreditCard}>{t("admin.userDetail.paid.title")}</SectionHeading>
      <p className="text-sm text-muted-foreground">{t("admin.userDetail.paid.explain")}</p>

      {loadFailed ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="flex-1 text-sm text-destructive">{t("admin.userDetail.paid.loadFailed")}</p>
          <Button
            variant="outline"
            size="sm"
            className="min-h-11"
            onClick={() => { haptic("selection"); setLoadFailed(false); void loadAccess().catch(() => setLoadFailed(true)); }}
          >
            {t("common.retry")}
          </Button>
        </div>
      ) : !billing || !access || scopeCohort === null ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" aria-hidden />
          {t("admin.table.loading")}
        </p>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="space-y-1">
              <Label htmlFor="paid-scope-cohort">{t("admin.userDetail.paid.scopeCohort")}</Label>
              <select
                id="paid-scope-cohort"
                className="h-11 w-full rounded-md border bg-background px-2 text-sm sm:h-9"
                value={scopeCohort}
                onChange={(event) => {
                  haptic("selection");
                  setScopeCohort(event.target.value);
                  setScopeSemester("");
                }}
              >
                {instanceAdmin ? (
                  <option value="">{t("admin.userDetail.paid.global")}</option>
                ) : null}
                {cohortOptions.map((cohort) => (
                  <option key={cohort.id} value={cohort.id}>{cohort.label}</option>
                ))}
              </select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="paid-scope-semester">{t("admin.userDetail.paid.scopeSemester")}</Label>
              <select
                id="paid-scope-semester"
                className="h-11 w-full rounded-md border bg-background px-2 text-sm sm:h-9"
                value={scopeSemester}
                disabled={!scopeCohort || semesters.length === 0}
                onChange={(event) => { haptic("selection"); setScopeSemester(event.target.value); }}
              >
                <option value="">{t("admin.userDetail.paid.wholeCohort")}</option>
                {semesters.map((semester) => (
                  <option key={semester.id} value={semester.id}>{semester.label || semester.id}</option>
                ))}
              </select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="paid-days">{t("admin.userDetail.paid.days")}</Label>
              <Input
                id="paid-days"
                inputMode="numeric"
                className="h-11 sm:h-9"
                value={days}
                onChange={(event) => setDays(event.target.value)}
              />
            </div>
          </div>

          {plans.length === 0 && paidPacks.length === 0 ? (
            <div className="flex flex-wrap items-center gap-3 rounded-lg border border-dashed p-4">
              <p className="flex-1 text-sm text-muted-foreground">{t("admin.userDetail.paid.empty")}</p>
              {instanceAdmin ? (
                <Button asChild variant="outline" size="sm" className="min-h-11">
                  <Link href="/admin/content">{t("admin.userDetail.paid.openBilling")}</Link>
                </Button>
              ) : null}
            </div>
          ) : (
            <>
              {plans.length > 0 ? (
                <div className="space-y-2">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    {t("admin.userDetail.paid.plans")}
                  </h3>
                  <div className="grid grid-cols-1 gap-2 lg:grid-cols-2">
                    {plans.map((plan) =>
                      itemRow("plan", plan.id, plan.name || plan.id, [
                        ...(plan.priceLabel ? [plan.priceLabel] : []),
                        ...(plan.answersPerDay
                          ? [t("admin.userDetail.paid.answers", { n: String(plan.answersPerDay) })]
                          : []),
                        ...(plan.voiceMinutesPerDay
                          ? [t("admin.userDetail.paid.voice", { n: String(plan.voiceMinutesPerDay) })]
                          : []),
                        ...(plan.packIds?.length
                          ? [t("admin.userDetail.paid.includesPacks", { n: String(plan.packIds.length) })]
                          : []),
                      ]),
                    )}
                  </div>
                </div>
              ) : null}
              {paidPacks.length > 0 ? (
                <div className="space-y-2">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    {t("admin.userDetail.paid.packs")}
                  </h3>
                  <div className="grid grid-cols-1 gap-2 lg:grid-cols-2">
                    {paidPacks.map((packId) =>
                      itemRow("pack", packId, packLabels.get(packId) ?? packId, [
                        packId,
                        ...(packPrice(packId) ? [packPrice(packId)] : []),
                      ]),
                    )}
                  </div>
                </div>
              ) : null}
            </>
          )}

          <div className="space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              {t("admin.userDetail.paid.allGrants")}
            </h3>
            {liveRows.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t("admin.userDetail.paid.noGrants")}</p>
            ) : (
              <ul className="divide-y rounded-lg border">
                {liveRows.map((row) => (
                  <li key={row.id} className="flex min-h-11 flex-wrap items-center gap-2 px-3 py-2 text-sm">
                    <span className="min-w-0 flex-1">
                      <span className="font-medium">{itemLabel(row.kind, row.item_key)}</span>
                      <span className="text-muted-foreground">
                        {" · "}
                        {row.kind === "plan" ? t("admin.billing.grant.plan") : t("admin.billing.grant.pack")}
                        {" · "}
                        {row.expires_at
                          ? t("admin.userDetail.paid.until", {
                              date: new Date(row.expires_at).toLocaleDateString(dateLocale(lang)),
                            })
                          : t("admin.userDetail.paid.noEnd")}
                      </span>
                      {row.note ? <span className="block text-xs text-muted-foreground">{row.note}</span> : null}
                    </span>
                    <Badge variant="outline" className="max-w-full whitespace-normal text-start">
                      {scopeLabelOf(row)}
                    </Badge>
                    <Badge variant="secondary" className="max-w-full whitespace-normal text-start">
                      {row.subject_type === "cohort"
                        ? t("admin.userDetail.paid.forCohort", { cohort: cohortLabel(row.subject_id) })
                        : t("admin.userDetail.paid.forStudent")}
                    </Badge>
                    {revocable(row) ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="min-h-11"
                        disabled={busyKey !== null}
                        onClick={() => void revokeRow(row)}
                      >
                        {busyKey === `row:${row.id}` ? (
                          <Loader2 className="me-1 size-4 animate-spin" aria-hidden />
                        ) : (
                          <Trash2 className="me-1 size-4" aria-hidden />
                        )}
                        {t("admin.billing.access.revoke")}
                      </Button>
                    ) : (
                      <span className="text-xs text-muted-foreground">
                        {t("admin.userDetail.paid.readOnly")}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </div>
  );
}
