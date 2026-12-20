/**
 * The two-line R2 text read shared by the content routes and the analytics
 * content scan. Exists so neither has to reach into the other's module.
 */
import type { Env } from "../env";

export async function r2Get(env: Env, key: string): Promise<string | null> {
  if (!env.CONTENT) return null;
  const obj = await env.CONTENT.get(key);
  if (!obj) return null;
  return obj.text();
}
