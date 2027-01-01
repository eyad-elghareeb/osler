/**
 * Security round 3 — uploads / webhooks / paid residuals:
 *  - the staged-upload cron sweep round-robins scope prefixes, so a
 *    busy bare prefix cannot starve tenant/semester folders forever
 *  - the (still unwired) admin webhook dispatcher has a whole-run
 *    deadline and signs each attempt at attempt time
 *  - a malformed dedicated PLUGIN_FIELD_ENCRYPTION_KEY fails closed
 *    on reads (cron has no config gate), never falls back on writes,
 *    and may not simply copy JWT_SECRET / GEMINI_ENCRYPTION_KEY
 *  - the client ZIP central-directory parser refuses a directory
 *    whose declared shape disagrees with itself, and inflate
 *    cross-checks the local header against the budgeted entry
 *  - paid-pack push re-decides before every fan-out page (navigate
 *    included), and the EPUB reader budgets the declared archive
 *    shape before epubjs/JSZip inflates anything
 */
import { describe, expect, it } from "vitest";
import { STAGED_UPLOAD_TTL_MS, sweepExpiredStagedUploads } from "../mcp/uploads";
import { dispatchWebhook } from "../webhook-dispatch";
import {
  decryptField,
  decryptPluginFieldDetailed,
  encryptField,
  encryptPluginField,
} from "../core";
import { originConfigError } from "../http";
import {
  inflateZipEntryCapped,
  parseZipCentralDirectory,
  zipCentralDirectoryRange,
} from "@plugins/_host/local-package";
import pushSource from "../push.ts?raw";
import epubOpenSource from "../../../../src/lib/osler/epub/open.ts?raw";

const NOW = 1_800_000_000_000;
const UUID = "00000000-0000-4000-8000-000000000001";
const JWT = Buffer.from(new Uint8Array(48).fill(7)).toString("base64url");
const DEDICATED = Buffer.from(new Uint8Array(48).fill(9)).toString("base64url");

describe("staged-upload sweep fairness", () => {
  it("reaches a tenant prefix even when the bare prefix never ends", async () => {
    const deleted: string[] = [];
    const bucket = {
      async list(options: { prefix: string; delimiter?: string; cursor?: string }) {
        if (options.prefix === "tenants/" && options.delimiter) {
          return { delimitedPrefixes: ["tenants/batch-61/"] };
        }
        if (options.prefix === "tenants/batch-61/s/" && options.delimiter) {
          return { delimitedPrefixes: [] };
        }
        if (options.prefix === "mcp-uploads/") {
          // Endless fresh pages: the old drain-first sweep spent its
          // whole 40-page budget here and never looked at tenants.
          return {
            objects: [{ key: `mcp-uploads/user-1/${UUID}/fresh.json`, uploaded: NOW }],
            truncated: true,
            cursor: `c-${Math.random()}`,
          };
        }
        if (options.prefix === "tenants/batch-61/mcp-uploads/") {
          return {
            objects: [{
              key: `tenants/batch-61/mcp-uploads/user-2/${UUID}/old.json`,
              uploaded: NOW - STAGED_UPLOAD_TTL_MS - 1,
            }],
          };
        }
        return { objects: [] };
      },
      async delete(keys: string | string[]) {
        deleted.push(...(Array.isArray(keys) ? keys : [keys]));
      },
    };
    expect(await sweepExpiredStagedUploads(bucket as never, NOW)).toBe(1);
    expect(deleted).toEqual([`tenants/batch-61/mcp-uploads/user-2/${UUID}/old.json`]);
  });
});

function webhookEnv(hooks: Record<string, unknown>[]) {
  return {
    DB: {
      prepare(sql: string) {
        return {
          bind() { return this; },
          async all() { return { results: sql.includes("FROM webhooks") ? hooks : [] }; },
          async run() { return { meta: { changes: 1 } }; },
        };
      },
    },
    JWT_SECRET: JWT,
  } as never;
}

const hook = (id: string) => ({
  id,
  url: `https://${id}.example.com/hook`,
  events: JSON.stringify(["user.registered"]),
  secret: "a-long-enough-signing-secret",
});

describe("admin webhook dispatcher deadline and signing", () => {
  it("skips remaining hooks past the whole-dispatch deadline", async () => {
    let clock = NOW;
    const sent: string[] = [];
    const result = await dispatchWebhook(
      webhookEnv([hook("a"), hook("b"), hook("c")]),
      "user.registered",
      { userId: "u1" },
      {
        clock: () => clock,
        sleep: async () => {},
        fetchFn: (async (url: string) => {
          sent.push(String(url));
          clock += 60_000; // one slow receiver eats the budget
          return new Response("ok", { status: 200 });
        }) as never,
      },
    );
    expect(sent).toHaveLength(1);
    expect(result).toEqual({ delivered: 1, skipped: 2, failed: 0 });
  });

  it("signs each retry at attempt time, not dispatch start", async () => {
    let clock = NOW;
    const stamps: string[] = [];
    let calls = 0;
    const result = await dispatchWebhook(
      webhookEnv([hook("a")]),
      "user.registered",
      { userId: "u1" },
      {
        clock: () => clock,
        sleep: async () => { clock += 5_000; },
        fetchFn: (async (_url: string, init: { headers: Record<string, string> }) => {
          stamps.push(init.headers["x-osler-timestamp"]);
          calls += 1;
          return new Response("no", { status: calls === 1 ? 500 : 200 });
        }) as never,
      },
    );
    expect(result.delivered).toBe(1);
    expect(stamps).toHaveLength(2);
    expect(Number(stamps[1]) - Number(stamps[0])).toBe(5);
  });
});

describe("dedicated plugin-field key fails closed", () => {
  const badKey = { JWT_SECRET: JWT, PLUGIN_FIELD_ENCRYPTION_KEY: "not!base64url!" };

  it("reads return null instead of throwing or reading legacy plaintext", async () => {
    const legacy = await encryptField("old-secret", JWT, "plugin-webhook");
    await expect(decryptPluginFieldDetailed(legacy, badKey, "plugin-webhook"))
      .resolves.toEqual({ value: null, key: null, needsUpgrade: false });
    await expect(decryptPluginFieldDetailed("legacy-plaintext", badKey, "admin-webhook"))
      .resolves.toEqual({ value: null, key: null, needsUpgrade: false });
    // decryptField itself: a malformed key is undecryptable, not a throw
    // (cron delivery paths run without the config gate).
    await expect(decryptField(legacy, "short", "plugin-webhook")).resolves.toBeNull();
  });

  it("writes refuse rather than falling back to JWT_SECRET", async () => {
    await expect(encryptPluginField("s3cret", badKey, "plugin-setting"))
      .rejects.toThrow(/PLUGIN_FIELD_ENCRYPTION_KEY/);
  });

  it("the config gate refuses a dedicated key copied from another secret", () => {
    const request = new Request("https://osler.example/v1/health");
    const base = { ALLOWED_ORIGIN: "https://osler.example", JWT_SECRET: JWT };
    expect(originConfigError(
      { ...base, GEMINI_ENCRYPTION_KEY: DEDICATED, PLUGIN_FIELD_ENCRYPTION_KEY: JWT } as never,
      request,
    )).toMatch(/must differ/);
    expect(originConfigError(
      { ...base, GEMINI_ENCRYPTION_KEY: DEDICATED, PLUGIN_FIELD_ENCRYPTION_KEY: DEDICATED } as never,
      request,
    )).toMatch(/must differ/);
    const other = Buffer.from(new Uint8Array(48).fill(11)).toString("base64url");
    expect(originConfigError(
      { ...base, GEMINI_ENCRYPTION_KEY: DEDICATED, PLUGIN_FIELD_ENCRYPTION_KEY: other } as never,
      request,
    )).toBeNull();
  });
});

/** One stored entry, built byte by byte so tests can lie in either header. */
function storedZip(mutate?: (local: DataView, central: DataView, eocd: DataView) => void) {
  const name = new TextEncoder().encode("chapter.xhtml");
  const payload = new TextEncoder().encode("<p>hi</p>");
  const local = new Uint8Array(30 + name.length + payload.length);
  const lv = new DataView(local.buffer);
  lv.setUint32(0, 0x04034b50, true);
  lv.setUint32(18, payload.length, true);
  lv.setUint32(22, payload.length, true);
  lv.setUint16(26, name.length, true);
  local.set(name, 30);
  local.set(payload, 30 + name.length);
  const central = new Uint8Array(46 + name.length);
  const cv = new DataView(central.buffer);
  cv.setUint32(0, 0x02014b50, true);
  cv.setUint32(20, payload.length, true);
  cv.setUint32(24, payload.length, true);
  cv.setUint16(28, name.length, true);
  central.set(name, 46);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, 1, true);
  ev.setUint16(10, 1, true);
  ev.setUint32(12, central.length, true);
  ev.setUint32(16, local.length, true);
  mutate?.(lv, cv, ev);
  const zip = new Uint8Array(local.length + central.length + eocd.length);
  zip.set(local, 0);
  zip.set(central, local.length);
  zip.set(eocd, local.length + central.length);
  return zip;
}

describe("client ZIP declared-size trust", () => {
  it("parses an honest archive, whole and as a tail slice", () => {
    const zip = storedZip();
    expect(parseZipCentralDirectory(zip)).toHaveLength(1);
    const range = zipCentralDirectoryRange(zip.subarray(zip.length - 22), zip.length);
    expect(range?.count).toBe(1);
    const slice = zip.subarray(range!.offset);
    expect(parseZipCentralDirectory(slice, range!.offset)).toHaveLength(1);
  });

  it("refuses a directory whose count/size/disk fields disagree with itself", () => {
    // Count stops short of the declared directory size: a second,
    // unbudgeted directory would remain for another reader to walk.
    expect(parseZipCentralDirectory(storedZip((_l, _c, e) => e.setUint32(12, 999, true)))).toBeNull();
    expect(parseZipCentralDirectory(storedZip((_l, _c, e) => e.setUint16(8, 0, true)))).toBeNull();
    expect(parseZipCentralDirectory(storedZip((_l, _c, e) => e.setUint16(4, 1, true)))).toBeNull();
    // Trailing bytes the comment length does not account for.
    const zip = storedZip();
    const trailed = new Uint8Array(zip.length + 4);
    trailed.set(zip, 0);
    expect(parseZipCentralDirectory(trailed)).toBeNull();
  });

  it("inflate refuses a local header that disagrees with the budgeted entry", async () => {
    const honest = parseZipCentralDirectory(storedZip())![0];
    await expect(inflateZipEntryCapped(storedZip(), honest, honest.uncompressed))
      .resolves.toHaveLength(honest.uncompressed);
    // Local method says deflate while the directory budgeted stored.
    const methodLie = storedZip((l) => l.setUint16(8, 8, true));
    await expect(inflateZipEntryCapped(methodLie, honest, honest.uncompressed)).rejects.toThrow();
    // Local sizes lie about the entry the directory described.
    const sizeLie = storedZip((l) => l.setUint32(22, 999_999, true));
    await expect(inflateZipEntryCapped(sizeLie, honest, honest.uncompressed)).rejects.toThrow();
  });

  it("the EPUB reader budgets the declared shape before epubjs opens it", () => {
    expect(epubOpenSource).toContain("assertEpubZipBudget");
    expect(epubOpenSource).toContain("zipCentralDirectoryRange");
    expect(epubOpenSource).toContain("EPUB_MAX_UNCOMPRESSED_BYTES");
  });
});

describe("paid-pack push fan-out", () => {
  it("re-decides the paid verdict before every page, navigate included", () => {
    const pageLoop = pushSource.slice(pushSource.indexOf("while (budget > 0"));
    expect(pageLoop).toContain("fanoutPackEvent(event)");
    expect(pageLoop).toContain("event.navigate = redecided.navigate");
  });
});
