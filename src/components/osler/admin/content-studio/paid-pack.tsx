"use client";

/**
 * Paid access on the pack itself (Eyad, 2026-12-29: no Paid tab).
 *
 * A pack card carries a credit-card mark with its price when it is locked
 * in the active batch, and the detail/preview panel is where the lock,
 * price and copy protection are edited — scoped to that batch, so a
 * namesake pack in another batch is untouched. Unlocking a student stays
 * in Users; plans stay in Settings.
 */
import * as React from "react";
import { CreditCard, Loader2 } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  adminApi,
  errText,
  paidPackState,
  type AdminBilling,
  type AdminBillingProtection,
} from "@/components/osler/admin/admin-api";
import type { ContentTreeNode } from "@/components/osler/admin/content-tree-pane";
import { isDraftsFolder, stripKeyspace, studentPathOf } from "./types";

/**
 * The pack a node belongs to, or null when it cannot be sold: a category
 * root, the drafts overlay, or a staged/unpublished file. A folder at
 * exactly `category/pack` is the pack; a published file inside one names
 * its pack by the first two path segments.
 */
export function packIdOfNode(node: ContentTreeNode): string | null {
  if (isDraftsFolder(node) || node.staged) return null;
  if (node.r2Key?.startsWith("content-staging/")) return null;
  const path =
    (node.cloudObject ? studentPathOf(node.cloudObject) : null) ??
    (node.r2Key ? stripKeyspace(node.r2Key) : null);
  if (!path) return null;
  const segments = path.split("/").filter(Boolean);
  if (segments.length < 2) return null;
  if (node.kind === "folder" && segments.length !== 2) return null;
  return `${segments[0]}/${segments[1]}`;
}

/** Credit-card mark + price, shown on a paid pack's card/row. */
export function PaidBadge({
  billing,
  cohortId,
  packId,
  className,
}: {
  billing: AdminBilling | null;
  cohortId: string | null;
  packId: string | null;
  className?: string;
}) {
  const { t } = useI18n();
  if (!packId) return null;
  const state = paidPackState(billing, cohortId, packId);
  if (!state.paid) return null;
  return (
    <span
      data-paid-badge
      title={t("admin.studio.paid.locked")}
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full border border-warning/40 bg-warning-soft px-1.5 py-0.5 text-2xs font-semibold leading-none text-foreground",
        className,
      )}
    >
      <CreditCard className="size-3 text-warning" aria-hidden />
      {state.priceLabel || t("admin.studio.paid.badge")}
    </span>
  );
}

const PROTECTION_SWITCHES = [
  ["blockCopy", "admin.billing.protection.copy"],
  ["blockPrint", "admin.billing.protection.print"],
  ["blockSelect", "admin.billing.protection.select"],
  ["blockContextMenu", "admin.billing.protection.menu"],
] as const;

export function PaidPackSection({
  packId,
  cohortId,
  cohortLabel,
  billing,
  canEdit,
  onBillingChange,
}: {
  packId: string;
  cohortId: string | null;
  cohortLabel: string | null;
  billing: AdminBilling | null;
  canEdit: boolean;
  onBillingChange: (billing: AdminBilling) => void;
}) {
  const { t } = useI18n();
  const { toast } = useToast();
  const state = paidPackState(billing, cohortId, packId);
  const [paid, setPaid] = React.useState(state.paid);
  const [price, setPrice] = React.useState(state.priceLabel);
  const [protection, setProtection] = React.useState<AdminBillingProtection>(state.protection);
  const [saving, setSaving] = React.useState(false);

  // Re-seed when the pack, batch or server state changes under us.
  const seed = `${cohortId ?? ""}|${packId}|${state.paid}|${state.priceLabel}|${JSON.stringify(state.protection)}`;
  const [lastSeed, setLastSeed] = React.useState(seed);
  if (seed !== lastSeed) {
    setLastSeed(seed);
    setPaid(state.paid);
    setPrice(state.priceLabel);
    setProtection(state.protection);
  }

  const dirty =
    paid !== state.paid ||
    price.trim() !== state.priceLabel ||
    PROTECTION_SWITCHES.some(([key]) => protection[key] !== state.protection[key]);

  const save = async () => {
    if (!cohortId) return;
    setSaving(true);
    try {
      const res = await adminApi.setPaidPack({
        cohortId,
        packId,
        paid,
        priceLabel: price.trim(),
        protection,
      });
      onBillingChange(res.billing);
      haptic("success");
      toast({ title: t("admin.studio.paid.saved") });
    } catch (error) {
      haptic("error");
      toast({ title: t("admin.studio.paid.failed"), description: errText(error), variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <section data-paid-pack-section className="shrink-0 space-y-3 border-b border-border p-3.5">
      <div>
        <h3 className="flex items-center gap-1.5 text-sm font-semibold">
          <CreditCard className="size-4 text-warning" aria-hidden />
          {t("admin.studio.paid.title")}
        </h3>
        <p className="mt-0.5 text-xs leading-snug text-muted-foreground">
          {cohortId
            ? t("admin.studio.paid.desc", { cohort: cohortLabel || cohortId })
            : t("admin.studio.paid.noCohort")}
        </p>
        {state.legacy && cohortId ? (
          <p className="mt-1 text-xs leading-snug text-warning">
            {t("admin.studio.paid.legacy", { cohort: cohortLabel || cohortId })}
          </p>
        ) : null}
        {!canEdit && cohortId ? (
          <p className="mt-1 text-xs leading-snug text-muted-foreground">{t("admin.studio.paid.readOnly")}</p>
        ) : null}
      </div>

      <div className="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2">
        <Label htmlFor="paid-pack-lock" className="text-sm font-medium">
          {paid ? t("admin.studio.paid.locked") : t("admin.studio.paid.open")}
        </Label>
        <Switch
          id="paid-pack-lock"
          checked={paid}
          disabled={!canEdit || !cohortId || saving}
          onCheckedChange={(next) => { haptic("selection"); setPaid(next); }}
          className="h-7 w-12 shrink-0 [&_[data-slot=switch-thumb]]:size-5"
        />
      </div>

      <div className="space-y-1">
        <Label htmlFor="paid-pack-price">{t("admin.studio.paid.price")}</Label>
        <Input
          id="paid-pack-price"
          value={price}
          placeholder={t("admin.studio.paid.priceHint")}
          disabled={!canEdit || !cohortId || saving}
          maxLength={60}
          onChange={(event) => setPrice(event.target.value)}
        />
      </div>

      <div className="grid grid-cols-1 gap-1.5">
        {PROTECTION_SWITCHES.map(([key, label]) => (
          <div key={key} className="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-1.5">
            <Label htmlFor={`paid-pack-${key}`} className="text-xs font-normal">
              {t(label)}
            </Label>
            <Switch
              id={`paid-pack-${key}`}
              checked={protection[key]}
              disabled={!canEdit || !cohortId || saving || !paid}
              onCheckedChange={(checked) => {
                haptic("selection");
                setProtection((current) => ({ ...current, [key]: checked }));
              }}
            />
          </div>
        ))}
      </div>
      <p className="text-2xs leading-snug text-muted-foreground">{t("admin.billing.protection.desc")}</p>

      {canEdit && cohortId ? (
        <Button size="sm" className="w-full" disabled={!dirty || saving} onClick={() => void save()}>
          {saving ? <Loader2 className="me-1.5 size-3.5 animate-spin" aria-hidden /> : null}
          {t("admin.studio.paid.save")}
        </Button>
      ) : null}
    </section>
  );
}
