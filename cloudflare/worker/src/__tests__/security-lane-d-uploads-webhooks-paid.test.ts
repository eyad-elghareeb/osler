/**
 * Security lane D — uploads / webhooks / paid residuals, next layer:
 *  - MCP staged-upload expiry survives key-only listings (UUIDv7 ids
 *    embed the staging instant), ISO timestamps parse, unknown sizes
 *    count against the byte cap, and the cron sweep rotates its
 *    enumeration so tenants past the bound are not starved forever
 *  - the unwired admin webhook dispatcher fails closed on a malformed
 *    dedicated key and on short legacy secrets; legacy plaintext /
 *    legacy-key rows migrate at rest from cron WITHOUT dispatching
 *  - an absent JWT_SECRET never reads a ciphertext back as plaintext
 *  - webhook URLs refuse bare intranet labels
 *  - paid-pack push re-decides the navigate per send (not per page)
 *    and refreshes billing per page; announcements re-check liveness
 *    per page
 *  - the EPUB reader verifies entries actually inflate to their
 *    declared size before JSZip's uncapped inflate (script probe:
 *    scripts/epub-body-cap.ts)
 */
import { describe, expect, it } from "vitest";
import {
  MAX_UPLOAD_BYTES,
  STAGED_UPLOAD_TTL_MS,
  listUploads,
  newStagedUploadId,
  readUpload,
  stageUpload,
  stagedUploadExpired,
  stagedUploadIdInstant,
  sweepExpiredStagedUploads,
  type UploadStore,
} from "../mcp/uploads";
import { dispatchWebhook, migrateLegacyAdminWebhookSecrets } from "../webhook-dispatch";
import { validWebhookUrl } from "../webhook-url";
import {
  decryptPluginField,
  decryptPluginFieldDetailed,
  encryptField,
  encryptPluginField,
} from "../core";
import pushSource from "../push.ts?raw";
import cronSource from "../cron.ts?raw";
import epubOpenSource from "../../../../src/lib/osler/epub/open.ts?raw";

const NOW = 1_800_000_000_000;
const JWT = Buffer.from(new Uint8Array(48).fill(7)).toString("base64url");
const DEDICATED = Buffer.from(new Uint8Array(48).fill(9)).toString("base64url");

function memoryStore(objects: { key: string; size?: number; uploaded?: number }[]) {
  const removed: string[] = [];
  const store: UploadStore = {
    async put() {},
    async getBytes() { return new TextEncoder().encode("{}"); },
    async remove(key) { removed.push(key); },
    async list(prefix) {
      return { objects: objects.filter((o) => o.key.startsWith(prefix)) };
    },
  };
  return { store, removed };
}

describe("staged-upload expiry on key-only listings", () => {
  it("new ids are UUIDv7 carrying the staging instant", () => {
    const id = newStagedUploadId(NOW);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(stagedUploadIdInstant(id)).toBe(NOW);
    // A v4 id's random bits are never read as an instant.
    expect(stagedUploadIdInstant("00000000-0000-4000-8000-000000000001")).toBe(0);
  });

  it("a v7 file past the TTL expires with no listing timestamp at all", async () => {
    const oldId = newStagedUploadId(NOW - STAGED_UPLOAD_TTL_MS - 1);
    const freshId = newStagedUploadId(NOW);
    const { store, removed } = memoryStore([
      { key: `mcp-uploads/user-1/${oldId}/old.json` },
      { key: `mcp-uploads/user-1/${freshId}/fresh.json` },
    ]);
    const listed = await listUploads(store, "user-1", NOW);
    expect(listed.map((u) => u.uploadId)).toEqual([freshId]);
    expect(listed[0].uploadedAt).toBe(NOW);
    expect(listed[0].expiresAt).toBe(NOW + STAGED_UPLOAD_TTL_MS);
    expect(removed).toEqual([`mcp-uploads/user-1/${oldId}/old.json`]);
    await expect(readUpload(store, "user-1", oldId, NOW)).resolves.toBeNull();
  });

  it("ISO-string and Date timestamps expire; a refreshed listing cannot extend a v7 id", () => {
    const oldIso = new Date(NOW - STAGED_UPLOAD_TTL_MS - 1).toISOString();
    expect(stagedUploadExpired(oldIso, NOW)).toBe(true);
    expect(stagedUploadExpired(new Date(NOW - STAGED_UPLOAD_TTL_MS - 1), NOW)).toBe(true);
    const oldId = newStagedUploadId(NOW - STAGED_UPLOAD_TTL_MS - 1);
    expect(stagedUploadExpired(NOW, NOW, oldId)).toBe(true);
  });

  it("unknown sizes count at the per-file cap against the byte bound", async () => {
    // 201 key-only files: at 10 MB accounted each that is past the
    // 2 GB cap, where zero-accounting read them as no bytes at all.
    const objects = Array.from({ length: 201 }, (_, i) => ({
      key: `mcp-uploads/user-1/${newStagedUploadId(NOW - i)}/f${i}.json`,
    }));
    const { store } = memoryStore(objects);
    await expect(stageUpload(store, "user-1",
      { filename: "new.json", bytes: new TextEncoder().encode("{}") }, NOW))
      .rejects.toThrow(/Staged-upload limit reached/);
    expect(201 * MAX_UPLOAD_BYTES).toBeGreaterThan(2_000_000_000);
  });

  it("the sweep rotates tenants past the enumeration bound", async () => {
    // 250 tenants, each with one expired file. One run enumerates at
    // most 200; rotation by the hour means a later run reaches the
    // tenants the first run's bound cut off.
    const tenants = Array.from({ length: 250 }, (_, i) => `tenants/t${i}/`);
    const deleted = new Set<string>();
    const bucket = {
      async list(options: { prefix: string; delimiter?: string }) {
        if (options.prefix === "tenants/" && options.delimiter) {
          return { delimitedPrefixes: tenants };
        }
        if (options.prefix.endsWith("/s/") && options.delimiter) return { delimitedPrefixes: [] };
        const m = /^tenants\/(t\d+)\/mcp-uploads\/$/.exec(options.prefix);
        if (m) {
          const key = `tenants/${m[1]}/mcp-uploads/user-1/00000000-0000-7000-8000-000000000001/old.json`;
          return deleted.has(key) ? { objects: [] } : { objects: [{ key, uploaded: NOW - STAGED_UPLOAD_TTL_MS - 1 }] };
        }
        return { objects: [] };
      },
      async delete(keys: string | string[]) {
        for (const k of Array.isArray(keys) ? keys : [keys]) deleted.add(k);
      },
    };
    for (let hour = 0; hour < 8; hour += 1) {
      await sweepExpiredStagedUploads(bucket as never, NOW + hour * 21_600_000);
    }
    // Tenants past the 200-enumeration bound are reached (a fixed
    // order never looked at them), and coverage keeps moving past
    // one run's 40-page window.
    expect([...deleted].some((k) => /^tenants\/t2\d\d\//.test(k))).toBe(true);
    expect(deleted.size).toBeGreaterThan(40);
  });
});

function webhookDb(hooks: Record<string, unknown>[]) {
  const updates: { sql: string; args: unknown[] }[] = [];
  const env = {
    DB: {
      prepare(sql: string) {
        return {
          args: [] as unknown[],
          bind(...args: unknown[]) { this.args = args; return this; },
          async all() { return { results: sql.includes("FROM webhooks") ? hooks : [] }; },
          async run() {
            updates.push({ sql, args: this.args });
            return { meta: { changes: 1 } };
          },
        };
      },
    },
    JWT_SECRET: JWT,
  };
  return { env, updates };
}

const hook = (over: Record<string, unknown> = {}) => ({
  id: "hook-1",
  url: "https://hooks.example.com/osler",
  events: JSON.stringify(["user.registered"]),
  secret: "a-legacy-secret-0123456789",
  ...over,
});

describe("admin webhook dispatcher + legacy migration", () => {
  it("a malformed dedicated key skips even a plaintext hook", async () => {
    const { env } = webhookDb([hook()]);
    const calls: string[] = [];
    const result = await dispatchWebhook(
      { ...env, PLUGIN_FIELD_ENCRYPTION_KEY: "short" } as never,
      "user.registered", {},
      { fetchFn: (async (url: string) => { calls.push(String(url)); return new Response("ok"); }) as never, sleep: async () => {} },
    );
    expect(result).toEqual({ delivered: 0, skipped: 1, failed: 0 });
    expect(calls).toHaveLength(0);
  });

  it("a short legacy secret never signs", async () => {
    const { env } = webhookDb([hook({ secret: "short" })]);
    const result = await dispatchWebhook(env as never, "user.registered", {},
      { fetchFn: (async () => new Response("ok")) as never, sleep: async () => {} });
    expect(result).toEqual({ delivered: 0, skipped: 1, failed: 0 });
  });

  it("cron migration re-encrypts plaintext and legacy-key rows, sends nothing", async () => {
    const legacyRow = `enc2:${await encryptField("legacy-secret-0123456789", JWT, "admin-webhook")}`;
    const dedicatedRow = `enc2:${await encryptPluginField("dedicated-secret-0123456789",
      { JWT_SECRET: JWT, PLUGIN_FIELD_ENCRYPTION_KEY: DEDICATED }, "admin-webhook")}`;
    const { env, updates } = webhookDb([
      hook({ id: "plain", secret: "plaintext-secret-0123456789" }),
      hook({ id: "legacy", secret: legacyRow }),
      hook({ id: "dedicated", secret: dedicatedRow }),
      hook({ id: "short", secret: "short" }),
      hook({ id: "orphan", secret: `enc2:${await encryptField("orphan-secret-0123456789", DEDICATED, "other-context")}` }),
    ]);
    const result = await migrateLegacyAdminWebhookSecrets(
      { ...env, PLUGIN_FIELD_ENCRYPTION_KEY: DEDICATED } as never);
    expect(result).toEqual({ migrated: 2, skipped: 2 });
    expect(updates).toHaveLength(2);
    for (const update of updates) {
      expect(update.sql).toBe("UPDATE webhooks SET secret = ? WHERE id = ? AND secret = ?");
      const [stored, id] = update.args as [string, string];
      expect(stored.startsWith("enc2:")).toBe(true);
      await expect(decryptPluginField(stored.slice(5),
        { JWT_SECRET: JWT, PLUGIN_FIELD_ENCRYPTION_KEY: DEDICATED }, "admin-webhook"))
        .resolves.toBe(id === "plain" ? "plaintext-secret-0123456789" : "legacy-secret-0123456789");
    }
    // Wired into cron's slow cadence, and dispatch stays unwired.
    expect(cronSource).toContain("migrateLegacyAdminWebhookSecrets(env)");
    expect(cronSource).not.toContain("dispatchWebhook(");
  });

  it("bare intranet labels are not webhook destinations", () => {
    for (const url of ["https://printer/hook", "https://metadata/hook", "https://intranet/hook"]) {
      expect(validWebhookUrl(url).ok).toBe(false);
    }
    expect(validWebhookUrl("https://hooks.example.com/hook").ok).toBe(true);
    expect(validWebhookUrl("https://8.8.8.8/hook").ok).toBe(true);
  });
});

describe("dedicated-key migration reads", () => {
  it("an absent JWT_SECRET never reads a ciphertext as plaintext", async () => {
    const ciphertext = await encryptField("a-real-secret-0123456789", JWT, "plugin-setting");
    await expect(decryptPluginFieldDetailed(ciphertext,
      { JWT_SECRET: "" }, "plugin-setting"))
      .resolves.toEqual({ value: null, key: null, needsUpgrade: false });
    // A genuine plaintext row still reads and flags for upgrade.
    await expect(decryptPluginFieldDetailed("legacy plaintext secret",
      { JWT_SECRET: "" }, "admin-webhook"))
      .resolves.toEqual({ value: "legacy plaintext secret", key: "plaintext", needsUpgrade: true });
  });
});

describe("paid push + EPUB declared-size residuals", () => {
  it("fan-out refreshes billing per page and re-decides navigate per send", () => {
    expect(pushSource).toContain("await refreshWorkerPlan(env)");
    expect(pushSource).toContain("fanoutPackEvent(event).navigate");
    expect(pushSource).toContain("announcementStillLive(env, event)");
  });

  it("the EPUB reader verifies actual inflated size before JSZip", () => {
    expect(epubOpenSource).toContain("verifyZipEntryDeclaredSize(blob, entry, range.offset)");
  });
});
