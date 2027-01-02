/**
 * Round 128: omitting the cohort must not bypass per-cohort guest closure.
 *
 * `resolveGuestClaim` treated a batch as a new claim only when the body
 * NAMED one different from the carried claim. A fresh guest naming none
 * fell through to the instance batch with no registry read at all, so
 * when an admin closed (or archived) the default batch to guests:
 *
 *   POST /v1/guest/token {"cohort":"default"}  -> 403 cohort_guest_closed
 *   POST /v1/guest/token {}                    -> 200, credential for default
 *
 * The same held at the other mint door, /v1/guest/verify. A fresh
 * unnamed mint is a first claim on the instance batch and now pays the
 * one registry read a named claim pays. A carried claim is untouched:
 * a credential minted before the closure still renews unnamed, with no
 * read, until it lapses — the grace a closed batch owes its guests.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Webhook dispatcher remains deferred; main/osler-mu61 untouched.
 */
import { env as testEnv } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { ACCESS_OPEN } from "../access";
import { resetCacheFlags } from "../caching";
import { EMPTY_BILLING } from "../entitlements";
import { mintGuestToken } from "../guest-credential";
import worker from "../index";
import { __setWorkerPlanForTests, invalidateWorkerPlan } from "../worker-plan";
import { adoptCohortSchema } from "./helpers/schema";

const JWT_SECRET = "<redacted>";
const ALLOWED = "https://app.example";
const OPEN_BATCH = "batch-open-128";
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;

const CONFIG = JSON.stringify({
  site: { name: "Osler" },
  worker: { access: { mode: "open" }, cohorts: { default: "default", hosts: {} } },
});

function makeEnv() {
  const store = new Map([["_osler.config.json", CONFIG]]);
  const bucket = {
    get: async (key: string) =>
      store.has(key)
        ? { text: async () => store.get(key)!, body: new Response(store.get(key)!).body, httpMetadata: {}, customMetadata: {}, arrayBuffer: async () => new TextEncoder().encode(store.get(key)!) }
        : null,
    head: async (key: string) => (store.has(key) ? { size: store.get(key)!.length, etag: "e" } : null),
    put: async (key: string, value: unknown) => void store.set(key, String(value)),
    delete: async (key: string) => void store.delete(key),
    list: async () => ({ objects: [], truncated: false, delimitedPrefixes: [] }),
  };
  return { ...testEnv, CONTENT: bucket, JWT_SECRET, ALLOWED_ORIGIN: ALLOWED, TURNSTILE_ENABLED: "false" } as any;
}

let ipSeq = 0;
function post(env: any, path: string, body: unknown) {
  ipSeq += 1;
  return worker.fetch(
    new Request(`https://worker.example${path}`, {
      method: "POST",
      headers: { origin: ALLOWED, "cf-connecting-ip": `203.0.113.${ipSeq}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    env,
    ctx,
  );
}

beforeEach(async () => {
  resetCacheFlags();
  invalidateWorkerPlan();
  __setWorkerPlanForTests(false, 0, ACCESS_OPEN, { default: "default", hosts: {} } as any, new Set([ALLOWED]), null, EMPTY_BILLING);
  await adoptCohortSchema(testEnv.DB);
  // The instance's own batch, closed to guests; another batch still open,
  // so a refusal below is the closure speaking, not a blanket shutdown.
  await testEnv.DB.prepare(
    `INSERT INTO cohorts (id, label, kind, status, listed, guest_open, created_at, updated_at)
     VALUES ('default', 'Default', 'batch', 'active', 1, 0, 0, 0),
            (?, 'Open batch', 'batch', 'active', 1, 1, 0, 0)
     ON CONFLICT(id) DO UPDATE SET status = excluded.status, guest_open = excluded.guest_open`,
  ).bind(OPEN_BATCH).run();
});

describe("a fresh guest mint against a guest-closed default batch", () => {
  it("refuses an unnamed mint exactly as it refuses naming the closed batch", async () => {
    const env = makeEnv();

    const named = await post(env, "/v1/guest/token", { cohort: "default" });
    expect(named.status).toBe(403);
    expect(await named.json()).toMatchObject({ code: "cohort_guest_closed" });

    const unnamed = await post(env, "/v1/guest/token", {});
    expect(unnamed.status).toBe(403);
    const body: any = await unnamed.json();
    expect(body).toMatchObject({ code: "cohort_guest_closed" });
    expect(body.token).toBeUndefined();
  });

  it("refuses an unnamed mint at the verify door too", async () => {
    const env = makeEnv();
    const res = await post(env, "/v1/guest/verify", { turnstileToken: "test-token-0123456789" });
    expect(res.status).toBe(403);
    const body: any = await res.json();
    expect(body).toMatchObject({ code: "cohort_guest_closed" });
    expect(body.token).toBeUndefined();
  });

  it("still mints for a batch that is open to guests", async () => {
    const env = makeEnv();
    const res = await post(env, "/v1/guest/token", { cohort: OPEN_BATCH });
    expect(res.status).toBe(200);
    expect((await res.json() as any).token).toBeTruthy();
  });

  it("still renews a credential minted before the closure, unnamed", async () => {
    const env = makeEnv();
    const carried = await mintGuestToken(env, undefined, "device-128", "default");
    expect(carried?.token).toBeTruthy();

    const renewed = await post(env, "/v1/guest/token", { refresh: carried!.token });
    expect(renewed.status).toBe(200);
    expect((await renewed.json() as any).token).toBeTruthy();
  });
});
