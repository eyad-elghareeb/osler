import { describe, expect, it } from "vitest";
import { handleAiRoutes, type AiRouteCtx } from "../ai";

// The admin panel's usage chart, as a route: the days it asks for, the order
// it gets them in, and who may ask. The series is read from the same ledger the
// spending caps enforce, so the test asserts the read goes through that ledger
// rather than through anything new.

function ctxFor(opts: {
  isAdmin?: boolean;
  query?: string;
  ledger?: Record<string, number>;
  cap?: number | null;
}): { ctx: AiRouteCtx; reads: Array<{ prefix: string; from: string; to: string }> } {
  const reads: Array<{ prefix: string; from: string; to: string }> = [];
  const ledger = opts.ledger ?? {};
  const path = `/v1/admin/ai/usage/daily${opts.query ?? ""}`;
  const url = new URL(`https://school.example${path}`);
  const ctx = {
    request: new Request(url.toString(), { method: "GET" }),
    env: { DB: {} } as any,
    session: { user: { id: "admin-1", username: "eyad" } },
    url,
    origin: "https://school.example",
    log: { warn() {}, error() {}, info() {} },
    isAdmin: opts.isAdmin ?? true,
    isAdminOrContent: opts.isAdmin ?? true,
    ip: "203.0.113.9",
    json: (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } }),
    readJson: (request: Request) => request.json() as Promise<any>,
    rateLimit: () => true,
    rateLimitUser: () => true,
    readDailyCounter: async () => 0,
    bumpDailyCounter: async () => undefined,
    sumDailyCounters: async (_env: any, prefix: string, from: string, to: string) => {
      reads.push({ prefix, from, to });
      return ledger[`${prefix}${from}`] ?? 0;
    },
    sumDailyCountersByDay: async (_env: any, prefix: string, from: string, to: string) => {
      reads.push({ prefix, from, to });
      const byDay = new Map<string, number>();
      for (const [key, value] of Object.entries(ledger)) {
        if (!key.startsWith(prefix)) continue;
        const day = key.slice(prefix.length);
        if (day >= from && day <= to) byDay.set(day, value);
      }
      return byDay;
    },
    auditLog: async () => undefined,
    waitUntil: () => undefined,
    readConfig: async () => ({
      ai: { caps: { instanceUsdPerDay: opts.cap === undefined ? 8 : opts.cap, instanceUsdPerMonth: 120, studentUsdPerDay: 0.25 } },
    }),
    mcpHost: {} as any,
  } as AiRouteCtx;
  ctx.readDailyCounterStrict = ctx.readDailyCounter;
  ctx.sumDailyCountersByDayStrict = ctx.sumDailyCountersByDay;
    ctx.sumDailyCountersStrict = ctx.sumDailyCounters;
  return { ctx, reads };
}

describe("GET /v1/admin/ai/usage/daily", () => {
  it("returns one entry per day, oldest first, ending today", async () => {
    const { ctx } = ctxFor({});
    const response = await handleAiRoutes(ctx);
    const body = (await response!.json()) as any;
    expect(response!.status).toBe(200);
    expect(body.days).toHaveLength(14);
    expect(body.days[13].day).toBe(new Date().toISOString().slice(0, 10));
    const sorted = [...body.days.map((d: any) => d.day)].sort();
    expect(body.days.map((d: any) => d.day)).toEqual(sorted);
  });

  it("reads each day from the instance cost ledger, and converts micros to dollars", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const { ctx, reads } = ctxFor({ ledger: { [`ai_cost_micros_inst:${today}`]: 2_500_000 } });
    const body = (await (await handleAiRoutes(ctx))!.json()) as any;
    expect(body.days[13].usd).toBeCloseTo(2.5, 5);
    // The cap enforces this prefix; the chart reads the same one.
    expect(reads.every((read) => read.prefix === "ai_cost_micros_inst:" || read.prefix === "ai_tokens_inst:")).toBe(true);
    // One grouped scan per prefix for the whole window, not one per day.
    expect(reads).toHaveLength(2);
  });

  it("carries the daily cap so the bar has a line to reach", async () => {
    const { ctx } = ctxFor({ cap: 8 });
    const body = (await (await handleAiRoutes(ctx))!.json()) as any;
    expect(body.capUsdPerDay).toBe(8);
  });

  it("clamps the window instead of trusting the query", async () => {
    const wide = (await (await handleAiRoutes(ctxFor({ query: "?days=365" }).ctx))!.json()) as any;
    expect(wide.days).toHaveLength(30);
    const narrow = (await (await handleAiRoutes(ctxFor({ query: "?days=1" }).ctx))!.json()) as any;
    expect(narrow.days).toHaveLength(7);
    const junk = (await (await handleAiRoutes(ctxFor({ query: "?days=abc" }).ctx))!.json()) as any;
    expect(junk.days).toHaveLength(14);
  });

  it("is closed to anyone who is not an admin", async () => {
    const response = await handleAiRoutes(ctxFor({ isAdmin: false }).ctx);
    expect(response!.status).toBe(403);
  });
});
