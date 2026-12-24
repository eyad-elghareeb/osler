import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetCacheFlags } from "../caching";
import { mintGuestToken } from "../guest-credential";
import { purgeAssetEdges } from "../content";
import { recastCacheScope } from "../http";
import worker from "../index";

/**
 * The content route's edge cache, driven through the real Worker.
 *
 * Two properties are pinned together because either alone is a bug:
 *  - an authorized read is STORED (it was not: every cacheable response said
 *    `Cache-Control: private`, and cache.put refuses a private response, so the
 *    put silently stored nothing while the comments claimed edge hits);
 *  - the credential is checked BEFORE the cache is consulted, for every shape,
 *    so a warm entry is never a way past the gate.
 *
 * A third: a write that replaces a published asset must evict its entry, or the
 * client's new `?v=` hides a stale figure behind an edge key that never moved.
 */

const JWT_SECRET = "test-secret-content-edge-cache";
const ALLOWED = "https://app.example";
const GEMINI_KEY = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc"; // 32 bytes, base64url

const CONFIG = JSON.stringify({ site: { name: "Osler" }, worker: { access: { mode: "open" } } });

/** A content bucket that counts reads of one image key, so "served from the
 *  edge" is measured rather than inferred from a header. */
function makeContent(imagePath: string) {
  // The guest's batch is `default`, and the scope binds CONTENT under
  // tenants/default/ for it like every other batch.
  const store = new Map<string, string>([
    ["_osler.config.json", CONFIG],
    [`tenants/default/content-files/${imagePath}`, "PNG-BYTES"],
  ]);
  const enc = new TextEncoder();
  let imageReads = 0;
  const bucket = {
    get: async (key: string) => {
      if (key === `tenants/default/content-files/${imagePath}`) imageReads += 1;
      if (!store.has(key)) return null;
      const value = store.get(key)!;
      return {
        text: async () => value,
        body: new Response(value).body,
        httpMetadata: { contentType: key.endsWith(".png") ? "image/png" : "application/json" },
        writeHttpMetadata: (headers: Headers) => headers.set("content-type", key.endsWith(".png") ? "image/png" : "application/json"),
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
  return { bucket, imageReads: () => imageReads };
}

/** Nothing on the authorized-read path needs the database, so a stub that
 *  throws proves it: a 401 that touched D1 would fail here. */
const untouchedDb = {
  prepare: () => {
    throw new Error("the content gate must not touch D1 on this path");
  },
} as unknown as D1Database;

function makeEnv(content: ReturnType<typeof makeContent>) {
  return {
    DB: untouchedDb,
    CONTENT: content.bucket,
    JWT_SECRET,
    ALLOWED_ORIGIN: ALLOWED,
    GEMINI_ENCRYPTION_KEY: GEMINI_KEY,
  } as any;
}

/** Read a body as text without the runtime warning .text() raises for a
 *  response whose content type is an image. */
async function bodyText(response: Response): Promise<string> {
  return new TextDecoder().decode(await response.arrayBuffer());
}

const ctx = { waitUntil: (p: Promise<unknown>) => void p, passThroughOnException: () => {} } as any;

function call(env: any, path: string, headers: Record<string, string> = {}) {
  return worker.fetch(
    new Request(`https://worker.example${path}`, {
      headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.9", ...headers },
    }),
    env,
    ctx,
  );
}

/** The cache is process-wide in this isolate, so every test owns its own path. */
let counter = 0;
const freshImage = () => `qbank/free-pack-${++counter}/images/fig.png`;

beforeEach(() => {
  resetCacheFlags();
});

describe("the content route's edge cache", () => {
  it("stores an authorized read and serves the second one without an R2 read", async () => {
    const image = freshImage();
    const content = makeContent(image);
    const env = makeEnv(content);
    const guest = await mintGuestToken(env, undefined, "guest-aid", "default");
    const path = `/v1/content/${image}?g=${encodeURIComponent(guest!.token)}`;

    const first = await call(env, path);
    expect(first.status).toBe(200);
    expect(await bodyText(first)).toBe("PNG-BYTES");
    expect(content.imageReads()).toBe(1);
    // The browser copy keeps the credential-bearing URL out of shared caches.
    expect(first.headers.get("cache-control")).toBe("private, max-age=86400, immutable");

    // Wait for the post-response put, which the route hands to waitUntil.
    await new Promise((resolve) => setTimeout(resolve, 10));

    const second = await call(env, path);
    expect(second.status).toBe(200);
    expect(await bodyText(second)).toBe("PNG-BYTES");
    expect(content.imageReads()).toBe(1);
    // A hit still answers a browser with the private directive.
    expect(second.headers.get("cache-control")).toBe("private, max-age=86400, immutable");
  });

  it("checks the credential before the cache: a bad guest token gets 401 with a warm entry", async () => {
    const image = freshImage();
    const content = makeContent(image);
    const env = makeEnv(content);
    const guest = await mintGuestToken(env, undefined, "guest-aid", "default");
    await call(env, `/v1/content/${image}?g=${encodeURIComponent(guest!.token)}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(content.imageReads()).toBe(1);

    const forged = await call(env, `/v1/content/${image}?g=${encodeURIComponent("not.a.token")}`);
    expect(forged.status).toBe(401);
    expect(await bodyText(forged)).not.toContain("PNG-BYTES");

    const anonymous = await call(env, `/v1/content/${image}`);
    expect(anonymous.status).toBe(401);
    expect(await bodyText(anonymous)).not.toContain("PNG-BYTES");

    // Neither refusal cost an R2 read, and neither was served from the entry.
    expect(content.imageReads()).toBe(1);
  });

  it("evicts the entry when the asset is replaced, so the next read is fresh", async () => {
    const image = freshImage();
    const content = makeContent(image);
    const env = makeEnv(content);
    const guest = await mintGuestToken(env, undefined, "guest-aid", "default");
    const path = `/v1/content/${image}?g=${encodeURIComponent(guest!.token)}`;

    await call(env, path);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(content.imageReads()).toBe(1);

    // The purge a publish runs carries the request's bound scope, whose
    // default cohort is the empty string: every batch, default included,
    // caches under its own /c/<batch>/ namespace.
    await purgeAssetEdges({ ...env, COHORT: "default", COHORT_DEFAULT: "" }, [`content-files/${image}`]);

    const after = await call(env, path);
    expect(after.status).toBe(200);
    expect(content.imageReads()).toBe(2);
  });

  it("logs a failed purge instead of swallowing it, and never throws", async () => {
    const image = freshImage();
    const env = makeEnv(makeContent(image));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = { delete: async () => { throw new Error("cache unavailable"); } };

    await expect(purgeAssetEdges(env, [`content-files/${image}`], failing)).resolves.toBeUndefined();
    const logged = error.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(logged).toContain("edge purge failed");
    expect(logged).toContain(`/v1/content/${image}`);
    error.mockRestore();
  });

  it("evicts both the request's cohort and the default cohort", async () => {
    const image = freshImage();
    const env = { ...makeEnv(makeContent(image)), COHORT: "2027", COHORT_DEFAULT: "default" };
    const deleted: string[] = [];
    await purgeAssetEdges(env, [`content-files/${image}`], { delete: async (key: Request) => void deleted.push(key.url) });
    expect(deleted).toHaveLength(2);
    expect(deleted.some((u) => u.includes("/c/2027/"))).toBe(true);
    expect(deleted.some((u) => !u.includes("/c/"))).toBe(true);
  });
});

describe("recastCacheScope", () => {
  const withControl = (cacheControl: string) => new Response("x", { headers: { "cache-control": cacheControl } });

  it("swaps private for public on the way into the cache", () => {
    expect(recastCacheScope(withControl("private, max-age=86400, immutable"), "public").headers.get("cache-control")).toBe(
      "public, max-age=86400, immutable",
    );
  });

  it("swaps public back for private on the way to a browser", () => {
    expect(recastCacheScope(withControl("public, max-age=600"), "private").headers.get("cache-control")).toBe("private, max-age=600");
  });

  it("leaves a response that already has the directive, and one with no header", () => {
    const same = withControl("public, max-age=60");
    expect(recastCacheScope(same, "public")).toBe(same);
    const bare = new Response("x");
    expect(recastCacheScope(bare, "public")).toBe(bare);
  });
});

describe("conditional requests on edge hits", () => {
  it("answers 304 for a content hit when the client holds the entry's ETag", async () => {
    const image = freshImage();
    const content = makeContent(image);
    const env = makeEnv(content);
    const guest = await mintGuestToken(env, undefined, "guest-aid", "default");
    const path = `/v1/content/${image}?g=${encodeURIComponent(guest!.token)}`;

    const first = await call(env, path);
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag");
    expect(etag).toBeTruthy();
    await bodyText(first);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(content.imageReads()).toBe(1);

    // Warm entry + matching If-None-Match: bodyless 304, still no R2 read.
    // Before this, the conditional logic ran only on the miss path, so a
    // hit always transferred the whole body.
    const revalidated = await call(env, path, { "if-none-match": etag! });
    expect(revalidated.status).toBe(304);
    expect(await bodyText(revalidated)).toBe("");
    expect(revalidated.headers.get("etag")).toBe(etag);
    expect(revalidated.headers.get("x-osler-cache")).toBe("HIT");
    expect(content.imageReads()).toBe(1);

    // A stale tag gets the body from the hit, unchanged.
    const stale = await call(env, path, { "if-none-match": '"not-this-one"' });
    expect(stale.status).toBe(200);
    expect(await bodyText(stale)).toBe("PNG-BYTES");
    expect(content.imageReads()).toBe(1);
  });

  it("answers 304 for a manifest hit when the client holds the entry's ETag", async () => {
    const manifest = JSON.stringify({ category: "qbank", folders: [] });
    const store = new Map<string, string>([
      ["_osler.config.json", CONFIG],
      ["tenants/default/content-manifests/qbank/manifest.json", manifest],
    ]);
    let manifestReads = 0;
    const bucket = {
      get: async (key: string) => {
        if (key.endsWith("content-manifests/qbank/manifest.json")) manifestReads += 1;
        if (!store.has(key)) return null;
        const value = store.get(key)!;
        return {
          text: async () => value,
          body: new Response(value).body,
          httpMetadata: { contentType: "application/json" },
          writeHttpMetadata: (headers: Headers) => headers.set("content-type", "application/json"),
          arrayBuffer: async () => new TextEncoder().encode(value),
          size: value.length,
          etag: "manifest-etag-1",
        };
      },
      head: async () => null,
      put: async (key: string, value: any) => void store.set(key, String(value)),
      delete: async (key: string) => void store.delete(key),
      list: async () => ({ objects: [], truncated: false, delimitedPrefixes: [] }),
    };
    const env = { DB: untouchedDb, CONTENT: bucket, JWT_SECRET, ALLOWED_ORIGIN: ALLOWED, GEMINI_ENCRYPTION_KEY: GEMINI_KEY } as any;
    const guest = await mintGuestToken(env, undefined, "guest-aid", "default");
    const path = `/v1/content-manifests/qbank/manifest.json?g=${encodeURIComponent(guest!.token)}`;

    const first = await call(env, path);
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag");
    expect(etag).toBe('"manifest-etag-1"');
    await bodyText(first);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(manifestReads).toBe(1);

    const revalidated = await call(env, path, { "if-none-match": etag! });
    expect(revalidated.status).toBe(304);
    expect(await bodyText(revalidated)).toBe("");
    expect(revalidated.headers.get("etag")).toBe(etag);
    expect(manifestReads).toBe(1);
  });
});
