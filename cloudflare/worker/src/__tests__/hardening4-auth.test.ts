/**
 * Round-4 hardening proofs (auth / session / sync / cohort).
 *
 * The one-time login code's attempt cap was a read-modify-write: spend
 * read `attempts`, compared the guess, then wrote `attempts + 1` back as
 * an absolute value. Guesses fired in parallel all read the same count
 * and all wrote the same next count, so the five-guess cap the module
 * promises ("5/10^6 per code") only held for a polite, sequential
 * attacker. The per-IP bucket on the verify route does not close it:
 * rotating addresses (or isolates) is exactly the distributed shape the
 * D1 lockout exists for on the password path, and the invite claim and
 * login-failure counter beside this code are both single-statement
 * atomic increments. The code counter was the odd one out.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import {
  LOGIN_CODE_MAX_ATTEMPTS,
  issueLoginCode,
  spendLoginCode,
} from "../login-codes";
import { loginFailureRecord, loginLockoutCheck } from "../rate-limit";

const db = () => (env as any).DB as D1Database;

beforeEach(async () => {
  await db().prepare("DROP TABLE IF EXISTS login_codes").run();
  await db()
    .prepare(
      `CREATE TABLE login_codes (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, purpose TEXT NOT NULL
          CHECK (purpose IN ('login', 'verify_address')),
        code_hash TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER NOT NULL, consumed_at INTEGER, created_at INTEGER NOT NULL)`,
    )
    .run();
});

describe("login-code attempt cap under parallel guessing", () => {
  it("counts every parallel wrong guess, so the cap still kills the code", async () => {
    const issued = await issueLoginCode(db(), { userId: "u1", purpose: "login", nowMs: 1_000 });
    const code = (issued as { code: string }).code;
    const wrong = code === "000000" ? "111111" : "000000";

    const guesses = await Promise.all(
      Array.from({ length: 20 }, () =>
        spendLoginCode(db(), { userId: "u1", purpose: "login", code: wrong, nowMs: 1_001 }),
      ),
    );

    // At most the cap's worth of guesses may be compared against the code;
    // the rest are refused without a comparison ever happening.
    const compared = guesses.filter((g) => !g.ok && g.reason === "mismatch");
    expect(compared.length).toBeLessThanOrEqual(LOGIN_CODE_MAX_ATTEMPTS);
    expect(guesses.every((g) => !g.ok)).toBe(true);

    const row = await db()
      .prepare("SELECT attempts, consumed_at FROM login_codes WHERE user_id = ?")
      .bind("u1")
      .first<{ attempts: number; consumed_at: number | null }>();
    expect(row!.attempts).toBe(LOGIN_CODE_MAX_ATTEMPTS);
    expect(row!.consumed_at).not.toBeNull();

    // And the right code is dead afterwards, exactly as after five
    // sequential wrong guesses.
    const right = await spendLoginCode(db(), { userId: "u1", purpose: "login", code, nowMs: 1_002 });
    expect(right.ok).toBe(false);
  });

  it("still lets the right code in on the last allowed attempt", async () => {
    const issued = await issueLoginCode(db(), { userId: "u1", purpose: "login", nowMs: 1_000 });
    const code = (issued as { code: string }).code;
    const wrong = code === "000000" ? "111111" : "000000";

    for (let i = 1; i < LOGIN_CODE_MAX_ATTEMPTS; i += 1) {
      expect(
        await spendLoginCode(db(), { userId: "u1", purpose: "login", code: wrong, nowMs: 1_000 + i }),
      ).toEqual({ ok: false, reason: "mismatch" });
    }
    expect(
      (await spendLoginCode(db(), { userId: "u1", purpose: "login", code, nowMs: 1_010 })).ok,
    ).toBe(true);
  });
});

describe("login lockout rows", () => {
  beforeEach(async () => {
    await db().prepare("DROP TABLE IF EXISTS login_failures").run();
    await db()
      .prepare(
        `CREATE TABLE login_failures (
          identifier TEXT NOT NULL, ip TEXT NOT NULL,
          failures INTEGER NOT NULL DEFAULT 0, locked_until INTEGER,
          updated_at INTEGER NOT NULL, PRIMARY KEY (identifier, ip))`,
      )
      .run();
  });

  it("never stores an identifier longer than any account can have", async () => {
    // A username is at most 32 chars and an email at most 254, so a longer
    // identifier can never match an account — but the lockout recorded it
    // verbatim, one permanent row per invented megabyte-long identifier.
    const huge = "a".repeat(5_000);
    await loginFailureRecord({ DB: db() } as any, huge, "203.0.113.7");
    const rows = await db().prepare("SELECT COUNT(*) AS n FROM login_failures").first<{ n: number }>();
    expect(rows!.n).toBe(0);
    expect(await loginLockoutCheck({ DB: db() } as any, huge, "203.0.113.7")).toBe(true);

    // An ordinary identifier still records and locks as before.
    await loginFailureRecord({ DB: db() } as any, "student@example.com", "203.0.113.7");
    const kept = await db().prepare("SELECT COUNT(*) AS n FROM login_failures").first<{ n: number }>();
    expect(kept!.n).toBe(1);
  });
});
