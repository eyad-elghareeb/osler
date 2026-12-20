/**
 * What a request may carry, and the env the email module should see.
 *
 * Both the admin routes and the auth routes decide these, so they cannot live in
 * index.ts once the admin handler moves out of it. Nothing here is admin-specific
 * and nothing here is auth-specific: these are the shapes every route that takes
 * a credential or sends mail has to agree on.
 */
import type { Env } from "./env";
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
export function emailEnv(env: Env): Env & { EMAIL_PROVIDER: string | null } {
  return { ...env, EMAIL_PROVIDER: emailProviderChoice() };
}
export function validUsername(value: unknown): value is string { return typeof value === "string" && /^[a-zA-Z0-9_.-]{3,32}$/.test(value); }
export function validEmail(value: unknown): value is string { return !value || (typeof value === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) && value.length <= 254); }
export function validPassword(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 8 || value.length > 200) return false;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((re) => re.test(value)).length;
  return classes >= 2;
}
