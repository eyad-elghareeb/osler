/**
 * Support: tickets and threads.
 *
 * Split out of `index.ts` first because it is the seam with the least to say to
 * the rest of the file: the ticket helpers talk to D1 and to `support-threads`,
 * and nothing here reaches into content, sync or the admin router. That also
 * makes it the cheapest place to prove the pattern the later seams follow, a
 * module that imports only from the layers below it and never from `index.ts`.
 *
 * If this seam were fake — the functions still living in `index.ts` with a
 * re-export in front of them — `npm run test:support-threads` would stay green
 * and nothing would notice. What catches it is the import direction: no module
 * may import `index.ts`, and `index.ts` must not re-export these names.
 */
import type { Env, Logger, Session } from "./env";
import { bodyFallback, BodyRefusalError, json, readJsonBody } from "./http";
import { b64url, now, parseIntParam, sha256, timingSafeEqual } from "./core";
import { sha1Hex } from "./publish-guard";
import { asTicketSource } from "./support-ticket-sources";
import { notifyAdmins } from "./admin-push";
import { supportThreadsWithMessages } from "./support-threads";
import { deletionGuardSql, insertUnlessDeleting } from "./mcp/auth";
import {
  SUPPORT_BODY_MAX_BYTES,
  SUPPORT_FILING_BODY_MAX_BYTES,
  SUPPORT_ID_MAX_LENGTH,
  plausibleSupportToken,
  supportBodyTokenEntries,
} from "./support-token-caps";

const TICKET_CATEGORIES = new Set(["bug", "content", "feature", "other"]);
export const TICKET_STATUSES = new Set(["open", "in_progress", "resolved"]);
/** Hard cap on the ticket request body, shared with the scope seam's clone
 *  read (support-token-caps.ts): a filing the route would take must not lose
 *  its scope on the way in, and vice versa. Enforced on the ACTUAL bytes
 *  read (see requestBodyText), not just the Content-Length header, so
 *  chunked bodies with no declared length can't slip through to the 1MB
 *  default. */
const TICKET_BODY_MAX_BYTES = SUPPORT_FILING_BODY_MAX_BYTES;

export function mapTicketRow(r: any) {
  let context: unknown = null;
  try { context = r.context ? JSON.parse(r.context) : null; } catch { context = null; }
  const status = (TICKET_STATUSES as ReadonlySet<string>).has(String(r.status)) ? r.status : "open";
  return {
    id: r.id,
    // The human-facing number, and the only thing worth quoting in a reply.
    // Null on a database that predates the counter (migration 0043).
    ticketNo: typeof r.ticket_no === "number" ? r.ticket_no : null,
    threadId: r.thread_id ?? (context && typeof context === "object" ? (context as { threadId?: string }).threadId : undefined) ?? r.id,
    version: Number.isFinite(r.version) ? r.version : 1,
    userId: r.user_id ?? null,
    username: r.username ?? null,
    source: r.source,
    category: r.category,
    subject: r.subject,
    message: r.message,
    context,
    status,
    reply: r.reply ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    resolvedAt: r.resolved_at ?? null,
    deletedAt: r.deleted_at ?? null,
    // Joined account info (admin list only — undefined when not joined).
    userInfo: r.acct_username === undefined ? undefined : r.user_id ? {
      displayName: r.acct_display_name ?? null,
      username: r.acct_username ?? null,
      email: r.acct_email ?? null,
      role: r.acct_role ?? null,
      createdAt: r.acct_created_at ?? null,
    } : null,
  };
}

interface SupportThreadRow {
  id: string;
  /** The human-facing ticket number (migration 0043); null before it. */
  ticketNo: number | null;
  userId: string | null;
  source: string;
  category: string;
  subject: string;
  status: string;
  version: number;
  createdAt: number;
  updatedAt: number;
  resolvedAt: number | null;
  context: unknown;
}

function mapSupportThreadRow(r: any): SupportThreadRow {
  let context: unknown = null;
  try { context = r.context ? JSON.parse(r.context) : null; } catch { context = null; }
  const status = (TICKET_STATUSES as ReadonlySet<string>).has(String(r.status)) ? r.status : "open";
  return {
    id: r.id,
    ticketNo: typeof r.ticket_no === "number" ? r.ticket_no : null,
    userId: r.user_id ?? null,
    source: r.source,
    category: r.category,
    subject: r.subject,
    status,
    version: Number.isFinite(r.version) ? r.version : 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    resolvedAt: r.resolved_at ?? null,
    context,
  };
}

function mapSupportMessageRow(r: any) {
  return {
    id: r.id,
    threadId: r.thread_id,
    authorType: r.author_type === "admin" ? "admin" : "user",
    authorId: r.author_id ?? null,
    message: r.message,
    createdAt: r.created_at,
    deletedAt: r.deleted_at ?? null,
  };
}

/** Which thread a filed ticket lands in.
 *
 *  A follow-up names the thread it belongs to, and that id decides where the
 *  message row is written — so the id is a LINK, never a write grant. When the
 *  caller cannot already read the named thread (it is not theirs and they hold
 *  no access token for it), the ticket starts its own thread instead of
 *  appending to a stranger's conversation, which the admin would otherwise read
 *  as that student's own words. */
export function ticketThreadIdFor(input: {
  ticketId: string;
  requestedThreadId: string | null;
  callerCanReadThread: boolean;
}): string {
  const { ticketId, requestedThreadId, callerCanReadThread } = input;
  if (!requestedThreadId || requestedThreadId === ticketId) return ticketId;
  return callerCanReadThread ? requestedThreadId : ticketId;
}

async function supportThreadAccess(env: Env, threadId: string, session: Session | null, accessToken?: string): Promise<any | null> {
  const row = await env.DB.prepare("SELECT * FROM support_threads WHERE id = ? AND deleted_at IS NULL").bind(threadId).first<any>();
  if (!row) return null;
  if (session && row.user_id === session.user.id) return row;
  // The plausibility window is the seam's (support-token-caps.ts): a token
  // the seam would not classify must not be honoured here unscoped.
  if (plausibleSupportToken(accessToken) && typeof row.access_token_hash === "string") {
    const candidate = await sha256(accessToken);
    if (timingSafeEqual(candidate, row.access_token_hash)) return row;
  }
  return null;
}

export async function handleSupportThreadUpdate(env: Env, threadId: string, status: string, reply: string | null, t: number, expectedVersion?: number): Promise<boolean> {
  const versionClause = expectedVersion == null ? "" : " AND COALESCE(version, 1) = ?";
  const values: unknown[] = [status, t, status === "resolved" ? t : null, threadId];
  if (expectedVersion != null) values.push(expectedVersion);
  const result = await env.DB.prepare(
    `UPDATE support_threads SET status = ?, version = COALESCE(version, 0) + 1, updated_at = ?, resolved_at = ? WHERE id = ? AND deleted_at IS NULL${versionClause}`
  ).bind(...values).run();
  const changed = (result.meta?.changes ?? 0) > 0;
  if (!changed) return false;
  if (reply) {
    // Content-derived id (not timestamp-derived): a client retrying the same
    // PATCH lands on the same id, so INSERT OR IGNORE dedupes it instead of
    // writing a duplicate admin message into the thread.
    const text = reply.slice(0, 2000);
    await env.DB.prepare(
      "INSERT OR IGNORE INTO support_messages (id, thread_id, author_type, author_id, message, created_at) VALUES (?, ?, 'admin', NULL, ?, ?)"
    ).bind(threadId + ":admin:" + await sha1Hex(threadId + "\u0000" + text), threadId, text, t).run();
  }
  return true;
}

export async function handleSupportThreadsList(request: Request, env: Env, session: Session | null, origin: string, log: Logger): Promise<Response> {
  const url = new URL(request.url);
  // A present-but-unusable limit refuses: clampInt read limit=garbage
  // as 20 and limit=9999 as 50, answering ok with a different window
  // than the one asked for. Absent keeps 20.
  const limitParam = parseIntParam(url.searchParams.get("limit"), 1, 50);
  if (limitParam === null) return json({ error: "limit must be an integer from 1 to 50" }, 400, origin, log);
  const limit = limitParam ?? 20;
  // No cursor is the FIRST page, not a cursor at the epoch: defaulting a
  // missing cursor to "0" filtered `updated_at < 0`, so a signed-in
  // student's first page was always empty and cross-device history never
  // loaded through this route. A present cursor must be the
  // `<updated_at>:<id>` this route minted — garbage (blank included) is refused rather
  // than answered with that same empty page or the first page again.
  const rawCursor = url.searchParams.get("cursor");
  let cursor: { at: number; id: string } | null = null;
  if (rawCursor !== null) {
    const sep = rawCursor.indexOf(":");
    // Canonical digits only: Number() read a 1e12/0x10 stamp as a
    // cursor this route never minted.
    const stamp = sep > 0 ? rawCursor.slice(0, sep) : "";
    const at = /^(0|[1-9]\d*)$/.test(stamp) ? Number(stamp) : NaN;
    const id = sep > 0 ? rawCursor.slice(sep + 1) : "";
    if (!Number.isSafeInteger(at) || at <= 0 || !id) {
      return json({ error: "Invalid cursor" }, 400, origin, log);
    }
    cursor = { at, id };
  }
  if (session) {
    const rows = await env.DB.prepare(
      cursor
        ? "SELECT * FROM support_threads WHERE user_id = ? AND deleted_at IS NULL AND (updated_at < ? OR (updated_at = ? AND id < ?)) ORDER BY updated_at DESC, id DESC LIMIT ?"
        : "SELECT * FROM support_threads WHERE user_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC, id DESC LIMIT ?"
    ).bind(...(cursor ? [session.user.id, cursor.at, cursor.at, cursor.id, limit + 1] : [session.user.id, limit + 1])).all();
    const fetched = rows.results || [];
    const page = fetched.slice(0, limit);
    const messages = page.length
      ? await env.DB.prepare(
        `SELECT * FROM support_messages WHERE thread_id IN (${page.map(() => "?").join(",")}) AND deleted_at IS NULL ORDER BY created_at ASC, id ASC`
      ).bind(...page.map((row: any) => row.id)).all()
      : { results: [] as any[] };
    // The limit+1 probe decides: an exactly-full final page mints no
    // cursor, so the client never spends a request on an empty page.
    return json({ threads: supportThreadsWithMessages(page.map((row: any) => mapSupportThreadRow(row)), (messages.results || []) as any[], mapSupportMessageRow), nextCursor: fetched.length > limit ? `${page[page.length - 1].updated_at}:${page[page.length - 1].id}` : null }, 200, origin, log);
  }
  // The guest read: same byte cap, same capped entry set the seam verified
  // (support-token-caps.ts). Entries past the cap are not answered for —
  // honouring one here would answer a credential the seam never scoped.
  const body = await readJsonBody(request, SUPPORT_BODY_MAX_BYTES).catch(bodyFallback(null));
  const entries = supportBodyTokenEntries(body?.accessTokens);
  const accessTokens = Object.fromEntries(entries);
  const ids = entries.map(([id]) => id);
  if (!ids.length) return json({ threads: [], nextCursor: null }, 200, origin, log);
  const placeholders = ids.map(() => "?").join(",");
  const rows = await env.DB.prepare(`SELECT * FROM support_threads WHERE id IN (${placeholders}) AND deleted_at IS NULL`).bind(...ids).all();
  const allowed = (rows.results || []) as any[];
  const verified: any[] = [];
  for (const row of allowed) {
    const token = accessTokens[row.id];
    if (typeof token !== "string") continue;
    const candidate = await sha256(token);
    if (timingSafeEqual(candidate, String(row.access_token_hash ?? ""))) verified.push(row);
  }
  // Only now fetch messages, and only for the threads whose token verified —
  // a guest's list response carries the same shape as a signed-in user's, which
  // is what support.ts reads `messages` off. Returning them empty here silently
  // overwrote each cached ticket's root message and latest admin reply with
  // "" / null on every sync.
  const verifiedIds = verified.map((row: any) => row.id);
  const verifiedMessages = verifiedIds.length
    ? await env.DB.prepare(
      `SELECT * FROM support_messages WHERE thread_id IN (${verifiedIds.map(() => "?").join(",")}) AND deleted_at IS NULL ORDER BY created_at ASC, id ASC`
    ).bind(...verifiedIds).all()
    : { results: [] as any[] };
  return json({ threads: supportThreadsWithMessages(verified.map((row: any) => mapSupportThreadRow(row)), (verifiedMessages.results || []) as any[], mapSupportMessageRow), nextCursor: null }, 200, origin, log);
}

export async function handleSupportThreadGet(request: Request, env: Env, session: Session | null, threadId: string, accessToken: string | undefined, origin: string, log: Logger): Promise<Response> {
  const thread = await supportThreadAccess(env, threadId, session, accessToken);
  if (!thread) return json({ error: "Support thread not found" }, 404, origin, log);
  const messages = await env.DB.prepare(
    "SELECT * FROM support_messages WHERE thread_id = ? AND deleted_at IS NULL ORDER BY created_at ASC, id ASC"
  ).bind(threadId).all();
  return json({ thread: mapSupportThreadRow(thread), messages: (messages.results || []).map(mapSupportMessageRow) }, 200, origin, log);
}

/**
 * Take the next ticket number.
 *
 * One atomic statement: `UPDATE ... RETURNING` is serialised by D1, so two
 * filings at the same instant cannot take the same number the way
 * `MAX(ticket_no) + 1` would. Returns null on a database that predates the
 * counter - the ticket still files, it just has no number yet, and the caller
 * is told so instead of being handed a number that means nothing.
 */
export async function allocateTicketNumber(db: D1Database): Promise<number | null> {
  try {
    // One statement, not seed-then-increment: the insert arm seeds one
    // past the highest numbered ticket (so RETURNING next - 1 hands
    // out that number), the conflict arm increments the standing
    // counter. Either way the allocation is atomic.
    const row = await db
      .prepare(
        `INSERT INTO counters (name, next)
         VALUES ('ticket', COALESCE((SELECT MAX(ticket_no) + 2 FROM support_tickets), 2))
         ON CONFLICT(name) DO UPDATE SET next = next + 1
         RETURNING next - 1 AS n`,
      )
      .first<{ n: number }>();
    const n = Number(row?.n);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

export interface SupportTicketCreateInput {
  id: string;
  category: string;
  source: string;
  subject: string;
  message: string;
  /** Serialised context, or null. Always valid JSON within the cap. */
  context: string | null;
  requestedThreadId: string | null;
  threadAccessToken?: string;
  accessToken?: string;
}

/**
 * A filing as the client sends it, refused rather than repaired.
 *
 * The route used to slice subject/message at their caps (a report
 * cut mid-sentence filed answering ok), slice the serialised
 * context at 16,000 chars (storing JSON no reader can parse, so the
 * question the admin needed vanished), drop a non-object context, an
 * over-long threadId (the follow-up filed as a new thread) and a
 * malformed access token (a guest's receipt token silently replaced
 * or a signed-in filing losing the token it named). The real client
 * already caps subject/message/context on the device and mints
 * well-formed ids/tokens, so refusing present-but-invalid here
 * changes no legitimate filing. Absent/null context and tokens keep
 * meaning "none".
 */
export function parseSupportTicketCreate(body: unknown): { ok: true; value: SupportTicketCreateInput } | { ok: false } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false };
  const r = body as Record<string, unknown>;
  const id = typeof r.id === "string" && r.id.length > 0 && r.id.length <= SUPPORT_ID_MAX_LENGTH && !/[\x00-\x1f\x7f]/.test(r.id) ? r.id : null;
  const category = typeof r.category === "string" && TICKET_CATEGORIES.has(r.category) ? r.category : null;
  const source = asTicketSource(r.source);
  const subject = typeof r.subject === "string" ? r.subject.trim() : "";
  const message = typeof r.message === "string" ? r.message.trim() : "";
  if (!id || !category || !source || !subject || subject.length > 200 || !message || message.length > 5000) return { ok: false };
  let context: string | null = null;
  let requestedThreadId: string | null = null;
  if (r.context !== undefined && r.context !== null) {
    if (typeof r.context !== "object" || Array.isArray(r.context)) return { ok: false };
    // QBank reports attach the full question (stem + choices +
    // explanation), which can reach a few KB of text — cap
    // generously but bounded, and refuse past it instead of storing
    // a truncated, unparseable prefix.
    try { context = JSON.stringify(r.context); } catch { return { ok: false }; }
    if (!context || context.length > 16_000) return { ok: false };
    const threadId = (r.context as Record<string, unknown>).threadId;
    if (threadId !== undefined && threadId !== null) {
      if (typeof threadId !== "string" || !threadId || threadId.length > SUPPORT_ID_MAX_LENGTH || /[\x00-\x1f\x7f]/.test(threadId)) return { ok: false };
      requestedThreadId = threadId;
    }
  }
  const token = (value: unknown): string | undefined | null =>
    value === undefined || value === null
      ? undefined
      : typeof value === "string" && value.length >= 32 && value.length <= 256
        ? value
        : null;
  const threadAccessToken = token(r.threadAccessToken);
  const accessToken = token(r.accessToken);
  if (threadAccessToken === null || accessToken === null) return { ok: false };
  return {
    ok: true,
    value: { id, category, source, subject, message, context, requestedThreadId, threadAccessToken, accessToken },
  };
}

export async function handleSupportTicketCreate(request: Request, env: Env, session: Session | null, origin: string, log: Logger, waitUntil?: (work: Promise<unknown>) => void): Promise<Response> {
  let body: any;
  try {
    body = await readJsonBody(request, TICKET_BODY_MAX_BYTES);
  } catch (error: any) {
    if (error instanceof BodyRefusalError) return json({ error: error.message }, error.status, origin, log);
    return json(
      { error: "Invalid request" },
      400,
      origin,
      log,
    );
  }
  const parsed = parseSupportTicketCreate(body);
  if (!parsed.ok) return json({ error: "Invalid ticket payload" }, 400, origin, log);
  const { id: tid, category, source, subject, message, requestedThreadId, threadAccessToken } = parsed.value;
  let context = parsed.value.context;
  const t = now();
  // A follow-up names its thread; see ticketThreadIdFor. The token is the one
  // the guest already holds for that thread (signed-in callers need none).
  const callerCanReadThread = requestedThreadId == null || requestedThreadId === tid
    ? true
    : (await supportThreadAccess(env, requestedThreadId, session, threadAccessToken)) != null;
  let threadId = ticketThreadIdFor({ ticketId: tid, requestedThreadId, callerCanReadThread });
  const accessToken = parsed.value.accessToken ?? (session ? null : b64url(crypto.getRandomValues(new Uint8Array(32))));
  // Joining an existing thread is a follow-up: it reopens the thread
  // below. A named thread the caller could read is one; so is the
  // ticket's own id when a thread already stands under it AND the
  // caller can read that thread. The own-id case needs the check the
  // named case gets: ticket ids are client-chosen, so a fresh ticket
  // carrying a stranger's thread id as its own would otherwise append
  // its message into their conversation. A collision the caller
  // cannot read files in a fresh thread instead — the report lands,
  // the stranger's thread is untouched.
  let joiningExistingThread = requestedThreadId != null && requestedThreadId !== tid && callerCanReadThread;
  if (!joiningExistingThread) {
    const existingThread = await env.DB
      .prepare("SELECT user_id, access_token_hash, deleted_at FROM support_threads WHERE id = ?")
      .bind(threadId)
      .first<any>()
      .catch(() => null);
    if (existingThread) {
      let readable = existingThread.deleted_at == null && session != null && existingThread.user_id === session.user.id;
      if (!readable && existingThread.deleted_at == null && typeof existingThread.access_token_hash === "string") {
        for (const candidate of [threadAccessToken, accessToken]) {
          if (candidate && plausibleSupportToken(candidate) && timingSafeEqual(await sha256(candidate), existingThread.access_token_hash)) {
            readable = true;
            break;
          }
        }
      }
      if (readable) joiningExistingThread = true;
      else threadId = crypto.randomUUID();
    }
  }
  const accessTokenHash = accessToken ? await sha256(accessToken) : null;
  let ticketId = tid;
  let ticketNo = await allocateTicketNumber(env.DB);
  try {
    // Built with or without the column rather than failing on a database that
    // has not taken migration 0043 yet: filing a report must never depend on
    // the rollout order.
    const columns = "id, thread_id, user_id, username, source, category, subject, message, context, status, version, access_token_hash, created_at, updated_at";
    const values = "?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 1, ?, ?, ?";
    // A UNIQUE failure is not automatically "a retry that already landed".
    // The id is client-chosen and the number comes from a counter a restore
    // can leave behind the table, so the colliding row may be a stranger's:
    // answering ok with its number marked the receipt synced while the
    // message was never filed. Only a collision with the caller's own row
    // carrying the same words is the idempotent retry; anything else
    // refiles — under a fresh id for an id collision, under a fresh (then
    // no) number for a number collision — so the report always lands.
    let numberCollisions = 0;
    for (let attempt = 0; ; attempt += 1) {
      try {
        // A signed-in filing is deletion-guarded like a credential mint: the
        // ticket carries an access token and the student's words, and a
        // filing that lands after the deletion sweep would resurrect both
        // for a deleted account. Guests have no account to delete.
        const filed = await insertUnlessDeleting((guard) => {
          const guarded = guard && session != null;
          return env.DB.prepare(
            `INSERT INTO support_tickets (${columns}${ticketNo == null ? "" : ", ticket_no"}) SELECT ${values}${ticketNo == null ? "" : ", ?"} WHERE 1 = 1${guarded ? deletionGuardSql("?") : ""}`,
          ).bind(
            ticketId, threadId, session?.user.id ?? null, session ? String(session.user.display_name || session.user.username || "").slice(0, 80) : null, source, category, subject, message, context, accessTokenHash, t, t,
            ...(ticketNo == null ? [] : [ticketNo]),
            ...(guarded ? [session!.user.id] : []),
          ).run();
        });
        if (!filed) return json({ error: "Could not file the ticket" }, 500, origin, log);
        break;
      } catch (error: any) {
        const msg = String(error?.message || "");
        if (attempt >= 5) throw error;
        if (ticketNo != null && /ticket_no/.test(msg) && !/UNIQUE/i.test(msg)) {
          // A database that has the counter but not migration 0043's
          // column: file without a number rather than not at all.
          ticketNo = null;
          continue;
        }
        if (!/UNIQUE/i.test(msg)) throw error;
        const existing = await env.DB.prepare("SELECT thread_id, user_id, message, access_token_hash, ticket_no FROM support_tickets WHERE id = ?")
          .bind(ticketId).first<any>().catch(() => null);
        if (!existing) {
          // No row carries the id, so the number collided. Allocate past
          // it; a counter far behind the table eventually gives up its
          // number instead of the message.
          numberCollisions += 1;
          ticketNo = numberCollisions >= 3 ? null : await allocateTicketNumber(env.DB);
          continue;
        }
        const ownRow = (session != null && existing.user_id === session.user.id)
          || (accessTokenHash != null && typeof existing.access_token_hash === "string"
            && timingSafeEqual(accessTokenHash, existing.access_token_hash));
        if (ownRow && existing.message === message) {
          // The retry that already landed: answer with the row it has, so
          // the student's receipt is not blank the second time.
          return json({
            ok: true, id: ticketId, threadId: existing.thread_id ?? threadId,
            ...(typeof existing.ticket_no === "number" ? { ticketNo: existing.ticket_no } : {}),
          }, 200, origin, log);
        }
        ticketId = crypto.randomUUID();
        if (!joiningExistingThread) threadId = ticketId;
        if (context) {
          try {
            const parsed = JSON.parse(context);
            if (parsed && typeof parsed === "object" && parsed.threadId === tid) {
              parsed.threadId = threadId;
              context = JSON.stringify(parsed);
            }
          } catch { /* the context is advisory; the message is not */ }
        }
      }
    }
    // Compatibility write: an unmigrated database must still accept reports.
    // The root deploy script applies 0010 first, but never make ticket filing
    // depend on that rollout ordering.
    //
    // The thread records the batch it was filed in (`env.COHORT`, bound by the
    // seam from the reader — a guest claim, a membership, or `shared` for an
    // anonymous report), because that is the scope a support access token
    // later resolves to (seam-identities.ts). A database whose
    // support_threads has no cohort_id yet takes the same write without it.
    const threadWrite = (withCohort: boolean) =>
      env.DB.batch([
        env.DB.prepare(
          // A follow-up reopens its thread: the newest message is an
          // open ticket, so a thread left 'resolved' with its old
          // updated_at read as closed and stayed buried in the
          // student's list while it waited for an answer. The version
          // bump makes a stale admin PATCH conflict instead of
          // resolving over the new message. A deleted thread is never
          // resurrected by the update arm.
          `INSERT INTO support_threads (id, user_id, username, access_token_hash, source, category, subject, context, status, version, created_at, updated_at${ticketNo == null ? "" : ", ticket_no"}${withCohort ? ", cohort_id" : ""}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', 1, ?, ?${ticketNo == null ? "" : ", ?"}${withCohort ? ", ?" : ""}) ON CONFLICT(id) ${joiningExistingThread ? "DO UPDATE SET status = 'open', resolved_at = NULL, updated_at = excluded.updated_at, version = COALESCE(support_threads.version, 0) + 1 WHERE support_threads.deleted_at IS NULL" : "DO NOTHING"}`,
        ).bind(
          threadId, session?.user.id ?? null, session ? String(session.user.display_name || session.user.username || "").slice(0, 80) : null, accessTokenHash, source, category, subject, context, t, t,
          ...(ticketNo == null ? [] : [ticketNo]),
          ...(withCohort ? [env.COHORT ?? null] : []),
        ),
        env.DB.prepare(
          "INSERT OR IGNORE INTO support_messages (id, thread_id, author_type, author_id, message, created_at) VALUES (?, ?, 'user', ?, ?, ?)"
        ).bind(ticketId + ":user", threadId, session?.user.id ?? null, message, t),
      ]);
    try {
      await threadWrite(true);
    } catch {
      try {
        await threadWrite(false);
      } catch (normalizedError) {
        log.warn("support thread compatibility write skipped", { error: String(normalizedError) });
      }
    }
  } catch (error: any) {
    log.error("support ticket insert failed", { error: String(error?.message || "") });
    return json({ error: "Could not file the ticket" }, 500, origin, log);
  }
  // The ticket has landed; tell the instance admins who asked for it
  // (admin-push.ts). A follow-up on an existing thread is a reply, a
  // fresh thread is a new ticket — separate toggles. The idempotent
  // retry above returns before this, so a re-filed receipt never
  // buzzes twice. Best-effort and off the response path.
  const alert = notifyAdmins(env, joiningExistingThread ? "ticketReply" : "ticketCreated", {
    cohortId: env.COHORT ?? null,
    subjectUserId: session?.user.id ?? null,
    excludeUserId: session?.user.id ?? null,
    detail: ticketNo != null ? `#${ticketNo} ${subject}` : subject,
    navigate: "/admin/tickets/",
  }).catch(() => {});
  if (waitUntil) waitUntil(alert);
  return json({ ok: true, id: ticketId, threadId, ...(ticketNo != null ? { ticketNo } : {}), ...(accessToken ? { accessToken } : {}) }, 200, origin, log);
}

export async function handleSupportTicketsMine(env: Env, session: Session, origin: string, log: Logger): Promise<Response> {
  // Explicit columns, not SELECT *: the access_token_hash never leaves the
  // server (mapTicketRow doesn't expose it), so transferring it D1→worker
  // on every list is pure bytes. Bodies stay — the client renders them.
  // Explicit columns, not SELECT *: the access_token_hash never leaves the
  // server, so transferring it D1->worker on every list is pure bytes.
  const columns = "id, ticket_no, thread_id, version, user_id, username, source, category, subject, message, context, status, reply, created_at, updated_at, resolved_at, deleted_at";
  const sql = (cols: string) => `SELECT ${cols} FROM support_tickets WHERE user_id = ? AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 100`;
  let rows;
  try {
    rows = await env.DB.prepare(sql(columns)).bind(session.user.id).all();
  } catch {
    // A database that has not taken migration 0043 yet has no ticket_no. The
    // student's own ticket list must still answer - a missing number is a
    // blank, not a 500.
    rows = await env.DB.prepare(sql(columns.replace("ticket_no, ", ""))).bind(session.user.id).all();
  }
  return json({ tickets: (rows.results || []).map(mapTicketRow) }, 200, origin, log);
}

export async function handleSupportTicketsStatus(request: Request, env: Env, session: Session | null, origin: string, log: Logger): Promise<Response> {
  // Non-throwing read: guest receipt-verification on a malformed body is a
  // 400-shape empty request, never a 500 ("our servers hiccuped" for a
  // request that fails identically on every retry). Byte-capped at the same
  // bound the seam read its clone under.
  const body = await readJsonBody(request, SUPPORT_BODY_MAX_BYTES).catch(bodyFallback(null));
  const ids = Array.isArray(body?.ids)
    ? (body.ids as unknown[]).filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= SUPPORT_ID_MAX_LENGTH).slice(0, 200)
    : [];
  if (ids.length === 0) return json({ tickets: [] }, 200, origin, log);
  const placeholders = ids.map(() => "?").join(",");
  const rows = await env.DB.prepare(
    `SELECT * FROM support_tickets WHERE id IN (${placeholders}) AND deleted_at IS NULL`
  ).bind(...ids).all();
  // Only the capped entry set the seam verified may allow by token; a
  // session caller keeps the wider id list above, because their scope came
  // from the session, not from a body credential.
  const accessTokens = Object.fromEntries(supportBodyTokenEntries(body?.accessTokens));
  const allowed = new Set<string>();
  for (const row of (rows.results || []) as any[]) {
    let allowedBySession = false;
    if (session) allowedBySession = row.user_id === session.user.id;
    const rawToken = accessTokens[row.id];
    let allowedByToken = false;
    if (typeof rawToken === "string") {
      const candidate = await sha256(rawToken);
      allowedByToken = timingSafeEqual(candidate, String(row.access_token_hash ?? ""));
    }
    if (allowedBySession || allowedByToken) allowed.add(row.id);
  }
  return json({ tickets: ((rows.results || []) as any[]).filter((row) => allowed.has(row.id)).map(mapTicketRow) }, 200, origin, log);
}

/* ── Admin handler ── */
/**
 * Re-point managed records after R2 keys move.
 *
 * Two hazards this handles that a bare `UPDATE ... WHERE published_r2_key = ?`
 * does not:
 *
 * 1. `published_r2_key` carries only a plain (non-unique) index, so duplicates
 *    are reachable - hybridPublish only clash-checks when the target was
 *    derived, and a batch move in the studio publishes two packs that share a
 *    basename to the same destination. An unqualified UPDATE would re-point
 *    every colliding row, leaving two objects claiming one student-facing
 *    file, and `by-r2-key` would then resolve to an arbitrary one. Each key
 *    is therefore re-pointed on a single row (first match wins; colliding
 *    published keys are a data error the publish clash-check prevents going
 *    forward).
 *
 * 2. `target_path` decides where the next publish writes. Left stale, a rename
 *    is silently undone by the next publish, because a set target_path means
 *    the derived path (and its collision check) is bypassed. Both columns move
 *    together, keeping the record self-consistent.
 *
 * Best-effort by design: a not-yet-migrated database must not fail the rename.
 *
 * Budget by design: one SELECT-IN for all rows plus a single batch() of
 * UPDATEs — 2 subrequests no matter how many keys moved. A per-pair
 * SELECT+UPDATE loop would cost 2 per key, pushing a full 12-key rename run
 * (2 lists + 36 R2 ops) over the 50-subrequest free cap before the manifest
 * regen even starts.
 */
