// Model discovery for a custom OpenAI-compatible provider.
//
// The admin names a base URL (OpenRouter: https://openrouter.ai/api/v1);
// this worker asks `<base>/models` - with the instance's stored key for
// that provider when there is one, without when there is not (OpenRouter's
// list is public) - and normalises what comes back into the rows the
// config stores. Two payload shapes are read: OpenRouter's (pricing as
// per-token strings, context_length, top_provider.max_completion_tokens)
// and the plain OpenAI list (id only, prices unknown and recorded as 0
// for the admin to fill in - a discovered model is never priced by
// guessing). A row with an unparseable price is dropped rather than
// priced wrong: the caps count with these numbers.

export interface DiscoveredModel {
  model: string;
  label: string;
  /** USD per 1M tokens. */
  priceIn: number;
  priceOut: number;
  priceCachedIn?: number;
  contextTokens?: number;
  maxOutputTokens?: number;
}

const MAX_DISCOVERED = 500;

function perMillion(value: unknown): number | null {
  const n = typeof value === "string" ? Number(value) : typeof value === "number" ? value : Number.NaN;
  if (!Number.isFinite(n) || n < 0) return null;
  // Per-token dollars to per-million, rounded to the cent precision the
  // catalog prices are written in (0.00000027 -> 0.27 exactly).
  return Math.round(n * 1_000_000 * 10_000) / 10_000;
}

export function parseDiscoveredModels(payload: unknown): DiscoveredModel[] {
  const data = (payload as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return [];
  const out: DiscoveredModel[] = [];
  const seen = new Set<string>();
  for (const entry of data.slice(0, MAX_DISCOVERED)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const row = entry as Record<string, unknown>;
    const model = typeof row.id === "string" ? row.id.trim() : "";
    if (!model || model.length > 200 || /\s/.test(model) || seen.has(model)) continue;
    const pricing = (row.pricing && typeof row.pricing === "object" ? row.pricing : null) as
      | Record<string, unknown>
      | null;
    let priceIn = 0;
    let priceOut = 0;
    let priceCachedIn: number | undefined;
    if (pricing) {
      const prompt = perMillion(pricing.prompt);
      const completion = perMillion(pricing.completion);
      if (prompt === null || completion === null) continue;
      priceIn = prompt;
      priceOut = completion;
      const cached = perMillion(pricing.input_cache_read);
      if (cached !== null && cached > 0) priceCachedIn = cached;
    }
    seen.add(model);
    const context = typeof row.context_length === "number" && row.context_length > 0
      ? Math.floor(row.context_length)
      : undefined;
    const topProvider = (row.top_provider && typeof row.top_provider === "object" ? row.top_provider : {}) as Record<string, unknown>;
    const maxOut = typeof topProvider.max_completion_tokens === "number" && topProvider.max_completion_tokens > 0
      ? Math.floor(topProvider.max_completion_tokens)
      : undefined;
    out.push({
      model,
      label: typeof row.name === "string" && row.name.trim() ? row.name.trim().slice(0, 120) : model,
      priceIn,
      priceOut,
      ...(priceCachedIn !== undefined ? { priceCachedIn } : {}),
      ...(context !== undefined ? { contextTokens: context } : {}),
      ...(maxOut !== undefined ? { maxOutputTokens: maxOut } : {}),
    });
  }
  return out;
}
