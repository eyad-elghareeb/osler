import { describe, expect, it } from "vitest";
import worker from "../index";
import indexSource from "../index.ts?raw";
import { __setWorkerPlanForTests } from "../worker-plan";

/**
 * The dispatch itself.
 *
 * Every other route test reaches a handler by asking for a path, so a route that
 * silently stops being routed is covered only by whichever test happens to ask
 * for it. Nothing pinned the table: that each route the file names is reachable,
 * and that a path the file does not name falls through to the 404 rather than
 * into a handler. That is the property a router split breaks, and it breaks it
 * quietly - a mis-ordered branch answers the wrong route with a plausible body.
 *
 * The two halves matter together:
 *  - the sweep derives its cases from the file, so a route added without being
 *    wired fails here;
 *  - the inventory below is pinned by hand, so a route whose literal is renamed
 *    or moved fails here even though the sweep would happily follow it.
 *
 * The fall-through is distinguishable from a route's own 404 by its body: the
 * dispatch ends with `json({ error: "Not found" }, 404, ...)`, while a handler
 * that cannot find its resource answers with its own message.
 */

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

function stubDb() {
  const db = {
    prepare() {
      const statement = {
        bind: () => statement,
        async run() { return { success: true, meta: { changes: 0 } }; },
        async first() { return null; },
        async all() { return { results: [] }; },
      };
      return statement;
    },
    async batch(statements: unknown[]) { return statements.map(() => ({ success: true, meta: { changes: 0 } })); },
  };
  return db;
}

function stubEnv() {
  return {
    ALLOWED_ORIGIN: "http://localhost:3000",
    DB: stubDb(),
    JWT_SECRET: "test-secret",
    CONTENT: {
      async get() { return null; },
      async put() {},
      async delete() {},
      async list() { return { objects: [], truncated: false }; },
      async head() { return null; },
    },
  } as any;
}

async function call(path: string, method: string) {
  // Prime the plan cache so the handler does not read config for every case.
  __setWorkerPlanForTests(false, 0);
  const request = new Request(`http://localhost:3000${path}`, {
    method,
    headers: { "content-type": "application/json" },
  });
  const ctx = { waitUntil() {}, passThroughOnException() {} } as any;
  return worker.fetch(request, env, ctx);
}

/** The dispatch's own fall-through, told apart from a route's own 404. */
async function isFallThrough(response: Response): Promise<boolean> {
  if (response.status !== 404) return false;
  const text = await response.text();
  if (text.includes('"error":"Not found"') || text.includes('"error": "Not found"')) return true;
  return false;
}

/** A route is reached if some method answers with anything but the fall-through. */
async function reachesHandler(path: string) {
  const seen: string[] = [];
  for (const method of METHODS) {
    const response = await call(path, method);
    if (!(await isFallThrough(response))) return { reached: true, method, status: response.status };
    seen.push(method);
  }
  return { reached: false, method: null, status: 404, tried: seen };
}

/** Every route literal the dispatch names. */
function routeLiterals(source: string): string[] {
  const found = source.match(/"\/v1\/[a-zA-Z0-9/_-]*"/g) ?? [];
  return [...new Set(found.map((literal) => literal.slice(1, -1)))].sort();
}

const env = stubEnv();

describe("the route table", () => {
  it("derives its cases from a file that still holds the dispatch", () => {
    // Without this the sweep below could pass on an empty list - the exact
    // shape a pinned guard takes when the code it watched has moved.
    expect(indexSource).toContain("async fetch(request: Request, env: Env, ctx: ExecutionContext)");
    const routes = routeLiterals(indexSource);
    expect(routes.length).toBeGreaterThanOrEqual(60);
    expect(routes).toContain("/v1/health");
    expect(routes).toContain("/v1/sync");
  });

  it("reaches a handler for every route literal it names", async () => {
    // Prefixes that only ever match as part of a longer path. The bare prefix
    // is not a route: /v1/mcp/oauth/authorize, /token and /register are, and
    // they are in the sweep on their own. Listing them here rather than
    // filtering them out silently keeps a genuinely unreachable literal from
    // hiding behind the exception.
    const prefixOnly = ["/v1/mcp/oauth/"];
    for (const prefix of prefixOnly) expect(routeLiterals(indexSource)).toContain(prefix);

    const unreachable: string[] = [];
    for (const route of routeLiterals(indexSource)) {
      if (prefixOnly.includes(route)) continue;
      const result = await reachesHandler(route);
      if (!result.reached) unreachable.push(route);
    }
    expect(unreachable).toEqual([]);
  });

  it("keeps the routes the client depends on, named here rather than derived", async () => {
    // Pinned by hand, with the answer each one gives without a session. The
    // sweep above follows the file, so a renamed literal would move with it;
    // these do not. The statuses are what makes a mis-wired branch visible: a
    // route pointed at the wrong handler still "reaches a handler", but it
    // stops answering with its own status.
    const pinned: Array<[string, string, number]> = [
      ["/v1/health", "GET", 200],
      ["/v1/content-version", "GET", 200],
      ["/v1/support/threads", "GET", 200],
      ["/v1/auth/login", "POST", 400],
      ["/v1/auth/register", "POST", 400],
      ["/v1/mcp", "GET", 405],
      ["/v1/auth/me", "GET", 401],
      ["/v1/me/plan", "GET", 401],
      ["/v1/search", "GET", 401],
      ["/v1/content", "GET", 401],
      ["/v1/sync", "GET", 401],
      ["/v1/admin", "GET", 401],
      ["/v1/analytics/events", "POST", 401],
    ];
    const wrong: string[] = [];
    for (const [route, method, expected] of pinned) {
      const response = await call(route, method);
      if (response.status !== expected) wrong.push(`${method} ${route}: ${response.status} (expected ${expected})`);
    }
    expect(wrong).toEqual([]);
  });

  it("does not fall into a handler for a path it does not name", async () => {
    // An unknown /v1 path meets the same session gate as a known one that needs
    // a session, rather than a handler that happens to answer anything: same
    // status, same body. A handler would answer differently.
    const gated = await call("/v1/me/plan", "GET");
    expect(gated.status).toBe(401);
    const gatedBody = await gated.text();
    for (const method of METHODS) {
      const response = await call("/v1/definitely-not-a-route", method);
      expect(response.status, method).toBe(401);
      expect(await response.text(), method).toBe(gatedBody);
    }
  });

  it("answers an unknown path under a delegated prefix with the dispatch's own 404", async () => {
    // /v1/mcp/oauth/ is matched as a prefix and handed to the OAuth module,
    // which answers its own routes and declines the rest. The decline has to
    // come back as the dispatch's fall-through, not as a handler's guess.
    //
    // A fully authenticated unknown path cannot be exercised without seeding a
    // session, so the pair is what proves the routing property: this one shows
    // the fall-through is reachable, and the test above shows an unknown path
    // elsewhere meets the session gate rather than a handler.
    const response = await call("/v1/mcp/oauth/definitely-not-a-route", "GET");
    expect(response.status).toBe(404);
    expect(await isFallThrough(response)).toBe(true);
  });

  it("still answers the public health check without a session", async () => {
    // The cheapest proof that the dispatch reaches a real handler rather than
    // a stub that returns something non-404 for everything.
    const response = await call("/v1/health", "GET");
    expect(response.status).toBe(200);
    // Public boot metadata carries SWR + stale-if-error so a boot after
    // max-age answers from the browser copy instead of blocking on a
    // revalidation round trip (PUBLIC_METADATA_CACHE_CONTROL).
    expect(response.headers.get("cache-control")).toBe(
      "public, max-age=60, stale-while-revalidate=300, stale-if-error=3600",
    );
    expect(await response.json()).toMatchObject({ ok: true });
  });

  it("refuses an admin path without a session rather than routing it elsewhere", async () => {
    const response = await call("/v1/admin/users", "GET");
    expect([401, 403]).toContain(response.status);
  });
});
