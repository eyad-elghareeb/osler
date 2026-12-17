import { describe, it, expect } from "vitest";
import { revokeOtherRefreshTokens } from "../index";

// "Sign out all other devices" must not sign out this one.
//
// The helper used to keep the caller's refresh token only when the client sent
// its raw token; with no raw token it fell through to a blanket revoke of every
// row, including the one backing the device making the request. The session
// binding is what closes that hole, so these tests pin the statement it emits:
// it always excludes the caller's session, and only the password-change path
// (no session id) revokes broadly.

function captureDb() {
  const calls: { sql: string; args: unknown[] }[] = [];
  const env = {
    DB: {
      prepare: (sql: string) => ({
        bind: (...args: unknown[]) => ({
          run: async () => {
            calls.push({ sql, args });
            return { meta: { changes: 0 } };
          },
        }),
      }),
    },
  } as any;
  return { env, calls };
}

describe("revokeOtherRefreshTokens", () => {
  it("keeps the caller's session when the raw token is missing", async () => {
    const { env, calls } = captureDb();
    await revokeOtherRefreshTokens(env, "user-1", undefined, "session-mine");
    expect(calls).toHaveLength(1);
    const [{ sql, args }] = calls;
    // The blanket statement that started this bug must be gone.
    expect(sql).not.toMatch(/revoked_at IS NULL"$/);
    expect(sql).toContain("session_id IS NULL OR session_id != ?");
    expect(args[0]).toEqual(expect.any(Number)); // revoked_at
    expect(args[1]).toBe("user-1");
    expect(args[2]).toBe(""); // no raw token: matches no row, keeps nothing extra
    expect(args[3]).toBe("session-mine");
  });

  it("keeps the caller's row by hash as well when the raw token is sent", async () => {
    const { env, calls } = captureDb();
    const raw = "r".repeat(48);
    await revokeOtherRefreshTokens(env, "user-1", raw, "session-mine");
    const [{ sql, args }] = calls;
    expect(sql).toContain("token_hash != ?");
    expect(args[2]).toEqual(expect.stringMatching(/^[A-Za-z0-9_-]{43}$/)); // base64url sha-256, not the raw token
    expect(args[2]).not.toBe(raw);
    expect(args[3]).toBe("session-mine");
  });

  it("still revokes broadly for the password-change path", async () => {
    const { env, calls } = captureDb();
    await revokeOtherRefreshTokens(env, "user-1");
    const [{ args }] = calls;
    // Empty keep-values match no row, so every token is revoked and the fresh
    // pair minted right after the call is the only live one.
    expect(args[2]).toBe("");
    expect(args[3]).toBe("");
  });
});
