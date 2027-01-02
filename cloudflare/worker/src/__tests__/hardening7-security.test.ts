import { beforeEach, describe, expect, it } from "vitest";
import { parseExportRequest } from "../announcements";
import { mintGuestToken } from "../guest-credential";
import { announcementsForReader } from "../content";
import { unauthWriteDailyCapFor } from "../shared/access";
import { dailyCounterCache } from "../shared/daily";
import worker from "../index";

/**
 * Round-7 security: support tickets, notifications, social cards, export.
 * Each case here was red before its fix.
 */

const JWT_SECRET = "hardening7-test-secret";
const ALLOWED = "https://app.example";
const GEMINI_KEY = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc";
const CONFIG = JSON.stringify({ site: { name: "Osler" }, worker: { access: { mode: "open" } } });
// The daily-counter cache is isolate-wide with a 60s TTL: one case's spent
// budget must not answer the next case's check.
beforeEach(() => { delete dailyCounterCache.unauth; });

const ctx = { waitUntil: (p: Promise<unknown>) => void p, passThroughOnException: () => {} } as any;

function bucketOf(store: Map<string, string>) {
  const enc = new TextEncoder();
  return {
    get: async (key: string) => {
      if (!store.has(key)) return null;
      const value = store.get(key)!;
      return {
        text: async () => value,
        body: new Response(value).body,
        httpMetadata: { contentType: "application/json" },
        writeHttpMetadata: (headers: Headers) => headers.set("content-type", "application/json"),
        arrayBuffer: async () => enc.encode(value),
        size: value.length,
        etag: `e-${value.length}`,
      };
    },
    head: async (key: string) => (store.has(key) ? { size: store.get(key)!.length, etag: `e-${store.get(key)!.length}` } : null),
    put: async (key: string, value: any) => void store.set(key, typeof value === "string" ? value : String(value)),
    delete: async (key: string) => void store.delete(key),
    list: async (opts: { prefix?: string } = {}) => ({
      objects: [...store.keys()].filter((k) => k.startsWith(opts.prefix ?? "")).map((key) => ({ key })),
      truncated: false,
      delimitedPrefixes: [],
    }),
  };
}

describe("targeted announcements are not broadcast-file public", () => {
  it("a guest credential reads only the broadcast entries, never a single-user one", async () => {
    // The admin panel's "target one username" announcement lands in the same
    // announcements.json every student/guest fetches, and the only filter was
    // on the device: anyone holding a guest credential could read a message
    // addressed to one named student, body and all.
    const announcements = JSON.stringify({
      announcements: [
        { id: "a1", title: "Exam moved", body: "Room 4", createdAt: 1 },
        { id: "a2", title: "Just for you", body: "private-words", targetUsername: "sara", createdAt: 2 },
      ],
    });
    const store = new Map<string, string>([
      ["_osler.config.json", CONFIG],
      ["tenants/default/content-files/notifications/announcements.json", announcements],
    ]);
    const env = {
      DB: { prepare: () => { throw new Error("guest announcements read must not need D1"); } },
      CONTENT: bucketOf(store),
      JWT_SECRET,
      ALLOWED_ORIGIN: ALLOWED,
      GEMINI_ENCRYPTION_KEY: GEMINI_KEY,
    } as any;
    const guest = await mintGuestToken(env, undefined, "guest-aid", "default");
    const res = await worker.fetch(
      new Request(`https://worker.example/v1/content/notifications/announcements.json?g=${encodeURIComponent(guest!.token)}`, {
        headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.71" },
      }),
      env,
      ctx,
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("Exam moved");
    expect(text).not.toContain("private-words");
    expect(text).not.toContain("sara");
    // A per-reader answer must never sit in a shared/browser cache under the
    // one URL every reader polls.
    expect(res.headers.get("cache-control")).toContain("no-store");
  });
});

describe("announcementsForReader", () => {
  const file = JSON.stringify({
    announcements: [
      { id: "a1", title: "Broadcast", body: "all" },
      { id: "a2", title: "For Sara", body: "hers", targetUsername: "Sara" },
      { id: "a3", title: "Blank target", body: "all too", targetUsername: "  " },
    ],
  });
  const ids = (username: string | null) =>
    JSON.parse(announcementsForReader(file, username)).announcements.map((a: any) => a.id);

  it("gives the named reader their entry, matched case-insensitively", () => {
    expect(ids("sara")).toEqual(["a1", "a2", "a3"]);
  });
  it("gives another reader and a guest only the broadcasts", () => {
    expect(ids("omar")).toEqual(["a1", "a3"]);
    expect(ids(null)).toEqual(["a1", "a3"]);
  });
  it("answers empty, never raw, for a file it cannot inspect", () => {
    expect(announcementsForReader("{not json", "sara")).toBe('{"announcements":[]}');
    expect(announcementsForReader('{"announcements":{}}', "sara")).toBe('{"announcements":[]}');
  });
});

describe("support filing spends the shared unauthenticated-write budget", () => {
  function filingEnv(unauthCount: number, writes: string[]) {
    const stmt = (sql: string): any => ({
      bind: () => stmt(sql),
      first: async () => {
        if (sql.includes("daily_counters")) return { n: unauthCount };
        if (sql.includes("RETURNING")) return { n: 7 };
        return null;
      },
      // The cap check reads counters with one `name IN (...)` query
      // (dailyWriteCountsOk), so the fake answers it in that shape.
      all: async () => ({
        results: sql.includes("daily_counters") ? [{ name: "unauth", n: unauthCount }] : [],
      }),
      run: async () => {
        writes.push(sql);
        return { meta: { changes: 1 } };
      },
    });
    const db = {
      prepare: stmt,
      batch: async (stmts: any[]) => {
        for (const s of stmts) await s.run();
        return stmts.map(() => ({ meta: { changes: 1 } }));
      },
    };
    const store = new Map<string, string>([["_osler.config.json", CONFIG]]);
    return {
      DB: db,
      CONTENT: bucketOf(store),
      JWT_SECRET,
      ALLOWED_ORIGIN: ALLOWED,
      GEMINI_ENCRYPTION_KEY: GEMINI_KEY,
    } as any;
  }

  const fileTicket = (env: any, ip: string) =>
    worker.fetch(
      new Request("https://worker.example/v1/support/tickets", {
        method: "POST",
        headers: { origin: ALLOWED, "cf-connecting-ip": ip, "content-type": "application/json" },
        body: JSON.stringify({
          id: `ticket-${ip}`,
          source: "settings",
          category: "bug",
          subject: "Broken",
          message: "It broke",
        }),
      }),
      env,
      ctx,
    );

  it("refuses a guest filing once the unauth budget is spent, writing nothing", async () => {
    // Filing is pre-auth and needs no credential at all, yet it was the one
    // unauthenticated write not spending the shared `unauth` counter: 5/min
    // per IP across rotating IPs is unbounded D1 rows (ticket + thread +
    // message) against the account-wide daily write budget.
    const writes: string[] = [];
    const env = filingEnv(unauthWriteDailyCapFor(false), writes);
    const res = await fileTicket(env, "203.0.113.72");
    expect(res.status).toBe(429);
    expect(writes.some((sql) => sql.includes("INSERT INTO support_tickets"))).toBe(false);
  });

  it("bumps the unauth counter when a guest filing lands", async () => {
    const writes: string[] = [];
    const env = filingEnv(0, writes);
    const res = await fileTicket(env, "203.0.113.73");
    expect(res.status).toBe(200);
    expect(writes.some((sql) => sql.includes("daily_counters"))).toBe(true);
  });
});

describe("the public social card", () => {
  it("strips XML-invalid control characters and survives a prototype type name", async () => {
    const store = new Map<string, string>([["_osler.config.json", CONFIG]]);
    const env = {
      DB: { prepare: () => { throw new Error("og must not need D1"); } },
      CONTENT: bucketOf(store),
      JWT_SECRET,
      ALLOWED_ORIGIN: ALLOWED,
      GEMINI_ENCRYPTION_KEY: GEMINI_KEY,
    } as any;
    const res = await worker.fetch(
      new Request("https://worker.example/og?title=Hi%01%02there%C2%AD%E2%81%AA&type=constructor", {
        headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.74" },
      }),
      env,
      ctx,
    );
    expect(res.status).toBe(200);
    const svg = await res.text();
    // A raw C0 control makes the SVG not well-formed XML: the card a crawler
    // or browser parses is an error document, not an image.
    expect(svg).not.toContain("\u0001");
    expect(svg).not.toContain("\u0002");
    expect(svg).toContain("Hithere");
    // Soft hyphen / deprecated format controls render as nothing in
    // the card title — the same invisible set identity names refuse.
    expect(svg).not.toContain("\u00AD");
    expect(svg).not.toContain("\u206A");
    // ENGINE["constructor"] is a function, not a palette: its .color is
    // undefined and used to be interpolated into the fill.
    expect(svg).not.toContain("undefined");
  });
});

describe("apkg export requests", () => {
  it("refuses an overlong or control-carrying scope ref instead of truncating it", () => {
    // slice(0, 128) silently re-pointed the export at a different pack/deck
    // whose id shares the prefix, and the queue dedupe then answered with
    // that twin. A ref the route cannot store whole is refused, not clipped.
    expect(parseExportRequest({ scope: "pack", scopeRef: "p".repeat(129) })).toEqual({
      ok: false,
      code: "invalid_scope_ref",
    });
    expect(parseExportRequest({ scope: "pack", scopeRef: "pack\u0001x" })).toEqual({
      ok: false,
      code: "invalid_scope_ref",
    });
    expect(parseExportRequest({ scope: "pack", scopeRef: "p".repeat(128) })).toMatchObject({ ok: true });
  });
});
