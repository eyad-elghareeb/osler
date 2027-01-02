/**
 * What a request may carry, and the env the email module should see.
 *
 * Both the admin routes and the auth routes decide these, so they cannot live in
 * index.ts once the admin handler moves out of it. Nothing here is admin-specific
 * and nothing here is auth-specific: these are the shapes every route that takes
 * a credential or sends mail has to agree on.
 */
import { emailProviderChoice } from "./worker-plan";
/**
 * The env the email module should see: the Worker's env plus the provider an
 * operator selected in the instance config, if any.
 *
 * The selection lives in the config document rather than in wrangler, so it can
 * change without a deploy — which is the point, since the alternative is
 * editing `[vars]` and redeploying just to move between two providers. Unset is
 * null, and null is the precedence the module has always used.
 */
export function emailEnv<T extends object>(env: T): T & { EMAIL_PROVIDER: string | null } {
  return { ...env, EMAIL_PROVIDER: emailProviderChoice() };
}
export function validUsername(value: unknown): value is string { return typeof value === "string" && /^[a-zA-Z0-9_.-]{3,32}$/.test(value); }

/** Characters that make an identity name read as something it is not:
 *  C0/C1 controls (a newline/tab inside a name), bidi overrides and
 *  isolates (U+202A-202E, U+2066-2069 reverse the visual order, so
 *  "Admin<RLO>resu" renders as a different word), and zero-width/format
 *  marks that split a familiar name invisibly. Plugin labels already
 *  strip these (plugin-platform stripInvisibleText); person, guest,
 *  OAuth-client and token names are read the same way — in the admin
 *  panel, push detail, the consent screen and the revoke dialog — so
 *  every door that stores one judges it by this one rule. ZWNJ/ZWJ
 *  (U+200C/U+200D) stay: they are real Arabic/Persian orthography and
 *  emoji sequencing, not spoofing. */
const DISPLAY_NAME_FORBIDDEN = /[\u0000-\u001f\u007f-\u009f\u061c\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/;
const DISPLAY_NAME_FORBIDDEN_ALL = new RegExp(DISPLAY_NAME_FORBIDDEN.source, "g");

/** A stored identity name: 1-80 chars after trimming, no spoofing marks. */
export function validDisplayName(value: unknown): value is string {
  return typeof value === "string"
    && value.trim().length >= 1
    && value.trim().length <= 80
    && !DISPLAY_NAME_FORBIDDEN.test(value);
}

/** The same rule as a cleaner, for names the server derives rather than
 *  accepts (a Google profile name, a legacy OAuth client row): strip the
 *  marks instead of refusing a sign-in over them, and fall back when
 *  nothing readable remains. */
export function cleanDisplayName(value: unknown, fallback: string): string {
  const cleaned = typeof value === "string"
    ? value.replace(DISPLAY_NAME_FORBIDDEN_ALL, "").trim().slice(0, 80).trim()
    : "";
  return cleaned || fallback;
}
export function validEmail(value: unknown): value is string { return !value || (typeof value === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) && value.length <= 254); }
export function validPassword(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 8 || value.length > 200) return false;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((re) => re.test(value)).length;
  return classes >= 2;
}
