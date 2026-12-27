import { describe, expect, it } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { runPushCron } from "../push";
import { sweepExpiredExamAttempts } from "../exams";
import { unpublishContentObject } from "../content";

/**
 * Behaviour pins for the efficiency-cron-folds statement folds, on a
 * real local D1: the folded push cleanup keeps its 6h/48h/30d windows,
 * the folded exam flip still closes a past-window exam, and the
 * scheduled unpublish stamp guard refuses a rescheduled pack.
 * Separate file from the recording-DB counts: ensureExamSchema caches
 * per isolate, and the recording fakes must not claim that cache.
 */

const realDb = () => (testEnv as any).DB as D1Database;

describe("folded statements keep their behaviour (real D1)", () => {
  it("push cleanup: review drops at 6h, content at 48h, fresh lease exempt, 30d delete", async () => {
    const db = realDb();
    await db.prepare(
      `CREATE TABLE IF NOT EXISTS push_events (
         event_key TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
         body TEXT NOT NULL DEFAULT '', navigate TEXT NOT NULL DEFAULT '/',
         cohort_id TEXT, user_id TEXT, created_at INTEGER NOT NULL, sent_at INTEGER,
         claimed_at INTEGER, claim_token TEXT, fanout_cursor TEXT, fanout_attempts INTEGER NOT NULL DEFAULT 0)`,
    ).run();
    const t = Date.now();
    const seed = (key: string, kind: string, ageMs: number, sentAt: number | null, claimedAt: number | null = null) =>
      db.prepare("INSERT OR REPLACE INTO push_events (event_key, kind, created_at, sent_at, claimed_at) VALUES (?, ?, ?, ?, ?)")
        .bind(key, kind, t - ageMs, sentAt, claimedAt).run();
    await seed("fold-review-7h", "review", 7 * 3600_000, null);
    await seed("fold-content-7h", "content", 7 * 3600_000, null);
    await seed("fold-content-49h", "content", 49 * 3600_000, null);
    await seed("fold-review-claimed", "review", 49 * 3600_000, null, t);
    await seed("fold-sent-31d", "content", 31 * 86_400_000, t - 31 * 86_400_000);

    await runPushCron({ DB: db } as any, { cleanupDue: true });

    const rows = await db.prepare(
      "SELECT event_key, sent_at FROM push_events WHERE event_key LIKE 'fold-%'",
    ).all<{ event_key: string; sent_at: number | null }>();
    const byKey = new Map((rows.results ?? []).map((r) => [r.event_key, r.sent_at]));
    expect(byKey.get("fold-review-7h")).not.toBeNull();
    expect(byKey.get("fold-content-7h")).toBeNull();
    expect(byKey.get("fold-content-49h")).not.toBeNull();
    expect(byKey.get("fold-review-claimed")).toBeNull();
    expect(byKey.has("fold-sent-31d")).toBe(false);
  });

  it("exam sweep closes an active exam past its window and leaves a live one", async () => {
    const db = realDb();
    const env = { DB: db, EXAMS_DB: db } as any;
    await sweepExpiredExamAttempts(env); // creates the exams schema
    const t = Date.now();
    const seed = (id: string, until: number) =>
      db.prepare(
        `INSERT OR REPLACE INTO exams (id, content_id, title, duration_minutes, available_from, available_until, status, created_by, created_at, updated_at)
         VALUES (?, 'pack', ?, 60, ?, ?, 'active', 'admin', ?, ?)`,
      ).bind(id, id, t - 7200_000, until, t, t).run();
    await seed("fold-exam-past", t - 60_000);
    await seed("fold-exam-live", t + 3600_000);
    await sweepExpiredExamAttempts(env);
    const rows = await db.prepare(
      "SELECT id, status FROM exams WHERE id LIKE 'fold-exam-%' ORDER BY id",
    ).all<{ id: string; status: string }>();
    expect(rows.results).toEqual([
      { id: "fold-exam-live", status: "active" },
      { id: "fold-exam-past", status: "closed" },
    ]);
  });

  it("scheduled unpublish refuses when the stamp moved, unpublishes when it holds", async () => {
    const db = realDb();
    await db.prepare(
      `CREATE TABLE IF NOT EXISTS content_objects (
         id TEXT PRIMARY KEY, status TEXT NOT NULL, published_r2_key TEXT,
         published_body_sha1 TEXT, scheduled_unpublish_at INTEGER, updated_at INTEGER)`,
    ).run();
    await db.prepare(
      "INSERT OR REPLACE INTO content_objects (id, status, scheduled_unpublish_at, updated_at) VALUES ('fold-pack', 'published', 2000, 1000)",
    ).run();
    const env = { DB: db } as any;
    // Admin rescheduled 1000 -> 2000 during the sweep: the captured
    // stamp no longer matches, so the pack stays up.
    expect(await unpublishContentObject(env, "fold-pack", "system", { scheduledUnpublishAt: 1000 }))
      .toEqual({ ok: false });
    let row = await db.prepare("SELECT status FROM content_objects WHERE id = 'fold-pack'").first<{ status: string }>();
    expect(row?.status).toBe("published");
    expect(await unpublishContentObject(env, "fold-pack", "system", { scheduledUnpublishAt: 2000 }))
      .toEqual({ ok: true });
    row = await db.prepare("SELECT status FROM content_objects WHERE id = 'fold-pack'").first<{ status: string }>();
    expect(row?.status).toBe("draft");
  });
});
