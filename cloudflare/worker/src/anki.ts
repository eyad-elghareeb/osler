/**
 * Osler -> Anki export + bounded plugin content reads.
 *
 * The browser never supplies card content: it sends source references only,
 * and this module resolves them inside the request's cohort/semester and
 * paid entitlement before building note fields. Delivery is immediate —
 * the student's browser talks to AnkiConnect on their own device, or this
 * module returns an .apkg file. There is deliberately no Anki queue.
 *
 * A short-lived reservation holds the already-authorized payload so an
 * export begun while entitled can finish if the subscription ends before
 * local delivery / download. Daily counters count new cards and new
 * copies at the moment note fields leave this module (reserve / plugin
 * content read), because the client already holds the content then:
 * counting on a later client attestation would let a student reserve,
 * read the payload, never complete, and repeat past the daily limit.
 * Which identities are already exported is decided by the server-side
 * hash ledger (`anki_exported_identities`), never by a client-supplied
 * "already in my Anki" list, so re-exports/updates stay free while a
 * forged attestation cannot mint quota.
 */
import { auditLog } from "./audit";
import { buildApkg, OSLER_ANKI_MODELS, type ApkgMedia, type ApkgNote } from "./apkg/collection";
import { id, now, safeDecodePathSegment, sha256 } from "./core";
import { packIdFromContentPath, readEntitlementsForUser, resolveAccess } from "./entitlements";
import type { Env, Logger, Session } from "./env";
import { bodyFallback, json, readJson } from "./http";
import { contentServeDecision } from "./content-serve";
import { packAccessFor } from "./pack-access";
import {
  effectiveAnkiLimits,
  type AnkiExportLimits,
  type PluginPermission,
} from "./plugin-platform";
import { emitPluginEvent, enabledInstall, ensurePluginSchema } from "./plugins";
import { bankVisibleToSemester, questionBankDb, QUESTION_BANK_TABLE_PATTERN, type QuestionBankRow } from "./question-banks";
import { withScope } from "./request-scope";
import { isStaffRole } from "./roles";
import { getDocument } from "./sync-store";
import { DEFAULT_COHORT } from "./tenant";
import { billingSettings, pluginSettings } from "./worker-plan";

export interface AnkiRouteCtx {
  request: Request;
  /** Request-scoped, paid-guarded env. */
  env: Env;
  /** Unscoped env, for rebinding to a reservation's own cohort/semester. */
  rawEnv: Env;
  session: Session;
  url: URL;
  origin: string;
  log: Logger;
  cohortId: string | null;
  semesterId: string | null;
  waitUntil: (work: Promise<unknown>) => void;
}

export type AnkiRef =
  | { kind: "question"; uid: string; path?: string; id: string }
  | { kind: "flashcard"; uid: string; path?: string; id: string }
  | { kind: "bank-question"; bankId: string; id: string };

interface MediaDescriptor {
  filename: string;
  /** Content key relative to the scoped bucket, e.g. content-files/qbank/... */
  key: string;
  bytes: number;
  hash: string;
  contentType: string;
  alt?: string;
}

export interface AnkiNotePayload {
  identity: string;
  guidSeed: string;
  model: "mcq" | "written" | "basic" | "cloze";
  fields: string[];
  tags: string[];
  defaultDeck: string;
  category: "free" | "paid";
  title: string;
  sourceUrl: string;
  contentHash: string;
  media: MediaDescriptor[];
  bytes: number;
  clozeOrds?: number[];
}

interface ExcludedRef {
  ref: unknown;
  reason: string;
}

interface ReservationPayload {
  version: 1;
  notes: AnkiNotePayload[];
  excluded: ExcludedRef[];
  deckMode?: string;
  countedIdentities?: string[];
  completion?: Record<string, unknown>;
  apkgCounted?: boolean;
}

const RESERVATION_TTL_MS = 30 * 60 * 1000;
const MAX_REFS = 500;
const MAX_ACTIVE_RESERVATIONS = 5;
/** Hard cap on media bytes bundled into one .apkg, whatever the payload says. */
const APKG_MEDIA_CAP_BYTES = 50 * 1024 * 1024;
/** Manifests are an index, not content; refuse to parse an unbounded one. */
const MAX_MANIFEST_BYTES = 20 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function text(value: unknown, max = 200_000): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}
function cleanId(value: unknown, max = 256): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}
function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}
function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function parseJson<T>(raw: string | null, fallback: T): T {
  try { return raw ? (JSON.parse(raw) as T) : fallback; } catch { return fallback; }
}

/* ── HTML / markdown sanitization ──────────────────────────────────────────
 * Card content is authored by many people and runs inside Anki. Markdown is
 * rendered with a small allowlist renderer; raw HTML in the source is
 * escaped, then only the renderer's own tags survive. Inline <img> tags in
 * the source are rewritten to bundled media when they resolve, else dropped.
 */
const IMAGE_MD_RE = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const IMAGE_HTML_RE = /<img\s[^>]*?src=["']([^"']+)["'][^>]*>/gi;

export function renderAnkiField(
  markdown: string,
  mediaName: (ref: string) => string | null,
): string {
  const codeSpans: string[] = [];
  let out = escapeHtml(String(markdown ?? "").replace(/\r\n?/g, "\n"));
  out = out.replace(/`([^`]+)`/g, (_m, code: string) => {
    codeSpans.push(`<code>${code}</code>`);
    return `${codeSpans.length - 1}`;
  });
  out = out.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, (_m, alt: string, ref: string) => {
    const name = mediaName(ref.replace(/&amp;/g, "&"));
    return name ? `<img src="${escapeHtml(name)}" alt="${alt}">` : alt;
  });
  out = out.replace(/&lt;img\s[^&]*?src=&quot;([^&]+?)&quot;[^&]*?&gt;/gi, (_m, ref: string) => {
    const name = mediaName(ref.replace(/&amp;/g, "&"));
    return name ? `<img src="${escapeHtml(name)}">` : "";
  });
  out = out
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+|mailto:[^)\s]+)\)/g, '<a href="$2">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
    .replace(/__([^_]+)__/g, "<b>$1</b>")
    .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<i>$2</i>")
    .replace(/~~([^~]+)~~/g, "<s>$1</s>");
  const lines = out.split("\n").map((line) => {
    const heading = line.match(/^#{1,6}\s+(.*)$/);
    if (heading) return `<b>${heading[1]}</b>`;
    const bullet = line.match(/^\s*[-*]\s+(.*)$/);
    if (bullet) return `• ${bullet[1]}`;
    return line.replace(/^&gt;\s?/, "");
  });
  return lines.join("<br>\n").replace(/(\d+)/g, (_m, i: string) => codeSpans[Number(i)] ?? "");
}

function dirAttr(value: string): string {
  return /[\u0590-\u08FF]/.test(value) ? ' dir="rtl"' : "";
}
function wrapField(html: string, plain: string): string {
  return html ? `<div${dirAttr(plain)}>${html}</div>` : "";
}

/* ── Limits / counters ───────────────────────────────────────────────────── */

export function ankiDay(atMs: number, timezone: string): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(new Date(atMs));
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
    return `${get("year")}-${get("month")}-${get("day")}`;
  } catch {
    return new Date(atMs).toISOString().slice(0, 10);
  }
}

export function nextAnkiReset(atMs: number, timezone: string): number {
  // Binary-search the next instant whose local day differs; timezone-safe
  // without depending on offset tables.
  const day = ankiDay(atMs, timezone);
  let lo = atMs;
  let hi = atMs + 48 * 60 * 60 * 1000;
  while (hi - lo > 1000) {
    const mid = Math.floor((lo + hi) / 2);
    if (ankiDay(mid, timezone) === day) lo = mid; else hi = mid;
  }
  return hi;
}

interface Usage {
  day: string;
  resetAt: number;
  freeUsed: number;
  paidUsed: number;
  freeHeld: number;
  paidHeld: number;
  freeRemaining: number;
  paidRemaining: number;
}

async function usageFor(env: Env, userId: string, limits: AnkiExportLimits, atMs = now()): Promise<Usage> {
  const day = ankiDay(atMs, limits.timezone);
  const rows = await env.DB.prepare(
    "SELECT category, count FROM anki_export_counters WHERE user_id = ? AND day = ?",
  ).bind(userId, day).all<{ category: string; count: number }>().catch(() => ({ results: [] as any[] }));
  let freeUsed = 0;
  let paidUsed = 0;
  for (const row of rows.results ?? []) {
    if (row.category === "free") freeUsed = Number(row.count) || 0;
    if (row.category === "paid") paidUsed = Number(row.count) || 0;
  }
  const held = await env.DB.prepare(
    `SELECT COALESCE(SUM(free_count),0) AS free_held, COALESCE(SUM(paid_count),0) AS paid_held
       FROM anki_export_reservations
      WHERE user_id = ? AND status = 'reserved' AND expires_at > ?`,
  ).bind(userId, atMs).first<{ free_held: number; paid_held: number }>().catch(() => null);
  const freeHeld = Number(held?.free_held) || 0;
  const paidHeld = Number(held?.paid_held) || 0;
  return {
    day,
    resetAt: nextAnkiReset(atMs, limits.timezone),
    freeUsed, paidUsed, freeHeld, paidHeld,
    freeRemaining: Math.max(0, limits.freeDaily - freeUsed - freeHeld),
    paidRemaining: Math.max(0, limits.paidDaily - paidUsed - paidHeld),
  };
}

async function bumpCounter(env: Env, userId: string, day: string, category: "free" | "paid", by: number): Promise<void> {
  if (by <= 0) return;
  await env.DB.prepare(
    `INSERT INTO anki_export_counters (user_id, day, category, count, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id, day, category) DO UPDATE SET count = count + excluded.count, updated_at = excluded.updated_at`,
  ).bind(userId, day, category, by, now()).run();
}

/* ── Exported-identity ledger + atomic quota claim ──────────────────────── */

/** Ledger key: a hash, so no card identity/content history is stored. */
async function identityHash(identity: string): Promise<string> {
  return sha256(`anki-exported:${identity}`);
}

async function knownExported(env: Env, userId: string, notes: AnkiNotePayload[]): Promise<Set<string>> {
  const known = new Set<string>();
  if (!notes.length) return known;
  const hashes = new Map<string, string>();
  for (const note of notes) hashes.set(await identityHash(note.identity), note.identity);
  const keys = [...hashes.keys()];
  for (let i = 0; i < keys.length; i += 90) {
    const chunk = keys.slice(i, i + 90);
    const rows = await env.DB.prepare(
      `SELECT identity_hash FROM anki_exported_identities WHERE user_id = ? AND identity_hash IN (${chunk.map(() => "?").join(",")})`,
    ).bind(userId, ...chunk).all<{ identity_hash: string }>().catch(() => ({ results: [] as { identity_hash: string }[] }));
    for (const row of rows.results ?? []) {
      const identity = hashes.get(row.identity_hash);
      if (identity) known.add(identity);
    }
  }
  return known;
}

/**
 * Atomically claim `by` from one daily counter. The conditional UPDATE is
 * the gate: concurrent reserves cannot both pass a read-then-write check.
 * Returns false (claiming nothing) when the claim would pass the limit.
 */
async function claimCounter(env: Env, userId: string, day: string, category: "free" | "paid", by: number, limit: number): Promise<boolean> {
  if (by <= 0) return true;
  if (by > limit) return false;
  await env.DB.prepare(
    `INSERT INTO anki_export_counters (user_id, day, category, count, updated_at)
     VALUES (?, ?, ?, 0, ?) ON CONFLICT(user_id, day, category) DO NOTHING`,
  ).bind(userId, day, category, now()).run();
  const claimed = await env.DB.prepare(
    `UPDATE anki_export_counters SET count = count + ?, updated_at = ?
      WHERE user_id = ? AND day = ? AND category = ? AND count + ? <= ?`,
  ).bind(by, now(), userId, day, category, by, limit).run();
  return (claimed.meta.changes ?? 0) === 1;
}

async function releaseCounter(env: Env, userId: string, day: string, category: "free" | "paid", by: number): Promise<void> {
  if (by <= 0) return;
  await env.DB.prepare(
    `UPDATE anki_export_counters SET count = MAX(0, count - ?), updated_at = ?
      WHERE user_id = ? AND day = ? AND category = ?`,
  ).bind(by, now(), userId, day, category).run().catch(() => undefined);
}

/**
 * Count every note the server has not delivered to this student before,
 * and record it in the ledger. Returns the newly counted split, or null
 * when the daily limit refuses (nothing claimed, nothing recorded).
 * Legacy reservations still subtract through `held` in usageFor; new
 * reservations store free/paid_count 0 because they are counted here.
 *
 * The ledger insert is the claim, and it goes first: INSERT ... ON
 * CONFLICT DO NOTHING reports changes=1 only to the one concurrent
 * request that actually recorded an identity, so two simultaneous
 * reserves of the same card cannot both count it (the old
 * read-known-then-count-then-insert order let both read "unknown").
 * Counters are claimed for exactly the identities this request won;
 * if a counter refuses, the ledger rows this request inserted are
 * deleted again and any counter already claimed is released, so a
 * refused delivery records nothing. One narrow window remains by
 * design: a concurrent duplicate that lost the ledger race is treated
 * as a free re-export even if the winner then fails its counter claim
 * and rolls the ledger back — that bounds the leak to a duplicate of
 * a card already being delivered, instead of double-counting quota.
 */
async function claimDelivery(
  env: Env, userId: string, limits: AnkiExportLimits, notes: AnkiNotePayload[],
): Promise<{ countedFree: number; countedPaid: number } | null> {
  const unique = [...new Map(notes.map((note) => [note.identity, note])).values()];
  const claimed: Array<{ note: AnkiNotePayload; hash: string }> = [];
  const rollbackLedger = async () => {
    const hashes = claimed.map((entry) => entry.hash);
    for (let i = 0; i < hashes.length; i += 90) {
      const chunk = hashes.slice(i, i + 90);
      await env.DB.prepare(
        `DELETE FROM anki_exported_identities WHERE user_id = ? AND identity_hash IN (${chunk.map(() => "?").join(",")})`,
      ).bind(userId, ...chunk).run().catch(() => undefined);
    }
  };
  try {
    const at = now();
    const entries = await Promise.all(unique.map(async (note) => ({ note, hash: await identityHash(note.identity) })));
    for (let i = 0; i < entries.length; i += 100) {
      const chunk = entries.slice(i, i + 100);
      const results = await env.DB.batch(chunk.map((entry) => env.DB.prepare(
        `INSERT INTO anki_exported_identities (user_id, identity_hash, category, first_exported_at)
         VALUES (?, ?, ?, ?) ON CONFLICT(user_id, identity_hash) DO NOTHING`,
      ).bind(userId, entry.hash, entry.note.category, at)));
      results.forEach((result, index) => {
        if ((result.meta?.changes ?? 0) === 1) claimed.push(chunk[index]);
      });
    }
  } catch (error) {
    await rollbackLedger();
    throw error;
  }
  const countedFree = claimed.filter((entry) => entry.note.category === "free").length;
  const countedPaid = claimed.filter((entry) => entry.note.category === "paid").length;
  const day = ankiDay(now(), limits.timezone);
  if (!(await claimCounter(env, userId, day, "free", countedFree, limits.freeDaily))) {
    await rollbackLedger();
    return null;
  }
  if (!(await claimCounter(env, userId, day, "paid", countedPaid, limits.paidDaily))) {
    await releaseCounter(env, userId, day, "free", countedFree);
    await rollbackLedger();
    return null;
  }
  return { countedFree, countedPaid };
}

/* ── Content resolution ──────────────────────────────────────────────────── */

interface ManifestNode {
  uid?: string;
  title?: string;
  path?: string;
  files?: string[];
  tags?: string[];
  items?: ManifestNode[];
}
interface Leaf {
  uid: string;
  title: string;
  path: string;
  titles: string[];
  tags: string[];
  files: string[];
}

function collectLeaves(manifest: ManifestNode): Leaf[] {
  const leaves: Leaf[] = [];
  const walk = (nodes: ManifestNode[], titles: string[]) => {
    for (const node of nodes) {
      const title = typeof node.title === "string" && node.title.trim() ? node.title.trim() : "Pack";
      if (Array.isArray(node.items) && node.items.length) {
        walk(node.items, [...titles, title]);
        continue;
      }
      const files = (Array.isArray(node.files) ? node.files : []).filter(
        (f): f is string => typeof f === "string" && f.endsWith(".json") && !f.includes(".."),
      );
      if (!files.length) continue;
      leaves.push({
        uid: typeof node.uid === "string" ? node.uid : "",
        title,
        path: String(node.path ?? "").replace(/^\/+|\/+$/g, ""),
        titles: [...titles, title],
        tags: Array.isArray(node.tags) ? node.tags.filter((t): t is string => typeof t === "string") : [],
        files,
      });
    }
  };
  walk(Array.isArray(manifest.items) ? manifest.items : [], []);
  return leaves;
}

interface Resolver {
  ctx: AnkiRouteCtx;
  limits: AnkiExportLimits;
  cohortId: string;
  semesterId: string | null;
  manifests: Map<string, Leaf[] | null>;
  packs: Map<string, any[]>;
  mediaCache: Map<string, MediaDescriptor | null>;
  accessCache: Map<string, { paid: boolean; allowed: boolean }>;
  progress: Record<string, any> | null;
  verifyTracker: boolean;
  resolution: "override" | "accumulate";
  /** Preview never needs media bodies (only sizes), so it heads, not gets. */
  mediaMode: "body" | "head";
  /** Cumulative per-request byte budget: pack files + unique media + text. */
  budgetLimit: number;
  budgetUsed: number;
  budgetExceeded: boolean;
}

/** Charge the request budget; false (and the flag set) when it would pass. */
function chargeBudget(r: Resolver, bytes: number): boolean {
  if (bytes <= 0) return true;
  if (r.budgetUsed + bytes > r.budgetLimit) {
    r.budgetExceeded = true;
    return false;
  }
  r.budgetUsed += bytes;
  return true;
}

async function leavesFor(r: Resolver, category: "qbank" | "flashcard"): Promise<Leaf[] | null> {
  if (r.manifests.has(category)) return r.manifests.get(category) ?? null;
  let leaves: Leaf[] | null = null;
  try {
    const object = await r.ctx.env.CONTENT?.get(`content-manifests/${category}/manifest.json`);
    if (object && object.size <= MAX_MANIFEST_BYTES && chargeBudget(r, object.size)) {
      leaves = collectLeaves((await object.json()) as ManifestNode);
    }
  } catch { leaves = null; }
  r.manifests.set(category, leaves);
  return leaves;
}

async function packParts(r: Resolver, category: string, leaf: Leaf): Promise<any[]> {
  const cacheKey = `${category}:${leaf.path}:${leaf.files.join(",")}`;
  const cached = r.packs.get(cacheKey);
  if (cached) return cached;
  const parts: any[] = [];
  for (const file of leaf.files) {
    try {
      const object = await r.ctx.env.CONTENT?.get(`content-files/${category}/${leaf.path}/${file}`);
      // Size is known before the body is read: an oversized pack file is
      // refused without downloading/parsing it into the request budget.
      if (object && chargeBudget(r, object.size)) parts.push(await object.json());
    } catch { /* one unreadable file does not void the pack */ }
  }
  r.packs.set(cacheKey, parts);
  return parts;
}

function mediaKeyFor(category: string, packPath: string, ref: string): string | null {
  const clean = ref.trim();
  if (!clean || /^(https?:|data:|blob:)/i.test(clean)) return null;
  let path = clean.replace(/^\/+/, "");
  if (path.startsWith("content-files/")) path = path.slice("content-files/".length);
  if (!path.startsWith(`${category}/`)) {
    const base = path.includes("/") ? path : `images/${path}`;
    path = `${category}/${packPath ? `${packPath}/` : ""}${base}`;
  }
  const segments: string[] = [];
  for (const segment of path.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (segments.length <= 1) return null;
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  if (segments[0] !== category || segments.length < 2) return null;
  return `content-files/${segments.join("/")}`;
}

function contentTypeFor(filename: string): string {
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  return ({ png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", mp3: "audio/mpeg", ogg: "audio/ogg", wav: "audio/wav" } as Record<string, string>)[ext] ?? "application/octet-stream";
}

/**
 * An authored media ref is untrusted relative to the item carrying it:
 * `../../paid-pack/img.png` (or an absolute `qbank/paid-pack/img.png`)
 * must not smuggle another pack's media into a free/entitled card.
 * Media inside the item's own pack is fine (that pack's access was
 * already decided). Anything else must belong to a manifest pack the
 * student may open, and paid-pack media never rides on a free card
 * (it would also undercount the paid quota). No containing pack, no
 * media — fail closed.
 */
async function mediaKeyAllowed(
  r: Resolver,
  category: string,
  packPath: string,
  key: string,
  itemCategory: "free" | "paid",
): Promise<boolean> {
  const rel = key.slice("content-files/".length);
  if (packPath && rel.startsWith(`${category}/${packPath}/`)) return true;
  if (category !== "qbank" && category !== "flashcard") return false;
  const leaves = await leavesFor(r, category);
  if (!leaves) return false;
  let owner: Leaf | null = null;
  for (const leaf of leaves) {
    if (leaf.path && rel.startsWith(`${category}/${leaf.path}/`)
      && (!owner || leaf.path.length > owner.path.length)) owner = leaf;
  }
  if (!owner) return false;
  const access = await packCategory(r, category, owner);
  return access.allowed && !(access.paid && itemCategory === "free");
}

async function mediaDescriptor(
  r: Resolver,
  category: string,
  packPath: string,
  ref: string,
  alt: string | undefined,
  itemCategory: "free" | "paid",
): Promise<MediaDescriptor | null> {
  if (r.limits.imagesPerCard === 0 || r.limits.imageBytes === 0) return null;
  const key = mediaKeyFor(category, packPath, ref);
  if (!key) return null;
  if (!(await mediaKeyAllowed(r, category, packPath, key, itemCategory))) return null;
  if (r.mediaCache.has(key)) {
    const cached = r.mediaCache.get(key) ?? null;
    return cached ? { ...cached, alt: alt ?? cached.alt } : null;
  }
  let descriptor: MediaDescriptor | null = null;
  try {
    // Head first: size (and the cumulative budget) is decided before
    // any media body is downloaded. Preview stops here — it only
    // reports sizes, so its filename is keyed to the object key, not
    // the content hash reserve will compute.
    const head = await r.ctx.env.CONTENT?.head(key);
    if (head && head.size > 0 && head.size <= r.limits.imageBytes && chargeBudget(r, head.size)) {
      const original = key.split("/").pop() || "media";
      const ext = original.includes(".") ? original.slice(original.lastIndexOf(".")).toLowerCase().replace(/[^a-z0-9.]/g, "") : "";
      if (r.mediaMode === "head") {
        const hash = await sha256(key);
        descriptor = {
          filename: `osler-${hash.slice(0, 24)}${ext}`,
          key,
          bytes: head.size,
          hash,
          contentType: head.httpMetadata?.contentType || contentTypeFor(original),
          alt,
        };
      } else {
        const object = await r.ctx.env.CONTENT?.get(key);
        if (object && object.size === head.size) {
          const bytes = new Uint8Array(await object.arrayBuffer());
          if (bytes.byteLength === head.size) {
            const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
            const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
            descriptor = {
              filename: `osler-${hash.slice(0, 24)}${ext}`,
              key,
              bytes: bytes.byteLength,
              hash,
              contentType: object.httpMetadata?.contentType || contentTypeFor(original),
              alt,
            };
          }
        }
      }
    }
  } catch { descriptor = null; }
  r.mediaCache.set(key, descriptor);
  return descriptor;
}

interface ImageRef { src: string; alt?: string; caption?: string }
function imageRefs(field: unknown): ImageRef[] {
  if (!field) return [];
  const raw = Array.isArray(field) ? field : [field];
  const out: ImageRef[] = [];
  for (const entry of raw) {
    if (typeof entry === "string" && entry.trim()) out.push({ src: entry });
    else if (isRecord(entry) && typeof entry.src === "string" && entry.src.trim()) {
      out.push({ src: entry.src, alt: text(entry.alt, 500) || undefined, caption: text(entry.caption, 1000) || undefined });
    }
  }
  return out;
}

function textMediaRefs(value: string): string[] {
  const refs: string[] = [];
  for (const match of value.matchAll(IMAGE_MD_RE)) refs.push(match[2]);
  for (const match of value.matchAll(IMAGE_HTML_RE)) refs.push(match[1]);
  return refs;
}

function rubricLines(rubric: unknown): string[] {
  if (!Array.isArray(rubric)) return [];
  return rubric.map((item) => {
    if (typeof item === "string") return item;
    if (isRecord(item)) return text(item.criterion ?? item.label ?? item.text, 2000);
    return "";
  }).filter(Boolean);
}

function deckName(parts: string[]): string {
  const clean = parts.map((p) => p.replace(/::/g, ":").trim()).filter(Boolean);
  return ["Osler", ...clean].join("::");
}

function sourceLink(ctx: AnkiRouteCtx, category: string, uid: string, itemId: string): string {
  const base = ctx.origin || ctx.url.origin;
  const params = new URLSearchParams({ pack: uid, question: itemId, category });
  return `${base}/?${params.toString()}`;
}

async function packCategory(
  r: Resolver,
  category: string,
  leaf: Leaf,
): Promise<{ paid: boolean; allowed: boolean }> {
  const cacheKey = `${category}:${leaf.path}`;
  const cached = r.accessCache.get(cacheKey);
  if (cached) return cached;
  const access = await packAccessFor({
    db: r.ctx.env.DB,
    reader: {
      kind: isStaffRole(r.ctx.session.user.role) ? "staff" : "student",
      userId: r.ctx.session.user.id,
      role: r.ctx.session.user.role,
      cohort: r.cohortId,
      semester: r.semesterId,
    },
    contentPath: `${category}/${leaf.path}`,
    billing: billingSettings(),
    scope: { cohortId: r.cohortId, semesterId: r.semesterId },
    request: r.ctx.request,
  });
  const verdict = { paid: access.paid, allowed: access.allowed };
  r.accessCache.set(cacheKey, verdict);
  return verdict;
}

async function trackerVerified(r: Resolver, uid: string, itemId: string): Promise<boolean> {
  if (!r.verifyTracker) return true;
  if (!r.progress) {
    const doc = await getDocument(r.ctx.env, r.ctx.session.user, "qbank").catch(() => ({ records: {} }));
    r.progress = doc.records ?? {};
  }
  const scopedKey = `scope:${r.cohortId}|${r.semesterId ?? "-"}|${uid}:${itemId}`;
  const record = r.progress[scopedKey] ?? r.progress[`${uid}:${itemId}`];
  if (!record || record.deletedAt || record.dismissed) return false;
  const wrong = r.resolution === "accumulate"
    ? (Number(record.attempts) || 0) > (Number(record.correctCount) || 0)
    : (Number(record.attempts) || 0) > 0 && !record.correct;
  const flagged = r.resolution === "accumulate" ? !!(record.flagged || record.everFlagged) : !!record.flagged;
  return wrong || flagged;
}

interface RawItem {
  kind: "mcq" | "written" | "basic" | "cloze";
  stem: string;
  choices?: string[];
  correct?: number[];
  answer?: string;
  explanation?: string;
  images: ImageRef[];
  explanationImages: ImageRef[];
  choiceImages?: ImageRef[][];
  tags: string[];
  chapter?: string;
  audio?: string;
}

function findPackItem(parts: any[], category: string, itemId: string): RawItem | null {
  for (const part of parts) {
    if (!isRecord(part)) continue;
    if (category === "flashcard") {
      const cards = Array.isArray(part.cards) ? part.cards : [];
      const card = cards.find((c: any) => String(c?.id) === itemId);
      if (card) {
        const cloze = card.type === "cloze" || /\{\{c\d+::/.test(String(card.text ?? ""));
        return {
          kind: cloze ? "cloze" : "basic",
          stem: text(card.text ?? card.front),
          answer: text(card.extra ?? card.back),
          explanation: "",
          images: imageRefs(card.image),
          explanationImages: imageRefs(card.backImage),
          tags: Array.isArray(card.tags) ? card.tags.map(String) : [],
          audio: typeof card.audio === "string" ? card.audio : text(card.audio?.src, 1000) || undefined,
        };
      }
      continue;
    }
    const mcq = (q: any, prefix = "", prefixImages: ImageRef[] = [], sharedOptions?: string[], sharedTags: string[] = []): RawItem => {
      const options = (sharedOptions ?? (Array.isArray(q.options) ? q.options : Array.isArray(q.choices) ? q.choices : [])).map(String);
      const correctRaw = Array.isArray(q.correct) ? q.correct : [q.correct];
      const correct = correctRaw.map(Number).filter((n: number) => Number.isInteger(n) && n >= 0 && n < options.length);
      const exhibits = Array.isArray(q.exhibits) ? q.exhibits : [];
      const exhibitText = exhibits.map((e: any) => {
        const title = text(e?.title, 500);
        const content = text(e?.content, 20_000);
        return [title ? `**${title}**` : "", content].filter(Boolean).join("\n");
      }).filter(Boolean).join("\n\n");
      const exhibitImages = exhibits.flatMap((e: any) => [...imageRefs(e?.images), ...(typeof e?.src === "string" && e?.type === "image" ? [{ src: e.src }] : [])]);
      return {
        kind: "mcq",
        stem: [prefix, exhibitText, text(q.question ?? q.stem)].filter(Boolean).join("\n\n"),
        choices: options,
        correct,
        answer: correct.map((i: number) => options[i]).filter(Boolean).join("; "),
        explanation: text(q.explanation),
        images: [...prefixImages, ...imageRefs(q.images ?? q.image), ...exhibitImages],
        explanationImages: imageRefs(q.explanationImages ?? q.explanationImage),
        choiceImages: Array.isArray(q.choiceImages) ? q.choiceImages.map((entry: unknown) => imageRefs(entry)) : undefined,
        tags: [...sharedTags, ...(Array.isArray(q.tags) ? q.tags.map(String) : [])],
        chapter: text(q.chapter, 300) || undefined,
      };
    };
    const written = (p: any): RawItem => {
      const children = Array.isArray(p.children) ? p.children : [];
      const childText = children.map((c: any) => [text(c.label, 200), text(c.question)].filter(Boolean).join(" ")).filter(Boolean).join("\n\n");
      const childAnswers = children.map((c: any) => [text(c.label, 200), text(c.modelAnswer), text(c.explanation)].filter(Boolean).join("\n")).filter(Boolean).join("\n\n");
      const rubric = rubricLines(p.rubric);
      return {
        kind: "written",
        stem: [text(p.prompt ?? p.question), childText].filter(Boolean).join("\n\n"),
        answer: [text(p.modelAnswer), childAnswers, rubric.length ? rubric.map((line) => `- ${line}`).join("\n") : ""].filter(Boolean).join("\n\n"),
        explanation: text(p.explanation),
        images: imageRefs(p.images ?? p.image),
        explanationImages: imageRefs(p.explanationImages ?? p.explanationImage),
        tags: Array.isArray(p.tags) ? p.tags.map(String) : [],
        chapter: text(p.chapter, 300) || undefined,
      };
    };
    for (const passage of Array.isArray(part.passages) ? part.passages : []) {
      const q = (Array.isArray(passage.questions) ? passage.questions : []).find((entry: any) => String(entry?.id) === itemId);
      if (q) return mcq(q, text(passage.content), imageRefs(passage.images));
    }
    for (const set of Array.isArray(part.emqs) ? part.emqs : []) {
      const stem = (Array.isArray(set.stems) ? set.stems : []).find((entry: any) => String(entry?.id) === itemId);
      if (stem) {
        const prefix = [text(set.theme, 1000), text(set.instruction, 2000)].filter(Boolean).join("\n");
        return mcq(stem, prefix, imageRefs(set.images), Array.isArray(set.options) ? set.options.map(String) : [], Array.isArray(set.tags) ? set.tags.map(String) : []);
      }
    }
    for (const q of Array.isArray(part.questions) ? part.questions : []) {
      if (String(q?.id) !== itemId) continue;
      const options = Array.isArray(q.options) ? q.options : Array.isArray(q.choices) ? q.choices : [];
      if (q.type === "written" || (!options.length && (q.rubric || q.modelAnswer || q.prompt))) return written(q);
      return mcq(q);
    }
    for (const p of Array.isArray(part.prompts) ? part.prompts : []) {
      if (String(p?.id) === itemId) return written(p);
    }
  }
  return null;
}

async function buildNote(
  r: Resolver,
  args: {
    identitySeed: string;
    raw: RawItem;
    category: "free" | "paid";
    title: string;
    deckParts: string[];
    sourceUrl: string;
    mediaCategory: string;
    packPath: string;
    extraTags: string[];
  },
): Promise<AnkiNotePayload | { reason: string }> {
  const { raw } = args;
  const allText = [raw.stem, ...(raw.choices ?? []), raw.answer ?? "", raw.explanation ?? ""].join("\n");
  if (!raw.stem.trim()) return { reason: "empty" };
  if (byteLength(allText) > r.limits.cardTextBytes) return { reason: "card_too_large" };
  if (raw.kind === "mcq" && (!(raw.choices?.length) || !(raw.correct?.length))) return { reason: "invalid_question" };

  const wantedRefs: ImageRef[] = [
    ...raw.images,
    ...raw.explanationImages,
    ...(raw.choiceImages ?? []).flat(),
    ...textMediaRefs(allText).map((src) => ({ src })),
    ...(raw.audio ? [{ src: raw.audio }] : []),
  ];
  const mediaByRef = new Map<string, MediaDescriptor>();
  const media: MediaDescriptor[] = [];
  for (const ref of wantedRefs) {
    if (media.length >= r.limits.imagesPerCard) break;
    if (mediaByRef.has(ref.src)) continue;
    const found = await mediaDescriptor(r, args.mediaCategory, args.packPath, ref.src, ref.alt, args.category);
    if (!found) continue;
    // Same filename, different object (hash-prefix collision): rename
    // deterministically instead of silently dropping one image.
    let descriptor = found;
    if (media.some((m) => m.filename === descriptor.filename && m.key !== descriptor.key)) {
      const dot = descriptor.filename.lastIndexOf(".");
      const stem = dot > 0 ? descriptor.filename.slice(0, dot) : descriptor.filename;
      const ext = dot > 0 ? descriptor.filename.slice(dot) : "";
      let suffix = 2;
      while (media.some((m) => m.filename === `${stem}-${suffix}${ext}`)) suffix += 1;
      descriptor = { ...descriptor, filename: `${stem}-${suffix}${ext}` };
    }
    mediaByRef.set(ref.src, descriptor);
    if (!media.some((m) => m.filename === descriptor.filename)) media.push(descriptor);
  }
  const nameFor = (ref: string) => mediaByRef.get(ref)?.filename ?? null;
  const imageHtml = (refs: ImageRef[]) => refs.map((ref) => {
    const descriptor = mediaByRef.get(ref.src);
    if (!descriptor) return "";
    const caption = ref.caption ? `<br><i>${escapeHtml(ref.caption)}</i>` : "";
    return `<br><img src="${escapeHtml(descriptor.filename)}" alt="${escapeHtml(ref.alt ?? descriptor.alt ?? "")}">${caption}`;
  }).join("");
  const identity = `osler:${args.identitySeed}`;
  const identityTag = `osler-id-${[...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity)))].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 24)}`;
  const contentHash = await sha256(JSON.stringify([raw.kind, raw.stem, raw.choices ?? [], raw.correct ?? [], raw.answer ?? "", raw.explanation ?? "", media.map((m) => m.hash)]));
  const sourceHtml = `<a href="${escapeHtml(args.sourceUrl)}">Osler</a>`;
  let fields: string[];
  if (raw.kind === "mcq") {
    const choicesHtml = (raw.choices ?? []).map((choice, i) => {
      const imgs = imageHtml(raw.choiceImages?.[i] ?? []);
      return `<button class="osler-choice" type="button"><span>${String.fromCharCode(65 + i)}. </span>${renderAnkiField(choice, nameFor)}${imgs}</button>`;
    }).join("\n");
    fields = [
      wrapField(renderAnkiField(raw.stem, nameFor) + imageHtml(raw.images), raw.stem),
      `<div${dirAttr((raw.choices ?? []).join(" "))}>${choicesHtml}</div>`,
      (raw.correct ?? []).join(","),
      wrapField(renderAnkiField(raw.answer ?? "", nameFor), raw.answer ?? ""),
      wrapField(renderAnkiField(raw.explanation ?? "", nameFor), raw.explanation ?? ""),
      imageHtml(raw.explanationImages),
      sourceHtml,
      "",
      identity,
      contentHash,
    ];
  } else if (raw.kind === "written") {
    fields = [
      wrapField(renderAnkiField(raw.stem, nameFor), raw.stem),
      wrapField(renderAnkiField(raw.answer ?? "", nameFor), raw.answer ?? ""),
      wrapField(renderAnkiField(raw.explanation ?? "", nameFor), raw.explanation ?? ""),
      imageHtml([...raw.images, ...raw.explanationImages]),
      sourceHtml,
      "",
      identity,
      contentHash,
    ];
  } else {
    const audio = raw.audio ? mediaByRef.get(raw.audio) : null;
    fields = [
      wrapField(renderAnkiField(raw.stem, nameFor) + imageHtml(raw.images), raw.stem),
      wrapField(renderAnkiField(raw.answer ?? "", nameFor) + imageHtml(raw.explanationImages) + (audio ? `<br>[sound:${audio.filename}]` : ""), raw.answer ?? ""),
    ];
  }
  const bytes = fields.reduce((sum, field) => sum + byteLength(field), 0)
    + media.reduce((sum, item) => sum + item.bytes, 0);
  if (r.limits.batchBytes > 0 && bytes > r.limits.batchBytes) return { reason: "card_too_large" };
  const clozeOrds = raw.kind === "cloze"
    ? [...new Set([...raw.stem.matchAll(/\{\{c(\d+)::/g)].map((m) => Math.max(0, Number(m[1]) - 1)))].sort((a, b) => a - b)
    : undefined;
  return {
    identity,
    guidSeed: args.identitySeed,
    model: raw.kind,
    fields,
    tags: [...new Set(["osler", identityTag, ...args.extraTags, ...raw.tags].map((t) => t.trim().replace(/\s+/g, "-")).filter(Boolean))].slice(0, 50),
    defaultDeck: deckName(args.deckParts),
    category: args.category,
    title: args.title,
    sourceUrl: args.sourceUrl,
    contentHash,
    media,
    bytes,
    clozeOrds,
  };
}

async function resolvePackRef(r: Resolver, ref: Extract<AnkiRef, { kind: "question" | "flashcard" }>): Promise<AnkiNotePayload | { reason: string }> {
  const category = ref.kind === "flashcard" ? "flashcard" : "qbank";
  const leaves = await leavesFor(r, category);
  if (!leaves) return { reason: "not_found" };
  const wantedPath = (ref.path ?? "").replace(/^\/+|\/+$/g, "");
  const leaf = leaves.find((entry) => (ref.uid && entry.uid === ref.uid) || (wantedPath && entry.path === wantedPath));
  if (!leaf) return { reason: "not_found" };
  if (ref.kind === "question" && !(await trackerVerified(r, leaf.uid || ref.uid, ref.id))) {
    return { reason: "not_wrong_or_flagged" };
  }
  const access = await packCategory(r, category, leaf);
  if (!access.allowed) return { reason: "not_entitled" };
  const parts = await packParts(r, category, leaf);
  const raw = findPackItem(parts, category, ref.id);
  if (!raw) return { reason: "not_found" };
  return buildNote(r, {
    identitySeed: `${r.cohortId}:${category}:${leaf.path}:${ref.id}`,
    raw,
    category: access.paid ? "paid" : "free",
    title: leaf.title,
    deckParts: [...leaf.titles, ...(raw.chapter ? [raw.chapter] : [])],
    sourceUrl: sourceLink(r.ctx, category, leaf.uid || ref.uid, ref.id),
    mediaCategory: category,
    packPath: leaf.path,
    extraTags: leaf.tags,
  });
}

async function resolveBankRef(r: Resolver, ref: Extract<AnkiRef, { kind: "bank-question" }>): Promise<AnkiNotePayload | { reason: string }> {
  const bank = await r.ctx.env.DB.prepare(
    "SELECT * FROM question_banks WHERE id = ? AND status = 'open'",
  ).bind(ref.bankId).first<QuestionBankRow>().catch(() => null);
  if (!bank || bank.cohort_id !== r.cohortId) return { reason: "not_found" };
  if (!bankVisibleToSemester(bank, {
    semester: r.semesterId,
    isAdmin: isStaffRole(r.ctx.session.user.role),
    isStaff: isStaffRole(r.ctx.session.user.role),
  })) return { reason: "not_found" };
  let paid = false;
  if (bank.paid_pack_id) {
    paid = true;
    if (!isStaffRole(r.ctx.session.user.role)) {
      const rows = await readEntitlementsForUser(r.ctx.env.DB, r.ctx.session.user.id, r.cohortId, r.semesterId);
      const access = resolveAccess(rows, billingSettings(), now());
      if (!access.packs.has(bank.paid_pack_id)) return { reason: "not_found" };
    }
  }
  const bankDb = questionBankDb(r.ctx.rawEnv, bank.db_binding) ?? questionBankDb(r.ctx.env, bank.db_binding);
  if (!bankDb || !QUESTION_BANK_TABLE_PATTERN.test(bank.table_name)) return { reason: "not_found" };
  const row = await bankDb.prepare(
    `SELECT id, stem, options, correct, multiple, explanation, tags, chapter, exhibits
       FROM ${bank.table_name} WHERE id = ? AND status = 'published'`,
  ).bind(ref.id).first<any>().catch(() => null);
  if (!row) return { reason: "not_found" };
  const options = parseJson<any[]>(row.options, []).map(String);
  const correctRaw = parseJson<any>(row.correct, row.correct);
  const correct = (Array.isArray(correctRaw) ? correctRaw : [correctRaw])
    .map(Number).filter((n: number) => Number.isInteger(n) && n >= 0 && n < options.length);
  const exhibits = parseJson<any[]>(row.exhibits, []);
  const exhibitText = exhibits.map((e) => [text(e?.title, 500), text(e?.content, 20_000)].filter(Boolean).join("\n")).filter(Boolean).join("\n\n");
  const exhibitImages = exhibits.flatMap((e) => [...imageRefs(e?.images), ...(typeof e?.src === "string" && e?.type === "image" ? [{ src: e.src }] : [])]);
  const raw: RawItem = {
    kind: "mcq",
    stem: [exhibitText, text(row.stem)].filter(Boolean).join("\n\n"),
    choices: options,
    correct,
    answer: correct.map((i) => options[i]).filter(Boolean).join("; "),
    explanation: text(row.explanation),
    images: exhibitImages,
    explanationImages: [],
    tags: parseJson<any[]>(row.tags, []).map(String),
    chapter: text(row.chapter, 300) || undefined,
  };
  return buildNote(r, {
    identitySeed: `${r.cohortId}:bank:${bank.slug}:${ref.id}`,
    raw,
    category: paid ? "paid" : "free",
    title: bank.name,
    deckParts: [bank.name, ...(raw.chapter ? [raw.chapter] : [])],
    sourceUrl: sourceLink(r.ctx, "bank", bank.id, ref.id),
    mediaCategory: "qbank",
    packPath: bank.media_prefix ?? "",
    extraTags: [],
  });
}

function parseRefs(raw: unknown): AnkiRef[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_REFS) return null;
  const refs: AnkiRef[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!isRecord(entry)) return null;
    const kind = entry.kind;
    const itemId = cleanId(entry.id);
    if (!itemId) return null;
    let ref: AnkiRef;
    if (kind === "question" || kind === "flashcard") {
      const uid = cleanId(entry.uid);
      const path = cleanId(entry.path, 1000) || undefined;
      if (!uid && !path) return null;
      ref = { kind, uid, path, id: itemId };
    } else if (kind === "bank-question") {
      const bankId = cleanId(entry.bankId);
      if (!bankId) return null;
      ref = { kind, bankId, id: itemId };
    } else return null;
    const key = JSON.stringify(ref);
    if (!seen.has(key)) { seen.add(key); refs.push(ref); }
  }
  return refs;
}

interface ResolvedBatch {
  notes: AnkiNotePayload[];
  excluded: ExcludedRef[];
  freeCount: number;
  paidCount: number;
  bytes: number;
  budgetExceeded: boolean;
  batches: Array<{ refs: AnkiRef[]; freeCount: number; paidCount: number; bytes: number }>;
}

async function resolveRefs(
  ctx: AnkiRouteCtx,
  refs: AnkiRef[],
  limits: AnkiExportLimits,
  opts: { verifyTracker?: boolean; resolution?: string; preview?: boolean } = {},
): Promise<ResolvedBatch> {
  const resolver: Resolver = {
    ctx,
    limits,
    cohortId: ctx.cohortId ?? ctx.env.COHORT ?? DEFAULT_COHORT,
    semesterId: ctx.semesterId ?? ctx.env.SEMESTER ?? null,
    manifests: new Map(),
    packs: new Map(),
    mediaCache: new Map(),
    accessCache: new Map(),
    progress: null,
    verifyTracker: opts.verifyTracker === true,
    resolution: opts.resolution === "accumulate" ? "accumulate" : "override",
    mediaMode: opts.preview ? "head" : "body",
    // One request resolves a whole selection the dialog then splits
    // into batches, so the budget spans several batches — but it is a
    // hard cumulative bound, not per-card: past it, resolution stops
    // instead of downloading every remaining pack/media body.
    budgetLimit: Math.min(200 * 1024 * 1024, Math.max(100 * 1024 * 1024, limits.batchBytes * 2)),
    budgetUsed: 0,
    budgetExceeded: false,
  };
  const notes: AnkiNotePayload[] = [];
  const excluded: ExcludedRef[] = [];
  const noteRefs: AnkiRef[] = [];
  const seenIdentities = new Set<string>();
  for (const ref of refs) {
    if (resolver.budgetExceeded) {
      excluded.push({ ref, reason: "budget_exceeded" });
      continue;
    }
    const result = ref.kind === "bank-question"
      ? await resolveBankRef(resolver, ref)
      : await resolvePackRef(resolver, ref);
    if ("reason" in result) {
      excluded.push({ ref, reason: result.reason });
    } else if (seenIdentities.has(result.identity)) {
      // Same item reached by uid and by path alias (or listed twice
      // under different spellings): one note, one quota charge.
      excluded.push({ ref, reason: "duplicate" });
    } else {
      seenIdentities.add(result.identity);
      notes.push(result);
      noteRefs.push(ref);
      // Media bytes were charged as they were headed/downloaded;
      // charge the card text here so text-only selections are bounded too.
      chargeBudget(resolver, result.bytes - result.media.reduce((sum, m) => sum + m.bytes, 0));
    }
  }
  // Automatic splitting by per-category batch count and batch bytes.
  const batches: ResolvedBatch["batches"] = [];
  let current: ResolvedBatch["batches"][number] = { refs: [], freeCount: 0, paidCount: 0, bytes: 0 };
  notes.forEach((note, i) => {
    const nextFree = current.freeCount + (note.category === "free" ? 1 : 0);
    const nextPaid = current.paidCount + (note.category === "paid" ? 1 : 0);
    const nextBytes = current.bytes + note.bytes;
    const over = current.refs.length > 0 && (
      nextFree > limits.freeBatch || nextPaid > limits.paidBatch
      || (limits.batchBytes > 0 && nextBytes > limits.batchBytes)
    );
    if (over) {
      batches.push(current);
      current = { refs: [], freeCount: 0, paidCount: 0, bytes: 0 };
    }
    current.refs.push(noteRefs[i]);
    if (note.category === "free") current.freeCount += 1; else current.paidCount += 1;
    current.bytes += note.bytes;
  });
  if (current.refs.length) batches.push(current);
  return {
    notes,
    excluded,
    freeCount: notes.filter((n) => n.category === "free").length,
    paidCount: notes.filter((n) => n.category === "paid").length,
    bytes: notes.reduce((sum, n) => sum + n.bytes, 0),
    budgetExceeded: resolver.budgetExceeded,
    batches,
  };
}

function batchRefusal(batch: ResolvedBatch, limits: AnkiExportLimits, usage: Usage, attestedExisting: Set<string>): string | null {
  if (!batch.notes.length) return "No exportable cards in this selection";
  if (limits.freeBatch === 0 && batch.freeCount > 0) return "Free-content Anki export is disabled by the instance admin";
  if (limits.paidBatch === 0 && batch.paidCount > 0) return "Paid-content Anki export is disabled by the instance admin";
  if (batch.budgetExceeded) return "This selection is too large to export at once; split it into smaller selections.";
  // A total past the per-batch limit is NOT a refusal: preview splits
  // it and the dialog reserves/downloads batch by batch. Refusal is
  // only for a single batch that cannot fit (splitting already
  // guarantees this unless a limit is degenerate) or the daily cap.
  const unsplittable = batch.batches.some((entry) =>
    entry.freeCount > limits.freeBatch || entry.paidCount > limits.paidBatch
    || (limits.batchBytes > 0 && entry.bytes > limits.batchBytes && entry.refs.length === 1));
  if (unsplittable) return "A single card exceeds the per-batch export limit set by the instance admin.";
  const newFree = batch.notes.filter((n) => n.category === "free" && !attestedExisting.has(n.identity)).length;
  const newPaid = batch.notes.filter((n) => n.category === "paid" && !attestedExisting.has(n.identity)).length;
  if (newFree > usage.freeRemaining) return `Daily free limit reached: ${usage.freeRemaining} remaining, resets ${new Date(usage.resetAt).toISOString()}`;
  if (newPaid > usage.paidRemaining) return `Daily paid limit reached: ${usage.paidRemaining} remaining, resets ${new Date(usage.resetAt).toISOString()}`;
  return null;
}

/**
 * The governance gate every Anki door re-checks, including the
 * reservation doors: plugins enabled, Anki enabled for the scope,
 * osler.anki not revoked, its trust level allowed, the install still
 * present and enabled, and export.anki consented (the last four via
 * enabledInstall + the permission check). A reservation deliberately
 * survives subscription expiry, but never an admin kill switch or an
 * uninstall/disable. Scope defaults to the request's; reservation
 * doors pass the reservation's own cohort/semester.
 */
async function requireAnkiInstall(
  ctx: AnkiRouteCtx,
  cohortId: string | null = ctx.cohortId,
  semesterId: string | null = ctx.semesterId,
): Promise<Response | null> {
  const settings = pluginSettings();
  if (!settings.enabled) return json({ error: "Plugins are disabled on this instance", code: "plugins_disabled" }, 403, ctx.origin, ctx.log);
  const limits = effectiveAnkiLimits(settings, cohortId, semesterId);
  if (!limits.enabled) return json({ error: "Anki export is disabled on this instance", code: "anki_disabled" }, 403, ctx.origin, ctx.log);
  const install = await enabledInstall(ctx.env, ctx.session.user.id, "osler.anki");
  if (!install || !install.permissions.includes("export.anki")) {
    return json({ error: "Enable the Anki export plugin in Settings → Plugins first", code: "anki_not_enabled" }, 403, ctx.origin, ctx.log);
  }
  return null;
}

function limitsFor(ctx: AnkiRouteCtx): AnkiExportLimits {
  return effectiveAnkiLimits(pluginSettings(), ctx.cohortId, ctx.semesterId);
}

async function sweepReservations(env: Env): Promise<void> {
  await env.DB.prepare(
    "UPDATE anki_export_reservations SET status = 'expired', payload_json = '{}' WHERE status = 'reserved' AND expires_at <= ?",
  ).bind(now()).run().catch(() => undefined);
  await env.DB.prepare(
    "UPDATE anki_export_reservations SET payload_json = '{}' WHERE status = 'completed' AND expires_at <= ? AND payload_json != '{}'",
  ).bind(now()).run().catch(() => undefined);
  // Settled rows are history: prune past 30 days so the table does
  // not grow forever. Reserved rows are never pruned here.
  await env.DB.prepare(
    `DELETE FROM anki_export_reservations WHERE id IN (
       SELECT id FROM anki_export_reservations
        WHERE status IN ('completed', 'expired') AND created_at < ?
        LIMIT 500)`,
  ).bind(now() - 30 * 24 * 60 * 60 * 1000).run().catch(() => undefined);
  // Daily counters are read for today only, yet a row per student per
  // day per category accumulated forever. 40 days matches the daily
  // counters retention elsewhere; bounded like the prune above.
  await env.DB.prepare(
    `DELETE FROM anki_export_counters WHERE (user_id, day, category) IN (
       SELECT user_id, day, category FROM anki_export_counters
        WHERE updated_at < ?
        LIMIT 500)`,
  ).bind(now() - 40 * 24 * 60 * 60 * 1000).run().catch(() => undefined);
}

interface ReservationRow {
  id: string;
  user_id: string;
  cohort_id: string;
  semester_id: string | null;
  payload_json: string;
  free_count: number;
  paid_count: number;
  status: string;
  created_at: number;
  expires_at: number;
  completed_at: number | null;
}

async function getReservation(ctx: AnkiRouteCtx, reservationId: string): Promise<ReservationRow | null> {
  await sweepReservations(ctx.env);
  return ctx.env.DB.prepare(
    "SELECT * FROM anki_export_reservations WHERE id = ? AND user_id = ?",
  ).bind(reservationId, ctx.session.user.id).first<ReservationRow>();
}

export async function handleAnkiRoutes(ctx: AnkiRouteCtx): Promise<Response | null> {
  const { request, env, session, url, origin, log } = ctx;
  const path = url.pathname;
  const pluginContent = path.match(/^\/v1\/plugins\/([^/]+)\/content$/);
  if (path !== "/v1/anki" && !path.startsWith("/v1/anki/") && !pluginContent) return null;
  await ensurePluginSchema(env);
  const userId = session.user.id;
  const limits = limitsFor(ctx);
  const body = async () => (await readJson(request).catch(bodyFallback(null))) as Record<string, unknown> | null;

  if (request.method === "GET" && path === "/v1/anki/status") {
    const install = await enabledInstall(env, userId, "osler.anki").catch(() => null);
    const usage = await usageFor(env, userId, limits).catch(() => null);
    return json({
      ok: true,
      pluginsEnabled: pluginSettings().enabled,
      enabled: limits.enabled,
      installed: !!install,
      limits,
      usage,
      models: OSLER_ANKI_MODELS,
      reservationTtlMs: RESERVATION_TTL_MS,
    }, 200, origin, log);
  }

  // Bounded plugin content read: entitled content only, small batches, no
  // whole-bank/course extraction. Paid needs its own permission.
  if (pluginContent && request.method === "POST") {
    const pluginId = safeDecodePathSegment(pluginContent[1]);
    if (!pluginSettings().enabled) return json({ error: "Plugins are disabled on this instance", code: "plugins_disabled" }, 403, origin, log);
    if (!limits.enabled) return json({ error: "Anki export is disabled on this instance", code: "anki_disabled" }, 403, origin, log);
    const install = await enabledInstall(env, userId, pluginId);
    if (!install) return json({ error: "Plugin not found" }, 404, origin, log);
    // Consented (stored) permissions, not whatever the manifest now claims.
    const permissions = install.permissions as PluginPermission[];
    if (!permissions.includes("content.read")) return json({ error: "Plugin lacks content.read", code: "permission_denied" }, 403, origin, log);
    const input = await body();
    const refs = parseRefs(input?.refs);
    if (!refs || refs.length > 10) return json({ error: "refs must name 1-10 items", code: "invalid_refs" }, 400, origin, log);
    const batch = await resolveRefs(ctx, refs, { ...limits, imagesPerCard: 0, imageBytes: 0 });
    if (batch.freeCount > limits.freeBatch || batch.paidCount > limits.paidBatch) {
      return json({ error: "Content read exceeds the per-batch limit", code: "anki_limit" }, 409, origin, log);
    }
    if (batch.paidCount > 0 && !permissions.includes("content.readPaid")) {
      return json({ error: "Plugin lacks content.readPaid", code: "permission_denied" }, 403, origin, log);
    }
    const items = batch.notes.map((note) => ({
      identity: note.identity,
      model: note.model,
      category: note.category,
      title: note.title,
      sourceUrl: note.sourceUrl,
      fields: note.fields,
      tags: note.tags,
    }));
    if (byteLength(JSON.stringify(items)) > 256 * 1024) {
      return json({ error: "Content response would exceed 256KB; request fewer items", code: "too_large" }, 413, origin, log);
    }
    // Content fields leave the server here, so this door shares the Anki
    // daily accounting: without it, 10-item reads at the plugins rate
    // bucket would extract paid content far past the export limit.
    const claimed = await claimDelivery(env, userId, limits, batch.notes);
    if (!claimed) {
      return json({ error: "Daily content limit reached for this plugin read", code: "anki_limit" }, 409, origin, log);
    }
    await auditLog(env, userId, "plugin_content_read", pluginId, { count: items.length, paid: batch.paidCount, ...claimed }, log);
    return json({ ok: true, items, excluded: batch.excluded }, 200, origin, log);
  }

  if (request.method === "POST" && (path === "/v1/anki/preview" || path === "/v1/anki/reserve")) {
    const refusal = await requireAnkiInstall(ctx);
    if (refusal) return refusal;
    const input = await body();
    if (!input) return json({ error: "Invalid JSON body" }, 400, origin, log);
    const refs = parseRefs(input.refs);
    if (!refs) return json({ error: `refs must name 1-${MAX_REFS} items`, code: "invalid_refs" }, 400, origin, log);
    const batch = await resolveRefs(ctx, refs, limits, {
      verifyTracker: input.verifyTracker === true,
      resolution: typeof input.resolution === "string" ? input.resolution : undefined,
      preview: path === "/v1/anki/preview",
    });
    const usage = await usageFor(env, userId, limits);
    // Quota trusts only the server ledger. The client's existingIdentities
    // still drives its update/skip/copy choice in the dialog, but a forged
    // list must not turn new paid cards into free re-exports.
    const attestedExisting = input.existingPolicy === "copy"
      ? new Set<string>()
      : await knownExported(env, userId, batch.notes);
    const summary = {
      ok: true,
      count: batch.notes.length,
      freeCount: batch.freeCount,
      paidCount: batch.paidCount,
      bytes: batch.bytes,
      excluded: batch.excluded,
      batches: batch.batches,
      limits,
      usage,
      decks: [...new Set(batch.notes.map((n) => n.defaultDeck))],
      sample: batch.notes.slice(0, 3).map((n) => ({ identity: n.identity, title: n.title, model: n.model, category: n.category, defaultDeck: n.defaultDeck })),
      notesMeta: batch.notes.map((n) => ({ identity: n.identity, title: n.title, model: n.model, category: n.category, defaultDeck: n.defaultDeck, contentHash: n.contentHash })),
    };
    if (path === "/v1/anki/preview") {
      return json({ ...summary, refusal: batchRefusal(batch, limits, usage, attestedExisting) }, 200, origin, log);
    }
    const refusalText = batchRefusal(batch, limits, usage, attestedExisting);
    if (refusalText) return json({ error: refusalText, code: "anki_limit", ...summary }, 409, origin, log);
    await sweepReservations(env);
    const copy = input.existingPolicy === "copy";
    const notes = batch.notes.map((note) => copy
      ? { ...note, identity: `${note.identity}:copy:${id()}`, guidSeed: `${note.guidSeed}:copy:${id()}` }
      : note);
    const reservationId = id();
    const createdAt = now();
    const payload: ReservationPayload = {
      version: 1, notes, excluded: batch.excluded,
      // Already counted at reserve: complete/.apkg must not count again.
      countedIdentities: notes.map((n) => n.identity),
      apkgCounted: true,
    };
    // Cap inside the INSERT, before the quota claim: count-then-insert
    // with the claim awaited between let concurrent reserves both
    // read 4 active and land at 6, and refusing after the claim
    // would burn quota for notes never delivered.
    const inserted = await env.DB.prepare(
      `INSERT INTO anki_export_reservations
         (id, user_id, cohort_id, semester_id, payload_json, free_count, paid_count, status, created_at, expires_at)
       SELECT ?, ?, ?, ?, ?, 0, 0, 'reserved', ?, ?
        WHERE (SELECT COUNT(*) FROM anki_export_reservations
                WHERE user_id = ? AND status = 'reserved' AND expires_at > ?) < ${MAX_ACTIVE_RESERVATIONS}`,
    ).bind(
      reservationId, userId, ctx.cohortId ?? env.COHORT ?? DEFAULT_COHORT, ctx.semesterId ?? env.SEMESTER ?? null,
      JSON.stringify(payload), createdAt, createdAt + RESERVATION_TTL_MS,
      userId, createdAt,
    ).run();
    if (Number(inserted.meta?.changes ?? 0) === 0) {
      return json({ error: "Too many unfinished Anki exports; finish or wait for one to expire", code: "too_many_reservations" }, 409, origin, log);
    }
    // The reserve response carries the full note fields, so quota is
    // claimed now, not on the client's later complete attestation.
    // Any claim failure deletes the just-inserted row: no orphan
    // payload (full card fields) may outlive a refused reserve.
    let claimed: { countedFree: number; countedPaid: number } | null;
    try {
      claimed = await claimDelivery(env, userId, limits, notes);
    } catch {
      await env.DB.prepare("DELETE FROM anki_export_reservations WHERE id = ? AND user_id = ?")
        .bind(reservationId, userId).run().catch(() => undefined);
      return json({ error: "Anki export could not be reserved; try again", code: "reserve_failed" }, 500, origin, log);
    }
    if (!claimed) {
      await env.DB.prepare("DELETE FROM anki_export_reservations WHERE id = ? AND user_id = ?")
        .bind(reservationId, userId).run();
      return json({ error: "Daily Anki export limit reached", code: "anki_limit", ...summary }, 409, origin, log);
    }
    await auditLog(env, userId, "anki_export_reserved", reservationId, {
      count: notes.length, free: batch.freeCount, paid: batch.paidCount, bytes: batch.bytes, ...claimed,
    }, log);
    return json({
      ...summary,
      reservationId,
      expiresAt: createdAt + RESERVATION_TTL_MS,
      notes,
      models: OSLER_ANKI_MODELS,
    }, 200, origin, log);
  }

  const reservationMatch = path.match(/^\/v1\/anki\/reservations\/([^/]+)\/(complete|apkg|media\/(.+))$/);
  if (reservationMatch) {
    const reservationId = safeDecodePathSegment(reservationMatch[1]);
    const action = reservationMatch[2];
    const row = await getReservation(ctx, reservationId);
    if (!row || row.expires_at <= now()) return json({ error: "Export not found or expired", code: "reservation_expired" }, 404, origin, log);
    // Governance is re-checked at every reservation door, not only at
    // reserve: disabling plugins/Anki, revoking osler.anki, narrowing
    // trust, or the student disabling/uninstalling it must stop a
    // reserved export completing/downloading. Entitlement/subscription
    // is deliberately NOT re-checked — finishing after expiry is the
    // reservation's purpose.
    const governance = await requireAnkiInstall(ctx, row.cohort_id, row.semester_id);
    if (governance) return governance;
    const payload = parseJson<ReservationPayload>(row.payload_json, { version: 1, notes: [], excluded: [] });
    if (!payload.notes?.length) return json({ error: "Export not found or expired", code: "reservation_expired" }, 404, origin, log);

    if (request.method === "GET" && action.startsWith("media/")) {
      const filename = safeDecodePathSegment(reservationMatch[3] ?? "");
      const descriptor = payload.notes.flatMap((n) => n.media).find((m) => m.filename === filename);
      if (!descriptor || !descriptor.key.startsWith("content-files/")
        || descriptor.key.split("/").includes("..")) {
        return json({ error: "Media not found" }, 404, origin, log);
      }
      const scoped = withScope(ctx.rawEnv, { cohortId: row.cohort_id, semesterId: row.semester_id });
      const object = await scoped.CONTENT?.get(descriptor.key);
      if (!object) return json({ error: "Media not found" }, 404, origin, log);
      // Serve exactly the object that was authorized at reserve: a
      // same-key replacement of a different size is not that object.
      if (typeof descriptor.bytes === "number" && object.size !== descriptor.bytes) {
        return json({ error: "Media changed since this export was reserved", code: "media_changed" }, 409, origin, log);
      }
      // The descriptor type came from the stored object's metadata —
      // the uploader's word. Serve it through the same decision as
      // every other stored object: active types download, SVG renders
      // under its script-refusing policy.
      const serve = contentServeDecision(descriptor.contentType, descriptor.key);
      return new Response(object.body, {
        status: 200,
        headers: {
          "content-type": serve.contentType,
          ...(serve.contentDisposition ? { "content-disposition": serve.contentDisposition } : {}),
          ...(serve.contentSecurityPolicy ? { "content-security-policy": serve.contentSecurityPolicy } : {}),
          "content-length": String(object.size),
          "cache-control": "private, no-store",
          "x-content-type-options": "nosniff",
        },
      });
    }

    if (request.method === "POST" && action === "complete") {
      const alreadyCompleted = async () => {
        const stored = isRecord(payload.completion) ? payload.completion : {};
        const summary: Record<string, number> = { created: 0, copy: 0, updated: 0, skipped: 0, failed: 0 };
        for (const key of Object.keys(summary)) {
          if (typeof stored[key] === "number") summary[key] = stored[key] as number;
        }
        return json({
          ok: true, alreadyCompleted: true, summary, countedFree: 0, countedPaid: 0,
          usage: await usageFor(env, userId, limits),
        }, 200, origin, log);
      };
      // Completion is single-use: a repeat (final or not) returns the
      // stored result and never resurrects, recounts, re-audits or
      // re-emits anki.exported.
      if (row.status === "completed") return alreadyCompleted();
      const input = await body();
      const outcomes = Array.isArray(input?.outcomes) ? input.outcomes : [];
      const counted = new Set(payload.countedIdentities ?? []);
      const byIdentity = new Map(payload.notes.map((n) => [n.identity, n]));
      const newlyCounted: AnkiNotePayload[] = [];
      let countedFree = 0;
      let countedPaid = 0;
      const summary: Record<string, number> = { created: 0, copy: 0, updated: 0, skipped: 0, failed: 0 };
      const seenOutcomes = new Set<string>();
      for (const entry of outcomes.slice(0, MAX_REFS)) {
        if (!isRecord(entry)) continue;
        const identity = cleanId(entry.identity, 1000);
        const outcome = cleanId(entry.outcome, 32);
        const note = byIdentity.get(identity);
        if (!note || !(outcome in summary) || seenOutcomes.has(identity)) continue;
        seenOutcomes.add(identity);
        summary[outcome] += 1;
        if ((outcome === "created" || outcome === "copy") && !counted.has(identity)) {
          counted.add(identity);
          newlyCounted.push(note);
          if (note.category === "free") countedFree += 1; else countedPaid += 1;
        }
      }
      payload.countedIdentities = [...counted];
      payload.completion = { ...summary, countedFree, countedPaid, at: now() };
      const final = input?.final !== false;
      // The conditional UPDATE is the single-use gate: only the
      // request that moves reserved -> completed (or, for a partial
      // final:false, wins the payload compare-and-swap) may count,
      // audit and emit. Concurrent/repeated completes lose here.
      const transition = final
        ? await env.DB.prepare(
          `UPDATE anki_export_reservations
              SET payload_json = ?, status = 'completed', completed_at = ?
            WHERE id = ? AND user_id = ? AND status = 'reserved'`,
        ).bind(JSON.stringify(payload), now(), reservationId, userId).run()
        : await env.DB.prepare(
          `UPDATE anki_export_reservations
              SET payload_json = ?
            WHERE id = ? AND user_id = ? AND status = 'reserved' AND payload_json = ?`,
        ).bind(JSON.stringify(payload), reservationId, userId, row.payload_json).run();
      if ((transition.meta?.changes ?? 0) !== 1) {
        const current = await getReservation(ctx, reservationId);
        if (current?.status === "completed") {
          const currentPayload = parseJson<ReservationPayload>(current.payload_json, payload);
          payload.completion = currentPayload.completion;
          return alreadyCompleted();
        }
        return json({ error: "This export was updated concurrently; retry", code: "reservation_conflict" }, 409, origin, log);
      }
      const day = ankiDay(row.created_at, limits.timezone);
      await bumpCounter(env, userId, day, "free", countedFree);
      await bumpCounter(env, userId, day, "paid", countedPaid);
      if (newlyCounted.length) {
        const at = now();
        const statements = [];
        for (const note of newlyCounted) {
          statements.push(env.DB.prepare(
            `INSERT INTO anki_exported_identities (user_id, identity_hash, category, first_exported_at)
             VALUES (?, ?, ?, ?) ON CONFLICT(user_id, identity_hash) DO NOTHING`,
          ).bind(userId, await identityHash(note.identity), note.category, at));
        }
        await env.DB.batch(statements).catch(() => undefined);
      }
      await auditLog(env, userId, "anki_export_completed", reservationId, { ...summary, countedFree, countedPaid }, log);
      await emitPluginEvent(env, userId, "anki.exported", {
        reservationId, ...summary, free: countedFree, paid: countedPaid,
      }, ctx.waitUntil).catch(() => 0);
      return json({ ok: true, summary, countedFree, countedPaid, usage: await usageFor(env, userId, limits) }, 200, origin, log);
    }

    if (request.method === "POST" && action === "apkg") {
      const input = await body().catch(() => null);
      const deckMode = input?.deckMode === "single" ? "single" : "structure";
      const singleDeck = cleanId(input?.deckName, 300).replace(/::/g, ":").trim();
      if (deckMode === "single" && !singleDeck) {
        return json({ error: "deckName is required for a single-deck .apkg", code: "invalid_deck" }, 400, origin, log);
      }
      const scoped = withScope(ctx.rawEnv, { cohortId: row.cohort_id, semesterId: row.semester_id });
      // Unique media by object key, with the total declared size
      // capped before any body is downloaded.
      const descriptors = new Map<string, MediaDescriptor>();
      for (const note of payload.notes) {
        for (const descriptor of note.media) {
          if (!descriptor.key.startsWith("content-files/") || descriptor.key.split("/").includes("..")) {
            return json({ error: "Media not found" }, 404, origin, log);
          }
          if (!descriptors.has(descriptor.key)) descriptors.set(descriptor.key, descriptor);
        }
      }
      const declaredBytes = [...descriptors.values()].reduce((sum, d) => sum + (d.bytes || 0), 0);
      if (declaredBytes > APKG_MEDIA_CAP_BYTES) {
        return json({ error: "This export's media exceeds the .apkg size limit; split the selection", code: "apkg_too_large" }, 413, origin, log);
      }
      const media: ApkgMedia[] = [];
      const finalNameByKey = new Map<string, string>();
      const usedNames = new Map<string, string>();
      let mediaBytes = 0;
      for (const descriptor of descriptors.values()) {
        // Filename collision across different objects: deterministic
        // suffix rename (fields are rewritten below), never a silent skip.
        let filename = descriptor.filename;
        if (usedNames.has(filename) && usedNames.get(filename) !== descriptor.key) {
          const dot = filename.lastIndexOf(".");
          const stem = dot > 0 ? filename.slice(0, dot) : filename;
          const ext = dot > 0 ? filename.slice(dot) : "";
          let suffix = 2;
          while (usedNames.has(`${stem}-${suffix}${ext}`)) suffix += 1;
          filename = `${stem}-${suffix}${ext}`;
        }
        usedNames.set(filename, descriptor.key);
        finalNameByKey.set(descriptor.key, filename);
        const object = await scoped.CONTENT?.get(descriptor.key);
        if (!object) {
          return json({ error: "Media for this export is no longer available", code: "media_unavailable" }, 409, origin, log);
        }
        // Exactly the authorized object: size must match the
        // descriptor recorded at reserve, before and after reading.
        if (typeof descriptor.bytes === "number" && object.size !== descriptor.bytes) {
          return json({ error: "Media changed since this export was reserved", code: "media_changed" }, 409, origin, log);
        }
        mediaBytes += object.size;
        if (mediaBytes > APKG_MEDIA_CAP_BYTES) {
          return json({ error: "This export's media exceeds the .apkg size limit; split the selection", code: "apkg_too_large" }, 413, origin, log);
        }
        const data = new Uint8Array(await object.arrayBuffer());
        if (data.byteLength !== object.size
          || (typeof descriptor.bytes === "number" && data.byteLength !== descriptor.bytes)) {
          return json({ error: "Media changed since this export was reserved", code: "media_changed" }, 409, origin, log);
        }
        media.push({ filename, data });
      }
      const notes: ApkgNote[] = payload.notes.map((note) => {
        let fields = note.fields;
        for (const descriptor of note.media) {
          const finalName = finalNameByKey.get(descriptor.key);
          if (finalName && finalName !== descriptor.filename) {
            fields = fields.map((field) => field
              .split(`src="${descriptor.filename}"`).join(`src="${finalName}"`)
              .split(`[sound:${descriptor.filename}]`).join(`[sound:${finalName}]`));
          }
        }
        return {
          guidSeed: note.guidSeed,
          deckName: deckMode === "single" ? singleDeck : note.defaultDeck,
          type: note.model,
          fields,
          tags: note.tags,
          clozeOrds: note.clozeOrds,
        };
      });
      const built = await buildApkg({ notes, media, nowMs: now() });
      // Legacy reservations (counted at download, not reserve) count
      // exactly once: only the request that wins the reserved ->
      // completed transition counts/audits/emits. Re-downloads of an
      // already-counted or already-completed reservation just serve
      // the file again within its TTL.
      if (!payload.apkgCounted && row.status === "reserved") {
        const counted = new Set(payload.countedIdentities ?? []);
        let countedFree = 0;
        let countedPaid = 0;
        for (const note of payload.notes) {
          if (counted.has(note.identity)) continue;
          counted.add(note.identity);
          if (note.category === "free") countedFree += 1; else countedPaid += 1;
        }
        payload.countedIdentities = [...counted];
        payload.apkgCounted = true;
        payload.completion = { apkg: payload.notes.length, countedFree, countedPaid, at: now() };
        const transition = await env.DB.prepare(
          `UPDATE anki_export_reservations
              SET payload_json = ?, status = 'completed', completed_at = ?
            WHERE id = ? AND user_id = ? AND status = 'reserved'`,
        ).bind(JSON.stringify(payload), now(), reservationId, userId).run();
        if ((transition.meta?.changes ?? 0) === 1) {
          const day = ankiDay(row.created_at, limits.timezone);
          await bumpCounter(env, userId, day, "free", countedFree);
          await bumpCounter(env, userId, day, "paid", countedPaid);
          await auditLog(env, userId, "anki_export_apkg", reservationId, {
            count: payload.notes.length, countedFree, countedPaid, bytes: built.bytes,
          }, log);
          await emitPluginEvent(env, userId, "anki.exported", {
            reservationId, apkg: payload.notes.length, free: countedFree, paid: countedPaid,
          }, ctx.waitUntil).catch(() => 0);
        }
      }
      const blob = new Blob(built.parts as unknown as ArrayBuffer[], { type: "application/octet-stream" });
      return new Response(blob, {
        status: 200,
        headers: {
          "content-type": "application/octet-stream",
          "content-disposition": 'attachment; filename="osler-anki.apkg"',
          "content-length": String(built.bytes),
          "cache-control": "private, no-store",
          "x-osler-card-count": String(built.cardCount),
        },
      });
    }
  }

  return json({ error: "Not found" }, 404, origin, log);
}

/**
 * Uninstall cleanup for osler.anki, for plugins.ts to call inside its
 * uninstall batch: reservations hold full card payloads, so they must
 * not outlive the install. Daily counters and the exported-identity
 * ledger are deliberately NOT deleted here — they are the quota
 * accounting, and wiping them on uninstall would let a student reset
 * the daily limit (and re-export paid cards as "new") by reinstalling.
 * They go only with the account (deleteUserPluginData below).
 */
export function deleteUserAnkiReservations(env: Env, userId: string) {
  return env.DB.prepare("DELETE FROM anki_export_reservations WHERE user_id = ?").bind(userId);
}

/** Account-deletion cleanup for plugin + Anki rows (no FK cascade by design). */
export async function deleteUserPluginData(env: Env, userId: string): Promise<void> {
  await ensurePluginSchema(env).catch(() => undefined);
  const statements = [
    "DELETE FROM plugin_deliveries WHERE user_id = ?",
    "DELETE FROM plugin_webhooks WHERE user_id = ?",
    "DELETE FROM plugin_data WHERE user_id = ?",
    "DELETE FROM plugin_progress_writes WHERE user_id = ?",
    "DELETE FROM plugin_installs WHERE user_id = ?",
    "DELETE FROM plugin_sources WHERE user_id = ?",
    "DELETE FROM anki_export_reservations WHERE user_id = ?",
    "DELETE FROM anki_export_counters WHERE user_id = ?",
    "DELETE FROM anki_exported_identities WHERE user_id = ?",
  ];
  for (const sql of statements) {
    await env.DB.prepare(sql).bind(userId).run().catch(() => undefined);
  }
}
