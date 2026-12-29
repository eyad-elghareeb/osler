"use client";

import * as React from "react";
import { Blocks, Plus, Save, Trash2 } from "lucide-react";

import { useI18n } from "@/components/osler/i18n-provider";
import { LoadingState, OslerCard } from "@/components/osler/ui-primitives";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/hooks/use-toast";
import { haptic } from "@/lib/osler/native";
import { adminApi, errText } from "@/components/osler/admin/admin-api";

/**
 * Super-admin plugin governance + Anki export limits.
 *
 * Stored under `worker.plugins` in the instance config document. The
 * config PATCH door is instance-admin only on the Worker, so a cohort
 * admin cannot change any of this even by calling the API directly;
 * this panel is also only rendered in the super-admin settings rail.
 * 0 disables that Anki category.
 */

type Trust = "first-party" | "reviewed" | "community";
const TRUST_LEVELS: Trust[] = ["first-party", "reviewed", "community"];

interface AnkiLimits {
  enabled: boolean;
  timezone: string;
  freeDaily: number;
  freeBatch: number;
  paidDaily: number;
  paidBatch: number;
  batchBytes: number;
  imageBytes: number;
  imagesPerCard: number;
  cardTextBytes: number;
}

interface AnkiOverride extends Partial<Omit<AnkiLimits, "enabled">> {
  cohortId: string;
  semesterId?: string | null;
}

interface PluginSettings {
  enabled: boolean;
  allowedTrust: Trust[];
  revoked: string[];
  anki: AnkiLimits & { overrides: AnkiOverride[] };
}

const DEFAULTS: PluginSettings = {
  enabled: true,
  allowedTrust: ["first-party", "reviewed", "community"],
  revoked: [],
  anki: {
    enabled: true,
    timezone: "Africa/Cairo",
    freeDaily: 200,
    freeBatch: 100,
    paidDaily: 50,
    paidBatch: 25,
    batchBytes: 25 * 1024 * 1024,
    imageBytes: 2 * 1024 * 1024,
    imagesPerCard: 10,
    cardTextBytes: 100 * 1024,
    overrides: [],
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function num(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function parseSettings(raw: unknown): PluginSettings {
  const r = isRecord(raw) ? raw : {};
  const ankiRaw = isRecord(r.anki) ? r.anki : {};
  const d = DEFAULTS.anki;
  const overrides: AnkiOverride[] = [];
  if (Array.isArray(ankiRaw.overrides)) {
    for (const entry of ankiRaw.overrides) {
      if (!isRecord(entry) || typeof entry.cohortId !== "string" || !entry.cohortId.trim()) continue;
      const override: AnkiOverride = {
        cohortId: entry.cohortId,
        semesterId: typeof entry.semesterId === "string" && entry.semesterId ? entry.semesterId : null,
      };
      for (const key of ["freeDaily", "freeBatch", "paidDaily", "paidBatch", "batchBytes", "imageBytes", "imagesPerCard", "cardTextBytes"] as const) {
        if (entry[key] !== undefined) override[key] = num(entry[key], d[key]);
      }
      if (typeof entry.timezone === "string" && entry.timezone) override.timezone = entry.timezone;
      overrides.push(override);
    }
  }
  return {
    enabled: typeof r.enabled === "boolean" ? r.enabled : true,
    allowedTrust: Array.isArray(r.allowedTrust)
      ? TRUST_LEVELS.filter((level) => (r.allowedTrust as unknown[]).includes(level))
      : [...DEFAULTS.allowedTrust],
    revoked: Array.isArray(r.revoked)
      ? r.revoked.filter((id): id is string => typeof id === "string")
      : [],
    anki: {
      enabled: typeof ankiRaw.enabled === "boolean" ? ankiRaw.enabled : true,
      timezone: typeof ankiRaw.timezone === "string" && ankiRaw.timezone ? ankiRaw.timezone : d.timezone,
      freeDaily: num(ankiRaw.freeDaily, d.freeDaily),
      freeBatch: num(ankiRaw.freeBatch, d.freeBatch),
      paidDaily: num(ankiRaw.paidDaily, d.paidDaily),
      paidBatch: num(ankiRaw.paidBatch, d.paidBatch),
      batchBytes: num(ankiRaw.batchBytes, d.batchBytes),
      imageBytes: num(ankiRaw.imageBytes, d.imageBytes),
      imagesPerCard: num(ankiRaw.imagesPerCard, d.imagesPerCard),
      cardTextBytes: num(ankiRaw.cardTextBytes, d.cardTextBytes),
      overrides,
    },
  };
}

const LIMIT_FIELDS = [
  ["freeDaily", "admin.plugins.anki.freeDaily"],
  ["freeBatch", "admin.plugins.anki.freeBatch"],
  ["paidDaily", "admin.plugins.anki.paidDaily"],
  ["paidBatch", "admin.plugins.anki.paidBatch"],
  ["imagesPerCard", "admin.plugins.anki.imagesPerCard"],
] as const;

const BYTE_FIELDS = [
  ["batchBytes", "admin.plugins.anki.batchMb", 1024 * 1024],
  ["imageBytes", "admin.plugins.anki.imageMb", 1024 * 1024],
  ["cardTextBytes", "admin.plugins.anki.cardTextKb", 1024],
] as const;

export function PluginsAdminPanel() {
  const { t } = useI18n();
  const { toast } = useToast();
  const [loading, setLoading] = React.useState(true);
  const [saving, setSaving] = React.useState(false);
  const [settings, setSettings] = React.useState<PluginSettings>(DEFAULTS);
  const [revokedText, setRevokedText] = React.useState("");

  React.useEffect(() => {
    let alive = true;
    adminApi.getSiteConfig()
      .then((config) => {
        if (!alive) return;
        const worker = isRecord(config.worker) ? config.worker : {};
        const parsed = parseSettings(worker.plugins);
        setSettings(parsed);
        setRevokedText(parsed.revoked.join("\n"));
      })
      .catch((error) => toast({ title: t("admin.plugins.loadFailed"), description: errText(error), variant: "destructive" }))
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [t, toast]);

  const save = async () => {
    haptic("light");
    setSaving(true);
    try {
      const revoked = [...new Set(revokedText.split(/[\n,]/).map((id) => id.trim()).filter(Boolean))];
      const next = { ...settings, revoked };
      await adminApi.patchSiteConfig({ worker: { plugins: next } });
      setSettings(next);
      haptic("success");
      toast({ title: t("admin.plugins.saved") });
    } catch (error) {
      haptic("error");
      toast({ title: t("admin.plugins.saveFailed"), description: errText(error), variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  if (loading) return <LoadingState />;

  const setAnki = (patch: Partial<PluginSettings["anki"]>) =>
    setSettings((prev) => ({ ...prev, anki: { ...prev.anki, ...patch } }));

  return (
    <OslerCard padding="roomy" className="space-y-5">
      <div className="flex items-start gap-3">
        <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary-bright">
          <Blocks className="size-4" />
        </div>
        <div className="min-w-0">
          <h3 className="text-sm font-semibold">{t("admin.settings.section.plugins")}</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">{t("admin.plugins.desc")}</p>
        </div>
      </div>

      <div className="space-y-3">
        <label className="flex min-h-11 items-center justify-between gap-3 text-sm font-medium">
          {t("admin.plugins.enabled")}
          <Switch
            checked={settings.enabled}
            onCheckedChange={(checked) => { haptic("selection"); setSettings((prev) => ({ ...prev, enabled: checked })); }}
            aria-label={t("admin.plugins.enabled")}
          />
        </label>
        <div>
          <Label className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            {t("admin.plugins.allowedTrust")}
          </Label>
          <div className="mt-2 space-y-2">
            {TRUST_LEVELS.map((level) => (
              <label key={level} className="flex min-h-11 items-center justify-between gap-3 text-sm" dir="ltr">
                {level}
                <Switch
                  checked={settings.allowedTrust.includes(level)}
                  onCheckedChange={(checked) => {
                    haptic("selection");
                    setSettings((prev) => ({
                      ...prev,
                      allowedTrust: checked
                        ? [...prev.allowedTrust, level]
                        : prev.allowedTrust.filter((entry) => entry !== level),
                    }));
                  }}
                  aria-label={level}
                />
              </label>
            ))}
          </div>
        </div>
        <div>
          <Label htmlFor="plugins-revoked" className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            {t("admin.plugins.revoked")}
          </Label>
          <textarea
            id="plugins-revoked"
            className="mt-1 min-h-20 w-full rounded-lg border border-border-strong bg-background px-3 py-2 text-sm"
            value={revokedText}
            onChange={(event) => setRevokedText(event.target.value)}
            placeholder="com.example.plugin"
            dir="ltr"
          />
          <p className="mt-1 text-2xs text-muted-foreground">{t("admin.plugins.revokedHint")}</p>
        </div>
      </div>

      <div className="space-y-3 border-t border-border pt-4">
        <h4 className="text-sm font-semibold">{t("admin.plugins.anki.title")}</h4>
        <label className="flex min-h-11 items-center justify-between gap-3 text-sm font-medium">
          {t("admin.plugins.anki.enabled")}
          <Switch
            checked={settings.anki.enabled}
            onCheckedChange={(checked) => { haptic("selection"); setAnki({ enabled: checked }); }}
            aria-label={t("admin.plugins.anki.enabled")}
          />
        </label>
        <div>
          <Label htmlFor="anki-timezone" className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            {t("admin.plugins.anki.timezone")}
          </Label>
          <Input
            id="anki-timezone"
            className="mt-1"
            value={settings.anki.timezone}
            onChange={(event) => setAnki({ timezone: event.target.value })}
            dir="ltr"
          />
          <p className="mt-1 text-2xs text-muted-foreground">{t("admin.plugins.anki.zeroHint")}</p>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {LIMIT_FIELDS.map(([key, labelKey]) => (
            <div key={key}>
              <Label htmlFor={`anki-${key}`} className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                {t(labelKey as never)}
              </Label>
              <Input
                id={`anki-${key}`}
                className="mt-1"
                type="number"
                min={0}
                value={settings.anki[key]}
                onChange={(event) => setAnki({ [key]: Math.max(0, Math.floor(Number(event.target.value) || 0)) })}
              />
            </div>
          ))}
          {BYTE_FIELDS.map(([key, labelKey, unit]) => (
            <div key={key}>
              <Label htmlFor={`anki-${key}`} className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                {t(labelKey as never)}
              </Label>
              <Input
                id={`anki-${key}`}
                className="mt-1"
                type="number"
                min={0}
                step="any"
                value={Math.round((settings.anki[key] / unit) * 100) / 100}
                onChange={(event) => setAnki({ [key]: Math.max(0, Math.round((Number(event.target.value) || 0) * unit)) })}
              />
            </div>
          ))}
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <h5 className="text-sm font-semibold">{t("admin.plugins.anki.overrides")}</h5>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                haptic("light");
                setAnki({ overrides: [...settings.anki.overrides, { cohortId: "", semesterId: null }] });
              }}
            >
              <Plus className="size-4" /> {t("admin.plugins.anki.addOverride")}
            </Button>
          </div>
          <p className="text-2xs text-muted-foreground">{t("admin.plugins.anki.overridesHint")}</p>
          {settings.anki.overrides.map((override, index) => {
            const update = (patch: Partial<AnkiOverride>) =>
              setAnki({
                overrides: settings.anki.overrides.map((entry, i) => (i === index ? { ...entry, ...patch } : entry)),
              });
            return (
              <div key={index} className="grid grid-cols-1 gap-2 rounded-xl border border-border p-3 sm:grid-cols-2">
                <Input
                  value={override.cohortId}
                  onChange={(event) => update({ cohortId: event.target.value })}
                  placeholder={t("admin.plugins.anki.cohortId")}
                  aria-label={t("admin.plugins.anki.cohortId")}
                  dir="ltr"
                />
                <Input
                  value={override.semesterId ?? ""}
                  onChange={(event) => update({ semesterId: event.target.value || null })}
                  placeholder={t("admin.plugins.anki.semesterId")}
                  aria-label={t("admin.plugins.anki.semesterId")}
                  dir="ltr"
                />
                {(["freeDaily", "paidDaily", "freeBatch", "paidBatch"] as const).map((key) => (
                  <Input
                    key={key}
                    type="number"
                    min={0}
                    value={override[key] ?? ""}
                    placeholder={t(`admin.plugins.anki.${key}` as never)}
                    aria-label={t(`admin.plugins.anki.${key}` as never)}
                    onChange={(event) => update({
                      [key]: event.target.value === "" ? undefined : Math.max(0, Math.floor(Number(event.target.value) || 0)),
                    })}
                  />
                ))}
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-destructive sm:col-span-2"
                  onClick={() => {
                    haptic("light");
                    setAnki({ overrides: settings.anki.overrides.filter((_, i) => i !== index) });
                  }}
                >
                  <Trash2 className="size-4" /> {t("admin.plugins.anki.removeOverride")}
                </Button>
              </div>
            );
          })}
        </div>
      </div>

      <Button loading={saving} onClick={() => void save()}>
        <Save className="size-4" /> {t("admin.plugins.save")}
      </Button>
    </OslerCard>
  );
}
