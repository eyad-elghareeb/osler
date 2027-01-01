import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { APKG_EXPIRY_MS, buildApkgExport, cleanupExpiredApkgExports } from "../apkg/builder";
import { buildApkg } from "../apkg/collection";
import { crc32 } from "../apkg/zip-writer";
import { invalidateWorkerPlan } from "../worker-plan";

// The .apkg builder end to end on real D1/R2 (miniflare): queue row in,
// Anki package out, with the owner-approved limits (5,000 cards, 50MB media,
// seven-day expiry) enforced as named failures, never silent truncation.

const db = () => (env as any).DB as D1Database;
const bucket = () => (env as any).CONTENT as R2Bucket;
const NOW = 1_798_128_000_000;

async function seedContent(itemCount = 3) {
  const manifest = {
    type: "flashcard",
    items: [{
      uid: "flashcard-cardio",
      title: "Cardiology",
      path: "cardio/",
      files: [],
      items: [{
        uid: "flashcard-cardio-ecg",
        title: "ECG Basics",
        path: "cardio/ecg/",
        files: ["cards.json", "more.json"],
        images: ["trace.png"],
        items: [],
        itemCount,
        tags: ["ecg"],
      }],
    }],
  };
  const pack = {
    cards: [
      { id: "c1", front: "What does **STEMI** stand for?", back: "ST-elevation MI", image: { src: "trace.png", alt: "ECG" }, tags: ["mi"] },
      { id: "c2", type: "cloze", text: "First-line is {{c1::primary PCI}} within {{c2::90 minutes}}.", extra: "Door to balloon." },
      { id: "c3", front: "Future card", back: "Not due yet" },
      { id: "c4", front: "Reset card", back: "Tombstoned = new again" },
    ],
  };
  await bucket().put("tenants/default/content-manifests/flashcard/manifest.json", JSON.stringify(manifest));
  await bucket().put("tenants/default/content-files/flashcard/cardio/ecg/cards.json", JSON.stringify(pack));
  // A leaf may split cards across JSON files; legacy image shapes ride along.
  await bucket().put("tenants/default/content-files/flashcard/cardio/ecg/more.json", JSON.stringify({
    cards: [{ id: "c5", front: "Split-file card", back: 'Inline <img src="trace.png"> image', backImage: ["trace.png"] }],
  }));
  // Bare filenames resolve against the pack's images/ folder.
  await bucket().put("tenants/default/content-files/flashcard/cardio/ecg/images/trace.png", new Uint8Array([137, 80, 78, 71]));
}

async function queueExport(id: string, scope: string, scopeRef: string | null, includeMedia = 1) {
  await db().prepare(
    `INSERT INTO apkg_exports (id, user_id, cohort_id, semester_id, scope, scope_ref, status, created_at, include_media)
     VALUES (?, 'student-1', 'default', NULL, ?, ?, 'queued', ?, ?)`,
  ).bind(id, scope, scopeRef, NOW, includeMedia).run();
}

async function exportRow(id: string) {
  return db().prepare("SELECT * FROM apkg_exports WHERE id = ?").bind(id).first<any>();
}

/** Stored-entry ZIP reader: enough to list names and lift one entry out. */
function zipEntries(bytes: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries = new Map<string, Uint8Array>();
  let at = 0;
  while (at + 30 <= bytes.length && view.getUint32(at, true) === 0x04034b50) {
    const size = view.getUint32(at + 18, true);
    const nameLen = view.getUint16(at + 26, true);
    const extraLen = view.getUint16(at + 28, true);
    const name = new TextDecoder().decode(bytes.subarray(at + 30, at + 30 + nameLen));
    const start = at + 30 + nameLen + extraLen;
    entries.set(name, bytes.subarray(start, start + size));
    at = start + size;
  }
  return entries;
}

beforeEach(async () => {
  await db().prepare("DROP TABLE IF EXISTS apkg_exports").run();
  await db().prepare("DROP TABLE IF EXISTS users").run();
  await db().prepare("DROP TABLE IF EXISTS progress_documents").run();
  await db().prepare("CREATE TABLE users (id TEXT PRIMARY KEY, role TEXT NOT NULL, sync_shard INTEGER)").run();
  await db().prepare("INSERT INTO users (id, role, sync_shard) VALUES ('student-1', 'student', 1)").run();
  await db().prepare(`CREATE TABLE apkg_exports (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, cohort_id TEXT NOT NULL, semester_id TEXT,
    scope TEXT NOT NULL, scope_ref TEXT, status TEXT NOT NULL, r2_key TEXT, bytes INTEGER,
    card_count INTEGER, media_count INTEGER, error TEXT, created_at INTEGER NOT NULL,
    ready_at INTEGER, expires_at INTEGER, include_media INTEGER NOT NULL DEFAULT 1,
    source_packs TEXT, claimed_at INTEGER)`).run();
  await db().prepare(`CREATE TABLE progress_documents (
    user_id TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL,
    compressed INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, raw_bytes INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, kind))`).run();
  const records = {
    "flashcard-cardio-ecg:c3": { dueDate: NOW + 86_400_000, lastReviewed: NOW },
    "flashcard-cardio-ecg:c4": { dueDate: NOW - 1000, lastReviewed: NOW, deletedAt: NOW },
  };
  await db().prepare("INSERT INTO progress_documents (user_id, kind, payload, compressed, updated_at) VALUES ('student-1', 'flashcards', ?, 0, ?)")
    .bind(JSON.stringify(records), NOW).run();
  await seedContent();
});

describe("apkg export builder", () => {
  it("builds a ready package with media, counts, source packs and 7-day expiry", async () => {
    await queueExport("exp-1", "pack", "flashcard-cardio-ecg");
    expect(await buildApkgExport(env as any, "exp-1", NOW)).toBe(true);
    const row = await exportRow("exp-1");
    expect(row.status).toBe("ready");
    expect(row.error).toBeNull();
    // Basic + cloze (2 units) + future + reset (tombstone = new) + split-file.
    expect(row.card_count).toBe(6);
    expect(row.media_count).toBe(1);
    expect(row.expires_at).toBe(NOW + APKG_EXPIRY_MS);
    expect(JSON.parse(row.source_packs)).toEqual(["flashcard/cardio"]);

    const object = await bucket().get(`tenants/default/${row.r2_key}`);
    expect(object).not.toBeNull();
    const bytes = new Uint8Array(await object!.arrayBuffer());
    expect(bytes.length).toBe(row.bytes);
    const entries = zipEntries(bytes);
    expect([...entries.keys()]).toEqual(["collection.anki2", "media", "0"]);
    expect(JSON.parse(new TextDecoder().decode(entries.get("media")))).toEqual({ 0: "trace.png" });
    const collection = entries.get("collection.anki2")!;
    expect(new TextDecoder().decode(collection.subarray(0, 15))).toBe("SQLite format 3");
    expect(new TextDecoder().decode(collection)).toContain("Osler::Cardiology::ECG Basics");
  });

  it("due scope keeps new, due and reset cards, drops future ones", async () => {
    await queueExport("exp-due", "due", "*");
    await buildApkgExport(env as any, "exp-due", NOW);
    const row = await exportRow("exp-due");
    expect(row.status).toBe("ready");
    expect(row.card_count).toBe(5); // c1 + cloze c2×2 + reset c4 + c5; c3 not due
  });

  it("includeMedia=false bundles no media", async () => {
    await queueExport("exp-nomedia", "all", null, 0);
    await buildApkgExport(env as any, "exp-nomedia", NOW);
    const row = await exportRow("exp-nomedia");
    expect(row.status).toBe("ready");
    expect(row.media_count).toBe(0);
  });

  it("fails by name past the 5,000-card cap instead of truncating", async () => {
    await seedContent(5001);
    await queueExport("exp-big", "all", null);
    await buildApkgExport(env as any, "exp-big", NOW);
    const row = await exportRow("exp-big");
    expect(row.status).toBe("failed");
    expect(row.error).toBe("export_too_many_cards");
    expect(row.r2_key).toBeNull();
  });

  it("an unknown scope fails empty, and a second claim is refused", async () => {
    await queueExport("exp-none", "pack", "flashcard-nope");
    await buildApkgExport(env as any, "exp-none", NOW);
    expect((await exportRow("exp-none")).error).toBe("export_scope_empty");
    expect(await buildApkgExport(env as any, "exp-none", NOW)).toBe(false);
  });

  it("a first attempt after a day in the queue retries a transient failure; a retried one gives up", async () => {
    // Corrupt manifest JSON throws a non-ExportFailure (transient path).
    await bucket().put("tenants/default/content-manifests/flashcard/manifest.json", "{not json");
    const dayAgo = NOW - 25 * 3600 * 1000;
    // Never claimed: queue age alone must not make the ceiling terminal.
    await queueExport("exp-queued-old", "all", null);
    await db().prepare("UPDATE apkg_exports SET created_at = ? WHERE id = 'exp-queued-old'").bind(dayAgo).run();
    await buildApkgExport(env as any, "exp-queued-old", NOW);
    expect((await exportRow("exp-queued-old")).status).toBe("building");
    // Already claimed once and stale: a day of retries is the ceiling.
    await queueExport("exp-retried-old", "all", null);
    await db().prepare(
      "UPDATE apkg_exports SET created_at = ?, status = 'building', claimed_at = ? WHERE id = 'exp-retried-old'",
    ).bind(dayAgo, NOW - 31 * 60 * 1000).run();
    await buildApkgExport(env as any, "exp-retried-old", NOW);
    const row = await exportRow("exp-retried-old");
    expect(row.status).toBe("failed");
    expect(row.error).toBe("export_build_failed");
  });

it("cleanup prunes expired and failed rows past 30 days, keeps live ones", async () => {
    const seed = async (id: string, status: string, createdAt: number) => {
      await db().prepare("DELETE FROM apkg_exports WHERE id = ?").bind(id).run();
      await db().prepare("INSERT INTO apkg_exports (id, user_id, cohort_id, scope, status, created_at) VALUES (?, 'student-1', 'default', 'all', ?, ?)")
        .bind(id, status, createdAt).run();
    };
    await seed("exp-prune-expired", "expired", NOW - 31 * 86_400_000);
    await seed("exp-prune-failed", "failed", NOW - 31 * 86_400_000);
    await seed("exp-keep-recent", "expired", NOW - 86_400_000);
    await seed("exp-keep-queued", "queued", NOW - 31 * 86_400_000);
    await cleanupExpiredApkgExports(env as any, NOW);
    const rows = await db().prepare("SELECT id FROM apkg_exports WHERE id LIKE 'exp-%' ORDER BY id").all<any>();
    const ids = (rows.results ?? []).map((r: any) => r.id);
    expect(ids).not.toContain("exp-prune-expired");
    expect(ids).not.toContain("exp-prune-failed");
    expect(ids).toContain("exp-keep-recent");
    expect(ids).toContain("exp-keep-queued");
  });

  it("cleanup deletes the expired object and marks the row expired", async () => {
    await queueExport("exp-old", "pack", "flashcard-cardio-ecg");
    await buildApkgExport(env as any, "exp-old", NOW);
    const row = await exportRow("exp-old");
    expect(await cleanupExpiredApkgExports(env as any, NOW + APKG_EXPIRY_MS + 1)).toBe(1);
    expect((await exportRow("exp-old")).status).toBe("expired");
    expect(await bucket().get(`tenants/default/${row.r2_key}`)).toBeNull();
  });
});

describe("apkg collection writer", () => {
  it("derives stable GUIDs so re-export updates instead of duplicating", async () => {
    const note = { guidSeed: "cardio/ecg/c1", deckName: "Osler::ECG", type: "basic" as const, fields: ["Front", "Back"] as [string, string], tags: [] };
    const first = await buildApkg({ notes: [note], media: [], nowMs: NOW });
    const second = await buildApkg({ notes: [note], media: [], nowMs: NOW + 60_000 });
    const guidOf = (parts: Uint8Array[]) => {
      const bytes = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let at = 0;
      for (const part of parts) { bytes.set(part, at); at += part.length; }
      const collection = zipEntries(bytes).get("collection.anki2")!;
      // The GUID sits in the notes record; compare the whole collection minus
      // the timestamps by checking both contain the same 10-char guid token.
      return new TextDecoder().decode(collection).match(/[0-9a-zA-Z]{10}(?=\x00|\x01|\x02)/)?.[0];
    };
    expect(guidOf(first.parts)).toBeTruthy();
    expect(guidOf(first.parts)).toBe(guidOf(second.parts));
  });

  it("crc32 matches the ZIP check value", () => {
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
  });
});

describe("apkg cross-pack paid media", () => {
  async function seedPaidCrossPack(entitled: boolean) {
    const manifest = {
      type: "flashcard",
      items: [
        {
          uid: "flashcard-cardio", title: "Cardiology", path: "cardio/", files: [],
          items: [{
            uid: "flashcard-cardio-ecg", title: "ECG Basics", path: "cardio/ecg/",
            files: ["cards.json"], items: [], itemCount: 1, tags: [],
          }],
        },
        {
          uid: "flashcard-paidpack", title: "Paid Pack", path: "paidpack/", files: [],
          items: [{
            uid: "flashcard-paidpack-deck", title: "Paid Deck", path: "paidpack/deck/",
            files: ["cards.json"], items: [], itemCount: 1, tags: [],
          }],
        },
      ],
    };
    await bucket().put("tenants/default/content-manifests/flashcard/manifest.json", JSON.stringify(manifest));
    // The free card reaches for the paid pack's image both ways an
    // authored ref can: relative traversal and absolute path.
    await bucket().put("tenants/default/content-files/flashcard/cardio/ecg/cards.json", JSON.stringify({
      cards: [{
        id: "f1", front: "Free front", back: "Free back",
        image: { src: "../../paidpack/deck/images/secret.png" },
        backImage: [{ src: "flashcard/paidpack/deck/images/secret.png" }, { src: "trace.png" }],
      }],
    }));
    // The paid card legitimately references the free pack's image.
    await bucket().put("tenants/default/content-files/flashcard/paidpack/deck/cards.json", JSON.stringify({
      cards: [{
        id: "p1", front: "Paid front", back: "Paid back",
        image: { src: "secret.png" },
        backImage: [{ src: "../../cardio/ecg/images/trace.png" }],
      }],
    }));
    await bucket().put("tenants/default/content-files/flashcard/paidpack/deck/images/secret.png", new Uint8Array([1, 2, 3]));
    await bucket().put("_osler.config.json", JSON.stringify({
      worker: { billing: { cohortPaidPacks: { default: ["flashcard/paidpack"] } } },
    }));
    await db().prepare("DROP TABLE IF EXISTS entitlements").run();
    await db().prepare(`CREATE TABLE entitlements (
      id TEXT PRIMARY KEY, subject_type TEXT, subject_id TEXT, kind TEXT, item_key TEXT,
      cohort_id TEXT, semester_id TEXT, granted_at INTEGER, expires_at INTEGER, revoked_at INTEGER)`).run();
    if (entitled) {
      await db().prepare(
        "INSERT INTO entitlements (id, subject_type, subject_id, kind, item_key, cohort_id, granted_at) VALUES ('e1', 'user', 'student-1', 'pack', 'flashcard/paidpack', 'default', ?)",
      ).bind(NOW).run();
    }
    invalidateWorkerPlan();
  }

  async function cleanupPaid() {
    invalidateWorkerPlan();
    await bucket().delete("_osler.config.json").catch(() => {});
  }

  it("an unentitled student's free card cannot bundle paid-pack media", async () => {
    await seedPaidCrossPack(false);
    try {
      await queueExport("exp-cross-free", "all", null);
      await buildApkgExport(env as any, "exp-cross-free", NOW);
      const row = await exportRow("exp-cross-free");
      expect(row.status).toBe("ready");
      expect(row.media_count).toBe(1); // trace.png only, never secret.png
      expect(JSON.parse(row.source_packs)).toEqual(["flashcard/cardio"]);
      const object = await bucket().get(`tenants/default/${row.r2_key}`);
      const entries = zipEntries(new Uint8Array(await object!.arrayBuffer()));
      expect(JSON.parse(new TextDecoder().decode(entries.get("media")))).toEqual({ 0: "trace.png" });
      expect(new TextDecoder().decode(entries.get("collection.anki2"))).not.toContain("secret.png");
    } finally {
      await cleanupPaid();
    }
  });

  it("entitled: paid media bundles for the paid card, owner packs recorded, free card still cannot render it", async () => {
    await seedPaidCrossPack(true);
    try {
      await queueExport("exp-cross-paid", "all", null);
      await buildApkgExport(env as any, "exp-cross-paid", NOW);
      const row = await exportRow("exp-cross-paid");
      expect(row.status).toBe("ready");
      expect(row.media_count).toBe(2); // secret.png + trace.png, each once
      expect(JSON.parse(row.source_packs).sort()).toEqual(["flashcard/cardio", "flashcard/paidpack"]);
      const object = await bucket().get(`tenants/default/${row.r2_key}`);
      const entries = zipEntries(new Uint8Array(await object!.arrayBuffer()));
      const names = Object.values(JSON.parse(new TextDecoder().decode(entries.get("media")))).sort();
      expect(names).toEqual(["secret.png", "trace.png"]);
      // The free card's fields name trace.png only: secret.png renders
      // once, on the paid card that owns it.
      const collection = new TextDecoder().decode(entries.get("collection.anki2"));
      expect(collection.split("secret.png").length - 1).toBe(1);
    } finally {
      await cleanupPaid();
    }
  });
});
