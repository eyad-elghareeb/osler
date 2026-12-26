/**
 * The audit log: one append-only table, one hash chain.
 *
 * It lives below both the request handlers and the cron, because both write to
 * it - an admin action and a scheduled publish land in the same chain, and the
 * chain only verifies if every writer goes through the same insert.
 */
import type { Env, Logger } from "./env";
import { hmac, id, now } from "./core";
import { createLogger } from "./http";
// ─── M6: HMAC-augmented audit logging ────────────────────────────────────────

export interface AuditEntry {
  id: string;
  actorId: string;
  action: string;
  targetId: string | null;
  detailJson: string | null;
  prevHash: string;
  rowHash: string;
  createdAt: number;
}

export async function makeAuditEntry(env: Env, actorId: string, action: string, targetId: string | null, detail: Record<string, unknown> | null): Promise<AuditEntry> {
  const auditKey = env.AUDIT_HMAC_KEY || env.JWT_SECRET;
  const detailJson = detail ? JSON.stringify(detail) : null;
  // Order by rowid (strict insert order), not created_at — two entries in
  // the same millisecond would otherwise fork the hash chain and trip a
  // false "chain broken" in verifyAuditChain.
  const prev = await env.DB.prepare("SELECT row_hash FROM admin_audit ORDER BY rowid DESC LIMIT 1").first<{ row_hash: string }>();
  const prevHash = prev?.row_hash || "";
  const createdAt = now();
  const rowHash = await hmac(prevHash + action + (targetId || "") + (detailJson || "") + String(createdAt), auditKey);
  return { id: id(), actorId, action, targetId, detailJson, prevHash, rowHash, createdAt };
}

function auditInsert(env: Env, entry: AuditEntry) {
  return env.DB.prepare("INSERT INTO admin_audit (id, actor_id, action, target_id, detail, prev_hash, row_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(entry.id, entry.actorId, entry.action, entry.targetId, entry.detailJson, entry.prevHash, entry.rowHash, entry.createdAt);
}

export async function auditLog(env: Env, actorId: string, action: string, targetId: string | null, detail: Record<string, unknown> | null, _log?: Logger): Promise<void> {
  try {
    // Conditional insert: the row lands only if its prev_hash is still the
    // chain head. Concurrent writers (a 4-worker folder upload) otherwise
    // read the same prev_hash and fork the chain permanently; the loser
    // retries against the new head instead.
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const entry = await makeAuditEntry(env, actorId, action, targetId, detail);
      const result = await env.DB.prepare(
        `INSERT INTO admin_audit (id, actor_id, action, target_id, detail, prev_hash, row_hash, created_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?
         WHERE COALESCE((SELECT row_hash FROM admin_audit ORDER BY rowid DESC LIMIT 1), '') = ?`,
      ).bind(entry.id, entry.actorId, entry.action, entry.targetId, entry.detailJson, entry.prevHash, entry.rowHash, entry.createdAt, entry.prevHash).run();
      if ((result.meta?.changes ?? 0) > 0) return;
    }
    throw new Error("audit chain contention: could not append after retries");
  } catch (error: any) {
    const logger = _log || createLogger();
    logger.error("auditLog write failed", { error: error.message, actorId, action, targetId });
  }
}
