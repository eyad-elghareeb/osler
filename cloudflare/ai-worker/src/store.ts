// Provider key storage. This worker owns both tables; the main worker never
// reads the ciphertext, only the fact that a key exists (it keeps its own flag
// for that, so it does not have to reach in here on every request).
//
// The schema is created lazily on first use, the same way the main worker's
// exam tables are, so deploying this worker needs no separate migration step
// and an instance that never configures AI carries two empty tables.

import { decryptKey, encryptKey } from "./crypto.ts";
import type { Funding } from "./contract.ts";

export interface AiEnv {
  DB: D1Database;
  /** Shared secret with the main worker. Without it every request is refused. */
  AI_WORKER_TOKEN?: string;
  /** 32+ byte base64url key for provider-key encryption. */
  AI_KEY_ENCRYPTION_KEY?: string;
  /** Optional Cloudflare API token for an authenticated AI Gateway. */
  AI_GATEWAY_TOKEN?: string;
}

let schemaReady = false;

export async function ensureAiSchema(env: AiEnv): Promise<void> {
  if (schemaReady) return;
  await env.DB.batch([
    env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS ai_instance_keys (
         provider TEXT PRIMARY KEY,
         ciphertext TEXT NOT NULL,
         updated_at INTEGER NOT NULL
       )`,
    ),
    env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS ai_user_keys (
         user_id TEXT NOT NULL,
         provider TEXT NOT NULL,
         ciphertext TEXT NOT NULL,
         status TEXT NOT NULL DEFAULT 'ok',
         updated_at INTEGER NOT NULL,
         PRIMARY KEY (user_id, provider)
       )`,
    ),
  ]);
  schemaReady = true;
}


function requireEncryptionKey(env: AiEnv): string {
  if (!env.AI_KEY_ENCRYPTION_KEY) throw new Error("AI_KEY_ENCRYPTION_KEY is not set");
  return env.AI_KEY_ENCRYPTION_KEY;
}

export async function getInstanceKey(env: AiEnv, provider: string): Promise<string | null> {
  const row = await env.DB.prepare("SELECT ciphertext FROM ai_instance_keys WHERE provider = ?")
    .bind(provider)
    .first<{ ciphertext: string }>();
  if (!row?.ciphertext) return null;
  return decryptKey(row.ciphertext, requireEncryptionKey(env));
}

export async function setInstanceKey(env: AiEnv, provider: string, apiKey: string): Promise<void> {
  const ciphertext = await encryptKey(apiKey, requireEncryptionKey(env));
  await env.DB.prepare(
    "INSERT INTO ai_instance_keys (provider, ciphertext, updated_at) VALUES (?, ?, ?) " +
      "ON CONFLICT(provider) DO UPDATE SET ciphertext = excluded.ciphertext, updated_at = excluded.updated_at",
  )
    .bind(provider, ciphertext, Date.now())
    .run();
}

export async function deleteInstanceKey(env: AiEnv, provider: string): Promise<void> {
  await env.DB.prepare("DELETE FROM ai_instance_keys WHERE provider = ?").bind(provider).run();
}

export async function getInstanceProviders(env: AiEnv): Promise<string[]> {
  const { results } = await env.DB.prepare("SELECT provider FROM ai_instance_keys ORDER BY provider")
    .all<{ provider: string }>();
  return (results ?? []).map((row) => row.provider);
}

export async function getUserKey(env: AiEnv, userId: string, provider: string): Promise<string | null> {
  const row = await env.DB.prepare("SELECT ciphertext, status FROM ai_user_keys WHERE user_id = ? AND provider = ?")
    .bind(userId, provider)
    .first<{ ciphertext: string; status: string }>();
  if (!row?.ciphertext) return null;
  return decryptKey(row.ciphertext, requireEncryptionKey(env));
}

export async function setUserKey(env: AiEnv, userId: string, provider: string, apiKey: string): Promise<void> {
  const ciphertext = await encryptKey(apiKey, requireEncryptionKey(env));
  await env.DB.prepare(
    "INSERT INTO ai_user_keys (user_id, provider, ciphertext, status, updated_at) VALUES (?, ?, ?, 'ok', ?) " +
      "ON CONFLICT(user_id, provider) DO UPDATE SET ciphertext = excluded.ciphertext, status = 'ok', updated_at = excluded.updated_at",
  )
    .bind(userId, provider, ciphertext, Date.now())
    .run();
}

export async function deleteUserKey(env: AiEnv, userId: string, provider: string): Promise<void> {
  await env.DB.prepare("DELETE FROM ai_user_keys WHERE user_id = ? AND provider = ?").bind(userId, provider).run();
}

/** Account deletion: every provider key the student stored, in one call. */
export async function deleteAllUserKeys(env: AiEnv, userId: string): Promise<void> {
  await env.DB.prepare("DELETE FROM ai_user_keys WHERE user_id = ?").bind(userId).run();
}

export async function listUserProviders(env: AiEnv, userId: string): Promise<string[]> {
  const { results } = await env.DB.prepare("SELECT provider FROM ai_user_keys WHERE user_id = ? ORDER BY provider")
    .bind(userId)
    .all<{ provider: string }>();
  return (results ?? []).map((row) => row.provider);
}

/** Called when a provider answers 401/403/402/429 for a stored key, so the app
 *  can tell the student their key stopped working instead of showing the same
 *  error forever with no explanation. */
export async function markUserKeyStatus(env: AiEnv, userId: string, provider: string, status: string): Promise<void> {
  await env.DB.prepare("UPDATE ai_user_keys SET status = ?, updated_at = ? WHERE user_id = ? AND provider = ?")
    .bind(status, Date.now(), userId, provider)
    .run();
}

export interface ResolvedKeyResult {
  key: string | null;
  provider: string;
  source: Funding;
}

/** The one place the funding rule is applied. A student-funded call reads only
 *  the student's row: there is no branch in which a missing student key falls
 *  back to the instance's, because that would spend the wrong account's money. */
export async function resolveKey(
  env: AiEnv,
  userId: string,
  provider: string,
  funding: Funding,
): Promise<ResolvedKeyResult> {
  const key = funding === "student"
    ? await getUserKey(env, userId, provider)
    : await getInstanceKey(env, provider);
  return { key, provider, source: funding };
}
