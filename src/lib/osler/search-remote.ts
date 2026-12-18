/**
 * Question search, from the client side.
 *
 * The app's own index holds titles, notes, settings and navigation — everything
 * small enough to ship to the device. Question text is not: every published
 * stem, its options and its explanation live in the Worker's D1 index, so a
 * question search is one request to `/v1/search`.
 *
 * The contract this module keeps is the one that matters here: a search that
 * did not happen is NEVER an empty list. Every way this can end is a distinct
 * value —
 *
 *   ok: true,  built: true   → the index was searched; `total: 0` means nothing matched
 *   ok: true,  built: false  → this instance has never built the index
 *   ok: false, reason: "failed"   → the request or the server failed
 *   ok: false, reason: "no-cloud" → there is no Worker at all (bundled instance)
 *
 * The panel renders each of those differently, because "we could not search" and
 * "your topic is not in this app" are different sentences to a student.
 */

import { contentRequestHeaders, ensureGuestCredential, resolveContentApiUrl } from "./guest-credential";
import type { SearchResult } from "./search";

export interface RemoteQuestionHit {
  kind: string;
  category: string;
  packUid: string;
  packTitle: string;
  itemId: string | null;
  itemIndex: number | null;
  title: string;
  snippet: string;
  score: number;
}

export type QuestionSearch =
  | {
      ok: true;
      items: SearchResult[];
      total: number;
      built: boolean;
      stale: boolean;
      indexedAt: number | null;
      corrected: string[];
    }
  | { ok: false; reason: "no-cloud" | "failed"; status?: number };

/** How long a search may hang before the panel says it failed. Short on
 *  purpose: the student is typing, and a slow answer is worth less than a
 *  truthful "couldn't search". */
const TIMEOUT_MS = 6000;

/** Clip a stem for the result row. The server already cut a snippet around the
 *  match, so this only bounds a pathological row. */
function clip(text: string, max: number): string {
  const clean = (text ?? "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max).trimEnd()}…` : clean;
}

function toResult(hit: RemoteQuestionHit): SearchResult {
  return {
    kind: "question",
    // Stable across rebuilds: a pack uid and the question's own id.
    id: `question:${hit.packUid}:${hit.itemId ?? hit.title.slice(0, 24)}`,
    // The row shows the matching text, not the pack: the student is choosing
    // between questions, and the pack is the subtitle.
    title: clip(hit.snippet || hit.title, 160),
    subtitle: hit.packTitle,
    payload: { type: "question", packUid: hit.packUid, itemId: hit.itemId, itemIndex: hit.itemIndex },
    // Kept for the panel's own filtering; the server already ranked.
    _haystack: `${hit.title} ${hit.packTitle}`.toLowerCase(),
  };
}

async function requestOnce(url: string, signal: AbortSignal): Promise<Response> {
  return fetch(url, { method: "GET", headers: contentRequestHeaders(), cache: "no-store", signal });
}

/**
 * Ask the Worker for question hits.
 *
 * `query` is the raw text the student typed; the Worker folds it with the same
 * function this app uses for its own index, so both halves of search agree on
 * what `ألم` means.
 */
export async function searchQuestions(
  query: string,
  opts?: { limit?: number; signal?: AbortSignal },
): Promise<QuestionSearch> {
  const trimmed = (query ?? "").trim();
  const baseUrl = resolveContentApiUrl();
  if (!baseUrl) return { ok: false, reason: "no-cloud" };
  if (!trimmed) {
    return { ok: true, items: [], total: 0, built: true, stale: false, indexedAt: null, corrected: [] };
  }
  if (typeof fetch === "undefined") return { ok: false, reason: "no-cloud" };

  const limit = Math.min(30, Math.max(1, opts?.limit ?? 20));
  const url = `${baseUrl.replace(/\/$/, "")}/v1/search?q=${encodeURIComponent(trimmed)}&limit=${limit}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  // A caller-supplied signal (a newer keystroke) cancels this one too.
  const onAbort = () => controller.abort();
  opts?.signal?.addEventListener("abort", onAbort);

  try {
    let res = await requestOnce(url, controller.signal);
    if (res.status === 401) {
      // The guest credential expired mid-session. Re-mint once and retry: a
      // 401 here is a stale credential, not a refused search.
      await ensureGuestCredential(true);
      res = await requestOnce(url, controller.signal);
    }
    if (!res.ok) return { ok: false, reason: "failed", status: res.status };
    const body = (await res.json()) as {
      items?: unknown;
      total?: unknown;
      built?: unknown;
      stale?: unknown;
      indexedAt?: unknown;
      corrected?: unknown;
    };
    if (!body || !Array.isArray(body.items)) return { ok: false, reason: "failed", status: res.status };
    const items = (body.items as RemoteQuestionHit[]).map(toResult);
    return {
      ok: true,
      items,
      total: Number(body.total) || items.length,
      // Anything other than an explicit true is treated as "not built": the
      // panel's worse mistake is claiming there is no such question.
      built: body.built === true,
      stale: body.stale === true,
      indexedAt: typeof body.indexedAt === "number" ? body.indexedAt : null,
      corrected: Array.isArray(body.corrected) ? body.corrected.map(String) : [],
    };
  } catch {
    // Abort, timeout, offline, DNS, a body that is not JSON: all the same
    // answer to the caller, and none of them is "no results".
    return { ok: false, reason: "failed" };
  } finally {
    clearTimeout(timer);
    opts?.signal?.removeEventListener("abort", onAbort);
  }
}
