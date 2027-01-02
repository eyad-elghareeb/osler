import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { handleAnkiRoutes, ankiDay, nextAnkiReset, renderAnkiField } from "../anki";
import { emitPluginEvent, handlePluginRoutes, processPluginDeliveries, __clearPluginCatalogCacheForTests, __resetPluginSchemaForTests } from "../plugins";
import {
  DEFAULT_PLUGIN_SETTINGS,
  OFFICIAL_PLUGINS,
  effectiveAnkiLimits,
  hostMatchesDeclaredDomain,
  parsePluginSettings,
  validatePluginManifest,
  validatePluginSettings,
  validateSourceIndex,
} from "../plugin-platform";
import { __setWorkerPlanForTests } from "../worker-plan";
import { ACCESS_OPEN } from "../access";
import { EMPTY_COHORTS } from "../tenant";
import { EMPTY_BILLING } from "../entitlements";

const db = () => (env as any).DB as D1Database;
const bucket = () => (env as any).CONTENT as R2Bucket;
const log = { info() {}, warn() {}, error() {}, requestId: "test", startedAt: Date.now() } as any;

function session(userId = "student-1") {
  return {
    sessionId: "s1",
    activeCohortId: "default",
    activeSemesterId: null,
    user: {
      id: userId, username: userId, email: null, display_name: userId,
      password_hash: "", password_salt: "", role: "student",
      created_at: 0, updated_at: 0, cohort_id: "default", semester_id: null, sync_shard: 1,
    },
  } as any;
}

function ctx(path: string, init: RequestInit = {}, userId = "student-1") {
  const url = new URL(`https://osler.example${path}`);
  const request = new Request(url, {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
  return {
    request,
    env: { ...(env as any), JWT_SECRET: "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY" },
    rawEnv: { ...(env as any), JWT_SECRET: "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY" },
    session: session(userId),
    url,
    origin: "https://osler.example",
    log,
    cohortId: "default",
    semesterId: null,
    waitUntil: (_work: Promise<unknown>) => {},
  } as any;
}

async function jsonOf(response: Response | null) {
  expect(response).not.toBeNull();
  return { status: response!.status, body: await response!.json() as any };
}

async function installAnki(userId = "student-1") {
  const preview = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/preview", {
    method: "POST",
    body: JSON.stringify({ sourceId: "official", pluginId: "osler.anki" }),
  }, userId)));
  expect(preview.status).toBe(200);
  const installed = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/install", {
    method: "POST",
    body: JSON.stringify({
      sourceId: "official",
      pluginId: "osler.anki",
      manifestHash: preview.body.manifestHash,
      acceptedPermissions: preview.body.manifest.permissions,
    }),
  }, userId)));
  expect(installed.status).toBe(201);
  return preview.body;
}

async function seedContent() {
  const qManifest = {
    category: "qbank",
    items: [{
      uid: "cardio", title: "Cardiology", path: "cardio", files: [], items: [{
        uid: "cardio-ecg", title: "ECG", path: "cardio/ecg", files: ["pack.json"], items: [], tags: ["ecg"],
      }],
    }],
  };
  const pack = {
    type: "quiz",
    questions: [
      {
        id: "q1", question: "Best next step in **STEMI**? <script>alert(1)</script>",
        options: ["Aspirin", "Wait"], correct: 0,
        explanation: "Give aspirin. ![trace](trace.png)",
        images: [{ src: "trace.png", alt: "ECG trace" }],
        tags: ["mi"], chapter: "ACS",
      },
      { id: "q2", question: "Second?", options: ["Yes", "No"], correct: 1, explanation: "No." },
    ],
    prompts: [{ id: "w1", prompt: "Explain heart failure", modelAnswer: "Pump failure", rubric: ["Definition"] }],
    emqs: [{ id: "e1", theme: "Chest pain", options: ["MI", "GERD"], stems: [{ id: "s1", question: "Crushing pain", correct: 0, explanation: "MI" }] }],
    passages: [{ id: "p1", content: "A case vignette", questions: [{ id: "pq1", question: "Diagnosis?", options: ["HF", "COPD"], correct: 0, explanation: "HF" }] }],
  };
  await bucket().put("content-manifests/qbank/manifest.json", JSON.stringify(qManifest));
  await bucket().put("content-files/qbank/cardio/ecg/pack.json", JSON.stringify(pack));
  await bucket().put("content-files/qbank/cardio/ecg/images/trace.png", new Uint8Array([137, 80, 78, 71]));
  // The .apkg/media doors rebind the raw bucket to the reservation cohort.
  await bucket().put("tenants/default/content-files/qbank/cardio/ecg/images/trace.png", new Uint8Array([137, 80, 78, 71]));

  const fManifest = {
    category: "flashcard",
    items: [{ uid: "flash-ecg", title: "ECG cards", path: "ecg", files: ["cards.json"], items: [] }],
  };
  await bucket().put("content-manifests/flashcard/manifest.json", JSON.stringify(fManifest));
  await bucket().put("content-files/flashcard/ecg/cards.json", JSON.stringify({
    type: "flashcard",
    cards: [{ id: "c1", front: "Front", back: "Back" }],
  }));
}

beforeEach(async () => {
  __resetPluginSchemaForTests();
  __clearPluginCatalogCacheForTests();
  __setWorkerPlanForTests(false, 0, ACCESS_OPEN, EMPTY_COHORTS, new Set(), null, EMPTY_BILLING, undefined as any, structuredClone(DEFAULT_PLUGIN_SETTINGS));
  for (const table of [
    "plugin_deliveries", "plugin_webhooks", "plugin_data", "plugin_installs", "plugin_sources",
    "anki_export_reservations", "anki_export_counters", "anki_exported_identities",
    "plugin_progress_writes", "question_banks", "bank_test",
  ]) {
    await db().prepare(`DROP TABLE IF EXISTS ${table}`).run();
  }
  // progress_documents is schema-memoized (ensureShardSchema); clear rows
  // instead of dropping so record_count etc. survive between cases.
  await db().prepare("DELETE FROM progress_documents").run().catch(() => {});
  await db().prepare("DELETE FROM sync_document_snapshots").run().catch(() => {});
  await seedContent();
});

describe("plugin platform contracts", () => {
  it("rejects unknown permissions and missing Arabic labels", () => {
    const verdict = validatePluginManifest({
      id: "example.plugin", version: "1.0.0", apiVersion: 1,
      name: { en: "Example", ar: "" }, description: { en: "D", ar: "وصف" },
      author: "Example", license: "MIT", trust: "community",
      permissions: ["content.read", "root.everything"], networkDomains: [],
      offline: { mode: "online-only" }, storageQuotaBytes: 0,
      contributes: { actions: [], pages: [], exporters: [], settings: [], webhookEvents: [] },
    });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.errors.join(" ")).toContain("unknown permission");
      expect(verdict.errors.join(" ")).toContain("en and ar");
    }
  });

  it("rejects reserved external ids and non-GitHub-raw source entries", () => {
    const verdict = validateSourceIndex({
      version: 1,
      plugins: [{
        id: "osler.fake", version: "1.0.0",
        manifestUrl: "https://example.com/manifest.json",
        sha256: "a".repeat(64),
      }],
    });
    expect(verdict.ok).toBe(false);
  });

  it("validates timezone and cohort/semester limit overrides", () => {
    expect(validatePluginSettings({ anki: { timezone: "Not/AZone" } }).ok).toBe(false);
    const settings = parsePluginSettings({
      anki: {
        timezone: "Africa/Cairo", freeDaily: 200,
        overrides: [
          { cohortId: "default", freeDaily: 10 },
          { cohortId: "default", semesterId: "sem-1", freeDaily: 5, timezone: "UTC" },
        ],
      },
    });
    expect(effectiveAnkiLimits(settings, "default", null).freeDaily).toBe(10);
    const semester = effectiveAnkiLimits(settings, "default", "sem-1");
    expect(semester.freeDaily).toBe(5);
    expect(semester.timezone).toBe("UTC");
  });

  it("computes the Anki day in the configured timezone", () => {
    const at = Date.parse("2026-12-29T23:30:00Z");
    expect(ankiDay(at, "Africa/Cairo")).toBe("2026-12-30");
    expect(nextAnkiReset(at, "Africa/Cairo")).toBeGreaterThan(at);
  });

  it("escapes raw HTML in card fields", () => {
    const html = renderAnkiField('Hi <script>alert(1)</script> **bold**', () => null);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("<b>bold</b>");
  });
});

describe("plugin installs", () => {
  it("requires the exact previewed hash and every permission", async () => {
    const preview = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/preview", {
      method: "POST", body: JSON.stringify({ pluginId: "osler.anki" }),
    })));
    const wrongHash = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/install", {
      method: "POST",
      body: JSON.stringify({ pluginId: "osler.anki", manifestHash: "nope", acceptedPermissions: preview.body.manifest.permissions }),
    })));
    expect(wrongHash.status).toBe(409);
    const missing = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/install", {
      method: "POST",
      body: JSON.stringify({ pluginId: "osler.anki", manifestHash: preview.body.manifestHash, acceptedPermissions: [] }),
    })));
    expect(missing.status).toBe(400);
  });

  it("keeps installs personal and uninstall deletes data", async () => {
    await installAnki("student-1");
    const other = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins", {}, "student-2")));
    expect(other.body.installs.filter((i:any)=>i.pluginId==='osler.anki')).toEqual([]);
    const unconfirmed = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/osler.anki", {
      method: "DELETE", body: JSON.stringify({}),
    })));
    expect(unconfirmed.status).toBe(400);
    const removed = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/osler.anki", {
      method: "DELETE", body: JSON.stringify({ confirmDeleteData: true }),
    })));
    expect(removed.status).toBe(200);
    const after = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins")));
    expect(after.body.installs.filter((i:any)=>i.pluginId==='osler.anki')).toEqual([]);
  });

  it("refuses installs while plugins are disabled", async () => {
    const settings = structuredClone(DEFAULT_PLUGIN_SETTINGS);
    settings.enabled = false;
    __setWorkerPlanForTests(false, 0, ACCESS_OPEN, EMPTY_COHORTS, new Set(), null, EMPTY_BILLING, undefined as any, settings);
    const catalog = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/catalog")));
    expect(catalog.status).toBe(403);
    expect(catalog.body.code).toBe("plugins_disabled");
  });
});

describe("Anki export", () => {
  it("previews, reserves, and counts new cards at delivery, not on attestation", async () => {
    await installAnki();
    const refs = [
      { kind: "question", uid: "cardio-ecg", id: "q1" },
      { kind: "question", uid: "cardio-ecg", id: "w1" },
      { kind: "flashcard", uid: "flash-ecg", id: "c1" },
      { kind: "question", uid: "missing", id: "nope" },
    ];
    const preview = await jsonOf(await handleAnkiRoutes(ctx("/v1/anki/preview", {
      method: "POST", body: JSON.stringify({ refs }),
    })));
    expect(preview.status).toBe(200);
    expect(preview.body.count).toBe(3);
    expect(preview.body.excluded).toHaveLength(1);
    expect(preview.body.decks).toContain("Osler::Cardiology::ECG::ACS");

    const reserve = await jsonOf(await handleAnkiRoutes(ctx("/v1/anki/reserve", {
      method: "POST", body: JSON.stringify({ refs }),
    })));
    expect(reserve.status).toBe(200);
    const mcq = reserve.body.notes.find((n: any) => n.model === "mcq");
    expect(mcq.fields[0]).toContain("STEMI");
    expect(mcq.fields[0]).not.toContain("<script>");
    expect(mcq.fields[1]).toContain("osler-choice");
    expect(mcq.fields[2]).toBe("0");
    expect(mcq.fields[4]).toContain("Give aspirin");
    expect(mcq.media).toHaveLength(1);
    expect(mcq.media[0].filename).toMatch(/^osler-[a-f0-9]{24}\.png$/);

    const outcomes = reserve.body.notes.map((n: any, i: number) => ({
      identity: n.identity,
      outcome: i === 0 ? "created" : i === 1 ? "updated" : "skipped",
    }));
    const complete = await jsonOf(await handleAnkiRoutes(ctx(`/v1/anki/reservations/${reserve.body.reservationId}/complete`, {
      method: "POST", body: JSON.stringify({ outcomes, final: true }),
    })));
    // Reserve already delivered the fields, so all 3 fresh cards counted
    // then; complete only records outcomes and counts nothing more.
    expect(complete.body.countedFree).toBe(0);
    // Idempotent: completing again does not double-count.
    const again = await jsonOf(await handleAnkiRoutes(ctx(`/v1/anki/reservations/${reserve.body.reservationId}/complete`, {
      method: "POST", body: JSON.stringify({ outcomes, final: true }),
    })));
    expect(again.body.countedFree).toBe(0);
    const status = await jsonOf(await handleAnkiRoutes(ctx("/v1/anki/status")));
    expect(status.body.usage.freeUsed).toBe(3);
    // Re-exporting the same cards is free: the server ledger knows them.
    const againReserve = await jsonOf(await handleAnkiRoutes(ctx("/v1/anki/reserve", {
      method: "POST", body: JSON.stringify({ refs }),
    })));
    expect(againReserve.status).toBe(200);
    const after = await jsonOf(await handleAnkiRoutes(ctx("/v1/anki/status")));
    expect(after.body.usage.freeUsed).toBe(3);
  });

  it("a forged existing list and an abandoned reservation cannot mint quota", async () => {
    const settings = structuredClone(DEFAULT_PLUGIN_SETTINGS);
    settings.anki.freeDaily = 2;
    __setWorkerPlanForTests(false, 0, ACCESS_OPEN, EMPTY_COHORTS, new Set(), null, EMPTY_BILLING, undefined as any, settings);
    await installAnki();
    const refs = [
      { kind: "question", uid: "cardio-ecg", id: "q1" },
      { kind: "question", uid: "cardio-ecg", id: "q2" },
    ];
    const preview = await jsonOf(await handleAnkiRoutes(ctx("/v1/anki/preview", {
      method: "POST", body: JSON.stringify({ refs }),
    })));
    // Claim every card is already in Anki: the server must ignore that.
    const forged = preview.body.notesMeta.map((n: any) => n.identity);
    const reserve = await jsonOf(await handleAnkiRoutes(ctx("/v1/anki/reserve", {
      method: "POST", body: JSON.stringify({ refs, existingIdentities: forged }),
    })));
    expect(reserve.status).toBe(200);
    expect(reserve.body.notes).toHaveLength(2);
    // Never complete. The daily quota is still spent, so a new card refuses.
    const status = await jsonOf(await handleAnkiRoutes(ctx("/v1/anki/status")));
    expect(status.body.usage.freeUsed).toBe(2);
    expect(status.body.usage.freeRemaining).toBe(0);
    const more = await jsonOf(await handleAnkiRoutes(ctx("/v1/anki/reserve", {
      method: "POST",
      body: JSON.stringify({ refs: [{ kind: "flashcard", uid: "flash-ecg", id: "c1" }], existingIdentities: forged }),
    })));
    expect(more.status).toBe(409);
  });

  it("builds an immediate .apkg with MCQ/Written models and media", async () => {
    await installAnki();
    const reserve = await jsonOf(await handleAnkiRoutes(ctx("/v1/anki/reserve", {
      method: "POST",
      body: JSON.stringify({ refs: [
        { kind: "question", uid: "cardio-ecg", id: "q1" },
        { kind: "question", uid: "cardio-ecg", id: "w1" },
        { kind: "question", uid: "cardio-ecg", id: "s1" },
        { kind: "question", uid: "cardio-ecg", id: "pq1" },
      ] }),
    })));
    expect(reserve.body.count).toBe(4);
    const response = await handleAnkiRoutes(ctx(`/v1/anki/reservations/${reserve.body.reservationId}/apkg`, {
      method: "POST", body: JSON.stringify({ deckMode: "structure" }),
    }));
    expect(response!.status).toBe(200);
    expect(response!.headers.get("content-disposition")).toContain("osler-anki.apkg");
    const bytes = new Uint8Array(await response!.arrayBuffer());
    const text = new TextDecoder().decode(bytes);
    expect(text).toContain("collection.anki2");
    expect(text).toContain("Osler MCQ");
    expect(text).toContain("Osler Written");
    expect(text).toContain("osler-choice");
    const status = await jsonOf(await handleAnkiRoutes(ctx("/v1/anki/status")));
    expect(status.body.usage.freeUsed).toBe(4);
  });

  it("verifies wrong/flagged bulk refs against synced progress", async () => {
    await installAnki();
    await db().prepare(`CREATE TABLE progress_documents (
      user_id TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL,
      compressed INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, raw_bytes INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, kind))`).run();
    await db().prepare("INSERT INTO progress_documents (user_id, kind, payload, compressed, updated_at) VALUES ('student-1', 'qbank', ?, 0, 1)")
      .bind(JSON.stringify({
        "cardio-ecg:q1": { uid: "cardio-ecg", qid: "q1", attempts: 1, correctCount: 0, correct: false },
        "cardio-ecg:q2": { uid: "cardio-ecg", qid: "q2", attempts: 1, correctCount: 1, correct: true },
      })).run();
    const preview = await jsonOf(await handleAnkiRoutes(ctx("/v1/anki/preview", {
      method: "POST",
      body: JSON.stringify({
        verifyTracker: true,
        refs: [
          { kind: "question", uid: "cardio-ecg", id: "q1" },
          { kind: "question", uid: "cardio-ecg", id: "q2" },
        ],
      }),
    })));
    expect(preview.body.count).toBe(1);
    expect(preview.body.excluded[0].reason).toBe("not_wrong_or_flagged");
  });

  it("enforces daily limits and splits oversized batches in preview", async () => {
    const settings = structuredClone(DEFAULT_PLUGIN_SETTINGS);
    settings.anki.freeDaily = 1;
    settings.anki.freeBatch = 1;
    __setWorkerPlanForTests(false, 0, ACCESS_OPEN, EMPTY_COHORTS, new Set(), null, EMPTY_BILLING, undefined as any, settings);
    await installAnki();
    const refs = [
      { kind: "question", uid: "cardio-ecg", id: "q1" },
      { kind: "question", uid: "cardio-ecg", id: "q2" },
    ];
    const preview = await jsonOf(await handleAnkiRoutes(ctx("/v1/anki/preview", {
      method: "POST", body: JSON.stringify({ refs }),
    })));
    expect(preview.body.batches).toHaveLength(2);
    expect(preview.body.refusal).toContain("Daily free limit");
    const reserve = await jsonOf(await handleAnkiRoutes(ctx("/v1/anki/reserve", {
      method: "POST", body: JSON.stringify({ refs }),
    })));
    expect(reserve.status).toBe(409);
  });

  it("resolves D1 bank questions only when open, published and in cohort", async () => {
    await installAnki();
    await db().prepare(`CREATE TABLE question_banks (
      id TEXT PRIMARY KEY, slug TEXT, name TEXT, db_binding TEXT, table_name TEXT,
      media_prefix TEXT, status TEXT, created_at INTEGER, updated_at INTEGER,
      created_by TEXT, cohort_id TEXT, paid_pack_id TEXT, semester_id TEXT)`).run();
    await db().prepare("INSERT INTO question_banks VALUES ('bank1','bank-one','Bank One','DB','bank_test',NULL,'open',0,0,NULL,'default',NULL,NULL)").run();
    await db().prepare(`CREATE TABLE bank_test (
      id TEXT PRIMARY KEY, stem TEXT, options TEXT, correct TEXT, multiple INTEGER,
      explanation TEXT, tags TEXT, chapter TEXT, exhibits TEXT, status TEXT)`).run();
    await db().prepare("INSERT INTO bank_test VALUES ('bq1','Bank stem?', '[\"A\",\"B\"]', '0', 0, 'Because A', '[]', 'Ch', '[]', 'published')").run();
    await db().prepare("INSERT INTO bank_test VALUES ('bq2','Draft?', '[\"A\",\"B\"]', '0', 0, '', '[]', NULL, '[]', 'draft')").run();
    const preview = await jsonOf(await handleAnkiRoutes(ctx("/v1/anki/preview", {
      method: "POST",
      body: JSON.stringify({ refs: [
        { kind: "bank-question", bankId: "bank1", id: "bq1" },
        { kind: "bank-question", bankId: "bank1", id: "bq2" },
      ] }),
    })));
    expect(preview.body.count).toBe(1);
    expect(preview.body.excluded).toHaveLength(1);
  });

  it("bounds plugin content reads by permission", async () => {
    await installAnki();
    const read = await jsonOf(await handleAnkiRoutes(ctx("/v1/plugins/osler.anki/content", {
      method: "POST",
      body: JSON.stringify({ refs: [{ kind: "question", uid: "cardio-ecg", id: "q1" }] }),
    })));
    expect(read.status).toBe(200);
    expect(read.body.items).toHaveLength(1);
    const other = await jsonOf(await handleAnkiRoutes(ctx("/v1/plugins/osler.anki/content", {
      method: "POST",
      body: JSON.stringify({ refs: [{ kind: "question", uid: "cardio-ecg", id: "q1" }] }),
    }, "student-2")));
    expect(other.status).toBe(404);
  });
});

describe("plugin governance negatives", () => {
  async function installOfficial(pluginId: string, userId = "student-1") {
    const preview = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/preview", {
      method: "POST", body: JSON.stringify({ sourceId: "official", pluginId }),
    }, userId)));
    return { preview, install: await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/install", {
      method: "POST",
      body: JSON.stringify({
        sourceId: "official", pluginId,
        manifestHash: preview.body.manifestHash,
        acceptedPermissions: preview.body.manifest?.permissions ?? [],
      }),
    }, userId))) };
  }

  it("refuses revoked and trust-disallowed installs", async () => {
    const revoked = structuredClone(DEFAULT_PLUGIN_SETTINGS);
    revoked.revoked = ["osler.anki"];
    __setWorkerPlanForTests(false, 0, ACCESS_OPEN, EMPTY_COHORTS, new Set(), null, EMPTY_BILLING, undefined as any, revoked);
    const blocked = await installOfficial("osler.anki");
    expect(blocked.install.status).toBeGreaterThanOrEqual(400);

    const trust = structuredClone(DEFAULT_PLUGIN_SETTINGS);
    trust.allowedTrust = ["community"];
    __setWorkerPlanForTests(false, 0, ACCESS_OPEN, EMPTY_COHORTS, new Set(), null, EMPTY_BILLING, undefined as any, trust);
    const untrusted = await installOfficial("osler.webhooks");
    expect(untrusted.install.status).toBeGreaterThanOrEqual(400);
  });

  it("endpoint secret is shown once, list redacts it, test queues a delivery", async () => {
    const { install } = await installOfficial("osler.webhooks");
    expect(install.status).toBe(201);
    const created = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/osler.webhooks/webhooks", {
      method: "POST",
      body: JSON.stringify({ url: "https://hooks.example.com/osler", events: ["anki.exported"] }),
    })));
    expect(created.status).toBe(201);
    const secret = created.body.secret ?? created.body.webhook?.secret;
    expect(typeof secret).toBe("string");
    expect(secret.length).toBeGreaterThan(10);
    const list = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/osler.webhooks/webhooks")));
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).not.toContain(secret);
    const webhookId = list.body.webhooks[0].id;
    const tested = await jsonOf(await handlePluginRoutes(ctx(`/v1/plugins/osler.webhooks/webhooks/${webhookId}/test`, {
      method: "POST", body: JSON.stringify({}),
    })));
    expect(tested.status).toBeLessThan(300);
    const after = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/osler.webhooks/webhooks")));
    expect(after.body.deliveries.length).toBeGreaterThanOrEqual(1);
    // Another student cannot see or test it.
    const other = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/osler.webhooks/webhooks", {}, "student-2")));
    expect(other.status).toBe(404);
  });

  it("disabling a plugin stops queued event deliveries", async () => {
    const { install } = await installOfficial("osler.webhooks");
    expect(install.status).toBe(201);
    const created = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/osler.webhooks/webhooks", {
      method: "POST",
      body: JSON.stringify({ url: "https://hooks.example.com/osler", events: ["anki.exported"] }),
    })));
    expect(created.status).toBe(201);
    // Queue a delivery directly, then disable the plugin before it sends.
    await db().prepare(
      `INSERT INTO plugin_deliveries (id, webhook_id, install_id, user_id, plugin_id, event, payload_json, status, attempts, next_at, created_at)
       SELECT 'delivery-1', id, install_id, user_id, plugin_id, 'anki.exported', '{}', 'pending', 0, 0, 0
         FROM plugin_webhooks WHERE id = ?`,
    ).bind(created.body.webhook.id).run();
    const disabled = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/osler.webhooks", {
      method: "PATCH", body: JSON.stringify({ enabled: false }),
    })));
    expect(disabled.status).toBe(200);
    const { processPluginDeliveries } = await import("../plugins");
    const delivered = await processPluginDeliveries(ctx("/v1/plugins").env, 20);
    expect(delivered).toBe(0);
    const row = await db().prepare("SELECT status, last_error FROM plugin_deliveries WHERE id = 'delivery-1'")
      .first<{ status: string; last_error: string }>();
    expect(row?.status).toBe("dead");
    expect(row?.last_error).toContain("disabled");
  });

  it("expired reservation cannot complete or download", async () => {
    await installAnki();
    const reserve = await jsonOf(await handleAnkiRoutes(ctx("/v1/anki/reserve", {
      method: "POST",
      body: JSON.stringify({ refs: [{ kind: "question", uid: "cardio-ecg", id: "q1" }] }),
    })));
    expect(reserve.status).toBe(200);
    await db().prepare("UPDATE anki_export_reservations SET expires_at = ? WHERE id = ?")
      .bind(Date.now() - 1000, reserve.body.reservationId).run();
    const complete = await jsonOf(await handleAnkiRoutes(ctx(
      `/v1/anki/reservations/${reserve.body.reservationId}/complete`,
      { method: "POST", body: JSON.stringify({ outcomes: [], final: true }) },
    )));
    expect(complete.status).toBeGreaterThanOrEqual(400);
    const apkg = await handleAnkiRoutes(ctx(
      `/v1/anki/reservations/${reserve.body.reservationId}/apkg`,
      { method: "POST", body: JSON.stringify({ deckMode: "structure" }) },
    ));
    expect(apkg!.status).toBeGreaterThanOrEqual(400);
  });
});

describe("plugin foundation hardening", () => {
  const baseManifest = (over: Record<string, unknown> = {}) => ({
    id: "com.example.timer", version: "1.0.0", apiVersion: 1,
    name: { en: "Timer", ar: "مؤقت" }, description: { en: "D", ar: "وصف" },
    author: "Example", license: "MIT", trust: "community",
    permissions: ["ui.page", "ui.action", "plugin.settings", "plugin.data", "webhooks.send", "network.declared"],
    networkDomains: ["example.com"], offline: { mode: "online-only" }, storageQuotaBytes: 65536,
    contributes: {
      actions: [{ id: "com.example.timer.ping", slot: "settings.sections", label: { en: "Ping", ar: "بينج" }, kind: "webhook", target: "plugin.action" }],
      pages: [{ id: "com.example.timer.page", path: "timer", label: { en: "Timer", ar: "مؤقت" }, blocks: [{ type: "text", body: { en: "Hi", ar: "أهلا" } }] }],
      exporters: [],
      settings: [{ key: "minutes", type: "number", label: { en: "Minutes", ar: "دقائق" }, default: 25 }],
      webhookEvents: ["plugin.action"],
    },
    ...over,
  });

  async function insertInstall(manifest: any, opts: { sourceId?: string; permissions?: string[]; enabled?: number } = {}) {
    await jsonOf(await handlePluginRoutes(ctx("/v1/plugins")));
    const sourceId = opts.sourceId ?? "source-1";
    if (sourceId !== "official" && sourceId !== "local") {
      await db().prepare(
        "INSERT OR IGNORE INTO plugin_sources (id, user_id, url, name, created_at, updated_at) VALUES (?, 'student-1', ?, 'a/b', 0, 0)",
      ).bind(sourceId, `https://raw.githubusercontent.com/a/${sourceId}/main/index.json`).run();
    }
    await db().prepare(
      `INSERT INTO plugin_installs (id, user_id, plugin_id, source_id, source_url, version, manifest_json, manifest_hash, permissions_json, settings_json, enabled, pending_json, installed_at, updated_at)
       VALUES ('install-1', 'student-1', ?, ?, 'https://raw.githubusercontent.com/a/b/main/index.json', ?, ?, 'hash-1', ?, '{}', ?, NULL, 0, 0)`,
    ).bind(manifest.id, opts.sourceId ?? "source-1", manifest.version, JSON.stringify(manifest),
      JSON.stringify(opts.permissions ?? manifest.permissions), opts.enabled ?? 1).run();
  }

  it("manifest validation refuses duplicates, secret defaults, undeclared hosts/events/exporters", () => {
    const dup = baseManifest() as any;
    dup.contributes.actions.push({ ...dup.contributes.actions[0] });
    expect(validatePluginManifest(dup).ok).toBe(false);
    const secret = baseManifest() as any;
    secret.contributes.settings = [{ key: "k", type: "secret", label: { en: "K", ar: "ك" }, default: "x" }];
    expect(validatePluginManifest(secret).ok).toBe(false);
    const host = baseManifest() as any;
    host.contributes.pages[0].blocks.push({ type: "link", href: "https://evil.example.net/x" });
    expect(validatePluginManifest(host).ok).toBe(false);
    const event = baseManifest() as any;
    event.contributes.actions[0].target = "anki.exported";
    expect(validatePluginManifest(event).ok).toBe(false);
    const exporter = baseManifest() as any;
    exporter.contributes.exporters = ["csv"];
    expect(validatePluginManifest(exporter).ok).toBe(false);
    const widget = baseManifest() as any;
    widget.contributes.actions.push({
      id: "com.example.timer.widget", slot: "floating.widgets",
      label: { en: "Timer", ar: "مؤقت" }, kind: "widget", target: "pomodoro",
    });
    expect(validatePluginManifest(widget).ok).toBe(false);
    // Drawing host widget: community claim and wrong slot both refuse.
    const sketch = baseManifest() as any;
    sketch.contributes.actions.push({
      id: "com.example.sketch.widget", slot: "notes.actions",
      label: { en: "Sketch", ar: "رسم" }, kind: "widget", target: "excalidraw",
    });
    expect(validatePluginManifest(sketch).ok).toBe(false);
    const sketchWrongSlot = baseManifest() as any;
    sketchWrongSlot.id = "osler.excalidraw";
    sketchWrongSlot.contributes.actions.push({
      id: "osler.excalidraw.notes", slot: "floating.widgets",
      label: { en: "Sketch", ar: "رسم" }, kind: "widget", target: "excalidraw",
    });
    expect(validatePluginManifest(sketchWrongSlot).ok).toBe(false);
    // The official drawing manifest itself: minimal permissions, no
    // network, 1 MiB quota, and it passes its own validator.
    const drawing = OFFICIAL_PLUGINS.find((m) => m.id === "osler.excalidraw");
    expect(drawing).toBeTruthy();
    expect(drawing!.permissions).toEqual(["plugin.data", "ui.action"]);
    expect(drawing!.networkDomains).toEqual([]);
    expect(drawing!.storageQuotaBytes).toBe(1048576);
    expect(validatePluginManifest(drawing).ok).toBe(true);
    for (const official of OFFICIAL_PLUGINS) {
      expect(validatePluginManifest(official).ok, official.id).toBe(true);
    }
    // Notion library declares the hosts it actually embeds, honestly:
    // the one wildcard, reserved for that official plugin only.
    const notion = OFFICIAL_PLUGINS.find((m) => m.id === "osler.notion-library")!;
    expect(notion.networkDomains).toEqual(["*.notion.site"]);
    expect(hostMatchesDeclaredDomain("my-workspace.notion.site", "*.notion.site")).toBe(true);
    expect(hostMatchesDeclaredDomain("notion.site", "*.notion.site")).toBe(false);
    expect(hostMatchesDeclaredDomain("evilnotion.site", "*.notion.site")).toBe(false);
    expect(hostMatchesDeclaredDomain("notion.site.evil.example", "*.notion.site")).toBe(false);
    const borrower = structuredClone(notion) as any;
    borrower.id = "com.example.notion-clone";
    expect(validatePluginManifest(borrower).ok).toBe(false);
    const demoted = structuredClone(notion) as any;
    demoted.trust = "community";
    expect(validatePluginManifest(demoted).ok).toBe(false);
    const bareSuffix = structuredClone(notion) as any;
    bareSuffix.networkDomains = ["notion.site"];
    expect(validatePluginManifest(bareSuffix).ok).toBe(false);
    const official = OFFICIAL_PLUGINS.find((m) => m.id === "osler.webhooks")!;
    expect(validatePluginManifest(official).ok).toBe(true);
    const offStep = baseManifest() as any;
    offStep.contributes.settings = [{ key: "minutes", type: "number", label: { en: "M", ar: "د" }, default: 27, min: 5, max: 180, step: 5 }];
    expect(validatePluginManifest(offStep).ok).toBe(false); // default off the declared step
    expect(validatePluginManifest(baseManifest()).ok).toBe(true);
  });

  it("update reasons park security diffs, downgrades and consent-text edits", async () => {
    const { pluginUpdateReasons, comparePluginVersions } = await import("../plugin-platform");
    const before = (validatePluginManifest(baseManifest()) as any).manifest;
    const descOnly = structuredClone(before);
    descOnly.version = "1.0.1"; descOnly.description = { en: "New", ar: "جديد" };
    // Description is consent text (disclosures live there): it parks.
    expect(pluginUpdateReasons(before, descOnly, "a", "b")).toContain("description");
    const defInst = structuredClone(before);
    defInst.version = "1.0.1"; defInst.defaultInstalled = true;
    expect(pluginUpdateReasons(before, defInst, "a", "b")).toContain("default_installed");
    const apiV = structuredClone(before);
    apiV.version = "1.0.1"; apiV.apiVersion = 2;
    expect(pluginUpdateReasons(before, apiV, "a", "b")).toContain("api_version");
    const domain = structuredClone(before);
    domain.version = "1.0.1"; domain.networkDomains = ["other.example.com"];
    expect(pluginUpdateReasons(before, domain, "a", "b")).toContain("network_domains");
    const down = structuredClone(before); down.version = "0.9.0";
    expect(pluginUpdateReasons(before, down, "a", "b")).toContain("downgrade");
    expect(pluginUpdateReasons(before, structuredClone(before), "a", "b")).toContain("same_version_changed");
    expect(comparePluginVersions("1.0.0", "1.0.0-beta")).toBeGreaterThan(0);
    // Semver prerelease precedence: numeric identifiers compare
    // numerically, rank below alphanumeric ones, and a shorter list
    // ranks lower; build metadata never changes precedence. Lexical
    // comparison would call beta.11 -> beta.2 an upgrade.
    expect(comparePluginVersions("1.0.0-beta.11", "1.0.0-beta.2")).toBeGreaterThan(0);
    expect(comparePluginVersions("1.0.0-beta.2", "1.0.0-beta.11")).toBeLessThan(0);
    expect(comparePluginVersions("1.0.0-alpha.1", "1.0.0-alpha.beta")).toBeLessThan(0);
    expect(comparePluginVersions("1.0.0-alpha", "1.0.0-alpha.1")).toBeLessThan(0);
    expect(comparePluginVersions("1.0.0-alpha-2", "1.0.0-alpha-1")).toBeGreaterThan(0);
    expect(comparePluginVersions("1.0.0+build.2", "1.0.0+build.1")).toBe(0);
    const preDown = structuredClone(before); preDown.version = "1.0.0-beta.2";
    const preBefore = structuredClone(before); preBefore.version = "1.0.0-beta.11";
    expect(pluginUpdateReasons(preBefore, preDown, "a", "b")).toContain("downgrade");
  });

  it("settings/data/action/page routes honour consented permissions", async () => {
    await insertInstall(baseManifest(), { permissions: ["ui.page", "ui.action"] });
    const settings = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/settings", {
      method: "PUT", body: JSON.stringify({ values: { minutes: 30 } }),
    })));
    expect(settings.status).toBe(404); // plugin.settings not consented
    const data = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/data/k", {
      method: "PUT", body: JSON.stringify({ value: 1 }),
    })));
    expect(data.status).toBe(404); // plugin.data not consented
    const page = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/pages/com.example.timer.page")));
    expect(page.status).toBe(200);
  });

  it("data KV quota, settings save and event action queue scoped delivery", async () => {
    await insertInstall(baseManifest());
    const put = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/data/note", {
      method: "PUT", body: JSON.stringify({ value: { a: 1 } }),
    })));
    expect(put.status).toBe(200);
    const got = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/data/note")));
    expect(got.body.value).toEqual({ a: 1 });
    const saved = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/settings", {
      method: "PUT", body: JSON.stringify({ values: { minutes: 40 } }),
    })));
    expect(saved.status).toBe(200);
    expect(saved.body.install.settings.minutes).toBe(40);
    const hook = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/webhooks", {
      method: "POST", body: JSON.stringify({ url: "https://hooks.example.com/x", events: ["plugin.action"] }),
    })));
    expect(hook.status).toBe(201);
    const action = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/actions/com.example.timer.ping", {
      method: "POST", body: JSON.stringify({ context: { questionRef: "q 1;drop" } }),
    })));
    expect(action.status).toBe(200);
    expect(action.body.queued).toBe(1);
    const delivery = await db().prepare("SELECT payload_json FROM plugin_deliveries LIMIT 1").first<any>();
    expect(JSON.parse(delivery.payload_json)).not.toHaveProperty("questionRef"); // charset-rejected context
  });

  it("plugin data GET requires effectiveEnabled; DELETE stays as recovery", async () => {
    await insertInstall(baseManifest());
    const put = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/data/note", {
      method: "PUT", body: JSON.stringify({ value: { a: 1 } }),
    })));
    expect(put.status).toBe(200);
    const off = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer", {
      method: "PATCH", body: JSON.stringify({ enabled: false }),
    })));
    expect(off.status).toBe(200);
    const got = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/data/note")));
    expect(got.status).toBe(403);
    const deleted = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/data/note", {
      method: "DELETE",
    })));
    expect(deleted.status).toBe(200);
    const on = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer", {
      method: "PATCH", body: JSON.stringify({ enabled: true }),
    })));
    expect(on.status).toBe(200);
    const gone = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/data/note")));
    expect(gone.status).toBe(404);
  });

  it("data quota holds under concurrent writes and settings step is enforced", async () => {
    const manifest = baseManifest({ storageQuotaBytes: 100 }) as any;
    manifest.contributes.settings = [{ key: "minutes", type: "number", label: { en: "Minutes", ar: "دقائق" }, default: 25, min: 5, max: 180, step: 5 }];
    await insertInstall(manifest);
    const blob = "x".repeat(70);
    const results = await Promise.all(["a", "b"].map(async (key) => jsonOf(await handlePluginRoutes(ctx(
      `/v1/plugins/com.example.timer/data/${key}`,
      { method: "PUT", body: JSON.stringify({ value: blob }) },
    )))));
    expect(results.map((r) => r.status).sort()).toEqual([200, 413]);
    const total = await db().prepare("SELECT COALESCE(SUM(bytes),0) AS total FROM plugin_data").first<any>();
    expect(total.total).toBeLessThanOrEqual(100);
    const offStep = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/settings", {
      method: "PUT", body: JSON.stringify({ values: { minutes: 27 } }),
    })));
    expect(offStep.status).toBe(400);
    const onStep = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/settings", {
      method: "PUT", body: JSON.stringify({ values: { minutes: 30 } }),
    })));
    expect(onStep.status).toBe(200);
  });

  it("source removal disables its installs; different-source reinstall needs carry-over consent", async () => {
    await insertInstall(baseManifest());
    // A parked update on the install must not survive its source.
    await db().prepare("UPDATE plugin_installs SET pending_json = ? WHERE plugin_id = 'com.example.timer'")
      .bind(JSON.stringify({ manifest: baseManifest(), hash: "pending-hash", baseHash: "hash-1" })).run();
    const removed = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/sources/source-1", { method: "DELETE" })));
    expect(removed.status).toBe(200);
    expect(removed.body.disabledInstalls).toBe(1);
    const state = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins")));
    expect(state.body.installs.find((i:any)=>i.pluginId==='com.example.timer').enabled).toBe(false);
    expect(state.body.installs.find((i:any)=>i.pluginId==='com.example.timer').effectiveEnabled).toBe(false);
    expect(state.body.installs.find((i:any)=>i.pluginId==='com.example.timer').sourceMissing).toBe(true);
    expect(state.body.installs.find((i:any)=>i.pluginId==='com.example.timer').pendingUpdate).toBeNull();
    const row = await db().prepare("SELECT pending_json FROM plugin_installs WHERE plugin_id = 'com.example.timer'").first<any>();
    expect(row.pending_json).toBeNull();
    // Re-enabling and applying updates stay blocked while the source is gone.
    const enable = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer", {
      method: "PATCH", body: JSON.stringify({ enabled: true }),
    })));
    expect(enable.status).toBe(409);
    expect(enable.body.code).toBe("source_missing");
    const apply = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/apply-update", {
      method: "POST", body: "{}",
    })));
    expect(apply.status).toBe(409);
    expect(apply.body.code).toBe("source_missing");
  });

  it("delivery fails closed when the endpoint secret cannot be decrypted", async () => {
    await insertInstall(baseManifest());
    await db().prepare(
      `INSERT INTO plugin_webhooks (id, install_id, user_id, plugin_id, url, events_json, secret_enc, enabled, failures, created_at, updated_at)
       VALUES ('hook-1', 'install-1', 'student-1', 'com.example.timer', 'https://hooks.example.com/x', '["plugin.action"]', 'not-a-valid-ciphertext-blob-value', 1, 0, 0, 0)`,
    ).run();
    await db().prepare(
      `INSERT INTO plugin_deliveries (id, webhook_id, install_id, user_id, plugin_id, event, payload_json, status, attempts, next_at, created_at)
       VALUES ('delivery-x', 'hook-1', 'install-1', 'student-1', 'com.example.timer', 'plugin.action', '{}', 'pending', 0, 0, 0)`,
    ).run();
    const { processPluginDeliveries } = await import("../plugins");
    expect(await processPluginDeliveries(ctx("/v1/plugins").env, 20)).toBe(0);
    const row = await db().prepare("SELECT status, last_error FROM plugin_deliveries WHERE id = 'delivery-x'").first<any>();
    expect(row.status).toBe("dead");
    expect(row.last_error).toContain("secret");
  });

  it("content read respects anki.enabled and per-batch limits", async () => {
    const settings = structuredClone(DEFAULT_PLUGIN_SETTINGS);
    settings.anki.enabled = false;
    __setWorkerPlanForTests(false, 0, ACCESS_OPEN, EMPTY_COHORTS, new Set(), null, EMPTY_BILLING, undefined as any, settings);
    await installAnki();
    const blocked = await jsonOf(await handleAnkiRoutes(ctx("/v1/plugins/osler.anki/content", {
      method: "POST", body: JSON.stringify({ refs: [{ kind: "question", uid: "cardio-ecg", id: "q1" }] }),
    })));
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe("anki_disabled");

    const batch = structuredClone(DEFAULT_PLUGIN_SETTINGS);
    batch.anki.freeBatch = 1;
    __setWorkerPlanForTests(false, 0, ACCESS_OPEN, EMPTY_COHORTS, new Set(), null, EMPTY_BILLING, undefined as any, batch);
    const over = await jsonOf(await handleAnkiRoutes(ctx("/v1/plugins/osler.anki/content", {
      method: "POST",
      body: JSON.stringify({ refs: [
        { kind: "question", uid: "cardio-ecg", id: "q1" },
        { kind: "question", uid: "cardio-ecg", id: "q2" },
      ] }),
    })));
    expect(over.status).toBe(409);
    expect(over.body.code).toBe("anki_limit");
  });

  it("malformed path escapes answer 404, never throw", async () => {
    // Bare decodeURIComponent on "%zz" threw URIError out of these
    // handlers (round 58 fixed admin/exams; plugins/anki reintroduced
    // it). A junk id is simply an id that does not exist.
    await installAnki();
    const cases: Array<[string, RequestInit]> = [
      ["/v1/plugins/%zz", { method: "PATCH", body: JSON.stringify({ enabled: false }) }],
      ["/v1/plugins/sources/%zz", { method: "DELETE" }],
      ["/v1/plugins/osler.anki/data/%zz", { method: "GET" }],
      ["/v1/plugins/osler.anki/pages/%zz", { method: "GET" }],
      ["/v1/plugins/osler.anki/actions/%zz", { method: "POST", body: "{}" }],
      ["/v1/plugins/osler.anki/webhooks/%zz", { method: "DELETE" }],
      ["/v1/plugins/osler.anki/webhooks/%zz/test", { method: "POST", body: "{}" }],
      ["/v1/plugins/osler.anki/deliveries/%zz/replay", { method: "POST", body: "{}" }],
    ];
    for (const [path, init] of cases) {
      const res = await jsonOf(await handlePluginRoutes(ctx(path, init)));
      expect(res.status, path).toBe(404);
    }
    const content = await jsonOf(await handleAnkiRoutes(ctx("/v1/plugins/%zz/content", {
      method: "POST", body: JSON.stringify({ refs: [] }),
    })));
    expect(content.status).toBe(404);
    const reservation = await jsonOf(await handleAnkiRoutes(ctx("/v1/anki/reservations/%zz/complete", {
      method: "POST", body: "{}",
    })));
    expect(reservation.status).toBe(404);
  });

  it("endpoint cap holds under concurrent creates; sources are capped per student", async () => {
    await insertInstall(baseManifest());
    for (let i = 0; i < 9; i += 1) {
      await db().prepare(
        `INSERT INTO plugin_webhooks (id, install_id, user_id, plugin_id, url, events_json, secret_enc, enabled, failures, created_at, updated_at)
         VALUES (?, 'install-1', 'student-1', 'com.example.timer', 'https://hooks.example.com/x', '["plugin.action"]', 'enc', 1, 0, 0, 0)`,
      ).bind(`hook-${i}`).run();
    }
    // Count-then-insert raced: both creates read 9, both landed, cap 10
    // became 11. The cap belongs inside the INSERT, like the data quota.
    const results = await Promise.all([0, 1].map(async () => jsonOf(await handlePluginRoutes(ctx(
      "/v1/plugins/com.example.timer/webhooks",
      { method: "POST", body: JSON.stringify({ url: "https://hooks.example.com/y", events: ["plugin.action"] }) },
    )))));
    expect(results.map((r) => r.status).sort()).toEqual([201, 429]);
    const hooks = await db().prepare("SELECT COUNT(*) AS n FROM plugin_webhooks").first<any>();
    expect(hooks.n).toBe(10);

    // Sources had no cap at all: each add fetches an index plus up to
    // 200 manifests, so one student could park unbounded rows and keep
    // the catalog cache growing. Refuse before any fetch.
    for (let i = 0; i < 20; i += 1) {
      await db().prepare(
        "INSERT INTO plugin_sources (id, user_id, url, name, created_at, updated_at) VALUES (?, 'student-1', ?, 'a/b', 0, 0)",
      ).bind(`src-${i}`, `https://raw.githubusercontent.com/a/b${i}/main/index.json`).run();
    }
    const over = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/sources", {
      method: "POST",
      body: JSON.stringify({ url: "https://raw.githubusercontent.com/a/new/main/index.json" }),
    })));
    expect(over.status).toBe(429);
    expect(over.body.code).toBe("source_limit");
  });

  it("clearing a secret setting deletes it instead of storing an empty string", async () => {
    const manifest = baseManifest() as any;
    manifest.contributes.settings = [
      { key: "minutes", type: "number", label: { en: "Minutes", ar: "دقائق" }, default: 25 },
      { key: "apiKey", type: "secret", label: { en: "API key", ar: "المفتاح" } },
    ];
    await insertInstall(manifest);
    const saved = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/settings", {
      method: "PUT", body: JSON.stringify({ values: { apiKey: "sk-live" } }),
    })));
    expect(saved.status).toBe(200);
    expect(saved.body.install.secretSet).toContain("apiKey");
    const cleared = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/settings", {
      method: "PUT", body: JSON.stringify({ values: { apiKey: "" } }),
    })));
    expect(cleared.status).toBe(200);
    expect(cleared.body.install.secretSet).not.toContain("apiKey");
    const row = await db().prepare("SELECT settings_json FROM plugin_installs WHERE plugin_id = 'com.example.timer'").first<any>();
    expect(JSON.parse(row.settings_json)).not.toHaveProperty("apiKey");
  });

  it("active reservation cap holds under concurrent reserves", async () => {
    await installAnki();
    const at = Date.now();
    for (let i = 0; i < 4; i += 1) {
      await db().prepare(
        `INSERT INTO anki_export_reservations (id, user_id, cohort_id, semester_id, payload_json, free_count, paid_count, status, created_at, expires_at)
         VALUES (?, 'student-1', 'default', NULL, '{"version":1,"notes":[],"excluded":[]}', 0, 0, 'reserved', ?, ?)`,
      ).bind(`held-${i}`, at, at + 60_000).run();
    }
    // Count-then-insert with the quota claim awaited between: both
    // reserves read 4 active, both landed, cap 5 became 6.
    const refs = [{ kind: "question", uid: "cardio-ecg", id: "q1" }];
    const results = await Promise.all([0, 1].map(async () => jsonOf(await handleAnkiRoutes(ctx("/v1/anki/reserve", {
      method: "POST", body: JSON.stringify({ refs }),
    })))));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(results.find((r) => r.status === 409)?.body.code).toBe("too_many_reservations");
    const active = await db().prepare(
      "SELECT COUNT(*) AS n FROM anki_export_reservations WHERE status = 'reserved'",
    ).first<any>();
    expect(active.n).toBe(5);
  });

  it("installs are capped per student; reinstalling an owned plugin still works", async () => {
    await jsonOf(await handlePluginRoutes(ctx("/v1/plugins")));
    for (let i = 0; i < 100; i += 1) {
      await db().prepare(
        `INSERT INTO plugin_installs (id, user_id, plugin_id, source_id, source_url, version, manifest_json, manifest_hash, permissions_json, settings_json, enabled, pending_json, installed_at, updated_at)
         VALUES (?, 'student-1', ?, 'official', NULL, '1.0.0', '{}', 'h', '[]', '{}', 1, NULL, 0, 0)`,
      ).bind(`dummy-${i}`, `com.example.dummy${i}`).run();
    }
    const preview = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/preview", {
      method: "POST", body: JSON.stringify({ sourceId: "official", pluginId: "osler.pomodoro" }),
    })));
    const over = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/install", {
      method: "POST",
      body: JSON.stringify({
        sourceId: "official", pluginId: "osler.pomodoro",
        manifestHash: preview.body.manifestHash,
        acceptedPermissions: preview.body.manifest.permissions,
      }),
    })));
    expect(over.status).toBe(429);
    expect(over.body.code).toBe("install_limit");
  });

  it("plugin data keys are capped; updating an existing key still works", async () => {
    await insertInstall(baseManifest({ storageQuotaBytes: 1024 * 1024 }) as any);
    const statements = [];
    for (let i = 0; i < 1000; i += 1) {
      statements.push(db().prepare(
        "INSERT INTO plugin_data (install_id, user_id, key, value_json, bytes, updated_at) VALUES ('install-1', 'student-1', ?, '1', 1, 0)",
      ).bind(`k${i}`));
    }
    for (let i = 0; i < statements.length; i += 100) {
      await db().batch(statements.slice(i, i + 100));
    }
    // Byte quota alone allowed unbounded tiny rows.
    const over = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/data/k1000", {
      method: "PUT", body: JSON.stringify({ value: 1 }),
    })));
    expect(over.status).toBe(413);
    expect(over.body.code).toBe("plugin_key_limit");
    const update = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/data/k0", {
      method: "PUT", body: JSON.stringify({ value: 2 }),
    })));
    expect(update.status).toBe(200);
  });

  it("cron sweep prunes settled deliveries older than 30 days only", async () => {
    await jsonOf(await handlePluginRoutes(ctx("/v1/plugins")));
    const old = Date.now() - 31 * 24 * 60 * 60 * 1000;
    const rows: [string, string, number][] = [
      ["d-old-delivered", "delivered", old],
      ["d-old-dead", "dead", old],
      ["d-new-delivered", "delivered", Date.now()],
      ["d-old-pending", "pending", old],
    ];
    for (const [id, status, created] of rows) {
      await db().prepare(
        `INSERT INTO plugin_deliveries (id, webhook_id, install_id, user_id, plugin_id, event, payload_json, status, attempts, next_at, created_at)
         VALUES (?, 'wh-1', 'install-1', 'student-1', 'com.example.timer', 'plugin.test', '{}', ?, 0, ?, ?)`,
      ).bind(id, status, Date.now() + 60_000, created).run();
    }
    await processPluginDeliveries(env as any);
    const left = await db().prepare("SELECT id FROM plugin_deliveries ORDER BY id").all();
    expect((left.results as any[]).map((r) => r.id)).toEqual(["d-new-delivered", "d-old-pending"]);
  });

  it("settled export reservations older than 30 days are pruned", async () => {
    await installAnki();
    const old = Date.now() - 31 * 24 * 60 * 60 * 1000;
    for (const [id, created] of [["res-old", old], ["res-new", Date.now()]] as const) {
      await db().prepare(
        `INSERT INTO anki_export_reservations (id, user_id, cohort_id, semester_id, payload_json, free_count, paid_count, status, created_at, expires_at)
         VALUES (?, 'student-1', 'default', NULL, '{}', 0, 0, 'completed', ?, ?)`,
      ).bind(id, created, created + 1000).run();
    }
    const gone = await jsonOf(await handleAnkiRoutes(ctx("/v1/anki/reservations/res-old/complete", {
      method: "POST", body: JSON.stringify({ outcomes: [], final: true }),
    })));
    expect(gone.status).toBe(404);
    const left = await db().prepare("SELECT id FROM anki_export_reservations ORDER BY id").all();
    expect((left.results as any[]).map((r) => r.id)).toEqual(["res-new"]);
  });

  it("daily export counters older than 40 days are pruned by the sweep", async () => {
    await installAnki();
    const old = Date.now() - 41 * 24 * 60 * 60 * 1000;
    for (const [day, updated] of [["2000-01-01", old], ["2999-01-01", Date.now()]] as const) {
      await db().prepare(
        `INSERT INTO anki_export_counters (user_id, day, category, count, updated_at)
         VALUES ('student-1', ?, 'free', 3, ?) ON CONFLICT(user_id, day, category) DO UPDATE SET updated_at = excluded.updated_at`,
      ).bind(day, updated).run();
    }
    await jsonOf(await handleAnkiRoutes(ctx("/v1/anki/reservations/nope/complete", {
      method: "POST", body: JSON.stringify({ outcomes: [], final: true }),
    })));
    const left = await db().prepare("SELECT day FROM anki_export_counters WHERE day IN ('2000-01-01', '2999-01-01') ORDER BY day").all();
    expect((left.results as any[]).map((r) => r.day)).toEqual(["2999-01-01"]);
  });
});

describe("local install, surfaces and progress", () => {
  const L = (en: string, ar: string) => ({ en, ar });
  function localManifest(version = "1.0.0") {
    return {
      id: "com.example.local", version, apiVersion: 1,
      name: L("Local", "محلي"), description: L("Local plugin", "إضافة محلية"),
      author: "Example", license: "MIT", trust: "first-party",
      permissions: ["ui.page", "ui.action", "ui.search", "ui.contextMenu", "ui.dashboard",
        "ui.navigation", "ui.quizTheme", "ui.contextSelection", "progress.read",
        "progress.write", "plugin.settings", "webhooks.send", "network.declared"],
      networkDomains: ["example.com"],
      offline: { mode: "online-only" }, storageQuotaBytes: 0,
      contributes: {
        actions: [
          { id: "com.example.local.open", slot: "settings.sections", label: L("Open", "افتح"), kind: "page", target: "com.example.local.page" },
          { id: "com.example.local.send", slot: "context.menu", label: L("Send", "ابعت"), kind: "webhook", target: "plugin.action" },
          { id: "com.example.local.flag", slot: "context.menu", label: L("Flag", "علّم"), kind: "progress", target: "flag" },
        ],
        pages: [{ id: "com.example.local.page", path: "home", navigation: true, label: L("Local", "محلي"), blocks: [{ type: "text", body: L("Hi", "أهلًا") }] }],
        exporters: [],
        settings: [{ key: "label", type: "text", label: L("Label", "الاسم"), default: "" }],
        webhookEvents: ["plugin.action"],
        searchItems: [{ id: "com.example.local.search", label: L("Local", "محلي"), keywords: { en: ["local"], ar: ["محلي"] }, actionId: "com.example.local.open" }],
        dashboardCards: [{ id: "com.example.local.card", title: L("Local", "محلي"), source: "progress-summary", actionId: "com.example.local.open" }],
        quizThemes: [{
          id: "com.example.local.calm", label: L("Calm", "هادي"), base: "urworld",
          tokens: {
            background: { l: 0.97, c: 0.02, h: 150 }, surface: { l: 1, c: 0, h: 0 },
            text: { l: 0.25, c: 0.03, h: 150 }, accent: { l: 0.45, c: 0.12, h: 150 },
          },
          layout: { density: "comfortable", choices: "stacked", width: "standard", header: "standard", font: "sans", radius: "large" },
        }],
      },
    };
  }
  async function previewLocal(manifest: any = localManifest(), fileName = "local.zip") {
    return jsonOf(await handlePluginRoutes(ctx("/v1/plugins/local/preview", {
      method: "POST", body: JSON.stringify({ fileName, manifest }),
    })));
  }
  async function installLocal(extra: any = {}, manifest: any = localManifest()) {
    const preview = await previewLocal(manifest);
    expect(preview.status).toBe(200);
    return jsonOf(await handlePluginRoutes(ctx("/v1/plugins/local/install", {
      method: "POST",
      body: JSON.stringify({
        fileName: "local.zip", manifest,
        manifestHash: preview.body.manifestHash,
        acceptedPermissions: preview.body.manifest.permissions,
        confirmProgressWrite: true, ...extra,
      }),
    })));
  }

  it("forces community trust, refuses reserved ids, and gates progress-write consent", async () => {
    const preview = await previewLocal();
    expect(preview.status).toBe(200);
    expect(preview.body.trust).toBe("community");
    expect(preview.body.sourceKind).toBe("local");
    expect(preview.body.localFileName).toBe("local.zip");
    const reserved = await previewLocal({ ...localManifest(), id: "osler.fake" });
    expect(reserved.status).toBe(400);
    const noConfirm = await installLocal({ confirmProgressWrite: false });
    expect(noConfirm.status).toBe(400);
    expect(noConfirm.body.code).toBe("progress_write_confirmation_required");
    const installed = await installLocal();
    expect(installed.status).toBe(201);
    expect(installed.body.install.localFileName).toBe("local.zip");
  });

  it("requires carry-over consent on every local drop over an existing install", async () => {
    expect((await installLocal()).status).toBe(201);
    const again = await installLocal();
    expect(again.status).toBe(409);
    expect(again.body.code).toBe("carryover_confirmation_required");
    const confirmed = await installLocal({ confirmCarryover: true, confirmUpdate: true });
    expect([200, 201]).toContain(confirmed.status);
    const check = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.local/check-update", { method: "POST", body: "{}" })));
    expect(check.body).toMatchObject({ updateAvailable: false, reason: "local_file" });
  });

  it("serves surfaces gated by toggles", async () => {
    expect((await installLocal()).status).toBe(201);
    let list = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins")));
    expect(list.body.searchItems.filter((i:any)=>i.pluginId==='com.example.local')).toHaveLength(1);
    expect(list.body.dashboardCards).toHaveLength(1);
    expect(list.body.navigationPages.filter((i:any)=>i.pluginId==='com.example.local')).toHaveLength(1);
    expect(list.body.quizThemes.filter((i:any)=>i.pluginId==='com.example.local')).toHaveLength(1);
    const off = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.local/surfaces", {
      method: "PATCH", body: JSON.stringify({ search: false, dashboard: false }),
    })));
    expect(off.status).toBe(200);
    list = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins")));
    expect(list.body.searchItems.filter((i:any)=>i.pluginId==='com.example.local')).toHaveLength(0);
    expect(list.body.dashboardCards).toHaveLength(0);
    expect(list.body.navigationPages.filter((i:any)=>i.pluginId==='com.example.local')).toHaveLength(1);
  });

  it("progress write is semantic, audited, undoable and refuses correctness fields", async () => {
    expect((await installLocal()).status).toBe(201);
    const bad = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.local/progress/write", {
      method: "POST",
      body: JSON.stringify({ confirm: true, ops: [{ op: "setFlagged", uid: "cardio-ecg", qid: "q1", value: true, correct: true }] }),
    })));
    expect(bad.status).toBe(400);
    const noConfirm = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.local/progress/write", {
      method: "POST",
      body: JSON.stringify({ ops: [{ op: "setFlagged", uid: "cardio-ecg", qid: "q1", value: true }] }),
    })));
    expect(noConfirm.status).toBe(400);
    const written = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.local/progress/write", {
      method: "POST",
      body: JSON.stringify({ confirm: true, ops: [{ op: "setFlagged", uid: "cardio-ecg", qid: "q1", value: true }] }),
    })));
    expect(written.status).toBe(200);
    expect(written.body.written).toBe(1);
    const read = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.local/progress")));
    expect(read.body.summary.flagged).toBe(1);
    expect(read.body.records).toBeUndefined();
    const undo = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.local/progress/undo", { method: "POST", body: "{}" })));
    expect(undo.status).toBe(200);
    const after = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.local/progress")));
    expect(after.body.summary.flagged).toBe(0);
  });

  it("context-menu progress action needs question context and runs the op", async () => {
    expect((await installLocal()).status).toBe(201);
    const noCtx = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.local/actions/com.example.local.flag", {
      method: "POST", body: JSON.stringify({ confirm: true, context: { surface: "contextMenu" } }),
    })));
    expect(noCtx.status).toBe(400);
    const unconfirmed = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.local/actions/com.example.local.flag", {
      method: "POST",
      body: JSON.stringify({ context: { surface: "contextMenu", packUid: "cardio-ecg", questionRef: "q2" } }),
    })));
    expect(unconfirmed.status).toBe(400);
    expect(unconfirmed.body.code).toBe("confirm_required");
    const ok = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.local/actions/com.example.local.flag", {
      method: "POST",
      body: JSON.stringify({ confirm: true, context: { surface: "contextMenu", packUid: "cardio-ecg", questionRef: "q2" } }),
    })));
    expect(ok.status).toBe(200);
    const read = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.local/progress")));
    expect(read.body.summary.flagged).toBe(1);
    // Wrong surface refuses.
    const wrong = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.local/actions/com.example.local.flag", {
      method: "POST",
      body: JSON.stringify({ confirm: true, context: { surface: "search", packUid: "cardio-ecg", questionRef: "q2" } }),
    })));
    expect(wrong.status).toBe(404);
  });

  it("rejects credential-phishing settings and low-contrast themes at validation", () => {
    const phishing: any = localManifest();
    phishing.contributes.settings.push({ key: "pw", type: "text", label: L("Osler password", "كلمة مرور") });
    expect(validatePluginManifest(phishing).ok).toBe(false);
    const theme: any = localManifest();
    theme.contributes.quizThemes[0].tokens.text = { l: 0.9, c: 0, h: 0 };
    expect(validatePluginManifest(theme).ok).toBe(false);
  });
});

describe("plugin security hardening", () => {
  const L = (en: string, ar: string) => ({ en, ar });
  const manifest = (over: Record<string, unknown> = {}) => ({
    id: "com.example.timer", version: "1.0.0", apiVersion: 1,
    name: L("Timer", "مؤقت"), description: L("D", "وصف"),
    author: "Example", license: "MIT", trust: "community",
    permissions: ["ui.page", "ui.action", "ui.search", "ui.contextMenu", "ui.dashboard",
      "ui.questionActions", "plugin.settings", "plugin.data", "webhooks.send", "network.declared"],
    networkDomains: ["example.com"], offline: { mode: "online-only" }, storageQuotaBytes: 65536,
    contributes: {
      actions: [
        { id: "com.example.timer.open", slot: "settings.sections", label: L("Open", "افتح"), kind: "page", target: "com.example.timer.page" },
        { id: "com.example.timer.send", slot: "context.menu", label: L("Send", "ابعت"), kind: "webhook", target: "plugin.action" },
        { id: "com.example.timer.question", slot: "question.actions", label: L("Q", "س"), kind: "webhook", target: "plugin.action" },
      ],
      pages: [{ id: "com.example.timer.page", path: "timer", label: L("Timer", "مؤقت"), blocks: [{ type: "text", body: L("Hi", "أهلا") }] }],
      exporters: [],
      settings: [{ key: "minutes", type: "number", label: L("Minutes", "دقائق"), default: 25 }],
      webhookEvents: ["plugin.action"],
      searchItems: [{ id: "com.example.timer.search", label: L("Timer", "مؤقت"), actionId: "com.example.timer.open" }],
      dashboardCards: [],
      quizThemes: [],
    },
    ...over,
  });

  async function insertInstall(m: any, opts: {
    sourceId?: string; permissions?: string[]; enabled?: number; manifestJson?: string; installId?: string;
  } = {}) {
    await jsonOf(await handlePluginRoutes(ctx("/v1/plugins")));
    const sourceId = opts.sourceId ?? "source-1";
    if (sourceId !== "official" && sourceId !== "local") {
      await db().prepare(
        "INSERT OR IGNORE INTO plugin_sources (id, user_id, url, name, created_at, updated_at) VALUES (?, 'student-1', ?, 'a/b', 0, 0)",
      ).bind(sourceId, `https://raw.githubusercontent.com/a/${sourceId}/main/index.json`).run();
    }
    await db().prepare(
      `INSERT INTO plugin_installs (id, user_id, plugin_id, source_id, source_url, version, manifest_json, manifest_hash, permissions_json, settings_json, enabled, pending_json, installed_at, updated_at)
       VALUES (?, 'student-1', ?, ?, NULL, ?, ?, 'hash-1', ?, '{}', ?, NULL, 0, 0)`,
    ).bind(opts.installId ?? "install-1", m.id, sourceId, m.version,
      opts.manifestJson ?? JSON.stringify(m),
      JSON.stringify(opts.permissions ?? m.permissions), opts.enabled ?? 1).run();
  }

  afterEach(() => { vi.unstubAllGlobals(); });

  it("validator refuses declared-only capabilities, broad domains and spoofed text", () => {
    for (const permission of ["export.content", "import.content", "notifications.send", "ai.provider"]) {
      const m: any = manifest();
      m.permissions = [...m.permissions, permission];
      const verdict = validatePluginManifest(m);
      expect(verdict.ok, permission).toBe(false);
      if (!verdict.ok) expect(verdict.errors.join(" ")).toContain("declared-only");
    }
    for (const event of ["content.published", "user.registered"]) {
      const m: any = manifest();
      m.contributes.webhookEvents = [event];
      m.contributes.actions = [];
      expect(validatePluginManifest(m).ok, event).toBe(false);
    }
    for (const domain of ["github.io", "co.uk", "workers.dev", "pages.dev", "netlify.app", "vercel.app", "raw.githubusercontent.com"]) {
      const m: any = manifest({ networkDomains: [domain] });
      m.contributes.actions = [];
      m.contributes.pages[0].blocks = [];
      expect(validatePluginManifest(m).ok, domain).toBe(false);
    }
    for (const domain of ["example.com", "example.co.uk", "myname.github.io", "hooks.example.com"]) {
      const m: any = manifest({ networkDomains: [domain] });
      m.contributes.actions = m.contributes.actions.filter((a: any) => a.kind !== "webhook");
      expect(validatePluginManifest(m).ok, domain).toBe(true);
    }
    // Bidi/zero-width spoofing is stripped from labels, and a label of
    // nothing but invisible characters is empty.
    const spoofed: any = manifest();
    spoofed.name = { en: "Ti\u202Emer\u200B", ar: "مؤقت\u2066" };
    const verdict = validatePluginManifest(spoofed);
    expect(verdict.ok).toBe(true);
    if (verdict.ok) expect(verdict.manifest.name.en).toBe("Timer");
    const invisible: any = manifest();
    invisible.name = { en: "\u200B\u202E", ar: "مؤقت" };
    expect(validatePluginManifest(invisible).ok).toBe(false);
    // Credential-phishing keywords split by zero-width chars still match.
    const phishing: any = manifest();
    phishing.contributes.settings = [{ key: "pw", type: "text", label: L("pass\u200Bword", "كلمة") }];
    expect(validatePluginManifest(phishing).ok).toBe(false);
  });

  it("validator checks setting defaults, select truncation, page paths and theme pairs", () => {
    const wrongDefault: any = manifest();
    wrongDefault.contributes.settings = [{ key: "label", type: "text", label: L("Label", "الاسم"), default: true }];
    expect(validatePluginManifest(wrongDefault).ok).toBe(false);
    const wrongNumber: any = manifest();
    wrongNumber.contributes.settings = [{ key: "n", type: "number", label: L("N", "ن"), default: "25" }];
    expect(validatePluginManifest(wrongNumber).ok).toBe(false);
    // Options differing only past the 200-char storage cut collapse.
    const collapsing: any = manifest();
    collapsing.contributes.settings = [{
      key: "choice", type: "select", label: L("Choice", "اختيار"),
      options: [
        { value: `${"x".repeat(200)}a`, label: L("A", "أ") },
        { value: `${"x".repeat(200)}b`, label: L("B", "ب") },
      ],
    }];
    expect(validatePluginManifest(collapsing).ok).toBe(false);
    const dupPath: any = manifest();
    dupPath.contributes.pages.push({ ...dupPath.contributes.pages[0], id: "com.example.timer.page2" });
    expect(validatePluginManifest(dupPath).ok).toBe(false);
    const theme = (tokens: any) => {
      const m: any = manifest();
      m.permissions = [...m.permissions, "ui.quizTheme"];
      m.contributes.quizThemes = [{
        id: "com.example.timer.theme", label: L("Theme", "سمة"), base: "osler", tokens,
        layout: { density: "comfortable", choices: "stacked", width: "standard", header: "standard", font: "sans", radius: "medium" },
      }];
      return validatePluginManifest(m);
    };
    // Lone text token: illegible in one host mode.
    expect(theme({ text: { l: 0.2, c: 0, h: 0 } }).ok).toBe(false);
    // Correct and incorrect identical: answers indistinguishable.
    expect(theme({
      background: { l: 0.97, c: 0, h: 0 }, text: { l: 0.2, c: 0, h: 0 },
      correct: { l: 0.5, c: 0.15, h: 150 }, incorrect: { l: 0.5, c: 0.15, h: 150 },
    }).ok).toBe(false);
    expect(theme({
      background: { l: 0.97, c: 0, h: 0 }, text: { l: 0.2, c: 0, h: 0 },
      correct: { l: 0.45, c: 0.15, h: 150 }, incorrect: { l: 0.5, c: 0.18, h: 25 },
    }).ok).toBe(true);
    // Exact white theme: white accent/correct/incorrect on white.
    expect(theme({
      background: { l: 1, c: 0, h: 0 }, surface: { l: 1, c: 0, h: 0 },
      text: { l: 0, c: 0, h: 0 }, accent: { l: 1, c: 0, h: 0 },
      correct: { l: 1, c: 0, h: 0 }, incorrect: { l: 1, c: 0, h: 0 },
    }).ok).toBe(false);
    // White accent on a dark background passed the backdrop check and
    // hid primary-foreground labels; now refused.
    expect(theme({
      background: { l: 0.14, c: 0, h: 0 }, text: { l: 0.97, c: 0, h: 0 },
      accent: { l: 1, c: 0, h: 0 },
    }).ok).toBe(false);
    // Correct painted on a white surface must contrast with it.
    expect(theme({
      background: { l: 0.14, c: 0, h: 0 }, surface: { l: 1, c: 0, h: 0 },
      text: { l: 0.2, c: 0, h: 0 },
      correct: { l: 1, c: 0, h: 0 }, incorrect: { l: 0.5, c: 0.18, h: 25 },
    }).ok).toBe(false);
    // Accent against a mid surface it would sit on.
    expect(theme({
      background: { l: 0.14, c: 0, h: 0 }, surface: { l: 0.5, c: 0, h: 0 },
      text: { l: 0.97, c: 0, h: 0 }, accent: { l: 0.45, c: 0.12, h: 150 },
    }).ok).toBe(false);
    // Near-identical correct/incorrect hues: separation too small.
    expect(theme({
      background: { l: 0.97, c: 0, h: 0 }, text: { l: 0.2, c: 0, h: 0 },
      correct: { l: 0.45, c: 0.15, h: 150 }, incorrect: { l: 0.45, c: 0.15, h: 110 },
    }).ok).toBe(false);
  });

  it("governance parsing fails closed on corrupt types and normalizes revoked ids", () => {
    const absent = parsePluginSettings(undefined);
    expect(absent.enabled).toBe(true);
    expect(absent.allowedTrust).toContain("community");
    expect(parsePluginSettings({ allowedTrust: "community" }).allowedTrust).toEqual([]);
    expect(parsePluginSettings({ enabled: "yes" }).enabled).toBe(false);
    expect(parsePluginSettings({ revoked: "osler.anki" }).enabled).toBe(false);
    expect(parsePluginSettings({ revoked: ["OSLER.ANKI", " osler.anki ", "Com.Example.Timer"] }).revoked)
      .toEqual(["osler.anki", "com.example.timer"]);
    expect(parsePluginSettings("junk").enabled).toBe(false);
    expect(parsePluginSettings({ anki: { freeDaily: "many" } }).anki.freeDaily).toBe(0);
    expect(validatePluginSettings({ revoked: ["OSLER.ANKI"] }).ok).toBe(true);
    expect(validatePluginSettings({ revoked: ["not a plugin id!"] }).ok).toBe(false);
  });

  it("orphan installs fail closed and corrupt manifests quarantine without 500s", async () => {
    await insertInstall(manifest(), { sourceId: "gone-source" });
    await db().prepare("DELETE FROM plugin_sources WHERE id = 'gone-source'").run();
    let state = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins")));
    expect(state.status).toBe(200);
    expect(state.body.installs.find((i:any)=>i.pluginId==='com.example.timer').sourceMissing).toBe(true);
    expect(state.body.installs.find((i:any)=>i.pluginId==='com.example.timer').effectiveEnabled).toBe(false);
    expect(state.body.actions.filter((a:any)=>a.pluginId==='com.example.timer')).toEqual([]);
    const dataPut = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/data/k", {
      method: "PUT", body: JSON.stringify({ value: 1 }),
    })));
    expect(dataPut.status).toBe(403);
    const action = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/actions/com.example.timer.open", {
      method: "POST", body: "{}",
    })));
    expect(action.status).toBe(404);

    const broken: any = manifest({ id: "com.example.broken" });
    await insertInstall(broken, { sourceId: "official", installId: "install-broken", manifestJson: '{"bogus":1}' });
    state = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins")));
    expect(state.status).toBe(200);
    const brokenView = state.body.installs.find((i: any) => i.pluginId === "com.example.broken");
    expect(brokenView.manifest).toBeNull();
    expect(brokenView.manifestError).toBeTruthy();
    expect(brokenView.effectiveEnabled).toBe(false);
    // Recovery routes stay open for a quarantined install.
    const removed = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.broken", {
      method: "DELETE", body: JSON.stringify({ confirmDeleteData: true }),
    })));
    expect(removed.status).toBe(200);
  });

  it("pending updates revalidate, need progress-write consent, and stale ones are cleared", async () => {
    await insertInstall(manifest());
    const pendingManifest: any = manifest({ version: "1.1.0" });
    pendingManifest.permissions = [...pendingManifest.permissions, "progress.write"];
    await db().prepare("UPDATE plugin_installs SET pending_json = ? WHERE plugin_id = 'com.example.timer'")
      .bind(JSON.stringify({ manifest: pendingManifest, hash: "pending-hash", baseHash: "hash-1" })).run();
    const noProgressConfirm = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/apply-update", {
      method: "POST",
      body: JSON.stringify({ acceptedPermissions: ["progress.write"], confirmUpdate: true }),
    })));
    expect(noProgressConfirm.status).toBe(400);
    expect(noProgressConfirm.body.code).toBe("progress_write_confirmation_required");
    const applied = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/apply-update", {
      method: "POST",
      body: JSON.stringify({ acceptedPermissions: ["progress.write"], confirmUpdate: true, confirmProgressWrite: true }),
    })));
    expect(applied.status).toBe(200);
    expect(applied.body.install.permissions).toContain("progress.write");

    await db().prepare("UPDATE plugin_installs SET pending_json = ? WHERE plugin_id = 'com.example.timer'")
      .bind(JSON.stringify({ manifest: pendingManifest, hash: "other-hash", baseHash: "hash-1" })).run();
    const stale = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/apply-update", {
      method: "POST", body: JSON.stringify({ acceptedPermissions: [], confirmUpdate: true }),
    })));
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe("pending_stale");
    let row = await db().prepare("SELECT pending_json FROM plugin_installs WHERE plugin_id = 'com.example.timer'").first<any>();
    expect(row.pending_json).toBeNull();

    await db().prepare("UPDATE plugin_installs SET pending_json = ? WHERE plugin_id = 'com.example.timer'")
      .bind(JSON.stringify({ manifest: { id: "x" }, hash: "h" })).run();
    const corrupt = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/apply-update", {
      method: "POST", body: "{}",
    })));
    expect(corrupt.status).toBe(409);
    expect(corrupt.body.code).toBe("pending_corrupt");
    row = await db().prepare("SELECT pending_json FROM plugin_installs WHERE plugin_id = 'com.example.timer'").first<any>();
    expect(row.pending_json).toBeNull();
  });

  it("actions and pages are bound to consented permissions and live surfaces", async () => {
    await insertInstall(manifest());
    let state = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins")));
    const actionIds = state.body.actions.map((a: any) => a.id);
    expect(actionIds).toContain("com.example.timer.send");
    expect(actionIds).toContain("com.example.timer.question");
    // A contextual action executes only from its own surface.
    for (const surface of [undefined, "search", "contextMenu", "dashboard", "flashcard", "lesson", "commandPalette"]) {
      const res = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/actions/com.example.timer.question", {
        method: "POST", body: JSON.stringify({ context: surface ? { surface } : {} }),
      })));
      expect(res.status, String(surface)).toBe(404);
    }
    // Search-bound action runs from search, not from dashboard.
    const viaSearch = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/actions/com.example.timer.open", {
      method: "POST", body: JSON.stringify({ context: { surface: "search" } }),
    })));
    expect(viaSearch.status).toBe(200);
    const viaDashboard = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/actions/com.example.timer.open", {
      method: "POST", body: JSON.stringify({ context: { surface: "dashboard" } }),
    })));
    expect(viaDashboard.status).toBe(404);
    // Context-menu toggle removes the action from state and execution.
    await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/surfaces", {
      method: "PATCH", body: JSON.stringify({ contextMenu: false }),
    })));
    state = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins")));
    expect(state.body.actions.map((a: any) => a.id)).not.toContain("com.example.timer.send");
    const viaMenu = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/actions/com.example.timer.send", {
      method: "POST", body: JSON.stringify({ context: { surface: "contextMenu" } }),
    })));
    expect(viaMenu.status).toBe(404);
    // Consented permissions are the ceiling, not the manifest's claims.
    await db().prepare("UPDATE plugin_installs SET permissions_json = ? WHERE plugin_id = 'com.example.timer'")
      .bind(JSON.stringify(["ui.page"])).run();
    const noActionPerm = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/actions/com.example.timer.open", {
      method: "POST", body: "{}",
    })));
    expect(noActionPerm.status).toBe(404);
    const page = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/pages/com.example.timer.page")));
    expect(page.status).toBe(200);
    await db().prepare("UPDATE plugin_installs SET permissions_json = ? WHERE plugin_id = 'com.example.timer'")
      .bind(JSON.stringify(["ui.action"])).run();
    const noPagePerm = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/pages/com.example.timer.page")));
    expect(noPagePerm.status).toBe(404);
  });

  it("webhook creation rejects undeclared events and replay only settles failures", async () => {
    await insertInstall(manifest());
    for (const events of [["plugin.action", "content.published"], ["nope"], ["plugin.updated"], []]) {
      const res = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/webhooks", {
        method: "POST", body: JSON.stringify({ url: "https://hooks.example.com/x", events }),
      })));
      expect(res.status, JSON.stringify(events)).toBe(400);
      expect(res.body.code).toBe("invalid_events");
    }
    const created = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.timer/webhooks", {
      method: "POST", body: JSON.stringify({ url: "https://hooks.example.com/x", events: ["plugin.action"] }),
    })));
    expect(created.status).toBe(201);
    const webhookId = created.body.webhook.id;
    vi.stubGlobal("fetch", async () => new Response("ok", { status: 200 }));
    for (const [deliveryId, status] of [["d-pending", "pending"], ["d-delivered", "delivered"], ["d-dead", "dead"], ["d-failed", "failed"]] as const) {
      await db().prepare(
        `INSERT INTO plugin_deliveries (id, webhook_id, install_id, user_id, plugin_id, event, payload_json, status, attempts, next_at, created_at)
         VALUES (?, ?, 'install-1', 'student-1', 'com.example.timer', 'plugin.action', '{}', ?, 1, 0, 0)`,
      ).bind(deliveryId, webhookId, status).run();
    }
    for (const deliveryId of ["d-pending", "d-delivered"]) {
      const res = await jsonOf(await handlePluginRoutes(ctx(`/v1/plugins/com.example.timer/deliveries/${deliveryId}/replay`, {
        method: "POST", body: "{}",
      })));
      expect(res.status, deliveryId).toBe(409);
      expect(res.body.code).toBe("delivery_not_replayable");
    }
    for (const deliveryId of ["d-dead", "d-failed"]) {
      const res = await jsonOf(await handlePluginRoutes(ctx(`/v1/plugins/com.example.timer/deliveries/${deliveryId}/replay`, {
        method: "POST", body: "{}",
      })));
      expect(res.status, deliveryId).toBe(200);
      expect(res.body.delivered).toBe(true);
    }
  });

  it("scoped webhook emit is not starved by a hundred other webhooks", async () => {
    const other: any = manifest({ id: "com.example.other" });
    await insertInstall(other, { installId: "install-other" });
    await insertInstall(manifest(), { installId: "install-1" });
    const statements = [];
    for (let i = 0; i < 105; i += 1) {
      statements.push(db().prepare(
        `INSERT INTO plugin_webhooks (id, install_id, user_id, plugin_id, url, events_json, secret_enc, enabled, failures, created_at, updated_at)
         VALUES (?, 'install-other', 'student-1', 'com.example.other', 'https://hooks.example.com/x', '["plugin.action"]', 'enc', 1, 0, ?, 0)`,
      ).bind(`hook-other-${i}`, i));
    }
    statements.push(db().prepare(
      `INSERT INTO plugin_webhooks (id, install_id, user_id, plugin_id, url, events_json, secret_enc, enabled, failures, created_at, updated_at)
       VALUES ('hook-target', 'install-1', 'student-1', 'com.example.timer', 'https://hooks.example.com/x', '["plugin.action"]', 'enc', 1, 0, 999, 0)`,
    ));
    for (let i = 0; i < statements.length; i += 50) await db().batch(statements.slice(i, i + 50));
    const queued = await emitPluginEvent(ctx("/v1/plugins").env, "student-1", "plugin.action", {}, undefined,
      { onlyPluginId: "com.example.timer" });
    expect(queued).toBe(1);
  });

  it("progress writes dedupe, accumulate, scope strictly and undo without clobbering", async () => {
    const local: any = manifest({ id: "com.example.progress" });
    local.permissions = ["ui.action", "progress.read", "progress.write"];
    local.networkDomains = [];
    local.contributes = { actions: [], pages: [], exporters: [], settings: [], webhookEvents: [] };
    await insertInstall(local, { sourceId: "local" });
    const write = async (ops: any[]) => jsonOf(await handlePluginRoutes(ctx(
      "/v1/plugins/com.example.progress/progress/write",
      { method: "POST", body: JSON.stringify({ confirm: true, ops }) },
    )));
    const deduped = await write([
      { op: "setFlagged", uid: "cardio-ecg", qid: "q1", value: true },
      { op: "setFlagged", uid: "cardio-ecg", qid: "q1", value: true },
      { op: "recordReview", uid: "cardio-ecg", qid: "q1" },
    ]);
    expect(deduped.status).toBe(200);
    expect(deduped.body.written).toBe(2);
    let read = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.progress/progress")));
    expect(read.body.summary.flagged).toBe(1);

    // A null session scope reads only unscoped records, never scoped ones.
    const unscopedCtx = ctx("/v1/plugins/com.example.progress/progress");
    unscopedCtx.cohortId = null;
    read = await jsonOf(await handlePluginRoutes(unscopedCtx));
    expect(read.body.summary.attempted).toBe(0);

    // Newer progress from elsewhere is not clobbered by undo.
    const other: any = manifest({ id: "com.example.progress2" });
    other.permissions = ["ui.action", "progress.read", "progress.write"];
    other.networkDomains = [];
    other.contributes = { actions: [], pages: [], exporters: [], settings: [], webhookEvents: [] };
    await insertInstall(other, { sourceId: "local", installId: "install-2" });
    const unflag = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.progress2/progress/write", {
      method: "POST",
      body: JSON.stringify({ confirm: true, ops: [{ op: "setFlagged", uid: "cardio-ecg", qid: "q1", value: false }] }),
    })));
    expect(unflag.status).toBe(200);
    const undo = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.progress/progress/undo", {
      method: "POST", body: "{}",
    })));
    expect(undo.status).toBe(200);
    expect(undo.body.restored).toBe(0);
    expect(undo.body.skipped).toBe(1);
    read = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.progress/progress")));
    expect(read.body.summary.flagged).toBe(0);

    // A corrupt snapshot errors instead of reporting a successful no-op.
    await db().prepare(
      "INSERT INTO plugin_progress_writes (id, install_id, user_id, plugin_id, previous_json, created_at) VALUES ('snap-bad', 'install-1', 'student-1', 'com.example.progress', 'not json', ?)",
    ).bind(Date.now() + 60_000).run();
    const corruptUndo = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.progress/progress/undo", {
      method: "POST", body: "{}",
    })));
    expect(corruptUndo.status).toBe(409);
    expect(corruptUndo.body.code).toBe("progress_undo_corrupt");
  });

  it("remote install needs progress-write consent and reinstall needs update consent", async () => {
    const remote: any = manifest({ id: "com.example.remote", version: "1.0.0" });
    remote.permissions = ["ui.action", "progress.write"];
    remote.networkDomains = [];
    remote.contributes = { actions: [], pages: [], exporters: [], settings: [], webhookEvents: [] };
    const sha256 = async (text: string) => {
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
      return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    };
    const indexUrl = "https://raw.githubusercontent.com/a/remote/main/index.json";
    const manifestUrl = "https://raw.githubusercontent.com/a/remote/main/manifest.json";
    let current = remote;
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url) === indexUrl) {
        const body = JSON.stringify({
          version: 1,
          plugins: [{ id: current.id, version: current.version, manifestUrl, sha256: await sha256(JSON.stringify(current)) }],
        });
        return new Response(body, { headers: { "content-type": "application/json" } });
      }
      if (String(url) === manifestUrl) {
        return new Response(JSON.stringify(current), { headers: { "content-type": "application/json" } });
      }
      return new Response("not found", { status: 404 });
    });
    const added = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/sources", {
      method: "POST", body: JSON.stringify({ url: indexUrl }),
    })));
    expect(added.status).toBe(201);
    const sourceId = added.body.source.id;
    const entry = added.body.plugins[0];
    const noConfirm = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/install", {
      method: "POST",
      body: JSON.stringify({
        sourceId, pluginId: remote.id, manifestHash: entry.manifestHash,
        acceptedPermissions: remote.permissions,
      }),
    })));
    expect(noConfirm.status).toBe(400);
    expect(noConfirm.body.code).toBe("progress_write_confirmation_required");
    const installed = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/install", {
      method: "POST",
      body: JSON.stringify({
        sourceId, pluginId: remote.id, manifestHash: entry.manifestHash,
        acceptedPermissions: remote.permissions, confirmProgressWrite: true,
      }),
    })));
    expect(installed.status).toBe(201);

    // Same-source reinstall of a downgrade is an update, not a quiet path.
    current = { ...remote, version: "0.9.0" };
    __clearPluginCatalogCacheForTests();
    const preview = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/preview", {
      method: "POST", body: JSON.stringify({ sourceId, pluginId: remote.id }),
    })));
    expect(preview.body.updateReasons).toContain("downgrade");
    expect(preview.body.requiresProgressWriteConfirm).toBe(false);
    const downgrade = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/install", {
      method: "POST",
      body: JSON.stringify({
        sourceId, pluginId: remote.id, manifestHash: preview.body.manifestHash,
        acceptedPermissions: remote.permissions,
      }),
    })));
    expect(downgrade.status).toBe(400);
    expect(downgrade.body.code).toBe("confirm_update_required");
    const confirmed = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/install", {
      method: "POST",
      body: JSON.stringify({
        sourceId, pluginId: remote.id, manifestHash: preview.body.manifestHash,
        acceptedPermissions: remote.permissions, confirmUpdate: true,
      }),
    })));
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.install.version).toBe("0.9.0");
  });

  it("reinstalling the identical official plugin needs no update confirmation", async () => {
    const preview = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/preview", {
      method: "POST", body: JSON.stringify({ sourceId: "official", pluginId: "osler.pomodoro" }),
    })));
    const install = async () => jsonOf(await handlePluginRoutes(ctx("/v1/plugins/install", {
      method: "POST",
      body: JSON.stringify({
        sourceId: "official", pluginId: "osler.pomodoro",
        manifestHash: preview.body.manifestHash,
        acceptedPermissions: preview.body.manifest.permissions,
      }),
    })));
    expect((await install()).status).toBe(201);
    const again = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/preview", {
      method: "POST", body: JSON.stringify({ sourceId: "official", pluginId: "osler.pomodoro" }),
    })));
    expect(again.body.updateReasons).toEqual([]);
    expect((await install()).status).toBe(200);
  });

  it("source cap holds under concurrent adds", async () => {
    await jsonOf(await handlePluginRoutes(ctx("/v1/plugins")));
    for (let i = 0; i < 19; i += 1) {
      await db().prepare(
        "INSERT INTO plugin_sources (id, user_id, url, name, created_at, updated_at) VALUES (?, 'student-1', ?, 'a/b', 0, 0)",
      ).bind(`src-${i}`, `https://raw.githubusercontent.com/a/b${i}/main/index.json`).run();
    }
    const m: any = manifest({ id: "com.example.race" });
    m.permissions = ["ui.action"];
    m.networkDomains = [];
    m.contributes = { actions: [], pages: [], exporters: [], settings: [], webhookEvents: [] };
    const manifestUrl = "https://raw.githubusercontent.com/a/race/main/manifest.json";
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(m)));
    const sha = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url) === manifestUrl) return new Response(JSON.stringify(m));
      return new Response(JSON.stringify({
        version: 1, plugins: [{ id: m.id, version: "1.0.0", manifestUrl, sha256: sha }],
      }));
    });
    const results = await Promise.all(["one", "two"].map(async (name) => jsonOf(await handlePluginRoutes(ctx(
      "/v1/plugins/sources",
      { method: "POST", body: JSON.stringify({ url: `https://raw.githubusercontent.com/a/${name}/main/index.json` }) },
    )))));
    expect(results.map((r) => r.status).sort()).toEqual([201, 429]);
    const count = await db().prepare("SELECT COUNT(*) AS n FROM plugin_sources WHERE user_id = 'student-1'").first<any>();
    expect(count.n).toBe(20);
  });

  it("source catalog fetch stops at the total byte budget", async () => {
    const sha256 = async (text: string) => {
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
      return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    };
    const bodies = new Map<string, string>();
    const entries = [];
    for (let i = 0; i < 25; i += 1) {
      const m: any = manifest({ id: `com.example.padded${i}` });
      m.permissions = ["ui.action"];
      m.networkDomains = [];
      m.contributes = { actions: [], pages: [], exporters: [], settings: [], webhookEvents: [] };
      m.pad = "x".repeat(200 * 1024);
      const url = `https://raw.githubusercontent.com/a/padded/main/m${i}.json`;
      bodies.set(url, JSON.stringify(m));
      entries.push({ id: m.id, version: "1.0.0", manifestUrl: url, sha256: await sha256(bodies.get(url)!) });
    }
    const indexUrl = "https://raw.githubusercontent.com/a/padded/main/index.json";
    bodies.set(indexUrl, JSON.stringify({ version: 1, plugins: entries }));
    vi.stubGlobal("fetch", async (url: string) => {
      const body = bodies.get(String(url));
      return body
        ? new Response(body, { headers: { "content-type": "application/json" } })
        : new Response("not found", { status: 404 });
    });
    const added = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/sources", {
      method: "POST", body: JSON.stringify({ url: indexUrl }),
    })));
    expect(added.status).toBe(201);
    expect(added.body.plugins.length).toBeLessThan(25);
    expect(added.body.catalogErrors.join(" ")).toContain("byte budget");
  });

  it("default-installed official plugins appear enabled and stay disabled once turned off", async () => {
    const state = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins")));
    for (const pluginId of ["osler.urworld", "osler.study-tracker"]) {
      const install = state.body.installs.find((i: any) => i.pluginId === pluginId);
      expect(install?.effectiveEnabled).toBe(true);
    }
    await handlePluginRoutes(ctx("/v1/plugins/osler.urworld", { method: "PATCH", body: JSON.stringify({ enabled: false }) }));
    // Legacy separate NBME install (pre-merge): reading state deletes it,
    // and the one merged UrWorld plugin keeps its own disabled state.
    await db().prepare(
      `INSERT INTO plugin_installs (id, user_id, plugin_id, source_id, source_url, version, manifest_json, manifest_hash, permissions_json, settings_json, enabled, pending_json, installed_at, updated_at)
       VALUES ('legacy-nbme', 'student-1', 'osler.nbme', 'official', 'osler://official-plugins', '1.0.0', '{}', 'x', '[]', '{}', 1, NULL, 0, 0)`,
    ).run();
    const again = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins")));
    expect(again.body.installs.find((i: any) => i.pluginId === "osler.urworld").effectiveEnabled).toBe(false);
    expect(again.body.installs.some((i: any) => i.pluginId === "osler.nbme")).toBe(false);
  });
});

describe("contextual action surfaces", () => {
  const L = (en: string, ar: string) => ({ en, ar });
  function contextualManifest(version = "1.0.0") {
    return {
      id: "com.example.contextual", version, apiVersion: 1,
      name: L("Contextual", "سياقي"), description: L("Contextual actions", "أكشنز سياقية"),
      author: "Example", license: "MIT", trust: "community",
      permissions: ["ui.page", "ui.action", "ui.questionActions", "ui.flashcardActions",
        "ui.lessonToolbar", "ui.commandPalette", "ui.notesActions", "ui.videoToolbar", "ui.planActions", "progress.write", "webhooks.send", "network.declared"],
      networkDomains: ["example.com"],
      offline: { mode: "online-only" }, storageQuotaBytes: 0,
      contributes: {
        actions: [
          { id: "com.example.contextual.question", slot: "question.actions", label: L("Send question", "ابعت السؤال"), kind: "webhook", target: "plugin.action" },
          { id: "com.example.contextual.flag", slot: "question.actions", label: L("Flag", "علّم"), kind: "progress", target: "flag" },
          { id: "com.example.contextual.flashcard", slot: "flashcard.actions", label: L("Open", "افتح"), kind: "page", target: "com.example.contextual.page" },
          { id: "com.example.contextual.article", slot: "lesson.toolbar", label: L("Send article", "ابعت المقال"), kind: "webhook", target: "plugin.action" },
          { id: "com.example.contextual.command", slot: "command.palette", label: L("Open", "افتح"), kind: "page", target: "com.example.contextual.page" },
          { id: "com.example.contextual.note", slot: "notes.actions", label: L("Send note", "ابعت الملاحظة"), kind: "webhook", target: "plugin.action" },
          { id: "com.example.contextual.video", slot: "video.toolbar", label: L("Open from video", "افتح من الفيديو"), kind: "page", target: "com.example.contextual.page" },
          { id: "com.example.contextual.plan", slot: "plan.actions", label: L("Send plan tap", "ابعت ضغطة الخطة"), kind: "webhook", target: "plugin.action" },
        ],
        pages: [{ id: "com.example.contextual.page", path: "home", label: L("Home", "الرئيسية"), blocks: [{ type: "text", body: L("Hi", "أهلًا") }] }],
        exporters: [], settings: [], webhookEvents: ["plugin.action"],
        searchItems: [], dashboardCards: [], quizThemes: [],
      },
    };
  }
  async function installContextual(manifest: any = contextualManifest(), extra: any = {}) {
    const preview = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/local/preview", {
      method: "POST", body: JSON.stringify({ fileName: "contextual.zip", manifest }),
    })));
    expect(preview.status).toBe(200);
    const installed = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/local/install", {
      method: "POST",
      body: JSON.stringify({
        fileName: "contextual.zip", manifest,
        manifestHash: preview.body.manifestHash,
        acceptedPermissions: preview.body.manifest.permissions,
        confirmProgressWrite: true, ...extra,
      }),
    })));
    expect(installed.status).toBe(201);
    return preview.body;
  }
  const runAction = async (actionId: string, context: any, confirm = false) =>
    jsonOf(await handlePluginRoutes(ctx(`/v1/plugins/com.example.contextual/actions/${actionId}`, {
      method: "POST", body: JSON.stringify({ confirm, context }),
    })));

  it("validator requires each slot's own permission and caps/kinds per slot", () => {
    expect(validatePluginManifest(contextualManifest()).ok).toBe(true);
    for (const permission of ["ui.questionActions", "ui.flashcardActions", "ui.lessonToolbar", "ui.commandPalette", "ui.notesActions", "ui.videoToolbar", "ui.planActions"]) {
      const m: any = contextualManifest();
      m.permissions = m.permissions.filter((p: string) => p !== permission);
      const verdict = validatePluginManifest(m);
      expect(verdict.ok, permission).toBe(false);
      if (!verdict.ok) expect(verdict.errors.join(" ")).toContain(permission);
    }
    // A stored manifest from before these surfaces went live may name
    // a slot without its permission: valid on the legacy read path,
    // refused for a new install (and never advertised/executable).
    const legacy: any = contextualManifest();
    legacy.permissions = legacy.permissions.filter((p: string) => p !== "ui.questionActions");
    expect(validatePluginManifest(legacy).ok).toBe(false);
    expect(validatePluginManifest(legacy, { allowDeclaredOnly: true }).ok).toBe(true);
    const crowded: any = contextualManifest();
    for (let i = 0; i < 3; i += 1) {
      crowded.contributes.actions.push({
        id: `com.example.contextual.extra-${i}`, slot: "command.palette",
        label: L("Extra", "زيادة"), kind: "page", target: "com.example.contextual.page",
      });
    }
    expect(validatePluginManifest(crowded).ok).toBe(false);
    const progressOnCard: any = contextualManifest();
    progressOnCard.contributes.actions.push({
      id: "com.example.contextual.card-flag", slot: "flashcard.actions",
      label: L("Flag", "علّم"), kind: "progress", target: "flag",
    });
    expect(validatePluginManifest(progressOnCard).ok).toBe(false);
    const progressOnNote: any = contextualManifest();
    progressOnNote.contributes.actions.push({
      id: "com.example.contextual.note-flag", slot: "notes.actions",
      label: L("Flag", "علّم"), kind: "progress", target: "flag",
    });
    expect(validatePluginManifest(progressOnNote).ok).toBe(false);
    const exportOnArticle: any = contextualManifest();
    exportOnArticle.permissions.push("export.anki");
    exportOnArticle.contributes.actions.push({
      id: "com.example.contextual.article-export", slot: "lesson.toolbar",
      label: L("Export", "صدّر"), kind: "anki-export",
    });
    expect(validatePluginManifest(exportOnArticle).ok).toBe(false);
    exportOnArticle.contributes.actions.at(-1).slot = "notes.actions";
    expect(validatePluginManifest(exportOnArticle).ok).toBe(false);
    exportOnArticle.contributes.actions.at(-1).slot = "video.toolbar";
    expect(validatePluginManifest(exportOnArticle).ok).toBe(false);
    exportOnArticle.contributes.actions.at(-1).slot = "plan.actions";
    expect(validatePluginManifest(exportOnArticle).ok).toBe(false);
    const progressOnPlan: any = contextualManifest();
    progressOnPlan.contributes.actions.push({
      id: "com.example.contextual.plan-flag", slot: "plan.actions",
      label: L("Flag", "علّم"), kind: "progress", target: "flag",
    });
    expect(validatePluginManifest(progressOnPlan).ok).toBe(false);
    const crowdedPlan: any = contextualManifest();
    for (let i = 0; i < 3; i += 1) {
      crowdedPlan.contributes.actions.push({
        id: `com.example.contextual.plan-extra-${i}`, slot: "plan.actions",
        label: L("Extra", "زيادة"), kind: "page", target: "com.example.contextual.page",
      });
    }
    expect(validatePluginManifest(crowdedPlan).ok).toBe(false);
  });

  it("advertises and dispatches each surface bound to slot, permission and toggle", async () => {
    await installContextual();
    const state = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins")));
    const ids = state.body.actions.map((a: any) => a.id);
    for (const id of ["question", "flag", "flashcard", "article", "command", "note", "video", "plan"]) {
      expect(ids).toContain(`com.example.contextual.${id}`);
    }
    expect((await runAction("com.example.contextual.flashcard", { surface: "flashcard", cardId: "c1", packUid: "deck-1" })).status).toBe(200);
    expect((await runAction("com.example.contextual.command", { surface: "commandPalette" })).status).toBe(200);
    expect((await runAction("com.example.contextual.note", { surface: "notes", noteId: "note-1" })).status).toBe(200);
    // A notes action runs from no other surface, settings included.
    for (const surface of ["lesson", "settings", "search", "contextMenu", undefined]) {
      const res = await runAction("com.example.contextual.note", surface ? { surface, noteId: "note-1" } : { noteId: "note-1" });
      expect(res.status, String(surface)).toBe(404);
    }
    // Toggle off hides it from state and dispatch; back on restores it.
    await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.contextual/surfaces", {
      method: "PATCH", body: JSON.stringify({ notesActions: false }),
    })));
    const notesOff = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins")));
    expect(notesOff.body.actions.map((a: any) => a.id)).not.toContain("com.example.contextual.note");
    expect((await runAction("com.example.contextual.note", { surface: "notes", noteId: "note-1" })).status).toBe(404);
    await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.contextual/surfaces", {
      method: "PATCH", body: JSON.stringify({ notesActions: true }),
    })));
    expect((await runAction("com.example.contextual.note", { surface: "notes", noteId: "note-1" })).status).toBe(200);
    expect((await runAction("com.example.contextual.video", { surface: "video", videoRef: "ecg-1", packUid: "cardio" })).status).toBe(200);
    for (const surface of ["lesson", "notes", "settings", "search", "contextMenu", undefined]) {
      const res = await runAction("com.example.contextual.video", surface ? { surface, videoRef: "ecg-1" } : { videoRef: "ecg-1" });
      expect(res.status, String(surface)).toBe(404);
    }
    await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.contextual/surfaces", {
      method: "PATCH", body: JSON.stringify({ videoToolbar: false }),
    })));
    const videoOff = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins")));
    expect(videoOff.body.actions.map((a: any) => a.id)).not.toContain("com.example.contextual.video");
    expect((await runAction("com.example.contextual.video", { surface: "video", videoRef: "ecg-1" })).status).toBe(404);
    await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.contextual/surfaces", {
      method: "PATCH", body: JSON.stringify({ videoToolbar: true }),
    })));
    expect((await runAction("com.example.contextual.plan", { surface: "plan" })).status).toBe(200);
    for (const surface of ["video", "notes", "settings", "search", "contextMenu", undefined]) {
      const res = await runAction("com.example.contextual.plan", surface ? { surface } : {});
      expect(res.status, String(surface)).toBe(404);
    }
    await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.contextual/surfaces", {
      method: "PATCH", body: JSON.stringify({ planActions: false }),
    })));
    const planOff = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins")));
    expect(planOff.body.actions.map((a: any) => a.id)).not.toContain("com.example.contextual.plan");
    expect((await runAction("com.example.contextual.plan", { surface: "plan" })).status).toBe(404);
    await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.contextual/surfaces", {
      method: "PATCH", body: JSON.stringify({ planActions: true }),
    })));
    expect((await runAction("com.example.contextual.plan", { surface: "plan" })).status).toBe(200);
    // Wrong surface, settings card and search never run a contextual action.
    for (const surface of ["lesson", "settings", "search", "contextMenu", undefined]) {
      const res = await runAction("com.example.contextual.flashcard", surface ? { surface } : {});
      expect(res.status, String(surface)).toBe(404);
    }
    // Toggle off hides it from state and dispatch; back on restores it.
    await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.contextual/surfaces", {
      method: "PATCH", body: JSON.stringify({ flashcardActions: false }),
    })));
    const off = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins")));
    expect(off.body.actions.map((a: any) => a.id)).not.toContain("com.example.contextual.flashcard");
    expect((await runAction("com.example.contextual.flashcard", { surface: "flashcard" })).status).toBe(404);
    await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.contextual/surfaces", {
      method: "PATCH", body: JSON.stringify({ flashcardActions: true }),
    })));
    expect((await runAction("com.example.contextual.flashcard", { surface: "flashcard" })).status).toBe(200);
    // Consented permissions are the ceiling, not the manifest's claims.
    const row = await db().prepare("SELECT permissions_json FROM plugin_installs WHERE plugin_id = 'com.example.contextual'").first<any>();
    const consented = JSON.parse(row.permissions_json).filter((p: string) => p !== "ui.lessonToolbar");
    await db().prepare("UPDATE plugin_installs SET permissions_json = ? WHERE plugin_id = 'com.example.contextual'")
      .bind(JSON.stringify(consented)).run();
    expect((await runAction("com.example.contextual.article", { surface: "lesson", articleRef: "cardio%2Fecg.md" })).status).toBe(404);
  });

  it("event context carries only the invoking surface's identifiers", async () => {
    await installContextual();
    const hook = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.contextual/webhooks", {
      method: "POST",
      body: JSON.stringify({ url: "https://hooks.example.com/x", events: ["plugin.action"] }),
    })));
    expect(hook.status).toBe(201);
    const sent = await runAction("com.example.contextual.question", {
      surface: "question", questionRef: "q7", packUid: "cardio-ecg",
      cardId: "c9", articleRef: "secret.md", cohortId: "other-cohort", semesterId: "s9",
      selection: "protected text",
    });
    expect(sent.status).toBe(200);
    const deliveries = await db().prepare(
      "SELECT payload_json FROM plugin_deliveries WHERE plugin_id = 'com.example.contextual'",
    ).all<any>();
    const payloads = (deliveries.results as any[]).map((r) => JSON.parse(r.payload_json));
    const actionPayload = payloads.find((p) => p.actionId === "com.example.contextual.question");
    expect(actionPayload).toMatchObject({ questionRef: "q7", packUid: "cardio-ecg" });
    expect(actionPayload.cardId).toBeUndefined();
    expect(actionPayload.articleRef).toBeUndefined();
    expect(actionPayload.cohortId).toBeUndefined();
    expect(actionPayload.semesterId).toBeUndefined();
    expect(actionPayload.selection).toBeUndefined();
    // Notes context is the note id alone: title/body/selection and
    // other surfaces' ids a crafted call adds never ride along.
    const noteSent = await runAction("com.example.contextual.note", {
      surface: "notes", noteId: "note-9", title: "Secret title",
      body: "Secret body", selection: "protected text",
      questionRef: "q7", packUid: "cardio-ecg", cohortId: "other-cohort",
    });
    expect(noteSent.status).toBe(200);
    const after = await db().prepare(
      "SELECT payload_json FROM plugin_deliveries WHERE plugin_id = 'com.example.contextual'",
    ).all<any>();
    const notePayload = (after.results as any[])
      .map((r) => JSON.parse(r.payload_json))
      .find((p) => p.actionId === "com.example.contextual.note");
    expect(notePayload).toMatchObject({ noteId: "note-9" });
    for (const key of ["title", "body", "selection", "questionRef", "packUid", "cohortId"]) {
      expect(notePayload[key], key).toBeUndefined();
    }
    // Video context is authored ids alone: title/stream/source and
    // other surfaces' ids never ride along. Page-kind actions emit
    // via waitUntil, so poll briefly for the delivery row.
    const videoSent = await runAction("com.example.contextual.video", {
      surface: "video", videoRef: "ecg-1", packUid: "cardio",
      title: "Secret title", streamUrl: "https://signed.example/x",
      sourceId: "upstream-1", noteId: "note-9", cohortId: "other-cohort",
      selection: "protected text",
    });
    expect(videoSent.status).toBe(200);
    let videoPayload: any;
    for (let attempt = 0; attempt < 100 && !videoPayload; attempt += 1) {
      const rows = await db().prepare(
        "SELECT payload_json FROM plugin_deliveries WHERE plugin_id = 'com.example.contextual'",
      ).all<any>();
      videoPayload = (rows.results as any[])
        .map((r) => JSON.parse(r.payload_json))
        .find((p) => p.actionId === "com.example.contextual.video");
      if (!videoPayload) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(videoPayload).toMatchObject({ videoRef: "ecg-1", packUid: "cardio" });
    for (const key of ["title", "streamUrl", "sourceId", "noteId", "cohortId", "selection"]) {
      expect(videoPayload[key], key).toBeUndefined();
    }
    // Plan context is empty by design: counts, weak topics, exam
    // pressure and any other surface's ids a crafted call adds never ride.
    const planSent = await runAction("com.example.contextual.plan", {
      surface: "plan", due: 12, weak: 3, fresh: 5, weakTopics: ["Cardio"],
      examTitle: "Final", daysToExam: 4, pressure: "high",
      questionRef: "q7", packUid: "cardio-ecg", noteId: "note-9",
      cohortId: "other-cohort", selection: "protected text",
    });
    expect(planSent.status).toBe(200);
    const planRows = await db().prepare(
      "SELECT payload_json FROM plugin_deliveries WHERE plugin_id = 'com.example.contextual'",
    ).all<any>();
    const planPayload = (planRows.results as any[])
      .map((r) => JSON.parse(r.payload_json))
      .find((p) => p.actionId === "com.example.contextual.plan");
    expect(planPayload).toBeTruthy();
    for (const key of ["due", "weak", "fresh", "weakTopics", "examTitle", "daysToExam",
      "pressure", "questionRef", "packUid", "noteId", "cohortId", "selection"]) {
      expect(planPayload[key], key).toBeUndefined();
    }
  });

  it("question progress action confirms, needs context, and writes the flag", async () => {
    await installContextual();
    const unconfirmed = await runAction("com.example.contextual.flag",
      { surface: "question", packUid: "cardio-ecg", questionRef: "q3" });
    expect(unconfirmed.status).toBe(400);
    expect(unconfirmed.body.code).toBe("confirm_required");
    const noCtx = await runAction("com.example.contextual.flag", { surface: "question" }, true);
    expect(noCtx.status).toBe(400);
    const ok = await runAction("com.example.contextual.flag",
      { surface: "question", packUid: "cardio-ecg", questionRef: "q3" }, true);
    expect(ok.status).toBe(200);
    expect(ok.body.written).toBe(1);
  });

  it("adding a contextual permission in an update parks for re-consent", async () => {
    const before: any = contextualManifest();
    before.permissions = before.permissions.filter((p: string) => p !== "ui.commandPalette");
    before.contributes.actions = before.contributes.actions.filter((a: any) => a.slot !== "command.palette");
    await installContextual(before);
    const preview = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/local/preview", {
      method: "POST",
      body: JSON.stringify({ fileName: "contextual.zip", manifest: contextualManifest("1.1.0") }),
    })));
    expect(preview.status).toBe(200);
    expect(preview.body.addedPermissions).toContain("ui.commandPalette");
    expect(preview.body.updateReasons.length).toBeGreaterThan(0);
  });

  it("the official drawing widget needs no ui.notesActions consent", () => {
    const drawing = OFFICIAL_PLUGINS.find((m) => m.contributes.actions.some(
      (a) => a.slot === "notes.actions" && a.kind === "widget"));
    expect(drawing).toBeTruthy();
    expect(drawing!.permissions).not.toContain("ui.notesActions");
    expect(drawing!.permissions).toContain("ui.action");
    // Valid as shipped: existing installs neither park nor re-consent.
    expect(validatePluginManifest(drawing).ok).toBe(true);
    expect(validatePluginManifest(drawing, { allowDeclaredOnly: true }).ok).toBe(true);
  });

  it("an official plugin ships a command-palette action with its permission", () => {
    const official = OFFICIAL_PLUGINS.find((m) =>
      m.contributes.actions.some((a) => a.slot === "command.palette"));
    expect(official).toBeTruthy();
    expect(official!.permissions).toContain("ui.commandPalette");
    expect(validatePluginManifest(official).ok).toBe(true);
  });
});
