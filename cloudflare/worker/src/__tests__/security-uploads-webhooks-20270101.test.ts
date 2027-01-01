/**
 * Uploads/webhooks security lane (2027-01-01):
 *  - multipart tracking carries its scope, staged-part recording refuses
 *    past the ceiling atomically, tracking is deleted only after R2 settles
 *  - asset PUT bodies are bounded with the image head in hand; AVIF/BMP
 *    headers join the pixel ceiling
 *  - stored MIME types must be token/token or they serve as octet-stream
 *  - webhook pending deliveries are capped per user, the cron sweep is
 *    round-robin per user, and the per-host window keys on the
 *    registrable domain
 *  - .apkg ready files count toward the per-user held cap
 */
import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import {
  claimUploadSlot,
  deleteUploadTracking,
  findUploadForAdmin,
  recordStagedPart,
  uploadScopeMismatch,
} from "../upload-slots";
import {
  ASSET_HEAD_BYTES,
  AssetBodyTooLargeError,
  prepareBoundedAssetBody,
} from "../upload-multipart";
import { imageDimensions, imageTooLargeMessage } from "../image-probe";
import { contentServeDecision } from "../content-serve";
import { webhookHostAllowed, webhookHostKey, WEBHOOK_HOST_LIMIT_PER_MINUTE } from "../webhook-url";
import { processPluginDeliveries, queuePluginDelivery, ensurePluginSchema } from "../plugins";
import { MAX_APKG_EXPORTS_PER_USER, MAX_QUEUED_APKG_EXPORTS_PER_USER } from "../announcements";
import adminSource from "../admin.ts?raw";
import cronSource from "../cron.ts?raw";
import indexSource from "../index.ts?raw";

const db = () => (env as any).DB as D1Database;
const NOW = 1_800_000_000_000;

async function ensureUploadTables(): Promise<void> {
  await db().prepare(
    `CREATE TABLE IF NOT EXISTS content_uploads (
       upload_id TEXT PRIMARY KEY, r2_key TEXT NOT NULL, admin_user_id TEXT NOT NULL,
       declared_size INTEGER NOT NULL, cohort_id TEXT, semester_id TEXT,
       created_at INTEGER NOT NULL, touched_at INTEGER NOT NULL)`,
  ).run();
  await db().prepare(
    `CREATE TABLE IF NOT EXISTS content_upload_parts (
       upload_id TEXT NOT NULL, part_number INTEGER NOT NULL, size_bytes INTEGER NOT NULL,
       touched_at INTEGER NOT NULL, PRIMARY KEY (upload_id, part_number))`,
  ).run();
  await db().prepare("DELETE FROM content_upload_parts").run();
  await db().prepare("DELETE FROM content_uploads").run();
}

describe("multipart scope tracking", () => {
  beforeEach(ensureUploadTables);

  it("stamps cohort and semester on the claim", async () => {
    expect(await claimUploadSlot(db(), {
      uploadId: "up-scope", key: "content-staging/a.bin", adminUserId: "admin-a",
      declaredSize: 10, cohortId: "batch-61", semesterId: "sem-7", now: NOW,
    })).toBe(true);
    const row = await findUploadForAdmin(db(), "up-scope", "admin-a");
    expect(row?.cohort_id).toBe("batch-61");
    expect(row?.semester_id).toBe("sem-7");
  });

  it("mismatches only a known scope that differs", () => {
    const tracked = { cohort_id: "batch-61", semester_id: "sem-7" };
    expect(uploadScopeMismatch(tracked, "batch-61", "sem-7")).toBe(false);
    expect(uploadScopeMismatch(tracked, "batch-62", "sem-7")).toBe(true);
    expect(uploadScopeMismatch(tracked, "batch-61", null)).toBe(true);
    expect(uploadScopeMismatch(tracked, "batch-61", "sem-8")).toBe(true);
    // Pre-0080 rows carry no scope and age out; they never mismatch.
    expect(uploadScopeMismatch({ cohort_id: null, semester_id: null }, "batch-62", null)).toBe(false);
    expect(uploadScopeMismatch({ cohort_id: "batch-61", semester_id: null }, "batch-61", null)).toBe(false);
  });

  it("abort requires the tracked key and deletes tracking only after R2 confirms", () => {
    const abort = adminSource.slice(adminSource.indexOf('action === "/abort"'));
    const block = abort.slice(0, abort.indexOf('return json({ error: "Not found" }'));
    expect(block).toContain("trackedAbort.r2_key !== key");
    expect(block.indexOf("resumeMultipartUpload(key, uploadId).abort()"))
      .toBeLessThan(block.indexOf("deleteUploadTracking"));
    // Complete's failure leg: abort confirmed before tracking is forgotten.
    const complete = adminSource.slice(adminSource.indexOf('action === "/complete"'));
    const failure = complete.slice(complete.indexOf("could not complete upload") - 600, complete.indexOf("could not complete upload"));
    expect(failure).toContain("await env.CONTENT.resumeMultipartUpload(key, uploadId).abort();\n            await deleteTracking();");
  });

  it("the cron sweep rebinds to the row scope and keeps tracking on abort failure", () => {
    const sweep = cronSource.slice(cronSource.indexOf("SELECT upload_id, r2_key, cohort_id, semester_id"));
    const block = sweep.slice(0, sweep.indexOf("Telemetry tables"));
    expect(block).toContain("withScope(env, {");
    expect(block).toContain("row.cohort_id || DEFAULT_COHORT");
    // Delete only on the success path, after the abort.
    expect(block.indexOf(".abort()")).toBeLessThan(block.indexOf("deleteUploadTracking"));
    expect(block).toContain("UPDATE content_uploads SET touched_at = ?");
  });

  it("deleteUploadTracking removes parts and row, owner-scoped when asked", async () => {
    await claimUploadSlot(db(), {
      uploadId: "up-del", key: "content-staging/a.bin", adminUserId: "admin-a",
      declaredSize: 10, cohortId: "batch-61", semesterId: null, now: NOW,
    });
    await recordStagedPart(db(), "up-del", 1, 100, NOW);
    await deleteUploadTracking(db(), "up-del", "admin-b");
    expect(await findUploadForAdmin(db(), "up-del", "admin-a")).not.toBeNull();
    await deleteUploadTracking(db(), "up-del", "admin-a");
    expect(await findUploadForAdmin(db(), "up-del", "admin-a")).toBeNull();
    const parts = await db().prepare("SELECT COUNT(*) AS n FROM content_upload_parts WHERE upload_id = ?")
      .bind("up-del").first<{ n: number }>();
    expect(parts?.n).toBe(0);
  });
});

describe("staged-part ceiling under concurrency", () => {
  beforeEach(ensureUploadTables);

  it("refuses the record that would cross the ceiling and writes nothing", async () => {
    expect(await recordStagedPart(db(), "up-1", 1, 60, NOW, 100)).toBe(true);
    expect(await recordStagedPart(db(), "up-1", 2, 41, NOW, 100)).toBe(false);
    const rows = await db().prepare("SELECT part_number, size_bytes FROM content_upload_parts WHERE upload_id = ? ORDER BY part_number")
      .bind("up-1").all<any>();
    expect(rows.results).toEqual([{ part_number: 1, size_bytes: 60 }]);
  });

  it("a retried part replaces its own size instead of double-counting", async () => {
    expect(await recordStagedPart(db(), "up-1", 1, 90, NOW, 100)).toBe(true);
    expect(await recordStagedPart(db(), "up-1", 1, 100, NOW, 100)).toBe(true);
    expect(await recordStagedPart(db(), "up-1", 1, 101, NOW, 100)).toBe(false);
    const row = await db().prepare("SELECT size_bytes FROM content_upload_parts WHERE upload_id = ? AND part_number = 1")
      .bind("up-1").first<any>();
    expect(row.size_bytes).toBe(100);
  });

  it("concurrent parts cannot together stage past the ceiling", async () => {
    // Ten parts of 30 racing for a 100 ceiling: exactly three records land.
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => recordStagedPart(db(), "up-race", i + 1, 30, NOW, 100)),
    );
    expect(results.filter(Boolean)).toHaveLength(3);
    const total = await db().prepare("SELECT COALESCE(SUM(size_bytes),0) AS s FROM content_upload_parts WHERE upload_id = ?")
      .bind("up-race").first<{ s: number }>();
    expect(total?.s).toBe(90);
  });
});

function box(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.length);
  new DataView(out.buffer).setUint32(0, out.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(payload, 8);
  return out;
}
function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
function avif(width: number, height: number, major = "avif"): Uint8Array {
  const ftypPayload = new Uint8Array(12);
  ftypPayload.set(new TextEncoder().encode(major), 0);
  ftypPayload.set(new TextEncoder().encode(major === "avif" ? "mif1" : "isom"), 8);
  const ispePayload = new Uint8Array(12);
  const view = new DataView(ispePayload.buffer);
  view.setUint32(4, width);
  view.setUint32(8, height);
  const ipco = box("ipco", box("ispe", ispePayload));
  const iprp = box("iprp", ipco);
  const meta = box("meta", concat(new Uint8Array(4), iprp));
  return concat(box("ftyp", ftypPayload), meta);
}
function bmp(width: number, height: number, dibSize = 40): Uint8Array {
  const b = new Uint8Array(54);
  b.set([0x42, 0x4d], 0);
  const view = new DataView(b.buffer);
  view.setUint32(14, dibSize, true);
  if (dibSize === 12) {
    view.setUint16(18, width, true);
    view.setUint16(20, height, true);
  } else {
    view.setInt32(18, width, true);
    view.setInt32(22, height, true);
  }
  return b;
}

describe("AVIF and BMP join the pixel ceiling", () => {
  it("reads AVIF ispe dimensions through meta/iprp/ipco", () => {
    expect(imageDimensions(avif(4032, 3024))).toEqual({ format: "avif", width: 4032, height: 3024 });
    expect(imageTooLargeMessage(imageDimensions(avif(100_000, 100_000)))).toContain("100000×100000");
  });

  it("does not probe a non-AVIF BMFF file", () => {
    expect(imageDimensions(avif(100_000, 100_000, "mp42"))).toBeNull();
  });

  it("reads BMP dimensions, top-down and core-header forms", () => {
    expect(imageDimensions(bmp(1920, 1080))).toEqual({ format: "bmp", width: 1920, height: 1080 });
    expect(imageDimensions(bmp(1920, -1080))).toEqual({ format: "bmp", width: 1920, height: 1080 });
    expect(imageDimensions(bmp(640, 480, 12))).toEqual({ format: "bmp", width: 640, height: 480 });
    expect(imageTooLargeMessage(imageDimensions(bmp(50_000, 50_000)))).not.toBeNull();
  });
});

describe("bounded raw asset body", () => {
  it("refuses a declared length past the cap before reading", async () => {
    const request = new Request("https://osler.example/asset", {
      method: "PUT",
      headers: { "content-length": "101", "content-type": "video/mp4" },
      body: new Uint8Array(101),
    });
    await expect(prepareBoundedAssetBody(request, 100)).rejects.toBeInstanceOf(AssetBodyTooLargeError);
  });

  it("buffers a small body whole, head included", async () => {
    const bytes = bmp(10, 10);
    const request = new Request("https://osler.example/asset", { method: "PUT", body: bytes });
    const prepared = await prepareBoundedAssetBody(request, 1000);
    expect(prepared.body).toEqual(bytes);
    expect(imageDimensions(prepared.head)).toEqual({ format: "bmp", width: 10, height: 10 });
  });

  it("streams a body past the head and delivers every byte", async () => {
    const total = ASSET_HEAD_BYTES + 1234;
    const bytes = new Uint8Array(total).fill(7);
    const request = new Request("https://osler.example/asset", { method: "PUT", body: bytes });
    const prepared = await prepareBoundedAssetBody(request);
    expect(prepared.head.length).toBeGreaterThanOrEqual(ASSET_HEAD_BYTES);
    const streamed = new Uint8Array(await new Response(prepared.body as ReadableStream).arrayBuffer());
    expect(streamed.length).toBe(total);
    expect(streamed[total - 1]).toBe(7);
  });

  it("caps a chunked body with no declared length", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(64));
        controller.close();
      },
    });
    const request = new Request("https://osler.example/asset", {
      method: "PUT",
      body: stream,
      // @ts-expect-error duplex is required for stream bodies in fetch
      duplex: "half",
    });
    await expect(prepareBoundedAssetBody(request, 32)).rejects.toBeInstanceOf(AssetBodyTooLargeError);
  });

  it("the asset route probes and bounds both legs", () => {
    const asset = adminSource.slice(adminSource.indexOf('action === "asset"'));
    const block = asset.slice(0, asset.indexOf('action === "asset"', 10));
    expect(block).toContain("prepareBoundedAssetBody(request)");
    expect(block).toContain("imageTooLargeMessage(imageDimensions(bounded.head))");
    expect(block).toContain("imageTooLargeMessage(imageDimensions(jsonHead))");
    expect(block).not.toContain("payload = request.body");
  });
});

describe("stored MIME type validation", () => {
  it("serves well-formed types as named", () => {
    expect(contentServeDecision("image/avif", "a.avif")).toEqual({ contentType: "image/avif" });
    expect(contentServeDecision("application/vnd.osler.pack+json", "a.json").contentType)
      .toBe("application/vnd.osler.pack+json");
    expect(contentServeDecision("text/plain; charset=utf-8", "a.txt")).toEqual({ contentType: "text/plain" });
  });

  it("falls back to octet-stream for anything that is not token/token", () => {
    for (const bad of [
      "png",
      "image/png/extra",
      "image /png",
      "image/png\r\nset-cookie: x=1",
      "image/png\x00",
      "/png",
      "image/",
      "imäge/png",
      "",
      "x".repeat(200) + "/png",
    ]) {
      expect(contentServeDecision(bad, "a.bin").contentType, JSON.stringify(bad))
        .toBe("application/octet-stream");
    }
    // A caller fallback is validated too.
    expect(contentServeDecision(null, "a.bin", "not a type").contentType).toBe("application/octet-stream");
    expect(contentServeDecision(null, "a.bin", "image/png").contentType).toBe("image/png");
  });
});

describe("webhook host window keys on the registrable domain", () => {
  it("collapses subdomains, keeps tenants and IPs distinct", () => {
    expect(webhookHostKey("a1.hooks.example.com")).toBe("example.com");
    expect(webhookHostKey("hooks.example.co.uk")).toBe("example.co.uk");
    expect(webhookHostKey("a.example.co.uk")).toBe("example.co.uk");
    expect(webhookHostKey("tenant1.github.io")).toBe("tenant1.github.io");
    expect(webhookHostKey("x.tenant1.github.io")).toBe("tenant1.github.io");
    expect(webhookHostKey("8.8.8.8")).toBe("8.8.8.8");
    expect(webhookHostKey("[2606:4700::1111]")).toBe("[2606:4700::1111]");
    expect(webhookHostKey("example.com.")).toBe("example.com");
  });

  it("rotating subdomains does not refill the window", () => {
    const at = NOW;
    for (let i = 0; i < WEBHOOK_HOST_LIMIT_PER_MINUTE; i++) {
      expect(webhookHostAllowed(`s${i}.rotate-cap.example.net`, at)).toBe(true);
    }
    expect(webhookHostAllowed("fresh.rotate-cap.example.net", at)).toBe(false);
    // A different registrable domain has its own window.
    expect(webhookHostAllowed("hooks.other-cap.example.org", at)).toBe(true);
  });
});

describe("plugin delivery outbox bounds", () => {
  beforeEach(async () => {
    await ensurePluginSchema({ DB: db() } as any);
    await db().prepare("DELETE FROM plugin_deliveries").run();
    await db().prepare("DELETE FROM plugin_webhooks").run();
    await db().prepare("DELETE FROM plugin_installs").run();
  });

  function queue(userId: string, n: number, maxPending?: number) {
    return queuePluginDelivery(db(), {
      deliveryId: `d-${userId}-${n}`, webhookId: "w1", installId: "i1", userId,
      pluginId: "p1", event: "plugin.action", payloadJson: "{}", at: NOW,
    }, maxPending);
  }

  it("caps pending deliveries per user inside the insert", async () => {
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => queue("user-cap", i, 4)));
    expect(results.filter(Boolean)).toHaveLength(4);
    // Another user is unaffected; delivered/dead rows do not count.
    expect(await queue("user-other", 0, 4)).toBe(true);
    await db().prepare("UPDATE plugin_deliveries SET status = 'delivered' WHERE user_id = 'user-cap'").run();
    expect(await queue("user-cap", 99, 4)).toBe(true);
  });

  it("the cron sweep shares its bound round-robin across users", async () => {
    const at = Date.now();
    for (const [installId, userId] of [["i-a", "user-a"], ["i-b", "user-b"]] as const) {
      await db().prepare(
        `INSERT INTO plugin_installs (id, user_id, plugin_id, source_id, version, manifest_json, manifest_hash, permissions_json, settings_json, enabled, installed_at, updated_at)
         VALUES (?, ?, 'p1', 'official', '1', '{}', 'h', '[]', '{}', 1, ?, ?)`,
      ).bind(installId, userId, at, at).run();
      await db().prepare(
        `INSERT INTO plugin_webhooks (id, install_id, user_id, plugin_id, url, events_json, secret_enc, enabled, failures, created_at, updated_at)
         VALUES (?, ?, ?, 'p1', 'https://hooks.example.com/x', '["plugin.action"]', 'enc', 0, 0, ?, ?)`,
      ).bind(`w-${userId}`, installId, userId, at, at).run();
    }
    // User A has ten older due rows; user B one newer. Disabled hooks make
    // deliverOne settle each attempted row to 'dead', so the attempted set
    // is observable. Oldest-first would spend a bound of 4 entirely on A.
    for (let i = 0; i < 10; i++) {
      await db().prepare(
        `INSERT INTO plugin_deliveries (id, webhook_id, install_id, user_id, plugin_id, event, payload_json, status, attempts, next_at, created_at)
         VALUES (?, 'w-user-a', 'i-a', 'user-a', 'p1', 'plugin.action', '{}', 'pending', 0, ?, ?)`,
      ).bind(`a-${i}`, at - 10_000 + i, at - 10_000 + i).run();
    }
    await db().prepare(
      `INSERT INTO plugin_deliveries (id, webhook_id, install_id, user_id, plugin_id, event, payload_json, status, attempts, next_at, created_at)
       VALUES ('b-0', 'w-user-b', 'i-b', 'user-b', 'p1', 'plugin.action', '{}', 'pending', 0, ?, ?)`,
    ).bind(at - 1, at - 1).run();

    await processPluginDeliveries({ DB: db(), JWT_SECRET: "test-secret" } as any, 4);
    const dead = await db().prepare("SELECT id FROM plugin_deliveries WHERE status = 'dead' ORDER BY id")
      .all<{ id: string }>();
    expect(dead.results.map((r) => r.id)).toContain("b-0");
    expect(dead.results).toHaveLength(4);
  });
});

describe("apkg held cap counts ready files", () => {
  it("bounds queued and held totals separately", () => {
    expect(MAX_QUEUED_APKG_EXPORTS_PER_USER).toBe(5);
    expect(MAX_APKG_EXPORTS_PER_USER).toBe(10);
  });

  it("the queue insert re-decides the ready+queued cap in the statement", () => {
    const route = indexSource.slice(indexSource.indexOf('url.pathname === "/v1/exports"'));
    const block = route.slice(0, route.indexOf("buildApkgExport(rawEnv, id)"));
    expect(block).toContain("status = 'ready' AND (expires_at IS NULL OR expires_at > ?)");
    expect(block).toContain("MAX_APKG_EXPORTS_PER_USER");
    // Both the precheck and the conditional insert carry the held count.
    expect(block.split("MAX_APKG_EXPORTS_PER_USER").length - 1).toBeGreaterThanOrEqual(2);
  });
});
