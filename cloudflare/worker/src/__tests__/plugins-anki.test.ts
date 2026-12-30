import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { handleAnkiRoutes, ankiDay, nextAnkiReset, renderAnkiField } from "../anki";
import { handlePluginRoutes, processPluginDeliveries, __resetPluginSchemaForTests } from "../plugins";
import {
  DEFAULT_PLUGIN_SETTINGS,
  OFFICIAL_PLUGINS,
  effectiveAnkiLimits,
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
    expect(other.body.installs).toEqual([]);
    const unconfirmed = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/osler.anki", {
      method: "DELETE", body: JSON.stringify({}),
    })));
    expect(unconfirmed.status).toBe(400);
    const removed = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/osler.anki", {
      method: "DELETE", body: JSON.stringify({ confirmDeleteData: true }),
    })));
    expect(removed.status).toBe(200);
    const after = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins")));
    expect(after.body.installs).toEqual([]);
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
    expect(preview.body.refusal).toContain("per-batch limit");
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

  it("webhook secret is shown once, list redacts it, test queues a delivery", async () => {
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

  it("disabling a plugin stops queued webhook deliveries", async () => {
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
    const offStep = baseManifest() as any;
    offStep.contributes.settings = [{ key: "minutes", type: "number", label: { en: "M", ar: "د" }, default: 27, min: 5, max: 180, step: 5 }];
    expect(validatePluginManifest(offStep).ok).toBe(false); // default off the declared step
    expect(validatePluginManifest(baseManifest()).ok).toBe(true);
  });

  it("update reasons park security diffs and downgrades, not description edits", async () => {
    const { pluginUpdateReasons, comparePluginVersions } = await import("../plugin-platform");
    const before = (validatePluginManifest(baseManifest()) as any).manifest;
    const descOnly = structuredClone(before);
    descOnly.version = "1.0.1"; descOnly.description = { en: "New", ar: "جديد" };
    expect(pluginUpdateReasons(before, descOnly, "a", "b")).toEqual([]);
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

  it("data KV quota, settings save and webhook action queue scoped delivery", async () => {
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
    await db().prepare("INSERT INTO plugin_sources (id, user_id, url, name, created_at, updated_at) VALUES ('source-1', 'student-1', 'https://raw.githubusercontent.com/a/b/main/index.json', 'a/b', 0, 0)").run();
    const removed = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/sources/source-1", { method: "DELETE" })));
    expect(removed.status).toBe(200);
    expect(removed.body.disabledInstalls).toBe(1);
    const state = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins")));
    expect(state.body.installs[0].enabled).toBe(false);
    expect(state.body.installs[0].effectiveEnabled).toBe(false);
  });

  it("delivery fails closed when the webhook secret cannot be decrypted", async () => {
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

  it("webhook cap holds under concurrent creates; sources are capped per student", async () => {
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

  it("settled Anki reservations older than 30 days are pruned", async () => {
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

  it("daily Anki counters older than 40 days are pruned by the sweep", async () => {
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
    expect(list.body.searchItems).toHaveLength(1);
    expect(list.body.dashboardCards).toHaveLength(1);
    expect(list.body.navigationPages).toHaveLength(1);
    expect(list.body.quizThemes).toHaveLength(1);
    const off = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.local/surfaces", {
      method: "PATCH", body: JSON.stringify({ search: false, dashboard: false }),
    })));
    expect(off.status).toBe(200);
    list = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins")));
    expect(list.body.searchItems).toHaveLength(0);
    expect(list.body.dashboardCards).toHaveLength(0);
    expect(list.body.navigationPages).toHaveLength(1);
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
      method: "POST", body: JSON.stringify({ context: { surface: "contextMenu" } }),
    })));
    expect(noCtx.status).toBe(400);
    const ok = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.local/actions/com.example.local.flag", {
      method: "POST",
      body: JSON.stringify({ context: { surface: "contextMenu", packUid: "cardio-ecg", questionRef: "q2" } }),
    })));
    expect(ok.status).toBe(200);
    const read = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.local/progress")));
    expect(read.body.summary.flagged).toBe(1);
    // Wrong surface refuses.
    const wrong = await jsonOf(await handlePluginRoutes(ctx("/v1/plugins/com.example.local/actions/com.example.local.flag", {
      method: "POST",
      body: JSON.stringify({ context: { surface: "search", packUid: "cardio-ecg", questionRef: "q2" } }),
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
