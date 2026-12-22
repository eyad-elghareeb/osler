/**
 * A reader that cannot be resolved is a failure, not an anonymous visitor.
 *
 * `requestReader` used to catch every resolution error and answer
 * ANONYMOUS_READER, so a D1/session outage dressed itself as a guest: the
 * content gate answered 401, the paid verdict said "sign in to buy it", and
 * manifests/search filtered for nobody. The bucket guard swallowed the same
 * failure as "every paid pack is missing". Both now propagate, so the route
 * answers its 500 and the outage looks like an outage. Anonymous remains the
 * answer only when there is genuinely no credential.
 */
import { describe, expect, it } from "vitest";
import { paidGuardBucket, requestReader } from "../pack-access";
import { EMPTY_BILLING } from "../entitlements";

const req = () => new Request("https://app.example/v1/content/qbank/paid-pack/questions.json");

describe("requestReader failure", () => {
  it("propagates a session failure instead of answering anonymous", async () => {
    await expect(
      requestReader({
        request: req(),
        env: {},
        url: new URL("https://app.example/v1/content/qbank/paid-pack/questions.json"),
        session: async () => {
          throw new Error("D1 unavailable");
        },
      }),
    ).rejects.toThrow("D1 unavailable");
  });

  it("still answers anonymous when there is genuinely no credential", async () => {
    const reader = await requestReader({
      request: req(),
      env: {},
      url: new URL("https://app.example/v1/content/qbank/paid-pack/questions.json"),
      session: async () => null,
    });
    expect(reader.kind).toBe("anonymous");
  });
});

describe("paidGuardBucket failure", () => {
  it("propagates a reader failure instead of reading paid packs as missing", async () => {
    const bucket = {
      get: async () => ({ body: "bytes" }),
      head: async () => ({}),
      list: async () => ({ objects: [], delimitedPrefixes: [] }),
    } as unknown as R2Bucket;
    const billing = { ...EMPTY_BILLING, paidPacks: ["qbank/paid-pack"] };
    const guarded = paidGuardBucket(bucket, {
      db: {} as D1Database,
      reader: async () => {
        throw new Error("D1 unavailable");
      },
      billing,
    });
    await expect(guarded.get("content-files/qbank/paid-pack/questions.json")).rejects.toThrow("D1 unavailable");
  });
});
