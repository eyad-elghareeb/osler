// AI routes in the main worker: identity, quota, attribution and the ledger.
//
// The provider work happens in cloudflare/ai-worker, reached over a private
// service binding. This module is the part that must NOT move there, because
// it needs the user table and the database the rest of the app writes:
//
//   POST   /v1/ai/chat           one completion, streamed or not
//   GET    /v1/ai/usage          the caller's own usage today
//   GET    /v1/ai/keys           which providers the caller has a key for
//   PUT    /v1/ai/keys           attach a provider key (write-only)
//   DELETE /v1/ai/keys           remove one
//   GET    /v1/admin/ai/status   binding + key health, for the panel and the
//                                Instance Generator's health check
//   PUT    /v1/admin/ai/instance-key    the instance's own provider key
//   DELETE /v1/admin/ai/instance-key
//
// Quota is checked here, before the call, and recorded here, after it. The AI
// worker is told who is calling and who is paying; it never decides either.

import { UsageRelay, type UsageEvent } from "./ai-usage";
import {
  allowanceFor,
  capWindows,
  cachePolicyFor,
  featureConfig,
  fromMicroUsd,
  overAllowance,
  overCap,
  readAiSettings,
  resolveFunding,
  targetsFromModels,
  toMicroUsd,
  type AiSettings,
  type CapReason,
  type CapUse,
  type Funding,
} from "./ai-policy";

export interface AiRouteCtx {
  request: Request;
  env: any;
  session: any;
  url: URL;
  origin: string;
  log: any;
  isAdmin: boolean;
  ip: string;
  json: (body: unknown, status?: number, origin?: string, options?: any) => Response;
  readJson: (request: Request) => Promise<any>;
  rateLimit: (ip: string, bucket: any) => boolean;
  rateLimitUser: (userId: string, bucket: any) => boolean;
  readDailyCounter: (env: any, name: string) => Promise<number>;
  /** Sum every `prefix*` counter over a closed range of UTC days: the caps'
   *  read path over the same ledger the usage counting writes. */
  sumDailyCounters: (env: any, namePrefix: string, fromDay: string, toDay: string) => Promise<number>;
  bumpDailyCounter: (env: any, name: string, delta: number) => Promise<void>;
  auditLog: (env: any, actorId: string, action: string, targetId: string | null, detail: Record<string, unknown> | null, log?: any) => Promise<void>;
  waitUntil: (promise: Promise<unknown>) => void;
  readConfig: () => Promise<any>;
}

/** Key presence is read from the AI worker, which owns the rows, and cached
 *  for a minute per isolate: an AI call already costs a hop, and a second one
 *  per request would double it for no benefit. Writes through this module
 *  invalidate the entry immediately. */
const KEY_CACHE_TTL_MS = 60_000;
let instanceKeyCache: { providers: string[]; at: number } | null = null;
const studentKeyCache = new Map<string, { providers: string[]; at: number }>();

export function resetAiKeyCaches(): void {
  instanceKeyCache = null;
  studentKeyCache.clear();
}

function aiBinding(env: any): Fetcher | null {
  // Named AI_SERVICE, not AI: `AI` is Cloudflare's own Workers AI binding
  // name, and an instance may legitimately want both.
  return (env?.AI_SERVICE as Fetcher | undefined) ?? null;
}

async function callAiWorker(env: any, path: string, init: RequestInit = {}): Promise<Response | null> {
  const binding = aiBinding(env);
  if (!binding) return null;
  const headers = new Headers(init.headers);
  headers.set("x-osler-ai-token", String(env.AI_WORKER_TOKEN ?? ""));
  headers.set("x-osler-ai-contract", "1");
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  return binding.fetch(`https://osler-ai${path}`, { ...init, headers });
}

async function instanceProviders(env: any): Promise<string[]> {
  if (instanceKeyCache && Date.now() - instanceKeyCache.at < KEY_CACHE_TTL_MS) return instanceKeyCache.providers;
  const response = await callAiWorker(env, "/keys/instance");
  if (!response || !response.ok) return instanceKeyCache?.providers ?? [];
  const body = await response.json().catch(() => null) as { providers?: string[] } | null;
  const providers = Array.isArray(body?.providers) ? body!.providers : [];
  instanceKeyCache = { providers, at: Date.now() };
  return providers;
}

async function studentProviders(env: any, userId: string): Promise<string[]> {
  const cached = studentKeyCache.get(userId);
  if (cached && Date.now() - cached.at < KEY_CACHE_TTL_MS) return cached.providers;
  const response = await callAiWorker(env, `/keys/user?userId=${encodeURIComponent(userId)}`);
  if (!response || !response.ok) return cached?.providers ?? [];
  const body = await response.json().catch(() => null) as { providers?: string[] } | null;
  const providers = Array.isArray(body?.providers) ? body!.providers : [];
  studentKeyCache.set(userId, { providers, at: Date.now() });
  return providers;
}

function invalidateStudent(userId: string): void {
  studentKeyCache.delete(userId);
}

/** Counter names. Instance-funded and student-funded usage are kept apart on
 *  purpose: a student's own-key spend must never count against the allowance
 *  the instance gave them, and the instance's spend must never be attributed
 *  to a student's own account. */
function tokenCounter(funding: Funding, userId: string): string {
  return funding === "instance" ? `ai_tokens_inst:${userId}` : `ai_tokens_own:${userId}`;
}
function costCounter(userId: string): string {
  return `ai_cost_micros_inst:${userId}`;
}

function utcDay(): string {
  return new Date().toISOString().slice(0, 10);
}

/** What has been spent, read from the ledger for the two cap windows and for
 *  this student. All instance-funded cost lives in `ai_cost_micros_inst:<id>`
 *  rows, so the instance totals are a sum over that prefix and the student's
 *  own total is the one row. Student-funded spend is in neither: their key,
 *  their bill, and no cap here may refuse it. */
async function readSpend(ctx: AiRouteCtx, env: any, userId: string): Promise<CapUse & { windows: ReturnType<typeof capWindows> }> {
  const windows = capWindows(new Date());
  const [instanceToday, instanceMonth, studentToday] = await Promise.all([
    ctx.sumDailyCounters(env, "ai_cost_micros_inst:", windows.day, windows.day),
    ctx.sumDailyCounters(env, "ai_cost_micros_inst:", windows.monthStart, windows.day),
    ctx.readDailyCounter(env, costCounter(userId)),
  ]);
  return {
    instanceUsdToday: fromMicroUsd(instanceToday),
    instanceUsdThisMonth: fromMicroUsd(instanceMonth),
    studentUsdToday: fromMicroUsd(studentToday),
    windows,
  };
}

const CAP_MESSAGES: Record<CapReason, string> = {
  instance_day: "This instance has reached its daily AI spending cap. It resets at midnight UTC; until then, attach your own provider key to keep using AI.",
  instance_month: "This instance has reached its monthly AI spending cap. It resets on the 1st at midnight UTC; until then, attach your own provider key to keep using AI.",
  student_day: "You have reached your daily AI spending limit on this instance's key. It resets at midnight UTC; your own key is not limited by it.",
};

export async function handleAiRoutes(ctx: AiRouteCtx): Promise<Response | null> {
  const { request, env, session, url, origin, log } = ctx;

  if (url.pathname.startsWith("/v1/admin/ai")) return handleAdminAi(ctx);
  if (!url.pathname.startsWith("/v1/ai")) return null;

  const userId = String(session.user.id);
  const settings = readAiSettings(await ctx.readConfig().catch(() => null));

  if (request.method === "GET" && url.pathname === "/v1/ai/usage") {
    const instanceTokens = await ctx.readDailyCounter(env, tokenCounter("instance", userId));
    const ownTokens = await ctx.readDailyCounter(env, tokenCounter("student", userId));
    const instanceMicros = await ctx.readDailyCounter(env, costCounter(userId));
    const allowance = allowanceFor("instance", null, settings);
    const spend = await readSpend(ctx, env, userId);
    return ctx.json(
      {
        today: {
          instanceTokens,
          ownTokens,
          tokens: instanceTokens + ownTokens,
          instanceCostUsd: fromMicroUsd(instanceMicros),
          instanceCalls: await ctx.readDailyCounter(env, `ai_calls_inst:${userId}`),
          ownCalls: await ctx.readDailyCounter(env, `ai_calls_own:${userId}`),
        },
        allowance,
        caps: settings.caps,
        spend: {
          studentUsdToday: spend.studentUsdToday,
          instanceUsdToday: spend.instanceUsdToday,
          instanceUsdThisMonth: spend.instanceUsdThisMonth,
        },
        day: spend.windows.day,
        monthStart: spend.windows.monthStart,
        resetsAt: spend.windows.dayResetsAt,
        monthResetsAt: spend.windows.monthResetsAt,
      },
      200,
      origin,
      log,
    );
  }

  if (url.pathname === "/v1/ai/keys") {
    if (request.method === "GET") {
      const [student, instance] = await Promise.all([studentProviders(env, userId), instanceProviders(env)]);
      return ctx.json({ providers: student, instanceProviders: instance }, 200, origin, log);
    }
    const body = await ctx.readJson(request);
    const provider = String(body?.provider ?? "").trim();
    if (!provider) return ctx.json({ error: "provider is required" }, 400, origin, log);
    if (!(settings.studentKeyProviders ?? []).includes(provider)) {
      return ctx.json({ error: `This instance does not accept a ${provider} key` }, 400, origin, log);
    }
    if (!aiBinding(env)) return ctx.json({ error: "AI is not configured on this instance" }, 503, origin, log);
    if (request.method === "PUT") {
      const apiKey = String(body?.apiKey ?? "").trim();
      if (!apiKey || apiKey.length > 200) return ctx.json({ error: "A valid API key is required" }, 400, origin, log);
      if (!ctx.rateLimitUser(userId, "ai:key")) return ctx.json({ error: "Too many attempts" }, 429, origin, log);
      const response = await callAiWorker(env, "/keys/user", {
        method: "PUT",
        body: JSON.stringify({ userId, provider, apiKey }),
      });
      if (!response?.ok) {
        const detail = (await response?.json().catch(() => null)) as { message?: string } | null;
        return ctx.json({ error: detail?.message ?? "Could not save the key" }, 502, origin, log);
      }
      invalidateStudent(userId);
      await ctx.auditLog(env, userId, "ai_key_set", null, { provider }, log);
      return ctx.json({ ok: true, provider }, 200, origin, log);
    }
    if (request.method === "DELETE") {
      const target = String(url.searchParams.get("provider") ?? provider).trim();
      if (!target) return ctx.json({ error: "provider is required" }, 400, origin, log);
      const response = await callAiWorker(env, "/keys/user", {
        method: "DELETE",
        body: JSON.stringify({ userId, provider: target }),
      });
      if (!response?.ok) return ctx.json({ error: "Could not remove the key" }, 502, origin, log);
      invalidateStudent(userId);
      await ctx.auditLog(env, userId, "ai_key_cleared", null, { provider: target }, log);
      return ctx.json({ ok: true, provider: target }, 200, origin, log);
    }
    return ctx.json({ error: "Not found" }, 404, origin, log);
  }

  if (request.method === "POST" && url.pathname === "/v1/ai/chat") {
    return handleChat(ctx, settings, userId);
  }

  return null;
}

async function handleChat(ctx: AiRouteCtx, settings: AiSettings, userId: string): Promise<Response> {
  const { request, env, origin, log, json } = ctx;
  if (!aiBinding(env)) return json({ error: "AI is not configured on this instance" }, 503, origin, log);

  const body = await ctx.readJson(request);
  if (!body || typeof body !== "object") return json({ error: "Malformed request body" }, 400, origin, log);

  const featureName = String(body.feature ?? "").trim();
  const feature = featureConfig(settings, featureName);
  if (!feature) return json({ error: "Unknown AI feature" }, 400, origin, log);
  if (feature.enabled === false) return json({ error: "This feature is turned off" }, 403, origin, log);

  const messages = Array.isArray(body.messages) ? body.messages : null;
  if (!messages || messages.length === 0) return json({ error: "messages is required" }, 400, origin, log);
  if (messages.length > 60) return json({ error: "Too many messages" }, 400, origin, log);

  const targets = targetsFromModels(feature.model ?? "", feature.fallback);
  if (targets.length === 0) return json({ error: "No model is configured for this feature" }, 503, origin, log);
  const provider = targets[0].provider;

  // ── Who pays ──
  const [student, instance] = await Promise.all([studentProviders(env, userId), instanceProviders(env)]);
  const funding = resolveFunding({
    featureEnabled: true,
    providerAllowed: (settings.studentKeyProviders ?? []).includes(provider) || (settings.providers ?? []).includes(provider),
    hasStudentKey: student.includes(provider),
    hasInstanceKey: instance.includes(provider),
  });
  if (funding === "off") {
    // Not an error state: with no key anywhere the feature does not exist for
    // this student, and the app hides it. Say so plainly.
    return json(
      { error: "AI is not available for this account", code: "ai_off", canAddKey: true },
      403,
      origin,
      log,
    );
  }

  // ── Rate limits ──
  // Instance-funded calls spend the instance's allowance and get the standard
  // per-user ceiling. Student-funded calls are not the instance's money, so
  // they get a light abuse ceiling and nothing more.
  if (funding === "instance") {
    if (!ctx.rateLimitUser(userId, "ai:chat") || !ctx.rateLimit(ctx.ip, "ai:chat:ip")) {
      return json({ error: "Too many AI requests" }, 429, origin, log);
    }
  } else {
    const limit = settings.studentKeyRateLimitPerMin ?? 20;
    if (!rateLimitByCustomCap(ctx, userId, "ai:own", limit)) {
      return json({ error: "Too many AI requests" }, 429, origin, log);
    }
  }

  // ── Budget (instance-funded only) ──
  const allowance = allowanceFor(funding, feature, settings);
  if (allowance) {
    const [tokensToday, microsToday] = await Promise.all([
      ctx.readDailyCounter(env, tokenCounter("instance", userId)),
      ctx.readDailyCounter(env, costCounter(userId)),
    ]);
    const verdict = overAllowance({ tokensToday, usdToday: fromMicroUsd(microsToday) }, allowance);
    if (verdict.over) {
      return json(
        {
          error: "You have reached today's AI allowance",
          code: "ai_allowance_reached",
          reason: verdict.reason,
          allowance,
          used: { tokens: tokensToday, costUsd: fromMicroUsd(microsToday) },
          resetsAt: `${utcDay()}T24:00:00Z`,
          canAddKey: true,
        },
        429,
        origin,
        log,
      );
    }
  }

  // ── Spending caps (instance-funded only) ──
  // A hard ceiling, checked before the request is built so nothing is spent to
  // discover it. The instance caps are the instance's own money, and the
  // per-student cap is what one student may cost it; neither can refuse a
  // student who is spending their own. That is why the whole block is behind
  // `funding === "instance"` rather than inside it.
  if (funding === "instance") {
    const spend = await readSpend(ctx, env, userId);
    const verdict = overCap(funding, spend, settings.caps);
    if (verdict.over) {
      return json(
        {
          error: CAP_MESSAGES[verdict.reason as CapReason],
          code: "ai_cap_reached",
          reason: verdict.reason,
          capUsd: verdict.capUsd,
          caps: settings.caps,
          spend: {
            instanceUsdToday: spend.instanceUsdToday,
            instanceUsdThisMonth: spend.instanceUsdThisMonth,
            studentUsdToday: spend.studentUsdToday,
          },
          resetsAt: verdict.reason === "instance_month" ? spend.windows.monthResetsAt : spend.windows.dayResetsAt,
          canAddKey: true,
        },
        429,
        origin,
        log,
      );
    }
  }

  // ── The call ──
  const stream = body.stream !== false;
  const requestBody = {
    contract: 1,
    userId,
    funding,
    feature: featureName,
    provider,
    model: targets[0].model,
    fallback: targets.slice(1),
    body: {
      messages,
      temperature: feature.temperature,
      max_tokens: feature.maxTokens,
    },
    stream,
    gateway: settings.gateway ?? null,
    cache: cachePolicyFor(funding, feature),
    logPayloads: settings.logPayloads === true,
  };

  const upstream = await callAiWorker(env, "/chat", { method: "POST", body: JSON.stringify(requestBody) });
  if (!upstream) return json({ error: "AI is not configured on this instance" }, 503, origin, log);

  if (!upstream.ok) {
    const detail = await upstream.json().catch(() => null) as { error?: string; message?: string } | null;
    // A student's own key failing is their business and their fix; an instance
    // key failing is the admin's. Both are reported, never retried against the
    // other account.
    const code = detail?.error ?? "provider_error";
    // A provider answer about the key keeps a status the client can branch on:
    // 402 is a top-up, 429 is a wait, 409 is a missing key.
    const status =
      code === "no_key" ? 409
        : code === "key_out_of_credit" ? 402
          : code === "key_rate_limited" ? 429
            : 502;
    return json(
      {
        error: detail?.message || "The AI provider refused the request",
        code,
        funding,
        fixableByUser: funding === "student" && code !== "provider_error",
      },
      status,
      origin,
      log,
    );
  }

  return relay(upstream, { ctx, funding, userId, stream });
}

/** A per-user ceiling whose number comes from config rather than the shared
 *  bucket table. Isolate-scoped like every other limiter in this worker. */
const customLimitState = new Map<string, { count: number; expiresAt: number }>();
function rateLimitByCustomCap(ctx: AiRouteCtx, userId: string, bucket: string, cap: number): boolean {
  const key = `${bucket}:${userId}`;
  const now = Date.now();
  const entry = customLimitState.get(key);
  if (!entry || entry.expiresAt < now) {
    customLimitState.set(key, { count: 1, expiresAt: now + 60_000 });
    return true;
  }
  entry.count += 1;
  if (customLimitState.size > 20_000) customLimitState.clear();
  return entry.count <= cap;
}

/** Read an upstream stream to its end, keeping only what the usage relay
 *  needs. Used when nobody is listening any more but the bill is still
 *  running. */
async function drainStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  relay: UsageRelay,
  decoder: TextDecoder,
): Promise<void> {
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    relay.push(decoder.decode(value, { stream: true }));
  }
}

/** Relay the AI worker's answer to the browser, consuming the usage event on
 *  the way through. The event never reaches the client: it carries the user id
 *  and the cost, and the client has no business seeing either. */
function relay(
  upstream: Response,
  args: { ctx: AiRouteCtx; funding: Funding; userId: string; stream: boolean },
): Response {
  const { ctx, funding, userId } = args;
  const contentType = upstream.headers.get("content-type") ?? "application/json";
  const headers = new Headers({
    "content-type": contentType,
    "cache-control": "no-store",
  });
  for (const [name, value] of upstream.headers) {
    if (name.toLowerCase().startsWith("x-osler-ai-")) continue;
    if (name.toLowerCase() === "content-type" || name.toLowerCase() === "content-length") continue;
    headers.set(name, value);
  }

  const record = (usage: Partial<UsageEvent> | null) => {
    if (!usage) return;
    const tokens = Math.max(0, Math.floor((usage.input ?? 0) + (usage.output ?? 0)));
    const micros = toMicroUsd(usage.costUsd ?? 0);
    const calls = ctx.bumpDailyCounter(ctx.env, funding === "instance" ? `ai_calls_inst:${userId}` : `ai_calls_own:${userId}`, 1);
    const tokenWrite = tokens > 0 ? ctx.bumpDailyCounter(ctx.env, tokenCounter(funding, userId), tokens) : Promise.resolve();
    const costWrite = funding === "instance" && micros > 0
      ? ctx.bumpDailyCounter(ctx.env, costCounter(userId), micros)
      : Promise.resolve();
    ctx.waitUntil(Promise.all([calls, tokenWrite, costWrite]).catch(() => undefined));
  };

  if (!upstream.body || !contentType.includes("text/event-stream")) {
    return (async () => {
      const text = await upstream.text();
      const header = upstream.headers.get("x-osler-ai-usage");
      if (header) {
        try {
          record(JSON.parse(header));
        } catch {
          // an unreadable usage header costs a count, not the answer
        }
      }
      return new Response(text, { status: upstream.status, headers });
    })() as unknown as Response;
  }

  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const relayState = new UsageRelay();

  // One record per call, whichever way the stream ends: normally, with a
  // provider error, or with the browser gone.
  let settled = false;
  const settle = () => {
    if (settled) return;
    settled = true;
    const usage = relayState.end();
    if (usage) record(usage);
  };

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          settle();
          controller.close();
          return;
        }
        const forwarded = relayState.push(decoder.decode(value, { stream: true }));
        if (forwarded) controller.enqueue(encoder.encode(forwarded));
      } catch (error) {
        // The answer broke mid-flight. The AI worker sends a usage frame
        // before it closes in that case, so read what is left of it and
        // record the cost rather than losing it with the connection.
        settle();
        controller.error(error);
      }
    },
    cancel() {
      // The browser closed the tab. The provider is still generating, and
      // still billing, so this keeps reading to the end and records what it
      // charged: a closed tab is not a free call, and the cap must see it.
      ctx.waitUntil(drainStream(reader, relayState, decoder).then(settle).catch(() => undefined));
    },
  });

  return new Response(stream, { status: upstream.status, headers });
}

/* ── Admin ─────────────────────────────────────────────────────────────── */

async function handleAdminAi(ctx: AiRouteCtx): Promise<Response | null> {
  const { request, env, url, origin, log, json } = ctx;
  if (!ctx.isAdmin) return json({ error: "Forbidden" }, 403, origin, log);

  if (request.method === "GET" && url.pathname === "/v1/admin/ai/status") {
    const binding = !!aiBinding(env);
    if (!binding) {
      return json(
        { binding: false, contract: null, instanceProviders: [], tokenSet: false, error: "No AI service binding on this Worker" },
        200,
        origin,
        log,
      );
    }
    const health = await callAiWorker(env, "/health").catch(() => null);
    const healthBody = (health?.ok ? await health.json().catch(() => null) : null) as
      | { contract?: number; keyStore?: boolean; gatewayToken?: boolean; message?: string }
      | null;
    const providers = await instanceProviders(env).catch(() => []);
    return json(
      {
        binding: true,
        reachable: !!health?.ok,
        contract: healthBody?.contract ?? null,
        keyStore: healthBody?.keyStore ?? false,
        gatewayToken: healthBody?.gatewayToken ?? false,
        tokenSet: !!env.AI_WORKER_TOKEN,
        instanceProviders: providers,
        error: health?.ok ? null : (healthBody?.message ?? "The AI worker did not answer"),
      },
      200,
      origin,
      log,
    );
  }

  if (request.method === "GET" && url.pathname === "/v1/admin/ai/caps") {
    // The panel needs the ceiling and the number against it in the same
    // breath, or an admin cannot tell a quiet instance from a full one.
    const windows = capWindows(new Date());
    const [instanceToday, instanceMonth] = await Promise.all([
      ctx.sumDailyCounters(env, "ai_cost_micros_inst:", windows.day, windows.day),
      ctx.sumDailyCounters(env, "ai_cost_micros_inst:", windows.monthStart, windows.day),
    ]);
    const settings = readAiSettings(await ctx.readConfig().catch(() => null));
    return json(
      {
        caps: settings.caps,
        allowance: allowanceFor("instance", null, settings),
        spend: {
          instanceUsdToday: fromMicroUsd(instanceToday),
          instanceUsdThisMonth: fromMicroUsd(instanceMonth),
        },
        day: windows.day,
        monthStart: windows.monthStart,
        resetsAt: windows.dayResetsAt,
        monthResetsAt: windows.monthResetsAt,
      },
      200,
      origin,
      log,
    );
  }

  if (url.pathname === "/v1/admin/ai/instance-key") {
    if (!aiBinding(env)) return json({ error: "No AI service binding on this Worker" }, 503, origin, log);
    if (request.method === "GET") {
      return json({ providers: await instanceProviders(env) }, 200, origin, log);
    }
    if (request.method === "PUT") {
      const body = await ctx.readJson(request);
      const provider = String(body?.provider ?? "").trim();
      const apiKey = String(body?.apiKey ?? "").trim();
      if (!provider || !apiKey) return json({ error: "provider and apiKey are required" }, 400, origin, log);
      const response = await callAiWorker(env, "/keys/instance", {
        method: "PUT",
        body: JSON.stringify({ provider, apiKey }),
      });
      if (!response?.ok) {
        const detail = (await response?.json().catch(() => null)) as { message?: string } | null;
        return json({ error: detail?.message ?? "Could not save the instance key" }, 502, origin, log);
      }
      instanceKeyCache = null;
      await ctx.auditLog(env, ctx.session.user.id, "ai_instance_key_set", null, { provider }, log);
      // Never echo the key back, not even a prefix: the panel only needs to
      // know which providers are configured.
      return json({ ok: true, provider, providers: await instanceProviders(env) }, 200, origin, log);
    }
    if (request.method === "DELETE") {
      const provider = String(url.searchParams.get("provider") ?? "").trim();
      if (!provider) return json({ error: "provider is required" }, 400, origin, log);
      const response = await callAiWorker(env, "/keys/instance", {
        method: "DELETE",
        body: JSON.stringify({ provider }),
      });
      if (!response?.ok) return json({ error: "Could not remove the instance key" }, 502, origin, log);
      instanceKeyCache = null;
      await ctx.auditLog(env, ctx.session.user.id, "ai_instance_key_cleared", null, { provider }, log);
      return json({ ok: true, provider, providers: await instanceProviders(env) }, 200, origin, log);
    }
  }

  return null;
}
