// Osler AI worker.
//
// Everything provider-shaped lives here: the keys, the model catalog, the
// request builder, retries, the gateway call, the streaming relay and the
// logging policy. The main `osler-cloud` worker reaches it over a private
// service binding and nothing else, so there is no public URL to discover and
// no second auth scheme beyond the shared token.
//
// What this worker does NOT own, on purpose: session identity, per-user quota,
// the usage ledger and the admin settings. Those need the user table and the
// database the rest of the app writes, which is the main worker's job. This
// worker is told who is calling and who is paying; it does not decide either.

import {
  AI_CONTRACT_VERSION,
  CONTRACT_HEADER,
  TOKEN_HEADER,
  type ChatRequest,
  type Funding,
  type UsageEvent,
} from "./contract.ts";
import { customModelEntry, estimateCostUsd, findModel, isSupportedProvider, modelKind, MODEL_CATALOG, type ModelEntry } from "./catalog.ts";
import { boundedJsonBody, parseDiscoveredModels } from "./discovery.ts";
import { buildUpstream, CALL_DEADLINE_MS, estimateTokens, isRetryable, MAX_ATTEMPTS_PER_TARGET, ProviderUnsupported, recordTargetOutcome, retryDelayMs, targetCooledDown, targetsFor } from "./providers.ts";
import { gatewayHeaders } from "./headers.ts";
import {
  DEFAULT_VOICE_MODEL,
  findVoiceModel,
  planVoiceSession,
  VOICE_CATALOG,
  VoiceUnavailable,
  type VoiceSessionRequest,
} from "./voice.ts";
import { usageEventFrame, usageFromProvider } from "../../worker/src/ai-usage.ts";
import { normalizeGatewayBase, webhookHostAllowed } from "../../worker/src/webhook-url.ts";
import { validateDecisionsBody } from "../../worker/src/ai-policy.ts";
import { safeRelayContentType } from "../../worker/src/content-serve.ts";
import { BodyRefusalError, readBoundedJson } from "../../worker/src/json-body.ts";
import {
  deleteInstanceKey,
  deleteAllUserKeys, deleteUserKey,
  ensureAiSchema,
  getInstanceProviders,
  listUserProviders,
  markUserKeyStatus,
  resolveKey,
  setInstanceKey,
  setUserKey,
  type AiEnv,
} from "./store.ts";

export default {
  async fetch(request: Request, env: AiEnv): Promise<Response> {
    try {
      return await handleFetch(request, env);
    } catch (error) {
      // A refused body answers as itself, naming the field, exactly as
      // the main worker's entry does — never collapsed into the
      // generic "Malformed body" a merely unparseable body gets, and
      // never a 500 for a request that will fail identically on retry.
      if (error instanceof BodyRefusalError) {
        return json({ error: "bad_request", message: error.message }, error.status);
      }
      throw error;
    }
  },
};

async function handleFetch(request: Request, env: AiEnv): Promise<Response> {
  const url = new URL(request.url);

  // Auth first, for every route including health: with workers_dev off this
  // worker has no public address, and the token is the second lock on the
  // door for a mis-wired binding.
  const unauthorized = authorize(request, env);
  if (unauthorized) return unauthorized;

  const contractError = checkContract(request);
  if (contractError) return contractError;

  // The catalogue, for an admin choosing a model: prices, context window and
  // output ceiling. Read-only and unauthenticated beyond the shared token,
  // like /health, because it holds no key material.
  if (request.method === "GET" && url.pathname === "/models") {
    return json({
      models: MODEL_CATALOG.map((entry) => ({
        id: entry.id,
        provider: entry.provider,
        label: entry.label,
        priceIn: entry.priceIn,
        priceOut: entry.priceOut,
        priceCachedIn: entry.priceCachedIn ?? null,
        contextTokens: entry.contextTokens,
        maxOutputTokens: entry.maxOutputTokens,
        supportsVision: entry.supportsVision,
        kind: entry.kind ?? "chat",
        peak: entry.peak ?? null,
      })),
    });
  }

  // The live-model catalog, for the admin screen that picks one. Same rule as
  // /models: read-only, no key material, so the panel never carries a second
  // copy of the rates.
  if (request.method === "GET" && url.pathname === "/voice/models") {
    return json({
      models: VOICE_CATALOG.map((entry) => ({
        id: entry.id,
        provider: entry.provider,
        model: entry.model,
        label: entry.label,
        inputRate: entry.inputRate,
        outputRate: entry.outputRate,
        voices: entry.voices,
        transcripts: entry.transcripts,
        priceMicrosPerMin: entry.priceMicrosPerMin,
        transport: entry.transport,
      })),
    });
  }

  if (request.method === "GET" && url.pathname === "/health") {
    return json({ ok: true, contract: AI_CONTRACT_VERSION, keyStore: !!env.AI_KEY_ENCRYPTION_KEY, gatewayToken: !!env.AI_GATEWAY_TOKEN });
  }

  if (!env.DB) return json({ error: "not_configured", message: "No D1 binding" }, 503);
  try {
    await ensureAiSchema(env);
  } catch (error) {
    return json({ error: "not_configured", message: `Key store unavailable: ${errorText(error)}` }, 503);
  }

  // Model discovery for a custom provider the admin is configuring:
  // ask `<baseUrl>/models`, with the instance's stored key for that
  // provider when one exists (some lists are key-gated; OpenRouter's is
  // public). The base is vetted like every key-bearing destination.
  if (request.method === "POST" && url.pathname === "/discover") return handleDiscover(request, env);

  if (request.method === "POST" && url.pathname === "/chat") return handleChat(request, env);

  // Decisions grading: the same funding seam as chat, a different upstream
  // shape. The main worker decides who pays and enforces caps/allowance;
  // this worker resolves that payer's key and makes the call.
  if (request.method === "POST" && url.pathname === "/decisions") return handleDecisions(request, env);

  // The voice seam. One entry point for every live model, so the browser never
  // learns a provider's host, method name or event names.
  if (request.method === "POST" && url.pathname === "/voice/session") return handleVoiceSession(request, env);

  if (url.pathname === "/keys/instance") {
    if (request.method === "GET") return json({ providers: await getInstanceProviders(env) });
    const body = await readJson(request);
    if (!body) return json({ error: "bad_request", message: "Malformed body" }, 400);
    if (body.provider !== undefined && body.provider !== null && typeof body.provider !== "string") {
      return json({ error: "bad_request", message: "provider must be a string" }, 400);
    }
    const provider = typeof body.provider === "string" ? body.provider.trim() : "";
    if (!isSupportedProvider(provider) && !/^[a-z][a-z0-9-]{1,31}$/.test(provider)) {
      return json({ error: "provider_unsupported", message: provider }, 400);
    }
    if (request.method === "PUT") {
      const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
      if (!apiKey || apiKey.length > 512) return json({ error: "bad_request", message: "A valid API key is required" }, 400);
      await setInstanceKey(env, provider, apiKey);
      return json({ ok: true, provider });
    }
    if (request.method === "DELETE") {
      await deleteInstanceKey(env, provider);
      return json({ ok: true, provider });
    }
    return json({ error: "bad_request", message: "Unsupported method" }, 405);
  }

  if (url.pathname === "/keys/user") {
    const body = request.method === "GET" ? null : await readJson(request);
    // The one query read at this seam: a conflicting repeat answered
    // for the first userId while the caller believed the second
    // (round 81's rule, main worker). Identical repeats still answer.
    const queryUserIds = url.searchParams.getAll("userId");
    if (new Set(queryUserIds).size > 1) {
      return json({ error: "bad_request", message: 'Query parameter "userId" must appear once' }, 400);
    }
    const rawUserId = body?.userId ?? queryUserIds[0] ?? "";
    const userId = typeof rawUserId === "string" ? rawUserId.trim() : "";
    if (!userId) return json({ error: "bad_request", message: "userId is required" }, 400);
    if (request.method === "GET") return json({ providers: await listUserProviders(env, userId) });
    if (!body) return json({ error: "bad_request", message: "Malformed body" }, 400);
    if (body.provider !== undefined && body.provider !== null && typeof body.provider !== "string") {
      return json({ error: "bad_request", message: "provider must be a string" }, 400);
    }
    const provider = typeof body.provider === "string" ? body.provider.trim() : "";
    // DELETE with no provider removes every key (account deletion).
    if (request.method === "DELETE" && !provider) {
      await deleteAllUserKeys(env, userId);
      return json({ ok: true, provider: null });
    }
    if (!isSupportedProvider(provider) && !/^[a-z][a-z0-9-]{1,31}$/.test(provider)) {
      return json({ error: "provider_unsupported", message: provider }, 400);
    }
    if (request.method === "PUT") {
      const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
      if (!apiKey || apiKey.length > 512) return json({ error: "bad_request", message: "A valid API key is required" }, 400);
      await setUserKey(env, userId, provider, apiKey);
      return json({ ok: true, provider });
    }
    if (request.method === "DELETE") {
      await deleteUserKey(env, userId, provider);
      return json({ ok: true, provider });
    }
    return json({ error: "bad_request", message: "Unsupported method" }, 405);
  }

  return json({ error: "bad_request", message: "Not found" }, 404);
}

/* ── Decisions grading ─────────────────────────────────────────────────── */

interface DecisionsRequest {
  userId?: string;
  funding?: string;
  feature?: string;
  model?: string;
  fallback?: Array<{ provider: string; model: string }>;
  /** The Decisions API body (input + questions). Its `model` is overwritten
   *  with the catalog row's model name: the caller names a catalog id, never
   *  a raw upstream variant. */
  body?: Record<string, unknown>;
  /** Migration only, like voice: a student's Gemini key still in the main
   *  worker's users table. Only honoured for student funding. */
  legacyKey?: string;
  /** Optional https base (an AI Gateway the admin configured), replacing
   *  Google's. Validated with the main worker's gateway rule here as well,
   *  because a provider key is sent to it. */
  upstreamBase?: string;
}

const DECISIONS_BASE = "https://generativelanguage.googleapis.com/v1beta";

/** One Decisions call, funded exactly as the main worker decided.
 *
 *  Targets are the admin's model then its configured fallbacks, all of
 *  kind=decision and all under the SAME funding source - a fallback never
 *  crosses to the other payer's key. A target is only skipped for the next
 *  when it could not answer (transport, 404 model-unavailable, 5xx); a 400
 *  is the request or the content, and a key refusal (401/403/402/429) is the
 *  payer's to hear about, so both stop here and pass through in the
 *  upstream's own shape, which the client's failure classifier reads. */
/** Funding decides whose key is spent, so it is an exact enum, never a
 *  default: any spelling that was not exactly "student" used to read as
 *  instance-funded, billing the instance for a malformed envelope. */
function parseFunding(value: unknown): Funding | null {
  return value === "student" || value === "instance" ? value : null;
}

async function handleDecisions(request: Request, env: AiEnv): Promise<Response> {
  const body = (await readJson(request)) as DecisionsRequest | null;
  if (!body || typeof body !== "object") return json({ error: "bad_request", message: "Malformed body" }, 400);

  const funding = parseFunding(body.funding);
  if (!funding) return json({ error: "bad_request", message: "funding must be student or instance" }, 400);
  const userId = String(body.userId ?? "").trim();
  const feature = String(body.feature ?? "").trim();
  if (!userId || !feature) return json({ error: "bad_request", message: "userId and feature are required" }, 400);
  if (!body.body || typeof body.body !== "object" || Array.isArray(body.body)) {
    return json({ error: "bad_request", message: "body is required" }, 400);
  }
  // The same shape rule the main worker enforces, at the seam that
  // spends the key: noul/score only, capped input and question count,
  // no extra fields. The normalized body is what forwards.
  const shape = validateDecisionsBody(body.body);
  if (!shape.ok) return json({ error: "bad_request", message: shape.error }, 400);
  const decisionsBody = shape.body;

  const requested = [String(body.model ?? "").trim(), ...(body.fallback ?? []).map((t) => String(t?.model ?? "").trim())]
    .filter(Boolean);
  const targets: ModelEntry[] = [];
  for (const id of requested) {
    const entry = findModel(id);
    // A chat model cannot answer a decisions request. Dropping it (rather
    // than sending it a decisions body) is the catalog kind doing its job;
    // config validation refuses the combination at save time, so reaching
    // here means a config stored before that check.
    if (entry && modelKind(entry) === "decision" && !targets.some((t) => t.id === entry.id)) targets.push(entry);
  }
  if (!targets.length) return json({ error: "provider_unsupported", message: body.model ?? "" }, 400);

  let base = DECISIONS_BASE;
  if (typeof body.upstreamBase === "string" && body.upstreamBase.trim()) {
    // The payer's key rides to this host in a header. "https" alone aimed
    // it at private addresses and userinfo-disguised hosts; the main
    // worker refuses those at config write and at call time, and the seam
    // that actually sends the key enforces the same rule so a config
    // stored before the check (or a caller that skips it) cannot either.
    const trimmed = body.upstreamBase.trim();
    const normalized = normalizeGatewayBase(trimmed);
    if (!normalized) {
      return json({ error: "bad_request", message: "upstreamBase must be a public https URL without credentials" }, 400);
    }
    base = normalized;
  }

  const legacyKey = funding === "student" && typeof body.legacyKey === "string" ? body.legacyKey.trim() : "";
  let lastError: { status: number; text: string } | null = null;
  for (const entry of targets) {
    const key = legacyKey && entry.provider === "google"
      ? legacyKey
      : (await resolveKey(env, userId, entry.provider, funding)).key;
    if (!key) continue; // No key for this target under this funding; never borrow the other payer's.
    let response: Response;
    try {
      response = await fetch(`${base}/decisions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({ ...decisionsBody, model: entry.model }),
        redirect: "manual",
        signal: AbortSignal.timeout(90_000),
      });
    } catch (error) {
      lastError = { status: 504, text: JSON.stringify({ error: { message: `Transport failure: ${sanitize(sanitize(errorText(error), key), env.AI_GATEWAY_TOKEN ?? "")}` } }) };
      continue;
    }
    const text = await response.text();
    if (response.ok) {
      // Usage in a header, like a non-streamed chat call, so the main worker
      // records the ledger without parsing the grading payload.
      let usage = { input: 0, output: 0, cachedInput: 0 };
      try {
        const payload = JSON.parse(text) as { usage?: Record<string, unknown>; usageMetadata?: Record<string, unknown> };
        const raw = payload.usage ?? payload.usageMetadata ?? {};
        const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
        usage = {
          input: num(raw.total_input_tokens) || num(raw.input_tokens) || num(raw.promptTokenCount),
          output: num(raw.output_tokens) || num(raw.candidatesTokenCount),
          cachedInput: 0,
        };
      } catch {
        // An unparseable 200 still goes back; the estimate below prices it.
      }
      const estimated = !usage.input;
      const final = estimated ? { ...usage, input: estimateTokens(JSON.stringify(decisionsBody)) } : usage;
      return new Response(text, {
        status: response.status,
        headers: {
          "content-type": safeRelayContentType(response.headers.get("content-type")),
          "cache-control": "no-store",
          "x-osler-ai-model": entry.id,
          "x-osler-ai-usage": JSON.stringify({
            ...final,
            costUsd: estimateCostUsd(entry, final),
            ...(estimated ? { estimated: true } : {}),
          }),
        },
      });
    }
    const clean = sanitize(sanitize(text, key), env.AI_GATEWAY_TOKEN ?? "");
    if (funding === "student" && !legacyKey) {
      const rejected = response.status === 402 ? "out_of_credit"
        : response.status === 429 ? "rate_limited"
          : response.status === 401 || response.status === 403 ? "invalid"
            : null;
      if (rejected) await markUserKeyStatus(env, userId, entry.provider, rejected).catch(() => undefined);
    }
    // Unavailable model or a sick upstream: the configured fallback gets its
    // turn. Anything else is an answer, and answers pass through untouched.
    if (response.status === 404 || response.status >= 500) {
      lastError = { status: response.status, text: clean };
      continue;
    }
    return new Response(clean, {
      status: response.status,
      headers: { "content-type": safeRelayContentType(response.headers.get("content-type")), "cache-control": "no-store" },
    });
  }

  if (lastError) {
    return new Response(lastError.text, {
      status: lastError.status,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  }
  return json({ error: "no_key", message: `No ${funding} key for ${targets[0].provider}`, funding }, 409);
}

/* ── Voice ─────────────────────────────────────────────────────────────── */

/** Floor and ceiling for one voice session, in seconds. The caller (the main
 *  worker) decides the real number from admin config; this only stops a
 *  request from asking for a ten-hour call.
 *
 *  Deliberately not exported: this module is the Worker entrypoint, and
 *  workerd refuses to start a worker whose named exports are not functions
 *  or handlers ("Incorrect type for map entry 'DEFAULT_VOICE_SECONDS'").
 *  The main worker keeps its own copies in `ai-policy.ts`. */
const MIN_VOICE_SECONDS = 30;
const MAX_VOICE_SECONDS = 30 * 60;
const DEFAULT_VOICE_SECONDS = 10 * 60;

function clampSeconds(value: unknown): number {
  const seconds = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : DEFAULT_VOICE_SECONDS;
  return Math.min(MAX_VOICE_SECONDS, Math.max(MIN_VOICE_SECONDS, seconds));
}

/** Create one voice session and hand back what the client needs to reach it.
 *
 *  The key is resolved here, not in the browser and not in the main worker: a
 *  session is a provider credential, and this worker is the only place that
 *  holds one. `legacyKey` exists only while a student's Gemini key still lives
 *  in the main worker's users table; see VoiceSessionRequest. */
async function handleVoiceSession(request: Request, env: AiEnv): Promise<Response> {
  const body = (await readJson(request)) as VoiceSessionRequest | null;
  if (!body || typeof body !== "object") return json({ error: "bad_request", message: "Malformed body" }, 400);

  const userId = String(body.userId ?? "").trim();
  const feature = String(body.feature ?? "").trim();
  const funding = parseFunding(body.funding);
  if (!funding) return json({ error: "bad_request", message: "funding must be student or instance" }, 400);
  if (!userId || !feature) return json({ error: "bad_request", message: "userId and feature are required" }, 400);

  const requested = String(body.model ?? "").trim() || DEFAULT_VOICE_MODEL;
  const entry = findVoiceModel(requested);
  if (!entry) return json({ error: "provider_unsupported", message: requested }, 400);

  const maxSeconds = clampSeconds(body.maxSeconds);
  // The legacy column is a student's GEMINI key: it may fund only a
  // student-funded Google session, exactly as Decisions gates it. It
  // used to override any funding and any provider, so an OpenAI voice
  // model received the Gemini key as its Bearer credential and an
  // instance-funded session could spend a student's key.
  let key = funding === "student" && entry.provider === "google" && typeof body.legacyKey === "string"
    ? body.legacyKey.trim()
    : "";
  if (!key) {
    const resolved = await resolveKey(env, userId, entry.provider, funding);
    key = resolved.key ?? "";
  }
  if (!key) {
    // Same rule as chat: a call never borrows the other payer's key.
    return json({ error: "no_key", message: `No ${funding} key for ${entry.provider}`, funding }, 409);
  }

  try {
    const plan = await planVoiceSession(entry, key, {
      userId,
      funding,
      feature,
      model: entry.id,
      voice: typeof body.voice === "string" ? body.voice : undefined,
      maxSeconds,
    });
    return json(plan);
  } catch (error) {
    if (error instanceof VoiceUnavailable) {
      const status = error.code === "unsupported_model" ? 400 : 502;
      return json({ error: error.code, message: error.message }, status);
    }
    throw error;
  }
}

/* ── Auth and contract ─────────────────────────────────────────────────── */

function authorize(request: Request, env: AiEnv): Response | null {
  // A short token is a guessable token: this shared secret is the only
  // lock between a mis-wired binding (or a workers_dev hostname an
  // operator re-enables) and every provider key this worker holds.
  // The email relay already refuses to run under 16 characters for
  // the same reason; refuse here too rather than relay on a password
  // someone chose. A missing/short secret is a misconfigured
  // instance, not a caller error, so it answers 503.
  if (!env.AI_WORKER_TOKEN || env.AI_WORKER_TOKEN.trim().length < 16) {
    return json({ error: "not_configured", message: "AI_WORKER_TOKEN is not set (or shorter than 16 characters)" }, 503);
  }
  const presented = request.headers.get(TOKEN_HEADER) ?? "";
  if (!timingSafeEqual(presented, env.AI_WORKER_TOKEN)) {
    return json({ error: "unauthorized", message: "Bad or missing worker token" }, 401);
  }
  return null;
}

function checkContract(request: Request): Response | null {
  const raw = request.headers.get(CONTRACT_HEADER);
  const version = Number(raw);
  if (!raw || version !== AI_CONTRACT_VERSION) {
    return json(
      { error: "contract_mismatch", message: `This worker speaks contract ${AI_CONTRACT_VERSION}`, saw: raw ?? null },
      426,
    );
  }
  return null;
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i += 1) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}

/* ── Chat ──────────────────────────────────────────────────────────────── */

async function handleDiscover(request: Request, env: AiEnv): Promise<Response> {
  const body = (await readJson(request)) as { providerId?: string; baseUrl?: string; configuredBaseUrl?: string | null } | null;
  // Fetch the canonical base, not the raw spelling: the key-scope
  // comparison below judges the normalized form, so the request must
  // go to that same form, not an encoded-traversal variant of it.
  const baseUrl = normalizeGatewayBase(String(body?.baseUrl ?? "").trim());
  const providerId = String(body?.providerId ?? "").trim();
  if (!baseUrl) {
    return json({ error: "bad_request", message: "baseUrl must be a public https URL without credentials" }, 400);
  }
  // Keyless or not, this is an outbound GET to an admin-named host:
  // bound it per registrable domain (subdomain rotation included),
  // like webhook delivery, so the probe cannot be aimed at hammering
  // one third-party host. The main worker's per-admin bucket is the
  // other half; this one holds across admins and keyless probes.
  if (!webhookHostAllowed(new URL(baseUrl).hostname, Date.now(), 10)) {
    return json({ error: "provider_error", message: "Too many discovery requests for that provider host", models: [] }, 429);
  }
  // Discovery is for a CUSTOM provider being configured, and the key
  // attached below is that provider's. A built-in id must refuse here
  // exactly as customModelEntry refuses it: naming `google` with an
  // arbitrary public base otherwise sent the write-only instance key
  // for Google to that host in one request, no config change involved.
  // An empty id is the public-list probe and attaches nothing.
  if (providerId && (!/^[a-z][a-z0-9-]{1,31}$/.test(providerId) || isSupportedProvider(providerId))) {
    return json({ error: "bad_request", message: "providerId must name a custom provider" }, 400);
  }
  // The stored key rides ONLY to the configured provider's own
  // origin+path, named by the main worker from instance config. A
  // probe at any other base (a provider being configured, a typo, an
  // attempt to exfiltrate the write-only key to a named host) runs
  // keyless: public model lists still answer, key-gated ones refuse,
  // and the key never leaves for a destination config did not name.
  const configuredBase = typeof body?.configuredBaseUrl === "string"
    ? normalizeGatewayBase(body.configuredBaseUrl.trim())
    : null;
  const keyAttached = !!providerId && !!configuredBase && normalizeGatewayBase(baseUrl) === configuredBase;
  const key = keyAttached ? (await resolveKey(env, "", providerId, "instance")).key : null;
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/models`, {
      headers: key ? { authorization: `Bearer ${key}` } : {},
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    return json({ error: "provider_error", message: `Could not reach the provider: ${sanitize(errorText(error), key ?? "")}`, models: [] }, 502);
  }
  if (!response.ok) {
    return json(
      { error: "provider_error", message: `The provider answered ${response.status} for its model list`, models: [] },
      502,
    );
  }
  // Bounded: the named host's answer is untrusted bytes, and a model list
  // never needs megabytes. Oversized or unparseable reads as no models,
  // the same answer a non-JSON list always gave.
  const payload = await boundedJsonBody(response);
  return json({ models: parseDiscoveredModels(payload) });
}

/** The catalog entry a target names: a built-in row, or a custom row the
 *  caller sent with the call, vetted by customModelEntry. */
function entryForTarget(body: ChatRequest, target: { provider: string; model: string }): ModelEntry | null {
  const builtin = findModel(target.model);
  if (builtin && builtin.provider === target.provider) return builtin;
  for (const provider of body.customProviders ?? []) {
    if (provider.id !== target.provider) continue;
    for (const model of provider.models ?? []) {
      const entry = customModelEntry({ id: provider.id, baseUrl: provider.baseUrl, model });
      if (entry && entry.id === target.model) return entry;
    }
  }
  return null;
}

async function handleChat(request: Request, env: AiEnv): Promise<Response> {
  const body = (await readJson(request)) as ChatRequest | null;
  if (!body || typeof body !== "object") return json({ error: "bad_request", message: "Malformed body" }, 400);

  const funding = parseFunding(body.funding);
  if (!funding) return json({ error: "bad_request", message: "funding must be student or instance" }, 400);
  const userId = String(body.userId ?? "").trim();
  const feature = String(body.feature ?? "").trim();
  if (!userId || !feature) return json({ error: "bad_request", message: "userId and feature are required" }, 400);
  const targets = targetsFor(body).filter((target) => {
    const entry = entryForTarget(body, target);
    // A decision model cannot chat: selecting one for a chat feature (or as
    // its fallback) drops the target instead of sending it a chat body.
    return !!entry && (entry.kind ?? "chat") === "chat";
  });
  if (targets.length === 0) return json({ error: "provider_unsupported", message: body.model }, 400);

  const primary = entryForTarget(body, targets[0]) as ModelEntry;
  const key = await resolveKey(env, userId, primary.provider, funding);
  if (!key.key) {
    // Constraint 3: a call never borrows the other payer's key. A student with
    // no key and no instance key is "off", not "try the instance's".
    return json({ error: "no_key", message: `No ${funding} key for ${primary.provider}`, funding }, 409);
  }

  let lastError: { status: number; message: string } | null = null;
  let keyRejected: string | undefined;
  const startedAt = Date.now();
  for (const target of targets) {
    // One budget for the whole call, not one per attempt: a student waiting on
    // three hanging providers is worse served than one who is told no.
    if (Date.now() - startedAt > CALL_DEADLINE_MS) {
      lastError = lastError ?? { status: 504, message: "The AI provider did not answer in time" };
      break;
    }
    const entry = entryForTarget(body, target);
    if (!entry) continue;
    // A fallback provider needs a key under the SAME funding source. If the
    // student's key is for DeepSeek only, the OpenAI fallback is skipped
    // rather than billed to the instance.
    const targetKey = target.provider === primary.provider
      ? key.key
      : (await resolveKey(env, userId, target.provider, funding)).key;
    if (!targetKey) continue;

    // A target in cooldown is skipped while a fallback exists; when it is
    // the only target left it still gets its attempt, because a cooled-down
    // provider answering is better than a certain refusal.
    if (targetCooledDown(target.provider, target.model) && target !== targets[targets.length - 1]) continue;
    const outcome = await attemptTarget(env, body, entry, targetKey, funding, userId, feature);
    recordTargetOutcome(target.provider, target.model, !!outcome.response);
    if (outcome.response) return outcome.response;
    lastError = outcome.error ?? lastError;
    if (outcome.keyRejected) keyRejected = outcome.keyRejected;
    if (outcome.keyRejected && funding === "student") {
      await markUserKeyStatus(env, userId, target.provider, outcome.keyRejected).catch(() => undefined);
    }
  }

  // The provider's answer about the key is the student's to act on, so it keeps
  // its own code instead of collapsing into a generic provider error.
  const code = keyRejected === "out_of_credit"
    ? "key_out_of_credit"
    : keyRejected === "rate_limited"
      ? "key_rate_limited"
      : keyRejected === "invalid"
        ? "key_invalid"
        : "provider_error";
  return json(
    {
      error: code,
      message: lastError?.message ?? "No provider answered",
      upstreamStatus: lastError?.status ?? null,
      funding,
    },
    502,
  );
}

interface AttemptOutcome {
  response?: Response;
  error?: { status: number; message: string };
  /** Set when the provider rejected the key itself (401/403/402/429). */
  keyRejected?: string;
}

async function attemptTarget(
  env: AiEnv,
  req: ChatRequest,
  entry: ModelEntry,
  providerKey: string,
  funding: Funding,
  userId: string,
  feature: string,
): Promise<AttemptOutcome> {
  let upstream: ReturnType<typeof buildUpstream>;
  try {
    upstream = buildUpstream(entry, { body: req.body, stream: !!req.stream, gateway: req.gateway, userId });
  } catch (error) {
    if (error instanceof ProviderUnsupported) {
      return { error: { status: 400, message: error.message } };
    }
    throw error;
  }

  const headers = gatewayHeaders(req, providerKey, env.AI_GATEWAY_TOKEN, upstream.viaGateway);
  let lastError: { status: number; message: string } | null = null;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS_PER_TARGET; attempt += 1) {
    let response: Response;
    try {
      response = await fetch(upstream.url, {
        method: "POST",
        headers,
        body: JSON.stringify(upstream.body),
        redirect: "manual",
        signal: AbortSignal.timeout(90_000),
      });
    } catch (error) {
      lastError = { status: 0, message: `Transport failure: ${sanitize(sanitize(errorText(error), providerKey), env.AI_GATEWAY_TOKEN ?? "")}` };
      if (attempt < MAX_ATTEMPTS_PER_TARGET) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs(attempt, null)));
      }
      continue;
    }

    if (response.ok) {
      return {
        response: await shapeResponse(response, entry, {
          funding,
          feature,
          userId,
          inputTokens: estimateTokens(JSON.stringify(upstream.body)),
        }),
      };
    }

    const detail = await safeText(response);
    lastError = { status: response.status, message: sanitize(sanitize(detail, providerKey), env.AI_GATEWAY_TOKEN ?? "") };
    if (response.status === 402) {
      // Out of credit is not a bad key: the fix is topping up, not replacing.
      return {
        error: { status: 402, message: "The provider account for this key is out of credit" },
        keyRejected: "out_of_credit",
      };
    }
    if (response.status === 401 || response.status === 403) {
      return { error: lastError, keyRejected: "invalid" };
    }
    if (response.status === 429) {
      // The provider is answering about THIS key. A student sees it; an
      // instance key is the admin's problem, not the student's.
      return {
        error: { status: 429, message: "The provider is rate-limiting this key; try again in a moment" },
        keyRejected: "rate_limited",
      };
    }
    if (!isRetryable(response.status)) return { error: lastError };
    if (attempt < MAX_ATTEMPTS_PER_TARGET) {
      await new Promise((resolve) =>
        setTimeout(resolve, retryDelayMs(attempt, response.headers.get("retry-after"))),
      );
    }
  }
  return { error: lastError ?? { status: 0, message: "No response" } };
}

/** Streaming: forward the provider's bytes untouched and append one usage
 *  event at the end. Non-streaming: hand back the JSON with the usage in a
 *  header, so the main worker never has to parse an answer it is relaying. */
async function shapeResponse(
  response: Response,
  entry: ModelEntry,
  meta: { funding: Funding; feature: string; userId: string; inputTokens: number },
): Promise<Response> {
  const declaredType = response.headers.get("content-type") ?? "";
  const contentType = safeRelayContentType(declaredType, true);
  if (!response.body || contentType !== "text/event-stream") {
    const text = await response.text();
    let usage = { input: 0, output: 0, cachedInput: 0 };
    try {
      usage = usageFromProvider(JSON.parse(text));
    } catch {
      // A provider that answers 200 with something unparseable still gets its
      // bytes back; the count is estimated from its length below.
    }
    // No usage in the body but an answer in hand: the provider billed for it,
    // so estimate rather than record nothing.
    const estimated = !usage.input && !usage.output && text.length > 0;
    const final = estimated
      ? { input: meta.inputTokens, output: estimateTokens(text), cachedInput: 0 }
      : usage;
    return new Response(text, {
      status: response.status,
      headers: {
        "content-type": contentType,
        "cache-control": "no-store",
        "x-osler-ai-usage": JSON.stringify({
          ...final,
          costUsd: estimateCostUsd(entry, final),
          ...(estimated ? { estimated: true } : {}),
        }),
      },
    });
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffered = "";
  let usage = { input: 0, output: 0, cachedInput: 0 };
  /** Characters of answer text relayed so far, for the estimate below. */
  let answerChars = 0;
  let closed = false;

  /** The usage event, from the provider when it reported one and from what was
   *  streamed when it did not. A stream that breaks after the provider has
   *  been generating has still been billed, so the event goes out either way:
   *  a call the ledger never sees is a call the cap cannot stop. */
  const finish = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    if (closed) return;
    closed = true;
    const estimated = !usage.input && !usage.output;
    const final = estimated
      ? { input: meta.inputTokens, output: Math.ceil(answerChars / 4), cachedInput: 0 }
      : usage;
    const event: UsageEvent = {
      ...final,
      provider: entry.provider,
      model: entry.id,
      funding: meta.funding,
      feature: meta.feature,
      userId: meta.userId,
      costUsd: estimateCostUsd(entry, final),
      ...(estimated ? { estimated: true } : {}),
    };
    controller.enqueue(encoder.encode(usageEventFrame(event)));
    controller.close();
  };

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch {
        // The provider's connection died mid-answer. Close normally with an
        // estimated usage event so the main worker still records the spend.
        finish(controller);
        return;
      }
      const { done, value } = chunk;
      if (done) {
        finish(controller);
        return;
      }
      buffered += decoder.decode(value, { stream: true });
      let newline = buffered.indexOf("\n");
      while (newline !== -1) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        if (line.startsWith("data:")) {
          const payload = line.slice(5).trim();
          if (payload && payload !== "[DONE]") {
            try {
              const parsed = JSON.parse(payload) as {
                choices?: Array<{ delta?: { content?: unknown } }>;
                usage?: unknown;
              };
              const delta = parsed?.choices?.[0]?.delta?.content;
              if (typeof delta === "string") answerChars += delta.length;
              const counted = usageFromProvider(parsed);
              if (counted.input || counted.output) usage = counted;
            } catch {
              // keep-alive comments and partial frames are not usage
            }
          }
        }
        newline = buffered.indexOf("\n");
      }
      controller.enqueue(value);
    },
    cancel() {
      // The main worker stopped reading. Do not abandon the provider mid-
      // answer: it is billing for tokens it is still producing.
      closed = true;
      void drain(reader).catch(() => undefined);
    },
  });

  return new Response(stream, {
    status: response.status,
    headers: {
      "content-type": contentType,
      "cache-control": "no-store",
      "x-osler-ai-model": entry.id,
    },
  });
}

/* ── Small helpers ─────────────────────────────────────────────────────── */

/** Read a stream to its end, discarding the bytes. */
async function drain(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  for (;;) {
    const { done } = await reader.read();
    if (done) return;
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

/** Envelope fields read by exact spelling where ignoring a case
 *  variant widens or destroys instead of merely failing: `Funding`
 *  defaults to instance (the instance pays for a student-funded
 *  call), `Provider` on DELETE /keys/user reads as no provider and
 *  deletes EVERY key, `MaxSeconds` defaults to a longer voice
 *  session than was asked for, `Model` on /voice/session defaults
 *  to another model. The main worker's table does not carry these —
 *  content data may legitimately hold a "Model" key — so they are
 *  named here, at the seam that reads them. */
const AI_KNOWN_FIELDS = [
  "apiKey", "fallback", "feature", "funding", "gateway", "legacyKey",
  "maxSeconds", "model", "provider", "stream", "upstreamBase", "voice",
] as const;

/** The main worker caps a student's own body at 1 MB before it builds
 *  the envelope this worker receives; server-built context rides on
 *  top of that. Eight times the student cap leaves that room while
 *  still refusing a body no legitimate caller can produce, instead
 *  of buffering whatever arrives into isolate memory. */
const MAX_BODY_BYTES = 8_000_000;

/** Null for a merely malformed body (the routes answer their own
 *  400); a refusal — duplicate key, case-variant known field,
 *  oversized, too deep — rethrows to the entry, which answers it
 *  naming the field. Bare request-body JSON parsing read a repeat
 *  last-value-wins, so {"funding":"student","funding":"instance"}
 *  billed the instance and {"provider":"google","provider":""} on
 *  DELETE /keys/user deleted every key the student stored. */
async function readJson(request: Request): Promise<any | null> {
  try {
    return await readBoundedJson(request, MAX_BODY_BYTES, AI_KNOWN_FIELDS);
  } catch (error) {
    if (error instanceof BodyRefusalError) throw error;
    return null;
  }
}

async function safeText(response: Response): Promise<string> {
  try {
    return (await response.text()).slice(0, 400);
  } catch {
    return "";
  }
}

/** Provider error bodies can echo the key back. Strip it before it reaches a
 *  log line or an error message a student will see. */
function sanitize(text: string, secret: string): string {
  if (!text) return "";
  return secret && text.includes(secret) ? text.split(secret).join("[redacted]") : text;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
