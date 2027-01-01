// ---------------------------------------------------------------------------
// Message construction + sending policy for the Gmail relay, kept separate
// from the SMTP machinery so it can be unit-tested without a socket (same
// reason auth.ts and idempotency.ts exist: index.ts imports
// cloudflare:sockets, which plain Node cannot load).
//
// Why this file looks the way it does — the old builder produced mail that
// *looked* machine-forged to spam filters even though it was legitimate
// transactional mail submitted through authenticated smtp.gmail.com:
//
//   * Every body part was base64, including plain-English text. Base64 is
//     legal, but a base64 text/plain part is a bulk-mail fingerprint;
//     ordinary mail clients send 7bit for clean ASCII and
//     quoted-printable for mostly-ASCII UTF-8, reserving base64 for
//     content that is densely non-ASCII (where quoted-printable would
//     triple the size). encodeBody() now makes that same choice.
//   * A text-only message was still multipart/alternative with a single
//     part. It is now a plain single-part text/plain message; multipart
//     is used only when there really are two alternatives.
//   * The display name went out unquoted, so a FROM_NAME containing a
//     comma, colon or quotes produced a malformed From header. It is now
//     an atom, a quoted-string, or RFC 2047 encoded-words, as appropriate.
//   * Non-ASCII headers were ONE encoded-word however long the subject
//     was; RFC 2047 caps an encoded-word at 75 characters. They are now
//     chunked on character boundaries and folded.
//   * Message-ID was minted as <uuid@gmail.com> — claiming an identifier
//     in a domain this worker does not own. It is now omitted entirely:
//     smtp.gmail.com is the submission server and assigns its own
//     Message-ID, exactly as it does for a mail client that sends none.
//   * No Reply-To is added: it would duplicate From, which is a bulk-mail
//     pattern, and replies should simply go to the sending Gmail address.
//   * No List-Unsubscribe either: this relay sends transactional mail
//     (password resets, verification, grade releases to enrolled
//     students), not a mailing list. Faking a bulk-mail header on a
//     password reset is both dishonest and a spam signal.
//   * Auto-Submitted: auto-generated STAYS. It is the honest RFC 3834
//     signal for machine-generated transactional mail and suppresses
//     vacation/auto-replies bouncing back at the Gmail account.
//
// Authentication truth (also in the README): submitting through
// smtp.gmail.com means Google DKIM-signs with d=gmail.com and the
// envelope aligns with gmail.com's SPF/DMARC. That passes authentication
// for the gmail.com identity — but no DNS record the operator adds can
// make mail from a @gmail.com address align with their own brand domain.
// Brand-aligned SPF/DKIM/DMARC requires sending from a domain the
// operator controls (custom domain + a provider such as Resend or
// Cloudflare Email Sending, or Google Workspace on that domain).
// ---------------------------------------------------------------------------

import { INVISIBLE_CHARS } from "./headers.ts";

export interface MailEnv {
  /** Gmail address to send from (e.g. you@gmail.com). */
  GMAIL_USER: string;
  /** Optional display name on outgoing mail (default none). */
  FROM_NAME?: string;
  /**
   * Optional FQDN to present in EHLO (e.g. "mail.example.com"). Only set
   * this to a hostname in a domain you actually control — never
   * gmail.com. Unset/invalid falls back to the hostname this relay is
   * actually deployed at (its workers.dev name, passed in by the
   * caller), and only then to the RFC 5321 address literal. The old
   * unconditional "[127.0.0.1]" claimed a loopback identity from a
   * Cloudflare egress address — a mismatch spam systems notice.
   */
  EHLO_HOSTNAME?: string;
}

/**
 * Sending caps, sized against Gmail's free-account budget of ~500
 * recipients/day (exceeding it locks sending for up to 24h, which would
 * also kill password resets). The old batch ceiling alone allowed
 * 600/hour — more than a whole day's budget in one hour of identical
 * burst mail, exactly the pattern that gets a cold sender flagged.
 * These are in-isolate, best-effort counters (a fresh isolate resets
 * them); they bound accidents and a leaked token, they are not a
 * guarantee against Gmail's own accounting. A cohort that legitimately
 * needs more than ~450 messages/day has outgrown a free Gmail account
 * and needs Workspace or a custom-domain provider.
 */
export const RATE_LIMITS = {
  /** Single (/send) messages per minute. */
  globalPerMinute: 20,
  /** Messages to one recipient per 10 minutes (reset-link spam guard). */
  perRecipientPer10Minutes: 3,
  /** Batch (/batch) messages per hour: half a day's budget, spread out. */
  batchPerHour: 250,
  /** All messages per rolling 24h, leaving headroom under Gmail's ~500. */
  totalPerDay: 450,
} as const;

/**
 * Minimum spacing between the starts of consecutive batch messages.
 * Fifty identical messages fired back-to-back over one session is a
 * burst fingerprint; ~1s apart (SMTP time counts toward the interval)
 * still finishes a full batch in about a minute, inside the main
 * worker's 120s relay-batch timeout.
 */
export const BATCH_PACE_MS = 1_000;

/** How long to wait before starting the next batch message. */
export function paceDelayMs(lastStartedAtMs: number | null, nowMs: number): number {
  if (lastStartedAtMs === null) return 0;
  return Math.max(0, BATCH_PACE_MS - (nowMs - lastStartedAtMs));
}

const encoder = new TextEncoder();

function utf8Bytes(value: string): Uint8Array {
  return encoder.encode(value);
}

function base64OfBytes(bytes: Uint8Array): string {
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/**
 * RFC 2047 header encoding. Pure-ASCII values go out raw (an encoded-word
 * wrapper around plain "Reset your password" is itself an unusual
 * fingerprint). Non-ASCII values become folded =?UTF-8?B?…?= words of at
 * most 75 characters, chunked on character boundaries so no multi-byte
 * character is ever split across words.
 */
export function encodeHeaderValue(value: string): string {
  const clean = value.replace(/[\r\n]+/g, " ").trim();
  // An ASCII value that is itself an encoded-word literal would be
  // decoded by the receiving client and display as a different subject
  // from the one that was logged — encode it like non-ASCII.
  if (/^[\x20-\x7E]*$/.test(clean) && !clean.includes("=?")) return foldAsciiHeader(clean);

  // "=?UTF-8?B?" + "?=" is 12 chars; 60 base64 chars (45 bytes) keeps the
  // whole word at 72, under the 75-char cap.
  const MAX_BYTES_PER_WORD = 45;
  const words: string[] = [];
  let chunk = "";
  let chunkBytes = 0;
  for (const char of clean) {
    const charBytes = utf8Bytes(char).length;
    if (chunk && chunkBytes + charBytes > MAX_BYTES_PER_WORD) {
      words.push(`=?UTF-8?B?${base64OfBytes(utf8Bytes(chunk))}?=`);
      chunk = "";
      chunkBytes = 0;
    }
    chunk += char;
    chunkBytes += charBytes;
  }
  if (chunk) words.push(`=?UTF-8?B?${base64OfBytes(utf8Bytes(chunk))}?=`);
  // Folding whitespace between encoded-words is ignored by decoders, so
  // spaces inside the original value survive because they are encoded
  // inside the words themselves.
  return words.join("\r\n ");
}

/** Fold a long ASCII header value at spaces so lines stay ≤ ~75 chars. */
function foldAsciiHeader(value: string): string {
  if (value.length <= 75) return value;
  const lines: string[] = [];
  let line = "";
  for (const word of value.split(" ")) {
    if (line && line.length + 1 + word.length > 75) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) lines.push(line);
  return lines.join("\r\n ");
}

/**
 * RFC 5322 display-name formatting: bare atoms when safe, a
 * quoted-string when the name contains specials (comma, colon, quotes…),
 * encoded-words when it is non-ASCII. Control characters and CR/LF are
 * stripped first so a configured name can never inject headers.
 */
export function formatDisplayName(rawName: string): string | null {
  const name = rawName.replace(INVISIBLE_CHARS, "")
    .replace(/[\x00-\x1F\x7F]+/g, " ").replace(/\s+/g, " ").trim();
  if (!name) return null;
  if (!/^[\x20-\x7E]*$/.test(name)) return encodeHeaderValue(name);
  // atext plus spaces between atoms: safe unquoted ("Osler", "Osler Med") —
  // unless the name is an encoded-word literal a client would decode.
  if (!name.includes("=?") && /^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~]+( [A-Za-z0-9!#$%&'*+\-/=?^_`{|}~]+)*$/.test(name)) {
    return name;
  }
  return `"${name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function formatFrom(env: MailEnv): string {
  const address = env.GMAIL_USER.trim();
  const display = env.FROM_NAME ? formatDisplayName(env.FROM_NAME) : null;
  return display ? `${display} <${address}>` : address;
}

/** RFC 5322 date with a numeric zone ("+0000"), not the obsolete "GMT"
 *  that Date#toUTCString produces. */
export function formatDate(date: Date): string {
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${days[date.getUTCDay()]}, ${pad(date.getUTCDate())} ${months[date.getUTCMonth()]} ` +
    `${date.getUTCFullYear()} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:` +
    `${pad(date.getUTCSeconds())} +0000`
  );
}

export interface EncodedBody {
  encoding: "7bit" | "quoted-printable" | "base64";
  body: string;
}

function normalizeNewlines(input: string): string {
  return input.replace(/\r\n|\r/g, "\n");
}

/** RFC 2045 base64 with 76-char lines. */
function base64Wrapped(input: string): string {
  const raw = base64OfBytes(utf8Bytes(input));
  return (raw.match(/.{1,76}/g) ?? []).join("\r\n");
}

const HEX = "0123456789ABCDEF";
function qpToken(byte: number): string {
  return `=${HEX[byte >> 4]}${HEX[byte & 0x0f]}`;
}

/**
 * Quoted-printable encode one logical line (no newline in `line`),
 * soft-wrapping at 75 chars so no physical line exceeds 76 with the
 * trailing "=". A literal space/tab never ends a physical line (some
 * transports strip trailing whitespace): it is either encoded or moved
 * to the next line.
 */
function quotedPrintableLine(line: string): string {
  const bytes = utf8Bytes(line);
  const tokens: string[] = [];
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    const isLast = i === bytes.length - 1;
    if (byte === 0x3d /* = */ || byte > 0x7e || (byte < 0x20 && byte !== 0x09)) {
      tokens.push(qpToken(byte));
    } else if ((byte === 0x20 || byte === 0x09) && isLast) {
      tokens.push(qpToken(byte)); // trailing whitespace must be encoded
    } else {
      tokens.push(String.fromCharCode(byte));
    }
  }

  const physical: string[] = [];
  let current = "";
  for (const token of tokens) {
    if (current.length + token.length > 75) {
      // Do not leave a literal space/tab dangling before the soft break.
      let carry = "";
      if (current.endsWith(" ") || current.endsWith("\t")) {
        carry = current.slice(-1);
        current = current.slice(0, -1);
      }
      physical.push(`${current}=`);
      current = carry + token;
    } else {
      current += token;
    }
  }
  physical.push(current);
  return physical.join("\r\n");
}

function quotedPrintable(input: string): string {
  return input.split("\n").map(quotedPrintableLine).join("\r\n");
}

/**
 * Choose the transfer encoding an ordinary mail client would:
 *   7bit             — clean ASCII, sane line lengths, no trailing space
 *   quoted-printable — mostly ASCII with some UTF-8 (readable, normal)
 *   base64           — densely non-ASCII (e.g. a fully Arabic body),
 *                      where quoted-printable would triple the size and
 *                      look like a wall of =XX escapes
 */
export function encodeBody(input: string): EncodedBody {
  const normalized = normalizeNewlines(input);
  const lines = normalized.split("\n");
  const cleanAscii =
    /^[\x09\x20-\x7E\n]*$/.test(normalized) &&
    lines.every((line) => line.length <= 998 && !/[ \t]$/.test(line));
  if (cleanAscii) {
    return { encoding: "7bit", body: lines.join("\r\n") };
  }

  const bytes = utf8Bytes(normalized);
  let needsEncoding = 0;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    const atLineEnd = i === bytes.length - 1 || bytes[i + 1] === 0x0a;
    if (
      byte === 0x3d ||
      byte > 0x7e ||
      (byte < 0x20 && byte !== 0x09 && byte !== 0x0a) ||
      ((byte === 0x20 || byte === 0x09) && atLineEnd)
    ) {
      needsEncoding += 1;
    }
  }
  // Quoted-printable costs 3 chars per encoded byte; past ~30% encoded
  // bytes it is larger than base64's flat 4/3 and far less readable.
  if (bytes.length > 0 && needsEncoding / bytes.length > 0.3) {
    return { encoding: "base64", body: base64Wrapped(lines.join("\r\n")) };
  }
  return { encoding: "quoted-printable", body: quotedPrintable(normalized) };
}

/**
 * The EHLO identity: a configured FQDN in a domain the operator
 * controls, or the RFC 5321 address literal for a client with no
 * meaningful domain name. A bare word ("osler") is neither.
 */
function isEhloFqdn(value: string): boolean {
  return (
    value.length <= 253 &&
    /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(value) &&
    /\.[a-z]{2,}$/.test(value) &&
    // Never claim Google's domain: this worker is a Gmail *client*, and
    // presenting as gmail.com is precisely the forged look being removed.
    !/(^|\.)(gmail|googlemail)\.com$/.test(value)
  );
}

export function ehloIdentity(env: MailEnv, deployedHostname?: string): string {
  const configured = (env.EHLO_HOSTNAME ?? "").trim().toLowerCase();
  if (isEhloFqdn(configured)) return configured;
  // The relay's own deployed hostname (e.g. osler-email.<account>.
  // workers.dev) is a truthful identity: it is where this client
  // actually lives, unlike a loopback literal from a public egress IP.
  const deployed = (deployedHostname ?? "").trim().toLowerCase();
  if (isEhloFqdn(deployed)) return deployed;
  return "[127.0.0.1]";
}

/**
 * The MAIL FROM command, declaring what the message actually is.
 * buildMessage() transfer-encodes every part (7bit / quoted-printable
 * / base64), so the DATA payload is pure ASCII — the old unconditional
 * "BODY=8BITMIME" declared 8-bit content that was not there, an
 * envelope/body mismatch of exactly the kind filters score. BODY is
 * derived from the real bytes, and SIZE states the real size.
 */
export function mailFromCommand(env: MailEnv, message: string): string {
  const bytes = utf8Bytes(message);
  const body = bytes.some((b) => b > 0x7f) ? "8BITMIME" : "7BIT";
  return `MAIL FROM:<${env.GMAIL_USER.trim()}> BODY=${body} SIZE=${bytes.length}`;
}

function bodyPart(contentType: string, content: string): string {
  const { encoding, body } = encodeBody(content);
  return [
    `Content-Type: ${contentType}; charset=UTF-8`,
    `Content-Transfer-Encoding: ${encoding}`,
    "",
    body,
  ].join("\r\n");
}

/**
 * Build the full RFC 5322 message. `now` is injectable for tests.
 * Deliberately absent headers (see the file header): Message-ID
 * (Gmail's submission server assigns its own), Reply-To (would
 * duplicate From), List-Unsubscribe (transactional mail, not a list).
 */
export function buildMessage(
  env: MailEnv,
  to: string,
  subject: string,
  text: string,
  html?: string,
  now: Date = new Date(),
): string {
  const headers = [
    `From: ${formatFrom(env)}`,
    `To: <${to}>`,
    `Subject: ${encodeHeaderValue(subject)}`,
    `Date: ${formatDate(now)}`,
    "MIME-Version: 1.0",
    // Honest RFC 3834 signal for machine-generated transactional mail;
    // also keeps vacation responders from replying to the Gmail account.
    "Auto-Submitted: auto-generated",
  ];

  if (!html) {
    // Text-only mail is a single part, not a one-part multipart.
    return [...headers, bodyPart("text/plain", text)].join("\r\n");
  }

  const boundary = `osler-${crypto.randomUUID().replace(/-/g, "")}`;
  return [
    ...headers,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "",
    "This is a multi-part message in MIME format.",
    `--${boundary}`,
    bodyPart("text/plain", text),
    `--${boundary}`,
    bodyPart("text/html", html),
    `--${boundary}--`,
  ].join("\r\n");
}
