"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Blocks, CheckCircle2, Download, Loader2, PlugZap, RefreshCw, Settings2, Trash2, Upload } from "lucide-react";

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
import { formatBytes } from "@/lib/osler/upload-limits";
import { notes as notesStore, tracker as trackerStore } from "@/lib/osler/storage";
import { EXCALIDRAW_PLUGIN_ID } from "@plugins/excalidraw/src/scene";
import { CALCULATOR_PLUGIN_ID, clearStoredFirmware } from "@plugins/calculator/src/calculator";
import { CalculatorSettingsSection } from "@plugins/calculator/src/settings";
import { calculatorCopy } from "@plugins/calculator/src/strings";
import { UPSILON_PLUGIN_ID, clearStoredSimulator } from "@plugins/upsilon/src/upsilon";
import { UpsilonSettingsSection } from "@plugins/upsilon/src/settings";
import { AnkiConnectInstructions } from "@plugins/anki/src/connect-instructions";
import { MY_CONTENT_PLUGIN_ID } from "@plugins/my-content/src/model";
import {
  myContentStats, purgeMyContent, setMyContentEnabledFlag,
} from "@plugins/my-content/src/db";
import { currentCloudUserId } from "@/lib/osler/cloud/session-store";
import {
  ACCOUNT_SCOPE_EVENT,
  addPluginSource,
  applyPluginUpdate,
  checkPluginUpdate,
  clearAnkiLink,
  createPluginWebhook,
  deletePluginWebhook,
  diffManifests,
  getAnkiStatus,
  getPluginCatalog,
  getPluginsState,
  HOST_WIDGET_OPEN_EVENT,
  installLocalPlugin,
  installPlugin,
  listPluginWebhooks,
  LocalPackageError,
  previewLocalPlugin,
  previewPlugin,
  purgePluginLocalData,
  readLocalPluginPackage,
  setPluginSurfaces,
  undoPluginProgress,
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
  type PluginManifest,
  type PluginsState,
} from "@plugins/_host";

function localized(value: { en: string; ar: string } | undefined, lang: string): string {
  if (!value) return "";
  return lang === "ar" ? value.ar : value.en;
}

/** Permissions with no host consumer yet — labelled, never sold as live. */
const DECLARED_ONLY_PERMISSIONS = new Set([
  "export.content", "import.content", "notifications.send", "ai.provider",
]);

/** Action slots with no host consumer yet — declared in the manifest
 *  for consent transparency, never executable from any surface. */
const DECLARED_ONLY_SLOTS = new Set([
  "admin.cohortTabs", "dashboard.widgets", "navigation",
]);

function hostOf(url: string | undefined): string | null {
  if (!url) return null;
  try { return new URL(url).host; } catch { return null; }
}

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

/**
 * A switch that answers the tap immediately: the thumb moves from the
 * optimistic state while the request is in flight, a spinner sits
 * beside it, and it cannot be tapped again until the server settles
 * (success keeps the new state, failure rolls back in act()).
 */
function PendingSwitch(props: {
  checked: boolean;
  pending: boolean;
  pendingLabel: string;
  ariaLabel: string;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <span className="inline-flex items-center gap-1.5" aria-busy={props.pending || undefined}>
      {props.pending ? (
        <Loader2 className="size-3.5 animate-spin text-muted-foreground" aria-label={props.pendingLabel} />
      ) : null}
      <Switch
        checked={props.checked}
        disabled={props.pending}
        aria-label={props.ariaLabel}
        onCheckedChange={props.onCheckedChange}
      />
    </span>
  );
}

/**
 * Keyed by account: an account switch (cross-tab included) remounts
 * the whole section, so installs, staged settings, drafts and any
 * one-time webhook secret from the previous student are gone before
 * the new account's state is read — never shown, never saved over.
 */
export function PluginsSettingsSection() {
  const [accountId, setAccountId] = React.useState<string | null>(() => currentCloudUserId());
  React.useEffect(() => {
    setAccountId(currentCloudUserId());
    const onAccountScope = () => setAccountId(currentCloudUserId());
    window.addEventListener(ACCOUNT_SCOPE_EVENT, onAccountScope);
    return () => window.removeEventListener(ACCOUNT_SCOPE_EVENT, onAccountScope);
  }, []);
  return <PluginsSettingsSectionInner key={accountId ?? "guest"} />;
}

function PluginsSettingsSectionInner() {
  const router = useRouter();
  const { t, lang } = useI18n();
  const { toast } = useToast();
  const [state, setState] = React.useState<PluginsState | null>(null);
  const [catalog, setCatalog] = React.useState<CatalogEntry[]>([]);
  const [sourceId, setSourceId] = React.useState("official");
  const [ankiStatus, setAnkiStatus] = React.useState<AnkiStatus | null>(null);
  const [link, setLink] = React.useState<AnkiLinkState>(() => readAnkiLink());
  const [loading, setLoading] = React.useState(true);
  const [busyKeys, setBusyKeys] = React.useState<ReadonlySet<string>>(new Set());
  const isBusy = (key: string) => busyKeys.has(key);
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
  // My Content uninstall gate: the shared local library is deleted
  // for every account on the device, so confirming stays blocked
  // until a backup export succeeds or the student explicitly chooses
  // to delete without one. Reset each time the confirm opens.
  const [myContentBackupDone, setMyContentBackupDone] = React.useState(false);
  const [myContentCount, setMyContentCount] = React.useState<
    { questions: number; articles: number; bytes: number } | null
  >(null);
  React.useEffect(() => {
    if (confirmUninstall !== MY_CONTENT_PLUGIN_ID) return;
    setMyContentBackupDone(false);
    let cancelled = false;
    myContentStats()
      .then((stats) => { if (!cancelled) setMyContentCount(stats); })
      .catch(() => { if (!cancelled) setMyContentCount(null); });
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
  const [progressWriteOk, setProgressWriteOk] = React.useState(false);
  const [dragOver, setDragOver] = React.useState(false);
  const [localError, setLocalError] = React.useState<string | null>(null);
  const [localBusy, setLocalBusy] = React.useState(false);
  const [modalPluginId, setModalPluginId] = React.useState<string | null>(null);
  const [detailEntry, setDetailEntry] = React.useState<CatalogEntry | null>(null);
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);

  // Release-to-review, never release-to-install: parse locally, preview on
  // the Worker, then the same consent dialog as every other source.
  const reviewLocalFile = async (file: File) => {
    setLocalError(null);
    setLocalBusy(true);
    try {
      const pkg = await readLocalPluginPackage(file);
      const entry = await previewLocalPlugin({ fileName: pkg.fileName, manifest: pkg.manifest });
      setCarryoverOk(false);
      setProgressWriteOk(false);
      setConsent({ ...entry, packageFiles: pkg.packageFiles });
    } catch (err: any) {
      setLocalError(err instanceof LocalPackageError
        ? t(`plugins.localError.${err.code}` as never)
        : err?.message || t("plugins.failed"));
      haptic("error");
    } finally {
      setLocalBusy(false);
    }
  };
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

  // Patch one install in local state (optimistic update, or the
  // server's returned install view) without a full refresh: a toggle
  // used to wait for the mutation AND state+catalog+Anki reloads
  // before the switch moved, so the tap looked ignored.
  const patchInstall = React.useCallback((pluginId: string, patch: Partial<PluginInstall>) => {
    setState((prev) => prev ? {
      ...prev,
      installs: prev.installs.map((install) =>
        install.pluginId === pluginId ? { ...install, ...patch } : install),
    } : prev);
  }, []);

  const act = async (
    key: string,
    work: () => Promise<unknown>,
    success?: string,
    options?: {
      optimistic?: () => void;
      rollback?: () => void;
      /** Skip the full state+catalog+Anki refresh; the optimistic
       *  patch plus the returned install view are the truth. */
      skipRefresh?: boolean;
    },
  ) => {
    haptic("light");
    setBusyKeys((prev) => new Set(prev).add(key));
    setError(null);
    options?.optimistic?.();
    try {
      const result = await work() as { install?: PluginInstall | null } | null;
      if (result?.install?.pluginId) patchInstall(result.install.pluginId, result.install);
      if (success) toast({ title: success });
      if (!options?.skipRefresh) await refresh();
    } catch (err: any) {
      options?.rollback?.();
      setError(err?.message || t("plugins.failed"));
      haptic("error");
    } finally {
      setBusyKeys((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  };

  const togglePlugin = (install: PluginInstall, enabled: boolean) => {
    const previous = { enabled: install.enabled, effectiveEnabled: install.effectiveEnabled };
    void act(
      `toggle-${install.pluginId}`,
      async () => {
        const result = await setPluginEnabled(install.pluginId, enabled);
        // My Content rows/search read a device flag while the server
        // state is unknown (offline); keep it in step with the toggle.
        // Disabling keeps the local library — only uninstall deletes.
        if (install.pluginId === MY_CONTENT_PLUGIN_ID) setMyContentEnabledFlag(enabled);
        return result;
      },
      undefined,
      {
        optimistic: () => patchInstall(install.pluginId, {
          enabled,
          effectiveEnabled: enabled && !install.revoked && install.trustAllowed
            && (state?.enabled ?? false),
        }),
        rollback: () => patchInstall(install.pluginId, previous),
        skipRefresh: true,
      },
    );
  };

  // Closing a plugin's settings (or uninstalling it) drops staged
  // setting values — typed secrets included — and any one-time
  // webhook secret/draft, so they never linger in shared state.
  const clearPluginDrafts = (pluginId: string) => {
    setSettingValues((prev) => { const next = { ...prev }; delete next[pluginId]; return next; });
    setWebhookSecrets((prev) => { const next = { ...prev }; delete next[pluginId]; return next; });
    setWebhookUrls((prev) => { const next = { ...prev }; delete next[pluginId]; return next; });
    setConfirmAction((cur) => (cur?.startsWith(`${pluginId}:`) ? null : cur));
  };
  const closeModal = (pluginId: string) => {
    clearPluginDrafts(pluginId);
    setConfirmUninstall((cur) => (cur === pluginId ? null : cur));
    setModalPluginId(null);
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
        {/* The mobile settings shell already titles the subpage with this
            same label (settings/index.tsx h1), so the section's own heading
            only shows on desktop, where the shell titles the page instead. */}
        <h2 className="hidden text-xl font-bold tracking-tight md:block">{t("plugins.title")}</h2>
        <p className="text-sm text-muted-foreground md:mt-1">{t("plugins.desc")}</p>
      </div>
      {error ? <div className="rounded-xl bg-destructive-soft p-4 text-sm text-destructive">{error}</div> : null}
      {state && !state.enabled ? (
        <div className="rounded-xl bg-warning-soft p-4 text-sm text-warning">{t("plugins.disabled")}</div>
      ) : null}

      {/* Local file install: compact drop zone at the top. */}
      {state?.enabled ? (
        <section
          aria-label={t("plugins.localTitle")}
          className={`rounded-xl border border-dashed p-4 transition-colors ${dragOver ? "border-primary bg-primary/5" : "border-border-strong"}`}
          onDragOver={(event) => { event.preventDefault(); setDragOver(true); }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(event) => {
            event.preventDefault();
            setDragOver(false);
            const file = event.dataTransfer.files?.[0];
            if (file) void reviewLocalFile(file);
          }}
        >
          <div className="flex flex-wrap items-center gap-3">
            <Upload className="size-5 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1">
              <div className="text-sm font-semibold">{dragOver ? t("plugins.localDropHere") : t("plugins.localTitle")}</div>
              <p className="mt-0.5 text-xs text-muted-foreground">{t("plugins.localHint")}</p>
            </div>
            <Button size="sm" variant="outline" loading={localBusy}
              onClick={() => fileInputRef.current?.click()}>
              {localBusy ? t("plugins.localReviewing") : t("plugins.localChoose")}
            </Button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".zip,.json,application/zip,application/json"
              className="hidden"
              aria-label={t("plugins.localTitle")}
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) void reviewLocalFile(file);
              }}
            />
          </div>
          {localError ? (
            <p role="alert" className="mt-3 rounded-lg bg-destructive-soft p-3 text-sm text-destructive">{localError}</p>
          ) : null}
        </section>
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
            <div className="mt-3">
              <AnkiConnectInstructions />
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                disabled={isBusy("anki-test")}
                loading={isBusy("anki-test")}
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
        ) : (
        <div className="grid gap-2 lg:grid-cols-2">
        {state.installs.map((install) => (
          <React.Fragment key={install.id}>
          <Card
            className="flex cursor-pointer flex-row items-center gap-3 p-3 transition-colors hover:border-primary/40 hover:shadow-e2"
            onClick={() => { haptic("light"); setModalPluginId(install.pluginId); }}
          >
            <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
              <Blocks className="size-4" />
            </span>
            <div className="min-w-0 flex-1">
              <div dir="auto" className="line-clamp-2 text-sm font-semibold leading-snug" title={install.manifest ? localized(install.manifest.name, lang) : install.pluginId}>
                {install.manifest ? localized(install.manifest.name, lang) : install.pluginId}
              </div>
              <div className="text-xs leading-snug text-muted-foreground [overflow-wrap:anywhere]">
                {t("plugins.version", { version: install.version })}
                {install.manifest ? ` · ${t(`plugins.trust.${install.manifest.trust}` as never)}` : ""}
                {install.localFileName ? ` · ${t("plugins.localSource", { name: install.localFileName })}` : ""}
                {install.revoked ? ` · ${t("plugins.revoked")}` : ""}
                {!install.manifest ? ` · ${t("plugins.quarantined")}` : ""}
              </div>
            </div>
            <span onClick={(event) => event.stopPropagation()}>
              <PendingSwitch
                checked={install.enabled}
                pending={isBusy(`toggle-${install.pluginId}`)}
                pendingLabel={t("plugins.saving")}
                ariaLabel={t("plugins.enableNamed", { name: install.manifest ? localized(install.manifest.name, lang) : install.pluginId })}
                onCheckedChange={(enabled) => togglePlugin(install, enabled)}
              />
            </span>
            <Button
              size="iconSm" variant="ghost" className="shrink-0"
              aria-label={t("plugins.openSettings")}
              onClick={(event) => { event.stopPropagation(); haptic("light"); setModalPluginId(install.pluginId); }}
            >
              <Settings2 className="size-4" />
            </Button>
          </Card>
          <Dialog open={modalPluginId === install.pluginId}
            onOpenChange={(open) => { if (!open) closeModal(install.pluginId); }}>
            <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
              <DialogHeader>
                <DialogTitle>
                  {install.manifest ? localized(install.manifest.name, lang) : install.pluginId}
                </DialogTitle>
                <DialogDescription>
                  {install.localFileName
                    ? t("plugins.localSource", { name: install.localFileName })
                    : t("plugins.settings")}
                </DialogDescription>
              </DialogHeader>
              {error ? (
                <div role="alert" className="rounded-lg bg-destructive-soft p-3 text-sm text-destructive">{error}</div>
              ) : null}
          <InstalledPlugin
            key={install.id}
            install={install}
            lang={lang}
            busyKeys={busyKeys}
            confirmUninstall={confirmUninstall === install.pluginId}
            uninstallWarning={install.pluginId === EXCALIDRAW_PLUGIN_ID && drawingCount !== null
              ? t("plugins.uninstallDrawingWarn", { n: drawingCount })
              : install.pluginId === CALCULATOR_PLUGIN_ID
                ? calculatorCopy(lang, "sciCalc.uninstallWarn")
                : install.pluginId === UPSILON_PLUGIN_ID
                  ? t("graphCalc.uninstallWarn")
                  : install.pluginId === MY_CONTENT_PLUGIN_ID
                    ? myContentCount
                      ? t("myContent.uninstallWarn", {
                        questions: myContentCount.questions,
                        articles: myContentCount.articles,
                        size: myContentCount.bytes >= 1024 * 1024
                          ? `${(myContentCount.bytes / 1024 / 1024).toFixed(1)} MB`
                          : `${Math.max(1, Math.round(myContentCount.bytes / 1024))} KB`,
                      })
                      : t("myContent.uninstallWarnUnknown")
                    : undefined}
            uninstallBlocked={install.pluginId === MY_CONTENT_PLUGIN_ID
              && !myContentBackupDone
              && !(myContentCount
                && myContentCount.questions + myContentCount.articles === 0)}
            uninstallExtra={install.pluginId === MY_CONTENT_PLUGIN_ID ? (
              <>
                <Button
                  size="sm" variant="outline"
                  onClick={() => {
                    void import("@plugins/my-content/src/page")
                      .then((m) => m.exportMyContentFile())
                      .then((result) => {
                        setMyContentBackupDone(true);
                        toast(result.tooLargeToReimport
                          ? { title: t("myContent.exportTooLarge"), variant: "destructive" as const }
                          : { title: t("myContent.exportedShort") });
                      })
                      .catch(() => toast({ title: t("myContent.failed"), variant: "destructive" }));
                  }}
                >
                  <Download className="size-4" /> {t("myContent.exportFirst")}
                </Button>
                {!myContentBackupDone ? (
                  <Button
                    size="sm" variant="ghost"
                    onClick={() => setMyContentBackupDone(true)}
                  >
                    {t("myContent.deleteWithoutBackup")}
                  </Button>
                ) : null}
              </>
            ) : undefined}
            onConfirmUninstall={() => setConfirmUninstall(install.pluginId)}
            onCancelUninstall={() => setConfirmUninstall(null)}
            onToggle={(enabled) => togglePlugin(install, enabled)}
            onUninstall={() => void act(`uninstall-${install.pluginId}`, async () => {
              await uninstallPlugin(install.pluginId);
              // Server uninstall deletes install/settings/data/webhooks;
              // the registry purges every official plugin's local
              // footprint (firmware/simulator packages, geometry,
              // timer/prefs/link keys, dictation model cache, tracker
              // records, the My Content library) so nothing lingers for
              // the next account. My Content's database deletion is
              // checked: a blocked delete (another tab holding it) must
              // never report success while the data remains.
              const purged = await purgePluginLocalData(install.pluginId, {
                userId: currentCloudUserId(),
                custom: {
                  "osler.study-tracker": () => trackerStore.purgeAll(),
                  "osler.my-content": () => purgeMyContent(),
                  // Checked deletes + live-engine reset: a blocked
                  // firmware/simulator database (another tab) reports
                  // failure instead of a clean uninstall.
                  "osler.calculator": () => clearStoredFirmware(),
                  "osler.upsilon": () => clearStoredSimulator(),
                },
              });
              if (!purged) {
                haptic("error");
                toast({ title: t("plugins.localPurgeFailed"), variant: "destructive" });
              }
              setConfirmUninstall(null);
              closeModal(install.pluginId);
            })}
            onCheckUpdate={() => void act(`update-${install.pluginId}`, async () => {
              const result = await checkPluginUpdate(install.pluginId);
              if (result?.updateAvailable && !result?.applied) toast({ title: t("plugins.updateAvailable") });
            })}
            onApplyUpdate={(confirmProgressWrite) => void act(`apply-${install.pluginId}`, () =>
              applyPluginUpdate(install.pluginId, install.pendingUpdate?.addedPermissions ?? [],
                { confirmProgressWrite }), t("plugins.saved"))}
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
            onCalculatorEngineSelected={(engine) => setSettingValues((prev) => ({
              ...prev,
              [install.pluginId]: { ...(prev[install.pluginId] ?? {}), engine },
            }))}
            onSaveSettings={() => {
              const staged = settingValues[install.pluginId] ?? {};
              const previousSettings = install.settings;
              // Optimistic: non-secret staged values show as saved at
              // once (null clears back to the manifest default);
              // secrets never enter local settings state.
              const optimisticSettings = { ...install.settings };
              for (const field of install.manifest?.contributes.settings ?? []) {
                if (!(field.key in staged) || field.type === "secret") continue;
                if (staged[field.key] === null) delete optimisticSettings[field.key];
                else optimisticSettings[field.key] = staged[field.key];
              }
              void act(`settings-${install.pluginId}`, async () => {
                const result = await savePluginSettings(install.pluginId, staged);
                // Staged values (a typed secret included) clear once
                // saved; the fields then read the stored values back.
                setSettingValues((prev) => {
                  const next = { ...prev };
                  delete next[install.pluginId];
                  return next;
                });
                return result;
              }, t("plugins.saved"), {
                optimistic: () => patchInstall(install.pluginId, { settings: optimisticSettings }),
                rollback: () => patchInstall(install.pluginId, { settings: previousSettings }),
                skipRefresh: true,
              });
            }}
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
              if (install.pluginId === MY_CONTENT_PLUGIN_ID && action.kind === "page") {
                // Host-rendered page, not declarative blocks in this modal.
                router.push("/plugins/?plugin=osler.my-content&page=osler.my-content.page");
                return;
              }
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
                  toast({ title: t(Number(result.queued) > 0 ? "plugins.actionQueued" : "plugins.nothingQueued") });
                } else if (result?.kind === "progress") {
                  toast({ title: t(Number(result.written) > 0 ? "plugins.progressDone" : "plugins.nothingQueued") });
                }
              });
            }}
            onSurfaceToggle={(surface, enabled) => {
              const previous = install.surfaces;
              void act(
                `surface-${install.pluginId}-${surface}`,
                () => setPluginSurfaces(install.pluginId, { [surface]: enabled }),
                undefined,
                {
                  optimistic: () => patchInstall(install.pluginId, {
                    surfaces: { ...previous, [surface]: enabled },
                  }),
                  rollback: () => patchInstall(install.pluginId, { surfaces: previous }),
                  skipRefresh: true,
                },
              );
            }}
            onUndoProgress={() => void act(
              `undo-progress-${install.pluginId}`,
              () => undoPluginProgress(install.pluginId),
              t("plugins.progressDone"),
            )}
          />
            </DialogContent>
          </Dialog>
          </React.Fragment>
        ))}
        </div>
        )}
      </section>

      {/* Sources + catalog */}
      {state?.enabled ? (
        <section className="space-y-3">
          <SectionHeading icon={Download}>{t("plugins.marketplace")}</SectionHeading>
          <p className="text-xs text-muted-foreground">{t("plugins.marketplaceHint")}</p>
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
                disabled={!sourceUrl.trim() || isBusy("add-source")}
                loading={isBusy("add-source")}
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
          ) : (
            <div className="grid gap-2 lg:grid-cols-2">
              {catalog.map((entry) => {
                const isInstalled = installedIds.has(entry.pluginId)
                  && (state?.installs.find((i) => i.pluginId === entry.pluginId)?.sourceId ?? entry.sourceId) === entry.sourceId;
                return (
                  <Card
                    key={`${entry.sourceId}:${entry.pluginId}`}
                    className="flex cursor-pointer flex-col gap-2 p-3 transition-colors hover:border-primary/40 hover:shadow-e2"
                    onClick={() => { haptic("light"); setDetailEntry(entry); }}
                  >
                    <div className="flex items-start gap-3">
                      <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
                        <Blocks className="size-4" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div dir="auto" className="line-clamp-2 text-sm font-semibold leading-snug" title={localized(entry.manifest.name, lang)}>
                          {localized(entry.manifest.name, lang)}
                        </div>
                        <div className="text-xs leading-snug text-muted-foreground [overflow-wrap:anywhere]">
                          {t("plugins.version", { version: entry.version })} · {t(`plugins.trust.${entry.manifest.trust}` as never)}
                        </div>
                      </div>
                      {isInstalled ? (
                        <Badge variant="secondary"><CheckCircle2 className="size-3" /> {t("plugins.installedBadge")}</Badge>
                      ) : (
                        <Button
                          size="sm" className="shrink-0"
                          onClick={(event) => {
                            event.stopPropagation();
                            haptic("light"); setCarryoverOk(false); setProgressWriteOk(false);
                            void previewPlugin(entry.sourceId, entry.pluginId)
                              .then((fresh) => setConsent(fresh))
                              .catch(() => setConsent(entry));
                          }}
                        >
                          {installedIds.has(entry.pluginId) ? t("plugins.reinstall") : t("plugins.install")}
                        </Button>
                      )}
                    </div>
                    <p dir="auto" className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                      {localized(entry.manifest.description, lang)}
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      <Badge variant="outline">
                        {entry.manifest.defaultInstalled ? t("plugins.defaultOn") : t("plugins.offByDefault")}
                      </Badge>
                      <Badge variant="outline">
                        {t("plugins.permissions")}: {entry.manifest.permissions.length}
                      </Badge>
                      {entry.manifest.networkDomains.length ? (
                        <Badge variant="outline" dir="ltr">{entry.manifest.networkDomains.join(", ")}</Badge>
                      ) : null}
                    </div>
                  </Card>
                );
              })}
            </div>
          )}
        </section>
      ) : null}

      <Dialog open={!!detailEntry} onOpenChange={(open) => { if (!open) setDetailEntry(null); }}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
          {detailEntry ? (
            <>
              <DialogHeader>
                <DialogTitle dir="auto">{localized(detailEntry.manifest.name, lang)}</DialogTitle>
                <DialogDescription>
                  {t("plugins.version", { version: detailEntry.version })} · {t("plugins.by", { author: detailEntry.manifest.author })} · {t(`plugins.trust.${detailEntry.manifest.trust}` as never)}
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-4 text-sm">
                <p dir="auto" className="leading-relaxed text-muted-foreground">
                  {localized(detailEntry.manifest.description, lang)}
                </p>
                <div className="flex flex-wrap gap-1.5">
                  <Badge variant="outline">
                    {detailEntry.manifest.defaultInstalled ? t("plugins.defaultOn") : t("plugins.offByDefault")}
                  </Badge>
                  <Badge variant="outline">{t("plugins.license")}: {detailEntry.manifest.license}</Badge>
                  <Badge variant="outline">{t("plugins.offline")}: {detailEntry.manifest.offline.mode}</Badge>
                </div>
                <div>
                  <div className="font-semibold">{t("plugins.permissions")}</div>
                  <PermissionList permissions={detailEntry.manifest.permissions} t={t as never} />
                </div>
                <div>
                  <div className="font-semibold">{t("plugins.networkDomains")}</div>
                  <p className="mt-1 text-muted-foreground" dir="ltr">
                    {detailEntry.manifest.networkDomains.length
                      ? detailEntry.manifest.networkDomains.join(", ")
                      : t("plugins.noNetwork")}
                  </p>
                </div>
                {detailEntry.manifest.contributes.actions.length ? (
                  <div>
                    <div className="font-semibold">{t("plugins.actions")}</div>
                    <ul className="mt-1 space-y-1">
                      {detailEntry.manifest.contributes.actions.map((a) => (
                        <li key={a.id} className="flex flex-wrap items-center gap-1.5">
                          <span dir="auto">{localized(a.label, lang)}</span>
                          <Badge variant="outline">{a.slot}</Badge>
                          {DECLARED_ONLY_SLOTS.has(a.slot) ? (
                            <Badge variant="secondary">{t("plugins.declaredOnly")}</Badge>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
                {detailEntry.manifest.contributes.settings.length ? (
                  <div>
                    <span className="font-semibold">{t("plugins.settings")}: </span>
                    <span className="text-muted-foreground">
                      {detailEntry.manifest.contributes.settings.map((f) => localized(f.label, lang)).join(", ")}
                    </span>
                  </div>
                ) : null}
              </div>
              <DialogFooter>
                <Button variant="ghost" onClick={() => setDetailEntry(null)}>{t("plugins.cancel")}</Button>
                {installedIds.has(detailEntry.pluginId)
                  && (state?.installs.find((i) => i.pluginId === detailEntry.pluginId)?.sourceId ?? detailEntry.sourceId) === detailEntry.sourceId ? (
                  <Button onClick={() => { setDetailEntry(null); setModalPluginId(detailEntry.pluginId); }}>
                    {t("plugins.openSettings")}
                  </Button>
                ) : (
                  <Button onClick={() => {
                    const entry = detailEntry;
                    setDetailEntry(null);
                    haptic("light"); setCarryoverOk(false); setProgressWriteOk(false);
                    void previewPlugin(entry.sourceId, entry.pluginId)
                      .then((fresh) => setConsent(fresh))
                      .catch(() => setConsent(entry));
                  }}>
                    {installedIds.has(detailEntry.pluginId) ? t("plugins.reinstall") : t("plugins.install")}
                  </Button>
                )}
              </DialogFooter>
            </>
          ) : null}
        </DialogContent>
      </Dialog>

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
                  <div>{t("plugins.pluginId")}: <span dir="ltr">{consent.pluginId}</span></div>
                  <div>{t("plugins.license")}: {consent.manifest.license}</div>
                  {consent.manifest.repository ? (
                    <div>{t("plugins.repository")}: <a className="break-all text-primary-bright underline" href={consent.manifest.repository} target="_blank" rel="noreferrer" dir="ltr">{consent.manifest.repository}</a></div>
                  ) : null}
                  <div>{t("plugins.source")}: <span dir="ltr">{consent.sourceKind === "local"
                    ? t("plugins.localSource", { name: consent.fileName ?? "" })
                    : consent.sourceId === "official" ? t("plugins.officialSource") : (state?.sources.find((src) => src.id === consent.sourceId)?.url ?? consent.sourceId)}</span></div>
                  {consent.manifest.homepage ? (
                    <div>{t("plugins.homepage")}: <a className="text-primary-bright underline" href={consent.manifest.homepage} target="_blank" rel="noreferrer" dir="ltr">{consent.manifest.homepage}</a></div>
                  ) : null}
                  <div>{t("plugins.offline")}: {consent.manifest.offline.mode} · {t("plugins.quota", { bytes: formatBytes(consent.manifest.storageQuotaBytes) })}</div>
                  {consent.manifest.contributes.webhookEvents.length ? (
                    <div>{t("plugins.events")}: <span dir="ltr">{consent.manifest.contributes.webhookEvents.join(", ")}</span></div>
                  ) : null}
                  {consent.manifest.contributes.actions.length ? (
                    <div>
                      <div className="font-medium">{t("plugins.actions")}:</div>
                      <ul className="mt-1 space-y-1">
                        {consent.manifest.contributes.actions.map((a) => (
                          <li key={a.id} className="flex flex-wrap items-center gap-1.5">
                            <span dir="auto" className="break-words">{localized(a.label, lang)}</span>
                            <Badge variant="outline">{a.kind}</Badge>
                            <Badge variant="outline">{a.slot}</Badge>
                            {a.destructive ? <Badge variant="destructive">{t("plugins.destructive")}</Badge> : null}
                            {DECLARED_ONLY_SLOTS.has(a.slot) ? (
                              <Badge variant="secondary">{t("plugins.declaredOnly")}</Badge>
                            ) : null}
                            {a.kind === "link" && hostOf(a.target) ? (
                              <span dir="ltr" className="text-xs">{t("plugins.actionDestination", { host: hostOf(a.target)! })}</span>
                            ) : null}
                            {a.kind === "page" && a.target ? (
                              <span dir="ltr" className="text-xs">{a.target}</span>
                            ) : null}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                  {consent.manifest.contributes.pages.some((pg) => pg.blocks.some((b) => b.type === "link" && b.href)) ? (
                    <div>
                      {t("plugins.pages")}:{" "}
                      <span dir="ltr">
                        {[...new Set(consent.manifest.contributes.pages.flatMap((pg) =>
                          pg.blocks.filter((b) => b.type === "link" && b.href)
                            .map((b) => hostOf(b.href)).filter(Boolean)))].join(", ")}
                      </span>
                    </div>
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
                  {consent.manifest.contributes.searchItems?.length ? (
                    <div>{t("plugins.searchItems")}: {consent.manifest.contributes.searchItems.map((i) => localized(i.label, lang)).join("، ")}</div>
                  ) : null}
                  {consent.manifest.contributes.dashboardCards?.length ? (
                    <div>{t("plugins.dashboardCards")}: {consent.manifest.contributes.dashboardCards.map((c) => localized(c.title, lang)).join("، ")}</div>
                  ) : null}
                  {consent.manifest.contributes.pages.some((pg) => pg.navigation) ? (
                    <div>{t("plugins.navigationPages")}: {consent.manifest.contributes.pages.filter((pg) => pg.navigation).map((pg) => localized(pg.label, lang)).join("، ")}</div>
                  ) : null}
                  {consent.manifest.contributes.quizThemes?.length ? (
                    <div>{t("plugins.quizThemes")}: {consent.manifest.contributes.quizThemes.map((th) => localized(th.label, lang)).join("، ")}</div>
                  ) : null}
                </dl>
                {consent.sourceKind === "local" ? (
                  <div className="space-y-2 rounded-lg bg-warning-soft p-3 text-warning">
                    <p>{t("plugins.localCommunity")}</p>
                    <p>{t("plugins.localNoAutoUpdate")}</p>
                    {consent.packageFiles?.length ? (
                      <div>
                        <div className="font-semibold">{t("plugins.localFiles")}</div>
                        <ul dir="ltr" className="mt-1 space-y-0.5 text-xs">
                          {consent.packageFiles.map((f) => (
                            <li key={f.path}>{f.path} ({f.bytes} B)</li>
                          ))}
                        </ul>
                        <p className="mt-1 text-xs">{t("plugins.localFilesIgnored")}</p>
                      </div>
                    ) : null}
                    {(consent.updateReasons?.length ?? 0) > 0 ? (
                      <p>
                        <span className="font-medium">{t("plugins.updateChanges")}:</span>{" "}
                        {consent.updateReasons!.map((reason) => t(`plugins.reason.${reason}` as never)).join("، ")}
                      </p>
                    ) : null}
                  </div>
                ) : null}
                {consent.manifest.permissions.includes("progress.write") ? (
                  <label className="flex items-start gap-2 rounded-lg bg-warning-soft p-3 text-warning">
                    <input type="checkbox" className="mt-1" checked={progressWriteOk}
                      onChange={(event) => setProgressWriteOk(event.target.checked)} />
                    <span>{t("plugins.progressWriteWarn")} {t("plugins.progressWriteConfirm")}</span>
                  </label>
                ) : null}
                {consent.existingInstall && (consent.sourceKind === "local" || !consent.existingInstall.sameSource) ? (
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
                  disabled={(!!consent.existingInstall
                      && (consent.sourceKind === "local" || !consent.existingInstall.sameSource) && !carryoverOk)
                    || (consent.manifest.permissions.includes("progress.write") && !progressWriteOk)}
                  loading={isBusy(`install-${consent.pluginId}`)}
                  onClick={() => void act(`install-${consent.pluginId}`, async () => {
                    if (consent.sourceKind === "local") {
                      await installLocalPlugin(consent, {
                        acceptedPermissions: consent.manifest.permissions,
                        confirmCarryover: carryoverOk,
                        confirmUpdate: (consent.updateReasons?.length ?? 0) > 0,
                        confirmProgressWrite: progressWriteOk,
                      });
                      setConsent(null);
                      return;
                    }
                    // Re-preview only to detect a swap. Installing the
                    // fresh manifest here would silently grant whatever
                    // permissions/domains appeared after the student read
                    // the consent card; show the new card and stop instead.
                    const fresh = await previewPlugin(consent.sourceId, consent.pluginId);
                    if (fresh.manifestHash !== consent.manifestHash) {
                      setConsent(fresh);
                      throw new Error(t("plugins.manifestChanged"));
                    }
                    await installPlugin(consent.sourceId, consent, {
                      acceptedPermissions: consent.manifest.permissions,
                      confirmCarryover: carryoverOk,
                      confirmUpdate: !!consent.existingInstall?.sameSource
                        && ((consent.updateReasons?.length ?? 0) > 0
                          || consent.version !== consent.existingInstall.version),
                      confirmProgressWrite: progressWriteOk,
                    });
                    if (consent.pluginId === MY_CONTENT_PLUGIN_ID) setMyContentEnabledFlag(true);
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

/** Full pending-update manifest diff: approving re-consents to the
 *  whole manifest, so every consent-relevant field renders before
 *  the approve button — changed rows expanded, unchanged collapsed. */
function ManifestDiffView(props: { before: PluginManifest; after: PluginManifest; lang: string }) {
  const { t } = useI18n();
  const rows = diffManifests(props.before, props.after, props.lang);
  const changed = rows.filter((row) => row.changed);
  const unchanged = rows.filter((row) => !row.changed);
  const display = (rowKey: string, value: string): string => {
    if (!value) return "—";
    if (rowKey === "trust") return t(`plugins.trust.${value}` as never);
    if (rowKey === "defaultInstalled") {
      return t(value === "yes" ? "plugins.diffYes" : "plugins.diffNo");
    }
    if (rowKey === "permissions") {
      return value.split(", ").map((perm) => t(`plugins.perm.${perm}` as never) || perm).join(", ");
    }
    if (rowKey === "surfaces") {
      return value.split(", ").map((surface) => t(`plugins.diffSurface.${surface}` as never) || surface).join(", ");
    }
    return value;
  };
  const renderRow = (row: (typeof rows)[number]) => (
    <div key={row.key} className="space-y-0.5">
      <dt className="font-medium text-foreground">{t(row.labelKey as never)}</dt>
      <dd dir="auto" className="break-words">
        {row.changed ? (
          <>
            <span className="line-through opacity-70">{display(row.key, row.before)}</span>
            {" → "}
            <span>{display(row.key, row.after)}</span>
          </>
        ) : display(row.key, row.after)}
      </dd>
      {row.added.length ? (
        <dd dir="auto" className="break-words text-success">
          {t("plugins.diffAdded")}: {row.added.map((item) => display(row.key, item)).join(", ")}
        </dd>
      ) : null}
      {row.removed.length ? (
        <dd dir="auto" className="break-words text-destructive">
          {t("plugins.diffRemoved")}: {row.removed.map((item) => display(row.key, item)).join(", ")}
        </dd>
      ) : null}
      {row.modified.length ? (
        <dd dir="auto" className="break-words">
          {t("plugins.diffChanged")}: {row.modified.join(", ")}
        </dd>
      ) : null}
    </div>
  );
  return (
    <div className="mt-2 space-y-2">
      <div className="font-medium">{t("plugins.diffTitle")}</div>
      <dl className="space-y-2 text-muted-foreground">{changed.map(renderRow)}</dl>
      {unchanged.length ? (
        <details>
          <summary className="cursor-pointer font-medium">{t("plugins.diffUnchanged")}</summary>
          <dl className="mt-2 space-y-2 text-muted-foreground">{unchanged.map(renderRow)}</dl>
        </details>
      ) : null}
    </div>
  );
}

function InstalledPlugin(props: {
  install: PluginInstall;
  lang: string;
  busyKeys: ReadonlySet<string>;
  confirmUninstall: boolean;
  uninstallWarning?: string;
  uninstallExtra?: React.ReactNode;
  /** Confirm stays disabled until the extra step (backup) is done. */
  uninstallBlocked?: boolean;
  onConfirmUninstall: () => void;
  onCancelUninstall: () => void;
  onToggle: (enabled: boolean) => void;
  onUninstall: () => void;
  onCheckUpdate: () => void;
  onApplyUpdate: (confirmProgressWrite: boolean) => void;
  onRejectUpdate: () => void;
  confirmActionId: string | null;
  onConfirmAction: (actionId: string | null) => void;
  openPageId: string | null;
  onOpenPage: (pageId: string | null) => void;
  settingValues: Record<string, unknown>;
  onSettingChange: (key: string, value: unknown) => void;
  onCalculatorEngineSelected: (engine: "rom" | "wasm") => void;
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
  onSurfaceToggle: (surface: "search" | "contextMenu" | "dashboard" | "navigation" | "quizTheme" | "questionActions" | "flashcardActions" | "lessonToolbar" | "commandPalette" | "notesActions" | "videoToolbar" | "planActions", enabled: boolean) => void;
  onUndoProgress: () => void;
}) {
  const { t } = useI18n();
  const [pendingProgressOk, setPendingProgressOk] = React.useState(false);
  const { install, lang } = props;
  const manifest = install.manifest;
  if (!manifest) {
    // Quarantined install: the stored manifest failed validation and
    // the plugin is fail-closed. Recovery stays reachable — disable
    // or uninstall (which deletes its data) — never a blank modal.
    return (
      <div className="space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <div dir="auto" className="break-words font-semibold">{install.pluginId}</div>
            <div className="mt-1 text-xs text-muted-foreground">
              {t("plugins.version", { version: install.version })} · {t("plugins.quarantined")}
              {install.revoked ? ` · ${t("plugins.revoked")}` : ""}
            </div>
          </div>
          <PendingSwitch
            checked={install.enabled}
            pending={props.busyKeys.has(`toggle-${install.pluginId}`)}
            pendingLabel={t("plugins.saving")}
            ariaLabel={t("plugins.enableNamed", { name: install.pluginId })}
            onCheckedChange={props.onToggle}
          />
        </div>
        <p className="rounded-lg bg-warning-soft p-3 text-sm text-warning">
          {t("plugins.quarantinedHint")}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          {!props.confirmUninstall ? (
            <Button size="sm" variant="ghost" className="text-destructive" onClick={props.onConfirmUninstall}>
              <Trash2 className="size-4" /> {t("plugins.uninstall")}
            </Button>
          ) : (
            <span className="flex flex-wrap items-center gap-2 text-sm">
              <span className="text-destructive">{props.uninstallWarning ?? t("plugins.uninstallWarn")}</span>
              {props.uninstallExtra}
              <Button size="sm" variant="destructive" disabled={props.uninstallBlocked} onClick={props.onUninstall}>{t("plugins.confirmUninstall")}</Button>
              <Button size="sm" variant="ghost" onClick={props.onCancelUninstall}>{t("plugins.cancel")}</Button>
            </span>
          )}
        </div>
      </div>
    );
  }
  // Kill-switch: pages/settings/webhooks render only while the
  // install is effective-enabled AND the student consented to the
  // matching permission (install.permissions is the consented set,
  // not the manifest's claim). Disable/uninstall stay reachable.
  const canShowPages = install.effectiveEnabled && install.permissions.includes("ui.page");
  const canShowSettings = install.effectiveEnabled && install.permissions.includes("plugin.settings");
  const canShowWebhooks = install.effectiveEnabled && install.permissions.includes("webhooks.send");
  const page = manifest.contributes.pages.find((entry) => entry.id === props.openPageId);
  const surfaceRows = ([
    ["search", "ui.search"], ["contextMenu", "ui.contextMenu"],
    ["dashboard", "ui.dashboard"], ["navigation", "ui.navigation"],
    ["quizTheme", "ui.quizTheme"], ["questionActions", "ui.questionActions"],
    ["flashcardActions", "ui.flashcardActions"], ["lessonToolbar", "ui.lessonToolbar"],
    ["commandPalette", "ui.commandPalette"], ["notesActions", "ui.notesActions"],
    ["videoToolbar", "ui.videoToolbar"], ["planActions", "ui.planActions"],
  ] as const).filter(([, permission]) => install.permissions.includes(permission));
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div dir="auto" className="break-words font-semibold">{localized(manifest.name, lang)}</div>
          <div dir="auto" className="break-words text-sm text-muted-foreground">{localized(manifest.description, lang)}</div>
          <div className="mt-1 text-xs text-muted-foreground">
            {t("plugins.version", { version: install.version })} · {t(`plugins.trust.${manifest.trust}` as never)} · {t("plugins.license")}: {manifest.license}
            {install.revoked ? ` · ${t("plugins.revoked")}` : ""}
            {!install.trustAllowed ? ` · ${t("plugins.trustNotAllowed")}` : ""}
          </div>
        </div>
        <PendingSwitch
          checked={install.enabled}
          pending={props.busyKeys.has(`toggle-${install.pluginId}`)}
          pendingLabel={t("plugins.saving")}
          ariaLabel={t("plugins.enableNamed", { name: localized(manifest.name, lang) })}
          onCheckedChange={props.onToggle}
        />
      </div>
      <PermissionList permissions={install.permissions} t={t as never} />
      {!install.effectiveEnabled ? (
        <p className="rounded-lg bg-warning-soft p-3 text-sm text-warning">
          {t("plugins.notActiveHint")}
        </p>
      ) : null}
      {install.pluginId === "osler.notion-library" ? (
        <div className="space-y-2 rounded-lg bg-muted/40 p-3 text-sm">
          <p className="text-muted-foreground">{t("notionLib.settingsHint")}</p>
          <details>
            <summary className="cursor-pointer font-medium">{t("notionLib.howTitle")}</summary>
            <ol className="mt-2 space-y-1.5 text-muted-foreground">
              <li>{t("notionLib.how1")}</li>
              <li>{t("notionLib.how2")}</li>
              <li>{t("notionLib.how3")}</li>
              <li>{t("notionLib.how4")}</li>
            </ol>
          </details>
        </div>
      ) : null}
      {install.pluginId === "osler.voice-dictation" ? (
        <p className="rounded-lg bg-muted/40 p-3 text-sm text-muted-foreground">
          {t("dictation.settingsHint")}
        </p>
      ) : null}

      {surfaceRows.length ? (
        <div className="space-y-2">
          <div className="text-sm font-semibold">{t("plugins.surfacesTitle")}</div>
          <p className="text-xs text-muted-foreground">{t("plugins.surfacesHint")}</p>
          {surfaceRows.map(([surface]) => (
            <div key={surface} className="flex items-center justify-between gap-3 text-sm">
              <span>{t(`plugins.surface.${surface}` as never)}</span>
              <PendingSwitch
                checked={install.surfaces?.[surface] !== false}
                pending={props.busyKeys.has(`surface-${install.pluginId}-${surface}`)}
                pendingLabel={t("plugins.saving")}
                ariaLabel={t(`plugins.surface.${surface}` as never)}
                onCheckedChange={(enabled) => props.onSurfaceToggle(surface, enabled)}
              />
            </div>
          ))}
        </div>
      ) : null}

      {install.permissions.includes("progress.write") ? (
        <Button size="sm" variant="outline" onClick={props.onUndoProgress}>
          {t("plugins.undoProgress")}
        </Button>
      ) : null}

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
          <ManifestDiffView before={manifest} after={install.pendingUpdate.manifest} lang={lang} />
          {install.pendingUpdate.addedPermissions.includes("progress.write") ? (
            <label className="mt-2 flex items-start gap-2 rounded-lg bg-warning-soft p-3 text-warning">
              <input type="checkbox" className="mt-1" checked={pendingProgressOk}
                onChange={(event) => setPendingProgressOk(event.target.checked)} />
              <span>{t("plugins.progressWriteWarn")} {t("plugins.progressWriteConfirm")}</span>
            </label>
          ) : null}
          <span className="mt-2 flex flex-wrap gap-2">
            <Button size="sm"
              disabled={install.pendingUpdate.addedPermissions.includes("progress.write") && !pendingProgressOk}
              onClick={() => props.onApplyUpdate(pendingProgressOk)}>{t("plugins.applyUpdate")}</Button>
            <Button size="sm" variant="ghost" onClick={props.onRejectUpdate}>{t("plugins.rejectUpdate")}</Button>
          </span>
        </div>
      ) : null}

      {install.pluginId === CALCULATOR_PLUGIN_ID && install.effectiveEnabled
        ? <CalculatorSettingsSection hapticEnabled={install.settings.haptic !== false} onEngineSelected={props.onCalculatorEngineSelected} />
        : null}
      {install.pluginId === UPSILON_PLUGIN_ID && install.effectiveEnabled
        ? <UpsilonSettingsSection />
        : null}

      {(() => {
        // The settings modal runs only settings.sections actions for
        // community plugins; first-party host widgets / Anki setup
        // keep their buttons here. Declared-only slots never render
        // as executable buttons.
        const modalActions = manifest.contributes.actions.filter((a) =>
          !DECLARED_ONLY_SLOTS.has(a.slot)
          // Contextual-surface widget actions run from their own
          // surface (question/flashcard/article/command palette),
          // not here; the export door below is the legacy exception.
          && !(a.kind === "widget"
            && ["question.actions", "flashcard.actions", "lesson.toolbar", "command.palette", "video.toolbar", "plan.actions"].includes(a.slot))
          && (a.slot === "settings.sections"
            || (manifest.trust === "first-party" && (a.kind === "widget" || a.kind === "anki-export")))
          // Calculator/Upsilon render their own settings section with
          // the single Open button; repeating every widget action here
          // showed four identical open buttons (Eyad, 2026-12-31).
          && !((install.pluginId === CALCULATOR_PLUGIN_ID || install.pluginId === UPSILON_PLUGIN_ID)
            && (a.kind === "page" || a.kind === "widget")));
        if (!modalActions.length) return null;
        return (
        <div className="flex flex-wrap gap-2">
          {modalActions.map((action) => {
            const needsConfirm = action.kind !== "widget" && action.kind !== "page"
              && action.kind !== "anki-export";
            const host = action.kind === "link" ? hostOf(action.target)
              : action.kind === "webhook" && manifest.networkDomains.length
                ? manifest.networkDomains.join(", ") : null;
            return props.confirmActionId === `${install.pluginId}:${action.id}` ? (
              <span key={action.id} className="flex flex-wrap items-center gap-2 text-sm">
                <span dir="auto" className="break-words text-destructive">
                  {t("plugins.actionConfirm", {
                    action: localized(action.label, lang),
                    name: localized(manifest.name, lang),
                  })}
                  {host ? <> <span dir="ltr">({t("plugins.actionDestination", { host })})</span></> : null}
                </span>
                <Button size="sm" variant={action.destructive ? "destructive" : "default"} onClick={() => props.onRunAction(action, true)}>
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
                onClick={() => needsConfirm
                  ? props.onConfirmAction(`${install.pluginId}:${action.id}`)
                  : props.onRunAction(action, false)}
              >
                <span dir="auto" className="break-words">{localized(action.label, lang)}</span>
                {DECLARED_ONLY_SLOTS.has(action.slot) ? (
                  <Badge variant="secondary">{t("plugins.declaredOnly")}</Badge>
                ) : null}
              </Button>
            );
          })}
        </div>
        );
      })()}

      {canShowPages && manifest.contributes.pages.length && install.pluginId !== CALCULATOR_PLUGIN_ID && install.pluginId !== UPSILON_PLUGIN_ID ? (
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
                    <a className="break-all text-primary-bright underline" href={block.href} target="_blank" rel="noreferrer">
                      <span dir="auto">{block.title ? localized(block.title, lang) : block.href}</span>
                      {hostOf(block.href) ? (
                        <> <span dir="ltr" className="text-xs text-muted-foreground">({hostOf(block.href)})</span></>
                      ) : null}
                    </a>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {canShowSettings && manifest.contributes.settings.length ? (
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
                {field.description ? (
                  <span className="block text-xs text-muted-foreground">{localized(field.description, lang)}</span>
                ) : null}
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
                    autoComplete={field.type === "secret" ? "new-password" : "off"}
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
                {field.type === "secret" ? (
                  <span className="mt-1 block text-xs text-warning">{t("plugins.clearSecretWarn")}</span>
                ) : null}
              </label>
            );
          })}
          <Button
            size="sm" variant="outline" onClick={props.onSaveSettings}
            loading={props.busyKeys.has(`settings-${install.pluginId}`)}
          >
            {props.busyKeys.has(`settings-${install.pluginId}`)
              ? t("plugins.saving") : t("plugins.saveSettings")}
          </Button>
        </div>
      ) : null}

      {canShowWebhooks ? (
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

      <div className="flex flex-wrap items-center gap-2">
        {install.localFileName ? (
          <span className="text-xs text-muted-foreground">{t("plugins.localUpdateHint")}</span>
        ) : (
          <Button size="sm" variant="outline" onClick={props.onCheckUpdate}>
            <RefreshCw className="size-4" /> {t("plugins.checkUpdate")}
          </Button>
        )}
        {!props.confirmUninstall ? (
          <Button size="sm" variant="ghost" className="text-destructive" onClick={props.onConfirmUninstall}>
            <Trash2 className="size-4" /> {t("plugins.uninstall")}
          </Button>
        ) : (
          <span className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-destructive">{props.uninstallWarning ?? t("plugins.uninstallWarn")}</span>
            {props.uninstallExtra}
            <Button size="sm" variant="destructive" disabled={props.uninstallBlocked} onClick={props.onUninstall}>{t("plugins.confirmUninstall")}</Button>
            <Button size="sm" variant="ghost" onClick={props.onCancelUninstall}>{t("plugins.cancel")}</Button>
          </span>
        )}
      </div>
    </div>
  );
}
