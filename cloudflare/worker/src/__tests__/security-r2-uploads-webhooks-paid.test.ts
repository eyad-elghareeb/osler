/**
 * Security round 2 — uploads / webhooks / paid residuals:
 *  - MCP staged uploads expire (read/list/stage delete them, cron sweep
 *    reclaims abandoned folders across scope prefixes)
 *  - the dead admin webhook dispatcher is fail-closed if revived
 *    (unsigned/undecryptable hooks skipped, unregistered events fire
 *    nothing, bounded registry/payload/attempts, no redirects) and
 *    stays unwired — Eyad deferred activation
 *  - a push queued while a pack was free genericizes at fan-out if the
 *    pack turned paid (or billing turned unknown) before the hourly
 *    send, title and uid navigate included
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  STAGED_UPLOAD_TTL_MS,
  listUploads,
  readUpload,
  stageUpload,
  sweepExpiredStagedUploads,
  type UploadStore,
} from "../mcp/uploads";
import { dispatchWebhook, MAX_ADMIN_WEBHOOKS } from "../webhook-dispatch";
import { decryptPluginField, encryptField, encryptPluginField } from "../core";
import {
  GENERIC_PACK_DETAIL,
  eventPushCopy,
  fanoutPackEvent,
  queueContentEditPush,
  queueContentPublished,
} from "../push";
import { __setWorkerPlanForTests, invalidateWorkerPlan } from "../worker-plan";
import { EMPTY_BILLING, parseBillingSettings } from "../entitlements";
import { ACCESS_OPEN } from "../access";
import { EMPTY_COHORTS } from "../tenant";
import indexSource from "../index.ts?raw";
import cronSource from "../cron.ts?raw";
import adminSource from "../admin.ts?raw";
import pushSource from "../push.ts?raw";

const NOW = 1_800_000_000_000;
const UUID = "00000000-0000-4000-8000-000000000001";

afterEach(() => invalidateWorkerPlan());

/* ── MCP staged-upload expiry ─────────────────────────────────────── */

function fakeStore(seed: { key: string; uploaded: number; size?: number }[] = []) {
  const objects = new Map(seed.map((o) => [o.key, { ...o, bytes: new Uint8Array([1, 2, 3]) }]));
  const store: UploadStore = {
    async put(key, bytes) {
      objects.set(key, { key, uploaded: NOW, size: bytes.length, bytes });
    },
    async getBytes(key) { return objects.get(key)?.bytes ?? null; },
    async remove(key) { objects.delete(key); },
    async list(prefix) {
      return {
        objects: [...objects.values()]
          .filter((o) => o.key.startsWith(prefix))
          .map((o) => ({ key: o.key, size: o.size ?? 3, uploaded: o.uploaded })),
      };
    },
  };
  return { store, objects };
}

describe("MCP staged uploads expire", () => {
  const old = NOW - STAGED_UPLOAD_TTL_MS - 1;
  const fresh = NOW - STAGED_UPLOAD_TTL_MS + 60_000;

  it("read refuses and deletes an expired file, serves a fresh one", async () => {
    const expired = fakeStore([{ key: `mcp-uploads/user-1/${UUID}/pack.json`, uploaded: old }]);
    expect(await readUpload(expired.store, "user-1", UUID, NOW)).toBeNull();
    expect(expired.objects.size).toBe(0);

    const alive = fakeStore([{ key: `mcp-uploads/user-1/${UUID}/pack.json`, uploaded: fresh }]);
    const read = await readUpload(alive.store, "user-1", UUID, NOW);
    expect(read?.filename).toBe("pack.json");
    expect(alive.objects.size).toBe(1);
  });

  it("list deletes expired files instead of offering dead ids", async () => {
    const { store, objects } = fakeStore([
      { key: `mcp-uploads/user-1/${UUID}/old.json`, uploaded: old },
      { key: "mcp-uploads/user-1/00000000-0000-4000-8000-000000000002/new.json", uploaded: fresh },
    ]);
    const listed = await listUploads(store, "user-1", NOW);
    expect(listed.map((u) => u.filename)).toEqual(["new.json"]);
    expect(listed[0].expiresAt).toBe(fresh + STAGED_UPLOAD_TTL_MS);
    expect(objects.size).toBe(1);
  });

  it("staging sweeps the owner's expired files and stamps expiry", async () => {
    const { store, objects } = fakeStore([
      { key: `mcp-uploads/user-1/${UUID}/old.json`, uploaded: old },
    ]);
    const staged = await stageUpload(store, "user-1",
      { filename: "pack.json", bytes: new TextEncoder().encode("{}") }, NOW);
    expect(staged.uploadedAt).toBe(NOW);
    expect(staged.expiresAt).toBe(NOW + STAGED_UPLOAD_TTL_MS);
    expect([...objects.keys()]).toEqual([staged.key]);
  });

  it("the cron sweep reclaims expired files across scope prefixes only", async () => {
    const objects = new Map<string, number>([
      [`mcp-uploads/user-1/${UUID}/a.json`, old],
      [`tenants/batch-61/mcp-uploads/user-2/${UUID}/b.json`, old],
      [`tenants/batch-61/s/sem-7/mcp-uploads/user-3/${UUID}/c.json`, old],
      [`tenants/batch-61/mcp-uploads/user-2/00000000-0000-4000-8000-000000000009/fresh.json`, fresh],
      // Not the staged shape: never the sweep's to delete.
      ["tenants/batch-61/content-files/qbank/cardio/pack.json", old],
      ["mcp-uploads/user-1/not-a-uuid/d.json", old],
    ]);
    const bucket = {
      async list(options: { prefix: string; delimiter?: string }) {
        const keys = [...objects.keys()].filter((k) => k.startsWith(options.prefix));
        if (options.delimiter) {
          const prefixes = new Set<string>();
          for (const key of keys) {
            const rest = key.slice(options.prefix.length);
            const slash = rest.indexOf("/");
            if (slash > 0) prefixes.add(options.prefix + rest.slice(0, slash + 1));
          }
          return { objects: [], delimitedPrefixes: [...prefixes] };
        }
        return {
          objects: keys.map((key) => ({ key, uploaded: objects.get(key) })),
        };
      },
      async delete(keys: string | string[]) {
        for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
      },
    };
    expect(await sweepExpiredStagedUploads(bucket as never, NOW)).toBe(3);
    expect([...objects.keys()].sort()).toEqual([
      "mcp-uploads/user-1/not-a-uuid/d.json",
      "tenants/batch-61/content-files/qbank/cardio/pack.json",
      "tenants/batch-61/mcp-uploads/user-2/00000000-0000-4000-8000-000000000009/fresh.json",
    ]);
    // Wired into the slow-prune cron leg, raw bucket.
    expect(cronSource).toContain("sweepExpiredStagedUploads(env.CONTENT");
  });
});

/* ── Admin webhook dispatcher, fail-closed and unwired ────────────── */

const JWT_SECRET = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))
  .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function webhookEnv(hooks: Record<string, unknown>[]) {
  const updates: { sql: string; args: unknown[] }[] = [];
  const db = {
    prepare: (sql: string) => ({
      bind: (...args: unknown[]) => ({
        all: async () => ({ results: hooks }),
        run: async () => { updates.push({ sql, args }); return { meta: { changes: 1 } }; },
      }),
    }),
  };
  return { DB: db as never, JWT_SECRET, updates };
}

function recordingFetch(status = 200) {
  const calls: { url: string; init: any }[] = [];
  const fetchFn = (async (url: string, init: any) => {
    calls.push({ url: String(url), init });
    return new Response(null, { status });
  }) as never;
  return { calls, fetchFn };
}

const hook = (over: Record<string, unknown> = {}) => ({
  id: "hook-1",
  url: "https://hooks.example.com/osler",
  events: JSON.stringify(["user.registered"]),
  secret: "legacy-plaintext-secret-0123456789",
  ...over,
});

describe("admin webhook dispatcher fails closed", () => {
  it("is not wired to any event (activation stays Eyad's call)", () => {
    for (const source of [indexSource, cronSource, adminSource]) {
      expect(source).not.toContain("dispatchWebhook(");
    }
  });

  it("signs with a timestamp and never follows redirects", async () => {
    const { calls, fetchFn } = recordingFetch();
    const result = await dispatchWebhook(webhookEnv([hook()]),
      "user.registered", { userId: "u1" }, { fetchFn, nowMs: NOW, sleep: async () => {} });
    expect(result).toEqual({ delivered: 1, skipped: 0, failed: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0].init.redirect).toBe("manual");
    expect(calls[0].init.headers["x-osler-signature"]).toMatch(/^sha256=/);
    expect(calls[0].init.headers["x-osler-timestamp"]).toBe(String(Math.floor(NOW / 1000)));
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
  });

  it("skips unsigned, blank, undecryptable and ciphertext-secret hooks", async () => {
    const encrypted = `enc2:${await encryptField("a-real-secret-0123456789", JWT_SECRET, "admin-webhook")}`;
    const wrongContext = `enc2:${await encryptField("a-real-secret-0123456789", JWT_SECRET, "plugin-webhook")}`;
    const { calls, fetchFn } = recordingFetch();
    const result = await dispatchWebhook(webhookEnv([
      hook({ secret: null }),
      hook({ secret: "" }),
      hook({ secret: "   " }),
      hook({ secret: "enc2:not-a-ciphertext" }),
      hook({ secret: wrongContext }),
      hook({ secret: encrypted }),
    ]), "user.registered", { userId: "u1" }, { fetchFn, nowMs: NOW, sleep: async () => {} });
    // Only the correctly-encrypted hook fires; nothing goes unsigned.
    expect(result.delivered).toBe(1);
    expect(result.skipped).toBe(5);
    expect(calls).toHaveLength(1);
    expect(calls[0].init.headers["x-osler-signature"]).toMatch(/^sha256=.+/);
  });

  it("an encrypted hook with no JWT secret configured is skipped", async () => {
    const encrypted = `enc2:${await encryptField("a-real-secret-0123456789", JWT_SECRET, "admin-webhook")}`;
    const { calls, fetchFn } = recordingFetch();
    const env = { ...webhookEnv([hook({ secret: encrypted })]), JWT_SECRET: undefined };
    const result = await dispatchWebhook(env as never,
      "user.registered", {}, { fetchFn, sleep: async () => {} });
    expect(result).toEqual({ delivered: 0, skipped: 1, failed: 0 });
    expect(calls).toHaveLength(0);
  });

  it("dedicated-key rows fire, legacy rows upgrade by compare-and-swap", async () => {
    const DEDICATED = Buffer.from(new Uint8Array(48).fill(9)).toString("base64url");
    const dedicatedEnv = { JWT_SECRET, PLUGIN_FIELD_ENCRYPTION_KEY: DEDICATED };
    const dedicatedRow = `enc2:${await encryptPluginField("dedicated-secret-0123456789", dedicatedEnv, "admin-webhook")}`;
    const legacyRow = `enc2:${await encryptField("legacy-secret-0123456789", JWT_SECRET, "admin-webhook")}`;
    const { calls, fetchFn } = recordingFetch();
    const env = {
      ...webhookEnv([
        hook({ id: "hook-dedicated", secret: dedicatedRow }),
        hook({ id: "hook-legacy", secret: legacyRow }),
        hook({ id: "hook-plain", secret: "plaintext-secret-0123456789" }),
      ]),
      PLUGIN_FIELD_ENCRYPTION_KEY: DEDICATED,
    };
    const result = await dispatchWebhook(env as never,
      "user.registered", {}, { fetchFn, nowMs: NOW, sleep: async () => {} });
    // All three fire: dedicated read, legacy read, plaintext read.
    expect(result).toEqual({ delivered: 3, skipped: 0, failed: 0 });
    expect(calls).toHaveLength(3);
    // Legacy + plaintext rows re-encrypt under the dedicated key,
    // compare-and-swap on the exact stored value; the dedicated row
    // is already current and is not rewritten.
    expect(env.updates).toHaveLength(2);
    for (const update of env.updates) {
      expect(update.sql).toBe("UPDATE webhooks SET secret = ? WHERE id = ? AND secret = ?");
      const [stored, id, previous] = update.args as [string, string, string];
      expect(stored.startsWith("enc2:")).toBe(true);
      const plain = await decryptPluginField(stored.slice(5), dedicatedEnv, "admin-webhook");
      expect(plain).toBe(id === "hook-legacy"
        ? "legacy-secret-0123456789" : "plaintext-secret-0123456789");
      expect(previous).toBe(id === "hook-legacy" ? legacyRow : "plaintext-secret-0123456789");
    }
    // A dedicated-key row with the dedicated key removed is skipped,
    // never signed with its ciphertext.
    const orphan = recordingFetch();
    const orphanResult = await dispatchWebhook(
      webhookEnv([hook({ secret: dedicatedRow })]),
      "user.registered", {}, { fetchFn: orphan.fetchFn, sleep: async () => {} });
    expect(orphanResult).toEqual({ delivered: 0, skipped: 1, failed: 0 });
    expect(orphan.calls).toHaveLength(0);
  });

  it("unregistered events and oversized payloads fire nothing", async () => {
    const { calls, fetchFn } = recordingFetch();
    const env = webhookEnv([hook()]);
    for (const event of ["user.deleted", "xuser.registered", "", "USER.REGISTERED"]) {
      const result = await dispatchWebhook(env, event, {}, { fetchFn, sleep: async () => {} });
      expect(result).toEqual({ delivered: 0, skipped: 0, failed: 0 });
    }
    const big = await dispatchWebhook(env, "user.registered",
      { blob: "x".repeat(70_000) }, { fetchFn, sleep: async () => {} });
    expect(big.delivered).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("re-vets stored URLs and exact subscriptions at fire time", async () => {
    const { calls, fetchFn } = recordingFetch();
    const result = await dispatchWebhook(webhookEnv([
      hook({ url: "https://127.0.0.1/hook" }),
      hook({ url: "http://hooks.example.com/hook" }),
      hook({ events: JSON.stringify(["user.registered.extra"]) }),
      hook({ events: "not json" }),
    ]), "user.registered", {}, { fetchFn, sleep: async () => {} });
    expect(result).toEqual({ delivered: 0, skipped: 4, failed: 0 });
    expect(calls).toHaveLength(0);
  });

  it("retries are bounded and creation refuses unsigned/oversized registries", async () => {
    const { calls, fetchFn } = recordingFetch(500);
    const result = await dispatchWebhook(webhookEnv([hook()]),
      "user.registered", {}, { fetchFn, sleep: async () => {} });
    expect(result.failed).toBe(1);
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls.length).toBeLessThanOrEqual(3);
    expect(MAX_ADMIN_WEBHOOKS).toBe(50);
    expect(adminSource).toContain("secret must be at least 16 characters");
    expect(adminSource).toContain("(SELECT COUNT(*) FROM webhooks) < ${MAX_ADMIN_WEBHOOKS}");
  });
});

/* ── Paid push recheck at fan-out ─────────────────────────────────── */

function setBilling(billing = parseBillingSettings({
  cohortPaidPacks: { "batch-10": ["qbank/secret-pack"] },
})) {
  __setWorkerPlanForTests(false, 0, ACCESS_OPEN, EMPTY_COHORTS, new Set(), null, billing);
}

function fakeDb() {
  const calls: { sql: string; binds: unknown[] }[] = [];
  const db = {
    prepare(sql: string) {
      const call = { sql, binds: [] as unknown[] };
      calls.push(call);
      return {
        bind(...args: unknown[]) { call.binds = args; return this; },
        async run() { return { meta: { changes: 1 } }; },
      };
    },
  };
  return { db: db as never, calls };
}
const configured = { VAPID_PUBLIC_KEY: "pub", VAPID_PRIVATE_KEY: "priv" };

describe("paid push recheck at fan-out", () => {
  it("a pack made paid after queueing genericizes, title and uid gone", async () => {
    setBilling(EMPTY_BILLING);
    const { db, calls } = fakeDb();
    await queueContentPublished({ DB: db, ...configured } as never, {
      objectId: "obj-1", title: "Secret Pack Title",
      packId: "qbank/secret-pack", cohortId: "batch-10",
    });
    const queuedBody = String(calls[0].binds[2]);
    // While free, the title would have sent.
    expect(fanoutPackEvent({
      kind: "content", body: queuedBody, navigate: "/", cohort_id: "batch-10",
    })).toEqual({ body: "Secret Pack Title", navigate: "/", generic: false });

    // The pack turns paid before the hourly fan-out.
    setBilling();
    const resolved = fanoutPackEvent({
      kind: "content", body: queuedBody, navigate: "/", cohort_id: "batch-10",
    });
    expect(resolved).toEqual({ body: GENERIC_PACK_DETAIL, navigate: "/", generic: true });
    const copy = eventPushCopy(
      { kind: "content", title: "x", body: queuedBody, cohort_id: "batch-10" }, "en");
    expect(copy.body).not.toContain("Secret");
    expect(copy.body).not.toContain("packId");
  });

  it("a correction made paid after queueing loses its uid navigate", async () => {
    setBilling(EMPTY_BILLING);
    const { db, calls } = fakeDb();
    await queueContentEditPush({ DB: db, ...configured } as never, {
      packUid: "secret-uid", packTitle: "Secret Pack Title",
      packId: "qbank/secret-pack", cohortId: "batch-10",
    });
    const queuedBody = String(calls[0].binds[3]);
    const queuedNavigate = String(calls[0].binds[4]);
    expect(queuedNavigate).toBe("/qbank/?uid=secret-uid");
    setBilling();
    expect(fanoutPackEvent({
      kind: "content-edit", body: queuedBody, navigate: queuedNavigate, cohort_id: "batch-10",
    })).toEqual({ body: GENERIC_PACK_DETAIL, navigate: "/", generic: true });
  });

  it("legacy rows and unknown billing fail closed; free packs keep titles", () => {
    setBilling();
    // Pre-recheck row: plain title, no pack id. Anything sold anywhere
    // means it cannot prove itself free.
    expect(fanoutPackEvent({
      kind: "content", body: "Maybe Paid Title", navigate: "/", cohort_id: "batch-10",
    }).generic).toBe(true);
    // A named free pack in the same cohort keeps its title.
    expect(fanoutPackEvent({
      kind: "content",
      body: JSON.stringify({ packId: "qbank/free-pack", detail: "Free Title" }),
      navigate: "/", cohort_id: "batch-10",
    })).toEqual({ body: "Free Title", navigate: "/", generic: false });
    // Billing unknown at fan-out genericizes even a named pack.
    invalidateWorkerPlan();
    expect(fanoutPackEvent({
      kind: "content",
      body: JSON.stringify({ packId: "qbank/free-pack", detail: "Free Title" }),
      navigate: "/", cohort_id: "batch-10",
    }).generic).toBe(true);
    // Nothing sold anywhere: a legacy row is provably free.
    setBilling(EMPTY_BILLING);
    expect(fanoutPackEvent({
      kind: "content", body: "Open Title", navigate: "/", cohort_id: "batch-10",
    })).toEqual({ body: "Open Title", navigate: "/", generic: false });
  });

  it("the fan-out persists genericization under its lease", () => {
    const cron = pushSource.slice(pushSource.indexOf("export async function runPushCron"));
    expect(cron).toContain("fanoutPackEvent(event)");
    expect(cron).toContain(
      "UPDATE push_events SET body = ?, navigate = ? WHERE event_key = ? AND claim_token = ?");
  });
});
