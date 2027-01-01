/**
 * The cron handler: every scheduled job the instance runs, and the branching
 * between the two triggers in wrangler.toml.
 *
 * This is the one entry point with no request and no user. It shares the audit
 * chain, the bulk-op ledger and the cohort scoping with the request handlers,
 * which is why those live below it rather than beside it.
 */
import type { Env, Logger } from "./env";
import { now } from "./core";
import { createLogger } from "./http";
import { ensureShardSchema, telemetryDb } from "./d1";
import { type ChoiceCountRow, groupChoiceRows, qstatsMinSample, toPercentages } from "./question-stats-aggregate";
import { ANALYTICS_RETENTION_MS, QUESTION_QUALITY_SOURCE_RETENTION_MS, backfillStoredSessionQuality } from "./analytics";
import { DEFAULT_COHORT, cohortOf, withCohort } from "./tenant";
import { withScope } from "./request-scope";
import { deleteUploadTracking } from "./upload-slots";
import { cohortSettings, refreshWorkerPlan } from "./worker-plan";
import { refreshDirtyCategories, type RefreshResult } from "./search-index";
import { ledgerFrom } from "./backfill-scope";
import { sweepExpiredExamAttempts } from "./exams";
import { DAILY_ROLLUP_CRON, publishContentObject, unpublishContentObject } from "./content";
import { auditLog } from "./audit";
import { reconcileAccountDeletions } from "./account-deletion-complete";
import { reconcileAiAggregateCounters, utcDateString } from "./shared/daily";
import { planLimits } from "./plan-limits";
import { UPLOAD_EXPIRY_MS } from "./upload-multipart";
import { LOGIN_LOCKOUT_MS } from "./rate-limit";
import { LOGIN_CODE_WINDOW_MS } from "./login-codes";
import { reportExamsSchemaDrift } from "./exams-schema";
import { cleanupExpiredApkgExports, processApkgExports } from "./apkg/builder";
import { pushCronGateOpen, runPushCron } from "./push";
import { processPluginDeliveries } from "./plugins";
import { sweepExpiredStagedUploads } from "./mcp/uploads";
import { migrateLegacyAdminWebhookSecrets } from "./webhook-dispatch";
const AUDIT_RETENTION_MS = 365 * 24 * 60 * 60 * 1000;
// Contributor dedup: each (contributor, question) pair increments the
// aggregate counters exactly once, ever. Respondent rows are pruned after
// this window by the hourly cron.
const QBANK_STATS_RESPONDENT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
// ─── Maintenance cron ────────────────────────────────────────────────────────

/** The single configured cron is hourly; the heavy answer-stat precompute
 *  gates on the UTC hour so it runs at 00:00 and 12:00 without a second,
 *  overlapping trigger (which would double-run every other maintenance job). */
const QSTATS_REFRESH_HOURS = new Set([0, 12]);

/** Token/session expiry cleanup runs every 6h, not hourly. Every reader
 *  enforces expiry (and revocation) itself — sessions, refresh tokens,
 *  OAuth states, handoffs, reset/verify tokens and login codes are all
 *  selected with `expires_at > now` (revoked rows likewise filtered) —
 *  so an expired row lingering up to 6h is dead weight, never a usable
 *  credential. The hourly DELETEs each scanned their table 24x/day to
 *  remove rows that mostly were not there; 4 runs/day removes the same
 *  rows. Everything else in cleanupStale (retention prunes, upload
 *  aborts, rollups) keeps its hourly cadence. */
export function shouldRunTokenCleanup(scheduledTime: number): boolean {
  return new Date(scheduledTime).getUTCHours() % 6 === 0;
}

/** Retention prunes whose windows are measured in days (audit 365d, email
 *  and counters 90d, respondents 90d, proposals/conversations/markers)
 *  run on the same 6h cadence as token cleanup, not hourly: each is a
 *  DELETE statement that scans its index 24x/day to remove rows that
 *  mostly are not there, and a row surviving up to 6h past a 90-day
 *  window is invisible. The two prunes that stay hourly are the ones
 *  whose inflow can outrun a 6h drain at pruneRowsPerRun: analytics
 *  events (~8K rows/day vs 500/run) and presence (one row per tab-day),
 *  plus login_failures, whose lockout rows are a security surface.
 *  Backlog capacity for the slow tables is unchanged in kind: 4 runs x
 *  500 rows/day still drains 2,000/day/table, far above their inflow. */
export function shouldRunSlowPrune(scheduledTime: number): boolean {
  return shouldRunTokenCleanup(scheduledTime);
}

/** The same 6h cadence for the hourly cron's diagnostic / day-window
 *  sweeps that are not retention deletes: the exams-schema drift report
 *  (a sqlite_master read of every CREATE TABLE plus a state read, and
 *  the CPU to parse them — 24x/day to say "nothing changed"), the
 *  expired-.apkg cleanup (exports live seven days; an object deleted up
 *  to 6h after expiry is invisible), and the stale multipart-upload
 *  abort inside cleanupStale (UPLOAD_EXPIRY_MS is 24h). Measured on an
 *  idle instance (recording-DB probe, warm isolate, one cohort): the
 *  hourly run sent 25 statements at an off-cadence hour, 5 of them
 *  these sweeps plus the scheduled-content query folded below; after
 *  this gate and that fold it sends 20, and the 6h run is unchanged
 *  apart from the fold. What stays hourly is everything a student or
 *  an operator waits on: search refresh, scheduled publish/unpublish,
 *  exam sweeps, account-deletion reconcile, .apkg builds, push. */
export function shouldRunSlowSweep(scheduledTime: number): boolean {
  return shouldRunTokenCleanup(scheduledTime);
}

/**
 * Rebuild the student-facing answer-stat cache from the raw counter table.
 *
 * Uses the updated_at watermark so a run only recomputes packs whose source
 * actually changed — the raw table is never pruned, so a full scan would grow
 * unbounded. Both the grouped counts and the PERCENTAGES the student renders
 * are computed here, with the privacy min-sample gate applied. Admin keeps
 * reading the raw table at minSample=0.
 *
 * The candidate scan is bounded by a persisted watermark
 * (analytics_job_state 'qstats_cache_refresh'): the GROUP BY below used to
 * walk every (pack, question, choice) counter row ever recorded — measured
 * 38,401 rows read for an idle run over a 19,200-row fixture — three times
 * a day, just to learn nothing had changed. With a watermark from the last
 * completed pass, candidates come from the question_choice_stats_updated
 * index range past it, so an idle run reads the state row, the index
 * ceiling and an empty window. The unbounded scan remains the fallback
 * when there is no watermark yet, the min-sample gate changed (every
 * cached blob is stale), or the watermark sits past the table's ceiling
 * (a restored/truncated stats table). A pass that hits the per-run cap
 * does not advance the watermark, so the backlog it deferred is
 * re-derived next run instead of being skipped.
 */
const QSTATS_REFRESH_STATE = "qstats_cache_refresh";
const QSTATS_REFRESH_PER_RUN = 500;
// The watermark trails the pass start by a minute: a counter row
// committed while a pass runs can carry an updated_at at or below the
// ceiling that pass captured, and the overlap makes the next pass
// re-derive it from the window instead of trusting that it was seen.
// It never trails the ceiling itself — on an idle table the ceiling is
// the last answer ever recorded, and trailing it would re-read that
// final minute's rows on every pass forever.
const QSTATS_WATERMARK_OVERLAP_MS = 60_000;

interface QstatsRefreshWatermark {
  maxUpdated: number;
  minSample: number;
}

function parseQstatsWatermark(value: string | null | undefined): QstatsRefreshWatermark | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<QstatsRefreshWatermark>;
    const maxUpdated = Number(parsed?.maxUpdated);
    const minSample = Number(parsed?.minSample);
    if (!Number.isFinite(maxUpdated) || maxUpdated < 0 || !Number.isFinite(minSample)) return null;
    return { maxUpdated, minSample };
  } catch {
    return null;
  }
}

/** Exported for the regression test: the candidate scan it runs is the
 *  thing that billed the whole stats table three times a day. */
export async function refreshQuestionStatsCache(env: Env): Promise<void> {
  await ensureShardSchema(env, "telemetry");
  const db = telemetryDb(env);
  const minSample = qstatsMinSample(env);
  const passStartedAt = now();
  try {
    // Capture the ceiling first: rows landing during the pass carry a
    // later updated_at (or fall inside the overlap), so advancing the
    // watermark to this ceiling can never skip them. MAX over the
    // updated_at index is one row, not a scan.
    const ceilingRow = await db.prepare(
      "SELECT MAX(updated_at) AS max_updated FROM question_choice_stats",
    ).first<{ max_updated: number | null }>();
    if (ceilingRow?.max_updated == null) return;
    const ceiling = Number(ceilingRow.max_updated);
    if (!Number.isFinite(ceiling)) return;
    const stateRow = await db.prepare(
      "SELECT value FROM analytics_job_state WHERE name = ?",
    ).bind(QSTATS_REFRESH_STATE).first<{ value: string }>().catch(() => null);
    const watermark = parseQstatsWatermark(stateRow?.value);
    const windowed = watermark !== null
      && watermark.minSample === minSample
      && watermark.maxUpdated <= ceiling;
    // No separate read of the cache table: the HAVING below already
    // returns only uids whose source moved past the cached watermark
    // (or whose min-sample gate changed), so loading every cached row
    // — one per pack uid, ~750 on the trial content — to re-check
    // that in JS billed the whole table on every run for nothing.
    // LIMIT is cap+1 so a backlog is visible: processing a full cap
    // with more behind it must not advance the watermark.
    // INDEXED BY on the windowed form: left to itself the planner walks
    // the (uid, qid, choice) primary key to serve GROUP BY uid without a
    // sort and filters updated_at row by row — measured MORE rows read
    // than the unbounded scan it replaced. The index is created by both
    // the telemetry migration and the shard bootstrap, so naming it
    // cannot strand an instance that has the table.
    const candidateSql = `SELECT s.uid AS uid, MAX(s.updated_at) AS max_updated,
               MAX(COALESCE(c.min_sample, -1)) AS cached_min_sample
        FROM question_choice_stats s ${windowed ? "INDEXED BY question_choice_stats_updated" : ""}
        LEFT JOIN question_choice_stats_cache c ON c.uid = s.uid
        ${windowed ? "WHERE s.updated_at > ? AND s.updated_at <= ?" : ""}
        GROUP BY s.uid
        HAVING MAX(s.updated_at) > COALESCE(c.source_max_updated, -1)
           OR COALESCE(c.min_sample, -1) != ?
        ORDER BY (c.uid IS NULL) DESC, COALESCE(c.computed_at, 0) ASC
        LIMIT ${QSTATS_REFRESH_PER_RUN + 1}`;
    const sources = windowed
      ? await db.prepare(candidateSql).bind(watermark.maxUpdated, ceiling, minSample)
        .all<{ uid: string; max_updated: number; cached_min_sample: number }>()
      : await db.prepare(candidateSql).bind(minSample)
        .all<{ uid: string; max_updated: number; cached_min_sample: number }>();
    const candidates = sources.results ?? [];
    const computedAt = now();
    // Chunked, not per pack: a SELECT and an upsert per candidate was
    // 2 statements x up to QSTATS_REFRESH_PER_RUN packs, sequentially —
    // 1,000 subrequests at the cap, past the free-plan invocation wall,
    // so a busy pass died mid-way and (watermark unadvanced) re-did the
    // same head next run. 16 packs per chunk keeps the multi-row upsert
    // under the 100-bind ceiling (16 x 6); same rows read and written,
    // and a chunk that fails still leaves earlier chunks landed with
    // the watermark unadvanced, exactly the old resume shape.
    const due = candidates.slice(0, QSTATS_REFRESH_PER_RUN);
    for (let i = 0; i < due.length; i += 16) {
      const chunk = due.slice(i, i + 16);
      const rows = await db.prepare(
        `SELECT uid, qid, choice, options_count, count FROM question_choice_stats WHERE uid IN (${chunk.map(() => "?").join(", ")})`,
      ).bind(...chunk.map((source) => source.uid)).all<ChoiceCountRow & { uid: string }>();
      const byUid = new Map<string, ChoiceCountRow[]>();
      for (const row of rows.results ?? []) {
        const list = byUid.get(row.uid);
        if (list) list.push(row);
        else byUid.set(row.uid, [row]);
      }
      const binds: unknown[] = [];
      for (const source of chunk) {
        const stats = groupChoiceRows(byUid.get(source.uid) ?? [], minSample);
        binds.push(source.uid, JSON.stringify(stats), JSON.stringify(toPercentages(stats)), computedAt, source.max_updated, minSample);
      }
      await db.prepare(
        `INSERT INTO question_choice_stats_cache (uid, stats, percentages, computed_at, source_max_updated, min_sample)
         VALUES ${chunk.map(() => "(?, ?, ?, ?, ?, ?)").join(", ")}
         ON CONFLICT(uid) DO UPDATE SET
           stats = excluded.stats, percentages = excluded.percentages,
           computed_at = excluded.computed_at, source_max_updated = excluded.source_max_updated,
           min_sample = excluded.min_sample`,
      ).bind(...binds).run();
    }
    // Advance only on a complete pass. A windowed pass never moves the
    // watermark backwards (an idle table's ceiling can sit inside the
    // overlap); a full pass restamps it outright, which is also what
    // heals a watermark left past the ceiling by a restore. One row
    // write per completed pass, and only when the value moved.
    if (candidates.length <= QSTATS_REFRESH_PER_RUN) {
      const reached = Math.max(0, Math.min(ceiling, passStartedAt - QSTATS_WATERMARK_OVERLAP_MS));
      const nextMax = windowed ? Math.max(watermark.maxUpdated, reached) : reached;
      if (!watermark || watermark.maxUpdated !== nextMax || watermark.minSample !== minSample) {
        await db.prepare(
          `INSERT INTO analytics_job_state (name, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        ).bind(
          QSTATS_REFRESH_STATE,
          JSON.stringify({ maxUpdated: nextMax, minSample } satisfies QstatsRefreshWatermark),
          computedAt,
        ).run();
      }
    }
  } catch (error) {
    // Cached reads have a live fallback, so a failed precompute is not fatal.
    console.error("[qstats] cache refresh failed:", error);
  }
}

/**
 * The hourly cron's exams schema check.
 *
 * Reports through reportExamsSchemaDrift so a database that is legitimately
 * behind logs once per change instead of once per hour (see exams-schema.ts).
 */
export async function reportExamsSchemaDriftCron(env: Env): Promise<void> {
  await reportExamsSchemaDrift(env.EXAMS_DB, env.DB, (message, meta) => console.error(`[exams-schema] ${message}`, meta));
}

export async function cleanupStale(env: Env, scheduledTime: number, _log?: Logger): Promise<void> {
  const log = _log || createLogger();
  try {
    const cutoff = now() - AUDIT_RETENTION_MS;
    const analyticsCutoff = now() - ANALYTICS_RETENTION_MS;
    // No `PRAGMA foreign_keys = ON` statement: D1 enforces declared foreign
    // keys by default, and a PRAGMA inside a batch is transaction-local, so it
    // was a no-op. Leaving it out also removes the one statement that could
    // abort the whole sweep (a failed statement fails the batch, and the catch
    // below only logs — see JOB-01).
    // Bounded like every retention delete below (pruneRowsPerRun per
    // table): every reader enforces expiry/revocation itself, so a
    // backlog draining over successive 6h runs is dead weight, never a
    // usable credential - while one unbounded pass over a stuffed
    // login_codes/sessions backlog bills the whole table at once.
    const tokenPruneLimit = planLimits().pruneRowsPerRun;
    const tokenCleanup = shouldRunTokenCleanup(scheduledTime)
      ? [
        env.DB.prepare("DELETE FROM oauth_states WHERE state IN (SELECT state FROM oauth_states WHERE expires_at < ? LIMIT ?)").bind(now(), tokenPruneLimit),
        env.DB.prepare("DELETE FROM auth_handoffs WHERE id IN (SELECT id FROM auth_handoffs WHERE expires_at < ? LIMIT ?)").bind(now(), tokenPruneLimit),
        env.DB.prepare("DELETE FROM password_reset_tokens WHERE id IN (SELECT id FROM password_reset_tokens WHERE expires_at < ? LIMIT ?)").bind(now(), tokenPruneLimit),
        env.DB.prepare("DELETE FROM email_verify_tokens WHERE id IN (SELECT id FROM email_verify_tokens WHERE expires_at < ? LIMIT ?)").bind(now(), tokenPruneLimit),
        // login_codes rows outlive expiry by the cumulative-limit window:
        // the daily issuance cap counts created_at over 24h, so pruning
        // at expiry (10 minutes) would erase the history the cap reads
        // and hand a guesser a fresh allowance every sweep.
        env.DB.prepare("DELETE FROM login_codes WHERE id IN (SELECT id FROM login_codes WHERE created_at < ? LIMIT ?)").bind(now() - LOGIN_CODE_WINDOW_MS, tokenPruneLimit),
        // MCP OAuth codes were the one credential table this sweep never
        // pruned: exchanged and expired codes accumulated forever, cleaned
        // only opportunistically for a client that authorized again. The
        // claim path enforces expiry and single use itself, so a code
        // surviving to the next 6h pass is dead weight, never usable.
        env.DB.prepare("DELETE FROM mcp_oauth_codes WHERE code_hash IN (SELECT code_hash FROM mcp_oauth_codes WHERE expires_at < ? LIMIT ?)").bind(now(), tokenPruneLimit),
        env.DB.prepare("DELETE FROM sessions WHERE id IN (SELECT id FROM sessions WHERE expires_at < ? OR revoked_at IS NOT NULL LIMIT ?)").bind(now(), tokenPruneLimit),
      ]
      : [];
    // Every retention delete below is BOUNDED to pruneRowsPerRun, the
    // same bound the analytics prune already had: DELETEs bill the
    // removed rows plus their index entries, so an unbounded hourly
    // delete turns any backlog (a credential-stuffing run's lockout
    // rows, a bulk import's audit rows, a retention change) into a
    // one-pass quota burn - the shape of the search-refresh incident.
    // Steady state deletes what the day wrote either way; a backlog
    // drains over successive runs instead of billing in one.
    const pruneLimit = planLimits().pruneRowsPerRun;
    const slowPrune = shouldRunSlowPrune(scheduledTime);
    await env.DB.batch([
      ...tokenCleanup,
      // Lockout rows past their lock window are dead weight - drop them.
      env.DB.prepare("DELETE FROM login_failures WHERE (identifier, ip) IN (SELECT identifier, ip FROM login_failures WHERE locked_until IS NOT NULL AND locked_until < ? LIMIT ?)").bind(now() - LOGIN_LOCKOUT_MS, pruneLimit),
      ...(slowPrune ? [
        env.DB.prepare("DELETE FROM admin_audit WHERE rowid IN (SELECT rowid FROM admin_audit WHERE created_at < ? AND rowid < COALESCE((SELECT MIN(rowid) FROM admin_audit WHERE created_at >= ?), 9223372036854775807) ORDER BY rowid ASC LIMIT ?)").bind(cutoff, cutoff, pruneLimit),
        // Email delivery log: 90 days of accountability, then drop.
        env.DB.prepare("DELETE FROM email_log WHERE id IN (SELECT id FROM email_log WHERE created_at < ? LIMIT ?)").bind(now() - 90 * 24 * 60 * 60 * 1000, pruneLimit),
      ] : []),
    ]);
    // Revoked refresh rows are reuse-detection evidence: a spent
    // ancestor replayed later must still name its family. The
    // descendant's 30-day idle window slides on every rotation, so a
    // fixed 7-days-after-revocation (or at-expiry) prune erased the
    // evidence while the family it incriminates was still live — a
    // victim returning after a week replayed an ancestor the sweep
    // had deleted and the copy survived. An ancestor is therefore
    // pruned only once NO member of its family is live (legacy
    // NULL-family rows keep the old schedule: rotation stamps the
    // family onto the spent row, so a NULL row never produced a
    // descendant). Rows accumulate one per rotation for the life of
    // a family — bounded by the family's own lifetime, and cheaper
    // than the delete writes they defer. Its own statement, not the
    // batch above: a database that predates migration 0081 has no
    // family_id column, and the prune falls back to the old schedule
    // there instead of failing the whole token sweep.
    if (shouldRunTokenCleanup(scheduledTime)) {
      try {
        await env.DB.prepare("DELETE FROM refresh_tokens WHERE id IN (SELECT rt.id FROM refresh_tokens rt WHERE (rt.expires_at < ? OR (rt.revoked_at IS NOT NULL AND rt.revoked_at < ?)) AND NOT EXISTS (SELECT 1 FROM refresh_tokens live WHERE live.family_id = rt.family_id AND live.revoked_at IS NULL AND live.expires_at > ?) LIMIT ?)")
          .bind(now(), now() - 7 * 24 * 60 * 60 * 1000, now(), tokenPruneLimit).run();
      } catch (error) {
        if (!/no such column:[^\n]*family_id|has no column named family_id/i.test(String((error as { message?: string })?.message ?? error))) throw error;
        await env.DB.prepare("DELETE FROM refresh_tokens WHERE id IN (SELECT id FROM refresh_tokens WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?) LIMIT ?)")
          .bind(now(), now() - 7 * 24 * 60 * 60 * 1000, tokenPruneLimit).run();
      }
    }
    // Attempt session markers (migration 0057) only have to outlive the
    // replay window; 180 days matches the attempt_items retention the
    // schema documents. Its own statement, not the batch above: an
    // instance that has not applied 0057 yet must not lose the whole
    // retention sweep to one missing table.
    if (slowPrune) await env.DB.prepare(
      "DELETE FROM attempt_session_markers WHERE (user_id, cohort_id, semester_id, source, session_id, pack_uid) IN (SELECT user_id, cohort_id, semester_id, source, session_id, pack_uid FROM attempt_session_markers WHERE created_at < ? LIMIT ?)",
    ).bind(now() - 180 * 24 * 60 * 60 * 1000, pruneLimit).run().catch(() => {});
    // Abandoned multipart uploads: a crashed tab never calls abort, and the
    // Workers R2 API exposes no listMultipartUploads, so D1-tracked
    // in-flight uploads are the only record of staged parts still billing.
    // Abort whatever is older than UPLOAD_EXPIRY_MS and forget it. Bounded
    // per run; the remainder ages into the next cron. On the 6h slow-sweep
    // cadence, not hourly: the expiry window is 24h, so an abort landing
    // up to 6h later changes nothing but the statement count.
    if (env.CONTENT && slowPrune) {
      try {
        const stale = await env.DB.prepare(
          "SELECT upload_id, r2_key, cohort_id, semester_id FROM content_uploads WHERE touched_at < ? ORDER BY touched_at ASC LIMIT ?"
        ).bind(now() - UPLOAD_EXPIRY_MS, planLimits().staleUploadAbortLimit)
          .all<{ upload_id: string; r2_key: string; cohort_id: string | null; semester_id: string | null }>();
        let purged = 0;
        for (const row of stale.results) {
          // The parts live under the prefix of the workspace that minted
          // the upload (migration 0080 stamps it on the row); cron holds
          // the raw bucket, so rebind to the row's own scope. Aborting at
          // the bare key aimed at a prefix where the upload does not
          // exist, and the tracking was deleted anyway — the staged parts
          // billed forever with nothing naming them. A pre-0080 row has
          // no scope: the default cohort's batch-wide prefix is the only
          // guess available, and the keep-on-failure rule below bounds
          // the damage when the guess is wrong.
          const scoped = withScope(env, {
            cohortId: row.cohort_id || DEFAULT_COHORT,
            semesterId: row.semester_id ?? null,
          });
          try {
            await scoped.CONTENT!.resumeMultipartUpload(row.r2_key, row.upload_id).abort();
          } catch {
            // Keep the tracking — it is the only record naming the parts —
            // but move the row to the back of the queue so one upload R2
            // keeps refusing cannot head-of-line block every later sweep.
            await env.DB.prepare("UPDATE content_uploads SET touched_at = ? WHERE upload_id = ?")
              .bind(now(), row.upload_id).run().catch(() => {});
            continue;
          }
          await deleteUploadTracking(env.DB, row.upload_id).catch(() => {});
          purged += 1;
        }
        if (purged > 0) log.info(`purged ${purged} stale multipart uploads`);
      } catch (error: any) {
        log.error("stale upload purge failed", { error: error.message });
      }
    }
    // Expired MCP staged uploads: access-time expiry only reaches an
    // owner who comes back, so the sweep reclaims abandoned folders
    // (a deleted account's included) from the raw bucket. Same slow
    // cadence and bounded-per-run shape as the multipart purge above.
    if (env.CONTENT && slowPrune) {
      try {
        const swept = await sweepExpiredStagedUploads(env.CONTENT as never, now());
        if (swept > 0) log.info(`swept ${swept} expired MCP staged uploads`);
      } catch (error: any) {
        log.error("staged upload sweep failed", { error: error.message });
      }
    }
    // Legacy admin webhook secrets at rest: the dispatcher is
    // deliberately unwired (activation deferred), so its upgrade
    // never runs and a plaintext signing secret would sit in D1
    // until revival. Migrate the rows (bounded, compare-and-swap)
    // on the slow cadence — this sends nothing and enables nothing.
    if (slowPrune) {
      try {
        const migrated = await migrateLegacyAdminWebhookSecrets(env);
        if (migrated.migrated > 0) log.info(`migrated ${migrated.migrated} legacy admin webhook secrets`);
      } catch (error: any) {
        log.error("admin webhook secret migration failed", { error: error.message });
      }
    }
    // Telemetry tables live in the telemetry shard when bound (falls back to
    // the primary DB otherwise), so they are pruned in their own batch — a
    // D1 batch cannot span two databases.
    await ensureShardSchema(env, "telemetry");
    const tdb = telemetryDb(env);
    // Incremental daily rollup — replaces the old "recompute the last 2 days
    // every hour" pass (~50k row scans × 24 runs = 1.2M reads/day at the
    // write cap). Days are finalized exactly once: ingest clamps client
    // timestamps to the last hour (see handleAnalyticsEvents), so a closed
    // UTC day can stop receiving events one hour after it ends. Each run
    // recomputes — fully and idempotently — only the days that are not yet
    // final, which in steady state is yesterday for the first cron run past
    // 01:00 and nothing for the remaining 23 runs. A missed run (or an
    // outage) self-heals on the next one, since the window advances from the
    // persisted marker, not from wall-clock recency.
    const t = now();
    const finalizableBeforeIso = utcDateString(t - 3_600_000); // strictly older days only
    // Both telemetry markers in one statement: the rollup's last_day and
    // the AI-aggregate reconcile marker (handed to
    // reconcileAiAggregateCounters below) used to be two point reads an
    // hour apart in the same invocation. On failure both fall back to
    // their old separate reads, so a missing job-state table cannot
    // cost the rollup its marker.
    let aiAggMarker: string | null | undefined;
    const state = await (async (): Promise<{ last_day: string } | null> => {
      try {
        const rows = await tdb.prepare(
          "SELECT 'rollup' AS k, last_day AS v FROM analytics_rollup_state WHERE id = 1 " +
          "UNION ALL SELECT name AS k, value AS v FROM analytics_job_state WHERE name = 'ai_agg_reconcile'",
        ).all<{ k: string; v: string }>();
        let rollup: { last_day: string } | null = null;
        aiAggMarker = null;
        for (const row of rows.results ?? []) {
          if (row.k === "rollup") rollup = { last_day: row.v };
          else if (row.k === "ai_agg_reconcile") aiAggMarker = row.v;
        }
        return rollup;
      } catch {
        aiAggMarker = undefined;
        return tdb
          .prepare("SELECT last_day FROM analytics_rollup_state WHERE id = 1")
          .first<{ last_day: string }>()
          .catch(() => null);
      }
    })();
    // Every day <= last_day is already final; scanning resumes at the next
    // day. No marker yet (fresh install) ⇒ re-verify the last 3 closed days.
    const sinceDay = state?.last_day && Number.isFinite(Date.parse(state.last_day))
      ? state.last_day
      : utcDateString(t - 4 * 86_400_000);
    const windowStart = Date.parse(sinceDay) + 86_400_000;      // first non-final day
    const windowEnd = Date.parse(finalizableBeforeIso);         // first not-yet-finalizable day
    const lastFinalizedIso = utcDateString(Date.parse(finalizableBeforeIso) - 86_400_000);
    await tdb.batch([
      ...(Number.isFinite(windowStart) && Number.isFinite(windowEnd) && windowEnd > windowStart
        ? [
          tdb.prepare(`INSERT INTO analytics_daily (day, event_type, events)
        SELECT strftime('%Y-%m-%d', created_at / 1000, 'unixepoch') AS day, event_type, COUNT(*) AS events
        FROM analytics_events WHERE created_at >= ? AND created_at < ? GROUP BY day, event_type
        ON CONFLICT(day, event_type) DO UPDATE SET events = excluded.events`).bind(windowStart, windowEnd),
          // Per-day distinct-tab counts: analytics_day_stats carries one row
          // per day so the admin overview can total a range over ~30 tiny
          // rollup rows instead of a COUNT(DISTINCT session_id) scan of
          // every raw event in range (the single largest D1 read the
          // instance made - 100K+ rows per call). Days are only finalized
          // once in this table, so a range spanning pre-rollup days reports
          // those days' sessions as 0 - the counts resume being exact from
          // the day the table was created.
          tdb.prepare(`INSERT INTO analytics_day_stats (day, sessions)
        SELECT strftime('%Y-%m-%d', created_at / 1000, 'unixepoch') AS day, COUNT(DISTINCT session_id) AS sessions
        FROM analytics_events WHERE created_at >= ? AND created_at < ? GROUP BY day
        ON CONFLICT(day) DO UPDATE SET sessions = excluded.sessions`).bind(windowStart, windowEnd),
        ]
        : []),
      // MAX() keeps the marker monotonic across clock jitter; ISO dates
      // compare correctly as strings. Written only when the finalized day
      // actually advances (or no marker exists yet): the unconditional
      // upsert billed one row write every hour, 24/day, to store the
      // value already there.
      ...(!state?.last_day || lastFinalizedIso > state.last_day
        ? [tdb.prepare(`INSERT INTO analytics_rollup_state (id, last_day) VALUES (1, ?)
        ON CONFLICT(id) DO UPDATE SET last_day = MAX(last_day, excluded.last_day)`).bind(lastFinalizedIso)]
        : []),
      // Retention prune. DELETEs bill as row writes too (D1 counts the
      // removed rows and the index entries they drop, ~4 per event row), so
      // the prune is BOUNDED rather than one unbounded DELETE. Sized for
      // steady state: the table gains ~8K event rows/day after pings stopped
      // being rows, and each run removes at most 500, so 24 runs/day give
      // ~12K/day of capacity - comfortably above inflow, with a fixed
      // worst-case billing ceiling (~12K rows x ~4) even if a future traffic
      // spike outruns it. A retention SHORTENING is a separate, deliberate
      // operation (see ANALYTICS_RETENTION_MS): the backlog it creates must be
      // drained in planned chunks, because this bound would otherwise sit
      // maxed for weeks and bill the delete path every day.
      tdb.prepare("DELETE FROM analytics_events WHERE id IN (SELECT id FROM analytics_events WHERE created_at < ? LIMIT ?)").bind(analyticsCutoff, planLimits().pruneRowsPerRun),
      // Presence rows expire one day after their last heartbeat: the table
      // only needs to answer "who is live right now" (5-minute window), so
      // this keeps it at one row per tab-session seen today.
      tdb.prepare("DELETE FROM analytics_presence WHERE session_id IN (SELECT session_id FROM analytics_presence WHERE last_seen < ? LIMIT ?)").bind(t - 24 * 60 * 60 * 1000, planLimits().pruneRowsPerRun),
      // Daily counters: keep 40 days — the longest readers are the month
      // cap (31d) and the admin chart (30d), and every retained day-row is
      // visited by each prefix sum over the ledger.
      ...(slowPrune ? [
      telemetryDb(env).prepare("DELETE FROM daily_counters WHERE (name, day) IN (SELECT name, day FROM daily_counters WHERE day < ? LIMIT ?)").bind(utcDateString(now() - 40 * 24 * 60 * 60 * 1000), planLimits().pruneRowsPerRun),
      // Choice-stats respondent rows: only needed to dedup contributors;
      // past this window a contributor may legitimately count again. The
      // choice AGGREGATES in question_choice_stats are never pruned.
      // Bounded like the event prune: steady state deletes what the day wrote
      // (~2.6K rows), and a bound keeps a backlog from billing the whole table
      // in one hourly burst.
      telemetryDb(env).prepare("DELETE FROM question_choice_respondents WHERE rowid IN (SELECT rowid FROM question_choice_respondents WHERE created_at < ? LIMIT ?)").bind(now() - QBANK_STATS_RESPONDENT_RETENTION_MS, planLimits().pruneRowsPerRun),
      // Question-quality idempotency ledger: only needed long enough that a
      // device re-pushing an old session cannot double-count. The per-item
      // AGGREGATES it protects are never pruned. WITHOUT ROWID, so the delete
      // targets the composite key rather than a rowid.
      telemetryDb(env).prepare("DELETE FROM question_item_sources WHERE (user_id, session_id) IN (SELECT user_id, session_id FROM question_item_sources WHERE created_at < ? LIMIT ?)").bind(now() - QUESTION_QUALITY_SOURCE_RETENTION_MS, planLimits().pruneRowsPerRun),
      ] : []),
    ]);

    // Decided access requests carry a name, an email and a free-text
    // note from someone who may never have joined; nothing pruned them,
    // so that PII accumulated forever. 180 days past the decision is a
    // full semester cycle of admin history; pending rows are the queue
    // itself and are never pruned. Bounded and best-effort like the
    // prunes below.
    if (slowPrune) await env.DB.prepare("DELETE FROM access_requests WHERE id IN (SELECT id FROM access_requests WHERE status != 'pending' AND decided_at IS NOT NULL AND decided_at < ? LIMIT ?)")
      .bind(now() - 180 * 24 * 60 * 60 * 1000, planLimits().pruneRowsPerRun)
      .run()
      .catch(() => undefined);

    // Decided semester requests are history the queue list only shows
    // recent-first; nothing pruned them, so a row per ask accumulated
    // forever. Same 180-day window as access requests; pending rows
    // are the queue itself and are never pruned. Bounded, best-effort.
    if (slowPrune) await env.DB.prepare("DELETE FROM semester_requests WHERE id IN (SELECT id FROM semester_requests WHERE status != 'pending' AND decided_at IS NOT NULL AND decided_at < ? LIMIT ?)")
      .bind(now() - 180 * 24 * 60 * 60 * 1000, planLimits().pruneRowsPerRun)
      .run()
      .catch(() => undefined);

    // Support deletes are soft (resolved tickets only) and nothing ever
    // hard-deleted them: the thread, its messages and the legacy ticket
    // row kept the student's words forever, with no restore door to
    // justify keeping them. A 30-day grace past deleted_at, then the
    // rows go — messages first, while their thread still names them.
    // Bounded and best-effort like the prunes around it.
    if (slowPrune) {
      const supportCutoff = now() - 30 * 24 * 60 * 60 * 1000;
      const supportLimit = planLimits().pruneRowsPerRun;
      await env.DB.batch([
        env.DB.prepare("DELETE FROM support_messages WHERE id IN (SELECT m.id FROM support_messages m JOIN support_threads th ON th.id = m.thread_id WHERE th.deleted_at IS NOT NULL AND th.deleted_at < ? LIMIT ?)").bind(supportCutoff, supportLimit),
        // A thread goes only once its messages have drained, so a
        // backlog past one run's bound never orphans the remainder.
        env.DB.prepare("DELETE FROM support_threads WHERE id IN (SELECT th.id FROM support_threads th WHERE th.deleted_at IS NOT NULL AND th.deleted_at < ? AND NOT EXISTS (SELECT 1 FROM support_messages m WHERE m.thread_id = th.id) LIMIT ?)").bind(supportCutoff, supportLimit),
        env.DB.prepare("DELETE FROM support_tickets WHERE id IN (SELECT id FROM support_tickets WHERE deleted_at IS NOT NULL AND deleted_at < ? LIMIT ?)").bind(supportCutoff, supportLimit),
      ]).catch(() => undefined);
    }

    // Closed voice sessions are read only by the close path itself;
    // nothing pruned them, so a row per call accumulated forever.
    // 90 days keeps a quarter of cost history; live sessions (closed_at
    // NULL) are never pruned. Bounded and best-effort.
    if (slowPrune) await env.DB.prepare("DELETE FROM ai_voice_sessions WHERE id IN (SELECT id FROM ai_voice_sessions WHERE closed_at IS NOT NULL AND closed_at < ? LIMIT ?)")
      .bind(now() - 90 * 24 * 60 * 60 * 1000, planLimits().pruneRowsPerRun)
      .run()
      .catch(() => undefined);

    // Analysis checks are a run's resume cursor (MAX(question_id)) plus
    // per-question tokens the run row already totals; a done run never
    // steps again, yet its check rows — one per question — accumulated
    // forever. 90 days past finishing, bounded; running/paused runs
    // keep their cursor. Flags and the run row itself stay.
    if (slowPrune) await env.DB.prepare("DELETE FROM qbank_analysis_checks WHERE (run_id, question_id) IN (SELECT c.run_id, c.question_id FROM qbank_analysis_checks c JOIN qbank_analysis_runs r ON r.id = c.run_id WHERE r.status = 'done' AND r.finished_at IS NOT NULL AND r.finished_at < ? LIMIT ?)")
      .bind(now() - 90 * 24 * 60 * 60 * 1000, planLimits().pruneRowsPerRun)
      .run()
      .catch(() => undefined);

    // Spent and expired assistant proposals live in the main database, not the
    // telemetry one: the table only has to answer "was this used", so a day
    // past expiry is enough to keep one. Best-effort, like every other prune.
    if (slowPrune) await env.DB.prepare("DELETE FROM ai_assistant_proposals WHERE id IN (SELECT id FROM ai_assistant_proposals WHERE expires_at < ? LIMIT ?)")
      .bind(now() - 24 * 60 * 60 * 1000, planLimits().pruneRowsPerRun)
      .run()
      .catch(() => undefined);

    // The admin assistant's conversations go the same way, on the same pass:
    // a row is kept 30 days after its last change, so the history an admin
    // comes back to is the recent one and nothing older lingers in the table.
    if (slowPrune) await env.DB.prepare("DELETE FROM ai_assistant_conversations WHERE (user_id, conversation_id) IN (SELECT user_id, conversation_id FROM ai_assistant_conversations WHERE updated_at < ? LIMIT ?)")
      .bind(now() - 30 * 24 * 60 * 60 * 1000, planLimits().pruneRowsPerRun)
      .run()
      .catch(() => undefined);
    // Dynamic OAuth client registrations are pre-auth — one row per
    // call, up to ~20KB of redirect URIs — and this table was the one
    // credential-adjacent table no sweep pruned, so registrations that
    // never completed a consent accumulated forever. A client that did
    // authorize is kept: the api_tokens row its grant minted (named
    // "MCP · <client name>", the same evidence the consent page's
    // first-time check reads) proves the registration is live, and a
    // client mid-consent still holds a code row. The name test is a
    // 32-character prefix, not the full truncated name, so a name the
    // JS-side truncation and SQLite's substr count differently (astral
    // characters) still keeps its client — a false keep costs one
    // row, a false prune breaks a connected app. 90 days is far past
    // any registration-to-consent gap; a pruned client simply
    // registers again. Bounded and best-effort like the prunes above:
    // an instance without the table must not lose the sweep.
    if (slowPrune) await env.DB.prepare(
      `DELETE FROM mcp_oauth_clients WHERE client_id IN (
         SELECT c.client_id FROM mcp_oauth_clients c
          WHERE c.created_at < ?
            AND NOT EXISTS (SELECT 1 FROM api_tokens t
                             WHERE instr(t.name, 'MCP · ' || substr(COALESCE(c.client_name, 'client'), 1, 32)) = 1)
            AND NOT EXISTS (SELECT 1 FROM mcp_oauth_codes k WHERE k.client_id = c.client_id)
          LIMIT ?)`,
    ).bind(now() - 90 * 24 * 60 * 60 * 1000, planLimits().pruneRowsPerRun).run().catch(() => undefined);
    // Aggregate AI counters: reconcile closed days (phase B1; reads still
    // prefix-scan until B2 deploys after this has run).
    await reconcileAiAggregateCounters(env, scheduledTime, aiAggMarker);
    log.info("cleanupStale completed");
  } catch (error: any) {
    log.error("cleanupStale failed", { error: error.message });
  }
}

/** Run a per-item cron batch without letting one bad object abort the rest. */
export async function runScheduledBatch<T extends { id?: string }>(
  items: T[],
  label: string,
  run: (item: T) => Promise<void>,
  log: { error(message: string, meta?: Record<string, unknown>): void },
): Promise<void> {
  for (const item of items) {
    try {
      await run(item);
    } catch (error: any) {
      // A missing binding, ownership collision or live divergence on ONE
      // pack must not skip every other scheduled publish/unpublish.
      log.error(`scheduled ${label} failed`, { contentId: item.id, error: error?.message });
    }
  }
}

// M3: Content scheduling — part of the cron handler

/** Due scheduled rows one cohort pass will act on, per direction.
 *  Publishing is not a row flip: publishContentObject copies bytes in
 *  R2 and rewrites the category manifest, so an unbounded sweep turns
 *  one bulk schedule (or a backlog after downtime) into a single cron
 *  invocation that bills the whole set and dies on the subrequest cap
 *  halfway, re-doing the head next hour. Bounded oldest-first, the
 *  remainder simply lands on the next hourly pass. */
export const SCHEDULED_CONTENT_PER_RUN = 25;

export async function processScheduledContent(env: Env, _log?: Logger): Promise<void> {
  const log = _log || createLogger();
  try {
    const t = now();
    // The cron runs this once per cohort with a storage-scoped env, but the
    // scheduled rows live in one table for the whole instance, so every query
    // here has to name the cohort it is acting for. Without it the first pass
    // publishes every cohort's due pack into its own bucket - the pack's body
    // lands under another batch's prefix and its row is stamped published, so
    // the cohort it was scheduled for never gets it and the wrong students do.
    const cohort = cohortOf(env);
    // One statement for all three sets, as a UNION ALL of the three
    // capped index ranges it used to send separately (elapsed windows,
    // publishable rows, unpublishable rows): each branch keeps its own
    // ORDER BY + LIMIT, so no cap can starve another, and an idle cohort
    // pays one statement instead of two, every hour. `elapsed_window` /
    // `unpublish` say which branch a row came from. Capturing the
    // unpublish set before the publish batch (it used to be queried
    // after) is safe because unpublishContentObject re-reads the row
    // and refuses when the stamp moved in between.
    // Both stamps elapsed: clear them without publishing, otherwise the
    // unpublish pass would flip a manual publish immediately afterwards.
    // A window already fully elapsed must not be published at all — the
    // unpublish pass below would immediately revert it, flapping every hour.
    // Only the columns the sweep acts on: publishContentObject re-reads
    // the row by id, so SELECT * billed every column of up to 75 rows
    // per cohort per hour for an id, a title and two stamps.
    const cols = "id, created_by, title, scheduled_publish_at, scheduled_unpublish_at";
    const due = await env.DB.prepare(
      `SELECT * FROM (SELECT ${cols}, 1 AS elapsed_window, 0 AS unpublish FROM content_objects INDEXED BY content_objects_scheduled_publish WHERE status = 'draft' AND cohort_id = ? AND scheduled_publish_at IS NOT NULL AND scheduled_publish_at <= ? ` +
      "AND scheduled_unpublish_at IS NOT NULL AND scheduled_unpublish_at <= ? ORDER BY scheduled_publish_at ASC LIMIT ?) " +
      `UNION ALL SELECT * FROM (SELECT ${cols}, 0 AS elapsed_window, 0 AS unpublish FROM content_objects INDEXED BY content_objects_scheduled_publish WHERE cohort_id = ? AND scheduled_publish_at IS NOT NULL AND scheduled_publish_at <= ? ` +
      "AND (scheduled_unpublish_at IS NULL OR scheduled_unpublish_at > ?) AND status = 'draft' ORDER BY scheduled_publish_at ASC LIMIT ?) " +
      `UNION ALL SELECT * FROM (SELECT ${cols}, 0 AS elapsed_window, 1 AS unpublish FROM content_objects INDEXED BY content_objects_scheduled_unpublish WHERE cohort_id = ? AND scheduled_unpublish_at IS NOT NULL AND scheduled_unpublish_at <= ? ` +
      "AND status = 'published' ORDER BY scheduled_unpublish_at ASC LIMIT ?)"
    ).bind(
      cohort, t, t, SCHEDULED_CONTENT_PER_RUN,
      cohort, t, t, SCHEDULED_CONTENT_PER_RUN,
      cohort, t, SCHEDULED_CONTENT_PER_RUN,
    ).all<any>();
    const dueRows = due.results || [];
    // Per-item isolation like the publish/unpublish batches below: one
    // failed stamp-clear must not abort the rest of the sweep (it used
    // to throw into the outer catch and skip publish AND unpublish).
    // Guarded on the stamps read: an admin who rescheduled between the
    // SELECT and here keeps the new schedule instead of losing it.
    await runScheduledBatch(dueRows.filter((r: any) => r.elapsed_window), "elapsed-window", async (row) => {
      await env.DB.prepare(
        "UPDATE content_objects SET scheduled_publish_at = NULL, scheduled_unpublish_at = NULL WHERE id = ? AND scheduled_publish_at = ? AND scheduled_unpublish_at = ?",
      ).bind(row.id, row.scheduled_publish_at, row.scheduled_unpublish_at).run();
    }, log);
    await runScheduledBatch(dueRows.filter((r: any) => !r.elapsed_window && !r.unpublish), "publish", async (obj) => {
      // Bare status updates never reached R2 or the manifest, so students
      // could not see scheduled content. Use the real publish path.
      // A scheduled publish is a real publish at the chosen time:
      // students who opted into content alerts are told (push event
      // queued by publishContentObject), exactly like a manual
      // non-silent publish. There is no per-schedule silent choice.
      // Stamp-claimed inside, like the unpublish sweep: a pack
      // submitted, decided, rescheduled or window-closed since the
      // SELECT keeps its newer instruction — nothing to clear,
      // nothing to audit.
      const result = await publishContentObject(env, obj.id, obj.created_by || "system", null, {
        scheduledPublishAt: obj.scheduled_publish_at,
      });
      if (!result.ok) return;
      // Stamp-guarded: a reschedule landing during the publish is a new
      // instruction, not this sweep's stamp to clear.
      await env.DB.prepare(
        "UPDATE content_objects SET scheduled_publish_at = NULL WHERE id = ? AND scheduled_publish_at = ?",
      ).bind(obj.id, obj.scheduled_publish_at).run();
      await auditLog(env, obj.created_by, "scheduled_publish", obj.id, { title: obj.title }, log);
      log.info("scheduled publish", { contentId: obj.id, title: obj.title });
    }, log);
    await runScheduledBatch(dueRows.filter((r: any) => r.unpublish), "unpublish", async (obj) => {
      // Stamp-guarded inside: a reschedule landing during the publish
      // batch keeps the pack up and its new stamp; nothing to clear,
      // nothing to audit.
      const result = await unpublishContentObject(env, obj.id, obj.created_by || "system", {
        scheduledUnpublishAt: obj.scheduled_unpublish_at,
      });
      if (!result.ok) return;
      await env.DB.prepare(
        "UPDATE content_objects SET scheduled_unpublish_at = NULL WHERE id = ? AND scheduled_unpublish_at = ?",
      ).bind(obj.id, obj.scheduled_unpublish_at).run();
      await auditLog(env, obj.created_by, "scheduled_unpublish", obj.id, { title: obj.title }, log);
      log.info("scheduled unpublish", { contentId: obj.id, title: obj.title });
    }, log);
  } catch (error: any) {
    log.error("processScheduledContent failed", { error: error.message });
  }
}


/**
 * One hourly sweep over every cohort: search refresh, then scheduled
 * publish/unpublish, per cohort.
 *
 * The search refresh runs on ONE ledger for the whole invocation, created
 * here and handed to every cohort. It used to be created inside
 * `refreshDirtyCategories`, once per cohort, so the per-pass D1 write cap
 * (`searchRowsWrittenPerPass`) was multiplied by the cohort count — and
 * with 24 hourly runs and no daily ceiling, a backlog could bill
 * 24 × cap × cohorts rows a day against a 100K free-tier budget. The
 * subrequest budget is likewise one invocation's, not one per cohort.
 * What the shared ledger defers stays dirty; the daily counter in
 * `refreshCategory` (`searchRowsWrittenPerDay`) is the second wall.
 */
export async function refreshSearchAndScheduledForCohorts(
  env: Env,
  cohortIds: Iterable<string>,
  scheduledTimeMs: number = Date.now(),
): Promise<Array<{ cohort: string; results: RefreshResult[] }>> {
  const ledger = ledgerFrom(env);
  const swept: Array<{ cohort: string; results: RefreshResult[] }> = [];
  // Rotate the starting cohort by the hour: the shared ledger means the
  // first cohort with a backlog can spend a whole pass (and, over four
  // passes, the whole daily budget), so a fixed order would leave the last
  // cohort's index stale for days behind a large first cohort. Rotation
  // gives every cohort the head of the queue in turn; the caps themselves
  // do not move.
  const ids = [...cohortIds];
  const offset = ids.length > 1 ? Math.floor(scheduledTimeMs / 3_600_000) % ids.length : 0;
  const ordered = offset > 0 ? [...ids.slice(offset), ...ids.slice(0, offset)] : ids;
  for (const cohort of ordered) {
    // Every cohort is prefixed, default included — the same binding
    // withScope hands a request. The legacy bare-key layout is the
    // operational copy step in docs/cohort-tenancy.md, not a second
    // namespace the cron keeps writing into.
    const scoped = withCohort(env, cohort, { defaultCohort: "", hosts: {}, ids: [cohort] });
    let results: RefreshResult[] = [];
    try {
      results = await refreshDirtyCategories(scoped, { ledger, nowMs: scheduledTimeMs });
      const failed = results.filter((r) => r.error);
      if (failed.length) console.error("search index refresh incomplete", { cohort, failed });
    } catch (e) {
      console.error("search index refresh failed", { cohort, error: e });
    }
    swept.push({ cohort, results });
    try {
      await processScheduledContent(scoped);
    } catch (e) {
      console.error("scheduled content failed", { cohort, error: e });
    }
  }
  return swept;
}

/**
 * The scheduled entry point. Branches on the cron expression, because two
 * triggers share it: the hourly maintenance and the daily rollup. The rollup
 * must not repeat the cleanup, publish or exam sweeps.
 */
export async function runScheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    if (!env.DB) return;
    // Cron never goes through fetch(), so refresh the plan flag here too —
    // scheduled publishes use the same bulk-op ledger as admin requests.
    await refreshWorkerPlan(env);
    // Two triggers share this handler (wrangler.toml): the hourly maintenance
    // and one daily rollup. Branch on the cron expression so the daily run
    // does not repeat cleanup/publish/exam work. Never use a per-minute cron
    // here — exam deadlines have a grace window and the hourly sweep is enough.
    // Push owns its own trigger (minute 5): its subrequest ledger is
    // sized for a whole invocation, and sharing the hourly one with
    // search/cleanup/apkg/exams meant whichever job reached the wall
    // second lost nondeterministically.
    if (event.cron === "5 * * * *") {
      ctx.waitUntil((async () => {
        await runPushCron(env, { cleanupDue: shouldRunSlowSweep(event.scheduledTime) });
        // Marker after success: it proves push ran, not just that the
        // trigger exists — a failed run must not suppress the hourly
        // fallback that would save that hour's reminders. Best-effort
        // whole: a telemetry-shard failure after a successful fan-out
        // is not a push failure, and must not be logged as one.
        await (async () => {
          await ensureShardSchema(env, "telemetry");
          await telemetryDb(env).prepare(
            "INSERT INTO analytics_job_state (name, value, updated_at) VALUES ('push_cron_seen', ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
          ).bind(String(event.scheduledTime), event.scheduledTime).run();
        })().catch(() => undefined);
      })().catch((error) => console.error("push cron failed", error)));
      return;
    }
    const isDailyRollup = event.cron === DAILY_ROLLUP_CRON;
    if (isDailyRollup) {
      ctx.waitUntil(refreshQuestionStatsCache(env));
      // Question-quality catch-up: a page of users' stored session documents
      // per daily run, so an instance that upgrades mid-year fills its item
      // history without a one-shot scan of every user. The cursor lives in
      // analytics_job_state, and the per-session idempotency ledger makes a
      // re-read free.
      ctx.waitUntil(backfillStoredSessionQuality(env));
      return;
    }
    // Rebuild any category a publish has marked stale. Bounded by the same
    // bulk-op ledger as every other sweep: it stops with headroom left and the
    // category stays dirty for the next run, so it converges instead of dying
    // on the subrequest cap.
    //
    // Run once per cohort: the index and the scheduled-publish sweep both read
    // and write under the cohort's own storage prefix, so a single default
    // pass would leave every other cohort's index stale and its scheduled
    // publishes unapplied. An instance with no cohorts configured is one pass,
    // exactly as before.
    const cronCohorts = cohortSettings();
    ctx.waitUntil((async () => {
      // Batches live in the cohorts table now, not only in config hosts;
      // union both so a batch created in the admin panel still gets its
      // sweep. A database without the table (pre-0044) keeps the config set.
      const cohortIds = new Set(cronCohorts.ids);
      try {
        const rows = await env.DB.prepare(
          "SELECT id FROM cohorts WHERE status = 'active' AND kind IN ('batch', 'group')",
        ).all<{ id: string }>();
        for (const row of rows.results ?? []) cohortIds.add(row.id);
      } catch { /* pre-0044: config cohorts only */ }
      await refreshSearchAndScheduledForCohorts(env, cohortIds, event.scheduledTime);
    })());
    ctx.waitUntil(cleanupStale(env, event.scheduledTime));
    // .apkg exports: claim queued builds the request-time attempt could not
    // finish (hourly — a student is waiting on the file), then, on the 6h
    // slow-sweep cadence, delete files past their seven-day expiry.
    const slowSweep = shouldRunSlowSweep(event.scheduledTime);
    ctx.waitUntil((async () => {
      await processApkgExports(env);
      if (slowSweep) await cleanupExpiredApkgExports(env);
    })().catch((error) => console.error("apkg export cron failed", error)));
    // Schema-drift diagnostic on the same 6h cadence: it still logs once
    // per change, at most 6h after the change instead of at most 1h.
    if (slowSweep) ctx.waitUntil(reportExamsSchemaDriftCron(env));
    ctx.waitUntil(reconcileAccountDeletions(env));
    // Tier-0 plugin webhook outbox retries + Anki reservation expiry.
    // (Anki delivery itself is immediate/local; this is not an Anki queue.)
    ctx.waitUntil(processPluginDeliveries(env).catch((error) => console.error("plugin delivery cron failed", error)));
    // Exam mode: grade in-progress attempts whose deadline passed without
    // an explicit submit (their last autosaved answers become the verdict).
    ctx.waitUntil(sweepExpiredExamAttempts(env));
    // Web Push fan-out runs on its own trigger (minute 5, above). An
    // instance whose triggers were never updated would lose push
    // silently, so the hourly run falls back when no minute-5 run has
    // been seen in over 70 minutes (marker above). While the gate is
    // closed off the slow sweep, the fallback could only no-op
    // (runPushCron returns before any statement), so the marker read
    // itself is skipped those 18 hours a day; the slow-sweep hours
    // still check, because there the fallback owns the cleanup when
    // the minute-5 trigger is missing.
    if (pushCronGateOpen(env) || slowSweep) ctx.waitUntil((async () => {
      // Fail open: the marker lives on the telemetry shard, push on
      // core — a telemetry failure must not lose the hour's fan-out.
      // An unreadable marker reads as not-seen and the fallback runs;
      // a duplicate fan-out is deduped by the event claim leases and
      // the reminder event keys.
      const seen = await (async () => {
        await ensureShardSchema(env, "telemetry");
        return telemetryDb(env).prepare(
          "SELECT value FROM analytics_job_state WHERE name = 'push_cron_seen'",
        ).first<{ value: string }>();
      })().catch(() => null);
      const last = Number(seen?.value ?? 0);
      if (!Number.isFinite(last) || event.scheduledTime - last > 70 * 60 * 1000) {
        console.warn("push minute-5 trigger not seen; running fan-out on the hourly trigger");
        await runPushCron(env, { cleanupDue: slowSweep });
      }
    })().catch((error) => console.error("push cron fallback failed", error)));
    // Precompute student-facing answer stats on the daily rollup as well: the
    // twice-daily window is still honoured on the hourly trigger for instances
    // that deploy only one cron expression (older instances).
    if (QSTATS_REFRESH_HOURS.has(new Date(event.scheduledTime).getUTCHours())) {
      ctx.waitUntil(refreshQuestionStatsCache(env));
    }
}
