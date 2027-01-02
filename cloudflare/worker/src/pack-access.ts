// ---------------------------------------------------------------------------
// Who may read which published pack.
//
// Osler sells packs. The rule that decides "may this caller open this pack"
// used to live in exactly one place — the `/v1/content/*` handler — which meant
// every other door onto the same bytes (the search index, the MCP tools, the
// manifests, the edit-event feed) handed out paid content to anyone the content
// gate had let in for free. This module is that rule, once, and the mechanisms
// that make a new door inherit it instead of having to remember it:
//
// 1. **One reader, resolved once.** `requestReader` turns a request into the
//    identity the rule needs (staff, student, guest, media, anonymous). It is
//    memoized per Request, so the content route, the paid verdict and the
//    bucket guard all see one answer and one D1 read.
//
// 2. **One verdict.** `packAccessFor` is the only function that decides whether
//    a pack may be opened, and every caller speaks its result — the same error
//    codes the app already branches on.
//
// 3. **The bucket itself is guarded.** `paidGuardBucket` wraps the content
//    binding for the duration of one request: a key under a paid pack that this
//    reader has no grant for reads as missing, to every caller, including a
//    route nobody has written yet. That is the fail-safe direction the whole
//    design rests on — a forgotten check serves nothing, not everything. It
//    costs nothing when the instance sells nothing (`paidPacks` empty returns
//    the bucket untouched) and nothing until the first paid key is touched.
//
// The guard is deliberately NOT applied to the cron, which reads every pack to
// build the search index and has no reader at all: it runs `withCohort(env)`
// straight from `scheduled()`, never through `fetch()`.
//
// What this module cannot do by itself is *omit* rather than *refuse*: a
// manifest, a search page and an edit-event feed are lists, and a list has to
// drop the packs the caller cannot open rather than fail as a whole. Those
// three call `filterManifestTree` / `blockedPacksFor` explicitly.
// ---------------------------------------------------------------------------

import { verifyGuestToken, verifyMediaToken, guestTokenFromRequest, mediaTokenFromRequest, type GuestIdentity } from "./guest-credential";
import { normalizeCohortId, normalizeSemesterId, scopeFromPath } from "./cohort-context";
import { DEFAULT_COHORT, cohortClaimMatches, studentCohortAllowed } from "./tenant";
import { BillingConfigUnknownError, billingSettings, isBillingConfigKnown } from "./worker-plan";
import { hasPaidPacks, isPaidPack, packIdFromContentPath, paidPackIds, readEntitlementsForUser, resolveAccess, type BillingSettings, type EntitlementRow } from "./entitlements";
import { isStaffRole } from "./roles";

/** Re-exported from `roles.ts`, where the role set is declared once. The
 *  importers that already reach for it here keep working. */
export { isStaffRole };

/** The published-content key space. Only keys under this prefix are packs; the
 *  manifests, the version stamp and the instance config live beside them and
 *  are not paid anything. */
export const CONTENT_FILES_PREFIX = "content-files/";

export type ReaderKind = "staff" | "student" | "guest" | "media" | "anonymous";

/** What a request is, for the purposes of opening a pack. */
export interface ContentReader {
  kind: ReaderKind;
  /** The account behind a session, or null for a guest, a media token or
   *  nobody at all. A guest credential is a device: it carries no grants. */
  userId: string | null;
  role: string | null;
  /** The cohort this identity belongs to: the account's cohort for a session,
   *  the claim for a guest or media token, null when there is no identity. */
  cohort: string | null;
  /** The semester inside that cohort, when the identity names one. Optional
   *  because most readers do not: a staff reader covers every semester of the
   *  batches it holds, and an identity minted before semesters existed has
   *  none. Absent and null both mean the whole batch. */
  semester?: string | null;
}

export const ANONYMOUS_READER: ContentReader = { kind: "anonymous", userId: null, role: null, cohort: null };

/** Structural subset of a session row this module needs. */
export interface ReaderSession {
  user: { id: string; role: string; cohort_id?: string | null; semester_id?: string | null };
  /** The batch this session is working in. Optional so a caller that only has a
   *  user row still type-checks; absent means "fall back to the home batch". */
  activeCohortId?: string | null;
}

/**
 * Resolve the identity behind a request: a guest credential, then a media
 * token, then a session bearer — the same order the content gate has always
 * used, because the weak credentials verify with one HMAC and no D1 read.
 *
 * The one refinement: a weak credential only wins when its claim covers the
 * scope the URL named. A device can hold both a guest credential and a
 * session — a student who browsed as a guest, then signed in to a
 * non-default batch — and the stored credential is for the batch it was
 * minted for, not the member's. Letting it shadow the session read the
 * member as a guest of another batch and refused their own content
 * (`cohort_forbidden`). So a mismatched guest/media claim falls through to
 * the next credential, and only when nothing stronger answers does the
 * mismatched identity stand — the scope seam then refuses it exactly as
 * before, so a guest of cohort A still cannot read cohort B, and no identity
 * is ever widened to the batch the URL named.
 *
 * Memoized per Request: the content route, the paid verdict and the bucket
 * guard each need this answer, and a paid content request must not pay three
 * session reads for one page.
 */
const readerCache = new WeakMap<Request, Promise<ContentReader>>();

export function requestReader(args: {
  request: Request;
  env: { JWT_SECRET?: string };
  url: URL;
  /** Resolves the session bearer, supplied by the Worker so this module does
   *  not import the session machinery (and cannot drift from it). */
  session: () => Promise<ReaderSession | null>;
}): Promise<ContentReader> {
  const cached = readerCache.get(args.request);
  if (cached) return cached;
  // No catch: a reader that cannot be resolved (D1 down, session read
  // failed) is a failure, not an anonymous visitor. Swallowing it here
  // dressed an outage as "sign in to buy it" / a 401, and the free half of
  // a manifest kept serving as if nobody was signed in. Anonymous is only
  // the answer resolveReader returns when there is genuinely no credential.
  const resolved = resolveReader(args);
  readerCache.set(args.request, resolved);
  return resolved;
}

/** Does a guest/media claim cover the scope the URL named? The scope seam's
 *  guest rule, asked early: the claim must name the requested batch, and the
 *  requested semester when one is named. An unscoped URL names neither, so
 *  any claim covers it and the credential decides the scope, as before. */
function claimCoversScope(
  identity: GuestIdentity,
  requested: { cohortId: string | null; semesterId: string | null },
): boolean {
  if (!requested.cohortId) return true;
  if (normalizeCohortId(identity.cohort) !== requested.cohortId) return false;
  return !requested.semesterId || normalizeSemesterId(identity.semester) === requested.semesterId;
}

async function resolveReader(args: {
  request: Request;
  env: { JWT_SECRET?: string };
  url: URL;
  session: () => Promise<ReaderSession | null>;
}): Promise<ContentReader> {
  // Captured synchronously, before any await: fetch() strips the scope
  // segments from this same URL object once the scope is resolved, and a
  // reader resolved after that would see an unscoped path and let a
  // mismatched claim win after all.
  const requested = scopeFromPath(args.url.pathname);
  const guest = await verifyGuestToken(args.env, guestTokenFromRequest(args.request, args.url));
  if (guest && claimCoversScope(guest, requested)) {
    return { kind: "guest", userId: null, role: null, cohort: guest.cohort, semester: guest.semester };
  }
  const media = await verifyMediaToken(args.env, mediaTokenFromRequest(args.url));
  if (media && claimCoversScope(media, requested)) {
    return { kind: "media", userId: null, role: null, cohort: media.cohort, semester: media.semester };
  }
  const session = await args.session();
  if (!session) {
    // Nothing stronger answered. A mismatched weak identity still stands, so
    // the scope seam refuses it with cohort_forbidden/semester_forbidden
    // rather than dressing a known guest as nobody at all.
    if (guest) return { kind: "guest", userId: null, role: null, cohort: guest.cohort, semester: guest.semester };
    if (media) return { kind: "media", userId: null, role: null, cohort: media.cohort, semester: media.semester };
    return ANONYMOUS_READER;
  }
  const role = session.user.role ?? null;
  return {
    kind: isStaffRole(role) ? "staff" : "student",
    userId: session.user.id,
    role,
    // The session's batch, not the account's home batch. A reader who switched
    // batch would otherwise be judged against the batch they came from: the
    // paid-pack verdict, the entitlement lookup and the cohort claim are all
    // read off this value, so the wrong one is the wrong content, silently.
    cohort: session.activeCohortId ?? session.user.cohort_id ?? null,
    semester: session.user.semester_id ?? null,
  };
}

/**
 * Does this reader's credential belong to the cohort the request is for?
 *
 * Staff read across cohorts; a guest belongs to the cohort it was minted for;
 * a student belongs to the cohort on their account. Anonymous reads nothing
 * here — the content gate refuses it before this question matters.
 */
export function readerCoversCohort(reader: ContentReader, current: string, instanceDefault: string = DEFAULT_COHORT): boolean {
  if (reader.kind === "staff") return true;
  if (reader.kind === "guest" || reader.kind === "media") return cohortClaimMatches(reader.cohort, current, instanceDefault);
  if (reader.kind === "student") return studentCohortAllowed(reader.cohort, current, instanceDefault);
  return false;
}

/** The scope a request resolved to (env.COHORT/env.SEMESTER after the
 *  seam). The reader alone cannot name it: a session reader carries the
 *  ACTIVE cohort and the HOME semester, while the URL may legitimately
 *  name another membership/semester the seam already authorized — a
 *  shared deep link into a group cohort, a past semester's pack. Every
 *  paid verdict and list filter must judge grants against the resolved
 *  scope, or the primary batch's cohort grant leaks into the group and
 *  the group's own grant is refused. */
export interface ReaderScope {
  cohortId: string | null;
  semesterId?: string | null;
}

/** The reader as the resolved scope sees them. Identity (kind, user,
 *  role) is the reader's; cohort/semester are the scope's when the
 *  caller has one. Guest/media claims already equal the scope (the
 *  seam refused otherwise), so this only moves session readers. */
export function scopedReader(reader: ContentReader, scope?: ReaderScope | null): ContentReader {
  if (!scope?.cohortId) return reader;
  return { ...reader, cohort: scope.cohortId, semester: scope.semesterId ?? null };
}

/** The resolved scope off a seam-bound env, or null when the env never
 *  went through withScope (unit tests, cron iterations that scope
 *  themselves). COHORT_DEFAULT is "" exactly on a seam-bound env. */
export function scopeOfEnv(env: { COHORT?: string; COHORT_DEFAULT?: string; SEMESTER?: string | null }): ReaderScope | null {
  if (!env.COHORT || env.COHORT_DEFAULT !== "") return null;
  return { cohortId: env.COHORT, semesterId: env.SEMESTER ?? null };
}

/* ─────────────────────────────── the verdict ─────────────────────────────── */

/** What a refused paid request is told. Two codes, because the person holding
 *  a guest credential needs a different sentence from the one who is signed in
 *  and simply has not bought the pack. */
export const PACK_NEEDS_ACCOUNT = {
  status: 403,
  code: "pack_needs_account",
  error: "This pack needs an account. Sign in to buy it.",
} as const;

export const PACK_REQUIRES_PURCHASE = {
  status: 403,
  code: "pack_requires_purchase",
  error: "This pack is part of a paid plan",
} as const;

export interface PackAccess {
  /** The pack id this path belongs to, when it is a pack at all. */
  packId: string | null;
  /** True when the pack is sold on its own (whether or not this reader may
   *  open it). The content route uses it to decide that its response must not
   *  enter the shared cache. */
  paid: boolean;
  allowed: boolean;
  status?: number;
  code?: string;
  error?: string;
}

const OPEN_ACCESS: PackAccess = { packId: null, paid: false, allowed: true };

/** The billing snapshot a verdict judges against. A caller that passes
 *  one asserts it is known (tests, a snapshot read with the config);
 *  the cached snapshot is only usable once a config read has answered.
 *  Unknown billing must never read as "nothing is sold" — that was the
 *  cold-isolate fail-open — so the verdict refuses to answer and the
 *  fetch handler turns it into a retryable 503. */
function knownBilling(billing: BillingSettings | undefined): BillingSettings {
  if (billing) return billing;
  if (!isBillingConfigKnown()) throw new BillingConfigUnknownError();
  return billingSettings();
}


/** Entitlement rows already read for THIS request, by reader scope.
 *
 *  One paid content request asked the same question twice: the route's
 *  verdict (`packAccessFor`) and then the bucket guard (`blockedPacksFor`
 *  behind `paidGuardBucket`) each read the caller's grants, and a manifest
 *  or search request that then touched the bucket paid again. The rows are
 *  the expensive part; `resolveAccess` over them is pure CPU and still runs
 *  per caller with that caller's billing and clock.
 *
 *  Keyed by the Request object, never across requests: a grant revoked
 *  between two requests is refused by the second, exactly as before. A
 *  caller that passes no request (the .apkg builder, cron-shaped work)
 *  reads fresh every time, also as before. A rejection is evicted rather
 *  than cached, so a transient D1 failure cannot refuse every later
 *  caller in the request. */
const entitlementRowsCache = new WeakMap<Request, Map<string, { db: D1Database; rows: Promise<EntitlementRow[]> }>>();

function readEntitlementsForRequest(args: {
  db: D1Database;
  userId: string;
  cohort: string | null;
  semester: string | null;
  request?: Request;
}): Promise<EntitlementRow[]> {
  if (!args.request) return readEntitlementsForUser(args.db, args.userId, args.cohort, args.semester);
  let perRequest = entitlementRowsCache.get(args.request);
  if (!perRequest) {
    perRequest = new Map();
    entitlementRowsCache.set(args.request, perRequest);
  }
  const key = JSON.stringify([args.userId, args.cohort, args.semester]);
  const cached = perRequest.get(key);
  if (cached && cached.db === args.db) return cached.rows;
  const rows = readEntitlementsForUser(args.db, args.userId, args.cohort, args.semester);
  perRequest.set(key, { db: args.db, rows });
  rows.catch(() => {
    if (perRequest.get(key)?.rows === rows) perRequest.delete(key);
  });
  return rows;
}

/**
 * May this reader open this content path?
 *
 * Runs no query when the instance sells nothing, none when the pack is free,
 * and none for staff — which is what keeps an instance that never configured
 * billing byte-for-byte on its old path.
 */
export async function packAccessFor(args: {
  db: D1Database;
  reader: ContentReader;
  contentPath: string;
  billing?: BillingSettings;
  nowMs?: number;
  /** The resolved request scope; grants are judged against it, not the
   *  reader's active/home pointers (see scopedReader). */
  scope?: ReaderScope | null;
  /** Shares the entitlement read with the bucket guard / blocked list of
   *  the same request (see readEntitlementsForRequest). */
  request?: Request;
}): Promise<PackAccess> {
  const billing = knownBilling(args.billing);
  if (!hasPaidPacks(billing)) return OPEN_ACCESS;
  const packId = packIdFromContentPath(args.contentPath);
  const cohortId = args.scope?.cohortId ?? args.reader.cohort;
  if (!isPaidPack(billing, packId, cohortId)) return { packId, paid: false, allowed: true };
  if (args.reader.kind === "staff") return { packId, paid: true, allowed: true };
  if (!args.reader.userId) return { packId, paid: true, allowed: false, ...PACK_NEEDS_ACCOUNT };
  const reader = scopedReader(args.reader, args.scope);
  const rows = await readEntitlementsForRequest({ db: args.db, userId: reader.userId as string, cohort: reader.cohort, semester: reader.semester ?? null, request: args.request });
  const access = resolveAccess(rows, billing, args.nowMs ?? Date.now());
  if (access.packs.has(packId as string)) return { packId, paid: true, allowed: true };
  return { packId, paid: true, allowed: false, ...PACK_REQUIRES_PURCHASE };
}

/**
 * Every paid pack this reader may NOT open, as pack ids.
 *
 * This is what the list-shaped answers need: the search index has to leave a
 * blocked pack's rows out of the query, and a manifest has to drop its node,
 * because "redacted but present" is still a title, a path and a snippet of
 * something someone is selling.
 */
export async function blockedPacksFor(args: {
  db: D1Database;
  reader: ContentReader;
  billing?: BillingSettings;
  nowMs?: number;
  scope?: ReaderScope | null;
  /** Shares the entitlement read with the verdict / bucket guard of the
   *  same request (see readEntitlementsForRequest). */
  request?: Request;
}): Promise<Set<string>> {
  const billing = knownBilling(args.billing);
  if (!hasPaidPacks(billing)) return new Set();
  if (args.reader.kind === "staff") return new Set();
  const cohortPacks = paidPackIds(billing, args.scope?.cohortId ?? args.reader.cohort);
  if (!args.reader.userId) return new Set(cohortPacks);
  const reader = scopedReader(args.reader, args.scope);
  const rows = await readEntitlementsForRequest({ db: args.db, userId: reader.userId as string, cohort: reader.cohort, semester: reader.semester ?? null, request: args.request });
  const access = resolveAccess(rows, billing, args.nowMs ?? Date.now());
  return new Set(cohortPacks.filter((packId) => !access.packs.has(packId)));
}

/* ───────────────────────────── list-shaped answers ───────────────────────── */

/** A manifest node, as much of it as this module needs to look at. */
interface ManifestNode {
  path?: unknown;
  items?: unknown;
  [key: string]: unknown;
}

/**
 * A manifest with every blocked pack's node removed.
 *
 * Every node is judged by its OWN path first, branch or leaf: the manifest
 * writers emit `items: []` on leaves and grouping folders alike (and a
 * paid pack root carries its sub-packs in `items`), so "has an items
 * array" never meant "is only a folder". Treating it that way is what
 * leaked a paid pack's uid, title, path, files and counts to every
 * non-entitled reader while fixture-shaped tests passed. A blocked node
 * drops its whole subtree.
 *
 * A kept ancestor whose subtree lost a node gets its rollup fields
 * recomputed from the kept children — the generator's summarize pass
 * wrote counts (and the OSCE station rollup) over every child, paid
 * included, so leaving them would keep the paid pack's size and station
 * names travelling on its parent. Branch nodes otherwise stay even when
 * they end up empty: a category folder with no visible pack is an empty
 * folder, not a missing one, and dropping it would make the tree change
 * shape between readers (which the app's path-addressed navigation does
 * not expect).
 *
 * The input is never mutated — the manifest route filters a memoised raw
 * document per reader, and the next reader (entitled, say) is filtered
 * from the same object. Returns the SAME object when nothing was
 * removed, so an instance with no paid packs pays neither a copy nor a
 * walk, and a reader blocked from nothing in this category ships the
 * raw bytes.
 */
export function filterManifestTree<T>(manifest: T, category: string, blocked: Set<string>): { manifest: T; filtered: boolean } {
  if (!blocked.size || !manifest || typeof manifest !== "object") return { manifest, filtered: false };
  const root = manifest as { items?: unknown };
  if (!Array.isArray(root.items)) return { manifest, filtered: false };
  let filtered = false;
  const walk = (nodes: unknown[]): unknown[] => {
    const out: unknown[] = [];
    for (const raw of nodes) {
      if (!raw || typeof raw !== "object") {
        out.push(raw);
        continue;
      }
      const node = raw as ManifestNode;
      const path = typeof node.path === "string" ? node.path : "";
      const packId = packIdFromContentPath(path ? `${category}/${path}` : category);
      if (packId && blocked.has(packId)) {
        filtered = true;
        continue;
      }
      const children = Array.isArray(node.items) ? node.items : null;
      if (!children || !children.length) {
        out.push(raw);
        continue;
      }
      const kept = walk(children);
      if (kept.length === children.length && kept.every((child, i) => child === children[i])) {
        out.push(raw);
        continue;
      }
      out.push(withRollupsFrom(node, kept));
    }
    return out;
  };
  const items = walk(root.items);
  if (!filtered) return { manifest, filtered: false };
  return { manifest: { ...(manifest as object), items } as T, filtered: true };
}

/** A kept node whose subtree lost a blocked pack, with the generator's
 *  rollup fields recomputed over the kept children only. Counts sum the
 *  children's (a leaf's are its own, a branch's already recomputed);
 *  the station rollup is rebuilt from the kept children's summaries and
 *  dropped entirely when none survive, rather than naming a blocked
 *  pack's stations on its parent. */
function withRollupsFrom(node: ManifestNode, kept: unknown[]): ManifestNode {
  const sum = (field: string) =>
    kept.reduce<number>((total, child) => {
      const value = (child as ManifestNode | null)?.[field];
      return total + (typeof value === "number" && Number.isFinite(value) ? value : 0);
    }, 0);
  const next: ManifestNode = {
    ...node,
    items: kept,
    questionCount: sum("questionCount"),
    itemCount: sum("itemCount"),
    packCount: sum("packCount"),
  };
  const stationSummary = kept.flatMap((child) => {
    const summary = (child as ManifestNode | null)?.stationSummary;
    return Array.isArray(summary) ? summary : [];
  });
  if (stationSummary.length) {
    const collect = (field: string) => [
      ...new Set(
        kept.flatMap((child) => {
          const values = (child as ManifestNode | null)?.[field];
          return Array.isArray(values) ? values.filter((v): v is string => typeof v === "string") : [];
        }),
      ),
    ].sort();
    next.stationSummary = stationSummary;
    next.stationSpecialties = collect("stationSpecialties");
    next.stationDifficulties = collect("stationDifficulties");
    next.stationTypes = collect("stationTypes");
    const stationTimeMax = Math.max(
      0,
      ...kept.map((child) => {
        const value = (child as ManifestNode | null)?.stationTimeMax;
        return typeof value === "number" && Number.isFinite(value) ? value : 0;
      }),
    );
    if (stationTimeMax > 0) next.stationTimeMax = stationTimeMax;
    else delete next.stationTimeMax;
  } else {
    delete next.stationSummary;
    delete next.stationSpecialties;
    delete next.stationDifficulties;
    delete next.stationTypes;
    delete next.stationTimeMax;
  }
  return next;
}

/**
 * The edit-event feed, minus the packs this reader may not open.
 *
 * An event names its pack by uid; the manifest maps uid to path, and the
 * path names the pack id the blocked set speaks. Two fail-closed rules:
 * an event whose pack the manifest no longer lists is dropped (a
 * withdrawn pack's title is not news for anyone), and a category whose
 * manifest could not be read at all returns null — the caller answers a
 * retryable 503 instead of guessing, because guessing here names paid
 * packs to readers without a grant.
 */
export function filterBlockedEditEvents<T extends { category: string; pack_uid: string }>(
  events: readonly T[],
  blocked: ReadonlySet<string>,
  pathsByCategory: ReadonlyMap<string, ReadonlyMap<string, string> | null>,
): T[] | null {
  const visible: T[] = [];
  for (const event of events) {
    const paths = pathsByCategory.get(event.category);
    if (!paths) return null;
    const path = paths.get(event.pack_uid);
    if (!path) continue;
    const packId = packIdFromContentPath(`${event.category}/${path}`);
    if (packId && blocked.has(packId)) continue;
    visible.push(event);
  }
  return visible;
}

/** What a uid-addressed read (the qbank choice stats) may be told. */
export type UidPackVerdict =
  | { verdict: "open"; packId: string | null }
  | { verdict: "blocked"; packId: string }
  | { verdict: "unknown"; packId: null }
  | { verdict: "unavailable"; packId: null };

/**
 * May this reader open the pack a uid names, when the request carries no
 * path — only the uid?
 *
 * The manifests map uid to path, and the path names the pack id the blocked
 * set speaks, exactly as the edit-event feed resolves it. Three fail-closed
 * rules, because the payload behind a uid (peer percentages) is the pack's
 * contents in miniature:
 *
 * - a uid found in more than one category is judged by its worst mapping:
 *   one blocked home refuses it, however free another home looks;
 * - a category whose manifest could not be read makes the mapping
 *   unavailable, not free — the uid could live there, behind the paywall,
 *   and "could not look" is not "nothing to hide";
 * - a uid no manifest publishes is unknown, not open: a withdrawn paid pack
 *   leaves its counters behind, and its uid must not keep answering once
 *   the manifest node is gone.
 *
 * An empty blocked set (staff, an entitled student, an instance that sells
 * nothing) is open without consulting a manifest at all.
 */
export function packAccessForUid(
  uid: string,
  blocked: ReadonlySet<string>,
  pathsByCategory: ReadonlyMap<string, ReadonlyMap<string, string> | null>,
): UidPackVerdict {
  if (!blocked.size) return { verdict: "open", packId: null };
  let found: string | null = null;
  let unavailable = false;
  for (const [category, paths] of pathsByCategory) {
    if (!paths) {
      unavailable = true;
      continue;
    }
    if (!paths.has(uid)) continue;
    const path = paths.get(uid) ?? "";
    const packId = packIdFromContentPath(`${category}/${path}`);
    if (packId && blocked.has(packId)) return { verdict: "blocked", packId };
    if (packId) found = packId;
  }
  if (unavailable) return { verdict: "unavailable", packId: null };
  if (!found) return { verdict: "unknown", packId: null };
  return { verdict: "open", packId: found };
}

/* ────────────────────────────── the bucket guard ─────────────────────────── */

/** The pack a storage key belongs to, or null when the key is not a pack file
 *  (manifests, the instance config, anything outside `content-files/`). */
export function packIdOfKey(key: string): string | null {
  if (typeof key !== "string" || !key.startsWith(CONTENT_FILES_PREFIX)) return null;
  return packIdFromContentPath(key.slice(CONTENT_FILES_PREFIX.length));
}

/**
 * The content binding, with paid packs this reader cannot open made invisible.
 *
 * Denied reads return null — the same answer a missing object gives — so a
 * caller that forgot the verdict gets nothing rather than bytes, and no route
 * has to learn a new error shape. Lists drop the denied keys and the denied
 * prefixes; writes are left alone, because every content write in this Worker
 * is staff-only and staff are never denied.
 */
export function paidGuardBucket(
  bucket: R2Bucket,
  args: {
    db: D1Database;
    reader: () => Promise<ContentReader>;
    billing?: BillingSettings;
    nowMs?: () => number;
    scope?: ReaderScope | null;
    /** The request this guard lives for: its entitlement read is shared
     *  with the route verdict that already asked (see above). */
    request?: Request;
  },
): R2Bucket {
  // Unknown billing: the guard cannot name the paid packs, so every
  // content-files key reads as missing until a config read answers.
  // Manifests/config beside them stay readable — the route gate in the
  // fetch handler is what answers 503; this is the fail-safe for any
  // caller that reaches the bucket without it.
  if (!args.billing && !isBillingConfigKnown()) {
    return new Proxy(bucket, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== "function") return value;
        if (prop === "get" || prop === "head") {
          return async (key: string, ...rest: unknown[]) =>
            typeof key === "string" && key.startsWith(CONTENT_FILES_PREFIX) ? null : value.call(target, key, ...rest);
        }
        if (prop === "list") {
          return async (options: { prefix?: string } & Record<string, unknown> = {}) => {
            const listed: any = await value.call(target, options);
            return {
              ...listed,
              objects: (listed?.objects ?? []).filter((o: { key?: unknown }) => !String(o?.key ?? "").startsWith(CONTENT_FILES_PREFIX)),
              delimitedPrefixes: (listed?.delimitedPrefixes ?? []).filter((prefix: unknown) => !String(prefix).startsWith(CONTENT_FILES_PREFIX)),
            };
          };
        }
        return value.bind(target);
      },
    });
  }
  const billing = args.billing ?? billingSettings();
  if (!hasPaidPacks(billing)) return bucket;
  // Resolved at most once per request, and only if a paid key is actually
  // touched: a request that never reads content pays nothing.
  let allowed: Promise<Set<string> | null> | null = null;
  const blocked = (): Promise<Set<string> | null> => {
    if (!allowed) {
      // No catch either: a reader/entitlement failure must surface as a
      // failure (the route's 500), not as "every paid pack is missing".
      // Denied-as-missing is for a reader who genuinely holds no grant.
      allowed = args
        .reader()
        .then((reader) => blockedPacksFor({ db: args.db, reader, billing, nowMs: args.nowMs?.(), scope: args.scope, request: args.request }));
    }
    return allowed;
  };
  const denied = async (key: string): Promise<boolean> => {
    const packId = packIdOfKey(key);
    if (!packId) return false;
    // The pre-check may only skip packs sold NOWHERE. Judging it by the
    // resolved scope alone let a cohort-only paid pack through whenever
    // no scope was bound, even though blockedPacksFor — which falls
    // back to the reader's cohort — had it blocked: the fail-safe
    // layer leaked exactly what the verdict layer withheld. A pack
    // sold in any cohort pays the (memoized) blocked-set read; a pack
    // sold nowhere still costs nothing.
    const soldSomewhere = isPaidPack(billing, packId, args.scope?.cohortId)
      || Object.values(billing.cohortPaidPacks ?? {}).some((packs) => packs.includes(packId));
    if (!soldSomewhere) return false;
    const set = await blocked();
    return set === null ? false : set.has(packId);
  };
  return new Proxy(bucket, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      switch (prop) {
        case "get":
          return async (key: string, ...rest: unknown[]) => ((await denied(key)) ? null : value.call(target, key, ...rest));
        case "head":
          return async (key: string, ...rest: unknown[]) => ((await denied(key)) ? null : value.call(target, key, ...rest));
        case "list":
          return async (options: { prefix?: string } & Record<string, unknown> = {}) => {
            const listed: any = await value.call(target, options);
            const set = await blocked();
            if (!set || !set.size) return listed;
            const keep = (key: unknown) => {
              const packId = packIdOfKey(String(key));
              return !(packId && set.has(packId));
            };
            return {
              ...listed,
              objects: (listed?.objects ?? []).filter((o: { key?: unknown }) => keep(o?.key)),
              delimitedPrefixes: (listed?.delimitedPrefixes ?? []).filter((p: unknown) => keep(`${String(p).replace(/\/?$/, "/")}`)),
            };
          };
        default:
          return value.bind(target);
      }
    },
  });
}
