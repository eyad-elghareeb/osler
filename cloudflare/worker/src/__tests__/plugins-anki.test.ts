import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { handleAnkiRoutes, ankiDay, nextAnkiReset, renderAnkiField } from "../anki";
import { handlePluginRoutes, __resetPluginSchemaForTests } from "../plugins";
import {
  DEFAULT_PLUGIN_SETTINGS,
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
    "progress_documents", "question_banks", "bank_test",
  ]) {
    await db().prepare(`DROP TABLE IF EXISTS ${table}`).run();
  }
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
