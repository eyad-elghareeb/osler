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
import { MULTIPART_DEFAULT_PART_BYTES } from "@/lib/osler/upload-limits.generated";
import { getConfig } from "@/lib/osler/config";
import { activeWorkspaceSelection, cohortEchoMismatch, isInstanceDoorAdminPath, recordCohortEcho, withCohortSelection, withWorkspaceScope, workspaceCohortId, workspaceWriteRefusal } from "./cohort";

/** Fired when a response echoes a scope other than the workspace the
 *  request was bound to. The shell hard-fails on it: acting under a label
 *  the server did not apply is the one failure this panel must not have. */
export const ADMIN_SCOPE_MISMATCH_EVENT = "osler:admin-scope-mismatch";

/** The workspace this tab is bound to right now (shell state first, URL second). */
export function currentWorkspaceSelection(): string | null {
  return typeof window === "undefined" ? null : activeWorkspaceSelection(window.location.search);
}

/** Seam-bind an admin API path to the active workspace. Non-admin paths
 *  (account/AI-key endpoints) are not batch-scoped and pass through. Every
 *  direct fetch/XHR in the admin panel must route its URL through here —
 *  a bare `${base}/v1/admin/…` write would land pathless under the
 *  workspace label. */
export function scopedAdminPath(path: string, selection: string | null = currentWorkspaceSelection(), method: string = "GET"): string {
  if (!path.startsWith("/v1/admin/") && path !== "/v1/admin") return path;
  // General AI/System lives outside the batch workspace (super admin
  // only): those paths go through the pathless instance door, never
  // seam-bound — the Worker refuses them inside a named workspace.
  if (isInstanceDoorAdminPath(path, method)) return withCohortSelection(path, null, method);
  return withWorkspaceScope(withCohortSelection(path, selection, method), selection);
}

/** Refuse a workspace-less admin mutation before it leaves the tab.
 *  Every direct fetch/XHR path (assistant, asset PUT, multipart parts)
 *  must call this with the selection captured at send time — routing
 *  through `req` is not the only way a write leaves, and a bypass that
 *  only seam-binds would send the write pathless when no workspace is
 *  resolved yet. */
export function assertWorkspaceWrite(path: string, method: string, selection: string | null): void {
  if (workspaceWriteRefusal(path, method, selection)) {
    throw new AdminApiError(409, "workspace_required: choose a batch workspace before making changes");
  }
}

/** Hard-fail when a response echoes a scope other than the bound workspace. */
export function assertAdminScopeEcho(echo: string | null, selection: string | null = currentWorkspaceSelection(), path?: string, method: string = "GET"): void {
  if (!cohortEchoMismatch(echo, selection, path, method)) return;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(ADMIN_SCOPE_MISMATCH_EVENT, { detail: { echo, selection } }));
  }
  throw new AdminApiError(409, "Scope mismatch: the server answered for a different batch than the workspace");
}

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

export async function req<T>(path: string, method: string = "GET", body?: unknown, contentType?: string, boundSelection?: string | null): Promise<T> {
  // Captured at send time, before any await: the selection the request
  // is bound to is the one on screen when the caller acted, never
  // whatever a switch landed on while the response was in flight.
  // `boundSelection` pins a multi-request operation (multipart upload)
  // to the workspace it started in.
  const selection = boundSelection !== undefined
    ? boundSelection
    : typeof window === "undefined" ? null : activeWorkspaceSelection(window.location.search);
  const enabled = await cloudEnabled();
  if (!enabled) throw new AdminApiError(503, "Cloud features are disabled");

  // The key carries the cohort selection, not just the path.
  //
  // What it looked like when it did not: an admin on ?cohort=2026 opens the
  // content list, the request is in flight, they switch the control to 2027,
  // the list refetches with the same path - and joins the in-flight 2026
  // request. They get 2026's rows. There is no error and nothing looks stale:
  // the echo agrees with the rows it received, so the panel reports 2026
  // confidently while the selection says 2027. A cache key that silently
  // answers a different question than the one asked is worse than a miss.
  //
  // Do not simplify this back to `path`.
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

  // The workspace rides the path seam on EVERY admin request, writes
  // included: `?cohort=` only narrows a few reads, while /c/<batch>/ is
  // validated against the caller's grants and binds the scope the write
  // lands in. Without it a switched super admin's upload/publish/invite
  // would land in their home batch under the new batch's label.
  // Bootstrap exemption: identity + the cohort registry are how the
  // workspace is discovered, so they cannot be bound to it yet — binding
  // them would make a tampered ?cohort= lock a grant admin out of the
  // very read that lands them in their own batch. They carry no batch
  // data and no writes; every other admin request is seam-bound. (A
  // grant-only admin with no membership still needs the Worker to
  // resolve these two pathless from the grant — backend phase.)
  assertWorkspaceWrite(path, method, selection);
  const bootstrap = method === "GET" && (path === "/v1/admin/me" || path === "/v1/admin/cohorts");
  const requested = bootstrap ? path : scopedAdminPath(path, selection, method);
  const res = await fetch(`${base}${requested}`, init);
  // Every admin response carries this; record it before the status check so a
  // refused read also stops the panel showing the previous answer.
  // The page is recorded with the read: the label has to say whether THIS screen
  // asked, and the API path cannot answer that (/v1/admin/users is not
  // /admin/users). Read here because this is where the request is sent.
  const echo = res.headers.get("x-osler-cohort");
  recordCohortEcho(path, echo, typeof window === "undefined" ? null : window.location.pathname);
  const data = await res.json().catch(() => ({})) as T & { error?: string };
  // Echo hard-fail on error responses too: a refusal that answered for
  // another batch is still proof the label and the server disagree, and
  // surfacing only the refusal would let the screen keep acting under it.
  if (!bootstrap) assertAdminScopeEcho(echo, selection, path, method);
  if (!res.ok) throw new AdminApiError(res.status, data.error ?? "Request failed");
  return data;
}

/** Like `req`, but returns the raw response as a Blob (binary bodies). */
export async function reqBinary(path: string): Promise<Blob> {
  const selection = currentWorkspaceSelection();
  const enabled = await cloudEnabled();
  if (!enabled) throw new AdminApiError(503, "Cloud features are disabled");
  const base = await getApiBase();
  const session = readCloudSession();
  const headers: Record<string, string> = {};
  if (session?.token) headers["authorization"] = `Bearer ${session.token}`;
  const res = await fetch(`${base}${scopedAdminPath(path, selection)}`, { method: "GET", headers });
  assertAdminScopeEcho(res.headers.get("x-osler-cohort"), selection, path);
  if (!res.ok) {
    const data = await res.json().catch(() => ({})) as { error?: string };
    throw new AdminApiError(res.status, data.error ?? "Request failed");
  }
  return res.blob();
}

/** Part size for the multipart path, as the server asks for it.
 *
 *  Not a client decision: the Worker names the part size it wants and the floor
 *  and ceiling it will accept (cloudflare/worker/src/upload-multipart.ts), and
 *  the generated copy next door carries those numbers. This used to be the same
 *  8 MB written out again here, which is how the client came to know the part
 *  size but not the assembled ceiling above it. */
export const MULTIPART_PART_BYTES = MULTIPART_DEFAULT_PART_BYTES;
/** Below this size the single-request JSON path wins: one round trip, no part
 *  bookkeeping, no base64 expansion worth worrying about. Above it the old path
 *  cannot work at all — base64 inflates the body by a third and the server caps
 *  it at 30 MB, so ~22 MB was the hard ceiling and a 100 MB upload was
 *  impossible rather than merely slow.
 *
 *  Exported because callers decide whether to read a file into memory at all:
 *  above this line the bytes should stay in the File and go out as parts. */
export const MULTIPART_THRESHOLD_BYTES = 6 * 1024 * 1024;
/** Parts in flight at once. Enough to hide per-request latency without
 *  saturating a phone's uplink, where more concurrency just adds retries. */
export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const MULTIPART_CONCURRENCY = 3;
/** A dropped part on a long upload is usually a transient blip, not a bad file,
 *  so each part gets a couple of retries before the whole upload is failed. */
export const MULTIPART_PART_ATTEMPTS = 3;


/** PUT a binary body, reporting real upload progress and returning the parsed
 *  JSON response. `fetch` has no upload-progress API, and an 8 MB part on a slow
 *  link needs to report movement or the button looks hung for the whole part. */
export function putBinaryWithProgress<T>(
  url: string,
  blob: Blob,
  headers: Record<string, string>,
  onProgress?: (fraction: number) => void,
  selection: string | null = currentWorkspaceSelection(),
): Promise<T> {
  // The selection is captured at send time (the caller passes the one it
  // built the seam URL from); the echo is judged against that, never
  // against whatever workspace is current when the part lands. A part
  // with no workspace at all is refused here too — the multipart path
  // does not go through `req`, so this is its workspace_required gate.
  const seam = url.match(/\/c\/([^/]+)\/v1\/admin\//)?.[1] ?? null;
  const bound = selection ?? (seam ? decodeURIComponent(seam) : null);
  if (url.includes("/v1/admin/") && workspaceWriteRefusal("/v1/admin/content/upload-multipart/part", "PUT", bound)) {
    return Promise.reject(new AdminApiError(409, "workspace_required: choose a batch workspace before making changes"));
  }
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    if (onProgress && xhr.upload) {
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable && e.total > 0) onProgress(e.loaded / e.total);
      };
    }
    xhr.onload = () => {
      try { assertAdminScopeEcho(xhr.getResponseHeader("x-osler-cohort"), bound); }
      catch (err) { reject(err); return; }
      let data: T & { error?: string };
      try { data = JSON.parse(xhr.responseText || "{}") as T & { error?: string }; }
      catch { data = {} as T & { error?: string }; }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(new AdminApiError(xhr.status || 500, data.error ?? `Part upload failed (${xhr.status})`));
    };
    xhr.onerror = () => reject(new AdminApiError(500, "Part upload failed — network error"));
    xhr.onabort = () => reject(new AdminApiError(500, "Part upload cancelled"));
    // A stalled-not-dead connection (mobile radio stall — the common case on
    // the networks admins tether from) fires neither onerror nor onabort, so
    // without this the part hangs forever and the retry loop below never
    // engages: the exact wedged-at-N-of-13 hang the progress UI was built to
    // make visible. 90s comfortably exceeds an 8 MB part on a poor uplink.
    xhr.timeout = 90_000;
    xhr.ontimeout = () => reject(new AdminApiError(504, "Part upload timed out — connection stalled"));
    xhr.send(blob);
  });
}

/** Invoke a bounded worker run repeatedly until it reports `complete: true`,
 *  summing a progress field across runs. The free-plan subrequest cap means
 *  multi-hundred-key operations (folder delete/rename, orphan GC) can't finish
 *  in one invocation - the worker bounds each run and the caller re-invokes.
 *
 *  `remaining` and `complete` are returned rather than discarded. A run that
 *  hits `maxRuns` without the worker reporting completion has NOT finished:
 *  the keys are part-moved, and because the worker only regenerates the
 *  manifest on a completed run, the manifest is left stale too. Callers must
 *  report that instead of reporting a clean success. */
export async function loopBoundedRun<T>(
  run: () => Promise<T & { complete: boolean; remaining: number; manifestStale?: boolean; skippedLongKeys?: number }>,
  progress: (r: T & { complete: boolean; remaining: number; manifestStale?: boolean; skippedLongKeys?: number }) => number,
  maxRuns = 25
): Promise<{ total: number; runs: number; remaining: number; complete: boolean; manifestStale: boolean; skippedLongKeys: number }> {
  let total = 0;
  let runs = 0;
  let remaining = 0;
  let complete = false;
  let manifestStale = false;
  let skippedLongKeys = 0;
  // A run that makes no progress is not proof that no future run would. The
  // per-invocation budget is spent across BOTH keyspaces, so a run can exhaust
  // it on content-files and reach content-staging with nothing left - the next
  // run, with a fresh budget, then makes real progress. Two consecutive
  // no-progress runs is a reliable signal; one is not. Classified skips count
  // as progress here: a skipped key was examined and deliberately left, not
  // stuck — and for rename the source keys stay listed, so skip-only runs
  // would otherwise read as a stall forever.
  let stalled = 0;
  for (; runs < maxRuns; runs++) {
    const r = await run();
    total += progress(r);
    skippedLongKeys += r.skippedLongKeys ?? 0;
    remaining = r.remaining;
    if (r.manifestStale) manifestStale = true;
    if (r.complete) { complete = true; break; }
    if (progress(r) === 0 && (r.skippedLongKeys ?? 0) === 0) {
      if (++stalled >= 2) break;
    } else {
      stalled = 0;
    }
  }
  return { total, runs, remaining, complete, manifestStale, skippedLongKeys };
}

/**
 * Validate a workspace switch BEFORE the label changes: one read bound to
 * the target batch through the seam, so the Worker itself refuses a batch
 * the caller's grants do not cover (403 cohort_forbidden). The switcher
 * only moves the URL/label after this resolves; a failure leaves the
 * admin exactly where they were.
 */
export async function probeWorkspaceCohort<T>(cohort: string): Promise<T> {
  const target = workspaceCohortId(cohort);
  if (!target) throw new AdminApiError(400, "Not a batch workspace");
  const enabled = await cloudEnabled();
  if (!enabled) throw new AdminApiError(503, "Cloud features are disabled");
  const base = await getApiBase();
  const session = readCloudSession();
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (session?.token) headers["authorization"] = `Bearer ${session.token}`;
  const res = await fetch(`${base}/c/${encodeURIComponent(target)}/v1/admin/cohorts?cohort=${encodeURIComponent(target)}`, { headers });
  const data = await res.json().catch(() => ({})) as T & { error?: string };
  if (!res.ok) throw new AdminApiError(res.status, data.error ?? "Request failed");
  // The probe only proves the switch if the server echoed the TARGET batch.
  if (cohortEchoMismatch(res.headers.get("x-osler-cohort"), target)) {
    throw new AdminApiError(409, "Scope mismatch: the server answered for a different batch than the workspace");
  }
  return data;
}
