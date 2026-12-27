/**
 * Round 106 (staged-key list doors): refuse, never drop or widen.
 *
 * The four doors that take a `keys` list filtered it instead of
 * validating it, then answered ok for a different run than the one
 * asked for:
 *
 * - POST /v1/admin/content/publish-batch and .../publish-staged:
 *   `keys: [valid, 123]` / `[valid, "content-files/..."]` /
 *   `[valid, "content-staging/qbank/__drafts__/a.json"]` published
 *   only the valid entry and reported complete — the dropped key
 *   stayed staged while the caller was told the list was done. The
 *   dry run beside them calls a `__drafts__` key publishable (its
 *   stagedKeyProblem is weaker than isStagedKey), so a batch built
 *   from the dry-run report could silently lose exactly those keys.
 * - POST /v1/admin/content/discard-staged: the same filter deleted
 *   only the usable entries and reported complete, so a discard
 *   that named a published key or a non-string left it in place
 *   behind a success answer.
 * - POST /v1/admin/content/pipeline/dry-run: a present-but-unusable
 *   `keys` (`"content-staging/..."`, `123`, `null`, `[]`, `[123]`)
 *   or a malformed/non-object body widened to discovering EVERY
 *   staged file; `[valid, 123]` silently checked only the valid
 *   entry. Absent `keys` in an object body keeps the documented
 *   discovery run, and a string key that cannot publish is still
 *   reported as a blocked item, not refused — that report is the
 *   dry run's whole job.
 *
 * Duplicates and folder placeholders (`/.keep`, trailing `/`) keep
 * their documented drop on the publish doors: a folder publish
 * collects them beside the files. Every other present spelling is
 * a 400 before any listing, copy or delete.
 */
import { describe, expect, it } from "vitest";
import { handleAdmin } from "../admin";

const origin = "https://worker.test";
const log = { requestId: "r106", info() {}, warn() {}, error() {} } as any;
const session = { user: { id: "admin-1", username: "admin-1", role: "admin" } } as any;
const VALID = "content-staging/qbank/cardio/a.json";

function harness() {
  const calls: string[] = [];
  const content = {
    list: async () => {
      calls.push("list");
      return { objects: [{ key: VALID }], truncated: false };
    },
    get: async (key: string) => {
      calls.push(`get:${key}`);
      return { body: new Response("{}").body, httpMetadata: { contentType: "application/json" } };
    },
    head: async (key: string) => {
      calls.push(`head:${key}`);
      return null;
    },
    put: async (key: string) => { calls.push(`put:${key}`); },
    delete: async (key: string) => { calls.push(`delete:${key}`); },
  };
  const db = {
    prepare: (sql: string) => {
      // The handler's scope reads prepare SELECTs before routing;
      // only a write statement counts as the door acting.
      if (!/^\s*SELECT/i.test(sql)) calls.push(`db:${sql.slice(0, 24)}`);
      return { bind: () => ({ run: async () => ({}), first: async () => null, all: async () => ({ results: [] }) }) };
    },
    batch: async () => { calls.push("db:batch"); return []; },
  };
  async function post(path: string, body?: unknown, rawBody?: string) {
    const url = new URL(`${origin}${path}`);
    const res = await handleAdmin(
      new Request(url.toString(), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body)),
      }),
      { CONTENT: content, DB: db } as any, session, url, origin, log, { waitUntil() {} } as any,
    );
    return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any };
  }
  return { post, calls };
}

const BAD_PUBLISH_ENTRIES: unknown[] = [
  123, null, true, ["x"], { key: VALID }, "",
  "content-files/qbank/cardio/a.json",
  "content-staging/../secret.json",
  "content-staging/qbank\\cardio\\a.json",
  "content-staging/qbank/__drafts__/a.json",
  "content-staging/qbank/cardio/a.json ",
  "content-staging/qbank/%2e%2e/a.json",
];

describe("publish doors refuse a keys list they cannot run whole", () => {
  it("publish-staged refuses any unusable entry before any copy", async () => {
    for (const entry of BAD_PUBLISH_ENTRIES) {
      const { post, calls } = harness();
      const res = await post("/v1/admin/content/publish-staged", { keys: [VALID, entry], deferManifest: true });
      expect(res.status, `entry=${JSON.stringify(entry)}`).toBe(400);
      expect(res.json.error).toContain("keys must");
      expect(calls, `entry=${JSON.stringify(entry)}`).toEqual([]);
    }
  });

  it("publish-batch refuses any unusable entry before any write", async () => {
    for (const entry of BAD_PUBLISH_ENTRIES) {
      const { post, calls } = harness();
      const res = await post("/v1/admin/content/publish-batch", { keys: [VALID, entry] });
      expect(res.status, `entry=${JSON.stringify(entry)}`).toBe(400);
      expect(res.json.error).toContain("keys must");
      expect(calls, `entry=${JSON.stringify(entry)}`).toEqual([]);
    }
  });

  it("both publish doors refuse a non-list or empty keys", async () => {
    for (const path of ["/v1/admin/content/publish-staged", "/v1/admin/content/publish-batch"]) {
      for (const keys of [VALID, 123, null, true, {}, []]) {
        const { post, calls } = harness();
        const res = await post(path, { keys, deferManifest: true });
        expect(res.status, `${path} keys=${JSON.stringify(keys)}`).toBe(400);
        expect(calls).toEqual([]);
      }
    }
  });

  it("a non-object body refuses instead of erroring", async () => {
    for (const path of ["/v1/admin/content/publish-staged", "/v1/admin/content/publish-batch", "/v1/admin/content/discard-staged"]) {
      for (const raw of ["null", "[]", "\"keys\"", "123"]) {
        const { post, calls } = harness();
        const res = await post(path, undefined, raw);
        expect(res.status, `${path} body=${raw}`).toBe(400);
        expect(calls).toEqual([]);
      }
    }
  });

  it("duplicates and folder placeholders still drop, the file publishes", async () => {
    const { post, calls } = harness();
    const res = await post("/v1/admin/content/publish-staged", {
      keys: [VALID, VALID, "content-staging/qbank/cardio/.keep", "content-staging/qbank/cardio/"],
      deferManifest: true,
    });
    expect(res.status).toBe(200);
    expect(res.json.published).toEqual(["content-files/qbank/cardio/a.json"]);
    expect(res.json.complete).toBe(true);
    expect(calls).toContain(`put:content-files/qbank/cardio/a.json`);
  });
});

describe("discard-staged refuses a keys list it cannot run whole", () => {
  it("refuses any unusable entry before any delete", async () => {
    const bad: unknown[] = [
      123, null, true, ["x"], { key: VALID }, "",
      "content-files/qbank/cardio/a.json",
      "content-staging/../secret.json",
      "content-staging/qbank\\cardio\\a.json",
    ];
    for (const entry of bad) {
      const { post, calls } = harness();
      const res = await post("/v1/admin/content/discard-staged", { keys: [VALID, entry] });
      expect(res.status, `entry=${JSON.stringify(entry)}`).toBe(400);
      expect(res.json.error).toContain("keys must");
      expect(calls, `entry=${JSON.stringify(entry)}`).toEqual([]);
    }
    for (const keys of [VALID, 123, null, {}, []]) {
      const { post, calls } = harness();
      const res = await post("/v1/admin/content/discard-staged", { keys });
      expect(res.status, `keys=${JSON.stringify(keys)}`).toBe(400);
      expect(calls).toEqual([]);
    }
  });

  it("a staged draft key still discards (discard is not publish)", async () => {
    const { post, calls } = harness();
    const res = await post("/v1/admin/content/discard-staged", {
      keys: ["content-staging/qbank/__drafts__/a.json"],
    });
    expect(res.status).toBe(200);
    expect(res.json.deleted).toBe(1);
    expect(res.json.complete).toBe(true);
    expect(calls).toContain("delete:content-staging/qbank/__drafts__/a.json");
  });
});

describe("pipeline dry-run refuses instead of widening to discovery", () => {
  it("refuses a present-but-unusable keys before any listing", async () => {
    for (const keys of [VALID, 123, null, true, {}, [], [123], [null], [VALID, 123], [VALID, null]]) {
      const { post, calls } = harness();
      const res = await post("/v1/admin/content/pipeline/dry-run", { keys });
      expect(res.status, `keys=${JSON.stringify(keys)}`).toBe(400);
      expect(res.json.error).toContain("keys must");
      expect(calls, `keys=${JSON.stringify(keys)}`).toEqual([]);
    }
  });

  it("refuses a malformed or non-object body instead of discovering all", async () => {
    for (const raw of ["{", "[]", "\"keys\"", "123", "null", "true"]) {
      const { post, calls } = harness();
      const res = await post("/v1/admin/content/pipeline/dry-run", undefined, raw);
      expect(res.status, `body=${raw}`).toBe(400);
      expect(calls, `body=${raw}`).toEqual([]);
    }
  });

  it("absent keys still discovers, named keys still narrow", async () => {
    const discovered = harness();
    const all = await discovered.post("/v1/admin/content/pipeline/dry-run", {});
    expect(all.status).toBe(200);
    expect(all.json.discovered).toBe(true);
    expect(all.json.checked).toBe(1);

    const named = harness();
    const one = await named.post("/v1/admin/content/pipeline/dry-run", { keys: [VALID] });
    expect(one.status).toBe(200);
    expect(one.json.discovered).toBe(false);
    expect(one.json.checked).toBe(1);
    expect(named.calls).not.toContain("list");
  });

  it("a string key that cannot publish is reported blocked, not refused", async () => {
    const { post } = harness();
    const res = await post("/v1/admin/content/pipeline/dry-run", { keys: ["content-files/qbank/cardio/a.json"] });
    expect(res.status).toBe(200);
    expect(res.json.checked).toBe(1);
    expect(res.json.items[0].block).toBe("invalid_key");
  });
});
