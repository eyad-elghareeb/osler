"use client";

/**
 * The one way the admin panel talks to the Worker.
 *
 * Everything that must exist exactly once lives here: the error class callers
 * switch on, the base URL, and the in-flight GET dedupe. Two copies of any of
 * them fail silently - two error classes break every `instanceof` check and
 * degrade each message to the generic text, two dedupe maps stop sharing
 * requests (more traffic, same answers), and nothing reports either.
 *
 * `npm run test:admin-api-singletons` pins that: one declaration each, and
 * consumers importing them rather than holding a copy.
 */
import { readCloudSession, cloudEnabled } from "@/lib/osler/cloud";
import { getConfig } from "@/lib/osler/config";
import { cohortSelectionFromSearch, recordCohortEcho, withCohortSelection } from "./cohort";

/** In-flight GET dedupe: concurrent identical reads share one fetch so a
 *  re-mount storm (analytics sections, studio trees) never hits D1 twice for
 *  the same URL. Mutations and bodied requests bypass it. The key carries the
 *  cohort selection - see `req`. */
const inflightGets = new Map<string, Promise<unknown>>();

export class AdminApiError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "AdminApiError";
  }
}

export async function getApiBase(): Promise<string> {
  if (typeof process !== "undefined" && process.env.NEXT_PUBLIC_CLOUD_API_URL) {
    return process.env.NEXT_PUBLIC_CLOUD_API_URL.replace(/\/$/, "");
  }
  try {
    const config = getConfig();
    const url = config.cloud?.apiUrl;
    if (url) return url.replace(/\/$/, "");
  } catch {}
  throw new AdminApiError(503, "Cloud backend is not configured");
}

export async function req<T>(path: string, method: string = "GET", body?: unknown, contentType?: string): Promise<T> {
  const enabled = await cloudEnabled();
  if (!enabled) throw new AdminApiError(503, "Cloud features are disabled");

  // The key carries the cohort selection, not just the path: the selection is
  // applied on the way out, so a request for one cohort must not join an
  // in-flight request for another - it would receive the other cohort's rows
  // with no error, and the echo would agree with the rows rather than with the
  // selection the panel is showing.
  const selection = typeof window === "undefined" ? null : cohortSelectionFromSearch(window.location.search);
  if (method === "GET" && body === undefined) {
    const key = `${path}|${selection ?? ""}`;
    const pending = inflightGets.get(key);
    if (pending) return pending as Promise<T>;
    const run = reqInner<T>(path, method, body, contentType, selection).finally(() => {
      if (inflightGets.get(key) === run) inflightGets.delete(key);
    });
    inflightGets.set(key, run);
    return run;
  }
  return reqInner<T>(path, method, body, contentType, selection);
}

async function reqInner<T>(path: string, method: string = "GET", body?: unknown, contentType?: string, selection: string | null = null): Promise<T> {
  const base = await getApiBase();
  const session = readCloudSession();
  const headers: Record<string, string> = { "content-type": contentType ?? "application/json" };
  if (session?.token) headers["authorization"] = `Bearer ${session.token}`;

  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }

  const requested = withCohortSelection(path, selection);
  const res = await fetch(`${base}${requested}`, init);
  // Every admin response carries this; record it before the status check so a
  // refused read also stops the panel showing the previous answer.
  recordCohortEcho(path, res.headers.get("x-osler-cohort"));
  const data = await res.json().catch(() => ({})) as T & { error?: string };
  if (!res.ok) throw new AdminApiError(res.status, data.error ?? "Request failed");
  return data;
}

/** Like `req`, but returns the raw response as a Blob (binary bodies). */
export async function reqBinary(path: string): Promise<Blob> {
  const enabled = await cloudEnabled();
  if (!enabled) throw new AdminApiError(503, "Cloud features are disabled");
  const base = await getApiBase();
  const session = readCloudSession();
  const headers: Record<string, string> = {};
  if (session?.token) headers["authorization"] = `Bearer ${session.token}`;
  const res = await fetch(`${base}${path}`, { method: "GET", headers });
  if (!res.ok) {
    const data = await res.json().catch(() => ({})) as { error?: string };
    throw new AdminApiError(res.status, data.error ?? "Request failed");
  }
  return res.blob();
}

