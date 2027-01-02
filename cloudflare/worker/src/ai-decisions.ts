// Decisions grading through the gateway: who pays, what bounds it, and what
// it cost.
//
// Written grading used to bypass the AI layer entirely: the Gemini proxy
// spent the student's legacy key or nothing, the model was pinned in code,
// and no allowance, cap or ledger row ever saw the call. Now `decisions` is
// an admin-configurable feature like any other (kind=decision models only,
// default google/gemini-decision-2) and this module is its route:
//
//   student key first (legacy column, then a gateway key), then the
//   instance's key, then off - the same order as chat and voice.
//
// The browser still posts { endpoint: "decisions", body } to the Gemini
// proxy; index.ts hands that one endpoint here. The call itself is made by
// the AI worker (POST /decisions), which is the only place an instance key
// exists. When no AI worker is bound, a student's legacy key still grades
// directly, exactly as before - an instance that never wired the gateway
// keeps working, it just has no instance-funded grading to offer.
//
// Refusal shapes are chosen for the client's failure classifier
// (src/lib/osler/decision-grade.ts): 404 "not enabled" and 429 are the two
// answers that fall back to the text model, so a disabled feature, a missing
// key and an exhausted instance budget all answer in one of those shapes
// rather than failing the student's grading outright. Their messages avoid
// the words the classifier reads as a refused key ("api key", "credential",
// "permission"), which it checks before the status. A student-funded upstream
// refusal passes through untouched: it is their key and their fix. An
// instance-funded one becomes "unavailable" - the student cannot act on the
// instance's key, and the text model can still grade the answer.

import { parseUsageHeader } from "./ai-usage";
import { safeRelayContentType } from "./content-serve";
import {
  callAiWorker,
  checkInstanceAllowance,
  instanceProviders,
  planAccessFor,
  readSpend,
  recordUsage,
  refundUsage,
  reserveUsage,
  studentProviders,
  type AiRouteCtx,
  type UsageReservation,
} from "./ai";
import {
  capContention,
  catalogModel,
  estimateCostMicros,
  effectiveFeature,
  featureConfig,
  fromMicroUsd,
  fundableTargets,
  overCap,
  targetsFromModels,
  validateDecisionsBody,
  type AiSettings,
  type Funding,
} from "./ai-policy";

export interface DecisionsCtx {
  env: any;
  userId: string;
  settings: AiSettings;
  /** The Decisions API body the client built (input + questions). Its model
   *  field is ignored: the admin's configured model is pinned server-side. */
  body: unknown;
  /** The student's decrypted legacy Gemini key, or null. */
  legacyKey: string | null;
  /** https base for a direct legacy call / the AI worker's upstream. */
  gatewayBase: string;
  origin: string;
  log: any;
  json: AiRouteCtx["json"];
  readDailyCounter: AiRouteCtx["readDailyCounter"];
  readDailyCounters?: AiRouteCtx["readDailyCounters"];
  readDailyCountersStrict?: AiRouteCtx["readDailyCountersStrict"];
  sumDailyCounters: AiRouteCtx["sumDailyCounters"];
  sumDailyCountersByDay: AiRouteCtx["sumDailyCountersByDay"];
  readDailyCounterStrict: AiRouteCtx["readDailyCounterStrict"];
  sumDailyCountersByDayStrict: AiRouteCtx["sumDailyCountersByDayStrict"];
  sumDailyCountersByDayWithNameStrict?: AiRouteCtx["sumDailyCountersByDayWithNameStrict"];
  bumpDailyCounter: AiRouteCtx["bumpDailyCounter"];
  bumpDailyCounters?: AiRouteCtx["bumpDailyCounters"];
  bumpDailyCountersStrict?: AiRouteCtx["bumpDailyCountersStrict"];
  waitUntil: AiRouteCtx["waitUntil"];
}

/** Rough input-token estimate for a decisions body, for the allowance
 *  pre-flight and for pricing a call whose usage never arrived. The chat
 *  estimator only walks content/text fields, which a decisions body does not
 *  have; chars/2 over the serialized body is the same safe direction. */
function estimateDecisionsTokens(body: unknown): number {
  try {
    return Math.ceil(JSON.stringify(body ?? {}).length / 2);
  } catch {
    return 0;
  }
}

/** The answer that sends grading to the text model instead of failing it. */
function unavailable(ctx: DecisionsCtx, message: string): Response {
  return ctx.json(
    { error: { code: "decisions_unavailable", message }, code: "ai_off" },
    404,
    ctx.origin,
    ctx.log,
  );
}

export async function handleDecisionsGrading(ctx: DecisionsCtx): Promise<Response> {
  const { env, userId, settings } = ctx;
  const feature = featureConfig(settings, "decisions");
  if (!feature || feature.enabled === false) {
    return unavailable(ctx, "Decisions grading is not enabled on this instance");
  }
  if (!ctx.body || typeof ctx.body !== "object" || Array.isArray(ctx.body)) {
    return ctx.json({ error: "Malformed request body" }, 400, ctx.origin, ctx.log);
  }
  // Shape before funding: input cap, noul/score only, question count
  // cap, no extra fields (ai-policy). The normalized body is what
  // forwards, so nothing outside the shape can ride along.
  const shape = validateDecisionsBody(ctx.body);
  if (!shape.ok) {
    return ctx.json(
      { error: { code: "decisions_bad_shape", message: shape.error }, code: "decisions_bad_shape" },
      400, ctx.origin, ctx.log,
    );
  }
  const decisionsBody = shape.body;
  let targets = targetsFromModels(feature.model ?? "", feature.fallback);
  if (!targets.length) return unavailable(ctx, "Decisions grading is not enabled on this instance");
  const entry = catalogModel(targets[0].model);
  if (entry && entry.kind !== "decision") {
    // A config stored before save-time validation: a chat model cannot grade
    // here, and the student should get the text model, not an error.
    return unavailable(ctx, "Decisions grading is not enabled on this instance");
  }

  // ── Who pays ──
  const [student, instance] = await Promise.all([
    studentProviders(env, userId).catch(() => [] as string[]),
    instanceProviders(env).catch(() => [] as string[]),
  ]);
  const effective = effectiveFeature({
    settings,
    feature: "decisions",
    kind: "decision",
    enabled: true,
    model: targets[0].model,
    fallback: targets.slice(1).map((t) => t.model),
    studentProviders: student,
    instanceProviders: instance,
    hasLegacyGeminiKey: !!ctx.legacyKey,
  });
  if (effective.funding === "off") {
    return unavailable(ctx, "Decisions grading is not enabled for this account");
  }
  const funding: Funding = effective.funding;
  targets = fundableTargets(settings, targets, funding);

  // ── Allowance and caps (instance-funded only, like chat) ──
  // Reserved first, then checked, exactly as chat: check-then-record let
  // parallel gradings each pass against the same remaining allowance/cap
  // and spend it several times over before any of them recorded. The
  // estimate lands in the real counters in one atomic batch; a refusal
  // refunds, an upstream failure refunds, recorded usage settles by
  // delta, and a refusal only contention caused retries with jitter.
  const estInput = estimateDecisionsTokens(decisionsBody);
  const estMicros = estimateCostMicros(targets.map((t) => t.model), estInput, 0, settings.customProviders);
  const reservation: UsageReservation | undefined = funding === "instance"
    ? { tokens: estInput, micros: estMicros }
    : undefined;
  if (reservation) {
    const access = await planAccessFor(env, userId);
    const caps = access?.plan ? { ...settings.caps, studentUsdPerDay: null } : settings.caps;
    let refusal: Response | null = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      refusal = null;
      try {
        await reserveUsage(ctx, funding, userId, "decisions", reservation);
      } catch {
        return unavailable(ctx, "AI budget is temporarily unavailable");
      }
      let contention = false;
      let verdict;
      try {
        verdict = await checkInstanceAllowance(ctx, env, userId, settings, "decisions", access, 0, 0);
      } catch {
        await refundUsage(ctx, funding, userId, "decisions", reservation);
        return unavailable(ctx, "AI budget is temporarily unavailable");
      }
      if (verdict.over) {
        const usedBefore = {
          tokens: Math.max(0, verdict.used.tokens - reservation.tokens),
          costUsd: Math.max(0, verdict.used.costUsd - fromMicroUsd(reservation.micros)),
        };
        contention = usedBefore.tokens < verdict.allowance.tokensPerDay &&
          usedBefore.costUsd < verdict.allowance.usdPerDay;
        refusal = ctx.json(
          {
            error: { code: "ai_allowance_reached", message: "Today's AI allowance on this instance is used up" },
            code: "ai_allowance_reached",
            reason: verdict.reason,
            scope: verdict.scope,
            allowance: verdict.allowance,
            resetsAt: `${new Date().toISOString().slice(0, 10)}T24:00:00Z`,
          },
          429,
          ctx.origin,
          ctx.log,
        );
      }
      if (!refusal) {
        let spend;
        try { spend = await readSpend(ctx, env, userId, { strict: true }); }
        catch {
          await refundUsage(ctx, funding, userId, "decisions", reservation);
          return unavailable(ctx, "AI budget is temporarily unavailable");
        }
        // The reservation is already in the counters spend was read from.
        const capVerdict = overCap(funding, spend, caps);
        if (capVerdict.over) {
          const estUsd = fromMicroUsd(estMicros);
          const spendBefore = {
            instanceUsdToday: Math.max(0, spend.instanceUsdToday - estUsd),
            instanceUsdThisMonth: Math.max(0, spend.instanceUsdThisMonth - estUsd),
            studentUsdToday: Math.max(0, spend.studentUsdToday - estUsd),
          };
          contention = capContention(spendBefore, estMicros, capVerdict);
          refusal = ctx.json(
            {
              error: { code: "ai_cap_reached", message: "This instance has reached its AI spending cap for now" },
              code: "ai_cap_reached",
              reason: capVerdict.reason,
              capUsd: capVerdict.capUsd,
              resetsAt: capVerdict.reason === "instance_month" ? spend.windows.monthResetsAt : spend.windows.dayResetsAt,
            },
            429,
            ctx.origin,
            ctx.log,
          );
        }
      }
      if (!refusal) break;
      await refundUsage(ctx, funding, userId, "decisions", reservation);
      if (!contention || attempt === 3) return refusal;
      await new Promise((resolve) => setTimeout(resolve, 30 + Math.random() * 120 * (attempt + 1)));
    }
  }

  // ── The call, through the AI worker ──
  let upstream: Response | null = null;
  try {
    upstream = await callAiWorker(env, "/decisions", {
      method: "POST",
      body: JSON.stringify({
        contract: 1,
        userId,
        funding,
        feature: "decisions",
        model: targets[0].model,
        fallback: targets.slice(1),
        body: decisionsBody,
        upstreamBase: ctx.gatewayBase,
        ...(effective.source === "legacy_student_key" && ctx.legacyKey ? { legacyKey: ctx.legacyKey } : {}),
      }),
    });
  } catch {
    upstream = null;
  }

  if (!upstream) {
    // No AI worker bound (or it did not answer): a student's legacy key can
    // still grade directly, which is the behaviour every instance had before
    // the gateway. Instance-funded grading has no direct path - the instance
    // key lives in the AI worker - so it reads as unavailable and the text
    // model grades instead.
    if (effective.source === "legacy_student_key" && ctx.legacyKey) {
      return directLegacyCall(ctx, targets[0].model, decisionsBody);
    }
    if (reservation) await refundUsage(ctx, funding, userId, "decisions", reservation);
    return unavailable(ctx, "Decisions grading is not enabled on this instance");
  }

  const text = await upstream.text();
  if (upstream.ok) {
    const header = upstream.headers.get("x-osler-ai-usage");
    const recordEstimate = () => {
      recordUsage(ctx, funding, userId, {
        input: estInput, output: 0,
        costUsd: estMicros / 1_000_000,
      }, "decisions", reservation);
    };
    const parsedUsage = parseUsageHeader(header);
    if (parsedUsage) recordUsage(ctx, funding, userId, parsedUsage, "decisions", reservation);
    else recordEstimate();
    return new Response(text, {
      status: upstream.status,
      headers: { "content-type": safeRelayContentType(upstream.headers.get("content-type")), "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'" },
    });
  }

  if (reservation) await refundUsage(ctx, funding, userId, "decisions", reservation);
  if (funding === "instance") {
    // The instance's key or quota is the admin's problem; the student gets
    // the text model rather than a refusal they cannot act on. A 429 keeps
    // its status (the classifier falls back on it too, and it is the honest
    // signal), with a message that does not read as their key being refused.
    if (upstream.status === 429) {
      return ctx.json(
        { error: { code: "ai_rate_limited", message: "Decisions grading is rate-limited for now" }, code: "ai_rate_limited" },
        429,
        ctx.origin,
        ctx.log,
      );
    }
    return unavailable(ctx, "Decisions grading is not enabled on this instance");
  }

  // Student-funded: the upstream answer about their key, untouched.
  return new Response(text, {
    status: upstream.status,
    headers: { "content-type": safeRelayContentType(upstream.headers.get("content-type")), "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'" },
  });
}

/** The pre-gateway path, kept for instances with no AI worker bound: the
 *  student's legacy key, the admin's model pinned server-side, and now the
 *  same ledger row a gateway call writes (student-funded counters only). */
async function directLegacyCall(ctx: DecisionsCtx, modelId: string, decisionsBody: { input: string; questions: Record<string, unknown> }): Promise<Response> {
  const entry = catalogModel(modelId);
  const model = entry ? modelId.slice(entry.provider.length + 1) : "gemini-decision-2";
  let response: Response;
  try {
    response = await fetch(`${ctx.gatewayBase.replace(/\/+$/, "")}/decisions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": ctx.legacyKey as string },
      body: JSON.stringify({ ...decisionsBody, model }),
      redirect: "manual",
      signal: AbortSignal.timeout(90_000),
    });
  } catch {
    return ctx.json({ error: "Gemini request timed out" }, 504, ctx.origin, ctx.log);
  }
  const rawText = await response.text();
  // The provider's error body can echo the key back; the gateway path
  // strips it at the seam, and this direct path must not be the one
  // route that hands it to the browser verbatim.
  const text = ctx.legacyKey ? rawText.split(ctx.legacyKey).join("[redacted]") : rawText;
  if (response.ok) {
    let input = 0;
    try {
      const payload = JSON.parse(text) as { usage?: { total_input_tokens?: unknown } };
      const raw = payload.usage?.total_input_tokens;
      if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) input = Math.floor(raw);
    } catch {
      // Estimated below.
    }
    if (!input) input = estimateDecisionsTokens(decisionsBody);
    recordUsage(ctx, "student", ctx.userId, {
      input,
      output: 0,
      costUsd: entry ? (input / 1_000_000) * entry.priceIn : 0,
    }, "decisions");
  }
  return new Response(text, {
    status: response.status,
    headers: { "content-type": safeRelayContentType(response.headers.get("content-type")), "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'" },
  });
}
