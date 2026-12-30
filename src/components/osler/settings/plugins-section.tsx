"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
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
import { notes as notesStore } from "@/lib/osler/storage";
import { EXCALIDRAW_PLUGIN_ID } from "@/lib/osler/plugins/excalidraw-scene";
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
  HOST_WIDGET_OPEN_EVENT,
  installPlugin,
  listPluginWebhooks,
  previewPlugin,
  rejectPluginUpdate,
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

/** Permissions with no host consumer yet — labelled, never sold as live. */
const DECLARED_ONLY_PERMISSIONS = new Set([
  "export.content", "import.content", "notifications.send", "ai.provider",
]);

function PermissionList({ permissions, t }: { permissions: string[]; t: (key: never) => string }) {
  const tr = t as (key: string) => string;
  return (
    <ul className="mt-2 space-y-1">
      {permissions.map((permission) => (
        <li key={permission} className="flex flex-wrap items-center gap-2">
          <Badge variant="outline">{permission}</Badge>
          <span className="text-muted-foreground">{tr(`plugins.perm.${permission}`)}</span>
          {DECLARED_ONLY_PERMISSIONS.has(permission) ? (
            <Badge variant="secondary">{tr("plugins.declaredOnly")}</Badge>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

export function PluginsSettingsSection() {
  const router = useRouter();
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
  const [drawingCount, setDrawingCount] = React.useState<number | null>(null);
  React.useEffect(() => {
    if (confirmUninstall !== EXCALIDRAW_PLUGIN_ID) return;
    let cancelled = false;
    notesStore.list()
      .then((list) => { if (!cancelled) setDrawingCount(list.filter((n) => n.kind === "drawing").length); })
      .catch(() => { if (!cancelled) setDrawingCount(null); });
    return () => { cancelled = true; };
  }, [confirmUninstall]);
  const [openPage, setOpenPage] = React.useState<{ pluginId: string; pageId: string } | null>(null);
  const [webhookData, setWebhookData] = React.useState<Record<string, any>>({});
  // Draft URLs and one-time signing secrets belong to one plugin card.
  // Keeping them in shared state showed one plugin's secret under every
  // other plugin that had a webhook form.
  const [webhookUrls, setWebhookUrls] = React.useState<Record<string, string>>({});
  const [webhookSecrets, setWebhookSecrets] = React.useState<Record<string, string>>({});
  const [settingValues, setSettingValues] = React.useState<Record<string, Record<string, unknown>>>({});
  const [carryoverOk, setCarryoverOk] = React.useState(false);
  const [confirmAction, setConfirmAction] = React.useState<string | null>(null);
  // act() refreshes after add/remove-source, and a refresh keyed on
  // the render's stale sourceId overwrote the new source's catalog
  // with the old one's (or an empty one after removal). The ref is
  // updated at choose time; only the latest refresh may land, so a
  // slow earlier catalog cannot overwrite a newer choice either.
  const sourceIdRef = React.useRef("official");
  const refreshSeqRef = React.useRef(0);
  const chooseSource = (next: string) => {
    sourceIdRef.current = next;
    setSourceId(next);
  };

  const refresh = React.useCallback(async (nextSource?: string) => {
    const seq = (refreshSeqRef.current += 1);
    setLoading(true);
    setError(null);
    try {
      const [nextState, nextCatalog, nextAnki] = await Promise.all([
        getPluginsState(),
        getPluginCatalog(nextSource ?? sourceIdRef.current).catch(() => ({ plugins: [] as CatalogEntry[] })),
        getAnkiStatus().catch(() => null),
      ]);
      if (refreshSeqRef.current !== seq) return;
      setState(nextState);
      setCatalog(nextCatalog.plugins);
      setAnkiStatus(nextAnki);
    } catch (err: any) {
      if (refreshSeqRef.current === seq) setError(err?.message || t("plugins.loadFailed"));
    } finally {
      if (refreshSeqRef.current === seq) setLoading(false);
    }
  }, [t]);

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
    <div className="space-y-5">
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
          <div className="rounded-lg border border-border p-3">
            <div className="text-sm font-semibold">{t("anki.mobile")}</div>
            <p className="mt-1 text-sm text-muted-foreground">{t("anki.mobileHint")}</p>
          </div>
          <div className="rounded-lg border border-border p-3">
            <div className="text-sm font-semibold">{t("anki.desktop")}</div>
            <p className="mt-1 text-sm text-muted-foreground">{t("anki.desktopHint")}</p>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                disabled={busy === "anki-test"}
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
          {ankiStatus?.usage ? (
            <p className="text-sm text-muted-foreground">
              {t("anki.limits", {
                free: ankiStatus.usage.freeRemaining,
                paid: ankiStatus.usage.paidRemaining,
                reset: new Date(ankiStatus.usage.resetAt).toLocaleString(dateLocale(lang)),
              })}
            </p>
          ) : null}
          {link.desktopVerifiedAt || link.lastDeck ? (
            <Button variant="ghost" size="sm" onClick={() => { haptic("light"); clearAnkiLink(); setLink(readAnkiLink()); }}>
              {t("anki.disableLink")}
            </Button>
          ) : null}
        </Card>
      </section>

      {/* Installed */}
      <section className="space-y-3">
        <SectionHeading icon={Blocks}>{t("plugins.installed")}</SectionHeading>
        <p className="text-xs text-muted-foreground">{t("plugins.disableHint")}</p>
        {!state?.installs.length ? (
          <p className="text-sm text-muted-foreground">{t("plugins.noInstalled")}</p>
        ) : state.installs.map((install) => (
          <InstalledPlugin
            key={install.id}
            install={install}
            lang={lang}
            busy={busy}
            confirmUninstall={confirmUninstall === install.pluginId}
            uninstallWarning={install.pluginId === EXCALIDRAW_PLUGIN_ID && drawingCount !== null
              ? t("plugins.uninstallDrawingWarn", { n: drawingCount })
              : undefined}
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
            onRejectUpdate={() => void act(`reject-${install.pluginId}`, () =>
              rejectPluginUpdate(install.pluginId), t("plugins.saved"))}
            confirmActionId={confirmAction}
            onConfirmAction={setConfirmAction}
            openPageId={openPage?.pluginId === install.pluginId ? openPage.pageId : null}
            onOpenPage={(pageId) => setOpenPage(pageId ? { pluginId: install.pluginId, pageId } : null)}
            settingValues={settingValues[install.pluginId] ?? {}}
            onSettingChange={(key, value) => setSettingValues((prev) => ({
              ...prev,
              [install.pluginId]: { ...(prev[install.pluginId] ?? {}), [key]: value },
            }))}
            onSaveSettings={() => void act(`settings-${install.pluginId}`, async () => {
              await savePluginSettings(install.pluginId, settingValues[install.pluginId] ?? {});
              // Staged values (a typed secret included) clear once
              // saved; the fields then read the stored values back.
              setSettingValues((prev) => {
                const next = { ...prev };
                delete next[install.pluginId];
                return next;
              });
            }, t("plugins.saved"))}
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
            onRunAction={(action, confirm) => {
              if (action.kind === "widget") {
                // Host-rendered surface: open it here, no server round-trip.
                // The drawing surface lives in Notes; the timer floats.
                if (action.target === "excalidraw") {
                  router.push("/notes/");
                  return;
                }
                window.dispatchEvent(new CustomEvent(HOST_WIDGET_OPEN_EVENT, { detail: action.target ?? "pomodoro" }));
                return;
              }
              if (action.kind === "anki-export") {
                document.getElementById("osler-anki-link")?.scrollIntoView({ behavior: "smooth" });
                return;
              }
              void act(`action-${action.id}`, async () => {
                const result = await runPluginAction(install.pluginId, action.id, {}, confirm);
                setConfirmAction(null);
                if (result?.kind === "link" && typeof result.target === "string") {
                  window.open(result.target, "_blank", "noopener,noreferrer");
                } else if (result?.kind === "page" && typeof result.target === "string") {
                  setOpenPage({ pluginId: install.pluginId, pageId: result.target });
                } else if (result?.kind === "webhook") {
                  toast({ title: t("plugins.actionQueued") });
                }
              });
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
                    onClick={() => { haptic("selection"); chooseSource(source.id); void refresh(source.id); }}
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
                        chooseSource("official");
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
                  chooseSource(result.source.id);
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
                    {t("plugins.version", { version: entry.version })} · {t("plugins.by", { author: entry.manifest.author })} · {t("plugins.trust")}: {t(`plugins.trust.${entry.manifest.trust}` as never)} · {t("plugins.license")}: {entry.manifest.license}
                  </div>
                </div>
                {installedIds.has(entry.pluginId)
                  && (state?.installs.find((i) => i.pluginId === entry.pluginId)?.sourceId ?? entry.sourceId) === entry.sourceId ? (
                  <Badge variant="secondary"><CheckCircle2 className="size-3" /> {t("plugins.installedBadge")}</Badge>
                ) : (
                  <Button size="sm" onClick={() => {
                    haptic("light"); setCarryoverOk(false);
                    void previewPlugin(entry.sourceId, entry.pluginId)
                      .then((fresh) => setConsent(fresh))
                      .catch(() => setConsent(entry));
                  }}>
                    {installedIds.has(entry.pluginId) ? t("plugins.reinstall") : t("plugins.install")}
                  </Button>
                )}
              </div>
              <PermissionList permissions={entry.manifest.permissions} t={t as never} />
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
                  <PermissionList permissions={consent.manifest.permissions} t={t as never} />
                </div>
                <div>
                  <div className="font-semibold">{t("plugins.networkDomains")}</div>
                  <p className="mt-1 text-muted-foreground" dir="ltr">
                    {consent.manifest.networkDomains.length ? consent.manifest.networkDomains.join(", ") : t("plugins.noNetwork")}
                  </p>
                </div>
                <dl className="space-y-1 text-muted-foreground">
                  <div>{t("plugins.trust")}: {t(`plugins.trust.${consent.manifest.trust}` as never)} · {t("plugins.version", { version: consent.version })} · {t("plugins.by", { author: consent.manifest.author })}</div>
                  <div>{t("plugins.license")}: {consent.manifest.license}</div>
                  <div>{t("plugins.source")}: <span dir="ltr">{consent.sourceId === "official" ? t("plugins.officialSource") : (state?.sources.find((src) => src.id === consent.sourceId)?.url ?? consent.sourceId)}</span></div>
                  {consent.manifest.homepage ? (
                    <div>{t("plugins.homepage")}: <a className="text-primary-bright underline" href={consent.manifest.homepage} target="_blank" rel="noreferrer" dir="ltr">{consent.manifest.homepage}</a></div>
                  ) : null}
                  <div>{t("plugins.offline")}: {consent.manifest.offline.mode} · {t("plugins.quota", { bytes: consent.manifest.storageQuotaBytes })}</div>
                  {consent.manifest.contributes.webhookEvents.length ? (
                    <div>{t("plugins.events")}: <span dir="ltr">{consent.manifest.contributes.webhookEvents.join(", ")}</span></div>
                  ) : null}
                  {consent.manifest.contributes.actions.length ? (
                    <div>{t("plugins.actions")}: {consent.manifest.contributes.actions.map((a) => localized(a.label, lang)).join("، ")}</div>
                  ) : null}
                  {consent.manifest.contributes.pages.length ? (
                    <div>{t("plugins.pages")}: {consent.manifest.contributes.pages.map((pg) => localized(pg.label, lang)).join("، ")}</div>
                  ) : null}
                  {consent.manifest.contributes.settings.length ? (
                    <div>{t("plugins.settings")}: {consent.manifest.contributes.settings.map((f) => localized(f.label, lang)).join("، ")}</div>
                  ) : null}
                  {consent.manifest.contributes.settings.some((f) => f.type === "secret") ? (
                    <div>{t("plugins.secretFields")}: {consent.manifest.contributes.settings.filter((f) => f.type === "secret").map((f) => localized(f.label, lang)).join("، ")}</div>
                  ) : null}
                  {consent.manifest.contributes.exporters.length ? (
                    <div>{t("plugins.exporters")}: {consent.manifest.contributes.exporters.join(", ")}</div>
                  ) : null}
                </dl>
                {consent.existingInstall && !consent.existingInstall.sameSource ? (
                  <label className="flex items-start gap-2 rounded-lg bg-warning-soft p-3 text-warning">
                    <input type="checkbox" className="mt-1" checked={carryoverOk}
                      onChange={(event) => setCarryoverOk(event.target.checked)} />
                    <span>{t("plugins.carryoverWarn")} {t("plugins.carryoverConfirm")}</span>
                  </label>
                ) : null}
              </div>
              <DialogFooter>
                <Button variant="ghost" onClick={() => setConsent(null)}>{t("plugins.cancel")}</Button>
                <Button
                  disabled={!!consent.existingInstall && !consent.existingInstall.sameSource && !carryoverOk}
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
                    await installPlugin(consent.sourceId, consent, { confirmCarryover: carryoverOk });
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
  uninstallWarning?: string;
  onConfirmUninstall: () => void;
  onCancelUninstall: () => void;
  onToggle: (enabled: boolean) => void;
  onUninstall: () => void;
  onCheckUpdate: () => void;
  onApplyUpdate: () => void;
  onRejectUpdate: () => void;
  confirmActionId: string | null;
  onConfirmAction: (actionId: string | null) => void;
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
  onRunAction: (action: { id: string; kind: string; target?: string; destructive?: boolean }, confirm: boolean) => void;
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
            {t("plugins.version", { version: install.version })} · {t(`plugins.trust.${manifest.trust}` as never)} · {t("plugins.license")}: {manifest.license}
            {install.revoked ? ` · ${t("plugins.revoked")}` : ""}
            {!install.trustAllowed ? ` · ${t("plugins.trustNotAllowed")}` : ""}
          </div>
        </div>
        <Switch checked={install.enabled} onCheckedChange={props.onToggle} aria-label={t("plugins.enable")} />
      </div>
      <PermissionList permissions={install.permissions} t={t as never} />

      {install.pendingUpdate ? (
        <div className="rounded-lg bg-warning-soft p-3 text-sm">
          <div className="font-semibold text-warning">
            {t("plugins.updateAvailable")} · {t("plugins.version", { version: install.pendingUpdate.version })}
          </div>
          <div className="mt-1 text-muted-foreground">
            {t("plugins.newPermissions")}: {install.pendingUpdate.addedPermissions.join(", ") || "—"}
          </div>
          {(install.pendingUpdate.reasons ?? []).length ? (
            <div className="mt-1 text-muted-foreground">
              <span className="font-medium">{t("plugins.updateChanges")}:</span>{" "}
              {install.pendingUpdate.reasons.map((reason) => t(`plugins.reason.${reason}` as never)).join("، ")}
            </div>
          ) : null}
          <dl className="mt-1 space-y-1 text-muted-foreground">
            <div>{t("plugins.networkDomains")}: <span dir="ltr">{manifest.networkDomains.join(", ") || "—"} ← {install.pendingUpdate.manifest.networkDomains.join(", ") || "—"}</span></div>
            <div>{t("plugins.events")}: <span dir="ltr">{manifest.contributes.webhookEvents.join(", ") || "—"} ← {install.pendingUpdate.manifest.contributes.webhookEvents.join(", ") || "—"}</span></div>
            <div>{t("plugins.by", { author: manifest.author })} ← {install.pendingUpdate.manifest.author} · {t("plugins.license")}: {manifest.license} ← {install.pendingUpdate.manifest.license}</div>
            <div>{t("plugins.quota", { bytes: manifest.storageQuotaBytes })} ← {install.pendingUpdate.manifest.storageQuotaBytes}</div>
          </dl>
          <span className="mt-2 flex flex-wrap gap-2">
            <Button size="sm" onClick={props.onApplyUpdate}>{t("plugins.applyUpdate")}</Button>
            <Button size="sm" variant="ghost" onClick={props.onRejectUpdate}>{t("plugins.rejectUpdate")}</Button>
          </span>
        </div>
      ) : null}

      {manifest.contributes.actions.length ? (
        <div className="flex flex-wrap gap-2">
          {manifest.contributes.actions.map((action) => (
            props.confirmActionId === `${install.pluginId}:${action.id}` ? (
              <span key={action.id} className="flex flex-wrap items-center gap-2 text-sm">
                <span className="text-destructive">{localized(action.label, lang)}</span>
                <Button size="sm" variant="destructive" onClick={() => props.onRunAction(action, true)}>
                  {t("plugins.confirmAction")}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => props.onConfirmAction(null)}>
                  {t("plugins.cancel")}
                </Button>
              </span>
            ) : (
              <Button
                key={action.id}
                size="sm"
                variant="outline"
                disabled={!install.effectiveEnabled}
                onClick={() => action.destructive
                  ? props.onConfirmAction(`${install.pluginId}:${action.id}`)
                  : props.onRunAction(action, false)}
              >
                {localized(action.label, lang)}
              </Button>
            )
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
            // A staged null (cleared number = reset to default on
            // save) must show empty: ?? would fall through to the
            // stored value and clearing would look broken.
            const value = field.key in props.settingValues
              ? props.settingValues[field.key]
              : install.settings[field.key] ?? field.default ?? "";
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
                    value={value === null || value === undefined ? "" : String(value)}
                    min={field.type === "number" ? field.min : undefined}
                    max={field.type === "number" ? field.max : undefined}
                    step={field.type === "number" ? field.step : undefined}
                    inputMode={field.type === "number" ? "decimal" : undefined}
                    placeholder={field.type === "secret" && install.secretSet.includes(field.key) ? "••••••••" : undefined}
                    onChange={(event) => props.onSettingChange(
                      field.key,
                      // Clearing a number field resets it to the
                      // manifest default (null deletes the stored
                      // value); Number("") would silently save 0.
                      field.type === "number"
                        ? (event.target.value === "" || !Number.isFinite(Number(event.target.value))
                            ? null
                            : Number(event.target.value))
                        : event.target.value,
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
            <span className="text-destructive">{props.uninstallWarning ?? t("plugins.uninstallWarn")}</span>
            <Button size="sm" variant="destructive" onClick={props.onUninstall}>{t("plugins.confirmUninstall")}</Button>
            <Button size="sm" variant="ghost" onClick={props.onCancelUninstall}>{t("plugins.cancel")}</Button>
          </span>
        )}
      </div>
    </Card>
  );
}
