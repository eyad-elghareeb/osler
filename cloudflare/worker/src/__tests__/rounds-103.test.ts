/**
 * Round 103 (content-backup doors): refuse, never restart or clamp.
 *
 * The bulk content doors learned this in round 102; the backup door
 * beside them had not. chunk/restore read `cursor` as
 * `typeof === "string" ? cursor : null`, so cursor:123/true/{} was
 * silently page one — for restore that re-writes the bucket from the
 * top and clears the unfinished-restore marker on a run the caller
 * believed was resuming. `limit` was clamped or defaulted the same
 * way (limit:999 ran 40, limit:"20"/1.5/null ran 20), and verify
 * ignored `limit` entirely unless `cursor` was also present, so a
 * paged verify asked for one page and paid the full read-back.
 * Absent keeps each documented default, and cursor:null stays page
 * one — that is what the panel, the CLI and the trial all send.
 * Every other present spelling is a 400 before any bucket read/write.
 */
import { describe, expect, it } from "vitest";
import { handleAdmin } from "../admin";

const origin = "https://worker.test";
const log = { requestId: "r103", info() {}, warn() {}, error() {} } as any;
const session = { user: { id: "admin-1", username: "admin-1", role: "admin" } } as any;
const PATH = "/v1/admin/instance/content-backup";

function harness(manifest?: unknown) {
  const calls: string[] = [];
  const bucket = (name: string) => ({
    list: async () => { calls.push(`${name}.list`); return { objects: [], truncated: false }; },
    get: async (key: string) => {
      calls.push(`${name}.get`);
      if (manifest !== undefined && (key.endsWith("/manifest.json") || key.startsWith("content-backup-objects/"))) {
        return { text: async () => JSON.stringify(manifest), arrayBuffer: async () => new ArrayBuffer(1), size: 1, customMetadata: { sha256: "ok" } };
      }
      return null;
    },
    head: async () => { calls.push(`${name}.head`); return { size: 1, customMetadata: { sha256: "ok" } }; },
    put: async () => { calls.push(`${name}.put`); },
    delete: async () => { calls.push(`${name}.delete`); },
  });
  async function post(body: unknown) {
    const url = new URL(`${origin}${PATH}`);
    const res = await handleAdmin(
      new Request(url.toString(), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      { CONTENT: bucket("content"), CONTENT_BACKUP: bucket("backup") } as any,
      session, url, origin, log, { waitUntil() {} } as any,
    );
    return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any };
  }
  return { post, calls };
}

const BAD_LIMITS: unknown[] = [0, -1, 41, 999, 1.5, "20", null, true, [20], { value: 20 }];
const BAD_CURSORS: unknown[] = ["", "   ", 123, true, ["abc"], { at: "abc" }];

describe("backup chunk/restore limits refuse, never clamp or default", () => {
  for (const action of ["chunk", "restore", "restore-dry-run"]) {
    it(`${action} refuses a present-but-unusable limit before any bucket touch`, async () => {
      for (const limit of BAD_LIMITS) {
        const { post, calls } = harness();
        const res = await post({ action, runId: "run-1", cursor: null, limit });
        expect(res.status, `${action} limit=${JSON.stringify(limit)}`).toBe(400);
        expect(res.json.error).toContain("limit must be an integer from 1 to 40");
        expect(calls).toEqual([]);
      }
    });
  }
});

describe("backup cursors refuse, never restart the walk", () => {
  for (const action of ["chunk", "verify", "restore", "restore-dry-run"]) {
    it(`${action} refuses a present-but-unusable cursor before any bucket touch`, async () => {
      for (const cursor of BAD_CURSORS) {
        const { post, calls } = harness();
        const res = await post({ action, runId: "run-1", cursor });
        expect(res.status, `${action} cursor=${JSON.stringify(cursor)}`).toBe(400);
        expect(res.json.error).toContain("cursor must be a non-empty string or null");
        expect(calls).toEqual([]);
      }
    });
  }

  it("cursor:null still means page one, as every real caller sends", async () => {
    const { post, calls } = harness();
    const res = await post({ action: "chunk", runId: "run-1", cursor: null });
    // No manifest in the stub bucket: the run lookup answers, not a 400.
    expect(res.status).toBe(409);
    expect(calls.length).toBeGreaterThan(0);
  });
});

describe("verify limit is honoured and refused like the others", () => {
  it("refuses a present-but-unusable limit, with or without a cursor", async () => {
    for (const limit of [0, -1, 129, 999, 1.5, "20", null, true, [20]]) {
      for (const extra of [{}, { cursor: null }, { cursor: "0" }]) {
        const { post, calls } = harness();
        const res = await post({ action: "verify", runId: "run-1", ...extra, limit });
        expect(res.status, `limit=${JSON.stringify(limit)} extra=${JSON.stringify(extra)}`).toBe(400);
        expect(res.json.error).toContain("limit must be an integer from 1 to 128");
        expect(calls).toEqual([]);
      }
    }
  });

  it("a limit without a cursor pages from the top instead of verifying everything", async () => {
    const entries = Array.from({ length: 3 }, (_, i) => ({ key: `key-${i}`, size: 1, sha256: "ok", at: 1 }));
    const { post } = harness({ runId: "run-1", complete: true, objectsPrefix: "content-backup-objects/run-1/", entries });
    const res = await post({ action: "verify", runId: "run-1", limit: 2 });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ ok: true, checked: 2, done: false, nextCursor: "2" });
  });
});

describe("backup runId must name a run", () => {
  it("refuses a blank or non-string runId before any bucket touch", async () => {
    for (const action of ["chunk", "verify", "restore", "restore-dry-run"]) {
      for (const runId of ["", "   ", null, 123, ["run-1"]]) {
        const { post, calls } = harness();
        const res = await post({ action, runId, cursor: null });
        expect(res.status, `${action} runId=${JSON.stringify(runId)}`).toBe(400);
        expect(res.json.error).toContain("runId is required");
        expect(calls).toEqual([]);
      }
    }
  });
});
