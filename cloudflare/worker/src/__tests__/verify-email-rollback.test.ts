import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../email", () => ({
  sendEmail: vi.fn(),
  emailProviderReady: () => true,
  emailProviderName: () => "test",
  verifyEmail: () => ({ html: "<p>verify</p>", text: "verify" }),
  passwordResetEmail: vi.fn(),
  testEmail: vi.fn(),
}));

import { sendEmail } from "../email";
import { issueVerifyEmail } from "../index";

interface Row { id: string; email: string; usedAt: number | null }

function makeEnv(existingId: string | null, throwOnUpdate = false, existingEmail = "student@example.com") {
  const rows = new Map<string, Row>();
  if (existingId) rows.set(existingId, { id: existingId, email: existingEmail, usedAt: null });
  const prepare = (sql: string) => ({
    bind: (...args: any[]) => ({
      async run() {
        if (sql.startsWith("INSERT")) { rows.set(String(args[0]), { id: String(args[0]), email: String(args[3]), usedAt: null }); return { meta: { changes: 1 } }; }
        else if (sql.startsWith("DELETE")) rows.delete(String(args[0]));
        else if (sql.startsWith("UPDATE")) {
          if (throwOnUpdate) throw new Error("revoke failed");
          const row = rows.get(String(args[1]));
          if (row) row.usedAt = Number(args[0]);
        }
      },
      async first() {
        if (sql.startsWith("SELECT id")) {
          // Only filter by email when the SQL actually carries `email = ?` —
          // this keeps the test honest: reverting that predicate makes the
          // stale-email case fail instead of silently passing.
          const filtersEmail = /email\s*=\s*\?/.test(sql);
          for (const row of rows.values()) {
            if (row.usedAt == null && (!filtersEmail || row.email === String(args[1]).toLowerCase())) return { id: row.id };
          }
          return null;
        }
        return null;
      },
    }),
  });
  return { env: { CONTENT: { get: async () => null }, DB: { prepare }, APP_ORIGIN: "https://school.test" } as any, rows };
}

describe("issueVerifyEmail rollback", () => {
  beforeEach(() => vi.resetAllMocks());

  it("deletes the undelivered token when sendEmail throws, keeping the old link", async () => {
    vi.mocked(sendEmail).mockRejectedValueOnce(new Error("relay down"));
    const { env, rows } = makeEnv("old-token");
    expect(await issueVerifyEmail(env, "u1", " Student@Example.com ", true)).toBe(false);
    expect([...rows.keys()]).toEqual(["old-token"]);
    expect(rows.get("old-token")!.usedAt).toBeNull();
  });

  it("deletes the undelivered token on a non-2xx provider response", async () => {
    vi.mocked(sendEmail).mockResolvedValueOnce({ ok: false } as Response);
    const { env, rows } = makeEnv("old-token");
    expect(await issueVerifyEmail(env, "u1", "student@example.com", true)).toBe(false);
    expect([...rows.keys()]).toEqual(["old-token"]);
  });

  it("revokes the old token only after successful delivery", async () => {
    vi.mocked(sendEmail).mockResolvedValueOnce({ ok: true } as Response);
    const { env, rows } = makeEnv("old-token");
    expect(await issueVerifyEmail(env, "u1", "student@example.com", true)).toBe(true);
    expect(rows.size).toBe(2);
    expect(rows.get("old-token")!.usedAt).not.toBeNull();
  });

  it("keeps the delivered link when the secondary revoke throws", async () => {
    vi.mocked(sendEmail).mockResolvedValueOnce({ ok: true } as Response);
    const { env, rows } = makeEnv("old-token", true);
    await issueVerifyEmail(env, "u1", "student@example.com", true);
    const delivered = [...rows.values()].find((r) => r.id !== "old-token");
    expect(delivered).toBeDefined();
    expect(delivered!.usedAt).toBeNull();
  });

  it("does not reuse a live token issued for a different email address", async () => {
    vi.mocked(sendEmail).mockResolvedValueOnce({ ok: true } as Response);
    const { env, rows } = makeEnv("old-token", false, "old@example.com");
    expect(await issueVerifyEmail(env, "u1", "new@example.com")).toBe(true);
    // A fresh link was mailed for the new address.
    expect(vi.mocked(sendEmail)).toHaveBeenCalledTimes(1);
    expect([...rows.values()].some((r) => r.email === "new@example.com")).toBe(true);
  });

  it("reuses a live link without mailing or minting a new token", async () => {
    const { env, rows } = makeEnv("old-token");
    expect(await issueVerifyEmail(env, "u1", "student@example.com")).toBe(true);
    expect(vi.mocked(sendEmail)).not.toHaveBeenCalled();
    expect(rows.size).toBe(1);
  });
});
