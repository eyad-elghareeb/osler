// Keep a second copy of the content bucket.
//
// D1 has Time Travel and can be exported; the content bucket has neither. It
// holds every pack, every PDF and every image, and nothing else holds a copy —
// so losing it is not a bad afternoon, it is the instance. This module copies
// it, object by object, into a bucket the owner names, and records a manifest
// with the size and sha256 of everything it copied so the copy can be checked
// rather than assumed.
//
// It runs inside the Worker rather than on the owner's laptop: Cloudflare to
// Cloudflare, no data through a home connection, and no dependency on a machine
// being awake at the moment the backup is due.
//
// Work is chunked because a Worker request has a subrequest budget. One chunk
// lists one page, copies each object and returns a cursor; the caller repeats
// until `done`. The manifest is rewritten per chunk, which is quadratic in the
// number of chunks and entirely fine at the size of a question bank — a
// thousand objects is twenty-five rewrites of a small JSON document.

import { WORKER_CONFIG_KEY } from "./caching";
import { normalizeCohort } from "./tenant";

export const CONTENT_BACKUP_PREFIX = "content-backup/";

/** Where a run's copied objects live in the backup bucket:
 *  `content-backup-objects/<runId>/<content key>`. Outside
 *  `CONTENT_BACKUP_PREFIX` so listing runs walks manifests and markers
 *  only, never every copied object. */
export const CONTENT_BACKUP_OBJECTS_PREFIX = "content-backup-objects/";

export type BackupRefusal = "no_content_bucket" | "no_backup_bucket" | "missing_manifest" | "run_not_found" | "cohort_mismatch" | "verification_requires_paging" | "invalid_cursor" | "nothing_restored" | "restore_unfinished" | "manifest_conflict";
const VERIFY_PAGE_MAX = 128;
/** How many objects per verification page are read back and hashed. The rest
 *  are checked by size and recorded hash, which is cheap and catches a missing
 *  or replaced object but NOT a corrupted body. */
const VERIFY_HASH_SAMPLE = 8;

export interface ContentBackupEntry {
  key: string;
  size: number;
  sha256: string;
  at: number;
}

export interface ContentBackupManifest {
  runId: string;
  /** The cohort this backup was taken on. Absent on a manifest written before
   *  cohorts existed, which is read as the default cohort — the only cohort
   *  such a backup can have come from.
   *
   *  This is the difference between "a copy of the instance" and "a copy of one
   *  batch": the content bucket is prefixed per cohort, and the prefix is
   *  stripped on the way in, so a manifest is full of unprefixed keys that mean
   *  a different thing on every host. Restoring one on the wrong host writes
   *  that batch's tree over this one's, silently. */
  cohort: string;
  /** Where this run's objects sit in the backup bucket:
   *  `content-backup-objects/<runId>/`, with each entry's key under it.
   *  Absent on a manifest written before runs were separated, whose
   *  objects sit at their content keys in the backup bucket root.
   *
   *  The separation is what makes a run a snapshot. Entry keys are
   *  unprefixed, so every cohort has a qbank manifest and a qid index at
   *  the same key — copied to the bucket root, the second cohort's run
   *  overwrote the first's objects, and a newer run of the same cohort
   *  overwrote the older one's. The overwritten run's manifest then
   *  pointed at bytes it never recorded: verification reported its own
   *  copy mismatched and restore refused the other run's bytes as
   *  corrupted. Per-run objects cost a full copy per run — there is no
   *  deduplication and no retention pruning — and that is the price of
   *  every listed run actually being restorable. */
  objectsPrefix?: string;
  startedAt: number;
  finishedAt: number | null;
  /** True once the listing has been walked to its end. */
  complete: boolean;
  cursor: string | null;
  objects: number;
  bytes: number;
  entries: ContentBackupEntry[];
}

const manifestKey = (runId: string) => `${CONTENT_BACKUP_PREFIX}${runId}/manifest.json`;

/**
 * An entry's key in the BACKUP bucket, as opposed to the content key the
 * manifest records. A run-scoped manifest names its own prefix, and only
 * exactly its own is honoured — a prefix naming another run (or anywhere
 * else) falls back to the legacy root layout rather than letting one
 * manifest read another run's objects. The sha256 check would refuse
 * wrong bytes anyway; this keeps the refusal from being the only guard.
 */
function backupObjectKey(manifest: ContentBackupManifest, key: string): string {
  const own = `${CONTENT_BACKUP_OBJECTS_PREFIX}${manifest.runId}/`;
  return manifest.objectsPrefix === own ? `${own}${key}` : key;
}

/**
 * The restore-in-progress marker, one per cohort.
 *
 * A restore writes object by object into the LIVE content bucket, so a restore
 * that stops halfway leaves the bucket holding two different copies of the
 * content with nothing recording that. The marker is written before the last
 * page is reported and removed when the restore finishes; a later restore that
 * starts at the beginning while it exists is refused, because "start over" on a
 * half-restored bucket is a decision for the operator, not a default.
 */
const restoreMarkerKey = (cohort: string) => `${CONTENT_BACKUP_PREFIX}restore-in-progress/${encodeURIComponent(cohort)}.json`;

interface RestoreMarker {
  runId: string;
  cohort: string;
  startedAt: number;
  cursor: string | null;
  total: number;
  restored: number;
}

/** The cohort this request's content bucket belongs to. A request that never
 *  went through withCohort() (a test, the cron) is the default cohort. */
function cohortOf(env: any): string {
  const id = typeof env?.COHORT === "string" ? env.COHORT.trim() : "";
  return id || "default";
}

/**
 * Whether this manifest may be restored into this request's cohort.
 *
 * A manifest written before the field existed is the default cohort's, which is
 * the only cohort it can have come from. Everything else has to match exactly:
 * "close enough" here means writing one batch's packs over another's.
 */
function cohortRefusal(manifest: ContentBackupManifest, env: any): { ok: false; reason: BackupRefusal; message: string } | null {
  const recorded = typeof manifest.cohort === "string" && manifest.cohort.trim() ? manifest.cohort.trim() : "default";
  if (recorded === cohortOf(env)) return null;
  return { ok: false, reason: "cohort_mismatch", message: refusalMessage("cohort_mismatch") };
}

function bucketPair(env: any): { content: R2Bucket; backup: R2Bucket } | { refusal: BackupRefusal } {
  if (!env?.CONTENT) return { refusal: "no_content_bucket" };
  if (!env?.CONTENT_BACKUP) return { refusal: "no_backup_bucket" };
  return { content: env.CONTENT, backup: env.CONTENT_BACKUP };
}

/** Why a backup cannot run, in words an admin can act on. */
export function refusalMessage(reason: BackupRefusal): string {
  switch (reason) {
    case "no_content_bucket":
      return "This instance has no content bucket bound, so there is nothing to back up.";
    case "no_backup_bucket":
      return "No backup bucket is bound, so content has no second copy. Create one with `npx wrangler r2 bucket create osler-content-backup`, then add the [[r2_buckets]] block with binding = \"CONTENT_BACKUP\" to cloudflare/worker/wrangler.toml and redeploy.";
    case "missing_manifest":
      return "That backup has no manifest, so it cannot be verified. Start a new one.";
    case "run_not_found":
      return "That backup run is not in the backup bucket.";
    case "verification_requires_paging":
      return "This backup has too many objects to verify in one call. Use a client that verifies in pages.";
    case "invalid_cursor":
      return "The verification cursor is invalid. Restart verification from the first page.";
    case "nothing_restored":
      return "Nothing was restored: every object on that page was missing from the backup or failed its hash check. Nothing in the live bucket was overwritten. Read the corrupted and skipped lists before continuing.";
    case "restore_unfinished":
      return "An earlier restore of this bucket never finished (its marker is still in the backup bucket). Finishing or abandoning it matters: a half-restored bucket mixes two copies of the content. Resume the earlier restore with its cursor, or delete content-backup/restore-in-progress/<cohort>.json to start over knowing that.";
    case "manifest_conflict":
      return "Another backup chunk updated this run at the same time, so this chunk's page was not recorded. The objects it copied are in the backup bucket; re-run the chunk to record them. (Nothing is lost, but the manifest would have been if this write had been unconditional.)";
    case "cohort_mismatch":
      return "That backup was taken on a different cohort. Restoring it here would write one batch's content over another's, so it is refused: open the admin panel on the host it was taken on, or restore it into an instance that has no cohorts.";
  }
}

export async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function readManifest(backup: R2Bucket, runId: string): Promise<ContentBackupManifest | null> {
  return (await readManifestWithEtag(backup, runId))?.manifest ?? null;
}

/** The manifest plus the ETag it was read at, so a write can be conditional. */
async function readManifestWithEtag(
  backup: R2Bucket,
  runId: string,
): Promise<{ manifest: ContentBackupManifest; etag: string } | null> {
  const object = await backup.get(manifestKey(runId));
  if (!object) return null;
  try {
    const parsed = JSON.parse(await object.text()) as ContentBackupManifest;
    return { manifest: { ...parsed, entries: Array.isArray(parsed.entries) ? parsed.entries : [] }, etag: object.etag };
  } catch {
    return null;
  }
}

/**
 * Write the manifest, optionally only if it has not changed since `etag`.
 *
 * A backup run is a read-modify-write of one JSON document per chunk, and the
 * chunk is retried by whatever called it — a double-click, a second admin, a
 * client retry while the first request is still going. An unconditional put
 * makes the last writer win, and the loser's objects stay in the bucket while
 * their entries vanish from the record: present, never verified, counted
 * nowhere. Returns false when the precondition failed, so the caller can say so
 * instead of silently dropping a page.
 */
async function writeManifest(backup: R2Bucket, manifest: ContentBackupManifest, etag?: string): Promise<boolean> {
  const written = await backup.put(manifestKey(manifest.runId), JSON.stringify(manifest), {
    httpMetadata: { contentType: "application/json" },
    ...(etag ? { onlyIf: { etagMatches: etag } } : {}),
  });
  return written !== null;
}

export async function startContentBackup(
  env: any,
  input: { runId: string; now: number },
): Promise<{ ok: true; manifest: ContentBackupManifest } | { ok: false; reason: BackupRefusal; message: string }> {
  const pair = bucketPair(env);
  if ("refusal" in pair) return { ok: false, reason: pair.refusal, message: refusalMessage(pair.refusal) };
  const manifest: ContentBackupManifest = {
    runId: input.runId,
    cohort: cohortOf(env),
    objectsPrefix: `${CONTENT_BACKUP_OBJECTS_PREFIX}${input.runId}/`,
    startedAt: input.now,
    finishedAt: null,
    complete: false,
    cursor: null,
    objects: 0,
    bytes: 0,
    entries: [],
  };
  await writeManifest(pair.backup, manifest);
  return { ok: true, manifest };
}

/**
 * Copy one page of the content bucket.
 *
 * `limit` is deliberately small: every object costs a get and a put against the
 * request's subrequest budget, and a chunk that dies halfway has already
 * recorded what it copied, so the next one continues rather than restarting.
 */
export async function backupChunk(
  env: any,
  input: { runId: string; cursor?: string | null; limit?: number; now: number },
): Promise<
  | { ok: true; processed: number; bytes: number; nextCursor: string | null; done: boolean; manifest: ContentBackupManifest }
  | { ok: false; reason: BackupRefusal; message: string }
> {
  const pair = bucketPair(env);
  if ("refusal" in pair) return { ok: false, reason: pair.refusal, message: refusalMessage(pair.refusal) };
  const read = await readManifestWithEtag(pair.backup, input.runId);
  if (!read) return { ok: false, reason: "run_not_found", message: refusalMessage("run_not_found") };
  const manifest = read.manifest;
  // A chunk copies from THIS request's content bucket into the run's manifest,
  // so a run started on another cohort would be silently mixed with this one's
  // objects. Same rule as restore, for the same reason.
  const chunkMismatch = cohortRefusal(manifest, env);
  if (chunkMismatch) return chunkMismatch;

  const limit = Math.min(40, Math.max(1, Math.floor(input.limit ?? 20)));
  const page = await pair.content.list({ limit, cursor: input.cursor ?? manifest.cursor ?? undefined });
  let processed = 0;
  let bytes = 0;
  const copyOne = async (key: string): Promise<boolean> => {
    const body = await pair.content.get(key);
    if (!body) return false;
    const buffer = await body.arrayBuffer();
    const digest = await sha256Hex(buffer);
    await pair.backup.put(backupObjectKey(manifest, key), buffer, {
      httpMetadata: body.httpMetadata,
      customMetadata: { ...(body.customMetadata ?? {}), sha256: digest, backupRun: input.runId },
    });
    manifest.entries.push({ key, size: buffer.byteLength, sha256: digest, at: input.now });
    manifest.objects += 1;
    manifest.bytes += buffer.byteLength;
    processed += 1;
    bytes += buffer.byteLength;
    return true;
  };
  for (const object of page.objects ?? []) {
    // The instance config is copied explicitly below; on an unscoped
    // bucket the listing also names it, and it must be recorded once.
    if (object.key === WORKER_CONFIG_KEY && manifest.entries.some((entry) => entry.key === WORKER_CONFIG_KEY)) continue;
    await copyOne(object.key);
  }
  // The instance config lives at the bucket root, outside the cohort
  // prefix the scoped bucket lists (`tenants/<cohort>/…`), so walking the
  // listing alone never copies it: packs and the qid index came back
  // from a restore while the instance name, engines and cohort map
  // silently reverted to defaults. The scoped bucket passes this one key
  // through unprefixed on get and put, so copying it by name is enough —
  // and restoring it lands it back at the root. One extra get/put on the
  // first chunk that finds it; a config written mid-run is picked up by
  // the next chunk, and an instance that never wrote one simply has no
  // entry, which is the truth about it.
  if (!manifest.entries.some((entry) => entry.key === WORKER_CONFIG_KEY)) {
    await copyOne(WORKER_CONFIG_KEY);
  }

  const done = !page.truncated;
  manifest.cursor = done ? null : (page.cursor ?? null);
  manifest.complete = done;
  manifest.finishedAt = done ? input.now : null;
  // Conditional on the ETag this chunk read: if another chunk recorded its page
  // in the meantime, this write is refused rather than overwriting that record.
  // The objects are already in the bucket, so re-running the chunk re-copies
  // them (idempotent) and records them properly.
  if (!(await writeManifest(pair.backup, manifest, read.etag))) {
    return { ok: false, reason: "manifest_conflict", message: refusalMessage("manifest_conflict") };
  }
  return { ok: true, processed, bytes, nextCursor: manifest.cursor, done, manifest };
}

/**
 * Check the copy against the manifest.
 *
 * Size and the recorded sha256 both have to match. A backup nobody has read
 * back is a belief, not a backup, and this is the read-back.
 */
export async function verifyContentBackup(
  env: any,
  runId: string,
  page?: { cursor?: string | null; limit?: number },
): Promise<
  | {
      ok: true;
      checked: number;
      /** Objects whose BYTES were read back and hashed. */
      hashed: number;
      /** Objects checked by size + recorded hash only (no body read). */
      sizeChecked: number;
      missing: string[];
      mismatched: string[];
      complete: boolean;
      done: boolean;
      nextCursor: string | null;
    }
  | { ok: false; reason: BackupRefusal; message: string }
> {
  const pair = bucketPair(env);
  if ("refusal" in pair) return { ok: false, reason: pair.refusal, message: refusalMessage(pair.refusal) };
  const manifest = await readManifest(pair.backup, runId);
  if (!manifest) return { ok: false, reason: "missing_manifest", message: refusalMessage("missing_manifest") };
  const verifyMismatch = cohortRefusal(manifest, env);
  if (verifyMismatch) return verifyMismatch;

  // An older verifier expects a complete answer and would mark a partial
  // page green. Refuse it rather than silently changing that contract.
  if (!page && manifest.entries.length > VERIFY_PAGE_MAX) {
    const reason = "verification_requires_paging";
    return { ok: false, reason, message: refusalMessage(reason) };
  }
  const rawCursor = page?.cursor ?? "0";
  const start = /^\d+$/.test(rawCursor) ? Number(rawCursor) : NaN;
  if (!Number.isSafeInteger(start) || start < 0 || (start > 0 && start >= manifest.entries.length)) {
    const reason = "invalid_cursor";
    return { ok: false, reason, message: refusalMessage(reason) };
  }
  const requested = page?.limit;
  const limit = typeof requested === "number" && Number.isFinite(requested)
    ? Math.max(1, Math.min(VERIFY_PAGE_MAX, Math.floor(requested)))
    : VERIFY_PAGE_MAX;
  const end = Math.min(start + limit, manifest.entries.length);
  const pageEntries = manifest.entries.slice(start, end);
  const missing: string[] = [];
  const mismatched: string[] = [];
  let checked = 0;
  let hashed = 0;
  let sizeChecked = 0;
  // Verification used to `head()` every object and compare the size plus the
  // sha256 recorded in that object's OWN customMetadata — two numbers written
  // by the same backup run, so a body corrupted after the write verified green.
  // It now reads a sample back and hashes the bytes, and says how many of each
  // it did, so a green result means "N objects hashed, M size-checked" rather
  // than "verified" with a meaning only the reader supplies.
  const step = Math.max(1, Math.ceil(pageEntries.length / VERIFY_HASH_SAMPLE));
  for (let index = 0; index < pageEntries.length; index += 1) {
    const entry = pageEntries[index];
    if (index % step === 0) {
      const object = await pair.backup.get(backupObjectKey(manifest, entry.key));
      if (!object) {
        missing.push(entry.key);
        continue;
      }
      const buffer = await object.arrayBuffer();
      checked += 1;
      hashed += 1;
      if (buffer.byteLength !== entry.size || (await sha256Hex(buffer)) !== entry.sha256) {
        mismatched.push(entry.key);
      }
      continue;
    }
    const head = await pair.backup.head(backupObjectKey(manifest, entry.key));
    if (!head) {
      missing.push(entry.key);
      continue;
    }
    checked += 1;
    sizeChecked += 1;
    const recorded = head.customMetadata?.sha256 ?? null;
    if (head.size !== entry.size || recorded !== entry.sha256) {
      mismatched.push(entry.key);
    }
  }
  const done = end >= manifest.entries.length;
  return {
    ok: true,
    checked,
    hashed,
    sizeChecked,
    missing,
    mismatched,
    complete: manifest.complete,
    done,
    nextCursor: done ? null : String(end),
  };
}

export interface ContentBackupSummary {
  runId: string;
  /** Which cohort the run was taken on, so the panel can say so before an
   *  operator restores it on the wrong host. */
  cohort: string;
  startedAt: number;
  finishedAt: number | null;
  complete: boolean;
  objects: number;
  bytes: number;
}

/** Every backup run in the backup bucket, newest first. Read from the manifests
 *  rather than from a list of keys, so a half-written run shows as incomplete
 *  instead of looking like a backup. */
export async function listContentBackups(env: any): Promise<
  { ok: true; runs: ContentBackupSummary[] } | { ok: false; reason: BackupRefusal; message: string }
> {
  const pair = bucketPair(env);
  if ("refusal" in pair) return { ok: false, reason: pair.refusal, message: refusalMessage(pair.refusal) };
  const listed = await pair.backup.list({ prefix: CONTENT_BACKUP_PREFIX, limit: 1000 });
  const runIds = new Set<string>();
  for (const object of listed.objects ?? []) {
    const match = object.key.slice(CONTENT_BACKUP_PREFIX.length).split("/")[0];
    if (match) runIds.add(match);
  }
  const runs: ContentBackupSummary[] = [];
  for (const runId of runIds) {
    const manifest = await readManifest(pair.backup, runId);
    if (!manifest) continue;
    runs.push({
      runId: manifest.runId,
      cohort: typeof manifest.cohort === "string" && manifest.cohort.trim() ? manifest.cohort.trim() : "default",
      startedAt: manifest.startedAt,
      finishedAt: manifest.finishedAt,
      complete: manifest.complete,
      objects: manifest.objects,
      bytes: manifest.bytes,
    });
  }
  runs.sort((a, b) => b.startedAt - a.startedAt);
  return { ok: true, runs };
}

export interface ContentBackupWarning {
  code: "cohort_without_complete_run" | "unknown_cohort_run" | "cohort_backup_stale";
  cohort: string;
  /** The offending run, for `unknown_cohort_run` and `cohort_backup_stale`. */
  runId?: string;
  /** When the newest complete run finished, for `cohort_backup_stale`. */
  finishedAt?: number;
  /** Whole days since that run finished, for `cohort_backup_stale`. */
  ageDays?: number;
  message: string;
}

/**
 * How old the newest complete run may be before it stops counting as a
 * current copy. The documented cadence is a weekly backup (admin guide,
 * security checklist), so a run older than a week means at least one
 * scheduled copy was missed and everything published since is held by
 * the live bucket alone.
 */
export const CONTENT_BACKUP_STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

export interface ContentBackupPlanEntry {
  cohort: string;
  /** Why this cohort is in the plan: no complete run at all, or the
   *  newest complete run is older than the freshness window. */
  reason: "missing" | "stale";
  /** The cohort-named route a run for this cohort is driven on. The
   *  cohort is named in the path, never trusted from the session. */
  path: string;
  lastCompleteAt: number | null;
  ageDays?: number;
}

interface BackupCoverageInput {
  knownCohorts: readonly string[];
  sharedHasContent?: boolean;
  runs: readonly ContentBackupSummary[];
  /** Injectable clock for tests; defaults to the wall clock. */
  now?: number;
  staleAfterMs?: number;
}

function knownCohortList(input: BackupCoverageInput): string[] {
  const known: string[] = [];
  for (const raw of input.knownCohorts) {
    const cohort = typeof raw === "string" ? raw.trim().toLowerCase() : "";
    if (cohort && !known.includes(cohort)) known.push(cohort);
  }
  return known;
}

/** The newest complete run for one cohort, by finish time. An incomplete
 *  run never counts: a copy that stopped halfway is not a copy, and a
 *  fresh incomplete run must not clear the staleness of the last whole
 *  one. */
function newestCompleteRun(
  runs: readonly ContentBackupSummary[],
  cohort: string,
): { run: ContentBackupSummary; finishedAt: number | null } | null {
  let best: { run: ContentBackupSummary; finishedAt: number | null } | null = null;
  for (const run of runs) {
    if (!run.complete || run.cohort.trim().toLowerCase() !== cohort) continue;
    const finishedAt = Number.isFinite(run.finishedAt)
      ? run.finishedAt
      : Number.isFinite(run.startedAt)
        ? run.startedAt
        : null;
    if (!best || (finishedAt ?? -Infinity) > (best.finishedAt ?? -Infinity)) {
      best = { run, finishedAt };
    }
  }
  return best;
}

/** Per-cohort coverage, the one derivation both the warnings and the
 *  all-cohorts plan read, so the two can never disagree about which
 *  cohorts need a run. The shared tree is included only when the caller
 *  says it holds content. */
function backupCoverage(input: BackupCoverageInput): Array<{
  cohort: string;
  status: "missing" | "stale" | "fresh";
  runId?: string;
  finishedAt: number | null;
  ageDays?: number;
}> {
  const now = Number.isFinite(input.now) ? (input.now as number) : Date.now();
  const staleAfterMs = Number.isFinite(input.staleAfterMs) && (input.staleAfterMs as number) > 0
    ? (input.staleAfterMs as number)
    : CONTENT_BACKUP_STALE_AFTER_MS;
  const coverage = [];
  for (const cohort of knownCohortList(input)) {
    if (cohort === "shared" && !input.sharedHasContent) continue;
    const newest = newestCompleteRun(input.runs, cohort);
    if (!newest) {
      coverage.push({ cohort, status: "missing" as const, finishedAt: null });
      continue;
    }
    // A complete run with no readable timestamp cannot prove it is
    // current, so it warns as stale rather than clearing the warning.
    const ageMs = newest.finishedAt === null ? null : now - newest.finishedAt;
    if (ageMs === null || ageMs > staleAfterMs) {
      coverage.push({
        cohort,
        status: "stale" as const,
        runId: newest.run.runId,
        finishedAt: newest.finishedAt,
        ...(ageMs === null ? {} : { ageDays: Math.floor(ageMs / (24 * 60 * 60 * 1000)) }),
      });
    } else {
      coverage.push({ cohort, status: "fresh" as const, runId: newest.run.runId, finishedAt: newest.finishedAt });
    }
  }
  return coverage;
}

/**
 * What the run listing cannot say on its own: which cohorts have no copy,
 * and which runs name a cohort this instance does not know.
 *
 * A run is one cohort's tree, so "a backup exists" and "the instance is
 * backed up" are different facts, and only the first was ever reported. A
 * cohort nobody ran looked exactly like a cohort that was covered, and a
 * mistyped cohort in the path produced a config-only run that listed as
 * complete — the two ways an operator ends up believing in a copy that is
 * not there. Both are warnings, not refusals: a run for a cohort the
 * registry has not caught up with may still be the only copy of a real
 * tree, and refusing it would trade a visible warning for no copy at all.
 *
 * The shared instance-wide tree is the one exception to "every known
 * cohort needs a run": most instances keep nothing there, so it warns
 * only when the caller says it holds content (`sharedHasContent`, from
 * the content registry — this module never sees an unscoped bucket, so
 * it cannot list another cohort's tree to check). That signal is also
 * the limit: content that reached the shared tree without a registry
 * row does not raise the warning.
 *
 * Coverage is also freshness: a complete run from before the last
 * publish used to clear the warning forever. A cohort whose newest
 * complete run is older than `CONTENT_BACKUP_STALE_AFTER_MS` (the
 * documented weekly cadence) warns as `cohort_backup_stale`, naming
 * the run and its age, because everything published since that run
 * is held by the live bucket alone.
 */
export function contentBackupWarnings(input: BackupCoverageInput): ContentBackupWarning[] {
  const known = knownCohortList(input);
  const warnings: ContentBackupWarning[] = [];
  for (const entry of backupCoverage(input)) {
    const { cohort } = entry;
    if (entry.status === "missing") {
      warnings.push({
        code: "cohort_without_complete_run",
        cohort,
        message: cohort === "shared"
          ? "The shared instance-wide tree holds content but has no complete backup run. Run a backup on the shared cohort path (/c/shared/…) or that content has no second copy."
          : `Cohort ${cohort} has no complete backup run, so its content tree has no second copy. A run covers one cohort only; run a backup for ${cohort} as well.`,
      });
    } else if (entry.status === "stale") {
      const age = entry.ageDays === undefined ? "an unknown number of" : String(entry.ageDays);
      warnings.push({
        code: "cohort_backup_stale",
        cohort,
        runId: entry.runId,
        ...(entry.finishedAt === null ? {} : { finishedAt: entry.finishedAt }),
        ...(entry.ageDays === undefined ? {} : { ageDays: entry.ageDays }),
        message: cohort === "shared"
          ? `The shared instance-wide tree's newest complete backup run is ${age} day(s) old, past the weekly cadence. Everything published since is held by the live bucket alone; run a backup on the shared cohort path (/c/shared/…).`
          : `Cohort ${cohort}'s newest complete backup run is ${age} day(s) old, past the weekly cadence. Everything published since is held by the live bucket alone; run a backup for ${cohort}.`,
      });
    }
  }
  for (const run of input.runs) {
    const cohort = run.cohort.trim().toLowerCase();
    if (known.includes(cohort)) continue;
    warnings.push({
      code: "unknown_cohort_run",
      cohort,
      runId: run.runId,
      message: `Backup run ${run.runId} names cohort ${cohort}, which this instance does not know, and copied ${run.objects} object(s). That is what a mistyped cohort name produces — a run that lists as complete while covering no real tree. Check the spelling before trusting it.`,
    });
  }
  return warnings;
}

/**
 * The all-cohorts plan: every known cohort that needs a run right now —
 * no complete run, or a stale one — in registry order, each naming the
 * cohort path its run is driven on. This is what an operator (or the
 * panel's one button) walks sequentially, one cohort at a time, so the
 * whole instance is covered without enumerating cohorts by hand and
 * without trusting the session's own cohort.
 *
 * Deliberately excluded: fresh cohorts (a run would only spend a full
 * copy to replace a current one), an empty shared tree, and every
 * unknown cohort — a mistyped name must never be auto-run, because
 * that is exactly the config-only run the warnings exist to name.
 * The plan is a read: taking the runs stays with the caller, chunked
 * per cohort, because one Worker request cannot walk a bucket and the
 * handler only ever holds one cohort's scoped bucket.
 */
export function contentBackupPlan(input: BackupCoverageInput): ContentBackupPlanEntry[] {
  return backupCoverage(input)
    // A registry row whose id cannot be named in a cohort path still
    // warns above, but it is never planned: the walk must only ever
    // drive routes the router will resolve to that cohort.
    .filter((entry) => entry.status !== "fresh" && normalizeCohort(entry.cohort) !== null)
    .map((entry) => ({
      cohort: entry.cohort,
      reason: entry.status as "missing" | "stale",
      path: `/c/${encodeURIComponent(entry.cohort)}/v1/admin/instance/content-backup`,
      lastCompleteAt: entry.finishedAt,
      ...(entry.ageDays === undefined ? {} : { ageDays: entry.ageDays }),
    }));
}

/**
 * Give up on an unfinished restore, on purpose.
 *
 * The marker exists so a half-restored bucket cannot be silently restarted, but
 * a refusal with no way out is its own trap: an operator whose restore died
 * would otherwise have to delete an object out of the backup bucket by hand.
 * Abandoning says what it keeps (the objects already written are NOT reverted —
 * nothing records what they replaced), clears the marker, and lets the next
 * restore start.
 */
export async function abandonContentRestore(
  env: any,
): Promise<{ ok: true; abandoned: RestoreMarker | null } | { ok: false; reason: BackupRefusal; message: string }> {
  const pair = bucketPair(env);
  if ("refusal" in pair) return { ok: false, reason: pair.refusal, message: refusalMessage(pair.refusal) };
  const markerKey = restoreMarkerKey(cohortOf(env));
  const existing = await pair.backup.get(markerKey);
  if (!existing) return { ok: true, abandoned: null };
  let marker: RestoreMarker | null = null;
  try {
    marker = JSON.parse(await existing.text()) as RestoreMarker;
  } catch {
    marker = null;
  }
  await pair.backup.delete(markerKey);
  return { ok: true, abandoned: marker };
}

/**
 * Put the backup back.
 *
 * Every object is verified against its recorded sha256 before it is written:
 * restoring a corrupted copy over a live one turns a backup into a second
 * problem. A dry run reports exactly what would be written and writes nothing,
 * because the first question after a loss is "what would this do", not "do it".
 *
 * The cursor is an index into the manifest, so a restore that stops halfway
 * resumes at the object it stopped on.
 */
export async function restoreContentBackup(
  env: any,
  input: { runId: string; dryRun?: boolean; limit?: number; cursor?: string | null },
): Promise<
  | {
      ok: true;
      dryRun: boolean;
      restored: number;
      wouldRestore: string[];
      skipped: number;
      corrupted: string[];
      nextCursor: string | null;
      done: boolean;
      total: number;
    }
  | {
      ok: false;
      reason: BackupRefusal;
      message: string;
      restored?: number;
      wouldRestore?: string[];
      skipped?: number;
      corrupted?: string[];
      nextCursor?: string | null;
      done?: boolean;
      total?: number;
      /** Where an unfinished restore stopped, and which run it was. */
      cursor?: string | null;
      unfinishedRunId?: string | null;
    }
> {
  const pair = bucketPair(env);
  if ("refusal" in pair) return { ok: false, reason: pair.refusal, message: refusalMessage(pair.refusal) };
  const manifest = await readManifest(pair.backup, input.runId);
  if (!manifest) return { ok: false, reason: "missing_manifest", message: refusalMessage("missing_manifest") };
  // The whole point: a restore writes every manifest key into THIS request's
  // content bucket, and the keys carry no cohort. Refuse a manifest from
  // another cohort rather than overwrite one batch with another's tree.
  const restoreMismatch = cohortRefusal(manifest, env);
  if (restoreMismatch) return restoreMismatch;

  const dryRun = input.dryRun === true;
  const limit = Math.min(40, Math.max(1, Math.floor(input.limit ?? 20)));
  const start = Math.max(0, Number.parseInt(String(input.cursor ?? "0"), 10) || 0);
  const slice = manifest.entries.slice(start, start + limit);
  // A real restore of the whole bucket may only begin when no earlier one is
  // still unfinished; a dry run changes nothing, so it is never blocked.
  const markerKey = restoreMarkerKey(cohortOf(env));
  if (!dryRun && start === 0) {
    const existing = await pair.backup.get(markerKey);
    if (existing) {
      const reason = "restore_unfinished";
      // Hand back the cursor the unfinished restore stopped at: the person who
      // meets this error is the one least able to go and read a JSON object out
      // of the bucket, and "resume it" is not advice without a number.
      let cursor: string | null = null;
      let runId: string | null = null;
      try {
        const marker = JSON.parse(await existing.text()) as Partial<RestoreMarker>;
        cursor = typeof marker.cursor === "string" ? marker.cursor : null;
        runId = typeof marker.runId === "string" ? marker.runId : null;
      } catch {
        // A corrupt marker still blocks the restore; it just cannot say where.
      }
      return { ok: false, reason, message: refusalMessage(reason), cursor, unfinishedRunId: runId };
    }
  }
  let restored = 0;
  let skipped = 0;
  const corrupted: string[] = [];
  const wouldRestore: string[] = [];

  for (const entry of slice) {
    const object = await pair.backup.get(backupObjectKey(manifest, entry.key));
    if (!object) {
      skipped += 1;
      continue;
    }
    const buffer = await object.arrayBuffer();
    const digest = await sha256Hex(buffer);
    if (digest !== entry.sha256) {
      corrupted.push(entry.key);
      continue;
    }
    wouldRestore.push(entry.key);
    if (dryRun) continue;
    await pair.content.put(entry.key, buffer, { httpMetadata: object.httpMetadata });
    restored += 1;
  }

  const next = start + slice.length;
  const done = next >= manifest.entries.length;
  if (!dryRun) {
    if (done) {
      await pair.backup.delete(markerKey).catch(() => undefined);
    } else {
      const marker: RestoreMarker = {
        runId: input.runId,
        cohort: cohortOf(env),
        startedAt: Date.now(),
        cursor: String(next),
        total: manifest.entries.length,
        restored,
      };
      await pair.backup.put(markerKey, JSON.stringify(marker), { httpMetadata: { contentType: "application/json" } });
    }
  }
  const envelope = {
    dryRun,
    restored,
    wouldRestore,
    skipped,
    corrupted,
    nextCursor: done ? null : String(next),
    done,
    total: manifest.entries.length,
  };
  // A page that had work to do and wrote nothing is not a success. It is
  // reported as a refusal that still carries the detail, so a caller can show
  // what was corrupt and decide whether to continue from `nextCursor`.
  if (!dryRun && slice.length > 0 && restored === 0) {
    const reason = "nothing_restored";
    return { ok: false, reason, message: refusalMessage(reason), ...envelope };
  }
  return { ok: true, ...envelope };
}
