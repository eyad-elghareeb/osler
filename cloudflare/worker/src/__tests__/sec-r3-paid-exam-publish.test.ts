/**
 * Security round 3 (paid/cohort/exam) — exam answer isolation at the
 * publish doors, and the cohort-paid bucket guard without a scope.
 *
 * 1. The admin HTTP publish/approve doors refuse an exam pack (its body
 *    carries `correct` + explanations), but the shared publish core did
 *    not: MCP publish_content / approve_content / bulk_approve /
 *    create_content_pack(publishImmediately) and the scheduled-publish
 *    cron all reach `publishContentObject` -> `hybridPublish`, which
 *    happily wrote the answer key to `content-files/exam/...`.
 * 2. The student content route then served that category to any
 *    session/guest: `exam` is absent from the engine-gate category map,
 *    and "a category missing from this table is not gated".
 * 3. `paidGuardBucket` pre-checked `isPaidPack(billing, pack, scope)`
 *    only, so with no resolved scope a cohort-only paid pack was never
 *    denied at the bucket even though `blockedPacksFor` (reader-cohort
 *    fallback) had it blocked — the fail-safe layer leaked exactly the
 *    packs the verdict layer withheld.
 */
import { describe, expect, it } from "vitest";
import { hybridPublish, publishContentObject } from "../content";
import { paidGuardBucket } from "../pack-access";
import { DEFAULT_PROTECTION, type BillingSettings } from "../entitlements";
import { mintGuestToken } from "../guest-credential";
import worker from "../index";

const EXAM_BODY = JSON.stringify({
  questions: [{ id: "q1", question: "Stem?", options: ["a", "b"], correct: 1, explanation: "because" }],
});

function bucketWith(store: Map<string, string>) {
  return {
    store,
    async get(key: string) {
      const value = store.get(key);
      if (value === undefined) return null;
      return {
        body: new Response(value).body,
        httpMetadata: { contentType: "application/json" },
        customMetadata: {},
        size: value.length,
        etag: `e-${value.length}`,
        text: async () => value,
        json: async () => JSON.parse(value),
        arrayBuffer: async () => new TextEncoder().encode(value),
        writeHttpMetadata: (h: Headers) => h.set("content-type", "application/json"),
      };
    },
    async head(key: string) {
      return store.has(key) ? { key, size: store.get(key)!.length, etag: `e-${store.get(key)!.length}`, customMetadata: {} } : null;
    },
    async put(key: string, value: any) {
      store.set(key, typeof value === "string" ? value : new TextDecoder().decode(value));
      return { key };
    },
    async delete(key: string) {
      store.delete(key);
    },
    async list(opts: { prefix?: string } = {}) {
      return {
        objects: [...store.keys()].filter((k) => k.startsWith(opts.prefix ?? "")).map((key) => ({ key })),
        truncated: false,
        delimitedPrefixes: [],
      };
    },
  };
}

const examObj = {
  id: "obj-exam-1",
  title: "Final exam",
  content_type: "exam",
  r2_key_base: "content/exam/obj-exam-1",
  target_path: "final-exam",
  published_r2_key: null,
  published_body_sha1: null,
  status: "draft",
  cohort_id: "default",
  semester_id: null,
  updated_at: 1,
  created_by: "admin-1",
};

describe("exam packs never publish to student content", () => {
  it("hybridPublish refuses an exam pack and writes no student bytes", async () => {
    const content = bucketWith(new Map());
    const env = { DB: { prepare: () => { throw new Error("must not reach D1"); } }, CONTENT: content, COHORT: "default" } as any;
    await expect(hybridPublish(env, { ...examObj }, EXAM_BODY, "final-exam", { silent: true }))
      .rejects.toThrow(/exam/i);
    expect([...content.store.keys()].filter((k) => k.startsWith("content-files/"))).toEqual([]);
  });

  it("publishContentObject (MCP + scheduled cron door) refuses before claiming the row", async () => {
    const content = bucketWith(new Map([["content/exam/obj-exam-1/draft.json", EXAM_BODY]]));
    const writes: string[] = [];
    const db = {
      prepare(sql: string) {
        return {
          bind() {
            return {
              async first() {
                return /FROM content_objects/.test(sql) ? { ...examObj } : null;
              },
              async run() {
                writes.push(sql);
                return { success: true, meta: { changes: 1 } };
              },
              async all() {
                return { results: [] };
              },
            };
          },
        };
      },
    };
    const env = { DB: db, CONTENT: content, COHORT: "default" } as any;
    await expect(publishContentObject(env, examObj.id, "admin-1")).rejects.toThrow(/exam/i);
    // No claim flip, no student-facing copy of the answer key.
    expect(writes).toEqual([]);
    expect([...content.store.keys()].filter((k) => k.startsWith("content-files/"))).toEqual([]);
  });

  it("the student content route never serves the exam category, even if bytes landed there", async () => {
    const config = JSON.stringify({ site: { name: "Osler" }, worker: { access: { mode: "open" } } });
    const content = bucketWith(new Map([
      ["_osler.config.json", config],
      ["tenants/default/content-files/exam/final-exam/final-exam.json", EXAM_BODY],
    ]));
    const env = {
      DB: { prepare: () => { throw new Error("guest content read must not need D1 here"); } },
      CONTENT: content,
      JWT_SECRET: "test-secret-for-exam-publish-guard",
      ALLOWED_ORIGIN: "https://app.example",
      GEMINI_ENCRYPTION_KEY: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc",
    } as any;
    const guest = await mintGuestToken(env, undefined, "guest-aid", "default");
    const ctx = { waitUntil: (p: Promise<unknown>) => void p, passThroughOnException: () => {} } as any;
    const res = await worker.fetch(
      new Request(
        `https://worker.example/v1/content/exam/final-exam/final-exam.json?g=${encodeURIComponent(guest!.token)}`,
        { headers: { origin: "https://app.example", "cf-connecting-ip": "203.0.113.9" } },
      ),
      env,
      ctx,
    );
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain("because");
  });
});

describe("paidGuardBucket without a resolved scope", () => {
  it("still denies a cohort-only paid pack the reader holds no grant for", async () => {
    const billing: BillingSettings = {
      plans: [],
      paidPacks: [],
      cohortPaidPacks: { "batch-a": ["qbank/paid-pack"] },
      packPrices: {},
      packProtection: {},
      protection: DEFAULT_PROTECTION,
    };
    const content = bucketWith(new Map([["content-files/qbank/paid-pack/01.json", EXAM_BODY]]));
    const db = {
      prepare() {
        return { bind: () => ({ all: async () => ({ results: [] }), first: async () => null, run: async () => ({ meta: { changes: 0 } }) }) };
      },
    } as any;
    const guarded = paidGuardBucket(content as any, {
      db,
      reader: async () => ({ kind: "student" as const, userId: "u1", role: "student", cohort: "batch-a", semester: null }),
      billing,
      scope: null,
    });
    expect(await guarded.get("content-files/qbank/paid-pack/01.json")).toBeNull();
    expect(await guarded.head("content-files/qbank/paid-pack/01.json")).toBeNull();
  });
});
