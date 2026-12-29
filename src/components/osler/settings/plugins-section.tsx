"use client";

import * as React from "react";
import { Blocks, CheckCircle2, Download, Loader2, PlugZap, RefreshCw, Trash2 } from "lucide-react";

import { useI18n } from "@/components/osler/i18n-provider";
import { dateLocale } from "@/lib/osler/i18n";
import { SectionHeading } from "@/components/osler/ui-primitives";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/hooks/use-toast";
import { haptic } from "@/lib/osler/native";
import {
  addPluginSource,
  applyPluginUpdate,
  checkPluginUpdate,
  clearAnkiLink,
  createPluginWebhook,
  deletePluginWebhook,
  getAnkiStatus,
  getPluginCatalog,
  getPluginsState,
  installPlugin,
  listPluginWebhooks,
  previewPlugin,
  runPluginAction,
  readAnkiLink,
  removePluginSource,
  replayPluginDelivery,
  savePluginSettings,
  setPluginEnabled,
  testAnkiConnect,
  testPluginWebhook,
  uninstallPlugin,
  writeAnkiLink,
  type AnkiLinkState,
  type AnkiStatus,
  type CatalogEntry,
  type PluginInstall,
  type PluginsState,
} from "@/lib/osler/plugins";

function localized(value: { en: string; ar: string } | undefined, lang: string): string {
  if (!value) return "";
  return lang === "ar" ? value.ar : value.en;
}

export function PluginsSettingsSection() {
  const { t, lang } = useI18n();
  const { toast } = useToast();
  const [state, setState] = React.useState<PluginsState | null>(null);
  const [catalog, setCatalog] = React.useState<CatalogEntry[]>([]);
  const [sourceId, setSourceId] = React.useState("official");
  const [ankiStatus, setAnkiStatus] = React.useState<AnkiStatus | null>(null);
  const [link, setLink] = React.useState<AnkiLinkState>(() => readAnkiLink());
  const [loading, setLoading] = React.useState(true);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [consent, setConsent] = React.useState<CatalogEntry | null>(null);
  const [sourceUrl, setSourceUrl] = React.useState("");
  const [confirmUninstall, setConfirmUninstall] = React.useState<string | null>(null);
  const [openPage, setOpenPage] = React.useState<{ pluginId: string; pageId: string } | null>(null);
  const [webhookData, setWebhookData] = React.useState<Record<string, any>>({});
  // Draft URLs and one-time signing secrets belong to one plugin card.
  // Keeping them in shared state showed one plugin's secret under every
  // other plugin that had a webhook form.
  const [webhookUrls, setWebhookUrls] = React.useState<Record<string, string>>({});
  const [webhookSecrets, setWebhookSecrets] = React.useState<Record<string, string>>({});
  const [settingValues, setSettingValues] = React.useState<Record<string, Record<string, unknown>>>({});

  const refresh = React.useCallback(async (nextSource = sourceId) => {
    setLoading(true);
    setError(null);
    try {
      const [nextState, nextCatalog, nextAnki] = await Promise.all([
        getPluginsState(),
        getPluginCatalog(nextSource).catch(() => ({ plugins: [] as CatalogEntry[] })),
        getAnkiStatus().catch(() => null),
      ]);
      setState(nextState);
      setCatalog(nextCatalog.plugins);
      setAnkiStatus(nextAnki);
    } catch (err: any) {
      setError(err?.message || t("plugins.loadFailed"));
    } finally {
      setLoading(false);
    }
  }, [sourceId, t]);

  React.useEffect(() => { void refresh(); }, [refresh]);

  const act = async (key: string, work: () => Promise<unknown>, success?: string) => {
    haptic("light");
    setBusy(key);
    setError(null);
    try {
      await work();
      if (success) toast({ title: success });
      await refresh();
    } catch (err: any) {
      setError(err?.message || t("plugins.failed"));
      haptic("error");
    } finally {
      setBusy(null);
    }
  };

  const updateLink = (next: AnkiLinkState) => {
    setLink(next);
    writeAnkiLink(next);
  };

  if (loading && !state) {
    return (
      <div className="flex items-center justify-center py-16">
        <Loader2 className="size-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const installedIds = new Set((state?.installs ?? []).map((install) => install.pluginId));
  const ankiInstall = state?.installs.find((install) => install.pluginId === "osler.anki");

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-bold tracking-tight">{t("plugins.title")}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t("plugins.desc")}</p>
      </div>
      {error ? <div className="rounded-xl bg-destructive-soft p-4 text-sm text-destructive">{error}</div> : null}
      {state && !state.enabled ? (
        <div className="rounded-xl bg-warning-soft p-4 text-sm text-warning">{t("plugins.disabled")}</div>
      ) : null}

      {/* Anki link */}
      <section className="space-y-3" id="osler-anki-link">
        <SectionHeading icon={PlugZap}>{t("anki.title")}</SectionHeading>
        <Card className="space-y-4 p-4">
          <p className="text-sm text-muted-foreground">{t("anki.desc")}</p>
          {!ankiInstall ? (
            <p className="text-sm text-warning">{t("anki.notEnabled")}</p>
          ) : null}
          <label className="flex min-h-11 items-center justify-between gap-3 text-sm font-medium">
            {t("anki.enableLink")}
            <Switch
              aria-label={t("anki.enableLink")}
              checked={link.enabled}
              onCheckedChange={(checked) => { haptic("selection"); updateLink({ ...link, enabled: checked }); }}
            />
          </label>
          <div className="rounded-lg border border-border p-3">
            <div className="text-sm font-semibold">{t("anki.desktop")}</div>
            <p className="mt-1 text-sm text-muted-foreground">{t("anki.desktopHint")}</p>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                disabled={busy === "anki-test" || !link.enabled}
                loading={busy === "anki-test"}
                onClick={() => void act("anki-test", async () => {
                  try {
                    await testAnkiConnect();
                  } catch {
                    throw new Error(t("anki.connectionFailed"));
                  }
                  updateLink({ ...link, enabled: true, desktopVerifiedAt: Date.now() });
                }, t("anki.connected"))}
              >
                {t("anki.testConnection")}
              </Button>
              <span className="text-sm text-muted-foreground">
                {link.desktopVerifiedAt ? t("anki.connected") : t("anki.notConnected")}
              </span>
            </div>
          </div>
          <div className="rounded-lg border border-border p-3">
            <div className="text-sm font-semibold">{t("anki.mobile")}</div>
            <p className="mt-1 text-sm text-muted-foreground">{t("anki.mobileHint")}</p>
            <label className="mt-3 flex min-h-11 items-center justify-between gap-3 text-sm font-medium">
              {t("anki.enableMobile")}
              <Switch
                aria-label={t("anki.enableMobile")}
                checked={link.mobileEnabled}
                onCheckedChange={(checked) => { haptic("selection"); updateLink({ ...link, enabled: link.enabled || checked, mobileEnabled: checked }); }}
              />
            </label>
          </div>
          {ankiStatus?.usage ? (
            <p className="text-sm text-muted-foreground">
              {t("anki.limits", {
                free: ankiStatus.usage.freeRemaining,
                paid: ankiStatus.usage.paidRemaining,
                reset: new Date(ankiStatus.usage.resetAt).toLocaleString(dateLocale(lang)),
              })}
            </p>
          ) : null}
          {link.enabled ? (
            <Button variant="ghost" size="sm" onClick={() => { haptic("light"); clearAnkiLink(); setLink(readAnkiLink()); }}>
              {t("anki.disableLink")}
            </Button>
          ) : null}
        </Card>
      </section>

      {/* Installed */}
      <section className="space-y-3">
        <SectionHeading icon={Blocks}>{t("plugins.installed")}</SectionHeading>
        {!state?.installs.length ? (
          <p className="text-sm text-muted-foreground">{t("plugins.noInstalled")}</p>
        ) : state.installs.map((install) => (
          <InstalledPlugin
            key={install.id}
            install={install}
            lang={lang}
            busy={busy}
            confirmUninstall={confirmUninstall === install.pluginId}
            onConfirmUninstall={() => setConfirmUninstall(install.pluginId)}
            onCancelUninstall={() => setConfirmUninstall(null)}
            onToggle={(enabled) => void act(`toggle-${install.pluginId}`, () => setPluginEnabled(install.pluginId, enabled))}
            onUninstall={() => void act(`uninstall-${install.pluginId}`, async () => {
              await uninstallPlugin(install.pluginId);
              setConfirmUninstall(null);
            })}
            onCheckUpdate={() => void act(`update-${install.pluginId}`, async () => {
              const result = await checkPluginUpdate(install.pluginId);
              if (result?.updateAvailable && !result?.applied) toast({ title: t("plugins.updateAvailable") });
            })}
            onApplyUpdate={() => void act(`apply-${install.pluginId}`, () =>
              applyPluginUpdate(install.pluginId, install.pendingUpdate?.addedPermissions ?? []), t("plugins.saved"))}
            openPageId={openPage?.pluginId === install.pluginId ? openPage.pageId : null}
            onOpenPage={(pageId) => setOpenPage(pageId ? { pluginId: install.pluginId, pageId } : null)}
            settingValues={settingValues[install.pluginId] ?? {}}
            onSettingChange={(key, value) => setSettingValues((prev) => ({
              ...prev,
              [install.pluginId]: { ...(prev[install.pluginId] ?? {}), [key]: value },
            }))}
            onSaveSettings={() => void act(`settings-${install.pluginId}`, () =>
              savePluginSettings(install.pluginId, settingValues[install.pluginId] ?? {}), t("plugins.saved"))}
            webhookData={webhookData[install.pluginId]}
            onLoadWebhooks={() => void act(`webhooks-${install.pluginId}`, async () => {
              const data = await listPluginWebhooks(install.pluginId);
              setWebhookData((prev) => ({ ...prev, [install.pluginId]: data }));
            })}
            webhookUrl={webhookUrls[install.pluginId] ?? ""}
            onWebhookUrl={(value) => setWebhookUrls((prev) => ({ ...prev, [install.pluginId]: value }))}
            webhookSecret={webhookSecrets[install.pluginId] ?? null}
            onAddWebhook={() => void act(`add-webhook-${install.pluginId}`, async () => {
              const events = install.manifest?.contributes.webhookEvents ?? [];
              const result = await createPluginWebhook(
                install.pluginId,
                (webhookUrls[install.pluginId] ?? "").trim(),
                events,
              );
              const secret = result?.secret ?? result?.webhook?.secret;
              setWebhookSecrets((prev) => {
                const next = { ...prev };
                if (typeof secret === "string" && secret) next[install.pluginId] = secret;
                else delete next[install.pluginId];
                return next;
              });
              setWebhookUrls((prev) => ({ ...prev, [install.pluginId]: "" }));
              const data = await listPluginWebhooks(install.pluginId);
              setWebhookData((prev) => ({ ...prev, [install.pluginId]: data }));
            }, t("plugins.saved"))}
            onDeleteWebhook={(webhookId) => void act(`del-webhook-${webhookId}`, async () => {
              await deletePluginWebhook(install.pluginId, webhookId);
              const data = await listPluginWebhooks(install.pluginId);
              setWebhookData((prev) => ({ ...prev, [install.pluginId]: data }));
            })}
            onTestWebhook={(webhookId) => void act(`test-webhook-${webhookId}`, () => testPluginWebhook(install.pluginId, webhookId), t("plugins.saved"))}
            onReplay={(deliveryId) => void act(`replay-${deliveryId}`, () => replayPluginDelivery(install.pluginId, deliveryId), t("plugins.saved"))}
            onRunAction={(actionId, kind) => {
              if (kind === "anki-export") {
                document.getElementById("osler-anki-link")?.scrollIntoView({ behavior: "smooth" });
                return;
              }
              void act(`action-${actionId}`, () => runPluginAction(install.pluginId, actionId), t("plugins.saved"));
            }}
          />
        ))}
      </section>

      {/* Sources + catalog */}
      {state?.enabled ? (
        <section className="space-y-3">
          <SectionHeading icon={Download}>{t("plugins.available")}</SectionHeading>
          <Card className="space-y-3 p-4">
            <div className="text-sm font-semibold">{t("plugins.sources")}</div>
            <div className="flex flex-wrap gap-2">
              {(state.sources ?? []).map((source) => (
                <span key={source.id} className="inline-flex items-center gap-1">
                  <Button
                    size="sm"
                    variant={sourceId === source.id ? "default" : "outline"}
                    onClick={() => { haptic("selection"); setSourceId(source.id); void refresh(source.id); }}
                  >
                    {source.official ? t("plugins.officialSource") : source.name}
                  </Button>
                  {!source.official ? (
                    <Button
                      size="iconSm"
                      variant="ghost"
                      aria-label={t("plugins.delete")}
                      onClick={() => void act(`source-${source.id}`, async () => {
                        await removePluginSource(source.id);
                        setSourceId("official");
                      })}
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  ) : null}
                </span>
              ))}
            </div>
            <div className="flex flex-col gap-2 sm:flex-row">
              <Input
                value={sourceUrl}
                onChange={(event) => setSourceUrl(event.target.value)}
                placeholder={t("plugins.sourceUrl")}
                aria-label={t("plugins.sourceUrl")}
                dir="ltr"
              />
              <Button
                disabled={!sourceUrl.trim() || busy === "add-source"}
                loading={busy === "add-source"}
                onClick={() => void act("add-source", async () => {
                  const result = await addPluginSource(sourceUrl.trim());
                  setSourceId(result.source.id);
                  setCatalog(result.plugins);
                  setSourceUrl("");
                }, t("plugins.saved"))}
              >
                {t("plugins.addSource")}
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">{t("plugins.sourceHint")}</p>
          </Card>

          {!catalog.length ? (
            <p className="text-sm text-muted-foreground">{t("plugins.noAvailable")}</p>
          ) : catalog.map((entry) => (
            <Card key={`${entry.sourceId}:${entry.pluginId}`} className="space-y-2 p-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <div className="font-semibold">{localized(entry.manifest.name, lang)}</div>
                  <div className="text-sm text-muted-foreground">{localized(entry.manifest.description, lang)}</div>
                  <div className="mt-1 text-xs text-muted-foreground">
                    {t("plugins.version", { version: entry.version })} · {t("plugins.by", { author: entry.manifest.author })} · {t("plugins.trust")}: {entry.manifest.trust}
                  </div>
                </div>
                {installedIds.has(entry.pluginId) ? (
                  <Badge variant="secondary"><CheckCircle2 className="size-3" /> {t("plugins.installedBadge")}</Badge>
                ) : (
                  <Button size="sm" onClick={() => { haptic("light"); setConsent(entry); }}>
                    {t("plugins.install")}
                  </Button>
                )}
              </div>
              <div className="flex flex-wrap gap-1">
                {entry.manifest.permissions.map((permission) => (
                  <Badge key={permission} variant="outline">{permission}</Badge>
                ))}
              </div>
            </Card>
          ))}
        </section>
      ) : null}

      <Dialog open={!!consent} onOpenChange={(open) => { if (!open) setConsent(null); }}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
          {consent ? (
            <>
              <DialogHeader>
                <DialogTitle>{t("plugins.consentTitle", { name: localized(consent.manifest.name, lang) })}</DialogTitle>
                <DialogDescription>{t("plugins.consentDesc")}</DialogDescription>
              </DialogHeader>
              <div className="space-y-4 text-sm">
                <p className="text-muted-foreground">{localized(consent.manifest.description, lang)}</p>
                <div>
                  <div className="font-semibold">{t("plugins.permissions")}</div>
                  <div className="mt-2 flex flex-wrap gap-1">
                    {consent.manifest.permissions.map((permission) => (
                      <Badge key={permission} variant="outline">{permission}</Badge>
                    ))}
                  </div>
                </div>
                <div>
                  <div className="font-semibold">{t("plugins.networkDomains")}</div>
                  <p className="mt-1 text-muted-foreground" dir="ltr">
                    {consent.manifest.networkDomains.length ? consent.manifest.networkDomains.join(", ") : t("plugins.noNetwork")}
                  </p>
                </div>
                <p className="text-muted-foreground">
                  {t("plugins.trust")}: {consent.manifest.trust} · {t("plugins.version", { version: consent.version })} · {t("plugins.by", { author: consent.manifest.author })}
                </p>
              </div>
              <DialogFooter>
                <Button variant="ghost" onClick={() => setConsent(null)}>{t("plugins.cancel")}</Button>
                <Button
                  loading={busy === `install-${consent.pluginId}`}
                  onClick={() => void act(`install-${consent.pluginId}`, async () => {
                    // Re-preview only to detect a swap. Installing the
                    // fresh manifest here would silently grant whatever
                    // permissions/domains appeared after the student read
                    // the consent card; show the new card and stop instead.
                    const fresh = await previewPlugin(consent.sourceId, consent.pluginId);
                    if (fresh.manifestHash !== consent.manifestHash) {
                      setConsent(fresh);
                      throw new Error(t("plugins.manifestChanged"));
                    }
                    await installPlugin(consent.sourceId, consent);
                    setConsent(null);
                  }, t("plugins.installedBadge"))}
                >
                  {t("plugins.install")}
                </Button>
              </DialogFooter>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function InstalledPlugin(props: {
  install: PluginInstall;
  lang: string;
  busy: string | null;
  confirmUninstall: boolean;
  onConfirmUninstall: () => void;
  onCancelUninstall: () => void;
  onToggle: (enabled: boolean) => void;
  onUninstall: () => void;
  onCheckUpdate: () => void;
  onApplyUpdate: () => void;
  openPageId: string | null;
  onOpenPage: (pageId: string | null) => void;
  settingValues: Record<string, unknown>;
  onSettingChange: (key: string, value: unknown) => void;
  onSaveSettings: () => void;
  webhookData: any;
  onLoadWebhooks: () => void;
  webhookUrl: string;
  onWebhookUrl: (value: string) => void;
  webhookSecret: string | null;
  onAddWebhook: () => void;
  onDeleteWebhook: (webhookId: string) => void;
  onTestWebhook: (webhookId: string) => void;
  onReplay: (deliveryId: string) => void;
  onRunAction: (actionId: string, kind: string) => void;
}) {
  const { t } = useI18n();
  const { install, lang } = props;
  const manifest = install.manifest;
  if (!manifest) return null;
  const page = manifest.contributes.pages.find((entry) => entry.id === props.openPageId);
  return (
    <Card className="space-y-3 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="font-semibold">{localized(manifest.name, lang)}</div>
          <div className="text-sm text-muted-foreground">{localized(manifest.description, lang)}</div>
          <div className="mt-1 text-xs text-muted-foreground">
            {t("plugins.version", { version: install.version })} · {manifest.trust}
            {install.revoked ? ` · ${t("plugins.revoked")}` : ""}
            {!install.trustAllowed ? ` · ${t("plugins.trustNotAllowed")}` : ""}
          </div>
        </div>
        <Switch checked={install.enabled} onCheckedChange={props.onToggle} aria-label={t("plugins.enable")} />
      </div>
      <div className="flex flex-wrap gap-1">
        {install.permissions.map((permission) => <Badge key={permission} variant="outline">{permission}</Badge>)}
      </div>

      {install.pendingUpdate ? (
        <div className="rounded-lg bg-warning-soft p-3 text-sm">
          <div className="font-semibold text-warning">
            {t("plugins.updateAvailable")} · {t("plugins.version", { version: install.pendingUpdate.version })}
          </div>
          <div className="mt-1 text-muted-foreground">
            {t("plugins.newPermissions")}: {install.pendingUpdate.addedPermissions.join(", ") || "—"}
          </div>
          <Button size="sm" className="mt-2" onClick={props.onApplyUpdate}>
            {t("plugins.applyUpdate")}
          </Button>
        </div>
      ) : null}

      {manifest.contributes.actions.length ? (
        <div className="flex flex-wrap gap-2">
          {manifest.contributes.actions.map((action) => (
            <Button
              key={action.id}
              size="sm"
              variant="outline"
              disabled={!install.effectiveEnabled}
              onClick={() => props.onRunAction(action.id, action.kind)}
            >
              {localized(action.label, lang)}
            </Button>
          ))}
        </div>
      ) : null}

      {manifest.contributes.pages.length ? (
        <div className="space-y-2">
          <div className="text-sm font-semibold">{t("plugins.pages")}</div>
          <div className="flex flex-wrap gap-2">
            {manifest.contributes.pages.map((entry) => (
              <Button
                key={entry.id}
                size="sm"
                variant={props.openPageId === entry.id ? "default" : "outline"}
                onClick={() => props.onOpenPage(props.openPageId === entry.id ? null : entry.id)}
              >
                {localized(entry.label, lang)}
              </Button>
            ))}
          </div>
          {page ? (
            <div className="space-y-2 rounded-lg border border-border p-3 text-sm">
              {page.blocks.map((block, index) => (
                <div key={index}>
                  {block.title ? <div className="font-semibold">{localized(block.title, lang)}</div> : null}
                  {block.body ? <p className="text-muted-foreground">{localized(block.body, lang)}</p> : null}
                  {block.type === "list" && block.items ? (
                    <ul className="list-disc ps-5 text-muted-foreground">
                      {block.items.map((item, i) => <li key={i}>{localized(item, lang)}</li>)}
                    </ul>
                  ) : null}
                  {block.type === "link" && block.href ? (
                    <a className="text-primary-bright underline" href={block.href} target="_blank" rel="noreferrer">
                      {block.title ? localized(block.title, lang) : block.href}
                    </a>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {manifest.contributes.settings.length ? (
        <div className="space-y-2">
          <div className="text-sm font-semibold">{t("plugins.settings")}</div>
          {manifest.contributes.settings.map((field) => {
            const value = props.settingValues[field.key] ?? install.settings[field.key] ?? field.default ?? "";
            return (
              <label key={field.key} className="block text-sm">
                <span className="font-medium">{localized(field.label, lang)}</span>
                {field.type === "boolean" ? (
                  <span className="ms-3 inline-flex align-middle">
                    <Switch aria-label={localized(field.label, lang)} checked={value === true} onCheckedChange={(checked) => props.onSettingChange(field.key, checked)} />
                  </span>
                ) : field.type === "select" ? (
                  <select
                    className="mt-1 min-h-11 w-full rounded-lg border border-border-strong bg-background px-3"
                    value={String(value)}
                    onChange={(event) => props.onSettingChange(field.key, event.target.value)}
                  >
                    {(field.options ?? []).map((option) => (
                      <option key={option.value} value={option.value}>{localized(option.label, lang)}</option>
                    ))}
                  </select>
                ) : (
                  <Input
                    className="mt-1"
                    type={field.type === "secret" ? "password" : field.type === "number" ? "number" : "text"}
                    value={String(value)}
                    placeholder={field.type === "secret" && install.secretSet.includes(field.key) ? "••••••••" : undefined}
                    onChange={(event) => props.onSettingChange(
                      field.key,
                      field.type === "number" ? Number(event.target.value) : event.target.value,
                    )}
                  />
                )}
              </label>
            );
          })}
          <Button size="sm" variant="outline" onClick={props.onSaveSettings}>{t("plugins.saveSettings")}</Button>
        </div>
      ) : null}

      {manifest.permissions.includes("webhooks.send") ? (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="text-sm font-semibold">{t("plugins.webhooks")}</div>
            <Button size="sm" variant="outline" onClick={props.onLoadWebhooks}>
              <RefreshCw className="size-4" /> {t("plugins.deliveries")}
            </Button>
          </div>
          {(props.webhookData?.webhooks ?? []).map((hook: any) => (
            <div key={hook.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-3 text-sm">
              <span dir="ltr" className="break-all">{hook.url}</span>
              <span className="flex gap-1">
                <Button size="sm" variant="outline" onClick={() => props.onTestWebhook(hook.id)}>{t("plugins.testWebhook")}</Button>
                <Button size="sm" variant="ghost" onClick={() => props.onDeleteWebhook(hook.id)}>{t("plugins.delete")}</Button>
              </span>
            </div>
          ))}
          <div className="flex flex-col gap-2 sm:flex-row">
            <Input
              value={props.webhookUrl}
              onChange={(event) => props.onWebhookUrl(event.target.value)}
              placeholder={t("plugins.webhookUrl")}
              aria-label={t("plugins.webhookUrl")}
              dir="ltr"
            />
            <Button disabled={!props.webhookUrl.trim()} onClick={props.onAddWebhook}>{t("plugins.addWebhook")}</Button>
          </div>
          <p className="text-xs text-muted-foreground">
            {t("plugins.webhookEvents")}: {manifest.contributes.webhookEvents.join(", ")}
          </p>
          {props.webhookSecret ? (
            <p className="break-all rounded-lg bg-warning-soft p-3 text-sm text-warning" dir="ltr">
              {t("plugins.webhookSecret")}: {props.webhookSecret}
            </p>
          ) : null}
          {(props.webhookData?.deliveries ?? []).slice(0, 10).map((delivery: any) => (
            <div key={delivery.id} className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
              <span>{delivery.event} · {delivery.status} · {delivery.attempts}</span>
              <Button size="sm" variant="ghost" onClick={() => props.onReplay(delivery.id)}>{t("plugins.replay")}</Button>
            </div>
          ))}
        </div>
      ) : null}

      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={props.onCheckUpdate}>
          <RefreshCw className="size-4" /> {t("plugins.checkUpdate")}
        </Button>
        {!props.confirmUninstall ? (
          <Button size="sm" variant="ghost" className="text-destructive" onClick={props.onConfirmUninstall}>
            <Trash2 className="size-4" /> {t("plugins.uninstall")}
          </Button>
        ) : (
          <span className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-destructive">{t("plugins.uninstallWarn")}</span>
            <Button size="sm" variant="destructive" onClick={props.onUninstall}>{t("plugins.confirmUninstall")}</Button>
            <Button size="sm" variant="ghost" onClick={props.onCancelUninstall}>{t("plugins.cancel")}</Button>
          </span>
        )}
      </div>
    </Card>
  );
}
