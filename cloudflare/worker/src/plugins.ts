/**
 * Plugin routes (Tier 0 connect + Tier 1 declarative) — see
 * plugin-platform.ts for the contract. Installs are personal to the
 * student, governance is the super admin's instance config
 * (`worker.plugins`, written only through the instance-admin config door —
 * a batch admin has no plugin switch), and no plugin code ever runs here.
 */
import { auditLog } from "./audit";
import { decryptPluginFieldDetailed, encryptPluginField, hmac, id, now, safeDecodePathSegment } from "./core";
import type { Env, Logger, Session } from "./env";
import { bodyFallback, json, readJson } from "./http";
import {
  DECLARED_ONLY_EVENTS,
  DECLARED_ONLY_PERMISSIONS,
  HOST_WIDGET_SLOTS,
  OFFICIAL_PLUGINS,
  OFFICIAL_PLUGIN_SOURCE_ID,
  OFFICIAL_PLUGIN_SOURCE_URL,
  PLUGIN_ACTION_SURFACES,
  PLUGIN_EVENTS,
  PLUGIN_PERMISSIONS,
  PLUGIN_SLOTS,
  effectiveAnkiLimits,
  hostMatchesDeclaredDomain,
  isGithubRawUrl,
  permissionDiff,
  pluginUpdateReasons,
  stepAligned,
  validatePluginManifest,
  validateSourceIndex,
  type HostWidgetTarget,
  type PluginEvent,
  type PluginManifest,
  type PluginPermission,
  type PluginPlatformSettings,
} from "./plugin-platform";
import { validWebhookUrl, webhookHostAllowed } from "./webhook-url";
import { pluginSettings } from "./worker-plan";
import { rateLimitUser } from "./rate-limit";
import { kindRowPredicate } from "./sync-orchestrator";
import { applySyncPush, getDocument } from "./sync-store";

export interface PluginRouteCtx {
  request: Request;
  env: Env;
  session: Session;
  url: URL;
  origin: string;
  log: Logger;
  cohortId: string | null;
  semesterId: string | null;
  waitUntil: (work: Promise<unknown>) => void;
}

interface InstallRow {
  id: string;
  user_id: string;
  plugin_id: string;
  source_id: string;
  source_url: string | null;
  version: string;
  manifest_json: string;
  manifest_hash: string;
  permissions_json: string;
  settings_json: string;
  enabled: number;
  pending_json: string | null;
  installed_at: number;
  updated_at: number;
}

interface SourceRow {
  id: string;
  user_id: string;
  url: string;
  name: string;
  created_at: number;
  updated_at: number;
}

const MAX_SOURCE_BYTES = 512 * 1024;
const MAX_MANIFEST_BYTES = 256 * 1024;
/** Total bytes one source catalog fetch may pull (index + manifests).
 *  The per-document caps alone allowed 200 × 256 KiB per add/refresh. */
const MAX_CATALOG_BYTES = 4 * 1024 * 1024;
const MAX_DATA_VALUE_BYTES = 64 * 1024;
const WEBHOOK_MAX_ATTEMPTS = 5;
const MAX_WEBHOOKS_PER_INSTALL = 10;
/** Undelivered (pending + failed-awaiting-retry) deliveries one user may
 *  hold in the outbox. Emission used to insert unconditionally: a student
 *  whose receiver is down — or who points ten hooks at a dead host and
 *  keeps triggering events — grew the outbox without bound, and the cron
 *  sweep then spent its whole budget retrying one user's backlog. Past
 *  the cap the delivery is refused at insert (the event is dropped, the
 *  rows already queued still retry); 200 is far past any live receiver's
 *  in-flight count at the per-host rate limit. */
export const MAX_PENDING_DELIVERIES_PER_USER = 200;
/** Deliveries one cron sweep attempts, and how many run at once. The old
 *  bound was 20 sequential: at a 10s fetch timeout a dead receiver could
 *  hold the sweep for minutes while every other user's due rows waited
 *  for the next hour. Selection is round-robin per user (below), so the
 *  larger bound drains a backlog without one user monopolising it. */
export const DELIVERY_SWEEP_LIMIT = 100;
const DELIVERY_SWEEP_CONCURRENCY = 5;
const MAX_SOURCES_PER_USER = 20;
const MAX_INSTALLS_PER_USER = 100;
const MAX_DATA_KEYS_PER_INSTALL = 1000;
export const LOCAL_PLUGIN_SOURCE_ID = "local";
const LOCAL_SOURCE_PREFIX = "osler-local:";
const MAX_LOCAL_MANIFEST_BYTES = 256 * 1024;
const MAX_LOCAL_PACKAGE_FILES = 100;
const MAX_PROGRESS_BATCH = 50;
const MAX_PROGRESS_READ = 50;

/** Per-surface student toggles (Settings modal). Stored in settings_json
 *  under a reserved key no manifest field can claim (keys start with a
 *  letter); absent means on, for surfaces the student consented to. */
export interface PluginSurfaceToggles {
  search: boolean; contextMenu: boolean; dashboard: boolean;
  navigation: boolean; quizTheme: boolean;
  questionActions: boolean; flashcardActions: boolean;
  lessonToolbar: boolean; commandPalette: boolean; notesActions: boolean; videoToolbar: boolean; planActions: boolean;
}
export function surfaceToggles(settingsJson: string): PluginSurfaceToggles {
  const stored = parseJson<Record<string, unknown>>(settingsJson, {});
  const raw = stored.__surfaces && typeof stored.__surfaces === "object"
    ? stored.__surfaces as Record<string, unknown> : {};
  return {
    search: raw.search !== false,
    contextMenu: raw.contextMenu !== false,
    dashboard: raw.dashboard !== false,
    navigation: raw.navigation !== false,
    quizTheme: raw.quizTheme !== false,
    questionActions: raw.questionActions !== false,
    flashcardActions: raw.flashcardActions !== false,
    lessonToolbar: raw.lessonToolbar !== false,
    commandPalette: raw.commandPalette !== false,
    notesActions: raw.notesActions !== false,
    videoToolbar: raw.videoToolbar !== false,
    planActions: raw.planActions !== false,
  };
}
export function localFileName(sourceUrl: string | null): string | null {
  if (!sourceUrl?.startsWith(LOCAL_SOURCE_PREFIX)) return null;
  try { return decodeURIComponent(sourceUrl.slice(LOCAL_SOURCE_PREFIX.length)); }
  catch { return sourceUrl.slice(LOCAL_SOURCE_PREFIX.length); }
}

let schemaReady: Promise<void> | null = null;

/** Test seam: suites drop and recreate tables between cases. */
export function __resetPluginSchemaForTests(): void { schemaReady = null; }

/** Lazy schema for instances that deploy before running migration 0078. */
export function ensurePluginSchema(env: Env): Promise<void> {
  if (!schemaReady) {
    schemaReady = (async () => {
      const statements = [
        `CREATE TABLE IF NOT EXISTS plugin_sources (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, url TEXT NOT NULL, name TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(user_id, url))`,
        `CREATE TABLE IF NOT EXISTS plugin_installs (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, plugin_id TEXT NOT NULL, source_id TEXT NOT NULL, source_url TEXT, version TEXT NOT NULL, manifest_json TEXT NOT NULL, manifest_hash TEXT NOT NULL, permissions_json TEXT NOT NULL, settings_json TEXT NOT NULL DEFAULT '{}', enabled INTEGER NOT NULL DEFAULT 1, pending_json TEXT, installed_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(user_id, plugin_id))`,
        `CREATE TABLE IF NOT EXISTS plugin_data (install_id TEXT NOT NULL, user_id TEXT NOT NULL, key TEXT NOT NULL, value_json TEXT NOT NULL, bytes INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(install_id, key))`,
        `CREATE TABLE IF NOT EXISTS plugin_webhooks (id TEXT PRIMARY KEY, install_id TEXT NOT NULL, user_id TEXT NOT NULL, plugin_id TEXT NOT NULL, url TEXT NOT NULL, events_json TEXT NOT NULL, secret_enc TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, failures INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
        `CREATE TABLE IF NOT EXISTS plugin_deliveries (id TEXT PRIMARY KEY, webhook_id TEXT NOT NULL, install_id TEXT NOT NULL, user_id TEXT NOT NULL, plugin_id TEXT NOT NULL, event TEXT NOT NULL, payload_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, last_status INTEGER, last_error TEXT, created_at INTEGER NOT NULL, delivered_at INTEGER)`,
        `CREATE TABLE IF NOT EXISTS anki_export_counters (user_id TEXT NOT NULL, day TEXT NOT NULL, category TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, PRIMARY KEY(user_id, day, category))`,
        `CREATE TABLE IF NOT EXISTS anki_export_reservations (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, cohort_id TEXT NOT NULL, semester_id TEXT, payload_json TEXT NOT NULL, free_count INTEGER NOT NULL DEFAULT 0, paid_count INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'reserved', created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, completed_at INTEGER)`,
        `CREATE TABLE IF NOT EXISTS anki_exported_identities (user_id TEXT NOT NULL, identity_hash TEXT NOT NULL, category TEXT NOT NULL, first_exported_at INTEGER NOT NULL, PRIMARY KEY(user_id, identity_hash))`,
        `CREATE TABLE IF NOT EXISTS plugin_progress_writes (id TEXT PRIMARY KEY, install_id TEXT NOT NULL, user_id TEXT NOT NULL, plugin_id TEXT NOT NULL, previous_json TEXT NOT NULL, created_at INTEGER NOT NULL)`,
        `CREATE INDEX IF NOT EXISTS idx_plugin_installs_user ON plugin_installs(user_id, enabled, updated_at DESC)`,
        `CREATE INDEX IF NOT EXISTS idx_plugin_deliveries_due ON plugin_deliveries(status, next_at)`,
        `CREATE INDEX IF NOT EXISTS idx_plugin_deliveries_user_status ON plugin_deliveries(user_id, status)`,
        `CREATE INDEX IF NOT EXISTS idx_anki_reservations_expiry ON anki_export_reservations(status, expires_at)`,
      ];
      for (const statement of statements) await env.DB.prepare(statement).run();
    })().catch((error) => {
      schemaReady = null;
      throw error;
    });
  }
  return schemaReady;
}

function parseJson<T>(raw: string | null, fallback: T): T {
  try {
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function manifestHash(manifest: PluginManifest): Promise<string> {
  return sha256Hex(new TextEncoder().encode(JSON.stringify(manifest)));
}

/** Permissions the student actually consented to (stored), never whatever
 *  a later manifest claims. Corrupt storage binds to none, and
 *  declared-only permissions bind to none even if an older install
 *  consented to them before validation refused them. */
export function consentedPermissions(row: { permissions_json: string }): PluginPermission[] {
  const parsed = parseJson<unknown>(row.permissions_json, []);
  return Array.isArray(parsed)
    ? [...new Set(parsed.filter((x): x is PluginPermission =>
        PLUGIN_PERMISSIONS.includes(x as PluginPermission)
        && !DECLARED_ONLY_PERMISSIONS.includes(x as PluginPermission)))]
    : [];
}

export function isRemoteSourceId(sourceId: string): boolean {
  return sourceId !== OFFICIAL_PLUGIN_SOURCE_ID && sourceId !== LOCAL_PLUGIN_SOURCE_ID;
}

/**
 * The stored manifest, re-validated and normalized on every read. A row
 * written by an older build, a half-finished migration or manual DB
 * surgery must quarantine as disabled-with-error, never 500 the state
 * route or run on unvalidated claims. Declared-only entries from
 * before validation refused them are stripped for non-official
 * installs (the capability does not exist; the rest of the plugin
 * keeps working), while every other validation failure quarantines.
 */
export function storedManifest(row: InstallRow): { manifest: PluginManifest | null; error: string | null } {
  const parsed = parseJson<unknown>(row.manifest_json, null);
  if (!parsed || typeof parsed !== "object") return { manifest: null, error: "stored manifest is unreadable" };
  const verdict = validatePluginManifest(parsed, { allowDeclaredOnly: true });
  if (!verdict.ok) return { manifest: null, error: verdict.errors.join("; ") };
  const manifest = verdict.manifest;
  if (manifest.id !== row.plugin_id) {
    return { manifest: null, error: "stored manifest id does not match the install" };
  }
  if (row.source_id === OFFICIAL_PLUGIN_SOURCE_ID) {
    if (!manifest.id.startsWith("osler.") || manifest.trust !== "first-party") {
      return { manifest: null, error: "official install does not carry a first-party manifest" };
    }
  } else {
    manifest.permissions = manifest.permissions.filter((p) => !DECLARED_ONLY_PERMISSIONS.includes(p));
    manifest.contributes.webhookEvents = manifest.contributes.webhookEvents
      .filter((e) => !DECLARED_ONLY_EVENTS.includes(e));
  }
  return { manifest, error: null };
}

interface PendingUpdate {
  manifest: PluginManifest;
  hash: string;
  baseHash?: string;
  addedPermissions: string[];
  reasons: string[];
}

/**
 * A parked update, re-validated against the CURRENT install: the
 * manifest must pass today's validator (declared-only refused for
 * non-official), belong to this plugin, and — when the park recorded
 * the base hash — still be based on the manifest the student has.
 * Added permissions and reasons are recomputed, never trusted from
 * storage, so a stale or tampered pending row cannot smuggle consent.
 */
function validatedPending(
  row: InstallRow,
  current: PluginManifest,
): { pending: PendingUpdate | null; error: string | null; stale: boolean } {
  if (!row.pending_json) return { pending: null, error: null, stale: false };
  const parsed = parseJson<any>(row.pending_json, null);
  if (!parsed || typeof parsed !== "object" || typeof parsed.hash !== "string" || !parsed.hash) {
    return { pending: null, error: "pending update is unreadable", stale: false };
  }
  if (typeof parsed.baseHash === "string" && parsed.baseHash !== row.manifest_hash) {
    return { pending: null, error: "pending update was based on a different installed version", stale: true };
  }
  const verdict = validatePluginManifest(parsed.manifest, {
    allowDeclaredOnly: row.source_id === OFFICIAL_PLUGIN_SOURCE_ID,
  });
  if (!verdict.ok) return { pending: null, error: verdict.errors.join("; "), stale: false };
  const manifest = verdict.manifest;
  if (manifest.id !== row.plugin_id) {
    return { pending: null, error: "pending update is for a different plugin", stale: false };
  }
  if (row.source_id !== OFFICIAL_PLUGIN_SOURCE_ID && manifest.trust === "first-party") {
    return { pending: null, error: "pending update claims first-party trust from a non-official source", stale: false };
  }
  if (parsed.hash === row.manifest_hash) {
    return { pending: null, error: "pending update is already installed", stale: true };
  }
  return {
    pending: {
      manifest,
      hash: parsed.hash,
      baseHash: typeof parsed.baseHash === "string" ? parsed.baseHash : undefined,
      addedPermissions: permissionDiff(consentedPermissions(row), manifest.permissions),
      reasons: pluginUpdateReasons(current, manifest, row.manifest_hash, parsed.hash),
    },
    error: null,
    stale: false,
  };
}

/**
 * Update reasons for a candidate manifest against the installed one.
 * Both sides are compared normalized: official catalog manifests are
 * the raw folder JSON, while the stored side reads back normalized,
 * and comparing those shapes directly invents action/page diffs (and
 * a spurious confirmUpdate) on every official reinstall. Identical
 * hashes are identical manifests, full stop.
 */
function updateReasonsAgainst(
  row: InstallRow,
  current: PluginManifest,
  candidate: PluginManifest,
  candidateHash: string,
  allowDeclaredOnly: boolean,
): string[] {
  if (candidateHash === row.manifest_hash) return [];
  const verdict = validatePluginManifest(candidate, { allowDeclaredOnly });
  return pluginUpdateReasons(
    current, verdict.ok ? verdict.manifest : candidate, row.manifest_hash, candidateHash,
  );
}

function installView(row: InstallRow, settings: PluginPlatformSettings, sourceMissing = false) {
  const { manifest, error: manifestError } = storedManifest(row);
  const storedSettings = parseJson<Record<string, unknown>>(row.settings_json, {});
  const secretSet: string[] = [];
  const publicSettings: Record<string, unknown> = {};
  for (const field of manifest?.contributes.settings ?? []) {
    if (field.type === "secret") {
      if (storedSettings[field.key]) secretSet.push(field.key);
    } else if (storedSettings[field.key] !== undefined) {
      publicSettings[field.key] = storedSettings[field.key];
    } else if (field.default !== undefined) {
      publicSettings[field.key] = field.default;
    }
  }
  const revoked = settings.revoked.includes(row.plugin_id);
  const trustAllowed = manifest ? settings.allowedTrust.includes(manifest.trust) : false;
  const pending = manifest ? validatedPending(row, manifest) : { pending: null, error: null, stale: false };
  return {
    id: row.id,
    pluginId: row.plugin_id,
    sourceId: row.source_id,
    sourceUrl: row.source_url,
    version: row.version,
    manifest,
    manifestError,
    manifestHash: row.manifest_hash,
    permissions: consentedPermissions(row),
    settings: publicSettings,
    secretSet,
    enabled: row.enabled === 1,
    // Fail closed on every axis: governance, revocation, trust, a
    // quarantined manifest, and a removed source all read disabled.
    effectiveEnabled: settings.enabled && row.enabled === 1 && !revoked && trustAllowed
      && !manifestError && !sourceMissing,
    revoked,
    trustAllowed,
    sourceMissing,
    pendingUpdate: pending.pending
      ? { version: pending.pending.manifest.version, hash: pending.pending.hash,
          addedPermissions: pending.pending.addedPermissions, reasons: pending.pending.reasons,
          manifest: pending.pending.manifest }
      : null,
    pendingError: row.pending_json && !pending.pending ? pending.error : null,
    surfaces: surfaceToggles(row.settings_json),
    localFileName: row.source_id === LOCAL_PLUGIN_SOURCE_ID ? localFileName(row.source_url) : null,
    installedAt: row.installed_at,
    updatedAt: row.updated_at,
  };
}


/** Default-installed official plugins (UrWorld incl. its NBME theme,
 *  Study tracker):
 *  created enabled on first read, disableable like any install. A
 *  disabled row is never re-enabled here; uninstall keeps a disabled
 *  row (below) so the default does not resurrect. Governance still
 *  wins: disabled instance / revoked / trust not allowed = no install. */
async function ensureDefaultInstalls(env: Env, userId: string, settings: PluginPlatformSettings): Promise<void> {
  // NBME used to be its own plugin (osler.nbme); it is now a theme inside
  // the one UrWorld plugin. Drop the legacy install row so it stops
  // showing as a second plugin — the merged plugin keeps UrWorld's own
  // enabled/disabled state, and a saved interfaceMode:"nbme" choice
  // keeps working through it. The legacy plugin had no settings or data.
  await env.DB.prepare(
    "DELETE FROM plugin_installs WHERE user_id = ? AND plugin_id = 'osler.nbme'",
  ).bind(userId).run();
  if (!settings.enabled) return;
  for (const manifest of OFFICIAL_PLUGINS) {
    if (!manifest.defaultInstalled || settings.revoked.includes(manifest.id)) continue;
    if (!settings.allowedTrust.includes(manifest.trust)) continue;
    const at = now();
    await env.DB.prepare(
      `INSERT OR IGNORE INTO plugin_installs (id, user_id, plugin_id, source_id, source_url, version, manifest_json, manifest_hash, permissions_json, settings_json, enabled, pending_json, installed_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', 1, NULL, ?, ?)`,
    ).bind(id(), userId, manifest.id, OFFICIAL_PLUGIN_SOURCE_ID, OFFICIAL_PLUGIN_SOURCE_URL,
      manifest.version, JSON.stringify(manifest), await manifestHash(manifest),
      JSON.stringify(manifest.permissions), at, at).run();
  }
}

async function listInstalls(env: Env, userId: string): Promise<InstallRow[]> {
  const rows = await env.DB.prepare(
    "SELECT * FROM plugin_installs WHERE user_id = ? ORDER BY updated_at DESC LIMIT 200",
  ).bind(userId).all<InstallRow>();
  return rows.results ?? [];
}

async function getInstall(env: Env, userId: string, pluginId: string): Promise<InstallRow | null> {
  return env.DB.prepare("SELECT * FROM plugin_installs WHERE user_id = ? AND plugin_id = ?")
    .bind(userId, pluginId).first<InstallRow>();
}

/** True when a remote install's source row is gone (removed, or never
 *  existed): the install must fail closed everywhere, not keep running
 *  on trust in a source the student no longer has. Official and local
 *  installs have no source row to lose. */
export async function installSourceMissing(env: Env, row: InstallRow): Promise<boolean> {
  if (!isRemoteSourceId(row.source_id)) return false;
  const source = await env.DB.prepare("SELECT id FROM plugin_sources WHERE id = ? AND user_id = ?")
    .bind(row.source_id, row.user_id).first<{ id: string }>();
  return !source;
}

/** The enabled install for one plugin, or null (revoked/disabled/absent all read the same). */
export async function enabledInstall(
  env: Env,
  userId: string,
  pluginId: string,
): Promise<{ row: InstallRow; manifest: PluginManifest; permissions: PluginPermission[] } | null> {
  await ensurePluginSchema(env);
  const settings = pluginSettings();
  if (!settings.enabled || settings.revoked.includes(pluginId)) return null;
  const row = await getInstall(env, userId, pluginId);
  if (!row || row.enabled !== 1) return null;
  const { manifest } = storedManifest(row);
  if (!manifest || !settings.allowedTrust.includes(manifest.trust)) return null;
  if (await installSourceMissing(env, row)) return null;
  return { row, manifest, permissions: consentedPermissions(row) };
}

async function fetchBoundedJson(url: string, maxBytes: number): Promise<{ bytes: Uint8Array; parsed: unknown }> {
  const response = await fetch(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
    headers: { accept: "application/json" },
  });
  if (response.status >= 300 && response.status < 400) throw new Error("redirects are not followed for plugin sources");
  if (!response.ok) throw new Error(`source answered ${response.status}`);
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > maxBytes) throw new Error("source document is too large");
  // Stream with a hard cap: a chunked or lying-length body must not be
  // buffered whole before the size check runs.
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body?.getReader();
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error("source document is too large");
      }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return { bytes, parsed: JSON.parse(new TextDecoder().decode(bytes)) };
}

interface CatalogEntry {
  pluginId: string;
  version: string;
  sourceId: string;
  trust: string;
  manifest: PluginManifest;
  manifestHash: string;
}

async function officialCatalog(): Promise<CatalogEntry[]> {
  return Promise.all(OFFICIAL_PLUGINS.map(async (manifest) => ({
    pluginId: manifest.id,
    version: manifest.version,
    sourceId: OFFICIAL_PLUGIN_SOURCE_ID,
    trust: manifest.trust,
    manifest,
    manifestHash: await manifestHash(manifest),
  })));
}

export interface CatalogResult { entries: CatalogEntry[]; errors: string[] }

/** Short per-isolate cache: catalog/preview/install/update of one source
 *  otherwise refetch every manifest. 60s only; install still re-checks the
 *  consented hash against the catalog entry it installs from. */
const catalogCache = new Map<string, { at: number; result: CatalogResult }>();
const CATALOG_CACHE_MS = 60_000;

/** Test seam: suites stub source fetches and must not see a prior case's catalog. */
export function __clearPluginCatalogCacheForTests(): void { catalogCache.clear(); }

async function externalCatalog(source: SourceRow): Promise<CatalogResult> {
  const cached = catalogCache.get(source.url);
  if (cached && Date.now() - cached.at < CATALOG_CACHE_MS) {
    // Source ids are per-user; rewrite them on the cached copy.
    return {
      entries: cached.result.entries.map((e) => ({ ...e, sourceId: source.id })),
      errors: [...cached.result.errors],
    };
  }
  const index = await fetchBoundedJson(source.url, MAX_SOURCE_BYTES);
  const verdict = validateSourceIndex(index.parsed);
  if (!verdict.ok) throw new Error(verdict.errors.join("; "));
  // Bounded-parallel fetch with per-entry isolation: one bad manifest is
  // reported in `errors` and must not poison the rest of the source.
  // A total byte budget bounds the whole catalog: each in-flight fetch
  // reserves the per-manifest cap (synchronously, so parallel workers
  // cannot over-reserve) and refunds the unused part on completion, so
  // many small manifests still fit while a source of 200 maximal
  // manifests stops at the budget with the rest reported as failed.
  const settled: Array<CatalogEntry | string> = new Array(verdict.entries.length);
  let cursor = 0;
  let reservedBytes = index.bytes.byteLength;
  let inFlight = 0;
  let waiters: Array<() => void> = [];
  const wake = () => { const pending = waiters; waiters = []; pending.forEach((resolve) => resolve()); };
  const worker = async () => {
    while (cursor < verdict.entries.length) {
      const i = cursor; cursor += 1;
      const entry = verdict.entries[i];
      // Wait for in-flight refunds before declaring the budget spent:
      // failing the whole tail because seven reservations are merely
      // in flight would break a legit source of small manifests.
      while (reservedBytes + MAX_MANIFEST_BYTES > MAX_CATALOG_BYTES && inFlight > 0) {
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
      if (reservedBytes + MAX_MANIFEST_BYTES > MAX_CATALOG_BYTES) {
        settled[i] = `${entry.id}: source catalog byte budget exceeded`;
        continue;
      }
      reservedBytes += MAX_MANIFEST_BYTES;
      inFlight += 1;
      try {
        const fetched = await fetchBoundedJson(entry.manifestUrl, MAX_MANIFEST_BYTES);
        reservedBytes -= MAX_MANIFEST_BYTES - fetched.bytes.byteLength;
        const hash = await sha256Hex(fetched.bytes);
        if (hash !== entry.sha256) throw new Error(`manifest hash mismatch for ${entry.id}`);
        const manifestVerdict = validatePluginManifest(fetched.parsed);
        if (!manifestVerdict.ok) throw new Error(`${entry.id}: ${manifestVerdict.errors.join("; ")}`);
        const manifest = manifestVerdict.manifest;
        if (manifest.id !== entry.id || manifest.version !== entry.version) {
          throw new Error(`manifest ${manifest.id}@${manifest.version} does not match the source index entry ${entry.id}@${entry.version}`);
        }
        if (manifest.id.startsWith("osler.")) throw new Error("external sources cannot publish osler.* plugins");
        // Trust is assigned by where the plugin came from, not self-declared.
        manifest.trust = "community";
        settled[i] = { pluginId: manifest.id, version: manifest.version, sourceId: source.id, trust: manifest.trust, manifest, manifestHash: hash };
      } catch (error) {
        // A failed fetch may still have pulled bytes; keep its full
        // reservation spent so failures cannot refill the budget. (A
        // fetch that succeeded but failed validation already refunded
        // down to its actual size above.)
        settled[i] = error instanceof Error ? error.message : `${entry.id}: unreadable`;
      } finally {
        inFlight -= 1;
        wake();
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, verdict.entries.length) }, worker));
  const result: CatalogResult = {
    entries: settled.filter((x): x is CatalogEntry => typeof x !== "string"),
    errors: settled.filter((x): x is string => typeof x === "string"),
  };
  // Bounded: each entry holds a source's manifests, and source URLs
  // are student-chosen — an unbounded map grows for the isolate's life.
  while (catalogCache.size >= 32) {
    const oldest = catalogCache.keys().next().value;
    if (oldest === undefined) break;
    catalogCache.delete(oldest);
  }
  catalogCache.set(source.url, { at: Date.now(), result });
  return result;
}

async function catalogForSource(env: Env, userId: string, sourceId: string): Promise<CatalogResult> {
  if (sourceId === OFFICIAL_PLUGIN_SOURCE_ID) return { entries: await officialCatalog(), errors: [] };
  const source = await env.DB.prepare("SELECT * FROM plugin_sources WHERE id = ? AND user_id = ?")
    .bind(sourceId, userId).first<SourceRow>();
  if (!source) throw new Error("source_not_found");
  return externalCatalog(source);
}

/* ── Webhook delivery (Tier 0) ───────────────────────────────────────────── */

async function deliverOne(env: Env, deliveryId: string): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT d.*, w.url AS webhook_url, w.secret_enc AS secret_enc, w.enabled AS webhook_enabled,
            w.events_json AS webhook_events,
            i.enabled AS install_enabled, i.manifest_json AS install_manifest, i.permissions_json AS install_permissions,
            i.source_id AS install_source_id,
            EXISTS (SELECT 1 FROM plugin_sources src WHERE src.id = i.source_id AND src.user_id = i.user_id) AS source_exists
       FROM plugin_deliveries d
       JOIN plugin_webhooks w ON w.id = d.webhook_id
       JOIN plugin_installs i ON i.id = d.install_id
      WHERE d.id = ?`,
  ).bind(deliveryId).first<any>();
  if (!row || row.status === "delivered" || row.status === "dead") return false;
  const at = now();
  // Governance is re-checked at delivery time, not only at queue time:
  // disabling/revoking a plugin (or narrowing allowed trust) must stop
  // deliveries already sitting in the outbox, cron included.
  const settings = pluginSettings();
  const { manifest: installManifest } = storedManifest({
    plugin_id: row.plugin_id, source_id: row.install_source_id, manifest_json: row.install_manifest,
  } as InstallRow);
  const sourceOk = !isRemoteSourceId(String(row.install_source_id)) || row.source_exists === 1;
  const governed = settings.enabled
    && !settings.revoked.includes(row.plugin_id)
    && row.install_enabled === 1
    && !!installManifest
    && sourceOk
    && !DECLARED_ONLY_EVENTS.includes(row.event)
    && settings.allowedTrust.includes(installManifest.trust);
  if (row.webhook_enabled !== 1 || !governed) {
    await env.DB.prepare("UPDATE plugin_deliveries SET status = 'dead', last_error = ? WHERE id = ? AND status IN ('pending', 'failed')")
      .bind(row.webhook_enabled !== 1 ? "webhook disabled" : "plugin disabled or revoked", deliveryId).run();
    return false;
  }
  // Claim the attempt atomically so the immediate send and a cron sweep
  // cannot deliver the same row twice.
  const claimedAttempts = Number(row.attempts ?? 0) + 1;
  const claim = await env.DB.prepare(
    `UPDATE plugin_deliveries SET attempts = ?, next_at = ?
      WHERE id = ? AND status IN ('pending', 'failed') AND attempts = ?`,
  ).bind(claimedAttempts, at + 5 * 60 * 1000, deliveryId, Number(row.attempts ?? 0)).run();
  if ((claim.meta.changes ?? 0) !== 1) return false;
  const urlVerdict = validWebhookUrl(String(row.webhook_url));
  if (!urlVerdict.ok) {
    await env.DB.prepare("UPDATE plugin_deliveries SET status = 'dead', last_error = ? WHERE id = ?")
      .bind(urlVerdict.reason, deliveryId).run();
    return false;
  }
  // Re-check subscription, declared event, consented permission and domain
  // at delivery time: an update/revoke since queueing must stop the send.
  const subscribed = parseJson<string[]>(row.webhook_events, []);
  const consented = consentedPermissions({ permissions_json: row.install_permissions });
  const domainOk = !installManifest!.networkDomains.length
    || installManifest!.networkDomains.some((domain) =>
      hostMatchesDeclaredDomain(new URL(String(row.webhook_url)).hostname, domain));
  if (!subscribed.includes(row.event)
    || !installManifest!.contributes.webhookEvents.includes(row.event)
    || !consented.includes("webhooks.send") || !domainOk) {
    await env.DB.prepare("UPDATE plugin_deliveries SET status = 'dead', last_error = ? WHERE id = ?")
      .bind("subscription, permission or declared domain no longer allows this delivery", deliveryId).run();
    return false;
  }
  // Per-host cap across accounts: defer (attempt un-spent, retry in a
  // minute) rather than drop, so a busy shared receiver delays instead
  // of losing deliveries, and a victim host is never hammered.
  if (!webhookHostAllowed(new URL(String(row.webhook_url)).hostname, at)) {
    await env.DB.prepare(
      "UPDATE plugin_deliveries SET attempts = ?, next_at = ?, last_error = ? WHERE id = ? AND attempts = ? AND status IN ('pending', 'failed')",
    ).bind(Number(row.attempts ?? 0), at + 60_000, "deferred: per-host webhook rate limit", deliveryId, claimedAttempts).run();
    return false;
  }
  const decrypted = await decryptPluginFieldDetailed(row.secret_enc, env, "plugin-webhook");
  const secret = decrypted.value;
  if (!secret || secret === row.secret_enc) {
    // Fail closed: never send unsigned, never sign with the ciphertext.
    await env.DB.prepare("UPDATE plugin_deliveries SET status = 'dead', last_error = ? WHERE id = ?")
      .bind("webhook secret could not be decrypted", deliveryId).run();
    return false;
  }
  if (decrypted.needsUpgrade) {
    // Staged key migration: re-encrypt this row under the current
    // write key, compare-and-swap on the ciphertext just read so a
    // concurrent rotation is never clobbered. Best-effort: a failed
    // upgrade never blocks the delivery it rode in on.
    await env.DB.prepare("UPDATE plugin_webhooks SET secret_enc = ? WHERE id = ? AND secret_enc = ?")
      .bind(await encryptPluginField(secret, env, "plugin-webhook"), row.webhook_id, row.secret_enc)
      .run().catch(() => undefined);
  }
  const payload = parseJson<Record<string, unknown>>(row.payload_json, {});
  const body = JSON.stringify({ id: row.id, event: row.event, pluginId: row.plugin_id, createdAt: row.created_at, data: payload });
  const timestamp = String(Math.floor(at / 1000));
  const signature = await hmac(`${timestamp}.${body}`, secret);
  let status: number | null = null;
  let error: string | null = null;
  try {
    const response = await fetch(String(row.webhook_url), {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
      headers: {
        "content-type": "application/json",
        "x-osler-event": String(row.event),
        "x-osler-delivery": String(row.id),
        "x-osler-timestamp": timestamp,
        "x-osler-signature": `sha256=${signature}`,
      },
      body,
    });
    status = response.status;
    if (status < 200 || status >= 300) error = `webhook answered ${status}`;
  } catch (caught) {
    error = caught instanceof Error ? caught.message.slice(0, 300) : "delivery failed";
  }
  const attempts = claimedAttempts;
  if (!error) {
    await env.DB.prepare(
      "UPDATE plugin_deliveries SET status = 'delivered', attempts = ?, last_status = ?, last_error = NULL, delivered_at = ? WHERE id = ? AND attempts = ?",
    ).bind(attempts, status, at, deliveryId, attempts).run();
    await env.DB.prepare("UPDATE plugin_webhooks SET failures = 0, updated_at = ? WHERE id = ?").bind(at, row.webhook_id).run();
    return true;
  }
  const dead = attempts >= WEBHOOK_MAX_ATTEMPTS;
  const backoffMs = Math.min(60 * 60 * 1000, 30_000 * 2 ** (attempts - 1));
  await env.DB.prepare(
    "UPDATE plugin_deliveries SET status = ?, attempts = ?, next_at = ?, last_status = ?, last_error = ? WHERE id = ? AND attempts = ?",
  ).bind(dead ? "dead" : "failed", attempts, at + backoffMs, status, error, deliveryId, attempts).run();
  const failures = await env.DB.prepare(
    "UPDATE plugin_webhooks SET failures = failures + 1, updated_at = ? WHERE id = ? RETURNING failures",
  ).bind(at, row.webhook_id).first<{ failures: number }>();
  if ((failures?.failures ?? 0) >= 10) {
    await env.DB.prepare("UPDATE plugin_webhooks SET enabled = 0, updated_at = ? WHERE id = ?").bind(at, row.webhook_id).run();
  }
  return false;
}

/** Cron sweep: due deliveries + expired Anki reservations. Bounded per run,
 *  and fair within the bound: rows are ranked per user and taken
 *  round-robin (every user's first due row before anyone's second), so one
 *  student's dead receiver cannot fill the sweep and starve everyone
 *  else's deliveries for another hour. A single user with a backlog still
 *  gets the whole bound — fairness shares, it does not waste. */
export async function processPluginDeliveries(env: Env, limit = DELIVERY_SWEEP_LIMIT): Promise<number> {
  await ensurePluginSchema(env);
  const at = now();
  // One batch round trip for the idle sweep: expire Anki reservations,
  // then read due deliveries. (An UPDATE inside a CTE is Postgres syntax;
  // SQLite/D1 rejects it, which silently killed this sweep in cron.)
  const [, rows] = await env.DB.batch([
    env.DB.prepare(
      "UPDATE anki_export_reservations SET status = 'expired', payload_json = '{}' WHERE status = 'reserved' AND expires_at <= ?",
    ).bind(at),
    env.DB.prepare(
      `SELECT id FROM (
         SELECT id, next_at,
                ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY next_at ASC, created_at ASC, id ASC) AS rn
           FROM plugin_deliveries
          WHERE status IN ('pending', 'failed') AND next_at <= ?
       ) ORDER BY rn ASC, next_at ASC LIMIT ?`,
    ).bind(at, limit),
    // Settled deliveries are history, not state: without a prune the
    // outbox grows forever. 30 days keeps replay/debug value.
    env.DB.prepare(
      `DELETE FROM plugin_deliveries WHERE id IN (
         SELECT id FROM plugin_deliveries
          WHERE status IN ('delivered', 'dead') AND created_at < ?
          LIMIT 500)`,
    ).bind(at - 30 * 24 * 60 * 60 * 1000),
  ]) as [unknown, { results?: { id: string }[] }, unknown];
  // Bounded concurrency: deliverOne claims its row atomically, so workers
  // cannot double-deliver, and five dead receivers no longer serialise
  // their 10s timeouts across the whole sweep.
  const due = rows.results ?? [];
  let delivered = 0;
  let next = 0;
  const worker = async () => {
    while (next < due.length) {
      const row = due[next];
      next += 1;
      if (await deliverOne(env, row.id).catch(() => false)) delivered += 1;
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(DELIVERY_SWEEP_CONCURRENCY, due.length) }, worker),
  );
  return delivered;
}

/**
 * Queue one delivery under the per-user pending cap. The cap is decided
 * inside the insert, like the upload-slot claim: a COUNT read first would
 * let concurrent emits each see room and together overshoot, which is
 * exactly the burst (one action fanning out to ten hooks) the cap exists
 * for. Returns false when the cap refused the row — the delivery is
 * dropped, rows already queued still retry.
 */
export async function queuePluginDelivery(
  db: D1Database,
  delivery: {
    deliveryId: string;
    webhookId: string;
    installId: string;
    userId: string;
    pluginId: string;
    event: string;
    payloadJson: string;
    at: number;
  },
  maxPending: number = MAX_PENDING_DELIVERIES_PER_USER,
): Promise<boolean> {
  const inserted = await db.prepare(
    `INSERT INTO plugin_deliveries (id, webhook_id, install_id, user_id, plugin_id, event, payload_json, status, attempts, next_at, created_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?
      WHERE (SELECT COUNT(*) FROM plugin_deliveries
              WHERE user_id = ? AND status IN ('pending', 'failed')) < ?`,
  ).bind(
    delivery.deliveryId, delivery.webhookId, delivery.installId, delivery.userId,
    delivery.pluginId, delivery.event, delivery.payloadJson, delivery.at, delivery.at,
    delivery.userId, maxPending,
  ).run();
  return Number(inserted?.meta?.changes ?? 0) === 1;
}

/**
 * Emit one event to the student's enabled plugin webhooks. Payloads carry
 * ids and counts only — never paid content bodies; a consumer fetches
 * through the API inside its own permissions.
 */
export async function emitPluginEvent(
  env: Env,
  userId: string,
  event: PluginEvent,
  data: Record<string, unknown>,
  waitUntil?: (work: Promise<unknown>) => void,
  options?: { onlyPluginId?: string },
): Promise<number> {
  await ensurePluginSchema(env);
  const settings = pluginSettings();
  if (!settings.enabled || DECLARED_ONLY_EVENTS.includes(event)) return 0;
  // Filter in SQL, not after a LIMIT: an unfiltered LIMIT 100 let a
  // student's first hundred webhooks starve every later subscription
  // (including a scoped emit for one plugin). The cap is now the
  // student's whole possible set (100 installs x 10 webhooks),
  // ordered deterministically; manifest/consent checks stay in JS
  // because they need validation, not string matching.
  const binds: unknown[] = [userId, event];
  let scoped = "";
  if (options?.onlyPluginId) { scoped = " AND w.plugin_id = ?"; binds.push(options.onlyPluginId); }
  let revoked = "";
  if (settings.revoked.length) {
    revoked = ` AND w.plugin_id NOT IN (${settings.revoked.map(() => "?").join(", ")})`;
    binds.push(...settings.revoked);
  }
  const rows = await env.DB.prepare(
    `SELECT w.id AS webhook_id, w.install_id, w.plugin_id, w.events_json,
            i.manifest_json, i.permissions_json, i.source_id
       FROM plugin_webhooks w JOIN plugin_installs i ON i.id = w.install_id
      WHERE w.user_id = ? AND w.enabled = 1 AND i.enabled = 1 AND i.user_id = w.user_id
        AND EXISTS (SELECT 1 FROM json_each(w.events_json) WHERE value = ?)
        AND (i.source_id IN ('${OFFICIAL_PLUGIN_SOURCE_ID}', '${LOCAL_PLUGIN_SOURCE_ID}')
             OR EXISTS (SELECT 1 FROM plugin_sources src WHERE src.id = i.source_id AND src.user_id = i.user_id))
        ${scoped}${revoked}
      ORDER BY w.created_at ASC, w.id ASC LIMIT 1000`,
  ).bind(...binds).all<any>();
  let queued = 0;
  for (const row of rows.results ?? []) {
    const { manifest } = storedManifest({
      plugin_id: row.plugin_id, source_id: row.source_id, manifest_json: row.manifest_json,
    } as InstallRow);
    if (!manifest || !settings.allowedTrust.includes(manifest.trust)) continue;
    if (!manifest.contributes.webhookEvents.includes(event)) continue;
    if (!consentedPermissions(row).includes("webhooks.send")) continue;
    const deliveryId = id();
    const at = now();
    const inserted = await queuePluginDelivery(env.DB, {
      deliveryId,
      webhookId: row.webhook_id,
      installId: row.install_id,
      userId,
      pluginId: row.plugin_id,
      event,
      payloadJson: JSON.stringify(data),
      at,
    });
    if (!inserted) continue;
    queued += 1;
    const work = deliverOne(env, deliveryId).catch(() => false);
    if (waitUntil) waitUntil(work);
    else await work;
  }
  return queued;
}

/* ── Routes ──────────────────────────────────────────────────────────────── */

export async function handlePluginRoutes(ctx: PluginRouteCtx): Promise<Response | null> {
  const { request, env, session, url, origin, log } = ctx;
  const path = url.pathname;
  if (path !== "/v1/plugins" && !path.startsWith("/v1/plugins/")) return null;
  await ensurePluginSchema(env);
  const settings = pluginSettings();
  const userId = session.user.id;
  const body = async () => (await readJson(request).catch(bodyFallback(null))) as Record<string, unknown> | null;
  const refuseDisabled = () => json({ error: "Plugins are disabled on this instance", code: "plugins_disabled" }, 403, origin, log);

  // GET /v1/plugins — governance, sources, installs, extension registry.
  if (request.method === "GET" && path === "/v1/plugins") {
    await ensureDefaultInstalls(env, userId, settings);
    const [installs, sources] = await Promise.all([
      listInstalls(env, userId),
      env.DB.prepare("SELECT * FROM plugin_sources WHERE user_id = ? ORDER BY created_at DESC LIMIT 50")
        .bind(userId).all<SourceRow>(),
    ]);
    const sourceIds = new Set((sources.results ?? []).map((source) => source.id));
    const views = installs.map((row) => installView(
      row, settings, isRemoteSourceId(row.source_id) && !sourceIds.has(row.source_id),
    ));
    // Only actions the student consented to and a live surface can run:
    // context-menu and contextual-surface actions need their own
    // permission and toggle, and declared-only slots
    // (dashboard.widgets, navigation, admin.cohortTabs) are not
    // executable surfaces, so they are not advertised either. An
    // action referenced by a search item or dashboard card is live
    // through that surface whatever slot it declared.
    const actions = views
      .filter((view) => view.effectiveEnabled && view.manifest && view.permissions.includes("ui.action"))
      .flatMap((view) => {
        const referenced = new Set([
          ...(view.manifest!.contributes.searchItems ?? []).map((item) => item.actionId),
          ...(view.manifest!.contributes.dashboardCards ?? []).map((card) => card.actionId),
        ]);
        const contextual = Object.values(PLUGIN_ACTION_SURFACES);
        return view.manifest!.contributes.actions
          .filter((action) => referenced.has(action.id)
            || ["settings.sections", "floating.widgets"].includes(action.slot)
            // The official drawing host widget in notes.actions keeps
            // its own door (no ui.notesActions consent); generic notes
            // actions advertise only via the contextual check below.
            || (action.slot === "notes.actions" && action.kind === "widget")
            || (action.slot === "context.menu"
              && view.permissions.includes("ui.contextMenu") && view.surfaces.contextMenu)
            || contextual.some((surface) => action.slot === surface.slot
              && view.permissions.includes(surface.permission)
              && view.surfaces[surface.toggle]))
          .map((action) => ({ pluginId: view.pluginId, ...action }));
      });
    const pages = views
      .filter((view) => view.effectiveEnabled && view.permissions.includes("ui.page"))
      .flatMap((view) =>
        (view.manifest?.contributes.pages ?? []).map((page) => ({ pluginId: view.pluginId, ...page })),
      );
    // Declarative surfaces: only effective-enabled installs, only the
    // permission the student consented to, only surfaces they left on.
    const surfaceViews = views.filter((view) => view.effectiveEnabled && view.manifest);
    const searchItems = surfaceViews
      .filter((view) => view.permissions.includes("ui.search") && view.surfaces.search)
      .flatMap((view) => (view.manifest!.contributes.searchItems ?? [])
        .map((item) => ({ pluginId: view.pluginId, pluginName: view.manifest!.name, ...item })));
    const dashboardCards = surfaceViews
      .filter((view) => view.permissions.includes("ui.dashboard") && view.surfaces.dashboard)
      .flatMap((view) => (view.manifest!.contributes.dashboardCards ?? [])
        .map((card) => ({ pluginId: view.pluginId, pluginName: view.manifest!.name, ...card })));
    const navigationPages = surfaceViews
      .filter((view) => view.permissions.includes("ui.navigation") && view.permissions.includes("ui.page")
        && view.surfaces.navigation)
      .flatMap((view) => (view.manifest!.contributes.pages ?? [])
        .filter((page) => page.navigation)
        .map((page) => ({ pluginId: view.pluginId, pluginName: view.manifest!.name, pageId: page.id, label: page.label, description: page.description })))
      .slice(0, 3);
    const quizThemes = surfaceViews
      .filter((view) => view.permissions.includes("ui.quizTheme") && view.surfaces.quizTheme)
      .flatMap((view) => (view.manifest!.contributes.quizThemes ?? [])
        .map((theme) => ({ pluginId: view.pluginId, pluginName: view.manifest!.name, ...theme })));
    return json({
      ok: true,
      enabled: settings.enabled,
      allowedTrust: settings.allowedTrust,
      anki: effectiveAnkiLimits(settings, ctx.cohortId, ctx.semesterId),
      sources: [
        { id: OFFICIAL_PLUGIN_SOURCE_ID, url: OFFICIAL_PLUGIN_SOURCE_URL, name: "Osler official", official: true },
        ...(sources.results ?? []).map((source) => ({ id: source.id, url: source.url, name: source.name, official: false })),
      ],
      installs: views,
      actions,
      pages,
      searchItems,
      dashboardCards,
      navigationPages,
      quizThemes,
      extensionPoints: PLUGIN_SLOTS,
      permissions: PLUGIN_PERMISSIONS,
      events: PLUGIN_EVENTS,
    }, 200, origin, log);
  }

  // Sources: add (GitHub raw only) / remove. Hidden entirely when disabled:
  // the route refuses and the UI does not render the control.
  if (request.method === "POST" && path === "/v1/plugins/sources") {
    if (!settings.enabled) return refuseDisabled();
    const input = await body();
    const sourceUrl = typeof input?.url === "string" ? input.url.trim() : "";
    if (!isGithubRawUrl(sourceUrl)) {
      return json({ error: "Plugin sources must be GitHub raw JSON URLs", code: "invalid_source_url" }, 400, origin, log);
    }
    // Cap before any fetch: adding a source reads an index plus up to
    // 200 manifests, and sources had no per-student bound at all.
    // Re-adding a URL the student already has stays allowed (upsert).
    const existingSource = await env.DB.prepare(
      "SELECT id FROM plugin_sources WHERE user_id = ? AND url = ?",
    ).bind(userId, sourceUrl).first<{ id: string }>();
    if (!existingSource) {
      const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM plugin_sources WHERE user_id = ?")
        .bind(userId).first<{ n: number }>();
      if ((count?.n ?? 0) >= MAX_SOURCES_PER_USER) {
        return json({ error: "Too many plugin sources; remove one first", code: "source_limit" }, 429, origin, log);
      }
    }
    let catalog: CatalogResult;
    const sourceId = id();
    try {
      catalog = await externalCatalog({ id: sourceId, user_id: userId, url: sourceUrl, name: "", created_at: 0, updated_at: 0 });
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : "Could not read that source", code: "source_unreadable" }, 400, origin, log);
    }
    const name = typeof input?.name === "string" && input.name.trim()
      ? input.name.trim().slice(0, 120)
      : new URL(sourceUrl).pathname.split("/").filter(Boolean).slice(0, 2).join("/");
    const at = now();
    // Cap inside the INSERT as well as before the fetch: two concurrent
    // adds at 19 both passed the pre-check and both landed. Re-adding
    // an owned URL is an upsert, never a new slot.
    const inserted = await env.DB.prepare(
      `INSERT INTO plugin_sources (id, user_id, url, name, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?
        WHERE EXISTS (SELECT 1 FROM plugin_sources WHERE user_id = ? AND url = ?)
           OR (SELECT COUNT(*) FROM plugin_sources WHERE user_id = ?) < ${MAX_SOURCES_PER_USER}
       ON CONFLICT(user_id, url) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at
       RETURNING id`,
    ).bind(sourceId, userId, sourceUrl, name, at, at, userId, sourceUrl, userId).first<{ id: string }>();
    if (!inserted) {
      return json({ error: "Too many plugin sources; remove one first", code: "source_limit" }, 429, origin, log);
    }
    await auditLog(env, userId, "plugin_source_add", inserted?.id ?? sourceId, { url: sourceUrl, plugins: catalog.entries.length, errors: catalog.errors.length }, log);
    const plugins = catalog.entries.map((e) => ({ ...e, sourceId: inserted?.id ?? sourceId }));
    return json({ ok: true, source: { id: inserted?.id ?? sourceId, url: sourceUrl, name, official: false }, plugins, catalogErrors: catalog.errors }, 201, origin, log);
  }
  if (request.method === "DELETE" && path.startsWith("/v1/plugins/sources/")) {
    const sourceId = safeDecodePathSegment(path.slice("/v1/plugins/sources/".length));
    const source = await env.DB.prepare("SELECT url FROM plugin_sources WHERE id = ? AND user_id = ?")
      .bind(sourceId, userId).first<{ url: string }>();
    // Removing a source disables (does not delete) installs that came
    // from it: they can no longer update, and must not keep running on
    // trust in a source the student just removed. Data stays until
    // uninstall. Pending updates clear for EVERY install from the
    // source, enabled or not — a disabled install's parked update must
    // not become applyable after its source is gone — and delete +
    // disable + clear land as one batch, so a crash cannot leave an
    // enabled install pointing at a deleted source.
    const [deleted, disabled] = await env.DB.batch([
      env.DB.prepare("DELETE FROM plugin_sources WHERE id = ? AND user_id = ?").bind(sourceId, userId),
      env.DB.prepare(
        "UPDATE plugin_installs SET enabled = 0, pending_json = NULL, updated_at = ? WHERE source_id = ? AND user_id = ?",
      ).bind(now(), sourceId, userId),
    ]) as unknown as [{ meta: { changes?: number } }, { meta: { changes?: number } }];
    if (!deleted.meta.changes) return json({ error: "Not found" }, 404, origin, log);
    if (source) catalogCache.delete(source.url);
    await auditLog(env, userId, "plugin_source_remove", sourceId, { disabledInstalls: disabled.meta.changes ?? 0 }, log);
    return json({ ok: true, disabledInstalls: disabled.meta.changes ?? 0 }, 200, origin, log);
  }

  // Catalog for one source (official by default).
  if (request.method === "GET" && path === "/v1/plugins/catalog") {
    if (!settings.enabled) return refuseDisabled();
    const sourceId = url.searchParams.get("sourceId") || OFFICIAL_PLUGIN_SOURCE_ID;
    try {
      const catalog = await catalogForSource(env, userId, sourceId);
      return json({ ok: true, sourceId, plugins: catalog.entries, catalogErrors: catalog.errors }, 200, origin, log);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not read that source";
      return json({ error: message, code: message === "source_not_found" ? "source_not_found" : "source_unreadable" },
        message === "source_not_found" ? 404 : 400, origin, log);
    }
  }

  // Preview = the consent screen's data: manifest, permissions, domains, hash.
  if (request.method === "POST" && path === "/v1/plugins/preview") {
    if (!settings.enabled) return refuseDisabled();
    const input = await body();
    const sourceId = typeof input?.sourceId === "string" ? input.sourceId : OFFICIAL_PLUGIN_SOURCE_ID;
    const pluginId = typeof input?.pluginId === "string" ? input.pluginId : "";
    try {
      const catalog = await catalogForSource(env, userId, sourceId);
      const entry = catalog.entries.find((candidate) => candidate.pluginId === pluginId);
      if (!entry) return json({ error: "Not found", catalogErrors: catalog.errors }, 404, origin, log);
      const existing = await getInstall(env, userId, pluginId);
      const existingManifest = existing ? storedManifest(existing).manifest : null;
      return json({
        ok: true, ...entry,
        trustAllowed: settings.allowedTrust.includes(entry.manifest.trust),
        revoked: settings.revoked.includes(entry.pluginId),
        // What reinstalling over the current install would change, so
        // the consent card can collect confirmUpdate /
        // confirmProgressWrite before the install call, not after a
        // refusal.
        updateReasons: existing
          ? (existingManifest
              ? updateReasonsAgainst(existing, existingManifest, entry.manifest, entry.manifestHash,
                  sourceId === OFFICIAL_PLUGIN_SOURCE_ID)
              : ["same_version_changed"])
          : [],
        addedPermissions: existing
          ? permissionDiff(consentedPermissions(existing), entry.manifest.permissions) : [],
        requiresProgressWriteConfirm: entry.manifest.permissions.includes("progress.write")
          && !(existing && consentedPermissions(existing).includes("progress.write")),
        existingInstall: existing ? {
          sourceId: existing.source_id, sourceUrl: existing.source_url,
          version: existing.version, enabled: existing.enabled === 1,
          sameSource: existing.source_id === sourceId,
        } : null,
      }, 200, origin, log);
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : "Could not read that source", code: "source_unreadable" }, 400, origin, log);
    }
  }

  // Install: the accepted permissions and manifest hash must match the
  // preview the student consented to — no silent swap between consent and install.
  if (request.method === "POST" && path === "/v1/plugins/install") {
    if (!settings.enabled) return refuseDisabled();
    const input = await body();
    const sourceId = typeof input?.sourceId === "string" ? input.sourceId : OFFICIAL_PLUGIN_SOURCE_ID;
    const pluginId = typeof input?.pluginId === "string" ? input.pluginId : "";
    const accepted = Array.isArray(input?.acceptedPermissions) ? input.acceptedPermissions.filter((p): p is string => typeof p === "string") : [];
    let entry: CatalogEntry | undefined;
    try {
      entry = (await catalogForSource(env, userId, sourceId)).entries.find((candidate) => candidate.pluginId === pluginId);
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : "Could not read that source", code: "source_unreadable" }, 400, origin, log);
    }
    if (!entry) return json({ error: "Not found" }, 404, origin, log);
    if (settings.revoked.includes(entry.pluginId)) return json({ error: "This plugin has been revoked by the instance admin", code: "plugin_revoked" }, 403, origin, log);
    if (!settings.allowedTrust.includes(entry.manifest.trust)) {
      return json({ error: "This plugin's trust level is not allowed on this instance", code: "trust_not_allowed" }, 403, origin, log);
    }
    if (input?.manifestHash !== entry.manifestHash) {
      return json({ error: "The plugin changed since preview; review it again", code: "manifest_changed" }, 409, origin, log);
    }
    const missing = entry.manifest.permissions.filter((permission) => !accepted.includes(permission));
    if (missing.length) {
      return json({ error: "Every requested permission must be accepted", code: "permissions_not_accepted", missing }, 400, origin, log);
    }
    const source = sourceId === OFFICIAL_PLUGIN_SOURCE_ID
      ? null
      : await env.DB.prepare("SELECT * FROM plugin_sources WHERE id = ? AND user_id = ?").bind(sourceId, userId).first<SourceRow>();
    const at = now();
    const existing = await getInstall(env, userId, entry.pluginId);
    if (existing && existing.source_id !== sourceId && input?.confirmCarryover !== true) {
      return json({
        error: "This plugin is already installed from a different source. Reinstalling would carry its settings, secrets, data and webhooks to the new source and re-enable it; confirm that carry-over explicitly, or uninstall first.",
        code: "carryover_confirmation_required",
        existingSourceId: existing.source_id, existingSourceUrl: existing.source_url, existingVersion: existing.version,
      }, 409, origin, log);
    }
    // Writing progress is its own consent, never bundled into Install —
    // on every path that newly grants it (fresh install, reinstall
    // that adds it, source carry-over that adds it), not only local.
    if (entry.manifest.permissions.includes("progress.write")
      && !(existing && consentedPermissions(existing).includes("progress.write"))
      && input?.confirmProgressWrite !== true) {
      return json({ error: "Confirm the progress-write warning to install this plugin", code: "progress_write_confirmation_required" }, 400, origin, log);
    }
    // Reinstalling over an existing install is an update: a
    // security-relevant diff or downgrade needs the explicit update
    // confirmation, same as a parked pending update — reinstall must
    // not be the quiet path around check-update's parking.
    if (existing) {
      const existingManifest = storedManifest(existing).manifest;
      const reasons = existingManifest
        ? updateReasonsAgainst(existing, existingManifest, entry.manifest, entry.manifestHash,
            sourceId === OFFICIAL_PLUGIN_SOURCE_ID)
        : ["same_version_changed"];
      if (reasons.length && input?.confirmUpdate !== true) {
        return json({ error: "Review the update changes and confirm to update", code: "confirm_update_required", reasons }, 400, origin, log);
      }
    }
    const installId = existing?.id ?? id();
    // Cap inside the INSERT: installs past the list limit (200) were
    // invisible in Settings yet still effective. Reinstalling an
    // owned plugin is an update, never a new slot.
    const inserted = await env.DB.prepare(
      `INSERT INTO plugin_installs (id, user_id, plugin_id, source_id, source_url, version, manifest_json, manifest_hash, permissions_json, settings_json, enabled, pending_json, installed_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, ?, ?
        WHERE EXISTS (SELECT 1 FROM plugin_installs WHERE user_id = ? AND plugin_id = ?)
           OR (SELECT COUNT(*) FROM plugin_installs WHERE user_id = ?) < ${MAX_INSTALLS_PER_USER}
       ON CONFLICT(user_id, plugin_id) DO UPDATE SET source_id = excluded.source_id, source_url = excluded.source_url,
         version = excluded.version, manifest_json = excluded.manifest_json, manifest_hash = excluded.manifest_hash,
         permissions_json = excluded.permissions_json, enabled = 1, pending_json = NULL, updated_at = excluded.updated_at`,
    ).bind(
      installId, userId, entry.pluginId, sourceId, source?.url ?? OFFICIAL_PLUGIN_SOURCE_URL,
      entry.version, JSON.stringify(entry.manifest), entry.manifestHash,
      JSON.stringify(entry.manifest.permissions), existing?.settings_json ?? "{}", at, at,
      userId, entry.pluginId, userId,
    ).run();
    if (Number(inserted.meta?.changes ?? 0) === 0) {
      return json({ error: "Too many installed plugins; uninstall one first", code: "install_limit" }, 429, origin, log);
    }
    await auditLog(env, userId, existing ? "plugin_reinstall" : "plugin_install", entry.pluginId,
      { version: entry.version, sourceId, permissions: entry.manifest.permissions }, log);
    ctx.waitUntil(emitPluginEvent(env, userId, "plugin.installed", { pluginId: entry.pluginId, version: entry.version }, undefined, { onlyPluginId: entry.pluginId }));
    const row = await getInstall(env, userId, entry.pluginId);
    return json({ ok: true, install: row ? installView(row, settings) : null }, existing ? 200 : 201, origin, log);
  }


  // Local file install (drag-and-drop ZIP / manifest.json): the browser
  // extracts and lists the package, the Worker re-validates everything.
  // Only the manifest is installed — a declarative plugin has no code or
  // assets for Osler to host, and extra package files are never executed
  // or stored. Trust is forced to community, provenance is the file name,
  // and there is no auto-update: updating means dropping a newer file.
  const parseLocalPackage = async (input: Record<string, unknown> | null) => {
    const fileNameRaw = typeof input?.fileName === "string" ? input.fileName.trim() : "";
    const fileName = fileNameRaw.split(/[\\/]/).pop()?.slice(0, 200) ?? "";
    if (!fileName || !/\.(zip|json)$/i.test(fileName)) {
      return { error: "Choose a plugin .zip or manifest .json file", code: "invalid_local_file" as const };
    }
    const manifestJson = JSON.stringify(input?.manifest ?? null);
    if (new TextEncoder().encode(manifestJson).byteLength > MAX_LOCAL_MANIFEST_BYTES) {
      return { error: "That manifest is too large", code: "manifest_too_large" as const };
    }
    const verdict = validatePluginManifest(input?.manifest);
    if (!verdict.ok) {
      return { error: verdict.errors.join("; "), code: "invalid_manifest" as const, errors: verdict.errors };
    }
    const manifest = verdict.manifest;
    if (manifest.id.startsWith("osler.")) {
      return { error: "Local files cannot use the reserved osler. namespace", code: "reserved_plugin_id" as const };
    }
    manifest.trust = "community";
    return { fileName, manifest, manifestHash: await manifestHash(manifest) };
  };

  if (request.method === "POST" && path === "/v1/plugins/local/preview") {
    if (!settings.enabled) return refuseDisabled();
    const parsed = await parseLocalPackage(await body());
    if ("error" in parsed) return json({ error: parsed.error, code: parsed.code, errors: (parsed as any).errors }, 400, origin, log);
    const existing = await getInstall(env, userId, parsed.manifest.id);
    const existingManifest = existing ? storedManifest(existing).manifest : null;
    const reasons = existing && existingManifest
      ? pluginUpdateReasons(existingManifest, parsed.manifest, existing.manifest_hash, parsed.manifestHash)
      : [];
    return json({
      ok: true,
      pluginId: parsed.manifest.id,
      version: parsed.manifest.version,
      sourceId: LOCAL_PLUGIN_SOURCE_ID,
      sourceKind: "local",
      fileName: parsed.fileName,
      localFileName: parsed.fileName,
      trust: parsed.manifest.trust,
      manifest: parsed.manifest,
      manifestHash: parsed.manifestHash,
      trustAllowed: settings.allowedTrust.includes(parsed.manifest.trust),
      revoked: settings.revoked.includes(parsed.manifest.id),
      updateReasons: reasons,
      addedPermissions: existing
        ? permissionDiff(consentedPermissions(existing), parsed.manifest.permissions) : [],
      existingInstall: existing ? {
        sourceId: existing.source_id, sourceUrl: existing.source_url,
        version: existing.version, enabled: existing.enabled === 1,
        sameSource: existing.source_id === LOCAL_PLUGIN_SOURCE_ID,
      } : null,
    }, 200, origin, log);
  }

  if (request.method === "POST" && path === "/v1/plugins/local/install") {
    if (!settings.enabled) return refuseDisabled();
    const input = await body();
    const parsed = await parseLocalPackage(input);
    if ("error" in parsed) return json({ error: parsed.error, code: parsed.code, errors: (parsed as any).errors }, 400, origin, log);
    const { manifest } = parsed;
    if (settings.revoked.includes(manifest.id)) {
      return json({ error: "This plugin has been revoked by the instance admin", code: "plugin_revoked" }, 403, origin, log);
    }
    if (!settings.allowedTrust.includes(manifest.trust)) {
      return json({ error: "Community plugins are not allowed on this instance", code: "trust_not_allowed" }, 403, origin, log);
    }
    // Consent pins the exact normalized manifest previewed.
    if (input?.manifestHash !== parsed.manifestHash) {
      return json({ error: "The plugin changed since preview; review it again", code: "manifest_changed" }, 409, origin, log);
    }
    const accepted = Array.isArray(input?.acceptedPermissions)
      ? input.acceptedPermissions.filter((x): x is string => typeof x === "string") : [];
    const missing = manifest.permissions.filter((permission) => !accepted.includes(permission));
    if (missing.length) {
      return json({ error: "Every requested permission must be accepted", code: "permissions_not_accepted", missing }, 400, origin, log);
    }
    // Writing progress is its own consent, never bundled into Install.
    if (manifest.permissions.includes("progress.write") && input?.confirmProgressWrite !== true) {
      return json({ error: "Confirm the progress-write warning to install this plugin", code: "progress_write_confirmation_required" }, 400, origin, log);
    }
    const existing = await getInstall(env, userId, manifest.id);
    if (existing && input?.confirmCarryover !== true) {
      return json({
        error: "This plugin is already installed. Installing from this local file carries its settings, secrets, data and webhooks over to the file's manifest and re-enables it; confirm that carry-over explicitly, or uninstall first.",
        code: "carryover_confirmation_required",
        existingSourceId: existing.source_id, existingSourceUrl: existing.source_url, existingVersion: existing.version,
      }, 409, origin, log);
    }
    // A newer (or changed) local file is an update: any security-relevant
    // diff — added permissions, downgrade, same-version change included —
    // needs the explicit confirmation the consent card collected.
    if (existing) {
      const existingManifest = storedManifest(existing).manifest;
      const reasons = existingManifest
        ? pluginUpdateReasons(existingManifest, manifest, existing.manifest_hash, parsed.manifestHash) : ["same_version_changed"];
      if (reasons.length && input?.confirmUpdate !== true) {
        return json({ error: "Review the update changes and confirm to update", code: "confirm_update_required", reasons }, 400, origin, log);
      }
    }
    const at = now();
    const installId = existing?.id ?? id();
    const inserted = await env.DB.prepare(
      `INSERT INTO plugin_installs (id, user_id, plugin_id, source_id, source_url, version, manifest_json, manifest_hash, permissions_json, settings_json, enabled, pending_json, installed_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, ?, ?
        WHERE EXISTS (SELECT 1 FROM plugin_installs WHERE user_id = ? AND plugin_id = ?)
           OR (SELECT COUNT(*) FROM plugin_installs WHERE user_id = ?) < ${MAX_INSTALLS_PER_USER}
       ON CONFLICT(user_id, plugin_id) DO UPDATE SET source_id = excluded.source_id, source_url = excluded.source_url,
         version = excluded.version, manifest_json = excluded.manifest_json, manifest_hash = excluded.manifest_hash,
         permissions_json = excluded.permissions_json, enabled = 1, pending_json = NULL, updated_at = excluded.updated_at`,
    ).bind(
      installId, userId, manifest.id, LOCAL_PLUGIN_SOURCE_ID,
      `${LOCAL_SOURCE_PREFIX}${encodeURIComponent(parsed.fileName)}`,
      manifest.version, JSON.stringify(manifest), parsed.manifestHash,
      JSON.stringify(manifest.permissions), existing?.settings_json ?? "{}", at, at,
      userId, manifest.id, userId,
    ).run();
    if (Number(inserted.meta?.changes ?? 0) === 0) {
      return json({ error: "Too many installed plugins; uninstall one first", code: "install_limit" }, 429, origin, log);
    }
    await auditLog(env, userId, existing ? "plugin_local_update" : "plugin_local_install", manifest.id,
      { version: manifest.version, fileName: parsed.fileName, permissions: manifest.permissions }, log);
    ctx.waitUntil(emitPluginEvent(env, userId, existing ? "plugin.updated" : "plugin.installed",
      { pluginId: manifest.id, version: manifest.version }, undefined, { onlyPluginId: manifest.id }));
    const row = await getInstall(env, userId, manifest.id);
    return json({ ok: true, install: row ? installView(row, settings) : null }, existing ? 200 : 201, origin, log);
  }

  const installMatch = /^\/v1\/plugins\/([^/]+)(?:\/(.*))?$/.exec(path);
  if (!installMatch) return json({ error: "Not found" }, 404, origin, log);
  const pluginId = safeDecodePathSegment(installMatch[1]);
  const rest = installMatch[2] ?? "";
  const row = await getInstall(env, userId, pluginId);
  if (!row) return json({ error: "Not found" }, 404, origin, log);
  // A quarantined (corrupt stored) manifest must not 404 the routes
  // that let the student recover: uninstall, disable, reject-update,
  // surface toggles, data deletion and progress undo stay available;
  // everything that would run the plugin checks manifestError or the
  // effective-enabled view (which is false when quarantined).
  const { manifest: stored, error: manifestError } = storedManifest(row);
  const manifest = stored as PluginManifest;
  const sourceMissing = await installSourceMissing(env, row);
  const view = installView(row, settings, sourceMissing);
  const refuseCorrupt = () => json({
    error: "This plugin's stored manifest is invalid; uninstall it or reinstall it from its source",
    code: "manifest_corrupt", detail: manifestError,
  }, 409, origin, log);
  const refuseSourceMissing = () => json({
    error: "This plugin's source was removed; re-add the source and reinstall, or uninstall the plugin",
    code: "source_missing",
  }, 409, origin, log);

  // Uninstall deletes data/settings/webhooks — explicit confirmation required,
  // and it stays available while plugins are disabled (data must remain deletable).
  if (request.method === "DELETE" && rest === "") {
    const input = await body();
    if (input?.confirmDeleteData !== true) {
      return json({ error: "Uninstalling deletes this plugin's data permanently; confirm to continue", code: "confirm_delete_data" }, 400, origin, log);
    }
    if (pluginId === "osler.study-tracker") {
      // Tracker records sync as progress_documents kind 'tracker*'.
      const tracker = kindRowPredicate("tracker");
      await env.DB.prepare(`DELETE FROM progress_documents WHERE user_id = ? AND ${tracker.sql}`).bind(userId, ...tracker.binds).run().catch(() => undefined);
    }
    await env.DB.batch([
      env.DB.prepare("DELETE FROM plugin_deliveries WHERE install_id = ? AND user_id = ?").bind(row.id, userId),
      env.DB.prepare("DELETE FROM plugin_webhooks WHERE install_id = ? AND user_id = ?").bind(row.id, userId),
      env.DB.prepare("DELETE FROM plugin_data WHERE install_id = ? AND user_id = ?").bind(row.id, userId),
      env.DB.prepare("DELETE FROM plugin_progress_writes WHERE install_id = ? AND user_id = ?").bind(row.id, userId),
      ...(OFFICIAL_PLUGINS.some((m) => m.id === pluginId && m.defaultInstalled)
        ? [env.DB.prepare("UPDATE plugin_installs SET enabled = 0, settings_json = '{}', pending_json = NULL, updated_at = ? WHERE id = ? AND user_id = ?").bind(now(), row.id, userId)]
        : [env.DB.prepare("DELETE FROM plugin_installs WHERE id = ? AND user_id = ?").bind(row.id, userId)]),
      // Anki reservations hold full card payloads; uninstall must not
      // leave them downloadable. Counters/identities stay so an
      // uninstall/reinstall cannot reset the daily export limit.
      ...(pluginId === "osler.anki"
        ? [env.DB.prepare("DELETE FROM anki_export_reservations WHERE user_id = ?").bind(userId)]
        : []),
    ]);
    await auditLog(env, userId, "plugin_uninstall", pluginId, { version: row.version }, log);
    return json({ ok: true, deletedData: true }, 200, origin, log);
  }

  if (request.method === "PATCH" && rest === "") {
    const input = await body();
    if (typeof input?.enabled !== "boolean") return json({ error: "enabled must be true or false" }, 400, origin, log);
    if (input.enabled && !settings.enabled) return refuseDisabled();
    if (input.enabled && settings.revoked.includes(pluginId)) {
      return json({ error: "This plugin has been revoked by the instance admin", code: "plugin_revoked" }, 403, origin, log);
    }
    if (input.enabled && manifestError) return refuseCorrupt();
    if (input.enabled && sourceMissing) return refuseSourceMissing();
    await env.DB.prepare("UPDATE plugin_installs SET enabled = ?, updated_at = ? WHERE id = ? AND user_id = ?")
      .bind(input.enabled ? 1 : 0, now(), row.id, userId).run();
    await auditLog(env, userId, input.enabled ? "plugin_enable" : "plugin_disable", pluginId, null, log);
    ctx.waitUntil(emitPluginEvent(env, userId, input.enabled ? "plugin.enabled" : "plugin.disabled", { pluginId }, undefined, { onlyPluginId: pluginId }));
    const updated = await getInstall(env, userId, pluginId);
    return json({ ok: true, install: updated ? installView(updated, settings, sourceMissing) : null }, 200, origin, log);
  }

  // Update check: same-permission updates apply automatically; expanded
  // permissions park as a pending update until the student accepts the diff.
  if (request.method === "POST" && rest === "check-update") {
    if (!settings.enabled) return refuseDisabled();
    if (settings.revoked.includes(pluginId)) {
      return json({ error: "This plugin has been revoked by the instance admin", code: "plugin_revoked" }, 403, origin, log);
    }
    if (manifestError) return refuseCorrupt();
    if (sourceMissing) return refuseSourceMissing();
    if (row.source_id === LOCAL_PLUGIN_SOURCE_ID) {
      // No auto-update for local files, by design: drop a newer file.
      return json({ ok: true, updateAvailable: false, reason: "local_file" }, 200, origin, log);
    }
    let entry: CatalogEntry | undefined;
    try {
      entry = (await catalogForSource(env, userId, row.source_id)).entries.find((candidate) => candidate.pluginId === pluginId);
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : "Could not read that source", code: "source_unreadable" }, 400, origin, log);
    }
    if (!entry) return json({ ok: true, updateAvailable: false, reason: "not_in_source" }, 200, origin, log);
    if (!settings.allowedTrust.includes(entry.manifest.trust)) {
      return json({ error: "This plugin's trust level is not allowed on this instance", code: "trust_not_allowed" }, 403, origin, log);
    }
    if (entry.manifestHash === row.manifest_hash) return json({ ok: true, updateAvailable: false }, 200, origin, log);
    const addedPermissions = permissionDiff(consentedPermissions(row), entry.manifest.permissions);
    const reasons = updateReasonsAgainst(row, manifest, entry.manifest, entry.manifestHash,
      row.source_id === OFFICIAL_PLUGIN_SOURCE_ID);
    // A newly granted progress.write parks even when the manifest diff
    // alone would auto-apply (e.g. consent was narrower than the
    // installed manifest): its separate confirmation is collected on
    // apply-update, never skipped by an automatic update.
    if (addedPermissions.includes("progress.write") && !reasons.includes("added_permissions")) {
      reasons.push("added_permissions");
    }
    // Compare-and-swap on the installed manifest, like apply-update:
    // the reasons above were computed against this base, and a racing
    // reinstall/approved update must not be overwritten (auto-apply)
    // or have a stale-base pending parked over it by this stale check.
    if (reasons.length) {
      const parked = await env.DB.prepare("UPDATE plugin_installs SET pending_json = ?, updated_at = ? WHERE id = ? AND user_id = ? AND manifest_hash = ?")
        .bind(JSON.stringify({ manifest: entry.manifest, hash: entry.manifestHash, baseHash: row.manifest_hash, addedPermissions, reasons }), now(), row.id, userId, row.manifest_hash).run();
      if (Number(parked.meta?.changes ?? 0) === 0) {
        return json({ error: "The installed version changed; check for updates again", code: "pending_stale" }, 409, origin, log);
      }
      await auditLog(env, userId, "plugin_update_parked", pluginId, { version: entry.version, reasons }, log);
      return json({ ok: true, updateAvailable: true, applied: false, version: entry.version, addedPermissions, reasons, offlineChanged: reasons.includes("offline_mode") }, 200, origin, log);
    }
    const autoApplied = await env.DB.prepare(
      "UPDATE plugin_installs SET version = ?, manifest_json = ?, manifest_hash = ?, permissions_json = ?, pending_json = NULL, updated_at = ? WHERE id = ? AND user_id = ? AND manifest_hash = ?",
    ).bind(entry.version, JSON.stringify(entry.manifest), entry.manifestHash, JSON.stringify(entry.manifest.permissions), now(), row.id, userId, row.manifest_hash).run();
    if (Number(autoApplied.meta?.changes ?? 0) === 0) {
      return json({ error: "The installed version changed; check for updates again", code: "pending_stale" }, 409, origin, log);
    }
    await auditLog(env, userId, "plugin_update", pluginId, { version: entry.version, automatic: true }, log);
    ctx.waitUntil(emitPluginEvent(env, userId, "plugin.updated", { pluginId, version: entry.version }, undefined, { onlyPluginId: pluginId }));
    return json({ ok: true, updateAvailable: true, applied: true, version: entry.version }, 200, origin, log);
  }
  if (request.method === "POST" && rest === "apply-update") {
    if (!settings.enabled) return refuseDisabled();
    if (settings.revoked.includes(pluginId)) {
      return json({ error: "This plugin has been revoked by the instance admin", code: "plugin_revoked" }, 403, origin, log);
    }
    if (manifestError) return refuseCorrupt();
    if (sourceMissing) return refuseSourceMissing();
    if (!row.pending_json) return json({ error: "No pending update", code: "no_pending_update" }, 409, origin, log);
    // Revalidate the parked update against the install as it stands
    // now: manifest, base hash, added permissions and reasons are all
    // recomputed. A stale or corrupt pending row is cleared and
    // refused, never applied on stored trust.
    const { pending, error: pendingError, stale } = validatedPending(row, manifest);
    if (!pending) {
      // Clear only the row that failed validation, never a newer
      // pending a racing check parked in the meantime.
      await env.DB.prepare("UPDATE plugin_installs SET pending_json = NULL, updated_at = ? WHERE id = ? AND user_id = ? AND pending_json = ?")
        .bind(now(), row.id, userId, row.pending_json).run();
      await auditLog(env, userId, "plugin_update_pending_refused", pluginId, { stale, error: pendingError }, log);
      return json({
        error: stale
          ? "That pending update no longer matches the installed version; check for updates again"
          : "That pending update is invalid; check for updates again",
        code: stale ? "pending_stale" : "pending_corrupt", detail: pendingError,
      }, 409, origin, log);
    }
    const input = await body();
    const accepted = Array.isArray(input?.acceptedPermissions) ? input.acceptedPermissions.filter((p): p is string => typeof p === "string") : [];
    if (!settings.allowedTrust.includes(pending.manifest.trust)) {
      return json({ error: "This plugin's trust level is not allowed on this instance", code: "trust_not_allowed" }, 403, origin, log);
    }
    const missing = pending.addedPermissions.filter((permission) => !accepted.includes(permission));
    if (missing.length) {
      return json({ error: "Accept the new permissions to update", code: "permissions_not_accepted", missing }, 400, origin, log);
    }
    if (pending.addedPermissions.includes("progress.write") && input?.confirmProgressWrite !== true) {
      return json({ error: "Confirm the progress-write warning to update this plugin", code: "progress_write_confirmation_required" }, 400, origin, log);
    }
    if (pending.reasons.length > 0 && input?.confirmUpdate !== true) {
      return json({ error: "Review the update changes and confirm to update", code: "confirm_update_required", reasons: pending.reasons }, 400, origin, log);
    }
    // Apply only if the install is still the one the pending update was
    // validated against (no concurrent reinstall swapped the base).
    const applied = await env.DB.prepare(
      "UPDATE plugin_installs SET version = ?, manifest_json = ?, manifest_hash = ?, permissions_json = ?, pending_json = NULL, updated_at = ? WHERE id = ? AND user_id = ? AND manifest_hash = ?",
    ).bind(pending.manifest.version, JSON.stringify(pending.manifest), pending.hash,
      JSON.stringify(pending.manifest.permissions), now(), row.id, userId, row.manifest_hash).run();
    if (Number(applied.meta?.changes ?? 0) === 0) {
      return json({ error: "The installed version changed; review the update again", code: "pending_stale" }, 409, origin, log);
    }
    await auditLog(env, userId, "plugin_update", pluginId, { version: pending.manifest.version, automatic: false, addedPermissions: pending.addedPermissions }, log);
    ctx.waitUntil(emitPluginEvent(env, userId, "plugin.updated", { pluginId, version: pending.manifest.version }, undefined, { onlyPluginId: pluginId }));
    const updated = await getInstall(env, userId, pluginId);
    return json({ ok: true, install: updated ? installView(updated, settings, sourceMissing) : null }, 200, origin, log);
  }

  if (request.method === "POST" && rest === "reject-update") {
    if (!row.pending_json) return json({ error: "No pending update", code: "no_pending_update" }, 409, origin, log);
    // Only clear the pending update that was read: a racing check may
    // have parked a newer one the student has not seen or rejected.
    const rejected = await env.DB.prepare("UPDATE plugin_installs SET pending_json = NULL, updated_at = ? WHERE id = ? AND user_id = ? AND pending_json = ?")
      .bind(now(), row.id, userId, row.pending_json).run();
    if (Number(rejected.meta?.changes ?? 0) === 0) {
      return json({ error: "The pending update changed; review it again", code: "pending_stale" }, 409, origin, log);
    }
    await auditLog(env, userId, "plugin_update_rejected", pluginId, { keptVersion: row.version }, log);
    const updated = await getInstall(env, userId, pluginId);
    return json({ ok: true, install: updated ? installView(updated, settings, sourceMissing) : null }, 200, origin, log);
  }


  // Per-surface toggles from the plugin settings modal. Turning a surface
  // off hides it everywhere without uninstalling or losing data.
  if (request.method === "PATCH" && rest === "surfaces") {
    const input = await body();
    const stored = parseJson<Record<string, unknown>>(row.settings_json, {});
    const next = { ...surfaceToggles(row.settings_json) };
    for (const key of ["search", "contextMenu", "dashboard", "navigation", "quizTheme",
      "questionActions", "flashcardActions", "lessonToolbar", "commandPalette", "notesActions", "videoToolbar", "planActions"] as const) {
      if (input?.[key] !== undefined) {
        if (typeof input[key] !== "boolean") return json({ error: `${key} must be true or false` }, 400, origin, log);
        next[key] = input[key] as boolean;
      }
    }
    stored.__surfaces = next;
    await env.DB.prepare("UPDATE plugin_installs SET settings_json = ?, updated_at = ? WHERE id = ? AND user_id = ?")
      .bind(JSON.stringify(stored), now(), row.id, userId).run();
    await auditLog(env, userId, "plugin_surfaces_save", pluginId, { surfaces: next }, log);
    const updated = await getInstall(env, userId, pluginId);
    return json({ ok: true, install: updated ? installView(updated, settings, sourceMissing) : null }, 200, origin, log);
  }

  /* ── Student progress (progress.read / progress.write, separate) ───────
   * QBank question records only: no content bodies, no paid drain, no
   * other kinds (notes/settings/sessions never leave through here).
   * Scoped to the session's cohort/semester; legacy unscoped records
   * count as the student's own (same rule as the client reader). Writes
   * are capped, audited, and undoable from a previous-value snapshot. */
  const progressScope = () => ({ cohortId: ctx.cohortId, semesterId: ctx.semesterId });
  const recordInScope = (record: any): boolean => {
    if (!record || typeof record !== "object") return false;
    if (record.deletedAt) return false;
    const { cohortId, semesterId } = progressScope();
    // A scoped record matches only its own scope: a null session
    // cohort/semester must not read as "every scope" (it used to match
    // all scoped records). Only genuinely unscoped legacy records —
    // no cohort and no semester on the record — count everywhere.
    if (record.cohortId && record.cohortId !== cohortId) return false;
    if (record.semesterId && record.semesterId !== semesterId) return false;
    return true;
  };
  const progressKeyFor = (uid: string, qid: string): string => {
    const { cohortId, semesterId } = progressScope();
    return cohortId ? `scope:${cohortId}|${semesterId ?? "-"}|${uid}:${qid}` : `${uid}:${qid}`;
  };
  const readProgressDoc = async (): Promise<{ records: Record<string, any>; updatedAt: number }> => {
    const doc = await getDocument(env, session.user, "qbank");
    return { records: doc.records ?? {}, updatedAt: doc.updatedAt ?? 0 };
  };
  const readProgressRecords = async (): Promise<Record<string, any>> =>
    (await readProgressDoc()).records;
  // Sync OCC: re-read and retry a bounded number of times on conflict, so
  // a concurrent student sync never surfaces as a plugin failure.
  const pushProgress = async (build: (doc: { records: Record<string, any>; updatedAt: number }) => Record<string, any>) => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const doc = await readProgressDoc();
      try {
        await applySyncPush(env, session.user, { qbank: { records: build(doc) } },
          { waitUntil: ctx.waitUntil, sinceByKind: { qbank: doc.updatedAt } });
        return doc;
      } catch (error: any) {
        if (error?.status !== 409 && !/Conflict/.test(String(error?.message ?? ""))) throw error;
        if (attempt === 2) {
          throw Object.assign(new Error(
            `Progress write conflict after retries (since=${doc.updatedAt}): ${JSON.stringify(error?.body ?? error?.message)}`,
          ), { code: "progress_conflict" });
        }
      }
    }
    throw new Error("progress write conflict");
  };

  if (request.method === "GET" && rest === "progress") {
    if (!view.effectiveEnabled || !consentedPermissions(row).includes("progress.read")) {
      return json({ error: "Not found" }, 404, origin, log);
    }
    // Aggregate-first: records leave only when explicitly requested, capped.
    const wantRecords = url.searchParams.get("records") === "1";
    const limit = wantRecords
      ? Math.min(50, Math.max(1, Number(url.searchParams.get("limit")) || 50)) : 0;
    const records = Object.values(await readProgressRecords())
      .filter(recordInScope)
      .sort((a: any, b: any) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0));
    const summary = {
      attempted: records.length,
      correct: records.filter((r: any) => r.correct === true).length,
      flagged: records.filter((r: any) => r.flagged === true).length,
    };
    return json({
      ok: true, summary,
      ...(wantRecords ? { records: records.slice(0, limit).map((r: any) => ({
        uid: String(r.uid ?? ""), qid: String(r.qid ?? ""),
        correct: r.correct === true, flagged: r.flagged === true,
        ...(typeof r.selected === "number" ? { selected: r.selected } : {}),
        attempts: Number(r.attempts) || 1,
        timestamp: Number(r.timestamp) || 0,
      })) } : {}),
    }, 200, origin, log);
  }

  type ProgressOp = {
    op: "setFlagged" | "setDismissed" | "recordReview";
    uid: string; qid: string; value?: boolean;
  };
  // Semantic host operations only. A plugin can never assert correctness,
  // attempts, timestamps, deletions, resets or exam results: the host
  // stamps time, keeps counters, and refuses exam records.
  const writeProgress = async (ops: ProgressOp[]): Promise<{ written: number; writeId: string }> => {
    let previous: Record<string, unknown> = {};
    let writtenRecords: Record<string, unknown> = {};
    await pushProgress(({ records: current }) => {
      const at = now();
      previous = {};
      const next: Record<string, any> = {};
      for (const op of ops) {
        const key = progressKeyFor(op.uid, op.qid);
        // Accumulate onto this batch's own earlier write to the same
        // record (flag + review in one batch both land); the snapshot
        // keeps the state from before the batch, once.
        const before = next[key]
          ?? (current[key] && recordInScope(current[key]) ? current[key] : null);
        if ((before && (before.examId || before.exam === true)) || op.uid.startsWith("exam:")) {
          throw Object.assign(new Error("Plugin progress writes never touch exam records"),
            { code: "exam_progress_forbidden" });
        }
        if (!(key in previous)) previous[key] = before;
        const { cohortId, semesterId } = progressScope();
        next[key] = {
          ...(before ?? { uid: op.uid, qid: op.qid, correct: false, flagged: false, engine: "quiz", timestamp: at }),
          ...(cohortId ? { cohortId, semesterId: semesterId ?? null } : {}),
          ...(op.op === "setFlagged" ? { flagged: op.value === true } : {}),
          ...(op.op === "setDismissed" ? { dismissed: op.value === true } : {}),
          ...(op.op === "recordReview" ? { reviewedAt: at } : {}),
          // Merge rank only; correctness/attempts are the host's facts.
          timestamp: Math.max(at, Number(before?.timestamp) || 0),
        };
        delete next[key].deletedAt;
      }
      writtenRecords = next;
      return next;
    });
    const writeId = id();
    const at = now();
    // The snapshot carries both sides: what was there before, and what
    // this write put there. Undo restores a key only while the current
    // record still equals the written one, so newer student progress
    // is never clobbered by an old plugin write's undo.
    await env.DB.prepare(
      "INSERT INTO plugin_progress_writes (id, install_id, user_id, plugin_id, previous_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind(writeId, row.id, userId, pluginId,
      JSON.stringify({ previous, written: writtenRecords }), at).run();
    await env.DB.prepare(
      `DELETE FROM plugin_progress_writes WHERE install_id = ? AND user_id = ? AND id NOT IN (
         SELECT id FROM plugin_progress_writes WHERE install_id = ? AND user_id = ?
          ORDER BY created_at DESC, rowid DESC LIMIT 20)`,
    ).bind(row.id, userId, row.id, userId).run();
    return { written: ops.length, writeId };
  };

  if (request.method === "POST" && rest === "progress/write") {
    if (!view.effectiveEnabled || !consentedPermissions(row).includes("progress.write")) {
      return json({ error: "Not found" }, 404, origin, log);
    }
    if (!rateLimitUser(userId, "plugin:data")) {
      return json({ error: "Too many progress writes", code: "progress_rate_limited" }, 429, origin, log);
    }
    const input = await body();
    // Student-confirmed: the host UI collected an explicit confirmation.
    if (input?.confirm !== true) {
      return json({ error: "Progress writes need the student's explicit confirmation", code: "confirm_required" }, 400, origin, log);
    }
    const raw = Array.isArray(input?.ops) ? input.ops : [];
    if (!raw.length || raw.length > MAX_PROGRESS_BATCH) {
      return json({ error: `ops must list 1-${MAX_PROGRESS_BATCH} entries`, code: "invalid_progress_batch" }, 400, origin, log);
    }
    const ops: ProgressOp[] = [];
    for (const entry of raw) {
      const op = entry && typeof entry === "object" ? entry.op : "";
      const uid = entry && typeof entry === "object" && typeof entry.uid === "string" ? entry.uid.trim() : "";
      const qid = entry && typeof entry === "object" && typeof entry.qid === "string" ? entry.qid.trim() : "";
      if (!["setFlagged", "setDismissed", "recordReview"].includes(op)) {
        return json({ error: "op must be setFlagged, setDismissed or recordReview", code: "invalid_progress_op" }, 400, origin, log);
      }
      if (!/^[\w.:/-]{1,256}$/.test(uid) || !/^[\w.:/-]{1,256}$/.test(qid)) {
        return json({ error: "Each op needs a valid uid and qid", code: "invalid_progress_record" }, 400, origin, log);
      }
      if (op !== "recordReview" && typeof entry.value !== "boolean") {
        return json({ error: `${op} needs a boolean value`, code: "invalid_progress_record" }, 400, origin, log);
      }
      // Anything else in the entry (correct/attempts/timestamp/…) is
      // refused, not ignored: the plugin must not believe it asserted it.
      const extra = Object.keys(entry).filter((k) => !["op", "uid", "qid", "value"].includes(k));
      if (extra.length) {
        return json({ error: `Progress ops cannot set ${extra.join(", ")}`, code: "invalid_progress_op" }, 400, origin, log);
      }
      ops.push({ op, uid, qid, value: entry.value });
    }
    // Exact duplicates in one batch are one write, counted once.
    const deduped = [...new Map(ops.map((op) => [
      `${op.op}\u0000${op.uid}\u0000${op.qid}\u0000${String(op.value)}`, op,
    ])).values()];
    try {
      const result = await writeProgress(deduped);
      await auditLog(env, userId, "plugin_progress_write", pluginId,
        { written: result.written, writeId: result.writeId, ops: deduped.map((o) => o.op) }, log);
      return json({ ok: true, ...result }, 200, origin, log);
    } catch (error: any) {
      if (error?.code === "exam_progress_forbidden") {
        return json({ error: error.message, code: error.code }, 403, origin, log);
      }
      throw error;
    }
  }

  if (request.method === "POST" && rest === "progress/undo") {
    if (!consentedPermissions(row).includes("progress.write")) {
      return json({ error: "Not found" }, 404, origin, log);
    }
    const snapshot = await env.DB.prepare(
      "SELECT * FROM plugin_progress_writes WHERE install_id = ? AND user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
    ).bind(row.id, userId).first<any>();
    if (!snapshot) return json({ error: "Nothing to undo", code: "nothing_to_undo" }, 409, origin, log);
    // Snapshot shapes: current {previous, written}; legacy a bare
    // previous map (no written side — restored as before, since there
    // is nothing to compare against). Anything else is corrupt and
    // errors: reporting "restored 0" success for a snapshot that could
    // not be read would silently drop the student's undo.
    const parsedSnapshot = parseJson<any>(snapshot.previous_json, null);
    const isRecordMap = (value: unknown): value is Record<string, any> =>
      !!value && typeof value === "object" && !Array.isArray(value)
      && Object.values(value as Record<string, unknown>)
        .every((entry) => entry === null || (typeof entry === "object" && !Array.isArray(entry)));
    let previous: Record<string, any> | null = null;
    let written: Record<string, any> | null = null;
    if (isRecordMap(parsedSnapshot) && isRecordMap(parsedSnapshot.previous)
      && isRecordMap(parsedSnapshot.written)) {
      previous = parsedSnapshot.previous;
      written = parsedSnapshot.written;
    } else if (isRecordMap(parsedSnapshot)
      && !("previous" in parsedSnapshot) && !("written" in parsedSnapshot)) {
      previous = parsedSnapshot;
    }
    if (!previous || !Object.keys(previous).length
      || (written && Object.keys(written).some((key) => !(key in previous!)))) {
      return json({ error: "The undo snapshot is unreadable", code: "progress_undo_corrupt" }, 409, origin, log);
    }
    const sameRecord = (a: any, b: any): boolean => {
      // Timestamp is merge rank, not content: an undo/restore cycle
      // restamps it, and that alone must not read as newer progress.
      const strip = (record: any) => {
        if (!record || typeof record !== "object") return record;
        const { timestamp: _timestamp, ...rest } = record;
        return rest;
      };
      const stable = (value: unknown): string => {
        if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
        if (value && typeof value === "object") {
          return `{${Object.keys(value as Record<string, unknown>).sort()
            .map((k) => `${JSON.stringify(k)}:${stable((value as Record<string, unknown>)[k])}`).join(",")}}`;
        }
        return JSON.stringify(value) ?? "null";
      };
      return stable(strip(a)) === stable(strip(b));
    };
    const tombstoneFor = (key: string, at: number): Record<string, any> => {
      // uid/qid come from the written record when there is one; legacy
      // keys parse as scope:<cohort>|<semester>|<uid>:<qid> or
      // <uid>:<qid> (split at the last colon — uids may contain some).
      const fromWritten = written?.[key];
      let uid = typeof fromWritten?.uid === "string" ? fromWritten.uid : "";
      let qid = typeof fromWritten?.qid === "string" ? fromWritten.qid : "";
      let cohortId: string | undefined;
      let semesterId: string | null | undefined;
      if (fromWritten?.cohortId) {
        cohortId = String(fromWritten.cohortId);
        semesterId = fromWritten.semesterId ?? null;
      }
      if (!uid || !qid) {
        let restKey = key;
        if (restKey.startsWith("scope:")) {
          const parts = restKey.slice("scope:".length).split("|");
          cohortId = parts[0] || undefined;
          semesterId = !parts[1] || parts[1] === "-" ? null : parts[1];
          restKey = parts.slice(2).join("|");
        }
        const splitAt = restKey.lastIndexOf(":");
        uid = splitAt >= 0 ? restKey.slice(0, splitAt) : restKey;
        qid = splitAt >= 0 ? restKey.slice(splitAt + 1) : "";
      }
      return {
        uid, qid, correct: false, flagged: false, timestamp: at, deletedAt: at,
        ...(cohortId ? { cohortId, semesterId: semesterId ?? null } : {}),
      };
    };
    let restoredCount = 0;
    let skippedCount = 0;
    await pushProgress(({ records: current }) => {
      const at = now();
      const restored: Record<string, any> = {};
      restoredCount = 0;
      skippedCount = 0;
      for (const [key, before] of Object.entries(previous!)) {
        // Only restore a key whose current record is still exactly
        // what this plugin write put there. Anything else is newer
        // student (or another plugin's) progress: skip it, count it,
        // never clobber it.
        if (written && !sameRecord(current[key] ?? null, written[key] ?? null)) {
          skippedCount += 1;
          continue;
        }
        restored[key] = before ? { ...before, timestamp: at } : tombstoneFor(key, at);
        restoredCount += 1;
      }
      return restored;
    });
    await env.DB.prepare("DELETE FROM plugin_progress_writes WHERE id = ? AND user_id = ?")
      .bind(snapshot.id, userId).run();
    await auditLog(env, userId, "plugin_progress_undo", pluginId,
      { writeId: snapshot.id, restored: restoredCount, skipped: skippedCount }, log);
    return json({ ok: true, restored: restoredCount, skipped: skippedCount }, 200, origin, log);
  }

  // Settings values (secret fields encrypted, never returned).
  if (request.method === "PUT" && rest === "settings") {
    if (!consentedPermissions(row).includes("plugin.settings")) return json({ error: "Not found" }, 404, origin, log);
    if (manifestError) return refuseCorrupt();
    if (sourceMissing) return refuseSourceMissing();
    if (!settings.enabled || settings.revoked.includes(pluginId) || !settings.allowedTrust.includes(manifest.trust)) return refuseDisabled();
    const input = await body();
    const values = input?.values && typeof input.values === "object" && !Array.isArray(input.values)
      ? (input.values as Record<string, unknown>)
      : null;
    if (!values) return json({ error: "values must be an object" }, 400, origin, log);
    const stored = parseJson<Record<string, unknown>>(row.settings_json, {});
    for (const field of manifest.contributes.settings) {
      if (!(field.key in values)) continue;
      const value = values[field.key];
      if (value === null) { delete stored[field.key]; continue; }
      if (field.type === "boolean" && typeof value !== "boolean") return json({ error: `${field.key} must be true or false` }, 400, origin, log);
      if (field.type === "number" && (typeof value !== "number" || !Number.isFinite(value))) return json({ error: `${field.key} must be a number` }, 400, origin, log);
      if (field.type === "number" && typeof value === "number" &&
          ((field.min !== undefined && value < field.min) || (field.max !== undefined && value > field.max))) {
        return json({ error: `${field.key} must be between ${field.min ?? "-∞"} and ${field.max ?? "∞"}` }, 400, origin, log);
      }
      if (field.type === "number" && typeof value === "number" &&
          field.step !== undefined && field.step > 0 && !stepAligned(value, field.min, field.step)) {
        return json({ error: `${field.key} must align to step ${field.step}` }, 400, origin, log);
      }
      if ((field.type === "text" || field.type === "secret" || field.type === "select") && typeof value !== "string") {
        return json({ error: `${field.key} must be a string` }, 400, origin, log);
      }
      if (field.type === "select" && !(field.options ?? []).some((option) => option.value === value)) {
        return json({ error: `${field.key} must be one of its options` }, 400, origin, log);
      }
      if (typeof value === "string" && value.length > 4096) return json({ error: `${field.key} is too long` }, 400, origin, log);
      if (field.type === "secret" && !value) {
        // Clearing a secret deletes it: an empty string stored
        // plaintext read as "set" nowhere but lingered in the row.
        delete stored[field.key];
      } else {
        stored[field.key] = field.type === "secret"
          ? await encryptPluginField(String(value), env, "plugin-setting")
          : value;
      }
    }
    // Staged key migration: secret fields this save did not touch
    // re-encrypt under the current write key when they still sit
    // under the legacy one. Undecryptable values are left exactly
    // as stored — never destroyed by a migration attempt.
    for (const field of manifest.contributes.settings) {
      if (field.type !== "secret" || field.key in values) continue;
      const current = stored[field.key];
      if (typeof current !== "string" || !current) continue;
      const read = await decryptPluginFieldDetailed(current, env, "plugin-setting");
      if (read.value && read.needsUpgrade) {
        stored[field.key] = await encryptPluginField(read.value, env, "plugin-setting");
      }
    }
    if (new TextEncoder().encode(JSON.stringify(stored)).byteLength > 32 * 1024) {
      return json({ error: "Plugin settings are too large in total (32 KiB max)", code: "settings_too_large" }, 413, origin, log);
    }
    await env.DB.prepare("UPDATE plugin_installs SET settings_json = ?, updated_at = ? WHERE id = ? AND user_id = ?")
      .bind(JSON.stringify(stored), now(), row.id, userId).run();
    // Keys only: values (and especially secrets) never enter the audit log.
    await auditLog(env, userId, "plugin_settings_save", pluginId,
      { keys: manifest.contributes.settings.filter((f) => f.key in values).map((f) => f.key) }, log);
    const updated = await getInstall(env, userId, pluginId);
    return json({ ok: true, install: updated ? installView(updated, settings, sourceMissing) : null }, 200, origin, log);
  }

  // Plugin data KV, quota-bound by the manifest.
  const dataMatch = /^data\/(.+)$/.exec(rest);
  if (dataMatch) {
    if (!consentedPermissions(row).includes("plugin.data")) return json({ error: "Not found" }, 404, origin, log);
    const key = safeDecodePathSegment(dataMatch[1]);
    if (!key || key.length > 256) return json({ error: "Invalid data key" }, 400, origin, log);
    if (request.method === "GET") {
      // Kill-switch: a disabled/revoked/quarantined plugin's data is
      // not readable. DELETE below stays open so the student can
      // always erase it.
      if (!view.effectiveEnabled) return refuseDisabled();
      const found = await env.DB.prepare("SELECT value_json FROM plugin_data WHERE install_id = ? AND user_id = ? AND key = ?")
        .bind(row.id, userId, key).first<{ value_json: string }>();
      if (!found) return json({ error: "Not found" }, 404, origin, log);
      return json({ ok: true, key, value: parseJson(found.value_json, null) }, 200, origin, log);
    }
    if (request.method === "DELETE") {
      await env.DB.prepare("DELETE FROM plugin_data WHERE install_id = ? AND user_id = ? AND key = ?")
        .bind(row.id, userId, key).run();
      return json({ ok: true }, 200, origin, log);
    }
    if (request.method === "PUT") {
      if (!view.effectiveEnabled) return refuseDisabled();
      if (!rateLimitUser(userId, "plugin:data")) {
        return json({ error: "Too many plugin data writes", code: "plugin_data_rate_limited" }, 429, origin, log);
      }
      const input = await body();
      if (!input || !("value" in input)) return json({ error: "value is required" }, 400, origin, log);
      const valueJson = JSON.stringify(input.value);
      const bytes = new TextEncoder().encode(valueJson).byteLength;
      if (bytes > MAX_DATA_VALUE_BYTES) return json({ error: "Value is too large", code: "data_value_too_large" }, 413, origin, log);
      // Quota check inside the INSERT: concurrent PUTs to different
      // keys each saw the pre-write usage and both landed, busting
      // the manifest quota. One statement cannot race itself.
      const written = await env.DB.prepare(
        `INSERT INTO plugin_data (install_id, user_id, key, value_json, bytes, updated_at)
         SELECT ?, ?, ?, ?, ?, ?
          WHERE (SELECT COALESCE(SUM(bytes), 0) FROM plugin_data
                  WHERE install_id = ? AND user_id = ? AND key <> ?) + ? <= ?
            AND (EXISTS (SELECT 1 FROM plugin_data WHERE install_id = ? AND user_id = ? AND key = ?)
              OR (SELECT COUNT(*) FROM plugin_data WHERE install_id = ? AND user_id = ?) < ${MAX_DATA_KEYS_PER_INSTALL})
         ON CONFLICT(install_id, key) DO UPDATE SET value_json = excluded.value_json, bytes = excluded.bytes, updated_at = excluded.updated_at`,
      ).bind(row.id, userId, key, valueJson, bytes, now(),
        row.id, userId, key, bytes, manifest.storageQuotaBytes,
        row.id, userId, key, row.id, userId).run();
      if (Number(written.meta?.changes ?? 0) === 0) {
        // Byte quota alone allowed unbounded tiny rows; name which
        // bound refused so the plugin can prune the right thing.
        const keys = await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM plugin_data WHERE install_id = ? AND user_id = ? AND key <> ?",
        ).bind(row.id, userId, key).first<{ n: number }>();
        if ((keys?.n ?? 0) >= MAX_DATA_KEYS_PER_INSTALL) {
          return json({ error: "Plugin data key limit reached", code: "plugin_key_limit", maxKeys: MAX_DATA_KEYS_PER_INSTALL }, 413, origin, log);
        }
        return json({ error: "Plugin storage quota exceeded", code: "plugin_quota_exceeded", quotaBytes: manifest.storageQuotaBytes }, 413, origin, log);
      }
      return json({ ok: true, key, bytes }, 200, origin, log);
    }
  }

  // Declarative custom page.
  const pageMatch = /^pages\/([^/]+)$/.exec(rest);
  if (request.method === "GET" && pageMatch) {
    if (!view.effectiveEnabled || !consentedPermissions(row).includes("ui.page")) {
      return json({ error: "Not found" }, 404, origin, log);
    }
    const page = manifest.contributes.pages.find((candidate) => candidate.id === safeDecodePathSegment(pageMatch[1]));
    if (!page) return json({ error: "Not found" }, 404, origin, log);
    return json({ ok: true, pluginId, page }, 200, origin, log);
  }

  // Invoke a declarative action. Destructive actions need the human's
  // explicit confirmation in the UI; the plugin/agent cannot self-confirm.
  const actionMatch = /^actions\/([^/]+)$/.exec(rest);
  if (request.method === "POST" && actionMatch) {
    if (!view.effectiveEnabled || !consentedPermissions(row).includes("ui.action")) {
      return json({ error: "Not found" }, 404, origin, log);
    }
    const action = manifest.contributes.actions.find((candidate) => candidate.id === safeDecodePathSegment(actionMatch[1]));
    if (!action) return json({ error: "Not found" }, 404, origin, log);
    const input = await body();
    // Destructive and progress-writing actions need the human's
    // explicit confirmation in the UI, in addition to any context;
    // the plugin/agent cannot self-confirm.
    if ((action.destructive || action.kind === "progress") && input?.confirm !== true) {
      return json({ error: "This action needs explicit confirmation", code: "confirm_required" }, 400, origin, log);
    }
    const context = input?.context && typeof input.context === "object" && !Array.isArray(input.context)
      ? (input.context as Record<string, unknown>)
      : {};
    // Central surface authorization: the surface the student invoked
    // from must be consented, left on, and actually be a surface this
    // action lives on. Search/dashboard actions are bound by the
    // search item / dashboard card that references them; context-menu
    // and contextual actions by their slot (PLUGIN_ACTION_SURFACES);
    // an omitted surface means the Settings card, so only
    // settings.sections actions (and official host widgets, which
    // open host UI) may run that way. Declared-only slots
    // (dashboard.widgets, navigation, admin.cohortTabs) have no live
    // surface and never execute through this API. The restricted
    // (timed/official exam) gate is client-side — the host never
    // renders these surfaces there — and progress writes additionally
    // refuse exam records below; there is no server-side active-exam
    // signal yet (documented residual).
    const surface = typeof context.surface === "string" ? context.surface : "";
    const consented = consentedPermissions(row);
    const toggles = surfaceToggles(row.settings_json);
    const isOfficialWidget = action.kind === "widget"
      && row.source_id === OFFICIAL_PLUGIN_SOURCE_ID
      && pluginId.startsWith("osler.")
      && !!action.target && Object.hasOwn(HOST_WIDGET_SLOTS, action.target)
      && (HOST_WIDGET_SLOTS[action.target as HostWidgetTarget] as readonly string[]).includes(action.slot);
    const contextual = Object.hasOwn(PLUGIN_ACTION_SURFACES, surface)
      ? PLUGIN_ACTION_SURFACES[surface as keyof typeof PLUGIN_ACTION_SURFACES]
      : null;
    let surfaceAllowed = false;
    if (surface === "search") {
      surfaceAllowed = consented.includes("ui.search") && toggles.search
        && (manifest.contributes.searchItems ?? []).some((item) => item.actionId === action.id);
    } else if (surface === "dashboard") {
      surfaceAllowed = consented.includes("ui.dashboard") && toggles.dashboard
        && (manifest.contributes.dashboardCards ?? []).some((card) => card.actionId === action.id);
    } else if (surface === "contextMenu") {
      surfaceAllowed = consented.includes("ui.contextMenu") && toggles.contextMenu
        && action.slot === "context.menu";
    } else if (contextual) {
      surfaceAllowed = consented.includes(contextual.permission)
        && toggles[contextual.toggle]
        && action.slot === contextual.slot;
    } else if (surface === "settings" || surface === "") {
      // Official host widgets run from the Settings card only in their
      // dedicated slots; a widget parked in a contextual slot (e.g.
      // a quiz widget in question.actions) must not bypass that surface's
      // permission/toggle. notes.actions is the drawing widget's own
      // slot, so it stays reachable here without ui.notesActions.
      surfaceAllowed = action.slot === "settings.sections"
        || (isOfficialWidget
          && ["floating.widgets", "notes.actions"].includes(action.slot));
    }
    if (!surfaceAllowed) return json({ error: "Not found" }, 404, origin, log);
    // Kind-level consent, re-checked at execution against what the
    // student actually consented to (not what the manifest claims).
    const kindAllowed = (() => {
      switch (action.kind) {
        case "page":
          return consented.includes("ui.page")
            && manifest.contributes.pages.some((page) => page.id === action.target);
        case "link": {
          if (!consented.includes("network.declared") || !action.target) return false;
          try {
            const host = new URL(action.target).hostname.toLowerCase();
            return manifest.networkDomains.some((domain) => hostMatchesDeclaredDomain(host, domain));
          } catch { return false; }
        }
        case "webhook":
          return consented.includes("webhooks.send")
            && manifest.contributes.webhookEvents.includes(action.target as PluginEvent)
            && !DECLARED_ONLY_EVENTS.includes(action.target as PluginEvent);
        case "anki-export":
          return consented.includes("export.anki");
        case "widget":
          return isOfficialWidget;
        case "progress":
          return consented.includes("progress.write");
        default:
          return false;
      }
    })();
    if (!kindAllowed) return json({ error: "Not found" }, 404, origin, log);
    // Context is identifiers only, and only the keys the invoking
    // surface owns: a question action may carry questionRef/packUid,
    // a flashcard action cardId/packUid, an article action the
    // articleRef path, a notes action the noteId (never title/body),
    // a video action videoRef/packUid (never title/stream URL/source
    // id), the command palette and the study plan nothing (plan
    // counts, weak topics and exam pressure never ride). Cohort/semester
    // are never taken from the client (the session scope is the
    // server's own), so a plugin cannot be handed another cohort's
    // identifiers by a crafted call. Article paths may be
    // percent-encoded by the host, hence % in that one charset.
    const safeContext: Record<string, unknown> = {};
    const contextKeys: readonly string[] = contextual
      ? contextual.contextKeys
      : ["questionRef", "packUid", "cardId"];
    for (const key of contextKeys) {
      const pattern = key === "articleRef" ? /^[\w.:/%-]{1,256}$/ : /^[\w.:/-]{1,256}$/;
      if (typeof context[key] === "string" && pattern.test(context[key] as string)) safeContext[key] = context[key];
    }
    // Selected text rides only to this plugin's own webhook, only when the
    // student clicked its context-menu item, capped, and never into audit.
    const selection = surface === "contextMenu" && typeof context.selection === "string"
      && consented.includes("ui.contextSelection")
      ? context.selection.slice(0, 1000) : "";
    const auditContext = { ...safeContext, ...(surface ? { surface } : {}) };
    await auditLog(env, userId, "plugin_action", pluginId, { actionId: action.id, kind: action.kind, ...auditContext }, log);
    if (action.kind === "progress") {
      const uid = typeof safeContext.packUid === "string" ? safeContext.packUid : "";
      const qid = typeof safeContext.questionRef === "string" ? safeContext.questionRef : "";
      if (!uid || !qid) {
        return json({ error: "This action needs a question in context", code: "needs_question_context" }, 400, origin, log);
      }
      const mode = action.target ?? "";
      let result;
      try {
        result = await writeProgress([{
          uid, qid,
          op: mode === "review" ? "recordReview" : mode.startsWith("dismiss") || mode === "undismiss" ? "setDismissed" : "setFlagged",
          value: mode === "flag" || mode === "dismiss",
        }]);
      } catch (error: any) {
        if (error?.code === "exam_progress_forbidden") {
          return json({ error: error.message, code: error.code }, 403, origin, log);
        }
        throw error;
      }
      await auditLog(env, userId, "plugin_progress_write", pluginId,
        { written: result.written, writeId: result.writeId, viaAction: action.id }, log);
      return json({ ok: true, kind: action.kind, written: result.written }, 200, origin, log);
    }
    if (action.kind === "webhook") {
      const event = action.target as PluginEvent;
      if (!manifest.contributes.webhookEvents.includes(event)) return json({ error: "Not found" }, 404, origin, log);
      const queued = await emitPluginEvent(env, userId, event,
        { pluginId, actionId: action.id, ...safeContext, ...(selection ? { selection } : {}) },
        ctx.waitUntil, { onlyPluginId: pluginId });
      return json({ ok: true, kind: action.kind, queued }, 200, origin, log);
    }
    ctx.waitUntil(emitPluginEvent(env, userId, "plugin.action", { pluginId, actionId: action.id, ...safeContext }, undefined, { onlyPluginId: pluginId }));
    return json({ ok: true, kind: action.kind, target: action.target ?? null }, 200, origin, log);
  }

  // Webhook subscriptions + deliveries for this install.
  if (rest === "webhooks" && request.method === "GET") {
    const hooks = await env.DB.prepare(
      "SELECT id, url, events_json, enabled, failures, created_at, updated_at FROM plugin_webhooks WHERE install_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 50",
    ).bind(row.id, userId).all<any>();
    const deliveries = await env.DB.prepare(
      "SELECT id, webhook_id, event, status, attempts, next_at, last_status, last_error, created_at, delivered_at FROM plugin_deliveries WHERE install_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 50",
    ).bind(row.id, userId).all<any>();
    return json({
      ok: true,
      webhooks: (hooks.results ?? []).map((hook) => ({ ...hook, events: parseJson(hook.events_json, []), events_json: undefined })),
      deliveries: deliveries.results ?? [],
    }, 200, origin, log);
  }
  if (rest === "webhooks" && request.method === "POST") {
    if (!view.effectiveEnabled) return refuseDisabled();
    if (!consentedPermissions(row).includes("webhooks.send")) return json({ error: "Not found" }, 404, origin, log);
    const input = await body();
    const webhookUrl = typeof input?.url === "string" ? input.url.trim() : "";
    const verdict = validWebhookUrl(webhookUrl);
    if (!verdict.ok) return json({ error: verdict.reason, code: "invalid_webhook_url" }, 400, origin, log);
    if (manifest.networkDomains.length) {
      const host = new URL(webhookUrl).hostname.toLowerCase();
      if (!manifest.networkDomains.some((domain) => hostMatchesDeclaredDomain(host, domain))) {
        return json({ error: "Webhook host is not a declared network domain", code: "undeclared_domain" }, 400, origin, log);
      }
    }
    // Every requested event must be one this plugin declares and that
    // actually emits: silently filtering the rest would subscribe the
    // student to something other than what they asked for.
    const requested = Array.isArray(input?.events) ? input.events : null;
    const invalidEvents = !requested || !requested.length
      ? []
      : requested.filter((event) => typeof event !== "string"
          || !PLUGIN_EVENTS.includes(event as PluginEvent)
          || !manifest.contributes.webhookEvents.includes(event as PluginEvent)
          || DECLARED_ONLY_EVENTS.includes(event as PluginEvent));
    if (!requested || !requested.length || invalidEvents.length) {
      return json({
        error: "Choose only events this plugin declares",
        code: "invalid_events",
        invalid: invalidEvents.map((event) => String(event)),
      }, 400, origin, log);
    }
    const events = [...new Set(requested)] as PluginEvent[];
    const secretBytes = crypto.getRandomValues(new Uint8Array(32));
    const secret = [...secretBytes].map((b) => b.toString(16).padStart(2, "0")).join("");
    const webhookId = id();
    const at = now();
    // Cap inside the INSERT: count-then-insert raced (the encrypt
    // await between them widened the window), so concurrent creates
    // at 9 both landed and the cap of 10 became 11.
    const inserted = await env.DB.prepare(
      `INSERT INTO plugin_webhooks (id, install_id, user_id, plugin_id, url, events_json, secret_enc, enabled, failures, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?
        WHERE (SELECT COUNT(*) FROM plugin_webhooks WHERE install_id = ? AND user_id = ?) < ${MAX_WEBHOOKS_PER_INSTALL}`,
    ).bind(webhookId, row.id, userId, pluginId, webhookUrl, JSON.stringify(events),
      await encryptPluginField(secret, env, "plugin-webhook"), at, at, row.id, userId).run();
    if (Number(inserted.meta?.changes ?? 0) === 0) {
      return json({ error: "Too many webhooks for this plugin", code: "webhook_limit" }, 429, origin, log);
    }
    await auditLog(env, userId, "plugin_webhook_add", pluginId, { webhookId, host: new URL(webhookUrl).hostname, events }, log);
    // The secret is shown once, at creation.
    return json({ ok: true, webhook: { id: webhookId, url: webhookUrl, events, enabled: true }, secret }, 201, origin, log);
  }
  const webhookMatch = /^webhooks\/([^/]+)(?:\/(test))?$/.exec(rest);
  if (webhookMatch && request.method === "DELETE" && !webhookMatch[2]) {
    const webhookId = safeDecodePathSegment(webhookMatch[1]);
    // Claim the webhook under this install first: deleting deliveries
    // by webhook id alone let one plugin wipe another plugin's outbox
    // (same user), and a missing id answered ok instead of 404.
    const deleted = await env.DB.prepare(
      "DELETE FROM plugin_webhooks WHERE id = ? AND install_id = ? AND user_id = ? RETURNING id",
    ).bind(webhookId, row.id, userId).first<{ id: string }>();
    if (!deleted) return json({ error: "Not found" }, 404, origin, log);
    await env.DB.prepare("DELETE FROM plugin_deliveries WHERE webhook_id = ? AND install_id = ? AND user_id = ?")
      .bind(webhookId, row.id, userId).run();
    await auditLog(env, userId, "plugin_webhook_delete", pluginId, { webhookId }, log);
    return json({ ok: true }, 200, origin, log);
  }
  if (webhookMatch && request.method === "POST" && webhookMatch[2] === "test") {
    if (!view.effectiveEnabled) return refuseDisabled();
    const webhookId = safeDecodePathSegment(webhookMatch[1]);
    const hook = await env.DB.prepare("SELECT * FROM plugin_webhooks WHERE id = ? AND install_id = ? AND user_id = ?")
      .bind(webhookId, row.id, userId).first<any>();
    if (!hook) return json({ error: "Not found" }, 404, origin, log);
    if (!consentedPermissions(row).includes("webhooks.send")) return json({ error: "Not found" }, 404, origin, log);
    const subscribed = parseJson<string[]>(hook.events_json, [])
      .filter((event) => manifest.contributes.webhookEvents.includes(event as PluginEvent)
        && !DECLARED_ONLY_EVENTS.includes(event as PluginEvent));
    if (!subscribed.length) return json({ error: "This webhook subscribes to no event the plugin still declares", code: "invalid_events" }, 409, origin, log);
    const deliveryId = id();
    const at = now();
    await env.DB.prepare(
      `INSERT INTO plugin_deliveries (id, webhook_id, install_id, user_id, plugin_id, event, payload_json, status, attempts, next_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
    ).bind(deliveryId, webhookId, row.id, userId, pluginId, subscribed[0], JSON.stringify({ test: true, pluginId }), at, at).run();
    await auditLog(env, userId, "plugin_webhook_test", pluginId, { webhookId, event: subscribed[0] }, log);
    const delivered = await deliverOne(env, deliveryId).catch(() => false);
    return json({ ok: true, deliveryId, delivered, event: subscribed[0] }, 200, origin, log);
  }
  const replayMatch = /^deliveries\/([^/]+)\/replay$/.exec(rest);
  if (replayMatch && request.method === "POST") {
    if (!view.effectiveEnabled) return refuseDisabled();
    const deliveryId = safeDecodePathSegment(replayMatch[1]);
    const delivery = await env.DB.prepare(
      "SELECT status, attempts, next_at FROM plugin_deliveries WHERE id = ? AND install_id = ? AND user_id = ?",
    ).bind(deliveryId, row.id, userId).first<{ status: string; attempts: number; next_at: number }>();
    if (!delivery) return json({ error: "Not found" }, 404, origin, log);
    // Only settled failures replay. A pending delivery is queued or
    // in flight (its claim pushes next_at out), and a delivered one
    // already arrived: resetting either would duplicate the send.
    if (delivery.status !== "dead" && delivery.status !== "failed") {
      return json({
        error: delivery.status === "delivered"
          ? "That delivery already arrived"
          : "That delivery is still queued or in flight",
        code: "delivery_not_replayable", status: delivery.status,
      }, 409, origin, log);
    }
    // Compare-and-swap on the row as read: a cron claim landing
    // between the read and this update changes attempts/next_at and
    // the replay loses instead of resetting an in-flight attempt.
    const updated = await env.DB.prepare(
      `UPDATE plugin_deliveries SET status = 'pending', attempts = 0, next_at = ?, last_error = NULL
        WHERE id = ? AND install_id = ? AND user_id = ? AND status = ? AND attempts = ? AND next_at = ?`,
    ).bind(now(), deliveryId, row.id, userId, delivery.status, delivery.attempts, delivery.next_at).run();
    if (!updated.meta.changes) {
      return json({ error: "That delivery changed state; refresh and try again", code: "delivery_not_replayable" }, 409, origin, log);
    }
    await auditLog(env, userId, "plugin_delivery_replay", pluginId, { deliveryId }, log);
    const delivered = await deliverOne(env, deliveryId).catch(() => false);
    return json({ ok: true, deliveryId, delivered }, 200, origin, log);
  }

  return json({ error: "Not found" }, 404, origin, log);
}
