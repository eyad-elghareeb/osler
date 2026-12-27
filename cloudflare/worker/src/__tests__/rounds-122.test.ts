/**
 * Round 122: a partial config write must land on the document it read.
 *
 * Two admin doors edit one section of `_osler.config.json` by reading
 * the whole document, changing their section, and putting the whole
 * document back unconditionally:
 *
 *   POST /v1/admin/guest/revoke  (bumps worker.guestEpoch)
 *   PUT  /v1/admin/billing/plans (replaces worker.billing)
 *
 * A write landing between the read and the put was overwritten by the
 * stale snapshot, answering ok:
 *
 * - a billing save racing the guest kill switch put guestEpoch back
 *   to the value the revoke had just invalidated — every revoked
 *   guest credential worked again;
 * - a guest revoke racing a billing save restored the old plans and
 *   paid-pack list, silently un-selling (or re-pricing) the instance.
 *
 * Both doors now write through one conditional put (onlyIf
 * etagMatches, the content-backup manifest precedent): a document
 * that moved under the edit is re-read and the section re-applied on
 * the fresh copy, bounded; a document that keeps moving refuses
 * with 409 config_changed and writes nothing. A corrupt stored
 * document still refuses 500 before any write, as before.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Webhook dispatcher remains deferred; main/osler-mu61 untouched.
 */
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { handleAdmin } from "../admin";
import { WORKER_CONFIG_KEY } from "../caching";

const origin = "https://worker.test";
const log = { requestId: "r122", info() {}, warn() {}, error() {} } as any;
const session = { user: { id: "admin-r122", username: "admin-r122", role: "admin" } } as any;

const seedConfig = (cfg: unknown) =>
  env.CONTENT.put(WORKER_CONFIG_KEY, typeof cfg === "string" ? cfg : JSON.stringify(cfg, null, 2), {
    httpMetadata: { contentType: "application/json" },
  });

async function storedConfig(): Promise<any> {
  const obj = await env.CONTENT.get(WORKER_CONFIG_KEY);
  return obj ? JSON.parse(await obj.text()) : null;
}

/** Real CONTENT bucket, except a put to the config key first lets the
 *  racing write land — the exact interleaving the guard must survive.
 *  `times` bounds how many puts race; Infinity races every attempt. */
function racedBucket(race: (attempt: number) => Promise<void>, times = 1) {
  let attempts = 0;
  return {
    get: (key: string, opts?: unknown) => (env.CONTENT as any).get(key, opts),
    head: (key: string) => (env.CONTENT as any).head(key),
    delete: (key: string) => (env.CONTENT as any).delete(key),
    list: (opts?: unknown) => (env.CONTENT as any).list(opts),
    put: async (key: string, value: unknown, opts?: unknown) => {
      if (key === WORKER_CONFIG_KEY && attempts < times) {
        attempts += 1;
        await race(attempts);
      }
      return (env.CONTENT as any).put(key, value, opts);
    },
  };
}

async function adminCall(method: string, path: string, bucket: unknown, body?: unknown) {
  const url = new URL(`${origin}${path}`);
  const res = await handleAdmin(
    new Request(url.toString(), {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    { DB: env.DB, CONTENT: bucket, JWT_SECRET: "test-secret" } as any,
    session, url, origin, log, { waitUntil() {} } as any,
  );
  return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any };
}

const audits = async () =>
  ((await env.DB.prepare("SELECT action FROM admin_audit ORDER BY rowid").all<any>()).results ?? [])
    .map((r) => r.action);

beforeEach(async () => {
  await env.DB.prepare("DROP TABLE IF EXISTS admin_audit").run();
  await env.DB.prepare(
    `CREATE TABLE admin_audit (
       id TEXT, actor_id TEXT, action TEXT, target_id TEXT, detail TEXT,
       prev_hash TEXT, row_hash TEXT, created_at INTEGER)`,
  ).run();
  await env.CONTENT.delete(WORKER_CONFIG_KEY);
});

describe("partial config writes must land on the document they read", () => {
  it("a billing save racing the guest kill switch does not un-revoke guests", async () => {
    await seedConfig({ site: { name: "Osler" }, worker: { guestEpoch: 3 } });
    const bucket = racedBucket(async () => {
      // The revoke lands first: epoch 3 -> 4.
      await seedConfig({ site: { name: "Osler" }, worker: { guestEpoch: 4 } });
    });
    const res = await adminCall("PUT", "/v1/admin/billing/plans", bucket, {
      plans: [{ id: "pro", name: "Pro", priceLabel: "2 USD / month" }],
      paidPacks: [],
    });
    expect(res.status).toBe(200);
    const cfg = await storedConfig();
    expect(cfg.worker.guestEpoch).toBe(4);
    expect(cfg.worker.billing.plans.map((p: any) => p.id)).toEqual(["pro"]);
    expect(await audits()).toEqual(["update_billing_plans"]);
  });

  it("a guest revoke racing a billing save does not restore the old plans", async () => {
    await seedConfig({
      site: { name: "Old name" },
      worker: { guestEpoch: 3, billing: { plans: [{ id: "old" }], paidPacks: ["qbank/old"] } },
    });
    const bucket = racedBucket(async () => {
      await seedConfig({
        site: { name: "New name" },
        worker: { guestEpoch: 3, billing: { plans: [{ id: "new" }], paidPacks: [] } },
      });
    });
    const res = await adminCall("POST", "/v1/admin/guest/revoke", bucket);
    expect(res.status).toBe(200);
    expect(res.json.guestEpoch).toBe(4);
    const cfg = await storedConfig();
    expect(cfg.worker.guestEpoch).toBe(4);
    expect(cfg.site.name).toBe("New name");
    expect(cfg.worker.billing.plans.map((p: any) => p.id)).toEqual(["new"]);
    expect(await audits()).toEqual(["revoke_guest_credentials"]);
  });

  it("a document that keeps moving refuses 409 and writes nothing of its own", async () => {
    await seedConfig({ worker: { guestEpoch: 3 } });
    const bucket = racedBucket(async (attempt) => {
      await seedConfig({ worker: { guestEpoch: 3, marker: attempt } });
    }, Number.POSITIVE_INFINITY);
    const res = await adminCall("POST", "/v1/admin/guest/revoke", bucket);
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("config_changed");
    const cfg = await storedConfig();
    // Only the racing writes are stored; the revoke never landed.
    expect(cfg.worker.guestEpoch).toBe(3);
    expect(await audits()).toEqual([]);
  });

  it("an unraced revoke still bumps the epoch, and a corrupt document still refuses", async () => {
    await seedConfig({ worker: { guestEpoch: 7 } });
    const ok = await adminCall("POST", "/v1/admin/guest/revoke", env.CONTENT);
    expect(ok.status).toBe(200);
    expect(ok.json.guestEpoch).toBe(8);
    expect((await storedConfig()).worker.guestEpoch).toBe(8);

    await seedConfig("{not json");
    const corrupt = await adminCall("POST", "/v1/admin/guest/revoke", env.CONTENT);
    expect(corrupt.status).toBe(500);
    const obj = await env.CONTENT.get(WORKER_CONFIG_KEY);
    expect(await obj!.text()).toBe("{not json");
  });

  it("a first billing save on an instance with no config document still lands", async () => {
    const res = await adminCall("PUT", "/v1/admin/billing/plans", env.CONTENT, {
      plans: [{ id: "pro", name: "Pro", priceLabel: "2 USD / month" }],
      paidPacks: [],
    });
    expect(res.status).toBe(200);
    const cfg = await storedConfig();
    expect(cfg.worker.billing.plans.map((p: any) => p.id)).toEqual(["pro"]);
  });
});
