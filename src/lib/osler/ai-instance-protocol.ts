/**
 * The wire protocol of the instance AI route, as pure functions.
 *
 * `/v1/ai/chat` speaks the OpenAI chat-completions shape: SSE lines of
 * `data: {"choices":[{"delta":{"content":"..."}}]}`, then `data: [DONE]`. Its
 * refusals are JSON with a code that says exactly why, and every one of them
 * has a sentence a student can act on. Keeping the parsing and the mapping
 * here, with no imports, is what lets `scripts/test-ai-instance-client.mjs`
 * exercise them directly.
 */

export interface InstanceChatError {
  /** The server's code, when it sent one. */
  code: string;
  /** i18n key for the sentence the student sees. */
  key: string;
  /** Values that sentence needs, already formatted. */
  params: Record<string, string>;
  /** When the refusal lifts, if it lifts on its own. */
  resetsAt?: string;
}

/** One SSE line to the text it adds, or null when it adds nothing. */
export function deltaFromLine(line: string): string | null {
  if (!line.startsWith("data:")) return null;
  const payload = line.slice(5).trim();
  if (!payload || payload === "[DONE]") return null;
  let chunk: {
    error?: { message?: string };
    choices?: Array<{ delta?: { content?: unknown } }>;
  };
  try {
    chunk = JSON.parse(payload);
  } catch {
    return null;
  }
  const delta = chunk?.choices?.[0]?.delta?.content;
  return typeof delta === "string" && delta.length > 0 ? delta : null;
}

/** A mid-stream error frame, if this line is one. */
export function errorFromLine(line: string): string | null {
  if (!line.startsWith("data:")) return null;
  const payload = line.slice(5).trim();
  if (!payload || payload === "[DONE]") return null;
  try {
    const chunk = JSON.parse(payload) as { error?: { message?: string } };
    return typeof chunk?.error?.message === "string" ? chunk.error.message : null;
  } catch {
    return null;
  }
}

/** Split a decoded chunk into complete lines, returning the unfinished tail so
 *  a frame cut across two reads is not lost. */
export function splitLines(buffer: string, chunk: string): { lines: string[]; rest: string } {
  const combined = buffer + chunk;
  const parts = combined.split("\n");
  const rest = parts.pop() ?? "";
  return { lines: parts.map((line) => line.trim()).filter(Boolean), rest };
}

/** `HH:MM` in the viewer's own clock, from the UTC instant the server sends.
 *  Inside the next day the clock time is enough; further out it names the day,
 *  because "resets at 00:00" three weeks from now is not an answer. */
export function formatResetTime(iso: string, now: Date, timeZone?: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  const sameDay = at.getTime() - now.getTime() < 24 * 60 * 60 * 1000;
  const formatter = new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone,
  });
  const time = formatter.format(at);
  if (sameDay) return time;
  const day = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone }).format(at);
  return `${time} on ${day}`;
}

interface ServerErrorBody {
  error?: string;
  code?: string;
  reason?: string;
  resetsAt?: string;
  canAddKey?: boolean;
  allowance?: { tokensPerDay?: number; usdPerDay?: number };
  /** Present when the caller is on a plan: the refusal names what the plan
   *  promised rather than a token budget they never bought. */
  plan?: { id?: string; name?: string; answersPerDay?: number | null } | null;
  used?: { tokens?: number; costUsd?: number };
}

/**
 * Turn a refusal into the sentence the student reads.
 *
 * A raw 429 is not an answer to "why can I not ask a question". Each code below
 * names what happened and, where the limit lifts on its own, when it lifts.
 */
export function instanceErrorFromResponse(
  status: number,
  body: unknown,
  now: Date = new Date(),
  timeZone?: string,
): InstanceChatError {
  const data = (body && typeof body === "object" ? body : {}) as ServerErrorBody;
  const code = String(data.code ?? data.error ?? (status ? `http_${status}` : "unknown"));
  const resetsAt = typeof data.resetsAt === "string" ? data.resetsAt : undefined;
  const when = resetsAt ? formatResetTime(resetsAt, now, timeZone) : "";

  switch (code) {
    case "ai_cap_reached": {
      if (data.reason === "instance_month") {
        return { code, key: "ai.instance.capMonth", params: { time: when }, resetsAt };
      }
      if (data.reason === "student_day") {
        return { code, key: "ai.instance.capStudentDay", params: { time: when }, resetsAt };
      }
      return { code, key: "ai.instance.capDay", params: { time: when }, resetsAt };
    }
    case "ai_allowance_reached": {
      // The plan ended: say that, before saying a limit was reached. A student
      // whose plan lapsed and is told only "allowance reached" is being told
      // something false about their own account.
      const ended = (data as { planEnded?: { name?: unknown; endedAt?: unknown } | null }).planEnded;
      if (ended && typeof ended.name === "string") {
        const at = typeof ended.endedAt === "number" ? new Date(ended.endedAt).toISOString().slice(0, 10) : "";
        return {
          code,
          key: "ai.instance.allowancePlanEnded",
          params: { plan: ended.name, date: at, time: when },
          resetsAt,
        };
      }
      // A plan's limit is a different sentence from the free one: it names what
      // the plan promised and what would change it, instead of reporting a
      // token budget the student never bought.
      if (data.plan && typeof data.plan.name === "string") {
        return {
          code,
          key: "ai.instance.allowancePlan",
          params: {
            plan: data.plan.name,
            answers: String(data.plan.answersPerDay ?? ""),
            time: when,
          },
          resetsAt,
        };
      }
      if (data.reason === "tokens") {
        return {
          code,
          key: "ai.instance.allowanceTokens",
          params: { tokens: String(data.allowance?.tokensPerDay ?? ""), time: when },
          resetsAt,
        };
      }
      return {
        code,
        key: "ai.instance.allowanceSpend",
        params: {
          usd: Number(data.allowance?.usdPerDay ?? 0).toFixed(2),
          time: when,
        },
        resetsAt,
      };
    }
    case "ai_off":
      return { code, key: "ai.instance.off", params: {} };
    case "no_key":
      return { code, key: "ai.instance.noKey", params: {} };
    case "key_out_of_credit":
      return { code, key: "ai.instance.outOfCredit", params: {} };
    case "key_rate_limited":
      return { code, key: "ai.instance.rateLimited", params: {} };
    case "key_invalid":
      return { code, key: "ai.instance.invalidKey", params: {} };
    case "ai_not_configured":
    case "not_configured":
      return { code, key: "ai.instance.off", params: {} };
    default:
      return { code, key: "ai.instance.failed", params: {} };
  }
}

/* ── The model catalog and who pays ──────────────────────────────────────
 *
 * `GET /v1/admin/ai/models` proxies the AI worker's catalog: one row per
 * model a feature may select, `kind` saying whether it chats or grades
 * through Decisions. The panel used to carry its own copy of that list, so
 * a model added worker-side was invisible here until someone remembered
 * this file. These helpers turn whatever the route sent into rows the
 * panel can render, and say who pays for a feature — the same rule the
 * worker's `resolveFunding` applies: the student's key first, then the
 * instance's, otherwise the feature is off for that student. */

export type AiModelKind = "chat" | "decision";

export interface AiCatalogModel {
  /** `provider/model`, the id the config stores. */
  id: string;
  provider: string;
  label: string;
  kind: AiModelKind;
  /** USD per 1M tokens, when the catalog priced the row. */
  priceIn?: number;
  priceOut?: number;
}

/** The catalog as shipped, for when the route cannot answer (no AI binding
 *  on the instance answers `models: []` with a 200). A panel that cannot
 *  reach the catalog must still let the admin see and change what is
 *  configured, so this mirrors `cloudflare/ai-worker/src/catalog.ts` and
 *  is only ever a fallback, never the source when the route answers. */
export const FALLBACK_AI_CATALOG: readonly AiCatalogModel[] = [
  { id: "google/gemini-3.5-flash-lite", provider: "google", label: "Gemini 3.5 Flash-Lite", kind: "chat", priceIn: 0.3, priceOut: 2.5 },
  { id: "deepseek/deepseek-flash", provider: "deepseek", label: "DeepSeek Flash", kind: "chat", priceIn: 0.15, priceOut: 0.6 },
  { id: "deepseek/deepseek-v4-pro", provider: "deepseek", label: "DeepSeek V4 Pro", kind: "chat", priceIn: 0.66, priceOut: 1.98 },
  { id: "openai/gpt-6-luna", provider: "openai", label: "GPT-6 Luna", kind: "chat", priceIn: 0.1, priceOut: 0.5 },
  { id: "workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash-1214", provider: "workers-ai", label: "DeepSeek V4.1 Flash (Workers AI)", kind: "chat", priceIn: 0.3, priceOut: 1.2 },
  { id: "google/gemini-decision-2", provider: "google", label: "Gemini Decision 2 (written grading)", kind: "decision", priceIn: 0.1, priceOut: 0 },
];

/** Whatever the models route sent, as rows safe to render. A row without a
 *  `provider/model` id cannot be selected or called, so it is dropped; a
 *  missing `kind` means chat, like the catalog itself; duplicates keep the
 *  first row. An empty result means "no catalog", and the caller falls
 *  back to FALLBACK_AI_CATALOG. */
export function normalizeAiCatalog(input: unknown): AiCatalogModel[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: AiCatalogModel[] = [];
  for (const entry of input) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const id = typeof row.id === "string" ? row.id.trim() : "";
    const slash = id.indexOf("/");
    if (slash <= 0 || slash === id.length - 1 || seen.has(id)) continue;
    seen.add(id);
    const price = (value: unknown) =>
      typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
    out.push({
      id,
      provider: typeof row.provider === "string" && row.provider.trim() ? row.provider.trim() : id.slice(0, slash),
      label: typeof row.label === "string" && row.label.trim() ? row.label.trim() : id,
      kind: row.kind === "decision" ? "decision" : "chat",
      priceIn: price(row.priceIn),
      priceOut: price(row.priceOut),
    });
  }
  return out;
}

/** The rows a feature of this kind may select. `current` — the model the
 *  config already names — is always present even when the catalog no
 *  longer carries it: a select that cannot show the configured value
 *  would silently rewrite it on the next save. `inCatalog` says whether
 *  the catalog vouches for it, so the panel can flag the drift. */
export function modelsForKind(
  catalog: readonly AiCatalogModel[],
  kind: AiModelKind,
  current: string,
): { models: AiCatalogModel[]; inCatalog: boolean } {
  const models = catalog.filter((model) => model.kind === kind);
  if (!current || models.some((model) => model.id === current)) return { models, inCatalog: true };
  const slash = current.indexOf("/");
  return {
    models: [
      { id: current, provider: slash > 0 ? current.slice(0, slash) : "", label: current, kind },
      ...models,
    ],
    inCatalog: false,
  };
}

/** Who pays for one feature, from the admin's chair. The admin cannot see
 *  any one student's keys, so `student-then-instance` is the honest
 *  answer when both routes exist: a student with their own key for the
 *  model's provider pays, everyone else rides the instance key. Mirrors
 *  the worker: a provider neither enabled nor open to student keys is
 *  `off` however many keys exist. */
export type AiFundingSource = "student-then-instance" | "student-only" | "instance" | "off";

export function fundingSource(input: {
  enabled: boolean;
  /** The primary model's provider. */
  provider: string;
  /** Providers the admin enabled for instance calls. */
  enabledProviders: readonly string[];
  /** Providers a student key may point at. */
  studentKeyProviders: readonly string[];
  /** Providers the instance holds a key for. */
  instanceProviders: readonly string[];
}): AiFundingSource {
  if (!input.enabled || !input.provider) return "off";
  const studentAllowed = input.studentKeyProviders.includes(input.provider);
  if (!studentAllowed && !input.enabledProviders.includes(input.provider)) return "off";
  const hasInstanceKey = input.instanceProviders.includes(input.provider);
  if (hasInstanceKey) return studentAllowed ? "student-then-instance" : "instance";
  return studentAllowed ? "student-only" : "off";
}

/** The body the route expects. Kept here so the client test can assert it. */
export function chatRequestBody(
  feature: string,
  messages: Array<{ role: string; content: string }>,
): Record<string, unknown> {
  return {
    feature,
    stream: true,
    messages: messages.map((message) => ({
      role: message.role === "assistant" ? "assistant" : message.role === "system" ? "system" : "user",
      content: message.content,
    })),
  };
}
