import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { applySyncPush } from "../sync-store";
import { contentAnalytics } from "../analytics";

/**
 * The content-analytics rollup has to see every segment row.
 *
 * It scans the per-user qbank + flashcards documents to answer "who solved
 * what". The query was hand-written as
 *   kind = 'flashcards' OR kind = 'qbank' OR kind LIKE 'qbank:%'
 * — qbank's segments were handled by hand and flashcards' were forgotten, so
 * every `flashcards:N` row was invisible. A small deck still lived on the plain
 * `flashcards` row and looked fine; the moment a student's decks passed one
 * segment, their flashcards dropped out of the panel entirely, with no error
 * and no empty state to notice.
 *
 * The row classification had the same bug one line down: `row.kind ===
 * "flashcards"` is false for `flashcards:1`, so even a row that WAS returned
 * would have been parsed as qbank.
 */

const userId = `analytics-user-${crypto.randomUUID()}`;
const deckUid = `deck-${crypto.randomUUID()}`;
const packUid = `pack-${crypto.randomUUID()}`;

async function ensureTables() {
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS progress_documents (user_id TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, compressed INTEGER NOT NULL DEFAULT 0, raw_bytes INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, record_count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, kind))").run();
  await env.DB.prepare("ALTER TABLE progress_documents ADD COLUMN record_count INTEGER NOT NULL DEFAULT 0").run().catch(() => {});
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS sync_document_snapshots (user_id TEXT NOT NULL, kind TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, kind))").run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY, username TEXT NOT NULL, display_name TEXT NOT NULL, password_hash TEXT NOT NULL,
    password_salt TEXT NOT NULL, role TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  )`).run();
  await env.DB.prepare(`INSERT OR REPLACE INTO users (id, username, display_name, password_hash, password_salt, role, created_at, updated_at)
    VALUES (?, 'analytics-test', 'Analytics test', 'hash', 'salt', 'admin', ?, ?)`).bind(userId, Date.now(), Date.now()).run();
}

/** A deck big enough to need more than one row, keyed `${deckUid}:${cardId}`. */
function flashcardDeck(cards: number, bytes: number) {
  const records: Record<string, unknown> = {};
  for (let i = 0; i < cards; i += 1) {
    records[`${deckUid}:c${i}`] = { reviewCount: 2, correctCount: 1, lastReviewed: Date.now(), blob: "z".repeat(bytes) };
  }
  return records;
}

afterEach(async () => {
  await env.DB.prepare("DELETE FROM progress_documents WHERE user_id = ?").bind(userId).run().catch(() => {});
  await env.DB.prepare("DELETE FROM sync_document_snapshots WHERE user_id = ?").bind(userId).run().catch(() => {});
  await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(userId).run().catch(() => {});
});

describe("content analytics reads segmented kinds", () => {
  it("counts a flashcards deck that has been split across rows", async () => {
    await ensureTables();
    const deck = flashcardDeck(22, 100_000); // ~2.2MB → more than one segment
    await applySyncPush(env as any, { id: userId, sync_shard: 1 } as any, { flashcards: { records: deck } }, { waitUntil: () => {} });
    await applySyncPush(env as any, { id: userId, sync_shard: 1 } as any, {
      qbank: { records: { [`${packUid}:q1`]: { uid: packUid, attempts: 3, correctCount: 2, timestamp: Date.now() } } },
    }, { waitUntil: () => {} });

    const kinds = await env.DB.prepare("SELECT kind FROM progress_documents WHERE user_id = ? ORDER BY kind").bind(userId).all<any>();
    const stored = (kinds.results ?? []).map((row) => row.kind);
    expect(stored.filter((kind) => kind.startsWith("flashcards:")).length).toBeGreaterThan(1);

    const data = (await contentAnalytics(env as any, new URL("https://worker.test/v1/admin/analytics/content?limit=20"))) as any;
    const deckPack = (data.packs ?? []).find((pack: any) => pack.uid === deckUid);
    expect(deckPack).toBeTruthy();
    // 22 cards × reviewCount 2 — every card from every segment counted once.
    expect(deckPack.attempts).toBe(44);
    expect(deckPack.engine).toBe("flashcard");
    expect(deckPack.questions).toBe(22);

    // The qbank half of the same scan is unaffected (control).
    const qbankPack = (data.packs ?? []).find((pack: any) => pack.uid === packUid);
    expect(qbankPack).toBeTruthy();
    expect(qbankPack.attempts).toBe(3);
  });
});
