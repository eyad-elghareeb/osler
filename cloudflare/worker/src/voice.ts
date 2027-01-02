// Voice sessions in the main worker: who pays, what the ceiling is, and what it
// cost.
//
// The provider work (keys, the model catalog, the mint) lives in
// cloudflare/ai-worker, reached over the same private service binding the chat
// path uses. This module is the part that must NOT move there: it needs the
// user table, the ledger and the admin config.
//
//   POST /v1/ai/voice/session        create one session, instance-funded
//   POST /v1/ai/voice/:id/usage      close it, with the duration it ran
//   GET  /v1/ai/voice/:id/stream     the relay upgrade (see index.ts)
//
// A session is created here rather than in the browser because it is a live
// credential and a running bill. On the relay transport (voice-relay.ts) the
// worker holds the provider socket and the ceiling is a timer it owns; the
// `/usage` route then only exists for the client that closes cleanly and for
// any future direct transport.

import {
  callAiWorker,
  instanceProviders,
  planAccessFor,
  readDailyCountersStrictFor,
  recordVoiceUsage,
  studentProviders,
  type AiRouteCtx,
} from "./ai";
import { voiceLimitsForPlan } from "./entitlements";
import { deletionGuardSql, insertUnlessDeleting } from "./mcp/auth";
import {
  DEFAULT_VOICE,
  MIN_VOICE_SECONDS,
  capWindows,
  effectiveFeature,
  fromMicroUsd,
  readAiSettings,
  toMicroUsd,
  type Funding,
  type VoiceSettings,
} from "./ai-policy";
import { decryptField } from "./core";
import { voiceCounters } from "./voice-protocol";
import { pathUnder } from "./shared/path";
import { bodyFallback } from "./http";

/** Lazily created, like the assistant's own tables: deploying this needs no
 *  migration step, and an instance that never uses voice carries one empty
 *  table. */
let schemaReady: Promise<void> | null = null;
export function resetVoiceSchemaCache(): void {
  schemaReady = null;
}

function ensureVoiceTable(env: { DB: D1Database }): Promise<void> {
  if (schemaReady) return schemaReady;
  const run = (async () => {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS ai_voice_sessions (
       id TEXT PRIMARY KEY,
       user_id TEXT NOT NULL,
       provider TEXT NOT NULL,
       model TEXT NOT NULL,
       funding TEXT NOT NULL,
       started_at INTEGER NOT NULL,
       max_seconds INTEGER NOT NULL,
       price_micros_per_min INTEGER NOT NULL DEFAULT 0,
       closed_at INTEGER,
       duration_ms INTEGER,
       cost_micros INTEGER
     )`,
  ).run();
  await env.DB.prepare(
    "CREATE INDEX IF NOT EXISTS ai_voice_sessions_user ON ai_voice_sessions (user_id, started_at)",
  ).run();
  await env.DB.prepare("ALTER TABLE ai_voice_sessions ADD COLUMN transport TEXT").run().catch(() => undefined);
  })();
  schemaReady = run;
  run.catch(() => { if (schemaReady === run) schemaReady = null; });
  return run;
}

interface VoiceSessionRow {
  id: string;
  user_id: string;
  provider: string;
  model: string;
  funding: string;
  started_at: number;
  max_seconds: number;
  price_micros_per_min: number;
  closed_at: number | null;
  duration_ms: number | null;
  cost_micros: number | null;
}

/** What the AI worker answers for one session. `upstreamUrl` carries the
 *  provider credential, so it is either handed to the relay or turned into the
 *  browser's URL and dropped - never returned as-is. */
interface VoicePlanResponse {
  transport?: "websocket" | "relay" | "webrtc";
  protocol?: string;
  upstreamUrl?: string;
  upstreamHeaders?: Record<string, string>;
  descriptor?: {
    provider?: string;
    model?: string;
    modelId?: string;
    voice?: string;
    inputRate?: number;
    outputRate?: number;
    transcripts?: string;
    maxSeconds?: number;
  };
  expiresAt?: string;
  error?: string;
  message?: string;
}

export async function handleVoiceRoutes(ctx: AiRouteCtx): Promise<Response | null> {
  const { request, url } = ctx;
  if (!pathUnder(url.pathname, "/v1/ai/voice")) return null;

  if (request.method === "POST" && url.pathname === "/v1/ai/voice/session") {
    return createSession(ctx);
  }

  const usage = /^\/v1\/ai\/voice\/([A-Za-z0-9_-]{8,64})\/usage$/.exec(url.pathname);
  if (request.method === "POST" && usage) {
    return closeSession(ctx, usage[1]);
  }

  return ctx.json({ error: "Not found" }, 404, ctx.origin, ctx.log);
}

async function createSession(ctx: AiRouteCtx): Promise<Response> {
  const { request, env, origin, log, session } = ctx;
  const userId: string = session.user.id;
  const settings = readAiSettings(await ctx.readConfig());
  const voice = settings.voice ?? DEFAULT_VOICE;

  if (!voice.enabled) return ctx.json({ error: "Voice is turned off on this instance", code: "voice_off" }, 403, origin, log);

  // The body may still carry a student's local model pick; it is read and
  // ignored. The admin chooses the voice model per instance, whoever pays -
  // a student-funded session on a different model than the admin configured
  // is how the panel's model, rate and budget stop describing what runs.
  await ctx.readJson(request).catch(bodyFallback(null));

  // ── Who pays ──
  //
  // The owner's order, the same as every other AI feature: the student's own
  // key first (a gateway key for the model's provider, or the legacy Gemini
  // column for a Google model), then the instance's key, then off. Voice
  // used to run instance-first with the legacy column as a last resort,
  // which spent the instance's money for students who had brought their own.
  // The model is the admin's either way, so the provider is that model's
  // provider - never a fixed one, and never silently another provider than
  // the one the admin selected.
  const model = voice.model;
  const provider = (model.split("/")[0] || "google").trim();
  const [student, instance, legacy] = await Promise.all([
    studentProviders(env, userId).catch(() => [] as string[]),
    instanceProviders(env).catch(() => [] as string[]),
    provider === "google" ? legacyGeminiKey(env, userId) : Promise.resolve(null),
  ]);
  const effective = effectiveFeature({
    settings,
    feature: "voice",
    kind: "voice",
    enabled: true,
    model,
    studentProviders: student,
    instanceProviders: instance,
    hasLegacyGeminiKey: !!legacy,
  });
  if (effective.funding === "off") {
    return ctx.json(
      { error: "Voice is not available for this account", code: "ai_off", canAddKey: true },
      403,
      origin,
      log,
    );
  }
  const funding: Funding = effective.funding;
  // The legacy plaintext only travels when it is the key being spent; a
  // gateway student key and the instance key are resolved in the AI worker.
  const legacyKey = effective.source === "legacy_student_key" ? legacy : null;

  if (!(await ctx.rateLimitUser(userId, "ai:voice"))) {
    return ctx.json({ error: "Too many voice sessions" }, 429, origin, log);
  }

  await ensureVoiceTable(env);

  // ── Budget, before a credential exists ──
  //
  // Voice has its own ledger and its own caps: a minute and a token are not the
  // same unit, and a shared cap would let a voice session spend the chat
  // allowance or the other way round. The projection is the whole session at
  // its ceiling, because the refusal has to arrive before the credential and
  // the worst case is the only honest number to check.
  const windows = capWindows(new Date());
  const counters = voiceCounters(funding, userId);
  const side = funding === "instance" ? "inst" : "own";
  // Budget reads are strict, minutes included, like chat: a D1 failure
  // must not read zero and silently remove the voice caps or the daily
  // minute ceiling.
  let studentMicros: number, instanceMicros: number, voiceMsToday: number;
  try {
    if (funding === "instance" && ctx.sumDailyCountersByDayWithNameStrict) {
      // The student's micros row sits under the instance prefix, so
      // it rides that strict scan: two statements (scan + minutes)
      // where three ran.
      const [folded, ms] = await Promise.all([
        ctx.sumDailyCountersByDayWithNameStrict(env, `ai_voice_micros_${side}:`, windows.day, windows.day, counters.micros, windows.day),
        ctx.readDailyCounterStrict(env, counters.ms),
      ]);
      studentMicros = folded.named;
      instanceMicros = folded.byDay.get(windows.day) ?? 0;
      voiceMsToday = ms;
    } else if (funding === "instance") {
      [studentMicros, instanceMicros, voiceMsToday] = await Promise.all([
        ctx.readDailyCounterStrict(env, counters.micros),
        ctx.sumDailyCountersStrict(env, `ai_voice_micros_${side}:`, windows.day, windows.day),
        ctx.readDailyCounterStrict(env, counters.ms),
      ]);
    } else {
      // Own-funded: both counters are plain point reads, so they ride
      // one IN statement where the wiring offers the plural. Strict
      // like the instance side: the minute ceiling binds either way.
      [studentMicros, voiceMsToday] = await readDailyCountersStrictFor(ctx, env, [counters.micros, counters.ms]);
      instanceMicros = 0;
    }
  } catch {
    return ctx.json(
      { error: "Voice budget is temporarily unavailable", code: "ai_budget_unavailable", canAddKey: true },
      503, origin, log,
    );
  }
  // Minutes are the student's day whichever key paid: counting only
  // this funding side's counter let a student spend the day twice by
  // alternating keys. The other side's minutes join the total.
  try {
    voiceMsToday += await ctx.readDailyCounterStrict(
      env,
      voiceCounters(funding === "instance" ? "student" : "instance", userId).ms,
    );
  } catch {
    return ctx.json(
      { error: "Voice budget is temporarily unavailable", code: "ai_budget_unavailable", canAddKey: true },
      503, origin, log,
    );
  }

  const priceMicrosPerMin = voice.priceMicrosPerMin;

  // A paid plan carries voice minutes: the student's minute ceiling and the
  // per-student dollar ceiling that would otherwise bind first both rise to
  // what the plan sold. Resolved server-side from the grant rows, never from
  // the request, and null (no plans configured) costs no query and changes
  // nothing. The instance-wide ceiling below is the operator's bill and a
  // plan does not raise it.
  const access = await planAccessFor(env, userId);
  const limits = access ? voiceLimitsForPlan(voice, access) : null;
  const usdPerDayPerStudent = limits ? limits.usdPerDayPerStudent : voice.usdPerDayPerStudent;
  const minutesPerDay = limits ? limits.minutesPerDay : voice.minutesPerDayPerStudent;

  // ── Reserve the session atomically ──
  //
  // The checks below read open sessions' ceilings into the projection,
  // but a read-then-insert race let parallel creates all pass against
  // the same projection before any of them landed. The insert itself
  // therefore re-checks the projection in its WHERE clause (one D1
  // statement, so parallel mints serialize on it): a create that loses
  // the race inserts nothing, re-reads, and either fits at the new
  // projection or is refused with the cap that actually binds.
  // Minutes clamp instead of refusing outright: a student with four
  // minutes left gets a four-minute session, not a ten-minute one that
  // overshoots the day or a refusal that wastes the remainder.
  const id = crypto.randomUUID().replace(/-/g, "").slice(0, 32);
  const startedAt = Date.now();
  let sessionSeconds = voice.maxSecondsPerSession;
  let minted = false;
  let refusal: Response | null = null;
  // Open sessions are not in the counters yet; their remaining ceilings
  // join the projection. The +120s is the relay ticket's life: a session
  // minted now may only start when the ticket is presented, and it runs
  // its full ceiling from there, past `started_at + max_seconds`.
  const openProjection = (onlyUser: boolean, onlyInstance: boolean) =>
    `(SELECT COALESCE(SUM(MAX(0, price_micros_per_min * max_seconds / 60 - COALESCE(cost_micros, 0))), 0)
        FROM ai_voice_sessions
       WHERE closed_at IS NULL AND started_at + (max_seconds + 120) * 1000 > ?
         ${onlyInstance ? "AND funding = 'instance'" : ""} ${onlyUser ? "AND user_id = ?" : ""})`;
  const openMsProjection =
    `(SELECT COALESCE(SUM(MAX(0, max_seconds * 1000 - COALESCE(duration_ms, 0))), 0)
        FROM ai_voice_sessions
       WHERE closed_at IS NULL AND user_id = ? AND started_at + (max_seconds + 120) * 1000 > ?)`;
  for (let attempt = 0; attempt < 3 && !minted; attempt += 1) {
    let openRow;
    try {
      openRow = await (env.DB as D1Database).prepare(
        `SELECT ${openProjection(false, true)} AS micros,
                ${openProjection(true, true)} AS own_micros,
                ${openMsProjection} AS own_ms`,
      ).bind(Date.now(), Date.now(), userId, userId, Date.now())
        .first<{ micros: number; own_micros: number; own_ms: number }>()
        .catch((error) => {
          if (funding === "instance") throw error;
          return null;
        });
    } catch {
      return ctx.json(
        { error: "Voice budget is temporarily unavailable", code: "ai_budget_unavailable", canAddKey: true },
        503, origin, log,
      );
    }
    const openMicros = Math.ceil(openRow?.micros ?? 0);
    const openOwnMicros = Math.ceil(openRow?.own_micros ?? 0);
    const openOwnMs = Math.ceil(openRow?.own_ms ?? 0);

    sessionSeconds = voice.maxSecondsPerSession;
    if (minutesPerDay !== null) {
      const remainingMs = minutesPerDay * 60_000 - voiceMsToday - openOwnMs;
      sessionSeconds = Math.min(sessionSeconds, Math.floor(remainingMs / 1000));
      if (sessionSeconds < MIN_VOICE_SECONDS) {
        refusal = ctx.json(
          {
            error: "You have reached today's voice minutes",
            code: "ai_voice_minutes_reached",
            minutesPerDay,
            usedMinutes: Math.round((voiceMsToday + openOwnMs) / 60_000),
            resetsAt: windows.dayResetsAt,
          },
          429,
          origin,
          log,
        );
        break;
      }
    }
    const projectedMicros = Math.ceil((priceMicrosPerMin * sessionSeconds) / 60);
    if (funding === "instance") {
      if (usdPerDayPerStudent !== null && fromMicroUsd(studentMicros + openOwnMicros + projectedMicros) > usdPerDayPerStudent) {
        refusal = ctx.json(
          {
            error: "Voice would go over your daily voice budget",
            code: "ai_voice_cap_reached",
            reason: "student_day",
            capUsd: usdPerDayPerStudent,
            resetsAt: windows.dayResetsAt,
          },
          429,
          origin,
          log,
        );
        break;
      }
      if (voice.usdPerDay !== null && fromMicroUsd(instanceMicros + openMicros + projectedMicros) > voice.usdPerDay) {
        refusal = ctx.json(
          {
            error: "Voice would go over the instance's daily voice budget",
            code: "ai_voice_cap_reached",
            reason: "instance_day",
            capUsd: voice.usdPerDay,
            resetsAt: windows.dayResetsAt,
          },
          429,
          origin,
          log,
        );
        break;
      }
    }

    // A voice session is a live credential and a running bill: mint it
    // through the deletion guard like every other credential, or an
    // in-flight create lands after the purge and the deleted account
    // keeps a working instance-funded session. The budget conditions
    // ride the same statement, against the settled counters read above
    // (a finalize landing mid-race moves spend from the open projection
    // into those counters without raising their sum past a ceiling).
    const studentCapMicros = funding === "instance" && usdPerDayPerStudent !== null
      ? Math.floor(usdPerDayPerStudent * 1_000_000) : Number.MAX_SAFE_INTEGER;
    const instanceCapMicros = funding === "instance" && voice.usdPerDay !== null
      ? Math.floor(voice.usdPerDay * 1_000_000) : Number.MAX_SAFE_INTEGER;
    const minutesCapMs = minutesPerDay !== null ? minutesPerDay * 60_000 : Number.MAX_SAFE_INTEGER;
    const nowMs = Date.now();
    minted = await insertUnlessDeleting((guard) =>
      env.DB.prepare(
        `INSERT INTO ai_voice_sessions
           (id, user_id, provider, model, funding, started_at, max_seconds, price_micros_per_min)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?
          WHERE ? + ${openProjection(true, true)} + ? <= ?
            AND ? + ${openProjection(false, true)} + ? <= ?
            AND ? + ${openMsProjection} + ? <= ?${guard ? deletionGuardSql("?") : ""}`,
      )
        .bind(
          id, userId, provider, model, funding, startedAt, sessionSeconds, priceMicrosPerMin,
          studentMicros, nowMs, userId, projectedMicros, studentCapMicros,
          instanceMicros, nowMs, projectedMicros, instanceCapMicros,
          voiceMsToday, userId, nowMs, sessionSeconds * 1000, minutesCapMs,
          ...(guard ? [userId] : []),
        )
        .run(),
    );
    // A lost race re-reads and re-checks; the refusal it then earns is
    // the honest cap answer. Three attempts bound the loop.
  }
  if (!minted) {
    return refusal ?? ctx.json({ error: "This account is being deleted", code: "account_deleting" }, 409, origin, log);
  }

  const abandon = async () => {
    await (env.DB as D1Database).prepare("DELETE FROM ai_voice_sessions WHERE id = ? AND closed_at IS NULL").bind(id).run().catch(() => undefined);
  };
  const upstream = await callAiWorker(env, "/voice/session", {
    method: "POST",
    body: JSON.stringify({
      contract: 1,
      userId,
      funding,
      feature: "voice",
      model,
      maxSeconds: sessionSeconds,
      // Migration only: the student's Gemini key still lives here, not in the
      // router's store. Never logged, never echoed back.
      ...(legacyKey ? { legacyKey } : {}),
    }),
  });

  if (!upstream) {
    // No service binding: an instance that never wired the AI worker has no
    // voice either, and says so rather than failing somewhere less obvious.
    await abandon(); return ctx.json({ error: "AI is not configured on this instance" }, 503, origin, log);
  }
  if (!upstream.ok) {
    const detail = (await upstream.json().catch(() => null)) as VoicePlanResponse | null;
    const status = upstream.status === 409 ? 409 : 502;
    await abandon();
    return ctx.json(
      { error: detail?.message ?? "Could not start a voice session", code: detail?.error ?? "voice_unavailable" },
      status,
      origin,
      log,
    );
  }

  const plan = (await upstream.json().catch(() => null)) as VoicePlanResponse | null;
  if (!plan?.descriptor || !plan.upstreamUrl) {
    await abandon(); return ctx.json({ error: "The voice provider returned no session" }, 502, origin, log);
  }

  // ── How the browser reaches it ──
  //
  // The relay is the default because the instance pays: our worker holds the
  // provider socket, so the ceiling is enforceable and the credential never
  // reaches the browser. A provider that cannot be relayed would come back as
  // `websocket`, and then the URL below is the only thing the browser gets.
  let connect: Record<string, unknown>;
  if (plan.transport !== "relay" && funding === "instance") {
    await abandon();
    return ctx.json({ error: "Voice relay is required for instance-funded sessions" }, 503, origin, log);
  }
  if (plan.transport === "relay") {
    const relay = env.VOICE_RELAY as DurableObjectNamespace | undefined;
    if (!relay) {
      // Configured for relay but the binding is missing: refuse rather than
      // silently downgrade to a session nobody can stop.
      await abandon(); return ctx.json({ error: "Voice relay is not configured on this instance" }, 503, origin, log);
    }
    const ticket = `${crypto.randomUUID().replace(/-/g, "")}${crypto.randomUUID().replace(/-/g, "")}`;
    const prepared = await relay.getByName(id).fetch(
      new Request("https://voice-relay/prepare", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: id,
          userId,
          funding,
          maxSeconds: sessionSeconds,
          priceMicrosPerMin,
          ticket,
          upstreamUrl: plan.upstreamUrl,
          ...(plan.upstreamHeaders ? { upstreamHeaders: plan.upstreamHeaders } : {}),
          protocol: plan.protocol ?? "gemini-live/1",
          inputRate: plan.descriptor.inputRate ?? 16_000,
          modelId: plan.descriptor.modelId ?? "",
          voice: plan.descriptor.voice ?? "",
        }),
      }),
    );
    if (!prepared.ok) { await abandon(); return ctx.json({ error: "Could not prepare the voice relay" }, 502, origin, log); }
    const apiOrigin = new URL(request.url).origin;
    connect = {
      transport: "relay",
      url: `${apiOrigin}/v1/ai/voice/${id}/stream?ticket=${encodeURIComponent(ticket)}`,
      protocol: "osler-voice/1",
    };
  } else {
    connect = { transport: "websocket", url: plan.upstreamUrl, protocol: plan.protocol ?? "gemini-live/1" };
  }
  // Re-check at hand-out: deletion may have landed during the upstream
  // call and purged the row. The conditional update is the claim — zero
  // changes means no ticket leaves. (Missing intents table: fall back to
  // the row-existence check alone.)
  const claim = (guard: boolean) =>
    (env.DB as D1Database).prepare(
      `UPDATE ai_voice_sessions SET transport = ? WHERE id = ?${guard ? deletionGuardSql("ai_voice_sessions.user_id") : ""}`,
    ).bind(plan.transport === "relay" ? "relay" : "websocket", id).run();
  let claimed: { meta?: { changes?: number } } | undefined;
  try { claimed = await claim(true); }
  catch (e) {
    if (/no such column: transport/i.test(String((e as any)?.message ?? e))) {
      // Column add failed earlier; claim on row existence alone.
      claimed = await (env.DB as D1Database).prepare(
        `UPDATE ai_voice_sessions SET started_at = started_at WHERE id = ?${deletionGuardSql("ai_voice_sessions.user_id")}`,
      ).bind(id).run().catch(() => undefined);
    } else if (!/no such table: account_deletion_intents/i.test(String((e as any)?.message ?? e))) throw e;
    else claimed = await claim(false).catch(() => undefined);
  }
  if (!claimed) {
    // Claim could not be verified: fail closed, no ticket leaves.
    await abandon();
    return ctx.json({ error: "Voice budget is temporarily unavailable", code: "ai_budget_unavailable", canAddKey: true }, 503, origin, log);
  }
  if (Number(claimed.meta?.changes ?? 0) === 0) {
    await abandon();
    return ctx.json({ error: "This account is being deleted", code: "account_deleting" }, 409, origin, log);
  }

  return ctx.json(
    {
      sessionId: id,
      connect,
      descriptor: { ...plan.descriptor, maxSeconds: sessionSeconds },
      expiresAt: plan.expiresAt ?? null,
      funding,
      maxSeconds: sessionSeconds,
    },
    200,
    origin,
    log,
  );
}

/** Close a session with the duration it ran. Idempotent, and the second caller
 *  learns what the first one recorded: on the relay the object usually gets
 *  there first, and this route is the client's clean-exit path. */
async function closeSession(ctx: AiRouteCtx, id: string): Promise<Response> {
  const { request, env, origin, log, session } = ctx;
  const userId: string = session.user.id;
  const db = env.DB as D1Database;
  await ensureVoiceTable({ DB: db });

  const row = await db
    .prepare("SELECT * FROM ai_voice_sessions WHERE id = ? AND user_id = ?")
    .bind(id, userId)
    .first<VoiceSessionRow>();
  // Not found and not yours are the same answer on purpose: a session id must
  // not confirm another student's session.
  if (!row) return ctx.json({ error: "Unknown voice session" }, 404, origin, log);

  if (row.closed_at) {
    return ctx.json(
      { ok: true, alreadyClosed: true, durationMs: row.duration_ms ?? 0, costUsd: fromMicroUsd(row.cost_micros ?? 0) },
      200,
      origin,
      log,
    );
  }

  const body = await ctx.readJson(request);
  const reported = typeof body?.durationMs === "number" && Number.isFinite(body.durationMs) ? Math.floor(body.durationMs) : 0;
  const ceiling = row.max_seconds * 1000;
  const wallClock = Date.now() - row.started_at;
  // Three bounds: never negative, never beyond the ceiling the session was
  // priced for, never beyond how long the session has actually existed.
  const durationMs = Math.max(0, Math.min(reported, ceiling, wallClock));
  const costMicros = Math.round((row.price_micros_per_min * durationMs) / 60_000);
  const funding: Funding = row.funding === "student" ? "student" : "instance";

  // Provisional only: closed_at stays NULL so the session still counts in
  // the open-session projection and the relay's wall-clock finalize can
  // settle the delta. A zero report must not make a running session
  // invisible to the budget.
  const direct = (row as { transport?: string | null }).transport === "websocket";
  const result = direct
    ? await db.prepare("UPDATE ai_voice_sessions SET closed_at = ?, duration_ms = ?, cost_micros = ? WHERE id = ? AND closed_at IS NULL AND duration_ms IS NULL")
        .bind(Date.now(), durationMs, costMicros, id).run()
    : await db.prepare("UPDATE ai_voice_sessions SET duration_ms = ?, cost_micros = ? WHERE id = ? AND closed_at IS NULL AND duration_ms IS NULL")
        .bind(durationMs, costMicros, id).run();
  if ((result.meta?.changes ?? 0) === 0) {
    // The relay closed it between the read and this update; report its numbers.
    const fresh = await db.prepare("SELECT duration_ms, cost_micros FROM ai_voice_sessions WHERE id = ?").bind(id).first<VoiceSessionRow>();
    return ctx.json(
      { ok: true, alreadyClosed: true, durationMs: fresh?.duration_ms ?? 0, costUsd: fromMicroUsd(fresh?.cost_micros ?? 0) },
      200,
      origin,
      log,
    );
  }

  recordVoiceUsage(ctx, funding, userId, { durationMs, costUsd: fromMicroUsd(costMicros) });

  return ctx.json({ ok: true, durationMs, costUsd: fromMicroUsd(costMicros), funding }, 200, origin, log);
}

/** The pre-router key column. Decrypted here because the column is in this
 *  worker's database; the plaintext only ever travels over the service binding
 *  to the AI worker, which is the one place a provider key is used. */
async function legacyGeminiKey(env: { DB: D1Database; GEMINI_ENCRYPTION_KEY?: string }, userId: string): Promise<string | null> {
  let row: { gemini_api_key: string | null } | null = null;
  try {
    row = await env.DB.prepare("SELECT gemini_api_key FROM users WHERE id = ?")
      .bind(userId)
      .first<{ gemini_api_key: string | null }>();
  } catch {
    // An instance whose users table predates this column simply has no legacy
    // key to fall back on; that is not an error worth failing a session over.
    return null;
  }
  if (!row?.gemini_api_key) return null;
  try {
    return (await decryptField(row.gemini_api_key, env.GEMINI_ENCRYPTION_KEY, "gemini-api-key")) || null;
  } catch {
    return null;
  }
}

export type { VoiceSettings };
export { toMicroUsd };
