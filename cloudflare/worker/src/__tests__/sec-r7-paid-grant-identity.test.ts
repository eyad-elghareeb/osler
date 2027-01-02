/**
 * Security round 7 (paid/billing/cohort): one purchase, two spellings,
 * and a revocation that revoked only one of them.
 *
 * A cohort-subject grant means the same thing with `cohort_id` NULL
 * (the MCP / instance-door spelling: the subject already scopes it)
 * and with `cohort_id` set to the subject (the batch-panel spelling,
 * which stamps the effective cohort on the row). The live-row unique
 * index and the extend-by-identity update both keyed on the raw
 * column, so granting the same pack to the same cohort through the
 * two doors stacked TWO live rows — and revoking one answered ok
 * while the twin kept the pack open for the whole cohort.
 *
 * The user-grant twin is the semester-only spelling: the panel
 * derives the cohort from the semester registry, the MCP door stored
 * `cohort_id` NULL beside the (globally unique) semester id. Same
 * resolution, different identity, same split.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import {
  grantEntitlement,
  parseBillingSettings,
  parseGrant,
  readEntitlementsForUser,
  resolveAccess,
  revokeEntitlement,
  type GrantInput,
} from "../entitlements";

const NOW = 1_790_000_000_000;
const BILLING = parseBillingSettings({
  plans: [{ id: "pro", name: "Pro", priceLabel: "2 USD", packIds: ["qbank/cardio"] }],
  paidPacks: ["qbank/cardio"],
});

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

let seq = 0;
const grant = (input: GrantInput) =>
  grantEntitlement(env.DB, input, { id: `g${++seq}`, actorId: "admin1", nowMs: NOW });

const cohortPack = (cohortId: string | null): GrantInput => ({
  subjectType: "cohort", subjectId: "61", kind: "pack", itemKey: "qbank/cardio",
  cohortId, semesterId: null, note: null, expiresAt: null,
});

async function liveRows() {
  const rows = await env.DB.prepare(
    "SELECT id, cohort_id, semester_id FROM entitlements WHERE revoked_at IS NULL ORDER BY id",
  ).all<{ id: string; cohort_id: string | null; semester_id: string | null }>();
  return rows.results ?? [];
}

describe("one paid grant has one identity across doors", () => {
  it("a cohort grant through the null-cohort door and the stamped door is one row", async () => {
    // MCP / instance door: cohort subject, cohort_id left NULL.
    const first = await grant(cohortPack(null));
    // Batch panel: the same grant with the effective cohort stamped.
    const second = await grant(cohortPack("61"));
    expect(second.extended).toBe(true);
    expect(second.id).toBe(first.id);
    expect(await liveRows()).toHaveLength(1);

    // And revoking it actually closes the pack for the cohort.
    expect(await revokeEntitlement(env.DB, first.id, "admin1", NOW)).toBe(true);
    const access = resolveAccess(await readEntitlementsForUser(env.DB, "u1", "61", null), BILLING, NOW);
    expect(access.packs.has("qbank/cardio")).toBe(false);
  });

  it("revoking one of an already-split cohort twin kills both spellings", async () => {
    // Rows written before the fix: both spellings live at once.
    for (const [id, cohortId] of [["twin-null", null], ["twin-stamped", "61"]] as const) {
      await env.DB.prepare(
        "INSERT INTO entitlements (id, subject_type, subject_id, kind, item_key, cohort_id, granted_at) VALUES (?, 'cohort', '61', 'pack', 'qbank/cardio', ?, ?)",
      ).bind(id, cohortId, NOW).run();
    }
    expect(await revokeEntitlement(env.DB, "twin-stamped", "admin1", NOW)).toBe(true);
    expect(await liveRows()).toHaveLength(0);
    const access = resolveAccess(await readEntitlementsForUser(env.DB, "u1", "61", null), BILLING, NOW);
    expect(access.packs.has("qbank/cardio")).toBe(false);
  });

  it("a semester grant with and without its cohort is one row, revoked together", async () => {
    const base: GrantInput = {
      subjectType: "user", subjectId: "u1", kind: "pack", itemKey: "qbank/cardio",
      cohortId: "61", semesterId: "61-s10", note: null, expiresAt: null,
    };
    const first = await grant(base);
    // The semester-only spelling: semester ids are global, so this
    // resolved in exactly the same slice — as a second live row.
    const second = await grant({ ...base, cohortId: null });
    expect(second.extended).toBe(true);
    expect(second.id).toBe(first.id);
    expect(await liveRows()).toHaveLength(1);

    // An already-split pair revokes together too.
    await env.DB.prepare(
      "INSERT INTO entitlements (id, subject_type, subject_id, kind, item_key, cohort_id, semester_id, granted_at) VALUES ('twin-sem', 'user', 'u1', 'pack', 'qbank/cardio', NULL, '61-s10', ?)",
    ).bind(NOW).run();
    expect(await revokeEntitlement(env.DB, first.id, "admin1", NOW)).toBe(true);
    expect(await liveRows()).toHaveLength(0);
  });

  it("parseGrant canonicalises a cohort subject instead of storing a dead spelling", () => {
    const parsed = parseGrant(
      { subjectType: "cohort", subjectId: "B61", kind: "pack", packId: "qbank/cardio" }, BILLING, NOW,
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.subjectId).toBe("b61");
      expect(parsed.value.cohortId).toBe("b61");
    }
    // A subject that is not a cohort slug at all refuses, rather than
    // answering ok for a grant no reader can ever match.
    expect(parseGrant(
      { subjectType: "cohort", subjectId: "b 61", kind: "pack", packId: "qbank/cardio" }, BILLING, NOW,
    ).ok).toBe(false);
  });
});
