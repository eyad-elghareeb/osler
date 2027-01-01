// ---------------------------------------------------------------------------
// Core primitives: hashing, signing, passwords and field encryption.
//
// The bottom layer of the Worker. Everything here is a pure function of its
// arguments plus the platform's WebCrypto, so it has no imports of its own and
// any other module may depend on it. The one piece of module state is the
// lazily derived dummy password used to make an unknown-username login cost the
// same wall-clock time as a real one.
//
// A second copy of any of this in another file is a defect, not a shortcut:
// two `b64url` implementations that disagree about padding produce signatures
// that verify nowhere.
// ---------------------------------------------------------------------------

export const encoder = new TextEncoder();
export const decoder = new TextDecoder();
export const PASSWORD_ITERATIONS = 100_000;
export const now = () => Date.now();
export const id = () => crypto.randomUUID();
/** Decode one URL path segment, answering the raw bytes when the escape
 *  is malformed ("%zz"): that is an id that does not exist, so the
 *  caller's lookup/normaliser misses and answers its usual 404/403 —
 *  a bare decodeURIComponent threw URIError out of the handler and
 *  turned a junk path into a 500. */
export function safeDecodePathSegment(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}
/** A strict YYYY-MM-DD calendar date: shape alone lets 2026-02-31 and
 *  2026-13-01 through, and a stored day that never happens still sorts
 *  and compares as if it did. Round-tripping through Date is the check
 *  (the tracker due-date parser's isIsoDate does the same). */
export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}
/** A boolean flag off the wire: absent takes the fallback, a real
 *  boolean is honoured, and every other present spelling ("true",
 *  1, null) is null — the caller refuses. Reading `=== true` turned
 *  dryRun: "true" into a write; reading `!== false` turned
 *  validateFirst: "false" into validation. Both answered ok with
 *  the opposite of what was asked. */
export function parseBooleanFlag(value: unknown, fallback: boolean): boolean | null {
  if (value === undefined) return fallback;
  return typeof value === "boolean" ? value : null;
}
/** An enum field off the wire, same contract: absent is undefined (the
 *  caller keeps its default / no filter), a listed value is honoured,
 *  and every other present spelling is null — the caller refuses.
 *  Reading an unknown status/language/type as "no filter" (or as the
 *  default queue) answered ok with a wider or different result than
 *  the one asked for, which is how a triage list silently lies. */
export function parseOptionalEnum<T extends string>(value: unknown, allowed: readonly T[]): T | null | undefined {
  if (value === undefined) return undefined;
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : null;
}
/** A content pack's language: absent is English, "en"/"ar" are
 *  honoured, and anything else present ("arabic", "AR", 1, null) is
 *  null — the caller refuses before writing. `=== "ar" ? "ar" : "en"`
 *  filed an Arabic pack as English answering ok, and the admin route
 *  stored the raw word, which no en/ar filter could ever find again. */
/** A bounded integer query param, same contract: absent is undefined
 *  (the caller keeps its default), a canonical in-range integer is
 *  honoured, and every other present spelling is null — the caller
 *  refuses. `parseInt(x) || 0` read since=garbage as a full replay,
 *  and clamping read maxPages=9999 as the 400-page full parse; both
 *  answered ok with a different (dearer) window than asked. */
export function parseIntParam(value: string | null, min: number, max: number): number | null | undefined {
  if (value === null) return undefined;
  if (!/^(0|[1-9]\d*)$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : null;
}
/** An optimistic-concurrency token (expectedUpdatedAt) off the wire,
 *  same contract: absent is undefined (the legacy blind overwrite the
 *  caller explicitly chose by omitting it), a minted integer stamp is
 *  honoured, and every other present spelling is null — the caller
 *  refuses. Reading ""/null as "no token" turned a guarded save into
 *  a blind overwrite of newer work, and Number() coerced "123", 1.5
 *  and true into tokens nobody minted, all answering ok. */
export function parseExpectedUpdatedAt(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
/** A query parameter repeated with conflicting values, same contract:
 *  the name of the first such parameter, or null when every repeat
 *  agrees (an identical repeat is unambiguous). `searchParams.get`
 *  reads first-value-wins, so `?cohort=all&cohort=2026` answered for
 *  every cohort while a caller — or an intermediary merging query
 *  strings last-wins — believed the 2026 filter was on. The caller
 *  refuses before scope, auth or any scan. Names in `multiValue`
 *  (chapter/tag on the student questions route, read with getAll)
 *  may repeat with different values. */
export function conflictingQueryParam(
  params: URLSearchParams,
  multiValue: ReadonlySet<string> = new Set(),
): string | null {
  const seen = new Map<string, string>();
  for (const [name, value] of params) {
    if (multiValue.has(name)) continue;
    const first = seen.get(name);
    if (first === undefined) seen.set(name, value);
    else if (first !== value) return name;
  }
  return null;
}
/** Every query/form parameter name a worker reader looks up by exact
 *  spelling (searchParams.get / OAuth body fields), by lowercase. Add a
 *  new reader's name here: a name missing from the table only loses the
 *  case-variant refusal below, it never breaks the exact spelling. */
const KNOWN_PARAM_BY_LOWER = new Map(
  [
    "action", "cascade", "chapter", "class", "client_id", "code",
    "code_challenge", "code_challenge_method", "code_verifier", "cohort",
    "cohortId", "confirm_host", "conn", "conversation", "count", "cursor",
    "days", "difficulty", "error", "examId", "expectedUpdatedAt",
    "filename", "format", "from", "g", "grant_type", "guestLimit",
    "guestPage", "guestsOnly", "hasEmail", "hasGoogle", "hasKey",
    "hasPassword", "head", "include", "invite", "key", "kinds", "limit",
    "live", "m",
    "maxPages", "offset", "order", "pack", "page", "partNumber", "path",
    "prefix", "provider", "q", "range", "raw", "redirect_uri", "resource",
    "response_type", "returnTo", "role", "scope", "semester", "semesterId",
    "sid", "since",
    "site", "skipBinaryArtifactBody", "slot", "sort", "state", "status",
    "sub", "subjectId", "subjectType", "t", "tag", "ticket", "title", "to",
    "type", "uid", "uploadId", "userId", "username", "v", "verified",
    "window",
  ].map((name) => [name.toLowerCase(), name] as const),
);
/** A known parameter sent under a case variant (`?Cohort=2026`,
 *  `?LIMIT=1`, a form field `Scope=admin`): every reader looks the name
 *  up by exact spelling, so the variant was silently ignored and the
 *  request answered unfiltered/unscoped while the caller believed the
 *  filter was on — the widening family of conflictingQueryParam in a
 *  spelling that guard cannot see. Returns the canonical spelling to
 *  name in the refusal, or null when every known name is exact.
 *  Unknown names (tracking params and the like) stay ignored. */
export function caseVariantQueryParam(params: URLSearchParams): string | null {
  for (const [name] of params) {
    const canonical = KNOWN_PARAM_BY_LOWER.get(name.toLowerCase());
    if (canonical !== undefined && canonical !== name) return canonical;
  }
  return null;
}
export function parseContentLanguage(value: unknown): "en" | "ar" | null {
  if (value === undefined) return "en";
  return value === "en" || value === "ar" ? value : null;
}
export function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const arr = new Uint8Array(bytes);
  let str = "";
  const chunk = 0x8000;
  for (let i = 0; i < arr.length; i += chunk) {
    str += String.fromCharCode.apply(null, [...arr.subarray(i, i + chunk)]);
  }
  return btoa(str).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
export function unb64url(value: string): Uint8Array {
  const decoded = atob(value.replaceAll("-", "+").replaceAll("_", "/") + "===".slice((value.length + 3) % 4));
  const bytes = new Uint8Array(decoded.length);
  for (let i = 0; i < decoded.length; i += 1) bytes[i] = decoded.charCodeAt(i);
  return bytes;
}
export async function sha256(value: string): Promise<string> {
  return b64url(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}
export async function hmac(value: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, encoder.encode(value)));
}
/** Constant-time string comparison (used for HMAC signatures). */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i += 1) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}
export async function passwordHash(password: string, salt?: string) {
  const s = salt || b64url(crypto.getRandomValues(new Uint8Array(16)));
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: unb64url(s), iterations: PASSWORD_ITERATIONS }, key, 256);
  return { salt: s, hash: b64url(bits) };
}
export async function passwordMatches(password: string, salt: string, expected: string): Promise<boolean> {
  const actual = (await passwordHash(password, salt)).hash;
  if (actual.length !== expected.length) return false;
  let mismatch = 0;
  for (let i = 0; i < actual.length; i += 1) mismatch |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return mismatch === 0;
}
// Uniform timing for login of unknown accounts. The real path runs a ~100ms
// PBKDF2 derive before answering; without this, a missing-username attempt
// returns instantly and leaks whether an account exists over a network link.
// We burn the same derive against a fixed dummy credential so both paths cost
// the same wall-clock time. The dummy entry is lazily derived once.
export let dummyPasswordCredentials: { hash: string; salt: string } | null = null;
export async function verifyDummyPassword(password: string): Promise<void> {
  if (!dummyPasswordCredentials) dummyPasswordCredentials = await passwordHash("verify-dummy-password");
  await passwordMatches(password, dummyPasswordCredentials.salt, dummyPasswordCredentials.hash);
}
export async function deriveFieldKey(rawKey: string, salt: Uint8Array, context?: string): Promise<CryptoKey> {
  const keyBytes = unb64url(rawKey);
  if (keyBytes.length < 32) throw new Error("GEMINI_ENCRYPTION_KEY must be at least 32 bytes (base64url)");
  const baseKey = await crypto.subtle.importKey("raw", keyBytes.slice(0, 32), "HKDF", false, ["deriveKey"]);
  // Context separation (v2): the HKDF info names what the ciphertext is
  // FOR, so a value encrypted as one kind of secret (a plugin setting,
  // a Gemini key) cannot be transplanted into another column (a webhook
  // signing secret) and decrypt there. v1 used one info for everything.
  const info = context ? `osler-field-encryption-v2:${context}` : "osler-field-encryption-v1";
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: encoder.encode(info) },
    baseKey, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]
  );
}
export async function encryptField(plaintext: string, encryptionKey?: string, context?: string): Promise<string> {
  if (!encryptionKey) throw new Error("GEMINI_ENCRYPTION_KEY is required to encrypt sensitive fields");
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveFieldKey(encryptionKey, salt, context);
  const encoded = encoder.encode(plaintext);
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoded);
  const combined = new Uint8Array(1 + salt.length + iv.length + ciphertext.byteLength);
  combined[0] = context ? 2 : 1;
  combined.set(salt, 1);
  combined.set(iv, 1 + salt.length);
  combined.set(new Uint8Array(ciphertext), 1 + salt.length + iv.length);
  return b64url(combined);
}
export async function decryptField(data: string | null | undefined, encryptionKey?: string, context?: string): Promise<string | null> {
  if (!encryptionKey) return data ?? null;
  if (!data || typeof data !== "string") return data ?? null;
  let raw: Uint8Array;
  try { raw = unb64url(data); } catch { return data; }
  if (raw.length < 1 + 16 + 12 + 1) return data;
  const version = raw[0];
  // v1 predates context separation and decrypts under the v1 info in
  // any context (the migration path: rows re-encrypt as v2 on their
  // next write). v2 only decrypts in the context it was written for;
  // a caller naming no context gets null, never the plaintext.
  if (version !== 1 && version !== 2) return data;
  if (version === 2 && !context) return null;
  const salt = raw.slice(1, 1 + 16);
  const iv = raw.slice(1 + 16, 1 + 16 + 12);
  const ciphertext = raw.slice(1 + 16 + 12);
  // A malformed/short key is undecryptable, not an exception: cron
  // delivery paths have no config gate in front of them, and a throw
  // there wedged the outbox retrying the same row forever instead of
  // failing that one delivery closed.
  let key: CryptoKey;
  try {
    key = await deriveFieldKey(encryptionKey, salt, version === 2 ? context : undefined);
  } catch {
    return null;
  }
  try {
    const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
    return decoder.decode(decrypted);
  } catch {
    return null;
  }
}

/**
 * Dedicated plugin-field encryption key, staged migration.
 *
 * Plugin setting secrets and plugin/admin webhook signing secrets
 * were encrypted under JWT_SECRET, so rotating the session secret
 * would silently orphan every stored secret (and a leaked JWT_SECRET
 * decrypted them all). `PLUGIN_FIELD_ENCRYPTION_KEY` is the dedicated
 * replacement. The migration is staged and needs no flag day:
 *
 *  1. Operator sets the secret (`wrangler secret put
 *     PLUGIN_FIELD_ENCRYPTION_KEY`, 32+ random bytes base64url).
 *     Until then writes keep using JWT_SECRET exactly as before.
 *  2. From then on, new writes encrypt under the dedicated key.
 *  3. Reads accept either key (and v1 ciphertexts under either), so
 *     rows written before the key existed keep working.
 *  4. `decryptPluginFieldDetailed` flags a row that still sits under
 *     the legacy key — or, for admin webhooks, as legacy plaintext —
 *     so the caller can opportunistically re-encrypt that one row
 *     (compare-and-swap on the value it read). No bulk rewrite ever
 *     runs against live secrets.
 *  5. Once no legacy rows remain, JWT_SECRET can rotate freely.
 *
 * A malformed dedicated key is refused by the config gate
 * (originConfigError) rather than silently downgrading new writes
 * back to JWT_SECRET.
 */
export interface PluginFieldKeyEnv {
  JWT_SECRET: string;
  PLUGIN_FIELD_ENCRYPTION_KEY?: string;
}

/** A dedicated key that can actually derive: base64url decoding to
 *  32+ bytes. Anything else present in the env is an operator error
 *  the migration must surface, never paper over by falling back to
 *  JWT_SECRET (that would strand new writes on the legacy key while
 *  the operator believes the split happened). */
export function pluginFieldKeyUsable(key: string | undefined | null): boolean {
  if (!key || !/^[A-Za-z0-9_-]+={0,2}$/.test(key)) return false;
  try { return unb64url(key).length >= 32; } catch { return false; }
}

export async function encryptPluginField(
  plaintext: string, env: PluginFieldKeyEnv, context: string,
): Promise<string> {
  if (env.PLUGIN_FIELD_ENCRYPTION_KEY && !pluginFieldKeyUsable(env.PLUGIN_FIELD_ENCRYPTION_KEY)) {
    throw new Error("PLUGIN_FIELD_ENCRYPTION_KEY must be base64url decoding to at least 32 bytes");
  }
  return encryptField(plaintext, env.PLUGIN_FIELD_ENCRYPTION_KEY || env.JWT_SECRET, context);
}

export interface PluginFieldDecrypt {
  value: string | null;
  /** Which key the row sat under; "plaintext" = legacy unencrypted
   *  row, null = undecryptable. */
  key: "dedicated" | "legacy" | "plaintext" | null;
  /** True when the value read fine but the row should be
   *  re-encrypted under the current write key. */
  needsUpgrade: boolean;
}

/** True when a stored value has the exact shape encryptField writes
 *  (base64url, version byte 1/2, salt+iv+tag room). Only consulted
 *  when no key can be asked — with a key present, AES-GCM itself is
 *  the judge and a plaintext that happens to look like this still
 *  reads as plaintext. */
function looksLikeFieldCiphertext(data: string): boolean {
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(data)) return false;
  try {
    const raw = unb64url(data);
    return raw.length >= 1 + 16 + 12 + 16 && (raw[0] === 1 || raw[0] === 2);
  } catch {
    return false;
  }
}

export async function decryptPluginFieldDetailed(
  data: string | null | undefined, env: PluginFieldKeyEnv, context: string,
): Promise<PluginFieldDecrypt> {
  if (!data || typeof data !== "string") return { value: data ?? null, key: null, needsUpgrade: false };
  const dedicated = env.PLUGIN_FIELD_ENCRYPTION_KEY || null;
  // Present but unusable: fail closed. Reading a legacy/plaintext row
  // as if no dedicated key existed would keep signing with the old
  // secret and flag an upgrade that can only throw; the operator
  // fixes the secret and the rows are still exactly as stored.
  if (dedicated && !pluginFieldKeyUsable(dedicated)) {
    return { value: null, key: null, needsUpgrade: false };
  }
  // Try the dedicated key first: a v2 row under it is current.
  if (dedicated) {
    const value = await decryptField(data, dedicated, context);
    if (value !== null && value !== data) {
      // A v1 row (no context separation) still wants re-encryption
      // as v2 even when it already sits under the dedicated key.
      let version = 0;
      try { version = unb64url(data)[0] ?? 0; } catch { version = 0; }
      return { value, key: "dedicated", needsUpgrade: version === 1 };
    }
  }
  // decryptField with no key answers the stored value itself (its
  // legacy Gemini contract), so an absent JWT_SECRET must never be
  // handed to it here: every ciphertext would read back as its own
  // "plaintext", and a migration caller would re-encrypt the
  // ciphertext as if it were the secret — destroying the row.
  const legacy = env.JWT_SECRET ? await decryptField(data, env.JWT_SECRET, context) : null;
  if (legacy !== null && legacy !== data) {
    let version = 0;
    try { version = unb64url(data)[0] ?? 0; } catch { version = 0; }
    return { value: legacy, key: "legacy", needsUpgrade: dedicated !== null || version === 1 };
  }
  if (legacy === data || (!env.JWT_SECRET && !looksLikeFieldCiphertext(data))) {
    // Not a ciphertext under either key: a legacy plaintext row
    // (admin webhooks predate encryption at rest). It reads as
    // itself so the hook keeps signing, flagged for upgrade. With
    // no legacy key to ask, only a value that cannot be one of our
    // ciphertexts earns that reading; a ciphertext-shaped row with
    // its key gone is undecryptable, never plaintext.
    return { value: data, key: "plaintext", needsUpgrade: true };
  }
  return { value: null, key: null, needsUpgrade: false };
}

export async function decryptPluginField(
  data: string | null | undefined, env: PluginFieldKeyEnv, context: string,
): Promise<string | null> {
  return (await decryptPluginFieldDetailed(data, env, context)).value;
}
