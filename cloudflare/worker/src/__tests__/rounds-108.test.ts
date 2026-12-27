/**
 * Round 108: a grant racing a revoke must not extend the revoked row.
 *
 * `grantEntitlement` reads the live row, then extends it with a bare
 * `UPDATE ... WHERE id = ?`. A revoke landing between that read and
 * that write left the extension on a dead row: the route answered
 * ok (and audited `extend_entitlement`), the student who just paid
 * had no access, and the revoked history row was rewritten with the
 * new expiry/granter as if it were live. The insert arm already
 * knew this race — it throws "entitlement grant raced a revoke;
 * retry" when its guarded insert loses — but the extend arm, the
 * one a re-grant actually takes, had no guard at all.
 *
 * The interleaving is forced deterministically: a DB wrapper
 * revokes the standing grant at the exact moment the extend UPDATE
 * is about to run, which is the ordering two admins (or an admin
 * and a retried grant) can produce in production.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Webhook dispatcher remains deferred; main/osler-mu61 untouched.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import {
  grantEntitlement,
  readEntitlementsForUser,
  revokeEntitlement,
  type GrantInput,
} from "../entitlements";

const NOW = 1_790_000_000_000;
const DAY = 86_400_000;

// The production shape (0037 + 0060): scope columns present, so the
// scoped arm of grantEntitlement is the one under test.
beforeEach(async () => {
  await env.DB.prepare("DROP TABLE IF EXISTS entitlements").run();
  await env.DB.prepare(
    `CREATE TABLE entitlements (
      id TEXT PRIMARY KEY,
      subject_type TEXT NOT NULL CHECK (subject_type IN ('user', 'cohort')),
      subject_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('plan', 'pack')),
      item_key TEXT NOT NULL,
      cohort_id TEXT,
      semester_id TEXT,
      source TEXT NOT NULL DEFAULT 'manual',
      note TEXT,
      granted_by TEXT,
      granted_at INTEGER NOT NULL,
      expires_at INTEGER,
      revoked_at INTEGER,
      revoked_by TEXT)`,
  ).run();
  await env.DB.prepare(
    "CREATE UNIQUE INDEX entitlements_live_unique ON entitlements(subject_type, subject_id, kind, item_key, COALESCE(cohort_id, ''), COALESCE(semester_id, '')) WHERE revoked_at IS NULL",
  ).run();
});

const grant = (subjectId: string, days: number): GrantInput => ({
  subjectType: "user",
  subjectId,
  kind: "plan",
  itemKey: "pro",
  cohortId: null,
  semesterId: null,
  note: null,
  expiresAt: NOW + days * DAY,
});

/** A DB that revokes `revokeId` just before the extend UPDATE runs —
 *  the grant has already decided to extend, the write has not landed.
 *  Since efficiency 114 the extend is the grant's first statement
 *  (UPDATE … RETURNING by identity, read back with .first()), so the
 *  revoke is forced on both .run() and .first() of that statement. */
function dbRevokingOnExtend(real: D1Database, revokeId: string): D1Database {
  let done = false;
  const maybeRevoke = async (sql: string) => {
    if (!done && sql.includes("UPDATE entitlements SET expires_at")) {
      done = true;
      await revokeEntitlement(real, revokeId, "admin2", NOW + 1);
    }
  };
  const wrap = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement =>
    ({
      bind: (...args: unknown[]) => wrap(stmt.bind(...args), sql),
      first: async (...args: unknown[]) => {
        await maybeRevoke(sql);
        return (stmt.first as (...a: unknown[]) => unknown)(...args);
      },
      all: (...args: unknown[]) => (stmt.all as (...a: unknown[]) => unknown)(...args),
      raw: (...args: unknown[]) => (stmt.raw as (...a: unknown[]) => unknown)(...args),
      run: async (...args: unknown[]) => {
        await maybeRevoke(sql);
        return (stmt.run as (...a: unknown[]) => unknown)(...args);
      },
    }) as unknown as D1PreparedStatement;
  return {
    prepare: (sql: string) => wrap(real.prepare(sql), sql),
    batch: (stmts: D1PreparedStatement[]) => real.batch(stmts),
  } as unknown as D1Database;
}

describe("grant racing a revoke", () => {
  it("lands a fresh live grant instead of extending the revoked row", async () => {
    const subject = `u-${Math.random().toString(36).slice(2, 10)}`;
    const first = await grantEntitlement(env.DB, grant(subject, 30), {
      id: `ent-${subject}-1`,
      actorId: "admin1",
      nowMs: NOW,
    });
    expect(first.extended).toBe(false);

    // The re-grant sets out to extend the live row; the revoke lands
    // before its extend UPDATE. The answer must be a new live grant, not an
    // "extension" of the row that just died.
    const second = await grantEntitlement(dbRevokingOnExtend(env.DB, first.id), grant(subject, 60), {
      id: `ent-${subject}-2`,
      actorId: "admin1",
      nowMs: NOW + 2,
    });
    expect(second.extended).toBe(false);
    expect(second.id).not.toBe(first.id);

    const live = await readEntitlementsForUser(env.DB, subject, null);
    expect(live).toHaveLength(1);
    expect(live[0].id).toBe(second.id);
    expect(live[0].expires_at).toBe(NOW + 60 * DAY);

    // The revoked row is history: its expiry and granter are the
    // ones it died with, not the re-grant's.
    const dead = await env.DB.prepare("SELECT expires_at, granted_by, revoked_at FROM entitlements WHERE id = ?")
      .bind(first.id)
      .first<{ expires_at: number; granted_by: string; revoked_at: number }>();
    expect(dead?.revoked_at).toBe(NOW + 1);
    expect(dead?.expires_at).toBe(NOW + 30 * DAY);
  });

  it("a plain extend of a still-live grant still extends it", async () => {
    const subject = `u-${Math.random().toString(36).slice(2, 10)}`;
    const first = await grantEntitlement(env.DB, grant(subject, 30), {
      id: `ent-${subject}-1`,
      actorId: "admin1",
      nowMs: NOW,
    });
    const second = await grantEntitlement(env.DB, grant(subject, 60), {
      id: `ent-${subject}-2`,
      actorId: "admin1",
      nowMs: NOW + 2,
    });
    expect(second).toEqual({ id: first.id, extended: true });
    const live = await readEntitlementsForUser(env.DB, subject, null);
    expect(live).toHaveLength(1);
    expect(live[0].expires_at).toBe(NOW + 60 * DAY);
  });
});
