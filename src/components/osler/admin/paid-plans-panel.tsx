"use client";

import * as React from "react";
import { Loader2, Plus, Save, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useI18n } from "@/components/osler/i18n-provider";
import { LoadingState } from "@/components/osler/ui-primitives";
import { useToast } from "@/hooks/use-toast";
import {
  adminApi,
  errText,
  type AdminBilling,
  type AdminBillingPlan,
} from "@/components/osler/admin/admin-api";
import { PackPicker } from "@/components/osler/admin/pack-picker";
import { useAdminIdentity } from "@/components/osler/admin/admin-context";
import {
  packOptionsFromContent,
  withConfiguredPacks,
  type PackOption,
} from "@/lib/osler/pack-options";

/**
 * Paid plans, in Settings (Eyad, 2026-12-29: no Paid tab).
 *
 * A pack's lock, price and copy protection live on the pack itself in
 * Content; unlocking a student lives in Users. What remains instance-wide
 * is the plan catalogue — price label, AI allowance, voice, storage and
 * bundled packs — plus the default copy-protection switches a newly
 * locked pack starts from. Saving preserves the cohort paid packs,
 * prices and per-pack protection exactly as loaded.
 */

const EMPTY_BILLING: AdminBilling = {
  plans: [],
  paidPacks: [],
  cohortPaidPacks: {},
  packPrices: {},
  packProtection: {},
  protection: { blockCopy: true, blockPrint: true, blockSelect: true, blockContextMenu: true },
};

function megabytes(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return "";
  return String(Math.round(bytes / 1_000_000));
}

export function PaidPlansPanel() {
  const { t } = useI18n();
  const { toast } = useToast();
  const identity = useAdminIdentity();
  // Plans are instance terms: a batch_admin reads them and grants inside
  // their batches; repricing stays with the instance admin (the Worker
  // refuses the PUT either way — this keeps the screen honest).
  const instanceAdmin = identity.capabilities.manageInstance ?? identity.capabilities.manageUsers ?? false;

  const [loading, setLoading] = React.useState(true);
  const [saving, setSaving] = React.useState(false);
  const [billing, setBilling] = React.useState<AdminBilling>(EMPTY_BILLING);
  const [catalog, setCatalog] = React.useState<PackOption[]>([]);
  const [catalogLoading, setCatalogLoading] = React.useState(true);
  const [catalogFailed, setCatalogFailed] = React.useState(false);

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
        ...Object.values(billing.cohortPaidPacks ?? {}).flat(),
        ...billing.plans.flatMap((plan) => plan.packIds ?? []),
      ]),
    [catalog, billing],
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

    </div>
  );
}
