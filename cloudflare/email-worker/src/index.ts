// Osler Gmail relay worker — sends transactional email through Gmail's SMTP
// servers from a standalone Cloudflare Worker, using only a Gmail account +
// App Password. No custom domain, no SPF/DKIM/DMARC records, no Resend.
//
// The main Osler Worker calls this worker server-to-server:
//   POST /send   { to, subject, text, html }   Authorization: Bearer EMAIL_TOKEN
//
// EMAIL_TOKEN is REQUIRED. Without it, anyone who discovers the URL could
// relay mail through your Gmail account (a one-way ticket to a suspended
// account). It is a shared secret set on BOTH workers:
//   this worker  → wrangler secret put EMAIL_TOKEN
//   main worker  → wrangler secret put EMAIL_WORKER_TOKEN
//
// Why the SMTP conversation is more careful than a textbook example:
//   * SMTP replies can be split across TCP packets and multiline (EHLO
//     returns "250-…" continuation lines) — replies are read until a line
//     matching /^\d{3} / terminates.
//   * socket.startTls() returns a NEW socket: readers/writers must be
//     re-bound to the TLS socket afterwards.
//   * Message parts are base64-encoded (RFC 2045/2047): Arabic subjects and
//     bodies survive intact, and base64 lines can never start with a bare
//     ".", which sidesteps SMTP dot-stuffing entirely.

import { connect } from "cloudflare:sockets";
import { BodyRefusalError, readBoundedJson } from "../../worker/src/json-body.ts";
import { relayAuthFailure } from "./auth";
import { cleanAddress, cleanSubject, encodeHeaderValue } from "./headers";
import { alreadyDelivered, rememberDelivered } from "./idempotency";

export interface Env {
  /** Gmail address to send from (e.g. you@gmail.com). */
  GMAIL_USER: string;
  /** Gmail App Password (16 chars, spaces optional). NOT the account password. */
  GMAIL_APP_PASSWORD: string;
  /** Shared secret the main Osler Worker must present as Bearer token. */
  EMAIL_TOKEN: string;
  /** Optional display name on outgoing mail (default "Osler"). */
  FROM_NAME?: string;
}

/** The TCP socket returned by connect()/startTls(). */
type SmtpSocket = ReturnType<typeof connect>;

const SMTP_HOST = "smtp.gmail.com";
const SMTP_PORT = 587;
/** Per-field ceiling: text/html are sliced to this many characters
 *  before a message is built, whatever the caller sent. */
const MAX_FIELD_CHARS = 1_000_000;

/** Whole-request ceiling, enforced while streaming so an oversized
 *  body is refused (413) without first being buffered whole. A /batch
 *  call fans out 50 messages, so this is twice the AI worker's 8 MB
 *  seam cap — 50 transactional templates at ~320 KB of JSON each,
 *  far above anything the main worker builds — while still bounding
 *  what one call can make this isolate parse and hold. Bare
 *  request-body JSON parsing buffered whatever arrived. */
const MAX_REQUEST_BYTES = 16_000_000;

/** Envelope fields read by exact spelling where ignoring a case
 *  variant silently changes what is sent: `IdempotencyKey` on a
 *  /batch message read as no key, so a queue retry mailed the
 *  student twice; `Html` beside `text` dropped the HTML part (the
 *  part carrying the reset link) without a word. The main worker's
 *  table does not carry these — content data may legitimately hold
 *  a "Text" or "Html" key — so they are named here, at the seam
 *  that reads them. */
const EMAIL_KNOWN_FIELDS = [
  "html", "idempotencyKey", "messages", "subject", "text", "to",
] as const;

/** Null for a merely malformed body (the routes answer their own
 *  400); a refusal — duplicate key, case-variant known field,
 *  oversized, too deep — rethrows to the entry, which answers it
 *  naming the field. Bare request-body JSON parsing read a repeat
 *  last-value-wins, so {"to":"student@x","to":"other@x"} mailed
 *  the second address and {"idempotencyKey":"k","idempotencyKey":""}
 *  on a /batch message read as no key and deduped nothing. */
async function readJson(request: Request): Promise<any | null> {
  try {
    return await readBoundedJson(request, MAX_REQUEST_BYTES, EMAIL_KNOWN_FIELDS);
  } catch (error) {
    if (error instanceof BodyRefusalError) throw error;
    return null;
  }
}

// In-isolate rate limits: a leaked token must not burn through Gmail's
// ~500/day sending budget in one burst. Isolate-scoped (best-effort — a
// fresh isolate resets the counters), but combined with the bearer token
// and the recommended service-binding/private-network setup they bound
// the blast radius of every failure mode.
const GLOBAL_LIMIT_PER_MIN = 30;
const PER_RECIPIENT_LIMIT_PER_10MIN = 3;
/** Finite ceiling for batch fan-out: one exam release is at most ~500
 *  messages, so 600/hour leaves a legitimate release untouched while a
 *  leaked token can no longer burn Gmail's whole ~500/day budget in ten
 *  /batch calls inside a minute. Isolate-scoped like the rest. */
const BATCH_LIMIT_PER_HOUR = 600;
const rateState = {
  windowStart: 0,
  globalCount: 0,
  perTo: new Map<string, number[]>(),
  batchWindowStart: 0,
  batchCount: 0,
};

/** Per-recipient guard, keyed on the lowercased address — "Student@x" and
 *  "student@x" are one inbox and must share one budget. Records the attempt
 *  only when it is allowed. */
function recipientLimited(to: string, nowMs: number): boolean {
  const key = to.toLowerCase();
  const list = (rateState.perTo.get(key) ?? []).filter((t) => nowMs - t < 600_000);
  if (list.length >= PER_RECIPIENT_LIMIT_PER_10MIN) {
    rateState.perTo.set(key, list);
    return true;
  }
  list.push(nowMs);
  rateState.perTo.set(key, list);
  if (rateState.perTo.size > 1000) {
    for (const [addr, ts] of rateState.perTo) {
      if (ts.every((t) => nowMs - t >= 600_000)) rateState.perTo.delete(addr);
    }
  }
  return false;
}

function rateLimited(to: string): boolean {
  const nowMs = Date.now();
  if (nowMs - rateState.windowStart >= 60_000) {
    rateState.windowStart = nowMs;
    rateState.globalCount = 0;
  }
  if (rateState.globalCount >= GLOBAL_LIMIT_PER_MIN) return true;
  if (recipientLimited(to, nowMs)) return true;
  rateState.globalCount += 1;
  return false;
}

/** Batch variant of the rate limiter: a release fan-out is a LEGITIMATE
 *  burst (an admin released grades), so the per-minute global cap must not
 *  throttle message 31 of a 50-student batch — but the per-recipient guard
 *  stays, and a finite hourly ceiling bounds what a leaked token can burn
 *  through /batch. Global counts still accumulate, so single sends after a
 *  batch respect the remaining per-minute budget. */
function rateLimitedBatch(to: string): boolean {
  const nowMs = Date.now();
  if (nowMs - rateState.windowStart >= 60_000) {
    rateState.windowStart = nowMs;
    rateState.globalCount = 0;
  }
  if (nowMs - rateState.batchWindowStart >= 3_600_000) {
    rateState.batchWindowStart = nowMs;
    rateState.batchCount = 0;
  }
  if (rateState.batchCount >= BATCH_LIMIT_PER_HOUR) return true;
  if (recipientLimited(to, nowMs)) return true;
  rateState.globalCount += 1;
  rateState.batchCount += 1;
  return false;
}

interface SmtpConn {
  reader: ReadableStreamDefaultReader<Uint8Array>;
  writer: WritableStreamDefaultWriter<Uint8Array>;
  socket: SmtpSocket;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function makeConn(socket: SmtpSocket): SmtpConn {
  return {
    socket,
    reader: socket.readable.getReader(),
    writer: socket.writable.getWriter(),
  };
}

/** Read one complete SMTP reply. Keeps a text buffer across chunks and only
 *  returns once the last complete line is a terminator (`250 OK`), not a
 *  continuation (`250-PIPELINING`). */
/** A stalled Gmail reply must not hang the request (and the auth flow
 *  waiting on it) forever: every reply read is bounded, and a timeout
 *  surfaces as a 502 the caller can retry/fall back from. */
const SMTP_REPLY_TIMEOUT_MS = 20_000;

function makeReplyReader(conn: SmtpConn) {
  let buf = "";
  return async function readReply(): Promise<string> {
    for (;;) {
      const lastCrlf = buf.lastIndexOf("\r\n");
      if (lastCrlf !== -1) {
        const complete = buf.slice(0, lastCrlf);
        const done = complete.split("\r\n").pop() ?? "";
        if (/^\d{3} /.test(done)) {
          buf = buf.slice(lastCrlf + 2);
          return complete;
        }
      }
      let timer: ReturnType<typeof setTimeout> | null = null;
      const { value, done } = await Promise.race([
        conn.reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("SMTP reply timed out")), SMTP_REPLY_TIMEOUT_MS);
        }),
      ]).finally(() => clearTimeout(timer));
      if (done) throw new Error(`SMTP connection closed mid-reply (got: ${buf.slice(0, 200)})`);
      buf += decoder.decode(value, { stream: true });
    }
  };
}

async function writeCmd(conn: SmtpConn, cmd: string): Promise<void> {
  await conn.writer.write(encoder.encode(cmd + "\r\n"));
}

/** Send a command and assert the reply starts with one of the accepted codes. */
async function command(conn: SmtpConn, readReply: () => Promise<string>, cmd: string, okCodes: [number, ...number[]], label: string): Promise<string> {
  await writeCmd(conn, cmd);
  const reply = await readReply();
  const code = Number(reply.slice(0, 3));
  if (!okCodes.includes(code)) {
    throw new Error(`${label} failed (${reply.slice(0, 200) || "no reply"})`);
  }
  return reply;
}

/** RFC 2045 base64 with 76-char lines (btoa output is a single long line). */
function base64Wrapped(input: string): string {
  const raw = btoa(unescape(encodeURIComponent(input)));
  return (raw.match(/.{1,76}/g) ?? []).join("\r\n");
}

function buildMessage(env: Env, to: string, subject: string, text: string, html?: string): string {
  const boundary = `osler-${crypto.randomUUID().replace(/-/g, "")}`;
  const from = env.FROM_NAME ? `${encodeHeaderValue(env.FROM_NAME.slice(0, 200))} <${env.GMAIL_USER}>` : env.GMAIL_USER;
  const headers = [
    `From: ${from}`,
    `To: <${to}>`,
    `Subject: ${encodeHeaderValue(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@${env.GMAIL_USER.split("@")[1] ?? "gmail"}>`,
    // Marks the message as machine-generated transactional mail (password
    // resets, verifications) — the correct signal for auto mail, and one
    // less reason for a filter to treat it as unsolicited bulk.
    "Auto-Submitted: auto-generated",
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ].join("\r\n");

  const textPart = [
    `--${boundary}`,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    base64Wrapped(text),
  ].join("\r\n");

  const htmlPart = html
    ? [
        `--${boundary}`,
        "Content-Type: text/html; charset=UTF-8",
        "Content-Transfer-Encoding: base64",
        "",
        base64Wrapped(html),
      ].join("\r\n")
    : null;

  const body = htmlPart ? `${textPart}\r\n${htmlPart}` : textPart;
  return `${headers}\r\n\r\n${body}\r\n--${boundary}--`;
}

/** What an idempotency key is bound to: the same key naming a different
 *  message is a different send, never a dedupe (see idempotency.ts). A
 *  short non-cryptographic digest of the body keeps the cache entry
 *  small; recipient and subject ride in the clear of the fingerprint
 *  because they are what a suppression would hurt. */
function messageFingerprint(to: string, subject: string, text: string, html?: string): string {
  const body = `${text}\n${html ?? ""}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < body.length; i += 1) {
    hash ^= body.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${to.toLowerCase()}\n${subject}\n${body.length}:${(hash >>> 0).toString(16)}`;
}

async function handleSend(request: Request, env: Env): Promise<Response> {
  const authFailure = relayAuthFailure(request, env);
  if (authFailure) return authFailure;
  if (!cleanAddress(env.GMAIL_USER)) {
    return Response.json({ error: "Relay is not configured" }, { status: 500 });
  }

  const payload = (await readJson(request)) as
    | { to?: unknown; subject?: unknown; text?: unknown; html?: unknown }
    | null;
  // A body that parses to a non-object ("null", a bare string) is as
  // unusable as one that does not parse — and reading fields off null
  // used to throw past the entry as a 500.
  if (!payload || typeof payload !== "object") {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const to = cleanAddress(payload.to);
  const subject = typeof payload.subject === "string" ? cleanSubject(payload.subject) : "";
  const text = typeof payload.text === "string" ? payload.text.slice(0, MAX_FIELD_CHARS) : "";
  const html = typeof payload.html === "string" ? payload.html.slice(0, MAX_FIELD_CHARS) : undefined;
  if (!to || !subject || (!text && !html)) {
    return Response.json({ error: "Missing or invalid fields: to, subject, text/html" }, { status: 400 });
  }
  // A retry of a message that already delivered answers from the
  // idempotency cache — before the rate limiter, so a retry never spends
  // the recipient's budget twice for one mail.
  const idempotencyKey = request.headers.get("idempotency-key");
  const fingerprint = messageFingerprint(to, subject, text, html);
  if (alreadyDelivered(idempotencyKey, fingerprint)) {
    return Response.json({ sent: true, deduped: true });
  }
  const message = buildMessage(env, to, subject, text || html!.replace(/<[^>]+>/g, " "), html);
  const messageBytes = encoder.encode(message);
  if (messageBytes.length > 25_000_000) {
    return Response.json({ error: "Message too large" }, { status: 413 });
  }
  if (rateLimited(to)) {
    return Response.json({ error: "Rate limit exceeded — retry later" }, { status: 429 });
  }

  let conn: SmtpConn | null = null;
  try {
    const session = await openSession(env);
    conn = session.conn;
    await sendOneMessage(session, env, to, message);
    rememberDelivered(idempotencyKey, fingerprint);
    await closeSession(session);
    return Response.json({ sent: true });
  } catch (error) {
    try {
      conn?.socket.close();
    } catch {
      /* already closed */
    }
    return Response.json({ error: String(error).slice(0, 300) }, { status: 502 });
  }
}

/* ── Batch sending (exam-release fan-out over ONE SMTP session) ───────── */

/** Upper bound per /batch call — matches the main worker's RELAY_BATCH_SIZE
 *  and stays far below Gmail's tolerance for one SMTP session. */
const MAX_BATCH = 50;

interface Session {
  conn: SmtpConn;
  readReply: () => Promise<string>;
}

/** Open + authenticate one SMTP session (connect → EHLO → STARTTLS → EHLO →
 *  AUTH). Shared by /send and every (re)connect inside /batch. */
async function openSession(env: Env): Promise<Session> {
  let conn = makeConn(
    connect({ hostname: SMTP_HOST, port: SMTP_PORT }, { secureTransport: "starttls", allowHalfOpen: false }),
  );
  let readReply = makeReplyReader(conn);

  await readReply(); // 220 greeting
  await command(conn, readReply, "EHLO osler", [250], "EHLO");
  await command(conn, readReply, "STARTTLS", [220], "STARTTLS");

  // startTls() upgrades the connection: release our locks on the plaintext
  // streams first (the upgraded socket may share the same stream objects,
  // and a second getWriter()/getReader() on locked streams throws
  // "WritableStream is currently locked"), then re-bind every
  // reader/writer to the TLS socket afterwards.
  conn.reader.releaseLock();
  conn.writer.releaseLock();
  conn = makeConn(conn.socket.startTls());
  readReply = makeReplyReader(conn);

  await command(conn, readReply, "EHLO osler", [250], "EHLO (TLS)");

  const authBlob = btoa(`\x00${env.GMAIL_USER}\x00${env.GMAIL_APP_PASSWORD}`);
  await command(conn, readReply, `AUTH PLAIN ${authBlob}`, [235], "AUTH");
  return { conn, readReply };
}

/** Send exactly one message over an OPEN, authenticated session: one
 *  MAIL FROM / RCPT TO / DATA transaction. After a completed DATA the
 *  session returns to its initial state, ready for the next message. */
async function sendOneMessage(session: Session, env: Env, to: string, message: string): Promise<void> {
  const { conn, readReply } = session;
  await command(conn, readReply, `MAIL FROM:<${env.GMAIL_USER}> BODY=8BITMIME`, [250], "MAIL FROM");
  await command(conn, readReply, `RCPT TO:<${to}>`, [250, 251], "RCPT TO");
  await command(conn, readReply, "DATA", [354], "DATA");
  // Dot-stuffing at the string level (RFC 5321 §4.5.2): a data line starting
  // with "." becomes ".." so the terminating "\r\n.\r\n" can't appear early.
  // Header and base64 lines never start with "." — this guard is purely
  // defensive.
  const stuffedMessage = message.replace(/\r\n\./g, "\r\n..");
  const dataBytes = encoder.encode(stuffedMessage + "\r\n.\r\n");
  await conn.writer.write(dataBytes);
  const sentReply = await readReply();
  if (!sentReply.startsWith("250")) {
    throw new Error(`Message rejected (${sentReply.slice(0, 200)})`);
  }
}

async function closeSession(session: Session): Promise<void> {
  try {
    await writeCmd(session.conn, "QUIT").catch(() => {});
    await session.conn.reader.cancel();
    session.conn.socket.close();
  } catch {
    /* socket already closing */
  }
}

/** POST /batch — up to MAX_BATCH messages over ONE SMTP session (one TCP
 *  socket, one AUTH), so a 50-student exam release costs the caller ONE
 *  subrequest and Gmail ONE connection instead of fifty. Per-message
 *  outcomes come back in input order: {results: [{to, sent, error?}]}.
 *  A message that fails mid-session gets RSET; if RSET itself fails the
 *  session is replaced before the next message. Rate-limited or invalid
 *  entries are reported, never fail the whole call. */
async function handleBatch(request: Request, env: Env): Promise<Response> {
  const authFailure = relayAuthFailure(request, env);
  if (authFailure) return authFailure;
  if (!cleanAddress(env.GMAIL_USER)) {
    return Response.json({ error: "Relay is not configured" }, { status: 500 });
  }

  const payload = (await readJson(request)) as { messages?: unknown } | null;
  if (!payload || typeof payload !== "object") {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const list = Array.isArray(payload.messages) ? payload.messages : null;
  if (!list || list.length === 0) {
    return Response.json({ error: "Missing or invalid field: messages" }, { status: 400 });
  }
  if (list.length > MAX_BATCH) {
    return Response.json({ error: `Too many messages — max ${MAX_BATCH} per call, split the batch` }, { status: 413 });
  }

  interface Planned {
    index: number;
    to: string | null;
    message: string | null;
    error: string | null;
    idempotencyKey: string | null;
    fingerprint?: string;
    deduped?: boolean;
  }
  const planned: Planned[] = list.map((raw, index) => {
    const m = (raw ?? {}) as { to?: unknown; subject?: unknown; text?: unknown; html?: unknown; idempotencyKey?: unknown };
    const idempotencyKey = typeof m.idempotencyKey === "string" && m.idempotencyKey ? m.idempotencyKey : null;
    const to = cleanAddress(m.to);
    const subject = typeof m.subject === "string" ? cleanSubject(m.subject) : "";
    const text = typeof m.text === "string" ? m.text.slice(0, MAX_FIELD_CHARS) : "";
    const html = typeof m.html === "string" ? m.html.slice(0, MAX_FIELD_CHARS) : undefined;
    if (!to || !subject || (!text && !html)) {
      return { index, to: null, message: null, error: "invalid fields", idempotencyKey };
    }
    // Already delivered under this key (a queue retry): report sent without
    // sending again or spending rate-limit budget.
    const fingerprint = messageFingerprint(to, subject, text, html);
    if (alreadyDelivered(idempotencyKey, fingerprint)) {
      return { index, to, message: null, error: null, idempotencyKey, deduped: true, fingerprint };
    }
    const message = buildMessage(env, to, subject, text || html!.replace(/<[^>]+>/g, " "), html);
    if (encoder.encode(message).length > 25_000_000) {
      return { index, to: null, message: null, error: "message too large", idempotencyKey };
    }
    if (rateLimitedBatch(to)) {
      return { index, to: null, message: null, error: "rate limited", idempotencyKey };
    }
    return { index, to, message, error: null, idempotencyKey, fingerprint };
  });

  const results: Array<{ to: string | null; sent: boolean; error?: string }> = list.map(() => ({ to: null, sent: false, error: "not attempted" }));
  let session: Session | null = null;
  for (const p of planned) {
    if (p.deduped) {
      results[p.index] = { to: p.to, sent: true };
      continue;
    }
    if (!p.to || !p.message) {
      results[p.index] = { to: p.to, sent: false, error: p.error ?? "invalid" };
      continue;
    }
    try {
      if (!session) session = await openSession(env);
      await sendOneMessage(session, env, p.to, p.message);
      rememberDelivered(p.idempotencyKey, p.fingerprint ?? "");
      results[p.index] = { to: p.to, sent: true };
    } catch (error) {
      results[p.index] = { to: p.to, sent: false, error: String(error).slice(0, 300) };
      // Try to salvage the session; a failed RSET (connection wedged)
      // discards it and the next message opens a fresh one.
      try {
        if (session) await command(session.conn, session.readReply, "RSET", [250], "RSET");
      } catch {
        try {
          session?.conn.socket.close();
        } catch {
          /* already closed */
        }
        session = null;
      }
    }
  }
  if (session) await closeSession(session);
  const sentCount = results.filter((r) => r.sent).length;
  return Response.json({ sent: sentCount, total: results.length, results });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await handleFetch(request, env);
    } catch (error) {
      // A refused body answers as itself, naming the field, exactly as
      // the main and AI workers' entries do — never collapsed into
      // the generic "Invalid JSON" a merely unparseable body gets,
      // and never a 500 for a request that will fail identically on
      // retry. Auth still runs first inside each handler, so an
      // unauthenticated caller learns nothing from the refusal.
      if (error instanceof BodyRefusalError) {
        return Response.json({ error: error.message }, { status: error.status });
      }
      throw error;
    }
  },
} satisfies ExportedHandler<Env>;

async function handleFetch(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/health") {
    // Unauthenticated, so it must not leak the Gmail address (a phishing
    // and spam target) — and "ok" must mean the relay can actually send,
    // not merely that the worker is up.
    const configured = Boolean(cleanAddress(env.GMAIL_USER) && env.GMAIL_APP_PASSWORD && (env.EMAIL_TOKEN ?? "").trim().length >= 16);
    return Response.json({ ok: configured }, { status: configured ? 200 : 503 });
  }
  if (request.method === "POST" && url.pathname === "/send") {
    return handleSend(request, env);
  }
  if (request.method === "POST" && url.pathname === "/batch") {
    return handleBatch(request, env);
  }
  return new Response("Not found", { status: 404 });
}
