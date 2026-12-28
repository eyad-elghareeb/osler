/**
 * Pipeline honesty fixes from the Health-in-Dashboard review:
 *
 * - POST /v1/admin/content/publish-batch swallowed a manifest-rebuild
 *   failure and answered a clean success, while publish-staged and undo
 *   both report `manifestStale`. The panel cannot warn about a tree
 *   students cannot see whole if the Worker never says it.
 * - POST /v1/admin/content/pipeline/dry-run reported `partial: true` on an
 *   exact fit (`keys.length >= maxKeys`), sending the admin re-running a
 *   check that had already covered everything staged. On the free-plan
 *   budget the dry run checks 8 keys a run, so 8 discovered keys is the
 *   exact fit and 9 is genuinely partial.
 */
import { describe, expect, it } from "vitest";
import { handleAdmin } from "../admin";

const origin = "https://worker.test";
const log = { requestId: "health-pipeline", info() {}, warn() {}, error() {} } as any;
const session = { user: { id: "admin-1", username: "admin-1", role: "admin" } } as any;
const VALID = "content-staging/qbank/cardio/a.json";

function harness(opts: { staged?: number; listThrows?: boolean } = {}) {
  const staged = opts.staged ?? 1;
  const content = {
    list: async (listOpts?: { prefix?: string; limit?: number }) => {
      if (opts.listThrows) throw new Error("bucket refused the list");
      const keys = Array.from({ length: staged }, (_, i) => `content-staging/qbank/cardio/p${i}.json`);
      const limit = listOpts?.limit ?? keys.length;
      return { objects: keys.slice(0, limit).map((key) => ({ key })), truncated: keys.length > limit };
    },
    get: async () => ({ body: new Response("{}").body, httpMetadata: { contentType: "application/json" } }),
    head: async () => null,
    put: async () => {},
    delete: async () => {},
  };
  const db = {
    prepare: () => ({
      bind: () => ({ run: async () => ({}), first: async () => null, all: async () => ({ results: [] }) }),
    }),
    batch: async () => [],
  };
  async function post(path: string, body: unknown) {
    const url = new URL(`${origin}${path}`);
    const res = await handleAdmin(
      new Request(url.toString(), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      { CONTENT: content, DB: db } as any,
      session,
      url,
      origin,
      log,
      { waitUntil() {} } as any,
    );
    return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any };
  }
  return { post };
}

describe("publish-batch reports a stale manifest", () => {
  it("answers manifestStale false when the rebuild lands", async () => {
    const { post } = harness();
    const res = await post("/v1/admin/content/publish-batch", { keys: [VALID] });
    expect(res.status).toBe(200);
    expect(res.json.published).toEqual(["content-files/qbank/cardio/a.json"]);
    expect(res.json.manifestStale).toBe(false);
  });

  it("answers manifestStale true when the rebuild fails, files still moved", async () => {
    const { post } = harness({ listThrows: true });
    const res = await post("/v1/admin/content/publish-batch", { keys: [VALID] });
    expect(res.status).toBe(200);
    expect(res.json.published).toEqual(["content-files/qbank/cardio/a.json"]);
    expect(res.json.manifestStale).toBe(true);
  });
});

describe("pipeline dry-run partial means files were left unchecked", () => {
  it("an exact fit is not partial", async () => {
    const { post } = harness({ staged: 8 });
    const res = await post("/v1/admin/content/pipeline/dry-run", {});
    expect(res.status).toBe(200);
    expect(res.json.checked).toBe(8);
    expect(res.json.partial).toBe(false);
  });

  it("one file past the budget is partial", async () => {
    const { post } = harness({ staged: 9 });
    const res = await post("/v1/admin/content/pipeline/dry-run", {});
    expect(res.status).toBe(200);
    expect(res.json.checked).toBe(8);
    expect(res.json.partial).toBe(true);
  });
});
