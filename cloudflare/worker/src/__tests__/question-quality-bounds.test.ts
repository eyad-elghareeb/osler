import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { allowQuestionQualitySession } from "../analytics";
import { ingestSessionItemStats, resetQuestionQualityCache, type ItemStatsDeps } from "../question-quality-ingest";
import {
  QUESTION_QUALITY_SESSIONS_PER_PACK_PER_DAY,
  QUESTION_QUALITY_SESSIONS_PER_USER_PER_DAY,
} from "../question-quality-ingest";

/**
 * Question-quality aggregates are built from session records the student's own
 * device pushes, and there is nothing to authenticate: those records ARE the
 * only source for per-question quality. What can be bounded is influence — how
 * much one account may contribute per day, and per pack per day — so a student
 * cannot fabricate enough weight in one sitting to flag a sound question as
 * broken for the teacher reading the panel.
 *
 * These tests cover both halves: the ingest honouring the caller's decision
 * (skipped sessions are not counted and write no source row), and the counter
 * itself refusing past the caps while leaving other packs and other accounts
 * untouched.
 */

const PACK = `pack-${crypto.randomUUID()}`;
const OTHER_PACK = `pack-${crypto.randomUUID()}`;
const PACK_BODY = JSON.stringify({ questions: [{ id: "q1", options: ["A", "B"], correct: 0 }] });

function deps(): ItemStatsDeps {
  return {
    db: env.DB as any,
    resolvePackBase: async (uid: string) => (uid === PACK || uid === OTHER_PACK ? `content/qbank/${uid}` : null),
    readBody: async (key: string) =>
      key === `content/qbank/${PACK}/published.json` || key === `content/qbank/${OTHER_PACK}/published.json` ? PACK_BODY : null,
    now: () => Date.now(),
    log: () => {},
  };
}

function session(id: string, packUid: string) {
  return {
    id,
    packUid,
    completedAt: Date.now(),
    questionRefs: [{ id: "q1", sourceUid: packUid }],
    answers: { 0: 1 },
  };
}

async function sourceRows(userId: string): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM question_item_sources WHERE user_id = ?").bind(userId).first<any>();
  return Number(row?.n ?? 0);
}

beforeEach(async () => {
  resetQuestionQualityCache();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS daily_counters (name TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (name, day))").run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS question_item_stats (
    pack_uid TEXT NOT NULL, item_id TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, correct INTEGER NOT NULL DEFAULT 0,
    wrong INTEGER NOT NULL DEFAULT 0, skipped INTEGER NOT NULL DEFAULT 0, ms_sum INTEGER NOT NULL DEFAULT 0,
    ms_count INTEGER NOT NULL DEFAULT 0, flag_count INTEGER NOT NULL DEFAULT 0, revealed_count INTEGER NOT NULL DEFAULT 0,
    options_json TEXT NOT NULL DEFAULT '[]', time_json TEXT NOT NULL DEFAULT '[]', updated_at INTEGER NOT NULL,
    PRIMARY KEY (pack_uid, item_id)
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS question_item_sources (
    user_id TEXT NOT NULL, session_id TEXT NOT NULL, pack_uid TEXT NOT NULL DEFAULT '', items INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, PRIMARY KEY (user_id, session_id)
  )`).run();
});

afterEach(async () => {
  await env.DB.prepare("DELETE FROM question_item_sources WHERE user_id LIKE 'qq-%'").run();
  await env.DB.prepare("DELETE FROM daily_counters WHERE name LIKE 'question_quality_%'").run();
  await env.DB.prepare("DELETE FROM question_item_stats WHERE pack_uid IN (?, ?)").bind(PACK, OTHER_PACK).run();
});

describe("question-quality contribution bound", () => {
  it("skips a session the caller refuses, and writes nothing for it", async () => {
    const userId = `qq-refused-${crypto.randomUUID()}`;
    const refused = await ingestSessionItemStats({ ...deps(), allowSession: async () => false }, userId, {
      s1: session("s1", PACK),
    });
    expect(refused.sessions).toBe(0);
    expect(refused.items).toBe(0);
    expect(await sourceRows(userId)).toBe(0);

    // The same session lands once the budget allows it — refusal is a pause,
    // not a permanent loss.
    const accepted = await ingestSessionItemStats(deps(), userId, { s1: session("s1", PACK) });
    expect(accepted.sessions).toBe(1);
    expect(await sourceRows(userId)).toBe(1);
  });

  it("stops one account at the per-pack cap and leaves another pack open", async () => {
    const userId = `qq-cap-${crypto.randomUUID()}`;
    for (let i = 0; i < QUESTION_QUALITY_SESSIONS_PER_PACK_PER_DAY; i += 1) {
      expect(await allowQuestionQualitySession(env as any, userId, PACK)).toBe(true);
    }
    expect(await allowQuestionQualitySession(env as any, userId, PACK)).toBe(false);
    // Another pack is a different budget: studying a second subject is not
    // punished by the first one's volume.
    expect(await allowQuestionQualitySession(env as any, userId, OTHER_PACK)).toBe(true);
  });

  it("stops one account at the daily cap across packs", async () => {
    const userId = `qq-day-${crypto.randomUUID()}`;
    const packs = Array.from({ length: Math.ceil(QUESTION_QUALITY_SESSIONS_PER_USER_PER_DAY / QUESTION_QUALITY_SESSIONS_PER_PACK_PER_DAY) + 1 }, (_, i) => `pack-day-${i}`);
    let allowed = 0;
    for (const pack of packs) {
      for (let i = 0; i < QUESTION_QUALITY_SESSIONS_PER_PACK_PER_DAY; i += 1) {
        if (await allowQuestionQualitySession(env as any, userId, pack)) allowed += 1;
      }
    }
    expect(allowed).toBe(QUESTION_QUALITY_SESSIONS_PER_USER_PER_DAY);
    // A fresh account is unaffected by the first one's budget.
    expect(await allowQuestionQualitySession(env as any, `qq-other-${crypto.randomUUID()}`, PACK)).toBe(true);
  });

  it("keeps the caps far above a real study day", () => {
    expect(QUESTION_QUALITY_SESSIONS_PER_USER_PER_DAY).toBeGreaterThanOrEqual(30);
    expect(QUESTION_QUALITY_SESSIONS_PER_PACK_PER_DAY).toBeGreaterThanOrEqual(10);
  });
});
