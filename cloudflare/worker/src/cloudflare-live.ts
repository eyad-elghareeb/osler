/**
 * Live Cloudflare reads that are not the quota cards: D1 row metering, Worker
 * errors, Turnstile outcomes and deployments.
 *
 * Every probe answers with a STATE as well as numbers. The panel has to be
 * able to say which of five different things happened - no token, a token
 * without that permission, a dataset this account's schema does not carry, a
 * request that timed out, or a Worker older than the field - and those used to
 * collapse into one grey "estimated" badge. A number drawn from a failed call
 * is worse than no number: D1 rows written is the counter that hard-fails
 * every query when it trips, so it must be right or say it is not live.
 *
 * States are codes, never sentences. This panel ships in English and Arabic,
 * so the words belong to the client, not to the Worker.
 *
 * Cost per clean fetch: 2 GraphQL queries (D1 rows, Worker errors), 1
 * Turnstile query, 2 REST GETs (Pages and Worker deployments). The Turnstile
 * schema probes run at most once an hour per isolate: that dataset is beta, so
 * its shape is discovered by introspection rather than assumed from docs, and
 * a mismatch is reported instead of rendered as zeros.
 */
import type { Env } from "./env";

export type CfSectionState =
  | "live"
  | "missing_token"
  | "bad_account"
  | "unauthorized"
  | "forbidden"
  | "timeout"
  | "http_error"
  | "schema"
  | "not_configured"
  | "empty";

/** A probe's verdict. `status` is the HTTP status when one came back, so the
 *  panel can show "403" next to "the token lacks this permission". */
export interface CfSection {
  state: CfSectionState;
  status: number | null;
}

export interface CfD1Rows extends CfSection {
  rowsRead: number | null;
  rowsWritten: number | null;
  readQueries: number | null;
  writeQueries: number | null;
}

export interface CfStatusRow {
  status: string;
  requests: number;
  errors: number;
}

export interface CfWorkerErrors extends CfSection {
  requests: number | null;
  errors: number | null;
  /** Worst-first, capped: the panel shows the top few and the rest as a count. */
  byStatus: CfStatusRow[];
}

export interface CfTurnstileRow {
  action: string;
  issued: number;
  solved: number;
}

export interface CfTurnstile extends CfSection {
  issued: number | null;
  solved: number | null;
  byAction: CfTurnstileRow[];
  /** Dimension names the introspection actually found. Empty when the probe
   *  could not read the schema, which is itself reportable. */
  dimensions: string[];
}

export interface CfDeployment {
  id: string;
  environment: string | null;
  stage: string | null;
  createdOn: string | null;
  commitHash: string | null;
  commitMessage: string | null;
  branch: string | null;
  url: string | null;
}

export interface CfDeployments extends CfSection {
  pages: CfDeployment | null;
  /** Pages and the Worker fail independently (each has its own permission),
   *  so each carries its own verdict; `state` is the worse of the two. */
  pagesState: CfSectionState;
  pagesProject: string | null;
  worker: CfDeployment | null;
  workerState: CfSectionState;
  workerScript: string | null;
}

export interface CfLiveSections {
  d1Rows: CfD1Rows;
  workerErrors: CfWorkerErrors;
  turnstile: CfTurnstile;
  deployments: CfDeployments;
}

const CF_GRAPHQL = "https://api.cloudflare.com/client/v4/graphql";
const CF_API = "https://api.cloudflare.com/client/v4";
const PROBE_TIMEOUT_MS = 8_000;
/** The beta schema is re-read at most this often per isolate. */
const SCHEMA_TTL_MS = 60 * 60 * 1000;
/** The whole section set is cached like the quota numbers it sits beside. */
const SECTIONS_TTL_MS = 5 * 60 * 1000;

export const CF_SECTIONS_NONE: CfLiveSections = {
  d1Rows: { state: "missing_token", status: null, rowsRead: null, rowsWritten: null, readQueries: null, writeQueries: null },
  workerErrors: { state: "missing_token", status: null, requests: null, errors: null, byStatus: [] },
  turnstile: { state: "missing_token", status: null, issued: null, solved: null, byAction: [], dimensions: [] },
  deployments: { state: "missing_token", status: null, pages: null, pagesState: "missing_token", pagesProject: null, worker: null, workerState: "missing_token", workerScript: null },
};

/** Same aliases the quota probe accepts, so one secret configures both. */
export function cfCreds(env: Env): { token: string; account: string; accountValid: boolean | null } {
  const token = (
    env.CF_ANALYTICS_TOKEN ??
    env.CLOUDFLARE_API_TOKEN ??
    env.CF_API_TOKEN ??
    env.CLOUDFLARE_ANALYTICS_TOKEN ??
    ""
  ).trim();
  const account = (env.CF_ACCOUNT_ID ?? env.CLOUDFLARE_ACCOUNT_ID ?? "").trim();
  const accountValid = account ? /^[0-9a-f]{32}$/i.test(account) : null;
  return { token, account, accountValid };
}

/** HTTP status → the state the panel names. 401 and 403 are different fixes,
 *  so they are different states; anything else is an HTTP error carrying its
 *  own status. */
export function cfSectionForStatus(status: number | null): CfSectionState {
  if (status === null) return "timeout";
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  return "http_error";
}

type CfCall<T> = { data: T | null; status: number | null; error: string | null };

async function cfFetch(url: string, token: string, init: RequestInit): Promise<CfCall<any>> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
      redirect: "manual",
      signal: ctrl.signal,
    });
    if (!res.ok) {
      console.warn(`[cf-live] HTTP ${res.status} for ${url.replace(token, "…")}`);
      return { data: null, status: res.status, error: `HTTP ${res.status}` };
    }
    const body = (await res.json()) as any;
    if (body && Array.isArray(body.errors) && body.errors.length > 0) {
      const message = body.errors.map((e: any) => e?.message).filter(Boolean).join("; ");
      console.warn("[cf-live] GraphQL errors:", message);
      // Partial data is kept; the error is reported alongside it so a
      // half-answered query cannot look like a clean one.
      return { data: body.data ?? null, status: res.status, error: message || "graphql error" };
    }
    return { data: body?.data ?? body ?? null, status: res.status, error: null };
  } catch (err: any) {
    const msg = err?.message || String(err);
    console.warn("[cf-live] fetch error:", msg);
    return { data: null, status: null, error: /abort|timeout/i.test(msg) ? "timeout" : `network: ${msg}` };
  } finally {
    clearTimeout(timer);
  }
}

function cfGraphql(token: string, query: string, variables: Record<string, unknown>): Promise<CfCall<any>> {
  return cfFetch(CF_GRAPHQL, token, { method: "POST", body: JSON.stringify({ query, variables }) });
}

function cfRestGet(token: string, path: string): Promise<CfCall<any>> {
  return cfFetch(`${CF_API}${path}`, token, { method: "GET" });
}

function num(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/* ── pure summarisers (tested without a network) ───────────────────────── */

/** Sum the D1 row counters across every database-day row. `null` when the
 *  payload is not the shape the dataset promises - the caller then reports a
 *  schema state rather than a zero. */
export function sumD1Rows(groups: unknown): { rowsRead: number; rowsWritten: number; readQueries: number; writeQueries: number } | null {
  if (!Array.isArray(groups)) return null;
  let rowsRead = 0, rowsWritten = 0, readQueries = 0, writeQueries = 0;
  let sawSum = false;
  for (const row of groups) {
    const sum = (row as any)?.sum;
    if (!sum || typeof sum !== "object") continue;
    sawSum = true;
    rowsRead += num(sum.rowsRead) ?? 0;
    rowsWritten += num(sum.rowsWritten) ?? 0;
    readQueries += num(sum.readQueries) ?? 0;
    writeQueries += num(sum.writeQueries) ?? 0;
  }
  // An empty array is a real zero (nothing has run yet today); a non-empty
  // array with no `sum` block is a schema mismatch.
  if (!sawSum && groups.length > 0) return null;
  return { rowsRead, rowsWritten, readQueries, writeQueries };
}

/** Total requests/errors and the worst status groups. Errors are counted from
 *  the same rows the request total comes from, so a rate can never be built
 *  from two different populations. */
export function summarizeWorkerErrors(groups: unknown): { requests: number; errors: number; byStatus: CfStatusRow[] } | null {
  if (!Array.isArray(groups)) return null;
  let requests = 0, errors = 0;
  const rows: CfStatusRow[] = [];
  let sawSum = false;
  for (const row of groups) {
    const sum = (row as any)?.sum;
    if (!sum || typeof sum !== "object") continue;
    sawSum = true;
    const r = num(sum.requests) ?? 0;
    const e = num(sum.errors) ?? 0;
    requests += r;
    errors += e;
    const status = String((row as any)?.dimensions?.status ?? "");
    if (status && (e > 0 || r > 0)) rows.push({ status, requests: r, errors: e });
  }
  if (!sawSum && groups.length > 0) return null;
  rows.sort((a, b) => b.errors - a.errors || b.requests - a.requests);
  return { requests, errors, byStatus: rows.slice(0, 6) };
}

/**
 * Turnstile rows → issued/solved.
 *
 * The dataset is beta and its dimension names are not guaranteed, so this
 * classifies on the LABEL it was given: a row whose label reads "solved" is a
 * solve, one that reads "issued" is an issue. Anything else is carried in
 * `byAction` untouched. When no row can be classified the caller reports a
 * schema state - the one outcome this must never do is guess, because a
 * fabricated 100% solve rate is indistinguishable from a healthy widget.
 */
export function summarizeTurnstile(groups: unknown): { issued: number; solved: number; byAction: CfTurnstileRow[]; classified: boolean } | null {
  if (!Array.isArray(groups)) return null;
  let issued = 0, solved = 0, classified = false;
  const byAction = new Map<string, CfTurnstileRow>();
  for (const row of groups) {
    const raw = row as any;
    const n = num(raw?.count) ?? num(raw?.sum?.count) ?? num(raw?.sum?.requests) ?? null;
    if (n === null) continue;
    const dims = raw?.dimensions ?? {};
    const label = String(dims.eventType ?? dims.outcome ?? dims.result ?? dims.action ?? "");
    const key = String(dims.action ?? dims.siteKey ?? label);
    const bucket = byAction.get(key) ?? { action: key, issued: 0, solved: 0 };
    if (/solv/i.test(label)) { solved += n; bucket.solved += n; classified = true; }
    else if (/issu/i.test(label)) { issued += n; bucket.issued += n; classified = true; }
    else { bucket.issued += n; }
    byAction.set(key, bucket);
  }
  return { issued, solved, byAction: [...byAction.values()].slice(0, 6), classified };
}

/** Newest deployment from a Pages deployments payload. Pages marks the live
 *  one with environment "production"; a preview-only project still gets its
 *  newest row so the panel can say what the last build was. */
export function pickPagesDeployment(result: unknown): CfDeployment | null {
  if (!Array.isArray(result) || result.length === 0) return null;
  const rows = result as any[];
  const prod = rows.find((r) => String(r?.environment ?? "") === "production");
  const row = prod ?? rows[0];
  const meta = row?.deployment_trigger?.metadata ?? {};
  const stage = row?.latest_stage?.name
    ? `${row.latest_stage.name}${row.latest_stage.status ? `: ${row.latest_stage.status}` : ""}`
    : null;
  return {
    id: String(row?.id ?? ""),
    environment: row?.environment ? String(row.environment) : null,
    stage,
    createdOn: row?.created_on ? String(row.created_on) : null,
    commitHash: meta.commit_hash ? String(meta.commit_hash) : null,
    commitMessage: meta.commit_message ? String(meta.commit_message) : null,
    branch: meta.branch ? String(meta.branch) : null,
    url: row?.url ? String(row.url) : null,
  };
}

/** Newest Worker deployment. The API returns newest first; a deployment's
 *  live share is the sum of its version percentages. */
export function pickWorkerDeployment(result: unknown): CfDeployment | null {
  if (!Array.isArray(result) || result.length === 0) return null;
  const row = result[0] as any;
  const versions: any[] = Array.isArray(row?.versions) ? row.versions : [];
  const pct = versions.reduce((acc, v) => acc + (num(v?.percentage) ?? 0), 0);
  return {
    id: String(row?.id ?? ""),
    environment: null,
    stage: versions.length ? `${Math.round(pct)}%` : null,
    createdOn: row?.created_on ? String(row.created_on) : null,
    commitHash: null,
    commitMessage: row?.source ? String(row.source) : null,
    branch: null,
    url: null,
  };
}

/**
 * Which fields the beta Turnstile dataset actually exposes. Pure so the
 * decision is testable: the query is built from this, not from a doc.
 *
 * `groupFields` are the group's own fields (`count`, `dimensions`, `sum`...);
 * `dimensionFields` are the names inside `dimensions`. A plan is usable only
 * when there is a count to add up AND a dimension to label it by - anything
 * less would produce a number with no meaning.
 */
export function turnstilePlan(
  groupFields: string[] | null,
  dimensionFields: string[] | null,
): { usable: boolean; hasCount: boolean; dimensions: string[] } {
  const fields = groupFields ?? [];
  const inner = dimensionFields ?? [];
  const hasCount = fields.includes("count");
  const dimensions = ["eventType", "outcome", "result", "action", "siteKey"].filter((d) => inner.includes(d));
  return { usable: hasCount && dimensions.length > 0, hasCount, dimensions };
}

/* ── probes ─────────────────────────────────────────────────────────────── */

let turnstileSchema: { at: number; fields: string[] | null; dimensions: string[] | null; present: boolean } | null = null;
let sectionsCache: { at: number; data: CfLiveSections } | null = null;

async function probeTurnstileSchema(token: string): Promise<{ present: boolean; fields: string[] | null; dimensions: string[] | null }> {
  const nowMs = Date.now();
  if (turnstileSchema && nowMs - turnstileSchema.at < SCHEMA_TTL_MS) {
    return { present: turnstileSchema.present, fields: turnstileSchema.fields, dimensions: turnstileSchema.dimensions };
  }
  const accountType = await cfGraphql(
    token,
    `query S { __type(name: "account") { fields { name type { name ofType { name } } } } }`,
    {},
  );
  const fields: any[] = accountType.data?.__type?.fields ?? [];
  const dataset = fields.find((f) => String(f?.name ?? "") === "turnstileAdaptiveGroups");
  if (!dataset) {
    turnstileSchema = { at: nowMs, present: false, fields: null, dimensions: null };
    return { present: false, fields: null, dimensions: null };
  }
  const typeName = String(dataset?.type?.name ?? dataset?.type?.ofType?.name ?? "");
  if (!typeName) {
    turnstileSchema = { at: nowMs, present: true, fields: null, dimensions: null };
    return { present: true, fields: null, dimensions: null };
  }
  // The group's own fields say whether there is a `count`; the fields INSIDE
  // `dimensions` say what a row can be labelled by. Both are discovered, so a
  // renamed dimension is a reported mismatch rather than a silent zero.
  const groupType = await cfGraphql(
    token,
    `query T($n: string!) { __type(name: $n) { fields { name type { fields { name } } } } }`,
    { n: typeName },
  );
  const groupFieldsRaw: any[] = groupType.data?.__type?.fields ?? [];
  const groupFields = groupFieldsRaw.map((f) => String(f?.name ?? ""));
  const dimField = groupFieldsRaw.find((f) => String(f?.name ?? "") === "dimensions");
  const dimensionFields = (dimField?.type?.fields ?? []).map((f: any) => String(f?.name ?? ""));
  const resolved = groupFields.length ? groupFields : null;
  turnstileSchema = { at: nowMs, present: true, fields: resolved, dimensions: dimensionFields.length ? dimensionFields : null };
  return { present: true, fields: resolved, dimensions: dimensionFields.length ? dimensionFields : null };
}

async function probeD1Rows(token: string, account: string, dayStartDate: string): Promise<CfD1Rows> {
  const res = await cfGraphql(
    token,
    `query D($a: string!, $s: Date, $e: Date){viewer{accounts(filter:{accountTag:$a}){d:d1AnalyticsAdaptiveGroups(limit:10000,filter:{date_geq:$s,date_leq:$e}){sum{rowsRead rowsWritten readQueries writeQueries}}}}}`,
    { a: account, s: dayStartDate, e: dayStartDate },
  );
  if (res.error || res.data === null) {
    return { state: cfSectionForStatus(res.status), status: res.status, rowsRead: null, rowsWritten: null, readQueries: null, writeQueries: null };
  }
  const groups = res.data?.viewer?.accounts?.[0]?.d;
  const summed = sumD1Rows(groups);
  if (!summed) {
    return { state: "schema", status: res.status, rowsRead: null, rowsWritten: null, readQueries: null, writeQueries: null };
  }
  return { state: "live", status: res.status, ...summed };
}

async function probeWorkerErrors(token: string, account: string, dayStartIso: string, nowIso: string): Promise<CfWorkerErrors> {
  const res = await cfGraphql(
    token,
    `query E($a: string!, $s: Time, $e: Time){viewer{accounts(filter:{accountTag:$a}){e:workersInvocationsAdaptive(limit:1000,filter:{datetime_geq:$s,datetime_leq:$e}){sum{requests errors} dimensions{status}}}}}`,
    { a: account, s: dayStartIso, e: nowIso },
  );
  if (res.error || res.data === null) {
    return { state: cfSectionForStatus(res.status), status: res.status, requests: null, errors: null, byStatus: [] };
  }
  const groups = res.data?.viewer?.accounts?.[0]?.e;
  const summed = summarizeWorkerErrors(groups);
  if (!summed) return { state: "schema", status: res.status, requests: null, errors: null, byStatus: [] };
  return { state: "live", status: res.status, ...summed };
}

async function probeTurnstile(token: string, account: string, dayStartIso: string, nowIso: string): Promise<CfTurnstile> {
  const schema = await probeTurnstileSchema(token);
  if (!schema.present) {
    // Not a failure the admin can fix with a scope: this account's schema has
    // no Turnstile dataset, which is a different sentence from "missing
    // permission" and must read as one.
    return { state: "schema", status: null, issued: null, solved: null, byAction: [], dimensions: [] };
  }
  const plan = turnstilePlan(schema.fields, schema.dimensions);
  if (!plan.usable) {
    return { state: "schema", status: null, issued: null, solved: null, byAction: [], dimensions: plan.dimensions };
  }
  const dims = plan.dimensions.filter((d) => d !== "siteKey").join(" ");
  const res = await cfGraphql(
    token,
    `query T($a: string!, $s: Time, $e: Time){viewer{accounts(filter:{accountTag:$a}){t:turnstileAdaptiveGroups(limit:1000,filter:{datetime_geq:$s,datetime_leq:$e}){count dimensions{${dims}}}}}}`,
    { a: account, s: dayStartIso, e: nowIso },
  );
  if (res.error || res.data === null) {
    return { state: cfSectionForStatus(res.status), status: res.status, issued: null, solved: null, byAction: [], dimensions: plan.dimensions };
  }
  const groups = res.data?.viewer?.accounts?.[0]?.t;
  const summed = summarizeTurnstile(groups);
  if (!summed) return { state: "schema", status: res.status, issued: null, solved: null, byAction: [], dimensions: plan.dimensions };
  if (!summed.classified && Array.isArray(groups) && groups.length > 0) {
    return { state: "schema", status: res.status, issued: null, solved: null, byAction: summed.byAction, dimensions: plan.dimensions };
  }
  return { state: "live", status: res.status, issued: summed.issued, solved: summed.solved, byAction: summed.byAction, dimensions: plan.dimensions };
}

/* ── deployments ────────────────────────────────────────────────────────── */

/** Pages project name: the explicit var first, else the subdomain of a
 *  `*.pages.dev` origin - on Cloudflare that subdomain IS the project name, so
 *  the common single-instance deploy needs no new setting. */
export function cfPagesProject(env: Env): string | null {
  const explicit = (env.CF_PAGES_PROJECT ?? "").trim();
  if (explicit) return explicit;
  const origin = (env.ALLOWED_ORIGIN ?? "").trim();
  if (!origin) return null;
  try {
    const host = new URL(origin).hostname.toLowerCase();
    const match = /^([a-z0-9][a-z0-9-]*)\.pages\.dev$/.exec(host);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

/** Worker script name: the explicit var, else the name wrangler.toml ships. */
export function cfWorkerScript(env: Env): string {
  return (env.CF_WORKER_SCRIPT ?? "").trim() || "osler-cloud";
}

async function probeDeployments(token: string, account: string, env: Env): Promise<CfDeployments> {
  const pagesProject = cfPagesProject(env);
  const workerScript = cfWorkerScript(env);
  const none: CfCall<any> = { data: null, status: null, error: null };
  const [pagesRes, workerRes] = await Promise.all([
    pagesProject
      ? cfRestGet(token, `/accounts/${account}/pages/projects/${encodeURIComponent(pagesProject)}/deployments?per_page=3`)
      : Promise.resolve(none),
    cfRestGet(token, `/accounts/${account}/workers/scripts/${encodeURIComponent(workerScript)}/deployments`),
  ]);

  const pages = pagesRes.data?.result ? pickPagesDeployment(pagesRes.data.result) : null;
  const worker = workerRes.data?.result ? pickWorkerDeployment(workerRes.data.result) : null;

  // Each half reports its own verdict: Pages and the Worker need different
  // token permissions, so "forbidden" on one and "live" on the other is the
  // normal case while the admin adds the scope.
  const pagesState: CfSectionState = !pagesProject
    ? "not_configured"
    : pagesRes.error || pagesRes.data === null
      ? cfSectionForStatus(pagesRes.status)
      : pages ? "live" : "empty";
  const workerState: CfSectionState = workerRes.error || workerRes.data === null
    ? cfSectionForStatus(workerRes.status)
    : worker ? "live" : "empty";

  const rank: Record<CfSectionState, number> = {
    live: 0, empty: 0, not_configured: 1,
    missing_token: 2, bad_account: 2,
    unauthorized: 3, forbidden: 3, timeout: 3, http_error: 3, schema: 3,
  };
  const state = rank[pagesState] >= rank[workerState] ? pagesState : workerState;
  return { state, status: pagesRes.status ?? workerRes.status ?? null, pages, pagesState, pagesProject, worker, workerState, workerScript };
}

/**
 * All four probes. Cached like the quota numbers they sit beside, and like
 * them only a clean result is cached: a failure is usually a permission the
 * admin is about to add, and caching the diagnostic would keep showing the
 * stale reason for five minutes after they fixed it.
 */
export async function fetchCfLiveSections(
  env: Env,
  windows: { dayStartIso: string; dayStartDate: string; nowIso: string },
): Promise<CfLiveSections> {
  const cached = sectionsCache;
  if (cached && Date.now() - cached.at < SECTIONS_TTL_MS) return cached.data;

  const { token, account, accountValid } = cfCreds(env);
  if (!token || !account || accountValid === false) {
    const state: CfSectionState = !token || !account ? "missing_token" : "bad_account";
    return {
      d1Rows: { ...CF_SECTIONS_NONE.d1Rows, state },
      workerErrors: { ...CF_SECTIONS_NONE.workerErrors, state },
      turnstile: { ...CF_SECTIONS_NONE.turnstile, state },
      deployments: { ...CF_SECTIONS_NONE.deployments, state, pagesState: state, workerState: state },
    };
  }

  const [d1Rows, workerErrors, turnstile, deployments] = await Promise.all([
    probeD1Rows(token, account, windows.dayStartDate),
    probeWorkerErrors(token, account, windows.dayStartIso, windows.nowIso),
    probeTurnstile(token, account, windows.dayStartIso, windows.nowIso),
    probeDeployments(token, account, env),
  ]);
  const data: CfLiveSections = { d1Rows, workerErrors, turnstile, deployments };
  const clean = [d1Rows.state, workerErrors.state, turnstile.state, deployments.state].every((s) => s === "live" || s === "empty");
  if (clean) sectionsCache = { at: Date.now(), data };
  return data;
}
