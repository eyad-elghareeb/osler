"use client";

import * as React from "react";
import { CreditCard, Loader2, Plus, Save, Trash2, UserRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useI18n } from "@/components/osler/i18n-provider";
import { dateLocale } from "@/lib/osler/i18n";
import { LoadingState } from "@/components/osler/ui-primitives";
import { useToast } from "@/hooks/use-toast";
import {
  adminApi,
  errText,
  type AdminAccessView,
  type AdminBilling,
  type AdminBillingPlan,
  type AdminCohort,
} from "@/components/osler/admin/admin-api";
import { PackPicker } from "@/components/osler/admin/pack-picker";
import { useAdminIdentity } from "@/components/osler/admin/admin-context";
import {
  packOptionsFromContent,
  withConfiguredPacks,
  type PackOption,
} from "@/lib/osler/pack-options";

/**
 * Paid access, the admin surface.
 *
 * Two halves. The top half is what this instance sells: the plans (their price
 * label, their AI allowance and their storage) and which packs are sold on
 * their own. The bottom half is who has been given any of it, and it exists
 * because a gateway is not available to every instance: an admin takes payment
 * however they can and flips the entitlement here.
 *
 * The server owns every number. This screen types a price label and a
 * protection switch; it never sends an allowance a student could be given, and
 * the Worker re-validates the plan id against the config it stored.
 *
 * On copying: the switches below stop copy, print, selection and the context
 * menu on a paid page. None of them stops a screenshot, and the copy here says
 * so rather than promising something the browser cannot do.
 */

const EMPTY_BILLING: AdminBilling = {
  plans: [],
  paidPacks: [],
  protection: { blockCopy: true, blockPrint: true, blockSelect: true, blockContextMenu: true },
};

function megabytes(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return "";
  return String(Math.round(bytes / 1_000_000));
}

function formatDate(ts: number | null, lang: Parameters<typeof dateLocale>[0]): string {
  if (!ts) return "—";
  return new Date(ts).toLocaleString(dateLocale(lang), { dateStyle: "medium", timeStyle: "short" });
}

export function BillingPanel() {
  const { t, lang } = useI18n();
  const { toast } = useToast();
  const identity = useAdminIdentity();
  // Plans are instance terms: a batch_admin reads them and grants inside
  // their batches; repricing stays with the instance admin (the Worker
  // refuses the PUT either way — this keeps the screen honest).
  const instanceAdmin = identity.capabilities.manageInstance ?? identity.capabilities.manageUsers ?? false;

  const [loading, setLoading] = React.useState(true);
  const [saving, setSaving] = React.useState(false);
  const [billing, setBilling] = React.useState<AdminBilling>(EMPTY_BILLING);

  // The grant form. Kept flat: this is a money path, so every field is visible
  // rather than tucked behind a dialog that can be submitted half-filled.
  const [subjectType, setSubjectType] = React.useState<"user" | "cohort">("user");
  const [subjectId, setSubjectId] = React.useState("");
  const [kind, setKind] = React.useState<"plan" | "pack">("plan");
  const [planId, setPlanId] = React.useState("");
  const [packId, setPackId] = React.useState("");
  const [days, setDays] = React.useState("");
  const [grantCohort, setGrantCohort] = React.useState("");
  const [grantSemester, setGrantSemester] = React.useState("");
  const [note, setNote] = React.useState("");
  const [granting, setGranting] = React.useState(false);

  // The pickable catalog: every published pack, plus the cohort registry
  // the grant scopes pick from. Both load beside the billing settings and
  // fail soft — the picker still accepts a typed category/pack, and the
  // scope selects fall back to "everywhere".
  const [catalog, setCatalog] = React.useState<PackOption[]>([]);
  const [catalogLoading, setCatalogLoading] = React.useState(true);
  const [catalogFailed, setCatalogFailed] = React.useState(false);
  const [cohorts, setCohorts] = React.useState<AdminCohort[]>([]);

  const [lookup, setLookup] = React.useState("");
  const [access, setAccess] = React.useState<AdminAccessView | null>(null);
  const [lookingUp, setLookingUp] = React.useState(false);

  React.useEffect(() => {
    let alive = true;
    adminApi
      .billingPlans()
      .then((res) => {
        if (alive) setBilling({ ...EMPTY_BILLING, ...res.billing });
      })
      .catch((error) => toast({ title: t("admin.billing.loadFailed"), description: errText(error), variant: "destructive" }))
      .finally(() => {
        if (alive) setLoading(false);
      });
    adminApi
      .listAllContent("published")
      .then((items) => {
        if (alive) setCatalog(packOptionsFromContent(items));
      })
      .catch(() => {
        if (alive) setCatalogFailed(true);
      })
      .finally(() => {
        if (alive) setCatalogLoading(false);
      });
    adminApi
      .cohorts()
      .then((res) => {
        if (alive) setCohorts((res.registry ?? []).filter((cohort) => cohort.status === "active"));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [t, toast]);

  // Configured ids stay pickable even when the catalog does not list them
  // (a D1 bank's paid id, a pack since unpublished), so opening this page
  // can never silently drop a saved pack.
  const packOptions = React.useMemo(
    () =>
      withConfiguredPacks(catalog, [
        ...billing.paidPacks,
        ...billing.plans.flatMap((plan) => plan.packIds ?? []),
        packId,
      ]),
    [catalog, billing, packId],
  );
  React.useEffect(() => {
    if (!instanceAdmin && !grantCohort && cohorts.length > 0) setGrantCohort(cohorts[0].id);
  }, [instanceAdmin, grantCohort, cohorts]);

  const scopeSemesters = React.useMemo(
    () =>
      cohorts
        .filter((cohort) => !grantCohort || cohort.id === grantCohort)
        .flatMap((cohort) =>
          cohort.semesters
            .filter((semester) => semester.status === "active")
            .map((semester) => ({ ...semester, cohortLabel: cohort.label || cohort.id })),
        ),
    [cohorts, grantCohort],
  );

  const patchPlan = (index: number, patch: Partial<AdminBillingPlan>) => {
    setBilling((current) => ({
      ...current,
      plans: current.plans.map((plan, i) => (i === index ? { ...plan, ...patch } : plan)),
    }));
  };

  const addPlan = () => {
    setBilling((current) => ({
      ...current,
      plans: [...current.plans, { id: "", name: "", priceLabel: "", aiAllowance: { tokensPerDay: undefined, usdPerDay: undefined } }],
    }));
  };

  const removePlan = (index: number) => {
    setBilling((current) => ({ ...current, plans: current.plans.filter((_, i) => i !== index) }));
  };

  const save = async () => {
    setSaving(true);
    try {
      const res = await adminApi.saveBillingPlans(billing);
      setBilling({ ...EMPTY_BILLING, ...res.billing });
      toast({ title: t("admin.billing.saved") });
    } catch (error) {
      toast({ title: t("admin.billing.saveFailed"), description: errText(error), variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  const grant = async () => {
    setGranting(true);
    try {
      const parsedDays = days.trim() === "" ? undefined : Number(days);
      await adminApi.grantEntitlement({
        subjectType,
        subjectId: subjectId.trim(),
        kind,
        ...(kind === "plan" ? { planId } : { packId: packId.trim() }),
        ...(parsedDays && Number.isFinite(parsedDays) ? { expiresInDays: parsedDays } : {}),
        ...(subjectType === "user" && grantCohort.trim() ? { cohortId: grantCohort.trim().toLowerCase() } : {}),
        ...(grantSemester.trim() ? { semesterId: grantSemester.trim() } : {}),
        note: note.trim() || null,
      });
      toast({ title: t("admin.billing.grant.granted") });
      setNote("");
      if (lookup.trim()) await runLookup(lookup.trim());
    } catch (error) {
      toast({ title: t("admin.billing.grant.failed"), description: errText(error), variant: "destructive" });
    } finally {
      setGranting(false);
    }
  };

  const runLookup = async (username: string) => {
    setLookingUp(true);
    try {
      setAccess(await adminApi.userAccess({ username }));
    } catch (error) {
      setAccess(null);
      toast({ title: t("admin.billing.access.notFound"), description: errText(error), variant: "destructive" });
    } finally {
      setLookingUp(false);
    }
  };

  const revoke = async (id: string) => {
    try {
      await adminApi.revokeEntitlement(id);
      toast({ title: t("admin.billing.grant.revoked") });
      if (access) setAccess(await adminApi.userAccess({ userId: access.userId }));
    } catch (error) {
      toast({ title: t("admin.billing.grant.failed"), description: errText(error), variant: "destructive" });
    }
  };

  if (loading) return <LoadingState label={t("admin.billing.loading")} />;

  return (
    <div className="space-y-6">
      {/* ── What this instance sells ── */}
      <fieldset disabled={!instanceAdmin} className="min-w-0">
      <section className="space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold">{t("admin.billing.plans.title")}</h2>
            <p className="text-sm text-muted-foreground">{t("admin.billing.plans.desc")}</p>
          </div>
          {instanceAdmin ? (
          <div className="flex w-full gap-2 sm:w-auto">
            <Button variant="outline" size="sm" className="h-11 flex-1 sm:h-8 sm:flex-none" onClick={addPlan}>
              <Plus className="me-1 h-4 w-4" /> {t("admin.billing.plan.add")}
            </Button>
            <Button size="sm" className="h-11 flex-1 sm:h-8 sm:flex-none" onClick={save} disabled={saving}>
              {saving ? <Loader2 className="me-1 h-4 w-4 animate-spin" /> : <Save className="me-1 h-4 w-4" />}
              {t("admin.billing.save")}
            </Button>
          </div>
          ) : null}
        </div>

        {billing.plans.length === 0 ? (
          <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">{t("admin.billing.plans.empty")}</p>
        ) : (
          <div className="space-y-4">
            {billing.plans.map((plan, index) => (
              <div key={index} className="osler-card--default">
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  <div className="space-y-1">
                    <Label htmlFor={`plan-id-${index}`}>{t("admin.billing.plan.id")}</Label>
                    <Input
                      id={`plan-id-${index}`}
                      value={plan.id}
                      placeholder="pro"
                      onChange={(event) => patchPlan(index, { id: event.target.value.toLowerCase().replace(/[^a-z0-9-]/g, "") })}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={`plan-name-${index}`}>{t("admin.billing.plan.name")}</Label>
                    <Input id={`plan-name-${index}`} value={plan.name} onChange={(event) => patchPlan(index, { name: event.target.value })} />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={`plan-price-${index}`}>{t("admin.billing.plan.price")}</Label>
                    <Input
                      id={`plan-price-${index}`}
                      value={plan.priceLabel}
                      placeholder={t("admin.billing.plan.priceHint")}
                      onChange={(event) => patchPlan(index, { priceLabel: event.target.value })}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={`plan-answers-${index}`}>{t("admin.billing.plan.answers")}</Label>
                    <Input
                      id={`plan-answers-${index}`}
                      inputMode="numeric"
                      value={plan.answersPerDay ?? ""}
                      placeholder="50"
                      onChange={(event) =>
                        patchPlan(index, { answersPerDay: event.target.value === "" ? undefined : Number(event.target.value) })
                      }
                    />
                    {plan.answersPerDay ? (
                      <p className="text-xs text-muted-foreground">
                        {t("admin.billing.plan.answersHint", { tokens: String(plan.answersPerDay * 1800) })}
                      </p>
                    ) : null}
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={`plan-voice-${index}`}>{t("admin.billing.plan.voice")}</Label>
                    <Input
                      id={`plan-voice-${index}`}
                      inputMode="numeric"
                      value={plan.voiceMinutesPerDay ?? ""}
                      placeholder="240"
                      onChange={(event) =>
                        patchPlan(index, { voiceMinutesPerDay: event.target.value === "" ? undefined : Number(event.target.value) })
                      }
                    />
                    <p className="text-xs text-muted-foreground">{t("admin.billing.plan.voiceHint")}</p>
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={`plan-usd-${index}`}>{t("admin.billing.plan.usd")}</Label>
                    <Input
                      id={`plan-usd-${index}`}
                      inputMode="decimal"
                      value={plan.aiAllowance?.usdPerDay ?? ""}
                      onChange={(event) =>
                        patchPlan(index, {
                          aiAllowance: { ...plan.aiAllowance, usdPerDay: event.target.value === "" ? undefined : Number(event.target.value) },
                        })
                      }
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={`plan-storage-${index}`}>{t("admin.billing.plan.storage")}</Label>
                    <Input
                      id={`plan-storage-${index}`}
                      inputMode="numeric"
                      value={megabytes(plan.storageBytes)}
                      onChange={(event) =>
                        patchPlan(index, {
                          storageBytes: event.target.value === "" ? undefined : Number(event.target.value) * 1_000_000,
                        })
                      }
                    />
                  </div>
                  <div className="space-y-1 sm:col-span-2">
                    <Label htmlFor={`plan-packs-${index}`}>{t("admin.billing.plan.packs")}</Label>
                    <PackPicker
                      id={`plan-packs-${index}`}
                      options={packOptions}
                      value={plan.packIds ?? []}
                      loading={catalogLoading}
                      failed={catalogFailed}
                      ariaLabel={t("admin.billing.plan.packs")}
                      onChange={(packIds) => patchPlan(index, { packIds })}
                    />
                  </div>
                </div>
                <div className="mt-3 flex justify-end">
                  <Button variant="ghost" size="sm" onClick={() => removePlan(index)}>
                    <Trash2 className="me-1 h-4 w-4" /> {t("admin.billing.plan.remove")}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Packs sold on their own */}
        <div className="osler-card--default">
          <h3 className="text-sm font-semibold">{t("admin.billing.packs.title")}</h3>
          <p className="mb-3 text-sm text-muted-foreground">{t("admin.billing.packs.desc")}</p>
          <PackPicker
            options={packOptions}
            value={billing.paidPacks}
            loading={catalogLoading}
            failed={catalogFailed}
            ariaLabel={t("admin.billing.packs.title")}
            onChange={(paidPacks) => setBilling((current) => ({ ...current, paidPacks }))}
          />
        </div>

        {/* Copy protection */}
        <div className="osler-card--default">
          <h3 className="text-sm font-semibold">{t("admin.billing.protection.title")}</h3>
          <p className="mb-3 text-sm text-muted-foreground">{t("admin.billing.protection.desc")}</p>
          <div className="grid gap-3 sm:grid-cols-2">
            {(
              [
                ["blockCopy", "admin.billing.protection.copy"],
                ["blockPrint", "admin.billing.protection.print"],
                ["blockSelect", "admin.billing.protection.select"],
                ["blockContextMenu", "admin.billing.protection.menu"],
              ] as const
            ).map(([key, label]) => (
              <div key={key} className="flex items-center justify-between gap-3 rounded-md border p-3">
                <Label htmlFor={`protect-${key}`} className="text-sm font-normal">
                  {t(label)}
                </Label>
                <Switch
                  id={`protect-${key}`}
                  checked={billing.protection[key]}
                  onCheckedChange={(checked) =>
                    setBilling((current) => ({ ...current, protection: { ...current.protection, [key]: checked } }))
                  }
                />
              </div>
            ))}
          </div>
        </div>
      </section>
      </fieldset>

      {/* ── Who has it ── */}
      <section className="space-y-4">
        <div>
          <h2 className="flex items-center gap-2 text-base font-semibold">
            <CreditCard className="h-4 w-4" /> {t("admin.billing.grant.title")}
          </h2>
          <p className="text-sm text-muted-foreground">{t("admin.billing.grant.desc")}</p>
        </div>

        <div className="grid gap-3 osler-card--default sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="grant-subject">{t("admin.billing.grant.subject")}</Label>
            <select
              id="grant-subject"
              className="h-9 w-full rounded-md border bg-background px-2 text-sm"
              value={subjectType}
              onChange={(event) => setSubjectType(event.target.value === "cohort" ? "cohort" : "user")}
            >
              <option value="user">{t("admin.billing.grant.user")}</option>
              <option value="cohort">{t("admin.billing.grant.cohort")}</option>
            </select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="grant-subject-id">{t("admin.billing.grant.subjectId")}</Label>
            {subjectType === "cohort" && cohorts.length > 0 ? (
              <select
                id="grant-subject-id"
                className="h-11 w-full rounded-md border bg-background px-2 text-sm sm:h-9"
                value={subjectId}
                onChange={(event) => setSubjectId(event.target.value)}
              >
                <option value="">{t("admin.billing.grant.pickCohort")}</option>
                {cohorts.map((cohort) => (
                  <option key={cohort.id} value={cohort.id}>
                    {cohort.label || cohort.id}
                  </option>
                ))}
              </select>
            ) : (
              <Input id="grant-subject-id" value={subjectId} onChange={(event) => setSubjectId(event.target.value)} />
            )}
          </div>
          <div className="space-y-1">
            <Label htmlFor="grant-kind">{t("admin.billing.grant.kind")}</Label>
            <select
              id="grant-kind"
              className="h-9 w-full rounded-md border bg-background px-2 text-sm"
              value={kind}
              onChange={(event) => setKind(event.target.value === "pack" ? "pack" : "plan")}
            >
              <option value="plan">{t("admin.billing.grant.plan")}</option>
              <option value="pack">{t("admin.billing.grant.pack")}</option>
            </select>
          </div>
          {kind === "plan" ? (
            <div className="space-y-1">
              <Label htmlFor="grant-plan">{t("admin.billing.grant.whichPlan")}</Label>
              <select
                id="grant-plan"
                className="h-9 w-full rounded-md border bg-background px-2 text-sm"
                value={planId}
                onChange={(event) => setPlanId(event.target.value)}
              >
                <option value="">—</option>
                {billing.plans
                  .filter((plan) => plan.id)
                  .map((plan) => (
                    <option key={plan.id} value={plan.id}>
                      {plan.name || plan.id}
                      {plan.priceLabel ? ` · ${plan.priceLabel}` : ""}
                    </option>
                  ))}
              </select>
            </div>
          ) : (
            <div className="space-y-1">
              <Label htmlFor="grant-pack">{t("admin.billing.grant.packId")}</Label>
              <PackPicker
                id="grant-pack"
                multiple={false}
                options={packOptions}
                value={packId ? [packId] : []}
                loading={catalogLoading}
                failed={catalogFailed}
                ariaLabel={t("admin.billing.grant.packId")}
                onChange={(next) => setPackId(next[0] ?? "")}
              />
            </div>
          )}
          <div className="space-y-1">
            <Label htmlFor="grant-days">{t("admin.billing.grant.days")}</Label>
            <Input id="grant-days" inputMode="numeric" value={days} onChange={(event) => setDays(event.target.value)} />
          </div>
          {subjectType === "user" ? (
            <div className="space-y-1">
              <Label htmlFor="grant-cohort">{t("admin.billing.grant.cohortScope")}</Label>
              {cohorts.length > 0 ? (
                <select
                  id="grant-cohort"
                  className="h-11 w-full rounded-md border bg-background px-2 text-sm sm:h-9"
                  value={grantCohort}
                  onChange={(event) => {
                    setGrantCohort(event.target.value);
                    // A semester from another cohort no longer applies.
                    setGrantSemester("");
                  }}
                >
                  <option value="">{t("admin.billing.grant.everywhere")}</option>
                  {cohorts.map((cohort) => (
                    <option key={cohort.id} value={cohort.id}>
                      {cohort.label || cohort.id}
                    </option>
                  ))}
                </select>
              ) : (
                <Input id="grant-cohort" value={grantCohort} placeholder="61" onChange={(event) => setGrantCohort(event.target.value)} />
              )}
            </div>
          ) : null}
          <div className="space-y-1">
            <Label htmlFor="grant-semester">{t("admin.billing.grant.semesterScope")}</Label>
            {scopeSemesters.length > 0 ? (
              <select
                id="grant-semester"
                className="h-11 w-full rounded-md border bg-background px-2 text-sm sm:h-9"
                value={grantSemester}
                onChange={(event) => setGrantSemester(event.target.value)}
              >
                <option value="">{t("admin.billing.grant.everywhere")}</option>
                {scopeSemesters.map((semester) => (
                  <option key={semester.id} value={semester.id}>
                    {grantCohort ? semester.label || semester.id : `${semester.cohortLabel} · ${semester.label || semester.id}`}
                  </option>
                ))}
              </select>
            ) : (
              <Input id="grant-semester" value={grantSemester} placeholder="61-s10" onChange={(event) => setGrantSemester(event.target.value)} />
            )}
          </div>
          <p className="text-xs text-muted-foreground sm:col-span-2">{t("admin.billing.grant.scopeHint")}</p>
          <div className="space-y-1">
            <Label htmlFor="grant-note">{t("admin.billing.grant.note")}</Label>
            <Input id="grant-note" value={note} onChange={(event) => setNote(event.target.value)} />
          </div>
          <div className="sm:col-span-2">
            <Button onClick={grant} disabled={granting || !subjectId.trim() || (kind === "plan" ? !planId : !packId.trim())}>
              {granting ? <Loader2 className="me-1 h-4 w-4 animate-spin" /> : <Plus className="me-1 h-4 w-4" />}
              {t("admin.billing.grant.submit")}
            </Button>
          </div>
        </div>

        <div className="osler-card--default">
          <div className="flex flex-wrap items-end gap-2">
            <div className="flex-1 space-y-1">
              <Label htmlFor="access-lookup">{t("admin.billing.access.lookup")}</Label>
              <Input
                id="access-lookup"
                value={lookup}
                placeholder={t("admin.billing.access.lookupHint")}
                onChange={(event) => setLookup(event.target.value)}
              />
            </div>
            <Button variant="outline" onClick={() => runLookup(lookup.trim())} disabled={lookingUp || !lookup.trim()}>
              {lookingUp ? <Loader2 className="me-1 h-4 w-4 animate-spin" /> : <UserRound className="me-1 h-4 w-4" />}
              {t("admin.billing.access.check")}
            </Button>
          </div>

          {access && (
            <div className="mt-4 space-y-3">
              <p className="text-sm">
                <span className="font-semibold">{access.username}</span>
                {access.cohortId ? <span className="text-muted-foreground"> · {access.cohortId}</span> : null}
              </p>
              <p className="text-sm">
                {t("admin.billing.access.plan")}:{" "}
                {access.plan ? (
                  <span className="font-semibold">
                    {access.plan.name}
                    {access.plan.priceLabel ? ` · ${access.plan.priceLabel}` : ""}
                  </span>
                ) : (
                  <span className="text-muted-foreground">{t("admin.billing.access.none")}</span>
                )}
                {access.plan ? (
                  <span className="text-muted-foreground">
                    {" · "}
                    {t("admin.billing.access.until")}: {access.plan.expiresAt ? formatDate(access.plan.expiresAt, lang) : t("admin.billing.access.noExpiry")}
                  </span>
                ) : null}
              </p>
              {access.packs.length > 0 && (
                <p className="text-sm">
                  {t("admin.billing.access.packs")}: <span className="font-semibold">{access.packs.join(", ")}</span>
                </p>
              )}
              {access.entitlements.length > 0 && (
                <ul className="divide-y rounded-md border">
                  {access.entitlements.map((entry) => (
                    <li key={entry.id} className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm">
                      <span>
                        <span className="font-semibold">{entry.item_key}</span>
                        <span className="text-muted-foreground">
                          {" · "}
                          {entry.kind === "plan" ? t("admin.billing.grant.plan") : t("admin.billing.grant.pack")}
                          {" · "}
                          {entry.expires_at ? formatDate(entry.expires_at, lang) : t("admin.billing.access.noExpiry")}
                          {entry.cohort_id || entry.semester_id
                            ? ` · ${t("admin.billing.access.scope")}: ${[entry.cohort_id, entry.semester_id].filter(Boolean).join(" / ")}`
                            : ""}
                        </span>
                        {entry.note ? <span className="block text-xs text-muted-foreground">{entry.note}</span> : null}
                      </span>
                      <Button variant="ghost" size="sm" onClick={() => revoke(entry.id)}>
                        <Trash2 className="me-1 h-4 w-4" /> {t("admin.billing.access.revoke")}
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
