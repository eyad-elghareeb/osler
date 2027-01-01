/**
 * Message construction for the Gmail relay: the shape of the mail itself.
 *
 * The old builder sent every body base64, wrapped text-only mail in a
 * one-part multipart, left display names unquoted, minted Message-IDs in
 * gmail.com's name, and greeted Gmail with a bare "EHLO osler" — a set of
 * fingerprints that read as forged bulk mail to spam filters even though
 * the mail was authenticated transactional mail. These tests pin the
 * ordinary-mail-client shape that replaced it, including round-tripping
 * every transfer encoding back to the exact original text.
 *
 * Run: npm test (node --test --experimental-strip-types src/mail.test.ts)
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  BATCH_PACE_MS,
  RATE_LIMITS,
  buildMessage,
  ehloIdentity,
  encodeBody,
  encodeHeaderValue,
  formatDate,
  formatDisplayName,
  mailFromCommand,
  paceDelayMs,
} from "./mail.ts";

const NOW = new Date(Date.UTC(2027, 0, 1, 14, 50, 51));
const env = { GMAIL_USER: "osler.school@gmail.com", FROM_NAME: "Osler" };

/** Decode quoted-printable back to the original string. */
function decodeQuotedPrintable(body: string): string {
  const joined = body.replace(/=\r\n/g, "");
  const bytes: number[] = [];
  for (let i = 0; i < joined.length; i++) {
    if (joined[i] === "=" && /^[0-9A-F]{2}$/.test(joined.slice(i + 1, i + 3))) {
      bytes.push(parseInt(joined.slice(i + 1, i + 3), 16));
      i += 2;
    } else if (joined[i] === "\r" && joined[i + 1] === "\n") {
      bytes.push(0x0a);
      i += 1;
    } else {
      bytes.push(joined.charCodeAt(i));
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

function decodeBody(encoding: string, body: string): string {
  if (encoding === "7bit") return body.replace(/\r\n/g, "\n");
  if (encoding === "quoted-printable") return decodeQuotedPrintable(body);
  const binary = atob(body.replace(/\r\n/g, ""));
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes).replace(/\r\n/g, "\n");
}

/** Decode RFC 2047 encoded-words (folding whitespace between them is dropped). */
function decodeHeader(value: string): string {
  return value.replace(/=\?UTF-8\?B\?([^?]+)\?=(\r\n )?/g, (_m, b64) => {
    const binary = atob(b64);
    return new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
  });
}

test("text-only mail is a single 7bit part, not a one-part multipart", () => {
  const message = buildMessage(env, "student@example.com", "Reset your password",
    "Open this link to reset your password:\nhttps://example.com/reset?token=abc\n", undefined, NOW);
  assert.match(message, /^From: Osler <osler\.school@gmail\.com>\r\n/);
  assert.match(message, /\r\nTo: <student@example\.com>\r\n/);
  assert.match(message, /\r\nSubject: Reset your password\r\n/);
  assert.match(message, /\r\nDate: Fri, 01 Jan 2027 14:50:51 \+0000\r\n/);
  assert.match(message, /\r\nContent-Type: text\/plain; charset=UTF-8\r\n/);
  assert.match(message, /\r\nContent-Transfer-Encoding: 7bit\r\n\r\n/);
  assert.ok(message.endsWith("https://example.com/reset?token=abc\r\n"));
  assert.doesNotMatch(message, /multipart|boundary=/);
});

test("no forged or bulk-mail headers; the honest one stays", () => {
  const message = buildMessage(env, "student@example.com", "Verify", "Code: 123456", undefined, NOW);
  // Gmail's submission server assigns the Message-ID; minting one in
  // gmail.com's name claimed a domain this worker does not own.
  assert.doesNotMatch(message, /^Message-ID:/m);
  // Reply-To would only duplicate From; List-Unsubscribe belongs to
  // mailing lists, not password resets.
  assert.doesNotMatch(message, /^Reply-To:/m);
  assert.doesNotMatch(message, /^List-Unsubscribe:/m);
  assert.match(message, /\r\nAuto-Submitted: auto-generated\r\n/);
  assert.match(message, /\r\nMIME-Version: 1\.0\r\n/);
});

test("text+html mail is multipart/alternative with readable parts", () => {
  const message = buildMessage(env, "student@example.com", "Your grades are ready",
    "Hello Ahmed, your grades are ready.",
    "<p>Hello Ahmed,</p><p>Your <b>grades</b> are ready.</p>", NOW);
  const boundary = /boundary="(osler-[0-9a-f]+)"/.exec(message)?.[1];
  assert.ok(boundary, "multipart carries a boundary");
  assert.match(message, /Content-Type: multipart\/alternative;/);
  assert.match(message, new RegExp(`--${boundary}\\r\\nContent-Type: text/plain`));
  assert.match(message, new RegExp(`--${boundary}\\r\\nContent-Type: text/html`));
  assert.ok(message.endsWith(`--${boundary}--`));
  // Plain-English parts are no longer base64 blobs.
  assert.doesNotMatch(message, /Content-Transfer-Encoding: base64/);
  assert.match(message, /<p>Hello Ahmed,<\/p>/);
});

test("mostly-ASCII UTF-8 goes quoted-printable and round-trips exactly", () => {
  const original = "Hello أحمد, your reset link expires in 30 minutes.\n" +
    "If you did not ask for this, ignore this email = no action needed.  \n" +
    ".A line starting with a dot\nTrailing tab\t\n";
  const { encoding, body } = encodeBody(original);
  assert.equal(encoding, "quoted-printable");
  assert.match(body, /Hello (=D8=|=\w\w)/); // Arabic is escaped, English readable
  assert.match(body, /Hello /);
  assert.equal(decodeBody(encoding, body), original);
  for (const line of body.split("\r\n")) {
    assert.ok(line.length <= 76, `QP line too long: ${line.length}`);
    assert.doesNotMatch(line, /[ \t]$/, "no literal trailing whitespace");
  }
});

test("densely non-ASCII bodies stay base64 (quoted-printable would triple them)", () => {
  const original = "مرحباً بك في أوسلر، رابط إعادة تعيين كلمة المرور الخاص بك جاهز الآن وينتهي خلال ثلاثين دقيقة من وقت إرسال هذه الرسالة إليك.";
  const { encoding, body } = encodeBody(original);
  assert.equal(encoding, "base64");
  assert.equal(decodeBody(encoding, body), original);
  for (const line of body.split("\r\n")) assert.ok(line.length <= 76);
});

test("long lines soft-wrap instead of exceeding SMTP line limits", () => {
  const longAscii = `Reset link: https://example.com/${"a".repeat(1500)}`;
  const ascii = encodeBody(longAscii);
  assert.notEqual(ascii.encoding, "7bit", "a >998-char line is not clean 7bit");
  assert.equal(decodeBody(ascii.encoding, ascii.body), longAscii);

  const longHtml = `<p>${"Your grades for this semester are ready to view. ".repeat(30)}</p>`;
  const html = encodeBody(longHtml);
  assert.equal(html.encoding, "quoted-printable");
  assert.equal(decodeBody(html.encoding, html.body), longHtml);
  for (const line of html.body.split("\r\n")) assert.ok(line.length <= 76);
});

test("display names: atoms raw, specials quoted, Arabic encoded, injection stripped", () => {
  assert.equal(formatDisplayName("Osler"), "Osler");
  assert.equal(formatDisplayName("Osler Med School"), "Osler Med School");
  assert.equal(formatDisplayName("Osler, Mansoura"), '"Osler, Mansoura"');
  assert.equal(formatDisplayName('The "Osler" Team'), '"The \\"Osler\\" Team"');
  assert.equal(formatDisplayName("  "), null);
  assert.equal(formatDisplayName("Osler\r\nBcc: victim@example.com"), '"Osler Bcc: victim@example.com"');
  const arabic = formatDisplayName("أوسلر — كلية الطب");
  assert.ok(arabic);
  assert.equal(decodeHeader(arabic), "أوسلر — كلية الطب");
});

test("a special-char FROM_NAME cannot break the From header", () => {
  const message = buildMessage(
    { GMAIL_USER: "osler.school@gmail.com", FROM_NAME: "Osler, Mansoura: Med" },
    "student@example.com", "Hi", "Body", undefined, NOW);
  assert.match(message, /^From: "Osler, Mansoura: Med" <osler\.school@gmail\.com>\r\n/);
});

test("long Arabic subjects chunk into legal encoded-words and round-trip", () => {
  const subject = "إعادة تعيين كلمة المرور الخاصة بحسابك في منصة أوسلر الطبية — الرابط ينتهي خلال ثلاثين دقيقة";
  const encoded = encodeHeaderValue(subject);
  const words = encoded.split("\r\n ");
  assert.ok(words.length > 1, "a long subject folds across encoded-words");
  for (const word of words) {
    assert.match(word, /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
    assert.ok(word.length <= 75, `encoded-word too long: ${word.length}`);
  }
  assert.equal(decodeHeader(encoded), subject);
});

test("an encoded-word literal subject or name displays as itself, not decoded", () => {
  const literal = "=?UTF-8?B?U3Bvb2ZlZA==?=";
  assert.equal(decodeHeader(encodeHeaderValue(literal)), literal);
  const name = formatDisplayName(literal);
  assert.ok(name);
  assert.notEqual(name, literal);
});

test("plain ASCII subjects stay raw; long ones fold at spaces", () => {
  assert.equal(encodeHeaderValue("Reset your password"), "Reset your password");
  const long = encodeHeaderValue(
    "Your exam results for the autumn semester have been released and are ready to view now");
  for (const line of long.split("\r\n")) assert.ok(line.length <= 75);
  assert.equal(long.replace(/\r\n /g, " "),
    "Your exam results for the autumn semester have been released and are ready to view now");
});

test("EHLO presents a real FQDN or the address literal, never a bare word or gmail.com", () => {
  assert.equal(ehloIdentity({ GMAIL_USER: "x@gmail.com" }), "[127.0.0.1]");
  assert.equal(ehloIdentity({ GMAIL_USER: "x@gmail.com", EHLO_HOSTNAME: "osler" }), "[127.0.0.1]");
  assert.equal(ehloIdentity({ GMAIL_USER: "x@gmail.com", EHLO_HOSTNAME: "mail.example.com" }),
    "mail.example.com");
  assert.equal(ehloIdentity({ GMAIL_USER: "x@gmail.com", EHLO_HOSTNAME: "SMTP.GMAIL.COM" }),
    "[127.0.0.1]");
  assert.equal(ehloIdentity({ GMAIL_USER: "x@gmail.com", EHLO_HOSTNAME: "not a host!" }),
    "[127.0.0.1]");
  // Unconfigured EHLO presents the relay's real deployed hostname,
  // not a loopback literal claimed from a public egress address.
  assert.equal(
    ehloIdentity({ GMAIL_USER: "x@gmail.com" }, "osler-email.acct.workers.dev"),
    "osler-email.acct.workers.dev");
  assert.equal(
    ehloIdentity({ GMAIL_USER: "x@gmail.com", EHLO_HOSTNAME: "mail.example.com" },
      "osler-email.acct.workers.dev"),
    "mail.example.com", "explicit EHLO_HOSTNAME wins");
  assert.equal(ehloIdentity({ GMAIL_USER: "x@gmail.com" }, "smtp.gmail.com"), "[127.0.0.1]");
});

test("MAIL FROM BODY declaration matches the actual message bytes", () => {
  const ascii = buildMessage(env, "student@example.com", "Reset", "hello", undefined, NOW);
  const cmd = mailFromCommand(env, ascii);
  assert.match(cmd, /^MAIL FROM:<osler\.school@gmail\.com> BODY=7BIT SIZE=\d+$/);
  assert.equal(Number(cmd.split("SIZE=")[1]), new TextEncoder().encode(ascii).length);
  // Arabic content is transfer-encoded, so the envelope still tells
  // the truth: 7BIT on the wire, never a blanket 8BITMIME.
  const arabic = buildMessage(env, "student@example.com", "إعادة تعيين", "مرحباً بالطالب", undefined, NOW);
  assert.match(mailFromCommand(env, arabic), /BODY=7BIT/);
  assert.match(mailFromCommand(env, "raw \u00e9 bytes"), /BODY=8BITMIME/);
});

test("batch pacing spaces message starts about a second apart", () => {
  assert.equal(paceDelayMs(null, 10_000), 0);
  assert.equal(paceDelayMs(10_000, 10_000), BATCH_PACE_MS);
  assert.equal(paceDelayMs(10_000, 10_400), BATCH_PACE_MS - 400);
  assert.equal(paceDelayMs(10_000, 12_000), 0);
  // A full 50-message batch still fits the caller's 120s timeout.
  assert.ok(49 * BATCH_PACE_MS < 120_000);
});

test("caps stay inside Gmail's ~500/day free budget", () => {
  assert.ok(RATE_LIMITS.totalPerDay < 500, "daily cap leaves headroom");
  assert.ok(RATE_LIMITS.batchPerHour <= RATE_LIMITS.totalPerDay,
    "one hour of batch cannot exceed the whole day");
  assert.ok(RATE_LIMITS.globalPerMinute * 60 <= RATE_LIMITS.totalPerDay * 3,
    "single-send rate is transactional, not bulk");
});

test("formatDate uses a numeric zone", () => {
  assert.equal(formatDate(NOW), "Fri, 01 Jan 2027 14:50:51 +0000");
});
