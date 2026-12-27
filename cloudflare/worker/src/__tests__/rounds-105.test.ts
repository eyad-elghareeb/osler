/**
 * Round 105 (optional-body doors): refuse, never widen to the default.
 *
 * Three admin doors read an optional field as "absent" whenever it was
 * present but unusable, and then ran the default action answering ok:
 *
 * - POST /v1/admin/search/reindex: `category: 123` / `["qbank"]` /
 *   `null` / `""` reindexed EVERY category (the D1-write burn the
 *   per-category button exists to avoid), because only a non-empty
 *   string narrowed the list.
 * - POST /v1/admin/email/test: `to: 123` / `["a@b.c"]` / `""` sent the
 *   test mail to the acting admin's own address instead of refusing —
 *   a send nobody addressed.
 * - POST/PATCH bank questions: the editor candidate String()/Number()-
 *   coerced stem/options/correct/tags (`correct: [true]` stored answer
 *   1, `stem: ["x"]` stored "x"), stored any status word verbatim
 *   (`status: "garbage"` — invisible to students, unfilterable in the
 *   admin list), and bound non-string explanation/difficulty/chapter
 *   straight at D1. Beside it the admin question list validated its
 *   `status` filter against the BANK statuses (draft/open/closed), so
 *   `status=published` — the only other question status the editor
 *   mints — refused, while `status=open` listed nothing answering ok.
 *
 * Absent keeps each documented default (all categories, own address,
 * draft). Every other present spelling is a 400 before any refresh,
 * send or write.
 */
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleAdmin } from "../admin";
import { ensureQuestionBankSchema, handleQuestionBankRoutes } from "../question-banks";

const origin = "https://worker.test";
const log = { requestId: "r105", info() {}, warn() {}, error() {} } as any;
const session = { user: { id: "admin-1", username: "admin-1", role: "admin", email: "admin@example.com" } } as any;

async function adminPost(path: string, body: unknown, extraEnv: Record<string, unknown> = {}) {
  const url = new URL(`${origin}${path}`);
  const res = await handleAdmin(
    new Request(url.toString(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    extraEnv as any,
    session, url, origin, log, { waitUntil() {} } as any,
  );
  return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any };
}

describe("search reindex category must name a category or be omitted", () => {
  it("refuses a present-but-unusable category instead of reindexing all", async () => {
    for (const category of [123, true, null, ["qbank"], { name: "qbank" }, "", "   "]) {
      const res = await adminPost("/v1/admin/search/reindex", { category });
      expect(res.status, `category=${JSON.stringify(category)}`).toBe(400);
      expect(res.json.error).toContain("category must name a search category or be omitted");
    }
  });

  it("absent still means every category, a named one still narrows", async () => {
    const all = await adminPost("/v1/admin/search/reindex", {});
    expect(all.status).toBe(200);
    expect(all.json.results).toHaveLength(3);
    const one = await adminPost("/v1/admin/search/reindex", { category: "qbank" });
    expect(one.status).toBe(200);
    expect(one.json.results).toHaveLength(1);
    expect(one.json.results[0].category).toBe("qbank");
  });
});

describe("email test recipient must name an address or be omitted", () => {
  function mailEnv(sent: string[]) {
    return {
      APP_ORIGIN: origin,
      EMAIL_FROM: "osler@example.com",
      EMAIL_SEND: {
        send: async (message: { to: string }) => {
          sent.push(message.to);
          return { messageId: "m1" };
        },
      },
    };
  }

  it("refuses a present-but-unusable recipient and sends nothing", async () => {
    for (const to of [123, true, null, ["other@example.com"], { address: "other@example.com" }, "", "   "]) {
      const sent: string[] = [];
      const res = await adminPost("/v1/admin/email/test", { to }, mailEnv(sent));
      expect(res.status, `to=${JSON.stringify(to)}`).toBe(400);
      expect(res.json.error).toContain("Invalid email address");
      expect(sent).toEqual([]);
    }
  });

  it("a duplicate recipient key refuses instead of sending to the admin", async () => {
    const sent: string[] = [];
    const url = new URL(`${origin}/v1/admin/email/test`);
    // The refusal propagates to the fetch entry, which answers it as
    // its own 400 — the point here is it is not swallowed into a send.
    await expect(handleAdmin(
      new Request(url.toString(), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"to":"other@example.com","to":"third@example.com"}',
      }),
      mailEnv(sent) as any,
      session, url, origin, log, { waitUntil() {} } as any,
    )).rejects.toMatchObject({ status: 400 });
    expect(sent).toEqual([]);
  });

  it("absent still sends to the acting admin, a named address still wins", async () => {
    const sent: string[] = [];
    const own = await adminPost("/v1/admin/email/test", {}, mailEnv(sent));
    expect(own.status).toBe(200);
    const named = await adminPost("/v1/admin/email/test", { to: "other@example.com" }, mailEnv(sent));
    expect(named.status).toBe(200);
    expect(sent).toEqual(["admin@example.com", "other@example.com"]);
  });
});

/* ── Bank question editor ─────────────────────────────────────────── */

const suffix = crypto.randomUUID();
let clock = Date.now();
let bank: any;

async function bankCall(method: string, path: string, body?: unknown) {
  const request = new Request(`https://worker.test${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const res = await handleQuestionBankRoutes({
    request,
    env,
    url: new URL(request.url),
    origin,
    log: { requestId: suffix },
    isAdmin: true,
    userId: "admin-1",
    json: (payload: unknown, status = 200) => Response.json(payload as any, { status }),
    readJson: (req: Request) => req.json(),
    r2Get: async () => null,
    auditLog: async () => {},
    now: () => clock,
    cohort: "default",
    cohortDefault: "default",
    newId: () => `qb-${crypto.randomUUID()}`,
  } as any);
  return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any };
}

const GOOD = { stem: "Stem?", options: ["A", "B"], correct: [0], status: "published" };

beforeEach(async () => {
  await ensureQuestionBankSchema(env.DB);
  clock += 1_000;
  const slug = `r105-${crypto.randomUUID().slice(0, 8)}`;
  const res = await bankCall("POST", "/v1/admin/question-banks", {
    slug, name: "Round 105", tableName: `bank_${slug.replace(/-/g, "_")}`,
  });
  bank = res.json.bank;
});

afterEach(async () => {
  await env.DB.prepare(`DROP TABLE IF EXISTS ${bank?.tableName ?? "none"}`).run();
  await env.DB.prepare("DELETE FROM question_banks WHERE id = ?").bind(bank?.id ?? "").run();
});

async function questionCount(): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${bank.tableName}`).first<any>();
  return Number(row?.n ?? 0);
}

describe("bank question editor refuses reinterpreted fields", () => {
  it("refuses a status the editor never mints, and stores nothing", async () => {
    for (const status of ["garbage", "open", "closed", "Published", "", null, 123, ["published"]]) {
      const res = await bankCall("POST", `/v1/admin/question-banks/${bank.id}/questions`, { ...GOOD, status });
      expect(res.status, `status=${JSON.stringify(status)}`).toBe(400);
      expect(res.json.code).toBe("invalid_status");
    }
    expect(await questionCount()).toBe(0);
  });

  it("refuses coerced stem/options/correct/tags instead of storing the coercion", async () => {
    const bad: Array<Record<string, unknown>> = [
      { stem: ["Stem?"] },
      { stem: 123 },
      { options: [1, true] },
      { options: "A" },
      { correct: ["0"] },
      { correct: [true] },
      { correct: "0" },
      { tags: [1, true] },
      { tags: "cardio" },
    ];
    for (const patch of bad) {
      const res = await bankCall("POST", `/v1/admin/question-banks/${bank.id}/questions`, { ...GOOD, ...patch });
      expect(res.status, JSON.stringify(patch)).toBe(400);
    }
    expect(await questionCount()).toBe(0);
  });

  it("refuses non-string text fields and non-integer type/index", async () => {
    const bad: Array<Record<string, unknown>> = [
      { explanation: 123 },
      { difficulty: { level: "easy" } },
      { chapter: ["cardio"] },
      { parentQId: 123 },
      { questionType: "2" },
      { questionType: 1.5 },
      { itemIndex: "1" },
      { itemIndex: -1 },
    ];
    for (const patch of bad) {
      const res = await bankCall("POST", `/v1/admin/question-banks/${bank.id}/questions`, { ...GOOD, ...patch });
      expect(res.status, JSON.stringify(patch)).toBe(400);
    }
    expect(await questionCount()).toBe(0);
  });

  it("a well-formed question still saves, absent status still drafts", async () => {
    const published = await bankCall("POST", `/v1/admin/question-banks/${bank.id}/questions`, GOOD);
    expect(published.status).toBe(201);
    const { status: _dropped, ...noStatus } = GOOD;
    const draft = await bankCall("POST", `/v1/admin/question-banks/${bank.id}/questions`, { ...noStatus, stem: "Other?" });
    expect(draft.status).toBe(201);
    expect(draft.json.question.status).toBe("draft");
    expect(await questionCount()).toBe(2);
  });

  it("the admin list filters by question status, not bank status", async () => {
    await bankCall("POST", `/v1/admin/question-banks/${bank.id}/questions`, GOOD);
    const published = await bankCall("GET", `/v1/admin/question-banks/${bank.id}/questions?status=published`);
    expect(published.status).toBe(200);
    expect(published.json.total).toBe(1);
    for (const status of ["open", "closed", "garbage"]) {
      const res = await bankCall("GET", `/v1/admin/question-banks/${bank.id}/questions?status=${status}`);
      expect(res.status, `status=${status}`).toBe(400);
    }
  });
});
