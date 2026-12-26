/**
 * Round 61: a support list whose first page was always empty, an expiry
 * that silently meant "never", and an analysis cursor that skipped flags.
 *
 * 1. GET /v1/support/threads defaulted a missing cursor to "0" and then
 *    filtered `updated_at < 0`, so a signed-in student's first page was
 *    always empty — cross-device thread history (and its messages) never
 *    loaded through this route, and only the legacy ticket fallback
 *    masked it. A malformed cursor landed on the same empty page instead
 *    of being refused, and nextCursor was minted whenever a page was
 *    exactly full, even when the limit+1 probe proved nothing followed.
 * 2. Both token-mint routes and parseGrant turned a present-but-invalid
 *    expiresInDays (garbage, 0, negative, true) into null — a token or a
 *    paid grant that never expires, answering ok. Invites already refuse
 *    exactly this; a fractional token expiry under one day floored to 0
 *    and also became never-expiring.
 * 3. The qbank-analysis flags cursor was the question_id alone, but a
 *    question carries one flag row per code (PK run+question+code).
 *    When a page boundary fell inside one question's flags, the next
 *    page's `question_id > cursor` skipped the rest of that question.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { handleSupportThreadsList } from "../support";
import { parseTokenExpiresInDays } from "../mcp";
import { parseGrant } from "../entitlements";
import { handleQbankAnalysisRoutes } from "../qbank-analysis";

const suffix = crypto.randomUUID().slice(0, 8);
const log = { warn() {}, error() {}, info() {} } as any;
const origin = "https://worker.test";

beforeAll(async () => {
  const db = testEnv.DB;
  for (const t of ["support_threads", "support_messages", "qbank_analysis_flags", "qbank_analysis_runs", "question_banks"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db.prepare(`CREATE TABLE support_threads (id TEXT PRIMARY KEY, user_id TEXT, username TEXT, access_token_hash TEXT, source TEXT, category TEXT, subject TEXT, context TEXT, status TEXT, version INTEGER, created_at INTEGER, updated_at INTEGER, resolved_at INTEGER, deleted_at INTEGER, ticket_no INTEGER, cohort_id TEXT)`).run();
  await db.prepare(`CREATE TABLE support_messages (id TEXT PRIMARY KEY, thread_id TEXT, author_type TEXT, author_id TEXT, message TEXT, created_at INTEGER, deleted_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE question_banks (id TEXT PRIMARY KEY, cohort_id TEXT)`).run();
  await db.prepare(`CREATE TABLE qbank_analysis_runs (id TEXT PRIMARY KEY, bank_id TEXT)`).run();
  await db.prepare(`CREATE TABLE qbank_analysis_flags (run_id TEXT NOT NULL, question_id TEXT NOT NULL, code TEXT NOT NULL, probability REAL, margin REAL, reason TEXT NOT NULL, payload TEXT, status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, updated_by TEXT, PRIMARY KEY (run_id, question_id, code))`).run();
});

/* ── 1. support threads first page ──────────────────────────────── */

describe("signed-in support thread list", () => {
  const userId = `r61-user-${suffix}`;

  async function list(query: string) {
    const res = await handleSupportThreadsList(
      new Request(`${origin}/v1/support/threads${query}`),
      { DB: testEnv.DB } as any,
      { user: { id: userId } } as any,
      origin,
      log,
    );
    return { status: res.status, json: (await res.json().catch(() => null)) as any };
  }

  it("returns the first page without a cursor, then pages without loss", async () => {
    const db = testEnv.DB;
    const base = 1_800_000_000_000;
    // Two threads share an updated_at so the id tiebreak is exercised.
    const rows: Array<[string, number]> = [
      [`t-a-${suffix}`, base + 3000],
      [`t-b-${suffix}`, base + 2000],
      [`t-c-${suffix}`, base + 2000],
      [`t-d-${suffix}`, base + 1000],
    ];
    for (const [id, updatedAt] of rows) {
      await db.prepare("INSERT INTO support_threads (id, user_id, source, category, subject, status, version, created_at, updated_at) VALUES (?,?, 'app', 'bug', ?, 'open', 1, ?, ?)")
        .bind(id, userId, id, updatedAt, updatedAt).run();
    }
    await db.prepare("INSERT INTO support_messages (id, thread_id, author_type, message, created_at) VALUES (?, ?, 'user', 'hello', ?)")
      .bind(`m-${suffix}`, rows[0][0], base + 3000).run();

    const first = await list("?limit=2");
    expect(first.status).toBe(200);
    // updated_at DESC, id DESC: t-c precedes t-b at the shared stamp.
    expect(first.json.threads.map((t: any) => t.id)).toEqual([rows[0][0], rows[2][0]]);
    expect(first.json.threads[0].messages).toHaveLength(1);
    expect(first.json.nextCursor).toBeTruthy();

    const second = await list(`?limit=2&cursor=${encodeURIComponent(first.json.nextCursor)}`);
    expect(second.status).toBe(200);
    expect(second.json.threads.map((t: any) => t.id)).toEqual([rows[1][0], rows[3][0]]);
    // Exactly full but nothing follows: no cursor, no empty extra page.
    expect(second.json.nextCursor).toBeNull();
  });

  it("refuses a malformed cursor instead of answering an empty page", async () => {
    for (const cursor of ["garbage", "0", "-5:x", "1.5:x", "123:", ":x"]) {
      const res = await list(`?cursor=${encodeURIComponent(cursor)}`);
      expect(res.status, cursor).toBe(400);
    }
  });
});

/* ── 2. expiry that meant never ─────────────────────────────────── */

describe("expiresInDays is validated, not silently dropped", () => {
  it("token expiry: absent/null means never, anything else must be real", () => {
    expect(parseTokenExpiresInDays(undefined)).toEqual({ ok: true, days: null });
    expect(parseTokenExpiresInDays(null)).toEqual({ ok: true, days: null });
    expect(parseTokenExpiresInDays(30)).toEqual({ ok: true, days: 30 });
    // Half a day is a real expiry, not a floor to never.
    expect(parseTokenExpiresInDays(0.5)).toEqual({ ok: true, days: 0.5 });
    for (const bad of ["tomorrow", "", true, {}, [], 0, -1, Number.NaN, Number.POSITIVE_INFINITY, 3651]) {
      expect(parseTokenExpiresInDays(bad).ok, String(bad)).toBe(false);
    }
  });

  it("grant expiry: present-but-invalid is refused like an invite's", () => {
    const billing = { plans: [{ id: "pro" }] } as any;
    const nowMs = 1_800_000_000_000;
    const grant = (expiresInDays: unknown) =>
      parseGrant({ subjectType: "user", subjectId: "u1", kind: "plan", planId: "pro", expiresInDays }, billing, nowMs);
    expect(grant(undefined).ok).toBe(true);
    expect(grant(null).ok).toBe(true);
    const ok = grant(30);
    expect(ok.ok && ok.value.expiresAt).toBe(nowMs + 30 * 86_400_000);
    for (const bad of ["tomorrow", "", true, {}, 0, -1, Number.NaN]) {
      expect(grant(bad).ok, String(bad)).toBe(false);
    }
  });
});

/* ── 3. analysis flags cursor ───────────────────────────────────── */

describe("qbank-analysis flags paging", () => {
  it("does not skip a question's remaining flags at a page boundary", async () => {
    const db = testEnv.DB;
    const bankId = `bank-${suffix}`;
    const runId = `run-${suffix}`;
    await db.prepare("INSERT INTO question_banks (id, cohort_id) VALUES (?, 'default')").bind(bankId).run();
    await db.prepare("INSERT INTO qbank_analysis_runs (id, bank_id) VALUES (?, ?)").bind(runId, bankId).run();
    // q1 carries three flags; a limit-2 page boundary falls inside it.
    const flags: Array<[string, string]> = [
      ["q1", "answer_key"],
      ["q1", "item_defect"],
      ["q1", "no_explanation"],
      ["q2", "answer_key"],
    ];
    for (const [questionId, code] of flags) {
      await db.prepare("INSERT INTO qbank_analysis_flags (run_id, question_id, code, reason, status, created_at, updated_at) VALUES (?, ?, ?, 'r', 'open', 1, 1)")
        .bind(runId, questionId, code).run();
    }

    async function page(cursor?: string) {
      const url = new URL(`${origin}/v1/admin/qbank-analysis/runs/${runId}/flags?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      const res = await handleQbankAnalysisRoutes({
        request: new Request(url.toString()),
        env: { DB: db },
        url,
        origin,
        log,
        isAdmin: true,
        userId: "admin-1",
        json: (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } }),
        readJson: async () => ({}),
        now: () => Date.now(),
        newId: () => crypto.randomUUID(),
        auditLog: async () => {},
        decryptField: async () => null,
        cohort: "default",
        cohortDefault: "default",
      } as any);
      return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any };
    }

    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 5; i++) {
      const res = await page(cursor);
      expect(res.status).toBe(200);
      seen.push(...res.json.flags.map((f: any) => `${f.question_id}:${f.code}`));
      if (!res.json.nextCursor) break;
      cursor = res.json.nextCursor;
    }
    expect(seen).toEqual(["q1:answer_key", "q1:item_defect", "q1:no_explanation", "q2:answer_key"]);
  });
});
