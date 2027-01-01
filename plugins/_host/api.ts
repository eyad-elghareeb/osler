import { cloudApiBlob, cloudApiRequest } from "@/lib/osler/cloud";
import { readLocal, removeLocal, writeLocal } from "@/lib/osler/local";
import type {
  AnkiPreview, AnkiRef, AnkiReservation, AnkiStatus, CatalogEntry, PluginsState,
} from "./types";

const jsonInit = (method: string, body?: unknown): RequestInit => ({
  method,
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

export function getPluginsState(): Promise<PluginsState> {
  return cloudApiRequest<PluginsState>("/v1/plugins");
}

/** Fired after a mutation that changes what is installed/enabled or an
 *  install's settings, so host surfaces (the Pomodoro widget) can
 *  re-read state without a reload: installing shows the widget,
 *  disabling/uninstalling removes it, in the same session. */
export const PLUGINS_CHANGED_EVENT = "osler-plugins-changed";

/** Fired (by the storage layer) whenever the signed-in account behind
 *  this tab changes — cross-tab login/logout included. Every plugin
 *  gate/surface must drop the previous account's state and re-read:
 *  installs, settings and webhook secrets are per-account. */
export const ACCOUNT_SCOPE_EVENT = "osler-account-scope-changed";

/** Ask a host widget (detail: its target id, e.g. "pomodoro") to open. */
export const HOST_WIDGET_OPEN_EVENT = "osler-host-widget-open";

async function changed<T>(request: Promise<T>): Promise<T> {
  const result = await request;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(PLUGINS_CHANGED_EVENT));
  }
  return result;
}
export function getPluginCatalog(sourceId = "official"): Promise<{ plugins: CatalogEntry[] }> {
  return cloudApiRequest(`/v1/plugins/catalog?sourceId=${encodeURIComponent(sourceId)}`);
}
export function addPluginSource(url: string, name?: string): Promise<{ source: { id: string; url: string; name: string }; plugins: CatalogEntry[] }> {
  return cloudApiRequest("/v1/plugins/sources", jsonInit("POST", { url, name }));
}
export function removePluginSource(sourceId: string): Promise<{ ok: boolean }> {
  // Removing a source disables its plugins: surfaces must re-read.
  return changed(cloudApiRequest(`/v1/plugins/sources/${encodeURIComponent(sourceId)}`, jsonInit("DELETE")));
}
export function previewPlugin(sourceId: string, pluginId: string): Promise<CatalogEntry & { trustAllowed: boolean; revoked: boolean }> {
  return cloudApiRequest("/v1/plugins/preview", jsonInit("POST", { sourceId, pluginId }));
}
export interface InstallConsent {
  /** The exact permissions the student saw and accepted on a consent
   *  surface. Required: this helper must never auto-accept whatever
   *  the manifest happens to claim. */
  acceptedPermissions: string[];
  confirmCarryover?: boolean;
  /** Same-source reinstall whose manifest differs from the install. */
  confirmUpdate?: boolean;
  /** Newly granting progress.write (separate explicit checkbox). */
  confirmProgressWrite?: boolean;
}

export function installPlugin(
  sourceId: string, entry: CatalogEntry, options: InstallConsent,
): Promise<{ install: unknown }> {
  return changed(cloudApiRequest("/v1/plugins/install", jsonInit("POST", {
    sourceId,
    pluginId: entry.pluginId,
    manifestHash: entry.manifestHash,
    acceptedPermissions: options.acceptedPermissions,
    confirmCarryover: options.confirmCarryover === true,
    confirmUpdate: options.confirmUpdate === true,
    confirmProgressWrite: options.confirmProgressWrite === true,
  })));
}
export function setPluginEnabled(pluginId: string, enabled: boolean): Promise<{ install: unknown }> {
  return changed(cloudApiRequest(`/v1/plugins/${encodeURIComponent(pluginId)}`, jsonInit("PATCH", { enabled })));
}
export function uninstallPlugin(pluginId: string): Promise<{ ok: boolean }> {
  return changed(cloudApiRequest(`/v1/plugins/${encodeURIComponent(pluginId)}`, jsonInit("DELETE", { confirmDeleteData: true })));
}
export function checkPluginUpdate(pluginId: string): Promise<any> {
  // A check can stage (or apply) an update server-side: surfaces re-read.
  return changed(cloudApiRequest(`/v1/plugins/${encodeURIComponent(pluginId)}/check-update`, jsonInit("POST", {})));
}
export function applyPluginUpdate(
  pluginId: string,
  acceptedPermissions: string[],
  options: { confirmProgressWrite?: boolean } = {},
): Promise<any> {
  return changed(cloudApiRequest(`/v1/plugins/${encodeURIComponent(pluginId)}/apply-update`,
    jsonInit("POST", {
      acceptedPermissions,
      confirmUpdate: true,
      confirmProgressWrite: options.confirmProgressWrite === true,
    })));
}

export function rejectPluginUpdate(pluginId: string): Promise<any> {
  return changed(cloudApiRequest(`/v1/plugins/${encodeURIComponent(pluginId)}/reject-update`, jsonInit("POST", {})));
}

/** Per-student plugin key/value storage (plugin.data permission). Session
 *  only — there is no token/API-key path to plugin data. */
export function getPluginData(pluginId: string, key: string): Promise<{ key: string; value: unknown }> {
  return cloudApiRequest(`/v1/plugins/${encodeURIComponent(pluginId)}/data/${encodeURIComponent(key)}`);
}
export function putPluginData(pluginId: string, key: string, value: unknown): Promise<{ key: string; bytes: number }> {
  return cloudApiRequest(`/v1/plugins/${encodeURIComponent(pluginId)}/data/${encodeURIComponent(key)}`,
    jsonInit("PUT", { value }));
}
export function deletePluginData(pluginId: string, key: string): Promise<{ ok: boolean }> {
  return cloudApiRequest(`/v1/plugins/${encodeURIComponent(pluginId)}/data/${encodeURIComponent(key)}`,
    jsonInit("DELETE"));
}

/** Bounded content read (content.read; paid also needs content.readPaid).
 *  1-10 refs, 256 KiB cap, shares the Anki daily/batch accounting. */
export function readPluginContent(pluginId: string, refs: AnkiRef[]): Promise<any> {
  return cloudApiRequest(`/v1/plugins/${encodeURIComponent(pluginId)}/content`, jsonInit("POST", { refs }));
}
export function savePluginSettings(pluginId: string, values: Record<string, unknown>): Promise<any> {
  return changed(cloudApiRequest(`/v1/plugins/${encodeURIComponent(pluginId)}/settings`, jsonInit("PUT", { values })));
}
export function runPluginAction(pluginId: string, actionId: string, context: Record<string, unknown> = {}, confirm = false): Promise<any> {
  return cloudApiRequest(
    `/v1/plugins/${encodeURIComponent(pluginId)}/actions/${encodeURIComponent(actionId)}`,
    jsonInit("POST", { context, confirm }),
  );
}
export function listPluginWebhooks(pluginId: string): Promise<any> {
  return cloudApiRequest(`/v1/plugins/${encodeURIComponent(pluginId)}/webhooks`);
}
export function createPluginWebhook(pluginId: string, url: string, events: string[]): Promise<any> {
  return cloudApiRequest(`/v1/plugins/${encodeURIComponent(pluginId)}/webhooks`, jsonInit("POST", { url, events }));
}
export function deletePluginWebhook(pluginId: string, webhookId: string): Promise<any> {
  return cloudApiRequest(`/v1/plugins/${encodeURIComponent(pluginId)}/webhooks/${encodeURIComponent(webhookId)}`, jsonInit("DELETE"));
}
export function testPluginWebhook(pluginId: string, webhookId: string): Promise<any> {
  return cloudApiRequest(`/v1/plugins/${encodeURIComponent(pluginId)}/webhooks/${encodeURIComponent(webhookId)}/test`, jsonInit("POST", {}));
}
export function replayPluginDelivery(pluginId: string, deliveryId: string): Promise<any> {
  return cloudApiRequest(`/v1/plugins/${encodeURIComponent(pluginId)}/deliveries/${encodeURIComponent(deliveryId)}/replay`, jsonInit("POST", {}));
}

/* ── Anki ──────────────────────────────────────────────────────────────── */

export function getAnkiStatus(): Promise<AnkiStatus> {
  return cloudApiRequest<AnkiStatus>("/v1/anki/status");
}

export interface AnkiExportRequest {
  refs: AnkiRef[];
  verifyTracker?: boolean;
  resolution?: "override" | "accumulate";
  existingIdentities?: string[];
  existingPolicy?: "update" | "copy" | "skip";
}

export function previewAnkiExport(input: AnkiExportRequest): Promise<AnkiPreview> {
  return cloudApiRequest<AnkiPreview>("/v1/anki/preview", jsonInit("POST", input));
}
export function reserveAnkiExport(input: AnkiExportRequest): Promise<AnkiReservation> {
  return cloudApiRequest<AnkiReservation>("/v1/anki/reserve", jsonInit("POST", input));
}
export function completeAnkiExport(
  reservationId: string,
  outcomes: Array<{ identity: string; outcome: string }>,
  final = true,
): Promise<any> {
  return cloudApiRequest(`/v1/anki/reservations/${encodeURIComponent(reservationId)}/complete`, jsonInit("POST", { outcomes, final }));
}
export function downloadAnkiApkg(
  reservationId: string,
  deckMode: "structure" | "single",
  deckName?: string,
): Promise<Blob> {
  return cloudApiBlob(`/v1/anki/reservations/${encodeURIComponent(reservationId)}/apkg`, jsonInit("POST", { deckMode, deckName }));
}
export function fetchAnkiMedia(reservationId: string, filename: string): Promise<Blob> {
  return cloudApiBlob(`/v1/anki/reservations/${encodeURIComponent(reservationId)}/media/${encodeURIComponent(filename)}`, { method: "GET" });
}

/* ── Device-local Anki link state ────────────────────────────────────────
 * Deck names and the connection test live on this device only; they are
 * never uploaded. This state only remembers the desktop connection and
 * deck choice: .apkg export is independent of AnkiConnect, so it must
 * never decide whether an export entry is visible. */
export interface AnkiLinkState {
  enabled: boolean;
  desktopVerifiedAt: number | null;
  mobileEnabled: boolean;
  lastDeck: string | null;
}

const ANKI_LINK_KEY = "osler-anki-link-v1";
const DEFAULT_LINK: AnkiLinkState = { enabled: false, desktopVerifiedAt: null, mobileEnabled: false, lastDeck: null };

export function readAnkiLink(): AnkiLinkState {
  try {
    const raw = readLocal(ANKI_LINK_KEY);
    if (!raw) return { ...DEFAULT_LINK };
    const parsed = JSON.parse(raw) as Partial<AnkiLinkState>;
    return {
      enabled: parsed.enabled === true,
      desktopVerifiedAt: typeof parsed.desktopVerifiedAt === "number" ? parsed.desktopVerifiedAt : null,
      mobileEnabled: parsed.mobileEnabled === true,
      lastDeck: typeof parsed.lastDeck === "string" ? parsed.lastDeck : null,
    };
  } catch {
    return { ...DEFAULT_LINK };
  }
}

export function writeAnkiLink(state: AnkiLinkState): void {
  writeLocal(ANKI_LINK_KEY, JSON.stringify(state));
}

export function clearAnkiLink(): void {
  removeLocal(ANKI_LINK_KEY);
}

/**
 * Export entries are always visible where the content itself may be
 * exported (never in an exam, only after reveal in a quiz). Gating them
 * on a successful AnkiConnect test hid the .apkg path from exactly the
 * students who do not use AnkiConnect. The dialog offers .apkg without
 * any local connection and tests AnkiConnect only for the desktop send;
 * if the official plugin is not installed yet, the dialog installs and
 * enables it inline instead of sending the student to Settings first.
 */
export function ankiExportVisible(): boolean {
  return true;
}

/* ── Local file install ──────────────────────────────────────────────────
 * The browser extracted the ZIP/manifest; the Worker re-validated it and
 * pinned consent to manifestHash. Install re-sends the previewed manifest
 * so the server can refuse any swap between review and install. */
export function previewLocalPlugin(input: {
  fileName: string;
  manifest: unknown;
}): Promise<CatalogEntry & { trustAllowed: boolean; revoked: boolean }> {
  return cloudApiRequest("/v1/plugins/local/preview", jsonInit("POST", input));
}
export function installLocalPlugin(
  entry: CatalogEntry,
  options: InstallConsent,
): Promise<{ install: unknown }> {
  return changed(cloudApiRequest("/v1/plugins/local/install", jsonInit("POST", {
    fileName: entry.fileName,
    manifest: entry.manifest,
    manifestHash: entry.manifestHash,
    acceptedPermissions: options.acceptedPermissions,
    confirmCarryover: options.confirmCarryover === true,
    confirmUpdate: options.confirmUpdate === true,
    confirmProgressWrite: options.confirmProgressWrite === true,
  })));
}
export function setPluginSurfaces(
  pluginId: string,
  surfaces: Partial<{ search: boolean; contextMenu: boolean; dashboard: boolean; navigation: boolean; quizTheme: boolean }>,
): Promise<{ install: unknown }> {
  return changed(cloudApiRequest(`/v1/plugins/${encodeURIComponent(pluginId)}/surfaces`,
    jsonInit("PATCH", surfaces)));
}

/* ── Student progress ────────────────────────────────────────────────────
 * progress.read and progress.write are separate consents. Read returns
 * the student's own QBank records (scoped, capped, no content bodies);
 * write is capped, audited and undoable. */
export interface PluginProgressSummary { attempted: number; correct: number; flagged: number }
export function readPluginProgress(pluginId: string, options: { records?: boolean; limit?: number } = {}): Promise<{
  summary: PluginProgressSummary;
  records: Array<{ uid: string; qid: string; correct: boolean; flagged: boolean; attempts: number; timestamp: number }>;
}> {
  const params = new URLSearchParams();
  if (options.records) {
    params.set("records", "1");
    params.set("limit", String(options.limit ?? 50));
  }
  const qs = params.toString();
  return cloudApiRequest(`/v1/plugins/${encodeURIComponent(pluginId)}/progress${qs ? `?${qs}` : ""}`);
}
/** Semantic host ops only — a plugin cannot assert correctness, attempts
 *  or timestamps. `confirm` is the student's explicit confirmation. */
export function undoPluginProgress(pluginId: string): Promise<{ restored: number }> {
  return cloudApiRequest(`/v1/plugins/${encodeURIComponent(pluginId)}/progress/undo`,
    jsonInit("POST", {}));
}
