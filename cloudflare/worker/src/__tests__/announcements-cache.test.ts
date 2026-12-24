import { beforeEach, describe, expect, it } from "vitest";
import { resetCacheFlags } from "../caching";
import { announcementsEtag, announcementsForReader, readAnnouncementsRaw } from "../content";
import { mintGuestToken } from "../guest-credential";
import worker from "../index";

/**
 * Announcements polling: every student/guest polls the same file, filtered
 * per reader. The raw object is memoised in-isolate for 60s (one R2 read
 * per isolate per minute, not one per poll), and each reader's answer
 * carries a reader-scoped ETag so an unchanged poll is a bodyless 304 —
 * without ever letting one reader's tag match another reader's copy.
 */

const JWT_SECRET = "test-secret-announcements-cache";
const ALLOWED = "https://app.example";
const GEMINI_KEY = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc";
const CONFIG = JSON.stringify({ site: { name: "Osler" }, worker: { access: { mode: "open" } } });
const FILE = JSON.stringify({
  announcements: [
    { id: "a1", title: "Exam moved", body: "Room 4", createdAt: 1 },
    { id: "a2", title: "Just for you", body: "private-words", targetUsername: "sara", createdAt: 2 },
  ],
});

const ctx = { waitUntil: (p: Promise<unknown>) => void p, passThroughOnException: () => {} } as any;

beforeEach(() => {
  resetCacheFlags();
});

describe("announcementsEtag", () => {
  it("differs per reader even when the visible body is identical", () => {
    const body = announcementsForReader(FILE, "omar");
    expect(body).toBe(announcementsForReader(FILE, null));
    expect(announcementsEtag(body, "omar")).not.toBe(announcementsEtag(body, null));
    expect(announcementsEtag(body, "omar")).not.toBe(announcementsEtag(body, "sara"));
    // The same reader (any casing) keeps a stable tag while unchanged.
    expect(announcementsEtag(body, "Omar")).toBe(announcementsEtag(body, "omar"));
    // And a changed body changes the tag.
    expect(announcementsEtag(body, "omar")).not.toBe(announcementsEtag('{"announcements":[]}', "omar"));
  });
});

describe("readAnnouncementsRaw", () => {
  it("coalesces concurrent polls into one R2 read and memoises for the window", async () => {
    let gets = 0;
    const bucket = {
      get: async () => {
        gets += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return { text: async () => FILE };
      },
    } as any;
    const env = { CONTENT: bucket };
    const results = await Promise.all(Array.from({ length: 5 }, () => readAnnouncementsRaw(env)));
    expect(results.every((r) => r?.text === FILE)).toBe(true);
    expect(gets).toBe(1);
    const again = await readAnnouncementsRaw(env);
    expect(again).toEqual({ text: FILE, memoHit: true });
    expect(gets).toBe(1);
  });

  it("memoises a missing file instead of billing an R2 read per poll", async () => {
    let gets = 0;
    const bucket = {
      get: async () => {
        gets += 1;
        return null;
      },
    } as any;
    const env = { CONTENT: bucket };
    expect(await readAnnouncementsRaw(env)).toBeNull();
    expect(await readAnnouncementsRaw(env)).toBeNull();
    expect(gets).toBe(1);
  });

  it("does not memoise a failed read: the next poll retries", async () => {
    let gets = 0;
    const bucket = {
      get: async () => {
        gets += 1;
        if (gets === 1) throw new Error("R2 down");
        return { text: async () => FILE };
      },
    } as any;
    const env = { CONTENT: bucket };
    await expect(readAnnouncementsRaw(env)).rejects.toThrow("R2 down");
    expect((await readAnnouncementsRaw(env))?.text).toBe(FILE);
    expect(gets).toBe(2);
  });
});

describe("announcements route conditional polls", () => {
  it("unchanged poll 304s, costs no second R2 read, and never leaks the targeted entry", async () => {
    const store = new Map<string, string>([
      ["_osler.config.json", CONFIG],
      ["tenants/default/content-files/notifications/announcements.json", FILE],
    ]);
    let announcementReads = 0;
    const bucket = {
      get: async (key: string) => {
        if (key.endsWith("notifications/announcements.json")) announcementReads += 1;
        if (!store.has(key)) return null;
        const value = store.get(key)!;
        return {
          text: async () => value,
          body: new Response(value).body,
          httpMetadata: { contentType: "application/json" },
          writeHttpMetadata: (headers: Headers) => headers.set("content-type", "application/json"),
          arrayBuffer: async () => new TextEncoder().encode(value),
          size: value.length,
          etag: `e-${value.length}`,
        };
      },
      head: async (key: string) => (store.has(key) ? { size: store.get(key)!.length, etag: "e-1" } : null),
      put: async (key: string, value: any) => void store.set(key, String(value)),
      delete: async (key: string) => void store.delete(key),
      list: async () => ({ objects: [], truncated: false, delimitedPrefixes: [] }),
    };
    const env = {
      DB: { prepare: () => { throw new Error("guest announcements read must not need D1"); } },
      CONTENT: bucket,
      JWT_SECRET,
      ALLOWED_ORIGIN: ALLOWED,
      GEMINI_ENCRYPTION_KEY: GEMINI_KEY,
    } as any;
    const guest = await mintGuestToken(env, undefined, "guest-aid", "default");
    const call = (headers: Record<string, string> = {}) =>
      worker.fetch(
        new Request(`https://worker.example/v1/content/notifications/announcements.json?g=${encodeURIComponent(guest!.token)}`, {
          headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.72", ...headers },
        }),
        env,
        ctx,
      );

    const first = await call();
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag");
    expect(etag).toBeTruthy();
    expect(first.headers.get("cache-control")).toContain("no-store");
    const text = await first.text();
    expect(text).toContain("Exam moved");
    expect(text).not.toContain("private-words");
    expect(announcementReads).toBe(1);

    // The client's next poll replays the tag: 304, empty body, and the raw
    // object comes from the in-isolate memo, not R2.
    const second = await call({ "if-none-match": etag! });
    expect(second.status).toBe(304);
    expect(await second.text()).toBe("");
    expect(second.headers.get("etag")).toBe(etag);
    expect(announcementReads).toBe(1);

    // A tag issued to a different reader never matches this reader's copy.
    const otherReaderTag = announcementsEtag(text, "sara");
    const third = await call({ "if-none-match": otherReaderTag });
    expect(third.status).toBe(200);
    expect(await third.text()).toContain("Exam moved");
    expect(announcementReads).toBe(1);
  });
});
