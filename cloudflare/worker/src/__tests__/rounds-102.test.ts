/**
 * Round 102 (bulk content doors): the HTTP twins must refuse what
 * their MCP twins already refuse.
 *
 * backfill_folder / adopt_folder / copy_prefix on MCP read `limit`
 * through parseWindowArg and refuse a non-string/blank `cursor`
 * (rounds 94-97). The HTTP routes beside them still clamped or
 * defaulted: limit:999 ran 40, limit:"20"/1.5/null ran the default,
 * and a cursor:123/"" silently restarted the walk from the top —
 * all ok, all a different run than the one asked for, and these
 * doors write (adopt packs, copy keys). Backfill went further: a
 * malformed or non-object body, or a present-but-blank/null prefix,
 * fell back to the unscoped whole-bucket sweep, so a scoped run
 * whose body was garbled widened instead of refusing. Absent keeps
 * each door's documented default (an empty backfill body is still
 * the whole-bucket run scripts/backfill-managed-content.js sends);
 * every other present spelling is a 400 before any listing or write.
 */
import { describe, expect, it } from "vitest";
import { handleAdmin } from "../admin";

const origin = "https://worker.test";
const log = { requestId: "r102", info() {}, warn() {}, error() {} } as any;
const session = { user: { id: "admin-1", username: "admin-1", role: "admin" } } as any;

function harness() {
  const calls: string[] = [];
  const content = {
    list: async () => { calls.push("list"); return { objects: [], truncated: false }; },
    get: async () => { calls.push("get"); return null; },
    head: async () => { calls.push("head"); return null; },
    put: async () => { calls.push("put"); },
    delete: async () => { calls.push("delete"); },
  };
  async function post(path: string, body?: unknown, rawBody?: string) {
    const url = new URL(`${origin}${path}`);
    const res = await handleAdmin(
      new Request(url.toString(), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body)),
      }),
      { CONTENT: content } as any, session, url, origin, log, { waitUntil() {} } as any,
    );
    return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any };
  }
  return { post, calls };
}

const BAD_LIMITS: unknown[] = [0, -1, 41, 999, 1.5, "20", null, true, [20], { value: 20 }];

describe("bulk content limits refuse, never clamp or default", () => {
  it("backfill refuses a present-but-unusable limit before any scan", async () => {
    for (const limit of BAD_LIMITS) {
      const { post, calls } = harness();
      const res = await post("/v1/admin/content/backfill", { prefix: "content-files/qbank/cardio/", limit });
      expect(res.status, `limit=${JSON.stringify(limit)}`).toBe(400);
      expect(res.json.error).toContain("limit must be an integer from 1 to 40");
      expect(calls).toEqual([]);
    }
  });

  it("adopt-folder refuses a present-but-unusable limit before any listing", async () => {
    for (const limit of BAD_LIMITS) {
      const { post, calls } = harness();
      const res = await post("/v1/admin/content/adopt-folder", { prefix: "content-files/qbank/cardio/", limit });
      expect(res.status, `limit=${JSON.stringify(limit)}`).toBe(400);
      expect(res.json.error).toContain("limit must be an integer from 1 to 40");
      expect(calls).toEqual([]);
    }
  });

  it("copy-prefix refuses a present-but-unusable limit before any write", async () => {
    for (const limit of BAD_LIMITS) {
      const { post, calls } = harness();
      const res = await post("/v1/admin/content/copy-prefix", {
        from: "content-files/qbank/cardio/", to: "content-files/qbank/cardio-v2/", limit,
      });
      expect(res.status, `limit=${JSON.stringify(limit)}`).toBe(400);
      expect(res.json.error).toContain("limit must be an integer from 1 to 40");
      expect(calls).toEqual([]);
    }
  });
});

describe("bulk content cursors refuse, never restart the walk", () => {
  it("adopt-folder refuses a present-but-unusable cursor", async () => {
    for (const cursor of ["", "   ", null, 123, true, ["abc"], { at: "abc" }]) {
      const { post, calls } = harness();
      const res = await post("/v1/admin/content/adopt-folder", { prefix: "content-files/qbank/cardio/", cursor });
      expect(res.status, `cursor=${JSON.stringify(cursor)}`).toBe(400);
      expect(res.json.error).toContain("cursor must be a non-empty string");
      expect(calls).toEqual([]);
    }
  });

  it("copy-prefix refuses a present-but-unusable cursor", async () => {
    for (const cursor of ["", "   ", null, 123, true, ["abc"], { at: "abc" }]) {
      const { post, calls } = harness();
      const res = await post("/v1/admin/content/copy-prefix", {
        from: "content-files/qbank/cardio/", to: "content-files/qbank/cardio-v2/", cursor,
      });
      expect(res.status, `cursor=${JSON.stringify(cursor)}`).toBe(400);
      expect(res.json.error).toContain("cursor must be a non-empty string");
      expect(calls).toEqual([]);
    }
  });
});

describe("backfill body must not widen to the whole bucket", () => {
  it("refuses a malformed or non-object body instead of sweeping unscoped", async () => {
    for (const rawBody of ["{not json", '"content-files/qbank/cardio/"', "[]", "null", "42", "true"]) {
      const { post, calls } = harness();
      const res = await post("/v1/admin/content/backfill", undefined, rawBody);
      expect(res.status, `body=${rawBody}`).toBe(400);
      expect(calls).toEqual([]);
    }
  });

  it("refuses a present-but-blank or null prefix instead of sweeping unscoped", async () => {
    for (const prefix of ["", "   ", null, 123, ["content-files/qbank/cardio/"]]) {
      const { post, calls } = harness();
      const res = await post("/v1/admin/content/backfill", { prefix });
      expect(res.status, `prefix=${JSON.stringify(prefix)}`).toBe(400);
      expect(calls).toEqual([]);
    }
  });
});
