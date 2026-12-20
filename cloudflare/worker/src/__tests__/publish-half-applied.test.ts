/**
 * A publish that half-landed must not answer "published".
 *
 * hybridPublish writes the body to R2 first and records the key in D1 after.
 * When that D1 write failed, both attempts were swallowed and the caller got a
 * normal success: the body is live at a key no row claims, the ownership guard
 * (which reads published_r2_key) will tell the next pack that key is free, and
 * that pack overwrites it. This drives the real function over a database that
 * refuses the write.
 */
import { describe, expect, it } from "vitest";
import { hybridPublish } from "../content";

function contentBucket() {
  const store = new Map<string, string>();
  return {
    store,
    async get(key: string) {
      const value = store.get(key);
      if (value === undefined) return null;
      return { body: new Response(value).body, httpMetadata: {}, customMetadata: {}, text: async () => value };
    },
    async head(key: string) {
      return store.has(key) ? { key, size: store.get(key)!.length, customMetadata: {} } : null;
    },
    async put(key: string, value: any) {
      store.set(key, typeof value === "string" ? value : new TextDecoder().decode(value));
      return { key };
    },
    async delete(key: string) {
      store.delete(key);
    },
    async list() {
      return { objects: [], truncated: false, delimitedPrefixes: [] };
    },
  };
}

/** A database whose every write fails, and whose reads find nothing. */
function brokenDb() {
  return {
    prepare() {
      return {
        bind() {
          return {
            async run() {
              throw new Error("D1_ERROR: database is locked");
            },
            async first() {
              return null;
            },
            async all() {
              return { results: [] };
            },
          };
        },
        async run() {
          throw new Error("D1_ERROR: database is locked");
        },
        async first() {
          return null;
        },
        async all() {
          return { results: [] };
        },
      };
    },
  };
}

const pack = {
  id: "obj-1",
  title: "Cardiology",
  content_type: "quiz",
  r2_key_base: "content-files/qbank/cardiology",
  target_path: "cardiology",
  published_r2_key: null,
  published_body_sha1: null,
};

describe("a publish whose database write fails", () => {
  it("fails the publish instead of leaving the key unowned", async () => {
    const content = contentBucket();
    const env = { DB: brokenDb(), CONTENT: content, COHORT: "default" } as any;
    await expect(
      hybridPublish(env, { ...pack }, '{"questions":[]}', "cardiology/cardiology.json", { silent: true, force: true }),
    ).rejects.toThrow(/half-applied/i);
  });

  it("says the body is live and names the key, so the operator knows what to do", async () => {
    const content = contentBucket();
    const env = { DB: brokenDb(), CONTENT: content, COHORT: "default" } as any;
    await expect(
      hybridPublish(env, { ...pack }, '{"questions":[]}', "cardiology/cardiology.json", { silent: true, force: true }),
    ).rejects.toThrow(/content-files\/qbank\/cardiology\/cardiology\.json/);
    // The write itself happened: that is exactly why silence was dangerous.
    expect([...content.store.keys()]).toContain("content-files/qbank/cardiology/cardiology.json");
  });

  it("does not fail the publish when the write did land and only the answer was lost", async () => {
    const content = contentBucket();
    let writes = 0;
    const env = {
      COHORT: "default",
      CONTENT: content,
      DB: {
        prepare(sql: string) {
          return {
            bind() {
              return {
                async run() {
                  writes += 1;
                  // The first write lands but reports an error; the readback
                  // then shows the key, so the publish is not a half-apply.
                  throw new Error("D1_ERROR: response lost");
                },
                async first() {
                  if (/SELECT published_r2_key/.test(sql)) return { published_r2_key: "content-files/qbank/cardiology/cardiology.json" };
                  return null;
                },
                async all() {
                  return { results: [] };
                },
              };
            },
          };
        },
      },
    } as any;
    await expect(
      hybridPublish(env, { ...pack }, '{"questions":[]}', "cardiology/cardiology.json", { silent: true, force: true }),
    ).resolves.toBeTruthy();
    expect(writes).toBeGreaterThan(0);
  });
});
