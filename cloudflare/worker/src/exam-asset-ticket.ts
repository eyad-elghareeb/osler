/**
 * The exam-asset ticket: an HMAC over `{ sub, exam, att, exp }`.
 *
 * `<img>` tags cannot send an Authorization header, so exam start/resume
 * mints this short-lived ticket and the asset URL carries it as `?t=`. It
 * lives in its own module because two places verify it: the asset handler
 * (exams.ts, which also checks the attempt still exists) and the scope seam
 * (seam-identities.ts, which classifies the ticket as the account it names
 * so the request is scoped to that student's batch before the handler —
 * which reads `env.CONTENT` with keys from the database — ever runs).
 * Neither may grow its own copy of the verification.
 */

export interface ExamAssetTicketEnv {
  JWT_SECRET: string;
}

async function hmacHex(value: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Length-safe string compare (no early return on first differing byte). */
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function b64urlEncode(text: string): string {
  return btoa(String.fromCharCode(...new TextEncoder().encode(text))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(text: string): string {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  return new TextDecoder().decode(Uint8Array.from(atob(padded), (c) => c.charCodeAt(0)));
}

export async function mintExamAssetTicket(env: ExamAssetTicketEnv, examId: string, userId: string, expiresAt: number, attemptId: string): Promise<string> {
  const payload = b64urlEncode(JSON.stringify({ sub: userId, exam: examId, att: attemptId, exp: expiresAt }));
  return `${payload}.${await hmacHex(payload, env.JWT_SECRET)}`;
}

/** Verify a ticket: signature, exam, shape and expiry. The caller must still
 *  check that the attempt it names exists — see handleExamAssetRequest. */
export function verifyExamAssetTicket(env: ExamAssetTicketEnv, ticket: string, examId: string): Promise<{ userId: string; attemptId: string } | null> {
  return (async () => {
    // Same ceiling the realtime ticket enforces: a minted ticket is a few
    // hundred chars, and anything longer is refused before the HMAC hashes
    // an attacker-sized string.
    if (!ticket || ticket.length > 1024) return null;
    const dot = ticket.lastIndexOf(".");
    if (dot <= 0) return null;
    const payload = ticket.slice(0, dot);
    const sig = ticket.slice(dot + 1);
    if (!safeEqual(sig, await hmacHex(payload, env.JWT_SECRET))) return null;
    let claims: { sub?: unknown; exam?: unknown; att?: unknown; exp?: unknown };
    try {
      claims = JSON.parse(b64urlDecode(payload));
    } catch {
      return null;
    }
    if (typeof claims.sub !== "string" || claims.exam !== examId || typeof claims.att !== "string" || !claims.att || typeof claims.exp !== "number") return null;
    if (claims.exp < Date.now()) return null;
    return { userId: claims.sub, attemptId: claims.att };
  })();
}
