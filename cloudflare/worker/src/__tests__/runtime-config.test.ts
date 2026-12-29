/**
 * Runtime instance config: the admin document lives in R2
 * (`_osler.config.json`), students only ever see its public projection,
 * and an instance admin edits it live — no rebuild, no redeploy.
 *
 * The holes this pins shut:
 *
 * 1. Secret leakage through the projection. The allowlist named the
 *    FIELDS, but `pick` copied their values verbatim, so an object
 *    nested under an allowed field (`site.name = { apiKey: … }`,
 *    `themes.custom[0].token`, a secret-named key inside the
 *    passthrough curriculum/contentOrder) was published by
 *    `GET /v1/config` and baked into the bundle. The projection is now
 *    type-aware: scalar fields publish scalars, palettes publish
 *    known palette fields, and secret-named keys are scrubbed from
 *    passthrough sections at any depth.
 *
 * 2. Lost updates. Every web-admin writer (engine toggles, plan
 *    switch, AI providers, folder icons, content order) read the whole
 *    document, changed one section, and PUT the whole document back
 *    unconditionally — a concurrent billing/guest/MCP write landing in
 *    between was silently overwritten. `PATCH /v1/admin/config` now
 *    deep-merges a section patch onto the CURRENT document through
 *    the conditional-put mutate path, and the panel writes patches.
 *    Whole-document PUT stays for the native manager and external
 *    tooling, with an optional If-Match etag guard.
 *
 * 3. Validation drift between doors. The admin PUT checked the
 *    envelope (top-level allowlist, depth, contentOrder/folderIcons);
 *    MCP `update_config` checked none of it and accepted an ARRAY as
 *    the whole config. Neither typed the public sections, so
 *    `cloud.syncQbank: "yes"` or a secret stored under `site` saved
 *    cleanly and was reinterpreted (or published) later. One shared
 *    validator now refuses all of that at every door, before any
 *    write, and the audit row names the sections that actually
 *    changed.
 *
 * 4. Authorization. The config is instance-wide, so only an instance
 *    admin may read or write it: a student, a content_admin, and a
 *    cohort-bound batch_admin all get 403 and nothing is written.
 *
 * No webhook involvement (dispatcher stays deferred). No new
 * user-facing strings in the Worker half; the panel section that
 * rides this endpoint ships its English and Arabic strings together.
 */
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { handleAdmin } from "../admin";
import { canonicalCacheKey, WORKER_CONFIG_KEY } from "../caching";
import { publicConfig } from "../public-config";
import { findTool } from "../mcp/tools";

const origin = "https://worker.test";
const log = { requestId: "runtime-config", info() {}, warn() {}, error() {} } as any;
const admin = { user: { id: "admin-rc", username: "admin-rc", role: "admin" } } as any;
const student = { user: { id: "student-rc", username: "student-rc", role: "student" } } as any;
const contentAdmin = { user: { id: "content-rc", username: "content-rc", role: "content_admin" } } as any;
const batchAdmin = { user: { id: "batch-rc", username: "batch-rc", role: "student" } } as any;

const seedConfig = (cfg: unknown) =>
  env.CONTENT.put(WORKER_CONFIG_KEY, typeof cfg === "string" ? cfg : JSON.stringify(cfg, null, 2), {
    httpMetadata: { contentType: "application/json" },
  });

async function storedConfig(): Promise<any> {
  const obj = await env.CONTENT.get(WORKER_CONFIG_KEY);
  return obj ? JSON.parse(await obj.text()) : null;
}

async function adminCall(
  method: string,
  path: string,
  body?: unknown,
  session: any = admin,
  bucket: unknown = env.CONTENT,
  headers: Record<string, string> = {},
) {
  const url = new URL(`${origin}${path}`);
  const res = await handleAdmin(
    new Request(url.toString(), {
      method,
      headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    { DB: env.DB, CONTENT: bucket, JWT_SECRET: "test-secret" } as any,
    session, url, origin, log, { waitUntil() {} } as any,
  );
  return {
    status: res?.status ?? 0,
    headers: res?.headers,
    json: (await res?.json().catch(() => null)) as any,
  };
}

/** Real bucket, except the first config put lets a racing write land. */
function racedBucket(race: () => Promise<void>) {
  let raced = false;
  return {
    get: (key: string, opts?: unknown) => (env.CONTENT as any).get(key, opts),
    head: (key: string) => (env.CONTENT as any).head(key),
    delete: (key: string) => (env.CONTENT as any).delete(key),
    list: (opts?: unknown) => (env.CONTENT as any).list(opts),
    put: async (key: string, value: unknown, opts?: unknown) => {
      if (key === WORKER_CONFIG_KEY && !raced) {
        raced = true;
        await race();
      }
      return (env.CONTENT as any).put(key, value, opts);
    },
  };
}

const auditRows = async () =>
  ((await env.DB.prepare("SELECT action, detail FROM admin_audit ORDER BY rowid").all<any>()).results ?? []) as Array<{
    action: string;
    detail: string;
  }>;

beforeEach(async () => {
  await env.DB.prepare("DROP TABLE IF EXISTS admin_audit").run();
  await env.DB.prepare(
    `CREATE TABLE admin_audit (
       id TEXT, actor_id TEXT, action TEXT, target_id TEXT, detail TEXT,
       prev_hash TEXT, row_hash TEXT, created_at INTEGER)`,
  ).run();
  await env.DB.prepare("DROP TABLE IF EXISTS staff_grants").run();
  await env.DB.prepare(
    `CREATE TABLE staff_grants (
       id TEXT, user_id TEXT, role TEXT, cohort_id TEXT,
       granted_by TEXT, granted_at INTEGER, revoked_at INTEGER)`,
  ).run();
  await env.DB.prepare(
    "INSERT INTO staff_grants (id, user_id, role, cohort_id, granted_by, granted_at) VALUES (?,?,?,?,?,?)",
  ).bind("g-rc", "batch-rc", "batch_admin", "batch-61", "admin-rc", Date.now()).run();
  await env.CONTENT.delete(WORKER_CONFIG_KEY);
});

describe("public projection: no secret rides an allowed field", () => {
  it("drops objects nested under scalar fields and secret-named keys anywhere", () => {
    const out = publicConfig({
      schemaVersion: 1,
      site: { name: { apiKey: "leak-site" }, shortName: "Osler", tagline: ["leak-tagline"] },
      engines: { quiz: { enabled: true, label: { secret: "leak-label" } } },
      themes: {
        default: { token: "leak-theme" },
        custom: [{ id: "midnight", name: "Midnight", variant: "dark", primary: "oklch(0.6 0.1 250)", apiKey: "leak-palette", background: { password: "leak-bg" } }],
      },
      defaults: { language: { ui: "ar" }, ai: { gatewayUrl: { token: "leak-gateway" }, model: "gemini-3.5-flash-lite" } },
      cloud: { enabled: true, apiUrl: "same-origin", turnstileSiteKey: "public-site-key" },
      email: { enabled: { relayToken: "leak-email" } },
      curriculum: {
        courses: [{ id: "c1", name: "Cardio", secret: "leak-curriculum", lectures: [{ id: "l1", title: "ECG", api_token: "leak-lecture" }] }],
      },
      contentOrder: { "qbank/cardio": 1, "qbank/evil": { secret: "leak-order" }, "qbank/str": "2" },
      worker: { billing: { plans: [{ id: "pro", name: { password: "leak-plan" }, priceLabel: "2 USD" }] } },
    }) as Record<string, any>;

    const serialized = JSON.stringify(out);
    for (const leak of ["leak-site", "leak-tagline", "leak-label", "leak-theme", "leak-palette", "leak-bg", "leak-gateway", "leak-email", "leak-curriculum", "leak-lecture", "leak-order", "leak-plan"]) {
      expect(serialized).not.toContain(leak);
    }
    // The legitimate public values still publish.
    expect(out.site.shortName).toBe("Osler");
    expect(out.engines.quiz.enabled).toBe(true);
    expect(out.themes.custom[0]).toEqual({ id: "midnight", name: "Midnight", variant: "dark", primary: "oklch(0.6 0.1 250)" });
    expect(out.defaults.language.ui).toBe("ar");
    expect(out.defaults.ai.model).toBe("gemini-3.5-flash-lite");
    expect(out.cloud.turnstileSiteKey).toBe("public-site-key");
    expect(out.curriculum.courses[0].lectures[0].title).toBe("ECG");
    expect(out.contentOrder).toEqual({ "qbank/cardio": 1 });
    expect(out.worker.billing.plans[0].priceLabel).toBe("2 USD");
  });
});

describe("PATCH /v1/admin/config: a section patch on the current document", () => {
  it("applies a toggle without touching any other section, and audits what changed", async () => {
    await seedConfig({
      site: { name: "Osler" },
      engines: { osce: { enabled: true } },
      worker: { guestEpoch: 4, billing: { plans: [{ id: "pro" }], paidPacks: ["qbank/paid"] } },
    });
    const res = await adminCall("PATCH", "/v1/admin/config", { patch: { engines: { osce: { enabled: false } } } });
    expect(res.status).toBe(200);
    expect(res.json.changedKeys).toEqual(["engines"]);
    const cfg = await storedConfig();
    expect(cfg.engines.osce.enabled).toBe(false);
    expect(cfg.site.name).toBe("Osler");
    expect(cfg.worker.guestEpoch).toBe(4);
    expect(cfg.worker.billing.paidPacks).toEqual(["qbank/paid"]);
    const rows = await auditRows();
    expect(rows.map((r) => r.action)).toEqual(["update_config"]);
    expect(JSON.parse(rows[0].detail)).toMatchObject({ via: "patch", changedKeys: ["engines"] });
  });

  it("a racing write to another section survives the patch", async () => {
    await seedConfig({ site: { name: "Old" }, engines: { quiz: { enabled: true } }, worker: { guestEpoch: 3 } });
    const bucket = racedBucket(async () => {
      await seedConfig({ site: { name: "New" }, engines: { quiz: { enabled: true } }, worker: { guestEpoch: 4 } });
    });
    const res = await adminCall("PATCH", "/v1/admin/config", { patch: { engines: { quiz: { enabled: false } } } }, admin, bucket);
    expect(res.status).toBe(200);
    const cfg = await storedConfig();
    expect(cfg.engines.quiz.enabled).toBe(false);
    expect(cfg.site.name).toBe("New");
    expect(cfg.worker.guestEpoch).toBe(4);
  });

  it("null deletes a key, so a label can be cleared back to the default", async () => {
    await seedConfig({ engines: { quiz: { enabled: true, label: "Bank" } } });
    const res = await adminCall("PATCH", "/v1/admin/config", { patch: { engines: { quiz: { label: null } } } });
    expect(res.status).toBe(200);
    expect((await storedConfig()).engines.quiz).toEqual({ enabled: true });
  });

  it("refuses unauthorized editors: student, content_admin and cohort batch_admin", async () => {
    await seedConfig({ site: { name: "Osler" } });
    for (const session of [student, contentAdmin, batchAdmin]) {
      const res = await adminCall("PATCH", "/v1/admin/config", { patch: { site: { name: "Hacked" } } }, session);
      expect(res.status).toBe(403);
      const read = await adminCall("GET", "/v1/admin/config", undefined, session);
      expect(read.status).toBe(403);
    }
    expect((await storedConfig()).site.name).toBe("Osler");
    expect(await auditRows()).toEqual([]);
  });

  it("refuses an invalid patch whole: unknown section, secret key, wrong types", async () => {
    await seedConfig({ site: { name: "Osler" }, cloud: { enabled: true, apiUrl: "same-origin" } });
    const bad: unknown[] = [
      { patch: { futureSection: { secret: "x" } } },
      { patch: { site: { name: "Osler", apiKey: "never-store" } } },
      { patch: { cloud: { syncQbank: "yes" } } },
      { patch: { defaults: { language: { ui: "fr" } } } },
      { patch: { themes: { default: { token: "x" } } } },
      { patch: { worker: { paidPlan: "true" } } },
      { patch: { email: { enabled: "off" } } },
      { patch: { curriculum: { tree: [] } } },
      { patch: [] },
      {},
    ];
    for (const body of bad) {
      const res = await adminCall("PATCH", "/v1/admin/config", body);
      expect(res.status).toBe(400);
    }
    const cfg = await storedConfig();
    expect(cfg.site).toEqual({ name: "Osler" });
    expect(cfg.cloud.syncQbank).toBeUndefined();
    expect(await auditRows()).toEqual([]);
  });
});

describe("PUT /v1/admin/config: whole document, same validation, optional etag guard", () => {
  it("refuses a secret under a public section and a wrong-typed toggle", async () => {
    await seedConfig({ site: { name: "Osler" } });
    for (const body of [
      { site: { name: "Osler", turnstileSecret: "never-store" } },
      { cloud: { enabled: true, syncContent: "yes" } },
      { defaults: { ai: { writtenGradeMode: "whenever" } } },
      [],
    ]) {
      const res = await adminCall("PUT", "/v1/admin/config", body);
      expect(res.status).toBe(400);
    }
    expect((await storedConfig()).site.name).toBe("Osler");
    expect(await auditRows()).toEqual([]);
  });

  it("GET answers an etag and a stale If-Match PUT refuses 409 instead of overwriting", async () => {
    await seedConfig({ site: { name: "Osler" } });
    const read = await adminCall("GET", "/v1/admin/config");
    expect(read.status).toBe(200);
    const etag = read.headers?.get("etag");
    expect(etag).toBeTruthy();

    await seedConfig({ site: { name: "Someone else" } });
    const stale = await adminCall("PUT", "/v1/admin/config", { site: { name: "Stale overwrite" } }, admin, env.CONTENT, {
      "if-match": etag!,
    });
    expect(stale.status).toBe(409);
    expect((await storedConfig()).site.name).toBe("Someone else");

    const fresh = await adminCall("GET", "/v1/admin/config");
    const ok = await adminCall("PUT", "/v1/admin/config", { site: { name: "Guarded write" } }, admin, env.CONTENT, {
      "if-match": fresh.headers!.get("etag")!,
    });
    expect(ok.status).toBe(200);
    expect((await storedConfig()).site.name).toBe("Guarded write");
  });
});

describe("MCP update_config: the same envelope as the admin door", () => {
  it("refuses an array, an unknown section and a secret under a public section", async () => {
    const tool = findTool("update_config")!;
    let saved: unknown = null;
    const ctx = {
      scope: "admin",
      // In-panel confirm path; a bare MCP token parks for human
      // approval instead (mcp-update-config-gate.test.ts).
      humanApprovalPregranted: true,
      env,
      putConfig: async (cfg: unknown) => { saved = cfg; },
      audit: async () => undefined,
    } as any;
    for (const config of [
      [],
      { futureSection: { secret: "x" } },
      { site: { name: "Osler", apiKey: "never-store" } },
      { cloud: { syncQbank: "yes" } },
    ]) {
      await expect(tool.run(ctx, { config })).rejects.toThrow();
    }
    expect(saved).toBeNull();

    const ok = await tool.run(ctx, { config: { site: { name: "Osler" }, engines: { osce: { enabled: false } } } });
    expect(ok).toEqual({ ok: true });
    expect((saved as any).engines.osce.enabled).toBe(false);
  });
});

describe("cache invalidation and fallback", () => {
  it("a patch evicts the edge copy of the public projection", async () => {
    await seedConfig({ engines: { osce: { enabled: true } } });
    const key = canonicalCacheKey("/v1/config");
    await caches.default.put(key, new Response(JSON.stringify({ engines: { osce: { enabled: true } } }), {
      headers: { "content-type": "application/json", "cache-control": "public, max-age=60" },
    }));
    expect(await caches.default.match(key)).toBeTruthy();

    const res = await adminCall("PATCH", "/v1/admin/config", { patch: { engines: { osce: { enabled: false } } } });
    expect(res.status).toBe(200);
    // The next student boot re-reads R2 instead of the stale edge copy.
    expect(await caches.default.match(key)).toBeUndefined();
  });

  it("a corrupt stored document refuses a patch and is never overwritten", async () => {
    await seedConfig("{not json");
    const res = await adminCall("PATCH", "/v1/admin/config", { patch: { site: { name: "New" } } });
    expect(res.status).toBe(500);
    const obj = await env.CONTENT.get(WORKER_CONFIG_KEY);
    expect(await obj!.text()).toBe("{not json");
    expect(await auditRows()).toEqual([]);
  });

  it("a missing document patches from empty, and the absent etag guards the first PUT", async () => {
    const read = await adminCall("GET", "/v1/admin/config");
    expect(read.status).toBe(200);
    const absentEtag = read.headers?.get("etag");
    expect(absentEtag).toBeTruthy();

    const created = await adminCall("PUT", "/v1/admin/config", { site: { name: "First" } }, admin, env.CONTENT, {
      "if-match": absentEtag!,
    });
    expect(created.status).toBe(200);
    expect((await storedConfig()).site.name).toBe("First");

    // The same absent etag no longer matches: a second creator refuses
    // instead of replacing the document that appeared.
    const stale = await adminCall("PUT", "/v1/admin/config", { site: { name: "Second" } }, admin, env.CONTENT, {
      "if-match": absentEtag!,
    });
    expect(stale.status).toBe(409);
    expect((await storedConfig()).site.name).toBe("First");
  });
});
