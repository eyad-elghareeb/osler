/**
 * The content search index: build, refresh, query.
 *
 * Slice 1 indexes question text from published qbank packs. The schema is
 * source-agnostic on purpose — `kind`, `category` and `pack_uid` are columns,
 * not assumptions — so the D1 question banks (whose questions live in per-bank
 * tables rather than in R2) can fill the same index with a second extractor
 * when the student bank path reaches this branch. Nothing here reads a bank
 * table today: on this branch banks are admin-only and a hit inside one would
 * have nowhere to open.
 *
 * Two rules shape everything below.
 *
 * 1. **Search never breaks a publish, and a publish never waits on search.**
 *    A content change marks its category dirty with one row write inside a
 *    try/catch. The index is rebuilt out of band — by the hourly cron, or by an
 *    admin asking for it — so a slow index cannot slow or fail a publish, and a
 *    failed index cannot take a category's content down with it.
 * 2. **A failure is never an empty result.** The three states are distinct all
 *    the way out to the UI: matched nothing (index built, no hits), not indexed
 *    yet (no state row / null indexed_at), and failed (an exception, reported as
 *    a 503 with a code). The bug this whole feature is replacing rendered a
 *    failed load as "No results"; the API and the panel both keep the three
 *    apart.
 */

import { foldAligned, foldText, closestTerms, fuzzyAnchor, indexText, parseQuery, queryVariants } from "./search-normalise";
import { wasmFoldText, wasmIndexText } from "./search-fold-wasm";
import { buildQidIndex, collectQuestionRefs, qidIndexKey, type QuestionRef } from "./qid-index";
import { chargeRowsWritten, ensureWriteLedger, ledgerFrom, opReserve, type OpLedger } from "./backfill-scope";
import { DEFAULT_COHORT } from "./tenant";
import { packIdFromContentPath } from "./entitlements";
import { coalesce, memoScopeId, readR2JsonMemo } from "./caching";
import { planLimits } from "./plan-limits";
import { engineCategoryEnabled } from "./worker-plan";
import { bumpDailyCounter, readDailyCounter } from "./shared/daily";

/** Categories the index covers.
 *
 *  qbank was the first slice because a stem match is the strongest signal a
 *  student gave us. flashcard and osce followed once their deep-link question
 *  was answered: a card or a station cannot be opened directly, so a hit there
 *  lands on its deck and the result says so (see `opens` on the hit) rather
 *  than pretending the hit is the item.
 *
 *  Deliberately absent:
 *  - `library` — a long article has to be chunked to be indexed, and chunking
 *    changes what a hit opens and what a snippet means. That is a product
 *    decision, not an indexing one.
 *  - `written` — there is no student route that opens a written pack by uid, so
 *    a hit would have nowhere to go.
 *  - `video` / `mixed` / `exam` — no item text of this shape, and exam packs are
 *    never public content. */
export const SEARCH_CATEGORIES = ["qbank", "flashcard", "osce"] as const;

/**
 * Categories that are NEVER indexed, whatever their documents contain.
 *
 * This is a decision, not an omission: library articles are searchable by TITLE
 * only (the manifest title, which the app already matches client-side), and his
 * reason is that indexing an article body would mean chunking a long document,
 * which changes what a hit opens and what a snippet means.
 *
 * The check is deliberately at the top of extractPackDocuments rather than
 * inside each extractor: it must hold even if someone later adds an extractor
 * that would happily read an article's `content`, `body` or `markdown` field.
 * A category listed here produces no documents by any path.
 */
export const SEARCH_EXCLUDED = ["library", "written"] as const;
export type SearchCategory = (typeof SEARCH_CATEGORIES)[number];

/** Per-pack ceilings. A pack larger than this is indexed up to the cap and the
 *  state row records it, rather than the sweep dying on one enormous file. */
const MAX_DOCS_PER_PACK = 2000;
const MAX_TITLE_CHARS = 600;
const MAX_BODY_CHARS = 6000;
/** A pack file bigger than this is skipped: it is not a question pack. */
const MAX_PACK_BYTES = 8 * 1024 * 1024;
/** Statements per D1 batch. */
const BATCH_SIZE = 40;

/**
 * The D1 free-plan ceiling, per database (docs/hosting-costs.md).
 *
 * Search is the only part of this Worker whose footprint grows with what the
 * owner publishes rather than with how many students use it, so it is the part
 * that can walk an instance into a wall it cannot see. Reporting the database's
 * real size against this number is what makes that wall visible before it is hit
 * rather than after: D1 does not degrade politely at a limit, it starts failing
 * queries.
 *
 * It is a default, not a law: an instance on a paid plan can raise it with
 * `D1_SIZE_CEILING_MB`, and the report then compares against that instead.
 */
export const D1_FREE_CEILING_BYTES = 500 * 1024 * 1024;
/** Where the status starts saying something. 70% is "plan", 90% is "now". */
const SIZE_WARN_AT = 0.7;
const SIZE_CRITICAL_AT = 0.9;

/**
 * The cohort every query in this file is scoped to.
 *
 * A cohort's index is a slice of the same two tables, not a second index: the
 * rows carry `cohort_id`, every read filters on it, and the state row's key is
 * (cohort, category). The default cohort's rows are the ones that were already
 * there, so an instance that never configures a cohort sees exactly what it
 * saw before.
 */
function cohortOf(env: any): string {
  return env?.COHORT ?? DEFAULT_COHORT;
}

/**
 * The semester slice this pass indexes, or "" for the batch-wide one.
 *
 * The index is per semester, not per batch, because a publish in one semester
 * must not rebuild the batch's whole index: a free-plan pass may spend 32
 * subrequests — one manifest read plus one pack read each — so a cohort whose
 * category holds more than about 31 packs across its semesters could not finish
 * a rebuild in one pass, and search would lag a cron cycle behind every publish.
 * Splitting by semester keeps each rebuild inside the wall.
 *
 * "" is the batch-wide slice: content with no semester, which every semester's
 * reader sees. It is indexed once, and a semester publish does not touch it.
 */
function semesterOf(env: any): string {
  const value = env?.SEMESTER;
  return typeof value === "string" && value ? value : "";
}

/** Document identity carries the cohort for the same reason the state key does:
 *  two cohorts can publish the same pack path, and `doc_key` is UNIQUE. The
 *  default cohort keeps the keys its rows already have. */
function scopedDocKey(cohort: string, semester: string, docKey: string): string {
  const base = cohort === DEFAULT_COHORT ? docKey : `${cohort}:${docKey}`;
  // Two semesters can publish the same pack path, and `doc_key` is UNIQUE.
  return semester ? `${semester}:${base}` : base;
}

export interface SearchDocInput {
  docKey: string;
  kind: string;
  category: string;
  packUid: string;
  packTitle: string;
  itemId: string | null;
  itemIndex: number | null;
  lang: string | null;
  /** Display title — the stem as authored. */
  title: string;
  /** Everything the body column indexes: options, explanation, tags, pack. */
  body: string;
  /** The original text a snippet is cut from. */
  snippet: string;
}

export interface SearchHit {
  kind: string;
  category: string;
  packUid: string;
  packTitle: string;
  itemId: string | null;
  itemIndex: number | null;
  title: string;
  snippet: string;
  score: number;
}

export interface SearchPage {
  items: SearchHit[];
  total: number;
  /** True when `total` is a lower bound: the candidate pool filled, so
   *  more documents match than were ranked (see runMatch). */
  totalCapped: boolean;
  /** False when no category has ever been indexed on this instance. */
  built: boolean;
  /** True when a publish has landed since the last rebuild. */
  stale: boolean;
  indexedAt: number | null;
  /** Terms the typo fallback matched instead of what was typed. */
  corrected: string[];
}

export type SearchOutcome = { ok: true; page: SearchPage } | { ok: false; error: string };

/* ────────────────────────────── schema ─────────────────────────────────── */

/** Test seam: production applies migrations/0032_search.sql. Kept in lockstep
 *  with it, like ensureQuestionBankSchema. */
export async function ensureSearchSchema(db: D1Database): Promise<void> {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS search_docs (
        id INTEGER PRIMARY KEY,
        doc_key TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        category TEXT NOT NULL,
        cohort_id TEXT NOT NULL DEFAULT 'default',
        semester_id TEXT,
        pack_uid TEXT NOT NULL,
        pack_title TEXT NOT NULL,
        item_id TEXT,
        item_index INTEGER,
        lang TEXT,
        title TEXT NOT NULL,
        title_fold TEXT NOT NULL,
        snippet TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    )
    .run();
  // One secondary index: every query filters (cohort, semester, category)
  // and most add pack_uid, so this composite answers all of them. The
  // migrated chain once carried three more (pack, cohort_pack, kind) that
  // no query used; each billed a row on every document write until
  // migration 0056 dropped them. Keep this seam identical to that shape.
  await db.prepare(`CREATE INDEX IF NOT EXISTS search_docs_cohort_semester_pack ON search_docs(cohort_id, semester_id, category, pack_uid)`).run();
  await db
    .prepare(
      `CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(title, body, tokenize = 'unicode61 remove_diacritics 2')`,
    )
    .run();
  // The query path orders by FTS5's `rank` column (a top-k walk) instead
  // of bm25() (a full walk of every match); the weights bm25(8, 2) used
  // to carry inline live in the table's rank config instead. Migration
  // 0066 sets the same config on existing instances.
  await db.prepare(`INSERT INTO search_fts(search_fts, rank) VALUES('rank', 'bm25(8.0, 2.0)')`).run().catch(() => {});
  await db.prepare(`CREATE VIRTUAL TABLE IF NOT EXISTS search_vocab USING fts5vocab(search_fts, 'row')`).run();
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS search_state (
        cohort_id TEXT NOT NULL DEFAULT 'default',
        semester_id TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL,
        indexed_at INTEGER,
        doc_count INTEGER NOT NULL DEFAULT 0,
        dirty INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        content_version TEXT,
        capped_packs INTEGER NOT NULL DEFAULT 0,
        published_uids TEXT,
        PRIMARY KEY (cohort_id, semester_id, category)
      )`,
    )
    .run();
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS search_refresh_progress (
        cohort_id TEXT NOT NULL DEFAULT 'default',
        semester_id TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL,
        pack_key TEXT NOT NULL,
        content_version TEXT NOT NULL,
        documents INTEGER NOT NULL DEFAULT 0,
        capped INTEGER NOT NULL DEFAULT 0,
        refs TEXT NOT NULL DEFAULT '[]',
        PRIMARY KEY (cohort_id, semester_id, category, pack_key)
      )`,
    )
    .run();
  // The table may have just been created with the column; anything cached
  // before that is now wrong.
  CAP_COLUMN.delete(db as unknown as object);
  PUBLISHED_COLUMN.delete(db as unknown as object);
  PROGRESS_TABLE.delete(db as unknown as object);
}

/**
 * Every pack uid that has documents in one slice, for the price of the
 * pack count instead of the document count.
 *
 * A `GROUP BY pack_uid` count and the `DISTINCT` form both walk every
 * document row in the slice (D1 bills rows_read = doc_count, ~7.8k on
 * the trial qbank slice), and the refresh reconcile ran that scan on
 * EVERY round while an orphan
 * backlog drained under the write cap, plus the missing-manifest
 * branch and the publish-time fallback whenever the stored published
 * set could not be trusted. Nobody needed the counts: the reconcile
 * only asks which packs exist, and the bounded delete already reports
 * whether a remainder is left.
 *
 * This is a skip-scan over `search_docs_cohort_semester_pack`
 * (cohort, semester, category, pack_uid): each step asks the index for
 * the smallest pack_uid past the previous one, so SQLite jumps from
 * pack to pack instead of visiting every document between them.
 * Measured in the orphan-drain test (500-document orphan, 300-row
 * write cap, 5 rounds): the GROUP BY form read 2,731 rows over the
 * drain, this form 1,216 with identical writes — it reads the packs,
 * not the documents.
 */
async function indexedPackUids(db: D1Database, cohort: string, semester: string, category: string): Promise<string[]> {
  const semesterSql = semester ? "semester_id = ?" : "semester_id IS NULL";
  const semesterBinds = semester ? [semester] : [];
  const rows = await db
    .prepare(
      `WITH RECURSIVE packs(pack_uid) AS (
         SELECT MIN(pack_uid) FROM search_docs
          WHERE cohort_id = ? AND ${semesterSql} AND category = ?
         UNION ALL
         SELECT (SELECT MIN(pack_uid) FROM search_docs
                  WHERE cohort_id = ? AND ${semesterSql} AND category = ?
                    AND pack_uid > packs.pack_uid)
           FROM packs WHERE pack_uid IS NOT NULL
       )
       SELECT pack_uid FROM packs WHERE pack_uid IS NOT NULL`,
    )
    .bind(cohort, ...semesterBinds, category, cohort, ...semesterBinds, category)
    .all<{ pack_uid: string }>();
  return (rows.results ?? []).map((row) => row.pack_uid);
}

/* ─────────────────────── publication bookkeeping ───────────────────────── */

/**
 * Record what is published RIGHT NOW, at the moment the manifest changed.
 *
 * This runs inside the manifest write, which is where every publish, unpublish,
 * rename, delete, adopt and backfill passes through. It does two things, and the
 * split between them is the whole point:
 *
 * 1. **Withdrawal takes effect immediately.** Documents belonging to a pack the
 *    new manifest no longer lists are deleted here, not at the next refresh. An
 *    unpublish must not leave a stem and its snippet searchable for an hour: a
 *    title and a snippet ARE content, not a hint about content.
 * 2. **New content stays delayed.** The category is marked dirty, and the
 *    hourly sweep indexes what was added. A publish never waits on the index.
 *
 * `version` is the content version the manifest write just published. The query
 * path compares it against the version it last saw and re-reads the manifest
 * when it changed, so even a delete that failed here cannot serve a withdrawn
 * pack (see `publishedSets`). Belt and braces, on purpose: the fast path keeps
 * the index honest, and the check keeps the promise.
 *
 * Never throws: search must not be able to fail a publish.
 */
/**
 * Empty the category's question-reference index.
 *
 * The index file is served to students as a plain content file (the
 * Build-from-IDs panel resolves pasted numbers against it directly), so a
 * stale one keeps naming packs that are no longer published — the typed
 * search path re-checks the manifest and is safe, the panel is not. When
 * nothing in the category is published, the only honest index is an empty
 * one, and it is written at withdrawal time rather than left for the hourly
 * refresh: a manifest deleted outright never reaches a refresh that would
 * rewrite the file (the missing-manifest branch below clears it too, for a
 * category whose sync never ran).
 */
async function clearQidIndex(env: any, category: string): Promise<void> {
  if (!env?.CONTENT) return;
  await env.CONTENT.put(qidIndexKey(category), JSON.stringify(buildQidIndex([])), {
    httpMetadata: { contentType: "application/json" },
  });
}

export async function syncPublishedState(
  env: any,
  category: string,
  publishedPackUids: string[],
  version: string | null,
  nowMs: number,
): Promise<{ deletedPacks: number }> {
  if (!(SEARCH_CATEGORIES as readonly string[]).includes(category)) return { deletedPacks: 0 };
  if (publishedPackUids.length === 0) {
    // The last pack is gone (or the manifest was deleted): the reference
    // index must stop naming it now, not at the next refresh.
    await clearQidIndex(env, category).catch(() => {});
  }
  const db = env?.DB as D1Database | undefined;
  if (!db) return { deletedPacks: 0 };
  const cohort = cohortOf(env);
  // The slice this publish belongs to: a semester publish reconciles its own
  // slice and leaves the batch-wide documents alone.
  const semester = semesterOf(env);
  const live = new Set(publishedPackUids.map(String));
  let deletedPacks = 0;
  // The previous published set, as recorded by the last sync or refresh
  // (migration 0058). Withdrawals are its difference from the new manifest,
  // computed in memory: the old shape read `SELECT DISTINCT pack_uid` over
  // the whole slice on EVERY manifest write, billing rows_read = the
  // category's document count (~7,812 on the trial shape) per publish,
  // however small the change. The stored set costs one row read and rides
  // the state upsert below. Null means "never recorded" (pre-0058 rows, a
  // corrupt value, or a delete that failed last time): only then does the
  // index get asked, once — by skip-scan over the packs, not a scan of
  // their documents — to re-establish the truth.
  let previousJson: string | null = null;
  let previous: Set<string> | null = null;
  const hasPublishedColumn = await searchStateHasPublishedUids(db).catch(() => false);
  if (hasPublishedColumn) {
    try {
      const row = await db
        .prepare("SELECT published_uids FROM search_state WHERE cohort_id = ? AND semester_id = ? AND category = ?")
        .bind(cohort, semester, category)
        .first<{ published_uids: string | null }>();
      previousJson = typeof row?.published_uids === "string" ? row.published_uids : null;
      previous = parsePublishedUids(previousJson);
    } catch {
      previous = null;
    }
  }
  let deleteFailed = false;
  try {
    let withdrawn: string[];
    if (previous) {
      withdrawn = [...previous].filter((uid) => !live.has(uid));
    } else {
      const indexed = await indexedPackUids(db, cohort, semester, category);
      withdrawn = indexed.filter((uid) => !live.has(uid));
    }
    for (const uid of withdrawn) {
      const deleted = await deletePackDocs(db, cohort, semester, category, uid);
      if (deleted.deleted > 0) deletedPacks += 1;
    }
  } catch {
    // A failed delete is covered by the version check at query time, and
    // the stored set below keeps the OLD value so the next manifest write
    // retries the withdrawal instead of forgetting it.
    deleteFailed = true;
  }
  try {
    if (hasPublishedColumn) {
      const stored = deleteFailed ? previousJson : JSON.stringify([...live]);
      await db
        .prepare(
          `INSERT INTO search_state (cohort_id, semester_id, category, indexed_at, doc_count, dirty, content_version, published_uids)
           VALUES (?, ?, ?, NULL, 0, 1, ?, ?)
           ON CONFLICT(cohort_id, semester_id, category) DO UPDATE SET dirty = 1, content_version = excluded.content_version, published_uids = excluded.published_uids`,
        )
        .bind(cohort, semester, category, version, stored)
        .run();
    } else {
      await db
        .prepare(
          `INSERT INTO search_state (cohort_id, semester_id, category, indexed_at, doc_count, dirty, content_version)
           VALUES (?, ?, ?, NULL, 0, 1, ?)
           ON CONFLICT(cohort_id, semester_id, category) DO UPDATE SET dirty = 1, content_version = excluded.content_version`,
        )
        .bind(cohort, semester, category, version)
        .run();
    }
  } catch {
    // No migration yet, or a transient error: the cron sweeps on its own.
    void nowMs;
  }
  return { deletedPacks };
}

/** The stored published set, or null when it cannot be trusted as one. */
function parsePublishedUids(json: string | null): Set<string> | null {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!Array.isArray(parsed) || !parsed.every((uid) => typeof uid === "string")) return null;
    return new Set(parsed);
  } catch {
    return null;
  }
}

/**
 * Bring the publication record in step with a category's manifest as it sits in
 * R2 right now.
 *
 * The admin publish flow hands its new tree to `syncPublishedState` directly.
 * A DIRECT R2 write (an operator uploading or deleting manifest bytes over the
 * multipart/upload routes) does not pass through that flow, so this reads the
 * manifest back and reconciles: without it, a withdrawal made that way would be
 * invisible to the query-time publication check until the hourly refresh, which
 * is exactly the window this whole change exists to close.
 */
export async function resyncFromManifest(env: any, category: string): Promise<{ deletedPacks: number }> {
  // The slice this resync belongs to is read inside syncPublishedState, which is
  // the one place that reconciles documents against a manifest.
  const db = env?.DB as D1Database | undefined;
  if (!db) return { deletedPacks: 0 };
  if (!(SEARCH_CATEGORIES as readonly string[]).includes(category)) return { deletedPacks: 0 };
  try {
    const read = await readObject(env, `content-manifests/${category}/manifest.json`);
    if (read.status === "error") return { deletedPacks: 0 };
    if (read.status === "missing") {
      // The manifest was deleted: nothing in this category is published.
      return await syncPublishedState(env, category, [], null, Date.now());
    }
    const manifest = JSON.parse(read.text);
    const uids = manifestPacks(manifest, category).map((p) => p.uid);
    const version = typeof manifest?.version === "number" || typeof manifest?.version === "string" ? String(manifest.version) : null;
    return await syncPublishedState(env, category, uids, version, Date.now());
  } catch {
    return { deletedPacks: 0 };
  }
}

/** Mark a category stale without a manifest in hand (the cron's own path, and
 *  tests). Kept separate from `syncPublishedState` so a caller that has no tree
 *  cannot accidentally claim a pack list it did not read. */
export interface MarkDirtyResult {
  /** Categories whose slice is now dirty. */
  marked: string[];
  /** Categories that are not searchable at all, so there is no slice to mark. */
  skipped: string[];
  /** Set when the write itself failed. A caller must log this: a dirty-mark that
   *  quietly did nothing leaves search stale after a publish with no trace. */
  error?: string;
}

export async function markSearchDirty(env: any, categories: string[], nowMs: number): Promise<MarkDirtyResult> {
  void nowMs;
  const db = env?.DB as D1Database | undefined;
  if (!db) return { marked: [], skipped: categories, error: "no_database" };
  const wanted = Array.from(new Set(categories.filter((c) => (SEARCH_CATEGORIES as readonly string[]).includes(c))));
  const skipped = categories.filter((c) => !(SEARCH_CATEGORIES as readonly string[]).includes(c));
  if (!wanted.length) return { marked: [], skipped };
  const cohort = cohortOf(env);
  // Only THIS slice goes dirty. A semester publish must not mark the batch-wide
  // slice — if it did, every semester publish would rebuild the shared content
  // too and the split would save nothing.
  const semester = semesterOf(env);
  const marked: string[] = [];
  try {
    for (const category of wanted) {
      await db
        .prepare(
          `INSERT INTO search_state (cohort_id, semester_id, category, indexed_at, doc_count, dirty) VALUES (?, ?, ?, NULL, 0, 1)
           ON CONFLICT(cohort_id, semester_id, category) DO UPDATE SET dirty = 1`,
        )
        .bind(cohort, semester, category)
        .run();
      marked.push(category);
    }
  } catch (error) {
    // Reported, never swallowed. This used to return void and catch everything,
    // so a failed write — a missing cohort row, a schema that had not been
    // migrated — looked exactly like a successful one, and search stayed stale
    // with nothing anywhere saying why.
    const message = error instanceof Error ? error.message : String(error);
    return { marked, skipped, error: message };
  }
  return { marked, skipped };
}

/* ──────────────────────────── extraction ───────────────────────────────── */

function clip(value: unknown, max: number): string {
  const text = typeof value === "string" ? value : "";
  return text.length > max ? text.slice(0, max) : text;
}

function asStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.map((v) => String(v ?? "")).filter(Boolean) : [];
}

/** True when the text carries Arabic letters — used only to label a row. */
function looksArabic(text: string): boolean {
  return /[\u0600-\u06ff]/.test(text);
}

interface PackFile {
  uid: string;
  title: string;
  path: string;
  file: string;
  lang: string | null;
}

/**
 * One question as the index sees it.
 *
 * The stem is the title column because a stem match is the strongest signal a
 * student gave us ("the question about…"). Options, explanation, tags, chapter
 * and the pack title go to the body column, which bm25 weights lower — an
 * explanation that mentions potassium must not outrank a stem about it.
 */
export function questionDoc(input: {
  category: string;
  packUid: string;
  packTitle: string;
  itemId: string | null;
  itemIndex: number | null;
  stem: string;
  options: string[];
  explanation?: string | null;
  tags?: string[];
  chapter?: string | null;
  difficulty?: unknown;
  passage?: string | null;
  lang?: string | null;
}): SearchDocInput | null {
  const stem = clip(input.stem, MAX_TITLE_CHARS).trim();
  if (!stem) return null;
  const bodyParts = [
    input.options.join(" "),
    input.explanation ?? "",
    (input.tags ?? []).join(" "),
    input.chapter ?? "",
    input.passage ? clip(input.passage, 1500) : "",
    input.packTitle,
    typeof input.difficulty === "number" || typeof input.difficulty === "string" ? String(input.difficulty) : "",
  ];
  const body = clip(bodyParts.filter(Boolean).join(" \n"), MAX_BODY_CHARS);
  const identity = input.itemId ?? `#${input.itemIndex ?? 0}`;
  return {
    docKey: `question:${input.category}:${input.packUid}:${identity}`,
    kind: "question",
    category: input.category,
    packUid: input.packUid,
    packTitle: input.packTitle,
    itemId: input.itemId,
    itemIndex: input.itemIndex,
    lang: input.lang ?? (looksArabic(stem) ? "ar" : "en"),
    title: stem,
    body,
    snippet: clip(stem, 1200),
  };
}

/**
 * One flashcard or OSCE station as the index sees it.
 *
 * Same document shape as a question, with two differences that matter:
 *
 * 1. `kind` names the item type, because a card or a station cannot be opened
 *    directly — its hit lands on the deck. Consumers use it to say so instead of
 *    implying the result IS the item.
 * 2. Only the face a student sees before answering is indexed. A flashcard's
 *    back is the answer; an OSCE station's `hiddenProfile` (the diagnosis and
 *    key symptoms) and its rubric are the scoring key; a written prompt's
 *    `modelAnswer` and rubric are the answer. Indexing any of those would make
 *    the answer findable by searching for it, so they never reach `body`.
 */
/**
 * Strip cloze markup to a blank marker.
 *
 * A cloze card's stored text carries its answers inline:
 * "…treated with {{c1::digoxin immune Fab}}". Indexing that text verbatim makes
 * the hidden term findable — searching the answer returns the card that tests
 * it, and the snippet shows it. So the markup is removed before the text can
 * become a title, a body or a snippet.
 *
 * The pattern is the app's own cloze parser (`clozeIndices` in
 * src/lib/osler/flashcard-card.ts), not a second dialect of it: same groups,
 * same optional hint. A test pins the two against each other.
 */
const CLOZE_PATTERN = /\{\{c(\d+)::([\s\S]*?)(?:::([\s\S]*?))?\}\}/g;

export function stripCloze(text: string): string {
  return text.replace(CLOZE_PATTERN, "[…]");
}

export function deckItemDoc(input: {
  kind: "card" | "station";
  category: string;
  packUid: string;
  packTitle: string;
  itemId: string | null;
  itemIndex: number | null;
  title: string;
  extra?: Array<string | null | undefined>;
  lang?: string | null;
}): SearchDocInput | null {
  const title = clip(input.title, MAX_TITLE_CHARS).trim();
  if (!title) return null;
  const body = clip(
    [...(input.extra ?? []).filter((v): v is string => Boolean(v && String(v).trim())), input.packTitle].join(" \n"),
    MAX_BODY_CHARS,
  );
  const identity = input.itemId ?? `#${input.itemIndex ?? 0}`;
  return {
    docKey: `${input.kind}:${input.category}:${input.packUid}:${identity}`,
    kind: input.kind,
    category: input.category,
    packUid: input.packUid,
    packTitle: input.packTitle,
    itemId: input.itemId,
    itemIndex: input.itemIndex,
    lang: input.lang ?? (looksArabic(title) ? "ar" : "en"),
    title,
    body,
    snippet: clip(title, 1200),
  };
}

/**
 * Documents from one published pack file.
 *
 * Only `questions` and `passages[].questions` are read in this slice. Written
 * prompts, flashcard faces and OSCE stations are searchable content in
 * principle and are deliberately not indexed yet: each needs its own answer to
 * "what does a hit open", and a hit that opens the wrong place is worse than no
 * hit.
 */
export function extractPackDocuments(
  data: any,
  meta: { category: string; packUid: string; packTitle: string; lang: string | null },
): SearchDocInput[] {
  return extractPackDocumentsDetailed(data, meta).docs;
}

/**
 * The extractor, with the cap reported rather than swallowed.
 *
 * `capped` is true when the pack declared more items than MAX_DOCS_PER_PACK, so
 * the caller can record that part of this pack is not searchable. Without it
 * the sweep looked complete while silently dropping the tail of a large deck.
 */
export function extractPackDocumentsDetailed(
  data: any,
  meta: { category: string; packUid: string; packTitle: string; lang: string | null },
): { docs: SearchDocInput[]; capped: boolean } {
  // No path to the index from an excluded category — see SEARCH_EXCLUDED.
  if ((SEARCH_EXCLUDED as readonly string[]).includes(meta.category)) return { docs: [], capped: false };
  const docs: SearchDocInput[] = [];
  // The flag is set WHERE the drop happens, not re-derived from a count
  // alongside the extractor: a passage's questions are flattened into the same
  // document list, so any outside count gets the shape wrong (a pack of 2,500
  // questions inside one passage is 2,500 documents, not one).
  let capped = false;
  const push = (doc: SearchDocInput | null) => {
    if (!doc) return;
    if (docs.length >= MAX_DOCS_PER_PACK) {
      capped = true;
      return;
    }
    docs.push(doc);
  };

  if (Array.isArray(data?.questions)) {
    data.questions.forEach((q: any, i: number) => {
      push(
        questionDoc({
          category: meta.category,
          packUid: meta.packUid,
          packTitle: meta.packTitle,
          itemId: q?.id != null ? String(q.id) : null,
          itemIndex: i + 1,
          stem: String(q?.question ?? q?.stem ?? ""),
          options: asStringList(q?.options),
          explanation: q?.explanation ?? null,
          tags: asStringList(q?.tags),
          chapter: q?.chapter ?? null,
          difficulty: q?.difficulty,
          lang: meta.lang,
        }),
      );
    });
  }

  if (Array.isArray(data?.passages)) {
    data.passages.forEach((p: any, pi: number) => {
      const passage = String(p?.content ?? p?.passage ?? "");
      const questions = Array.isArray(p?.questions) ? p.questions : [];
      questions.forEach((q: any, qi: number) => {
        const id = q?.id != null ? String(q.id) : `${p?.id ?? pi + 1}-${qi + 1}`;
        push(
          questionDoc({
            category: meta.category,
            packUid: meta.packUid,
            packTitle: meta.packTitle,
            itemId: id,
            itemIndex: qi + 1,
            stem: String(q?.question ?? q?.stem ?? ""),
            options: asStringList(q?.options),
            explanation: q?.explanation ?? null,
            tags: asStringList(q?.tags),
            chapter: q?.chapter ?? null,
            difficulty: q?.difficulty,
            passage,
            lang: meta.lang,
          }),
        );
      });
    });
  }

  // Flashcards: the front face (or the cloze text) is the title, the tags and
  // subdeck are ranking material. The BACK face is the answer and is never
  // indexed.
  if (Array.isArray(data?.cards)) {
    data.cards.forEach((card: any, i: number) => {
      // A cloze card's text is the only face it has, and it carries the answers
      // in markup — strip them before anything is indexed (see stripCloze).
      const face = String(card?.front ?? card?.text ?? "");
      const front = card?.front != null ? face : stripCloze(face);
      push(
        deckItemDoc({
          kind: "card",
          category: meta.category,
          packUid: meta.packUid,
          packTitle: meta.packTitle,
          itemId: card?.id != null ? String(card.id) : null,
          itemIndex: i + 1,
          title: front,
          extra: [asStringList(card?.tags).join(" ")],
          lang: meta.lang,
        }),
      );
    });
  }

  // OSCE stations: title plus the task the candidate is given. The hidden
  // profile, the patient's opening and the rubric are the answer and are never
  // indexed — a station must not be findable by searching its diagnosis.
  if (Array.isArray(data?.stations)) {
    data.stations.forEach((station: any, i: number) => {
      push(
        deckItemDoc({
          kind: "station",
          category: meta.category,
          packUid: meta.packUid,
          packTitle: meta.packTitle,
          itemId: station?.id != null ? String(station.id) : null,
          itemIndex: i + 1,
          title: String(station?.title ?? ""),
          extra: [station?.task, station?.specialty, station?.type],
          lang: meta.lang,
        }),
      );
    });
  }

  return { docs, capped };
}

/** Every leaf pack in a category manifest, with the data files it owns. */
export function manifestPacks(manifest: any, category: string): PackFile[] {
  const out: PackFile[] = [];
  const walk = (nodes: any[]) => {
    for (const node of nodes ?? []) {
      const files = Array.isArray(node?.files) ? node.files.filter((f: unknown) => typeof f === "string") : [];
      const children = Array.isArray(node?.items) ? node.items : [];
      if (files.length && node?.uid) {
        const path = typeof node?.path === "string" ? node.path.replace(/^\/+/, "") : "";
        for (const file of files) {
          if (!/\.json$/i.test(file) || /\.meta\.json$/i.test(file)) continue;
          out.push({
            uid: String(node.uid),
            title: String(node.title ?? ""),
            path,
            file,
            lang: typeof node?.lang === "string" ? node.lang : null,
          });
        }
      }
      if (children.length) walk(children);
      void category;
    }
  };
  walk(Array.isArray(manifest?.items) ? manifest.items : []);
  return out;
}

/* ──────────────────────────── the sweep ────────────────────────────────── */

export interface RefreshResult {
  category: string;
  packs: number;
  documents: number;
  deletedPacks: number;
  /** False when the op budget or the D1 write cap ran out; the category
   *  stays dirty and the next pass resumes from the remaining delta. */
  complete: boolean;
  /** Billed D1 rows this pass wrote, charged to the ledger at the real
   *  `meta.rows_written`. Bounded by the ledger's write cap: a refresh that
   *  cannot finish inside it stops partial instead of billing past it. */
  rowsWritten: number;
  /** Packs that declared more items than the per-pack cap and were indexed
   *  partially. Non-zero means part of those packs is not searchable, and the
   *  state row records it rather than reporting a clean sweep. */
  cappedPacks: number;
  /** Question references written to the category's qid index by this pass.
   *  Zero on a partial pass: the index is only written when the pass reached
   *  every pack, because a half-built index answers "not found" for questions
   *  that do exist. */
  refs?: number;
  error?: string;
}

/**
 * Read one R2 object, keeping "there is no such object" apart from "the read
 * failed".
 *
 * That distinction is load-bearing. A missing manifest means nothing is
 * published in this category, which is a legitimate empty index. A FAILED read
 * means we do not know what is published, and treating it as empty is how an
 * index gets wiped (or, worse, left alone while the state row claims zero).
 */
type ObjectRead = { status: "ok"; text: string } | { status: "missing" } | { status: "error" };

async function readObject(env: any, key: string): Promise<ObjectRead> {
  if (!env?.CONTENT) return { status: "error" };
  try {
    const obj = await env.CONTENT.get(key);
    if (!obj) return { status: "missing" };
    if (typeof obj.size === "number" && obj.size > MAX_PACK_BYTES) return { status: "error" };
    return { status: "ok", text: await obj.text() };
  } catch {
    return { status: "error" };
  }
}

/**
 * Estimated billed rows per document mutation, for checking the write cap
 * BEFORE a chunk runs. Measured against a real D1: inserting a document
 * (search_docs row + its indexes + the FTS row) bills ~5 rows, deleting one
 * ~2. The estimates sit above the measurements so the pre-check errs toward
 * stopping early; the ledger is then charged the real `meta.rows_written`,
 * so the accounting itself never relies on the estimate.
 */
const DOC_INSERT_ESTIMATE = 6;
const DOC_UPDATE_ESTIMATE = 6;
const DOC_DELETE_ESTIMATE = 3;

/** True when one more chunk estimated at `estimate` billed rows fits under
 *  `writeWall`. A pass that has written nothing yet always runs one chunk:
 *  a cap smaller than one chunk must still make progress, or the index
 *  would stay dirty forever without ever moving. */
function writeChunkFits(ledger: OpLedger, writeWall: number, estimate: number): boolean {
  const written = ledger.rowsWritten ?? 0;
  return written === 0 || written + estimate <= writeWall;
}

/**
 * Delete a pack's documents, optionally only the first `maxDocs` of them.
 *
 * The bounded form is what the refresh uses for orphan/withdrawn packs: the
 * remainder stays for the next pass, which finds it again by the same query.
 * The unbounded form is withdrawal at publish time (`syncPublishedState`),
 * where leaving a withdrawn stem searchable to save rows is not a trade
 * this code makes. Returns how many documents were deleted and how many
 * remain — exact for the unbounded form; for the bounded form `remaining`
 * is only a lower bound (the id lookup is LIMITed to one past the budget,
 * so a backlog draining over several rounds is not re-scanned whole every
 * round just to delete a budget-sized slice). As a boolean — is anything
 * left — it is exact, and that is all the refresh callers ask.
 */
async function deletePackDocs(
  db: D1Database,
  cohort: string,
  semester: string,
  category: string,
  packUid: string,
  opts?: { ledger?: OpLedger; maxDocs?: number },
): Promise<{ deleted: number; remaining: number }> {
  const semesterSql = semester ? "semester_id = ?" : "semester_id IS NULL";
  const semesterBinds = semester ? [semester] : [];
  const limitSql = opts?.maxDocs == null ? "" : " LIMIT ?";
  const limitBinds = opts?.maxDocs == null ? [] : [Math.max(0, opts.maxDocs) + 1];
  const ids = await db
    .prepare(`SELECT id FROM search_docs WHERE cohort_id = ? AND ${semesterSql} AND category = ? AND pack_uid = ? ORDER BY id${limitSql}`)
    .bind(cohort, ...semesterBinds, category, packUid, ...limitBinds)
    .all<{ id: number }>();
  const rows = ids.results ?? [];
  const target = opts?.maxDocs == null ? rows : rows.slice(0, Math.max(0, opts.maxDocs));
  if (!target.length) return { deleted: 0, remaining: rows.length };
  // FTS rows first, the documents last: deleting the documents first meant a
  // mid-delete failure left orphan FTS rows that a retry could no longer
  // find, because the retry's id lookup reads search_docs. This order keeps
  // a failed delete retryable.
  for (let i = 0; i < target.length; i += BATCH_SIZE) {
    const chunk = target.slice(i, i + BATCH_SIZE);
    const ftsResults = await db.batch(chunk.map((r) => db.prepare(`DELETE FROM search_fts WHERE rowid = ?`).bind(r.id)));
    if (opts?.ledger) chargeRowsWritten(opts.ledger, ftsResults as any, DOC_DELETE_ESTIMATE);
    const docResults = await db.batch(chunk.map((r) => db.prepare(`DELETE FROM search_docs WHERE id = ?`).bind(r.id)));
    if (opts?.ledger) chargeRowsWritten(opts.ledger, docResults as any, DOC_DELETE_ESTIMATE);
  }
  return { deleted: target.length, remaining: rows.length - target.length };
}

interface ExistingDoc {
  id: number;
  doc_key: string;
  kind: string;
  pack_title: string;
  item_id: string | null;
  item_index: number | null;
  lang: string | null;
  title: string;
  title_fold: string;
  snippet: string;
  fts_title: string | null;
  fts_body: string | null;
}

/** One document prepared for comparison and writing: every stored field,
 *  computed once. The FTS body is part of the comparison — it is the only
 *  place the indexed body text lives, and skipping it would leave an edited
 *  explanation searchable under its old words forever. */
interface PreparedDoc {
  doc: SearchDocInput;
  scopedKey: string;
  titleFold: string;
  ftsBody: string;
}

function prepareDoc(cohort: string, semester: string, doc: SearchDocInput, useWasm: boolean): PreparedDoc {
  // Batch indexing is the one place the Rust/WASM kernel may run, and only
  // when the instance opted in (SEARCH_INDEX_WASM, read in
  // refreshCategoryWithinDailyBudget). A null from the kernel — lone
  // surrogates, a module that would not instantiate, a trap — is the
  // TypeScript fold for that document, never an indexing failure. Query
  // folding and snippets never take this path: they are microseconds
  // against a D1 query, and search-normalise.ts stays their one behaviour.
  const body = `${doc.title} ${doc.body}`;
  return {
    doc,
    scopedKey: scopedDocKey(cohort, semester, doc.docKey),
    titleFold: (useWasm ? wasmFoldText(doc.title) : null) ?? foldText(doc.title),
    ftsBody: (useWasm ? wasmIndexText(body) : null) ?? indexText(body),
  };
}

function docUnchanged(existing: ExistingDoc, prepared: PreparedDoc): boolean {
  const { doc } = prepared;
  return (
    existing.kind === doc.kind &&
    existing.pack_title === doc.packTitle &&
    existing.item_id === doc.itemId &&
    existing.item_index === doc.itemIndex &&
    existing.lang === doc.lang &&
    existing.title === doc.title &&
    existing.title_fold === prepared.titleFold &&
    existing.snippet === doc.snippet &&
    existing.fts_title === prepared.titleFold &&
    existing.fts_body === prepared.ftsBody
  );
}

/**
 * Bring one pack's documents in step with the pack file, writing only the
 * delta.
 *
 * This used to delete the pack's documents and re-insert them whole, on the
 * reasoning that a pack is small. A category is not: ~7,800 documents meant
 * every hourly pass billed ~50K D1 rows written (documents, indexes and FTS
 * rows, deleted and re-inserted), threw part-way through, never wrote its
 * state row, and repeated the identical rebuild the next hour. Now an
 * unchanged document is not touched at all — a steady-state refresh writes
 * the state row and nothing else — a changed one is updated in place, and
 * only genuinely new or removed documents are inserted or deleted.
 *
 * Mutations run in chunks checked against the ledger's write cap before
 * each chunk. Stopping mid-pack is safe and resumable: what landed compares
 * unchanged next pass, so the next pass writes only what is still missing.
 * `complete` is false when the cap stopped the pack short.
 */
async function syncPackDocs(
  db: D1Database,
  cohort: string,
  semester: string,
  category: string,
  packUid: string,
  docs: SearchDocInput[],
  nowMs: number,
  ledger: OpLedger,
  writeWall: number,
  useWasm: boolean,
): Promise<{ documents: number; complete: boolean; delta: number }> {
  const semesterSql = semester ? "semester_id = ?" : "semester_id IS NULL";
  const semesterBinds = semester ? [semester] : [];
  const existingRows = await db
    .prepare(
      `SELECT d.id, d.doc_key, d.kind, d.pack_title, d.item_id, d.item_index, d.lang, d.title, d.title_fold, d.snippet,
              f.title AS fts_title, f.body AS fts_body
       FROM search_docs d LEFT JOIN search_fts f ON f.rowid = d.id
       WHERE d.cohort_id = ? AND d.${semesterSql} AND d.category = ? AND d.pack_uid = ?`,
    )
    .bind(cohort, ...semesterBinds, category, packUid)
    .all<ExistingDoc>();
  const existing = new Map<string, ExistingDoc>();
  for (const row of existingRows.results ?? []) existing.set(row.doc_key, row);

  // A pack file that repeats an item id produced duplicate doc_keys, which
  // the old delete-then-insert turned into a UNIQUE failure that emptied the
  // pack. Last occurrence wins, deterministically.
  const wanted = new Map<string, PreparedDoc>();
  for (const doc of docs) {
    const prepared = prepareDoc(cohort, semester, doc, useWasm);
    wanted.set(prepared.scopedKey, prepared);
  }

  const inserts: PreparedDoc[] = [];
  const updates: Array<{ id: number; prepared: PreparedDoc }> = [];
  let unchanged = 0;
  for (const prepared of wanted.values()) {
    const row = existing.get(prepared.scopedKey);
    if (!row) inserts.push(prepared);
    else if (docUnchanged(row, prepared)) unchanged += 1;
    else updates.push({ id: row.id, prepared });
  }
  const deletes: number[] = [];
  for (const [key, row] of existing) {
    if (!wanted.has(key)) deletes.push(row.id);
  }

  let applied = unchanged;
  let delta = 0;
  const runChunks = async <T,>(
    items: T[],
    estimatePerItem: number,
    countAsDocuments: boolean,
    run: (chunk: T[]) => Promise<void>,
    deltaPerItem = 0,
  ): Promise<boolean> => {
    let i = 0;
    while (i < items.length) {
      // Size the chunk to the write budget that is left, so the tail of a
      // pass spends the cap instead of stopping a whole chunk short of it —
      // and so a small share still moves at least one document.
      const remaining = writeWall - (ledger.rowsWritten ?? 0);
      const affordable = Math.floor(remaining / estimatePerItem);
      if (affordable <= 0 && (ledger.rowsWritten ?? 0) > 0) return false;
      const size = Math.min(BATCH_SIZE, Math.max(1, affordable));
      const chunk = items.slice(i, i + size);
      if (!writeChunkFits(ledger, writeWall, chunk.length * estimatePerItem)) return false;
      await run(chunk);
      if (countAsDocuments) applied += chunk.length;
      delta += chunk.length * deltaPerItem;
      i += chunk.length;
    }
    return true;
  };

  // Deletes first: a removed question stops being searchable even if the
  // cap then stops the inserts behind it.
  const deletesDone = await runChunks(deletes, DOC_DELETE_ESTIMATE, false, async (chunk) => {
    const ftsResults = await db.batch(chunk.map((id) => db.prepare(`DELETE FROM search_fts WHERE rowid = ?`).bind(id)));
    chargeRowsWritten(ledger, ftsResults as any, DOC_DELETE_ESTIMATE);
    const docResults = await db.batch(chunk.map((id) => db.prepare(`DELETE FROM search_docs WHERE id = ?`).bind(id)));
    chargeRowsWritten(ledger, docResults as any, DOC_DELETE_ESTIMATE);
  }, -1);
  if (!deletesDone) return { documents: applied, complete: false, delta };

  const updatesDone = await runChunks(updates, DOC_UPDATE_ESTIMATE, true, async (chunk) => {
    const update = db.prepare(
      `UPDATE search_docs SET kind = ?, pack_title = ?, item_id = ?, item_index = ?, lang = ?, title = ?, title_fold = ?, snippet = ?, updated_at = ?
       WHERE id = ?`,
    );
    const docResults = await db.batch(
      chunk.map(({ id, prepared }) =>
        update.bind(
          prepared.doc.kind,
          prepared.doc.packTitle,
          prepared.doc.itemId,
          prepared.doc.itemIndex,
          prepared.doc.lang,
          prepared.doc.title,
          prepared.titleFold,
          prepared.doc.snippet,
          nowMs,
          id,
        ),
      ),
    );
    chargeRowsWritten(ledger, docResults as any, DOC_UPDATE_ESTIMATE);
    // The FTS row is replaced, not updated in place: an UPDATE on an FTS5
    // table is a delete plus an insert internally, and writing it as one
    // statement keeps the rowid — and therefore the document — the same.
    // A document whose FTS row was missing (fts_title null in the diff) is
    // repaired by the same path.
    const ftsResults = await db.batch(
      chunk.map(({ id, prepared }) =>
        db.prepare(`INSERT OR REPLACE INTO search_fts (rowid, title, body) VALUES (?, ?, ?)`).bind(id, prepared.titleFold, prepared.ftsBody),
      ),
    );
    chargeRowsWritten(ledger, ftsResults as any, DOC_UPDATE_ESTIMATE);
    const failed = [...(docResults as any[]), ...(ftsResults as any[])].find((r) => r && r.success === false);
    if (failed) throw new Error(`search index write failed: ${failed.error ?? "unknown"}`);
  });
  if (!updatesDone) return { documents: applied, complete: false, delta };

  const insertsDone = await runChunks(inserts, DOC_INSERT_ESTIMATE, true, async (chunk) => {
    const insert = db.prepare(
      `INSERT INTO search_docs
        (doc_key, kind, category, cohort_id, semester_id, pack_uid, pack_title, item_id, item_index, lang, title, title_fold, snippet, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const results = await db.batch(
      chunk.map(({ doc, scopedKey, titleFold }) =>
        insert.bind(
          scopedKey,
          doc.kind,
          doc.category,
          cohort,
          semester || null,
          doc.packUid,
          doc.packTitle,
          doc.itemId,
          doc.itemIndex,
          doc.lang,
          doc.title,
          titleFold,
          doc.snippet,
          nowMs,
        ),
      ),
    );
    chargeRowsWritten(ledger, results as any, DOC_INSERT_ESTIMATE);
    const ids = (results as any[]).map((r) => Number(r?.meta?.last_row_id ?? 0));
    if (ids.some((id) => !id)) throw new Error("search index write returned no row id");
    const ftsResults = await db.batch(
      chunk.map((prepared, index) =>
        db.prepare(`INSERT INTO search_fts (rowid, title, body) VALUES (?, ?, ?)`).bind(ids[index], prepared.titleFold, prepared.ftsBody),
      ),
    );
    chargeRowsWritten(ledger, ftsResults as any, DOC_INSERT_ESTIMATE);
    // A statement that silently did nothing would leave a document with no
    // index row: searchable never, invisible forever. Fail loudly instead.
    // The documents that did land stay: the next pass diffs against them
    // and writes only the rest, which is the resume this design is for.
    const failed = [...(results as any[]), ...(ftsResults as any[])].find((r) => r && r.success === false);
    if (failed) throw new Error(`search index write failed: ${failed.error ?? "unknown"}`);
  }, 1);
  return { documents: applied, complete: insertsDone, delta };
}

/** `daily_counters` name for the search refresh's daily write budget. One
 *  counter for the whole instance — every cohort, category and caller
 *  (hourly cron, admin reindex) charges the same row, because the D1 write
 *  quota it protects is the account's, not a cohort's. */
export const SEARCH_REFRESH_DAILY_COUNTER = "search_refresh";

/**
 * Refresh one category under BOTH write bounds: the per-pass ledger cap
 * (`searchRowsWrittenPerPass`, shared across a sweep) and the daily cap
 * (`searchRowsWrittenPerDay`).
 *
 * The daily cap exists because the per-pass cap does not bound a day. The
 * hourly cron runs 24 passes; at the paid per-pass cap that is 600,000
 * billed rows a day from the index alone, and before the cron shared one
 * ledger across cohorts each cohort got its own per-pass cap on top of
 * that. A first build on a misconfigured instance (paid limits opened on a
 * free Cloudflare account) could therefore spend the free tier's whole
 * 100K-row day several times over before anyone looked.
 *
 * Shape: read today's counter before the pass and fold what is left of it
 * into the pass's write wall, then charge the counter the pass's REAL
 * billed rows (`meta.rows_written`, via the ledger) after it — per
 * category, so a sweep that stops mid-way has already accounted for every
 * category that landed. Exhausted means untouched: no manifest read, no
 * state write, the category stays dirty and tomorrow's pass resumes from
 * the delta. Like the other daily caps this is advisory under concurrency
 * (two simultaneous passes can each spend what the other had not yet
 * charged); the cron's shared ledger is what keeps the scheduled path
 * exact, and an admin click is one pass at a time.
 */
export async function refreshCategory(
  env: any,
  category: string,
  opts?: { nowMs?: number; ledger?: OpLedger; wall?: number; writeWall?: number; semester?: string },
): Promise<RefreshResult> {
  const result: RefreshResult = { category, packs: 0, documents: 0, deletedPacks: 0, complete: true, cappedPacks: 0, rowsWritten: 0 };
  if (!env?.DB) return { ...result, complete: false, error: "no_database" };
  if (!env?.CONTENT) return { ...result, complete: false, error: "no_content_storage" };
  const nowMs = opts?.nowMs ?? Date.now();
  const ledger = ensureWriteLedger(opts?.ledger ?? ledgerFrom(env), env);
  const writtenAtStart = ledger.rowsWritten ?? 0;
  const dailyCap = planLimits().searchRowsWrittenPerDay;
  const usedToday = await readDailyCounter(env, SEARCH_REFRESH_DAILY_COUNTER, nowMs);
  const remainingToday = dailyCap - usedToday;
  if (remainingToday <= 0) {
    return { ...result, complete: false, error: "daily_budget" };
  }
  // The daily remainder is a wall on the shared ledger, in the same units
  // as the per-pass share the caller computed: whichever is smaller wins.
  const writeWall = Math.min(opts?.writeWall ?? Number.POSITIVE_INFINITY, writtenAtStart + remainingToday);
  try {
    return await refreshCategoryWithinDailyBudget(env, category, { ...opts, nowMs, ledger, writeWall });
  } finally {
    const charged = (ledger.rowsWritten ?? 0) - writtenAtStart;
    if (charged > 0) await bumpDailyCounter(env, SEARCH_REFRESH_DAILY_COUNTER, charged, nowMs);
  }
}

/**
 * Rebuild one category from what is published right now.
 *
 * The manifest is the source of truth for what exists, so a pack that was
 * unpublished, renamed or deleted simply is not in the list — and its documents
 * are deleted by the reconcile at the end. Withdrawal does not wait for this
 * (see `syncPublishedState`); this is what makes the index catch up on what was
 * ADDED.
 *
 * Three endings, kept apart on purpose:
 *   - complete:    every pack indexed, orphans deleted, state clean;
 *   - partial:     the op budget or the D1 write cap ran out. What landed is
 *                  real, the category stays dirty, `doc_count` is the previous
 *                  count adjusted by this pass's insert/delete delta (no
 *                  recount — that bills the whole slice in rows read), and
 *                  `indexed_at` is NOT moved forward —
 *                  saying "indexed just now" when half the category was
 *                  skipped is a lie the admin panel would repeat. The next
 *                  pass diffs against what landed and writes only the rest,
 *                  so a category too large for one pass completes over
 *                  several instead of restarting (and re-billing) each time;
 *   - failed:      an exception. The previous `indexed_at` is preserved, the
 *                  doc count keeps the delta that landed before the failure,
 *                  the error is recorded, and the category stays dirty.
 */
async function refreshCategoryWithinDailyBudget(
  env: any,
  category: string,
  opts?: { nowMs?: number; ledger?: OpLedger; wall?: number; writeWall?: number; semester?: string },
): Promise<RefreshResult> {
  const db = env?.DB as D1Database | undefined;
  const result: RefreshResult = { category, packs: 0, documents: 0, deletedPacks: 0, complete: true, cappedPacks: 0, rowsWritten: 0 };
  if (!db) return { ...result, complete: false, error: "no_database" };
  if (!env?.CONTENT) return { ...result, complete: false, error: "no_content_storage" };
  const nowMs = opts?.nowMs ?? Date.now();
  const ledger = ensureWriteLedger(opts?.ledger ?? ledgerFrom(env), env);
  const writtenAtStart = ledger.rowsWritten ?? 0;
  let docDelta = 0;
  const reserve = opReserve(ledger.cap);
  // How far this pass may spend. The default is the ledger's own wall; a
  // caller sweeping several categories passes a smaller one so a single large
  // category cannot eat the whole sweep (see refreshDirtyCategories).
  const wall = opts?.wall ?? ledger.cap - reserve;
  // The same share, in billed D1 rows written. This is the bound that was
  // missing: the op ledger counted pack reads, and one pack read could fan
  // out into thousands of document writes.
  const writeWall = Math.min(opts?.writeWall ?? Number.POSITIVE_INFINITY, ledger.rowsWriteCap ?? Number.POSITIVE_INFINITY);
  const cohort = cohortOf(env);
  // The slice this pass rebuilds. "" is the batch-wide slice, which a semester
  // publish never marks dirty — if it did, every semester publish would rebuild
  // the shared content too and the split would save nothing.
  const semester = opts?.semester ?? semesterOf(env);
  const semesterSql = semester ? "semester_id = ?" : "semester_id IS NULL";
  const semesterBinds = semester ? [semester] : [];
  const previous = await readStateRow(db, cohort, semester, category);
  // Set once the manifest is read and progress loaded; the partial and
  // error endings flush through it (see the pack loop).
  let flushProgress: (() => Promise<void>) | null = null;

  try {
    ledger.used += 1;
    const raw = await readObject(env, `content-manifests/${category}/manifest.json`);
    if (raw.status === "error") {
      // We do not know what is published. Touch nothing, say so, stay dirty.
      throw new Error(`manifest for ${category} could not be read`);
    }
    if (raw.status === "missing") {
      // Nothing is published in this category any more. That is not "indexed,
      // zero documents, all good": whatever rows are still here belong to packs
      // nobody publishes, so they go. Leaving them behind a zero count is how a
      // withdrawn pack stayed searchable while the state claimed otherwise.
      // Which packs hold documents, by skip-scan: the GROUP BY form read
      // every document in the slice on every round the backlog took to
      // drain, and its counts only fed the partial doc_count below —
      // which the delete delta carries just as honestly (see there).
      const indexedPacks = await indexedPackUids(db, cohort, semester, category);
      // Bounded like every other write in the pass: deleting a whole
      // category's documents in one hourly run is the same quota burn as
      // rebuilding it. What the cap defers stays dirty and the next pass
      // deletes the rest; the query-time publication check keeps withdrawn
      // packs unsearchable in the meantime. "Has the pass written anything"
      // is measured on the shared ledger's total, as in syncPackDocs — not
      // from this category's start, or a ledger an earlier category already
      // spent would still let every later category delete one batch past
      // the cap. Only a pass that has written nothing at all deletes a
      // batch anyway, so a cap smaller than a batch still makes progress.
      let remainingPacks = 0;
      let deletedDocs = 0;
      for (const packUid of indexedPacks) {
        const budgetDocs = Math.floor(Math.max(0, writeWall - (ledger.rowsWritten ?? 0)) / DOC_DELETE_ESTIMATE);
        if (budgetDocs <= 0 && (ledger.rowsWritten ?? 0) > 0) {
          remainingPacks += 1;
          continue;
        }
        const deleted = await deletePackDocs(db, cohort, semester, category, packUid, {
          ledger,
          maxDocs: budgetDocs > 0 ? budgetDocs : BATCH_SIZE,
        });
        if (deleted.deleted > 0) result.deletedPacks += 1;
        deletedDocs += deleted.deleted;
        // The bounded delete's `remaining` is a lower bound by design;
        // as a boolean — is this pack done — it is exact.
        if (deleted.remaining > 0) remainingPacks += 1;
      }
      // The reference index goes with the documents: left behind, it would
      // keep resolving numbers into packs nobody publishes, and no later
      // pass would rewrite it while the manifest stays missing. It is
      // cleared even on a partial delete — it names withdrawn packs, which
      // is a leak, not a freshness lag. The put runs before the state
      // write, as on the complete path, so a failure here leaves the
      // category dirty and the next sweep retries.
      ledger.used += 1;
      await clearQidIndex(env, category);
      // Resume progress goes too, even on a partial delete: it claims packs
      // are synced, and this branch is deleting their documents. A manifest
      // that reappears with the same version must re-diff, not skip packs
      // whose rows this pass removed.
      await clearRefreshProgress(db, cohort, semester, category, ledger);
      result.refs = 0;
      result.rowsWritten = (ledger.rowsWritten ?? 0) - writtenAtStart;
      if (remainingPacks > 0) {
        result.complete = false;
        // The partial doc_count rides the delete delta off the previous
        // count, like every other partial ending — no slice scan per
        // round. The one case with no baseline to ride (documents exist
        // but the state row never counted them, or the count drifted
        // under what was deleted) pays a single COUNT to establish it;
        // the rounds after that ride the delta again.
        let remainingDocs = Number(previous?.doc_count ?? 0) - deletedDocs;
        if (remainingDocs <= 0) {
          const counted = await db
            .prepare(`SELECT COUNT(*) AS n FROM search_docs WHERE cohort_id = ? AND ${semesterSql} AND category = ?`)
            .bind(cohort, ...semesterBinds, category)
            .first<{ n: number }>();
          remainingDocs = Number(counted?.n ?? 0);
        }
        await writeState(db, cohort, semester, category, previous?.indexed_at ?? null, remainingDocs, "partial", true, null, 0, ledger);
        result.rowsWritten = (ledger.rowsWritten ?? 0) - writtenAtStart;
        return result;
      }
      await writeState(db, cohort, semester, category, nowMs, 0, null, false, null, 0, ledger, []);
      result.rowsWritten = (ledger.rowsWritten ?? 0) - writtenAtStart;
      return result;
    }
    let manifest: any;
    try {
      manifest = JSON.parse(raw.text);
    } catch {
      throw new Error(`manifest for ${category} is not valid JSON`);
    }
    const packs = manifestPacks(manifest, category);
    const seen = new Set<string>();
    // Question references for the category's qid index, collected from the
    // pack bodies this pass reads anyway (see qid-index.ts). Packs skipped
    // via resume progress contribute the refs stored when they synced.
    const refs: QuestionRef[] = [];
    const version = typeof manifest?.version === "number" || typeof manifest?.version === "string" ? String(manifest.version) : null;

    // Resume where the last round stopped. A slice too big for one pass
    // (write cap or op wall) stays dirty for several rounds, and every
    // round used to re-read every pack body from R2 and re-run the
    // per-pack document diff — a SELECT of each already-indexed document
    // plus its FTS row — for packs that were fully synced, just to
    // discover they were unchanged. The writes were delta-only; the reads
    // were not. Measured locally on a 20-pack × 100-document slice under
    // an 800-row write cap: 11 passes, 24,231 rows read and 130 pack-body
    // reads to index 20 packs. Progress is persisted per pack (migration
    // 0064) keyed by the manifest version plus a fingerprint of the pack
    // list, so any publish invalidates it and the next sweep diffs in
    // full, while rounds against an unchanged manifest skip done packs
    // for the price of one small SELECT. Null means the table is not
    // there yet (migration unapplied): the pass behaves as it did before.
    const progressKey = refreshProgressKey(version, packs);
    const progress = await loadRefreshProgress(db, cohort, semester, category, progressKey);
    const skippedKeys: string[] = [];
    // Packs this pass syncs are buffered, not written one by one: progress
    // only earns its rows when the pass ends partial (or fails), because a
    // pass that completes clears it again — recording then clearing would
    // bill two rows per pack on every steady-state refresh, the idle burn
    // this whole path exists to avoid. A hard isolate kill mid-pass loses
    // the buffer and the next round re-diffs, which is the old behaviour.
    const pendingProgress: Array<{ pack: PackFile; documents: number; capped: boolean; refs: QuestionRef[] }> = [];
    // Progress rows are writes too, so the document sync stops one row per
    // pack short of the wall: recording (partial ending) or clearing
    // (complete ending) the progress then stays inside the same cap the
    // documents obey, instead of billing past it by the pack count.
    const docWriteWall = progress ? writeWall - packs.length : writeWall;
    flushProgress = async () => {
      if (!progress || !pendingProgress.length) return;
      const entries = pendingProgress.splice(0, pendingProgress.length);
      await recordRefreshProgress(db, cohort, semester, category, progressKey, entries, ledger);
    };

    // The op budget is a hard wall — 40 subrequests on the free plan — so a
    // category with more packs than one pass can read would re-read the same
    // head every hour, never reach the tail, and never finish. Resume
    // progress is the fix: done packs cost no op, so each round advances.
    // Rotation by the hour remains only for an instance without the
    // progress table, where it is still the difference between converging
    // over a few runs and never finishing.
    const capacity = Math.max(0, wall - ledger.used);
    if (!progress && packs.length > capacity && packs.length > 1) {
      const hour = Math.floor(nowMs / 3_600_000);
      const offset = (((hour * 7) % packs.length) + packs.length) % packs.length;
      if (offset > 0) packs.push(...packs.splice(0, offset));
    }

    for (const pack of packs) {
      const done = progress?.get(packProgressKey(pack));
      if (done) {
        // Synced by an earlier round against this exact manifest: no R2
        // read, no document diff, no op spent. It still counts toward the
        // sweep's packs/documents/capped totals and toward `seen`, so the
        // reconcile does not mistake it for a withdrawn pack.
        seen.add(pack.uid);
        skippedKeys.push(packProgressKey(pack));
        result.packs += 1;
        result.documents += done.documents;
        if (done.capped) result.cappedPacks += 1;
        continue;
      }
      if (ledger.used >= wall) {
        result.complete = false;
        break;
      }
      ledger.used += 1;
      const body = await readObject(env, `content-files/${category}/${pack.path}${pack.file}`);
      if (body.status !== "ok") {
        // Listed but unreadable: leave whatever is indexed. That takes
        // both halves — `seen` so reconcile does not delete the pack as
        // withdrawn, and incomplete so the qid index is not rebuilt
        // without it and the category stays dirty for the next pass.
        seen.add(pack.uid);
        result.complete = false;
        continue;
      }
      let data: any;
      try {
        data = JSON.parse(body.text);
      } catch {
        // One broken file must not empty the category's index — same
        // leave-it-indexed, stay-dirty rule as an unreadable body.
        seen.add(pack.uid);
        result.complete = false;
        continue;
      }
      const extracted = extractPackDocumentsDetailed(data, {
        category,
        packUid: pack.uid,
        packTitle: pack.title,
        lang: pack.lang,
      });
      if (extracted.capped) result.cappedPacks += 1;
      result.packs += 1;
      const synced = await syncPackDocs(db, cohort, semester, category, pack.uid, extracted.docs, nowMs, ledger, docWriteWall, env?.SEARCH_INDEX_WASM === "true");
      result.documents += synced.documents;
      docDelta += synced.delta;
      const packRefs = collectQuestionRefs(data, pack.path);
      refs.push(...packRefs);
      seen.add(pack.uid);
      if (synced.complete && progress) {
        // Buffered for the partial/error endings (see flushProgress). A
        // pack the cap stopped short is NOT recorded: its remainder is
        // exactly what the next round must re-diff.
        pendingProgress.push({ pack, documents: synced.documents, capped: extracted.capped, refs: packRefs });
      }
      if (!synced.complete) {
        // The write cap stopped this pack short. Stop the pass here rather
        // than reading further packs whose writes would also be refused:
        // the category stays dirty, and the next pass diffs against what
        // landed and writes only the remainder.
        result.complete = false;
        break;
      }
    }

    // No pre-reconcile COUNT(*): it scanned the whole slice (rows_read =
    // doc_count, ~7,800 on the trial shape) and its only consumer was a
    // fallback for the partial path's own recount below.

    if (result.complete) {
      // Reconcile: documents whose pack is no longer published go — bounded
      // by the same write cap, because an orphan backlog is still billed
      // rows. A deferred orphan keeps the category dirty (partial below),
      // and the next pass reaches it after diffing the published packs to
      // zero writes. The spent check reads the shared ledger's total, as
      // in syncPackDocs and the missing-manifest path above: a pass an
      // earlier category already spent deletes nothing here, and only a
      // pass that has written nothing at all gets one batch of progress.
      // The pack list itself is a skip-scan (indexedPackUids): the GROUP
      // BY form read every document in the slice on every round the
      // backlog took to drain, for counts this loop never used.
      const indexedPacks = await indexedPackUids(db, cohort, semester, category);
      for (const packUid of indexedPacks) {
        if (seen.has(packUid)) continue;
        const budgetDocs = Math.floor(Math.max(0, writeWall - (ledger.rowsWritten ?? 0)) / DOC_DELETE_ESTIMATE);
        if (budgetDocs <= 0 && (ledger.rowsWritten ?? 0) > 0) {
          result.complete = false;
          continue;
        }
        const deleted = await deletePackDocs(db, cohort, semester, category, packUid, {
          ledger,
          maxDocs: budgetDocs > 0 ? budgetDocs : BATCH_SIZE,
        });
        if (deleted.deleted > 0) result.deletedPacks += 1;
        docDelta -= deleted.deleted;
        if (deleted.remaining > 0) result.complete = false;
      }
    }
    if (result.complete && skippedKeys.length) {
      // The qid index is built from every pack's refs, and the skipped
      // packs' bodies were not read this pass — their refs come from the
      // progress rows written when they synced. If those cannot be read
      // back whole, writing the index anyway would publish one that
      // answers "not found" for questions that exist; instead the slice
      // stays dirty and those progress rows are dropped, so the next
      // round re-syncs the packs and the sweep heals itself.
      const storedRefs = await loadRefreshProgressRefs(db, cohort, semester, category, progressKey, skippedKeys);
      if (storedRefs) {
        refs.push(...storedRefs);
      } else {
        await deleteRefreshProgressKeys(db, cohort, semester, category, skippedKeys, ledger);
        result.complete = false;
      }
    }
    if (result.complete) {
      // The one exact recount, once per completed sweep — not per round:
      // partial rounds ride the delta, and this is what heals any drift
      // the delta chain could not see (publish-time withdrawal deletes
      // documents without touching doc_count). It is also now the only
      // slice-wide scan a refresh runs; the reconcile above skip-scans.
      const finalCount = await db
        .prepare(`SELECT COUNT(*) AS n FROM search_docs WHERE cohort_id = ? AND ${semesterSql} AND category = ?`)
        .bind(cohort, ...semesterBinds, category)
        .first<{ n: number }>();
      // The question-reference index, written only on a pass that reached
      // every pack. A partial index is worse than a stale one: it answers
      // "not found" for questions that exist, and the panel has no way to tell
      // that apart from an ID that was typed wrong. The put runs before the
      // state write, so a failure here leaves the category dirty and the next
      // sweep rebuilds it instead of claiming a clean pass.
      const index = buildQidIndex(refs);
      ledger.used += 1;
      await env.CONTENT.put(qidIndexKey(category), JSON.stringify(index), {
        httpMetadata: { contentType: "application/json" },
      });
      result.refs = Object.keys(index.entries).length;
      await writeState(db, cohort, semester, category, nowMs, Number(finalCount?.n ?? 0), null, false, version, result.cappedPacks, ledger, packs.map((pack) => pack.uid));
      // The sweep is done; its progress has no next round to serve. Clearing
      // it means the next dirty mark — even against an unchanged manifest,
      // an admin reindex — diffs in full rather than trusting a stale skip.
      if (progress) await clearRefreshProgress(db, cohort, semester, category, ledger);
    } else {
      // Partial: what landed is real, but the category is still stale and the
      // last complete index time is the honest one to report. No recount
      // here: COUNT(*) over the slice bills doc_count rows read (~7.8k on
      // the trial qbank slice) every hour a category stays dirty, which on
      // the free op budget is forever for >~31 packs. The previous count
      // plus this pass's delta is the honest partial figure; the
      // complete pass recounts. Progress first, so the next round resumes
      // from this round's packs even if the state write below fails.
      await flushProgress?.();
      await writeState(db, cohort, semester, category, previous?.indexed_at ?? null, Math.max(0, Number(previous?.doc_count ?? 0) + docDelta), "partial", true, previous?.content_version ?? version, result.cappedPacks, ledger, packs.map((pack) => pack.uid));
    }
    result.rowsWritten = (ledger.rowsWritten ?? 0) - writtenAtStart;
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // The rows that landed are still there, and the next pass diffs against
    // them. Keep the last complete time and the count adjusted by the
    // delta that landed (a recount bills the whole slice in rows read;
    // dropping the delta would under-count until a complete pass, since
    // the next pass diffs those rows as unchanged), record why this
    // pass did not finish, and stay dirty. Packs that synced before the
    // failure are recorded as progress, so the retry resumes past them.
    await flushProgress?.().catch(() => {});
    await writeState(db, cohort, semester, category, previous?.indexed_at ?? null, Math.max(0, Number(previous?.doc_count ?? 0) + docDelta), message, true, previous?.content_version ?? null, Number(previous?.capped_packs ?? 0), ledger).catch(() => {});
    return { ...result, complete: false, error: message, rowsWritten: (ledger.rowsWritten ?? 0) - writtenAtStart };
  }
}

/** Run a state read with the column list this instance actually has. */
async function selectState<T>(db: D1Database, run: (cols: string) => Promise<T>): Promise<T> {
  const cols = (await searchStateHasCappedPacks(db)) ? STATE_COLUMNS : STATE_COLUMNS_LEGACY;
  return run(cols);
}

async function readStateRow(db: D1Database, cohort: string, semester: string, category: string): Promise<StateRow | null> {
  try {
    const out = await selectState<StateRow | null>(db, (cols) =>
      db.prepare(`SELECT ${cols} FROM search_state WHERE cohort_id = ? AND semester_id = ? AND category = ?`)
        .bind(cohort, semester, category).first<StateRow>(),
    );
    return out ?? null;
  } catch {
    // No table: the migration has not been applied. Not built, not an error.
    return null;
  }
}

/** Whether `search_state` has the `capped_packs` column (migration 0036).
 *
 *  Asked once per database handle and kept for the isolate: the answer cannot
 *  change while the Worker is alive. Deciding this from an error's wording is a
 *  guess — a constraint or trigger whose message happens to mention the column
 *  would send an unrelated failure down the legacy path and the caller would
 *  read the retry's error instead of the real one. */
const CAP_COLUMN = new WeakMap<object, Promise<boolean>>();

export async function searchStateHasCappedPacks(db: D1Database): Promise<boolean> {
  const key = db as unknown as object;
  const hit = CAP_COLUMN.get(key);
  if (hit) return hit;
  const probe = (async () => {
    try {
      const rows = await db.prepare(`SELECT name FROM pragma_table_info('search_state')`).all<{ name: string }>();
      const names = (rows?.results ?? []).map((r) => String(r?.name ?? ""));
      // No rows at all means no table (or no answer): say no and let the
      // statement itself report the real problem in its own words.
      return names.includes("capped_packs");
    } catch {
      // The probe failed. Assume the current schema; if the column is really
      // missing the write says so.
      return true;
    }
  })();
  CAP_COLUMN.set(key, probe);
  return probe;
}

/** Whether `search_state` has the `published_uids` column (migration 0058).
 *  Same contract as the capped_packs probe: asked once per database
 *  handle, and a failed probe assumes the current schema so the statement
 *  itself reports the real problem. */
const PUBLISHED_COLUMN = new WeakMap<object, Promise<boolean>>();

export async function searchStateHasPublishedUids(db: D1Database): Promise<boolean> {
  const key = db as unknown as object;
  const hit = PUBLISHED_COLUMN.get(key);
  if (hit) return hit;
  const probe = (async () => {
    try {
      const rows = await db.prepare(`SELECT name FROM pragma_table_info('search_state')`).all<{ name: string }>();
      const names = (rows?.results ?? []).map((r) => String(r?.name ?? ""));
      return names.includes("published_uids");
    } catch {
      return true;
    }
  })();
  PUBLISHED_COLUMN.set(key, probe);
  return probe;
}

/* ──────────────────────── refresh resume progress ────────────────────────
 *
 * One row per pack a partial sweep has fully synced, keyed by the slice
 * (cohort, semester, category) the state row already uses. The next round
 * skips those packs entirely — no R2 body read, no per-pack document diff
 * SELECT — instead of re-proving every round that they are unchanged.
 *
 * A row is only honoured against the exact manifest it synced under: the
 * stored key is the manifest version plus a fingerprint of the pack list,
 * and every publish bumps the version, so a content change invalidates
 * the whole sweep's progress and the next pass diffs in full. The one
 * edit this cannot see is a pack body rewritten in R2 with no manifest
 * write at all, mid-sweep; that was only ever picked up incidentally
 * (a dirty mark from something else), and the completing pass clears the
 * progress, so the next publish or reindex diffs it.
 *
 * The pack's question refs ride the row because the qid index is built
 * from every pack's refs on the completing pass, and a skipped pack's
 * body is not read again to collect them. Refs are per pack, so no single
 * row grows with the category.
 *
 * Everything here is best-effort: progress is an optimisation, and a
 * missing table (migration 0064 unapplied) or a failed write degrades to
 * the old full-diff rounds, never to a failed refresh.
 */
const PROGRESS_TABLE = new WeakMap<object, Promise<boolean>>();

export async function searchProgressTableExists(db: D1Database): Promise<boolean> {
  const key = db as unknown as object;
  const hit = PROGRESS_TABLE.get(key);
  if (hit) return hit;
  const probe = (async () => {
    try {
      const rows = await db.prepare(`SELECT name FROM pragma_table_info('search_refresh_progress')`).all<{ name: string }>();
      const names = (rows?.results ?? []).map((r) => String(r?.name ?? ""));
      return names.includes("pack_key") && names.includes("refs");
    } catch {
      // Assume current schema, like the column probes: the statements below
      // catch their own failure and fall back to no progress.
      return true;
    }
  })();
  PROGRESS_TABLE.set(key, probe);
  return probe;
}

/** Identity of one pack file within a slice. A pack uid can own several
 *  files, each synced separately, so the file is part of the key. */
function packProgressKey(pack: PackFile): string {
  return `${pack.uid}\u0000${pack.path}${pack.file}`;
}

/** The manifest identity progress is valid against. The pack-list
 *  fingerprint covers manifests with no version and pack lists edited
 *  without a version bump; 64-bit FNV-1a over every field the sync reads
 *  from the manifest (uid, path, file, title, lang). */
function refreshProgressKey(version: string | null, packs: PackFile[]): string {
  let hash = 0xcbf29ce484222325n;
  const mix = (text: string) => {
    for (let i = 0; i < text.length; i++) {
      hash ^= BigInt(text.charCodeAt(i));
      hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
    }
    hash ^= 0xffn;
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  };
  for (const pack of packs) {
    mix(pack.uid);
    mix(pack.path);
    mix(pack.file);
    mix(pack.title);
    mix(pack.lang ?? "");
  }
  return `${version ?? ""}|${hash.toString(16)}`;
}

interface PackProgress {
  documents: number;
  capped: boolean;
}

/** Done packs for this slice under this manifest, or null when progress
 *  is unavailable and the pass must diff everything. Rows read is the
 *  done-pack count — packs, not documents, which is the saving. */
async function loadRefreshProgress(
  db: D1Database,
  cohort: string,
  semester: string,
  category: string,
  progressKey: string,
): Promise<Map<string, PackProgress> | null> {
  if (!(await searchProgressTableExists(db).catch(() => false))) return null;
  try {
    const rows = await db
      .prepare(
        `SELECT pack_key, documents, capped FROM search_refresh_progress
         WHERE cohort_id = ? AND semester_id = ? AND category = ? AND content_version = ?`,
      )
      .bind(cohort, semester, category, progressKey)
      .all<{ pack_key: string; documents: number; capped: number }>();
    const done = new Map<string, PackProgress>();
    for (const row of rows.results ?? []) {
      done.set(row.pack_key, { documents: Number(row.documents ?? 0), capped: Number(row.capped ?? 0) === 1 });
    }
    return done;
  } catch {
    return null;
  }
}

/** Persist the packs a partial/failed pass synced, one row each, charged
 *  to the ledger like every other write in the pass. Each row buys the
 *  next round a skip of that pack's R2 read and its whole document diff. */
async function recordRefreshProgress(
  db: D1Database,
  cohort: string,
  semester: string,
  category: string,
  progressKey: string,
  entries: Array<{ pack: PackFile; documents: number; capped: boolean; refs: QuestionRef[] }>,
  ledger: OpLedger,
): Promise<void> {
  try {
    const insert = db.prepare(
      `INSERT INTO search_refresh_progress (cohort_id, semester_id, category, pack_key, content_version, documents, capped, refs)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(cohort_id, semester_id, category, pack_key) DO UPDATE SET
         content_version = excluded.content_version,
         documents = excluded.documents,
         capped = excluded.capped,
         refs = excluded.refs`,
    );
    for (let i = 0; i < entries.length; i += BATCH_SIZE) {
      const written = await db.batch(
        entries.slice(i, i + BATCH_SIZE).map(({ pack, documents, capped, refs }) =>
          insert.bind(cohort, semester, category, packProgressKey(pack), progressKey, documents, capped ? 1 : 0, JSON.stringify(refs.map((r) => [r.ref, r.path, r.id]))),
        ),
      );
      chargeRowsWritten(ledger, written as any[]);
    }
  } catch {
    // Best-effort: the next round re-diffs these packs, which is the old
    // behaviour, not an error the refresh should fail on.
  }
}

/** Refs stored for the packs this pass skipped, or null when they cannot
 *  be read back whole (a row missing or corrupt) and the caller must not
 *  publish a qid index built without them. */
async function loadRefreshProgressRefs(
  db: D1Database,
  cohort: string,
  semester: string,
  category: string,
  progressKey: string,
  packKeys: string[],
): Promise<QuestionRef[] | null> {
  try {
    // Chunked: D1 caps bound parameters per statement, and a large
    // category can skip more packs than one IN list may name.
    const byKey = new Map<string, string>();
    for (let i = 0; i < packKeys.length; i += 50) {
      const chunk = packKeys.slice(i, i + 50);
      const rows = await db
        .prepare(
          `SELECT pack_key, refs FROM search_refresh_progress
           WHERE cohort_id = ? AND semester_id = ? AND category = ? AND content_version = ?
             AND pack_key IN (${chunk.map(() => "?").join(",")})`,
        )
        .bind(cohort, semester, category, progressKey, ...chunk)
        .all<{ pack_key: string; refs: string }>();
      for (const row of rows.results ?? []) byKey.set(row.pack_key, row.refs);
    }
    const refs: QuestionRef[] = [];
    for (const key of packKeys) {
      const raw = byKey.get(key);
      if (typeof raw !== "string") return null;
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return null;
      for (const entry of parsed) {
        if (!Array.isArray(entry) || entry.length !== 3 || entry.some((v) => typeof v !== "string")) return null;
        refs.push({ ref: entry[0], path: entry[1], id: entry[2] });
      }
    }
    return refs;
  } catch {
    return null;
  }
}

async function deleteRefreshProgressKeys(
  db: D1Database,
  cohort: string,
  semester: string,
  category: string,
  packKeys: string[],
  ledger: OpLedger,
): Promise<void> {
  try {
    for (let i = 0; i < packKeys.length; i += 50) {
      const chunk = packKeys.slice(i, i + 50);
      const written = await db
        .prepare(
          `DELETE FROM search_refresh_progress
           WHERE cohort_id = ? AND semester_id = ? AND category = ?
             AND pack_key IN (${chunk.map(() => "?").join(",")})`,
        )
        .bind(cohort, semester, category, ...chunk)
        .run();
      chargeRowsWritten(ledger, [written as any]);
    }
  } catch {
    // The rows stay and the next completing pass retries the same heal.
  }
}

async function clearRefreshProgress(
  db: D1Database,
  cohort: string,
  semester: string,
  category: string,
  ledger: OpLedger,
): Promise<void> {
  if (!(await searchProgressTableExists(db).catch(() => false))) return;
  try {
    const written = await db
      .prepare(`DELETE FROM search_refresh_progress WHERE cohort_id = ? AND semester_id = ? AND category = ?`)
      .bind(cohort, semester, category)
      .run();
    chargeRowsWritten(ledger, [written as any]);
  } catch {
    // Stale progress is keyed to its manifest; the next publish's version
    // bump invalidates it even if this delete never lands.
  }
}

async function writeState(
  db: D1Database,
  cohort: string,
  semester: string,
  category: string,
  indexedAt: number | null,
  docCount: number,
  lastError: string | null,
  dirty: boolean,
  contentVersion: string | null,
  cappedPacks: number = 0,
  ledger?: OpLedger,
  publishedUids?: string[],
): Promise<void> {
  const base = [cohort, semester, category, indexedAt, docCount, dirty ? 1 : 0, lastError, contentVersion];
  // A refresh reads the manifest, so it knows the published set as surely
  // as a publish does; recording it here means the next manifest write
  // diffs in memory even when no publish sync ran since the last refresh.
  // Undefined keeps whatever is stored (the error path never read a
  // manifest it can vouch for).
  const publishedJson = publishedUids ? JSON.stringify([...new Set(publishedUids.map(String))]) : null;
  if (publishedJson !== null && (await searchStateHasPublishedUids(db).catch(() => false))) {
    const written = await db
      .prepare(
        `INSERT INTO search_state (cohort_id, semester_id, category, indexed_at, doc_count, dirty, last_error, content_version, capped_packs, published_uids)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(cohort_id, semester_id, category) DO UPDATE SET
           indexed_at = excluded.indexed_at,
           doc_count = excluded.doc_count,
           dirty = excluded.dirty,
           last_error = excluded.last_error,
           content_version = excluded.content_version,
           capped_packs = excluded.capped_packs,
           published_uids = excluded.published_uids`,
      )
      .bind(...base, cappedPacks, publishedJson)
      .run();
    if (ledger) chargeRowsWritten(ledger, [written as any]);
    return;
  }
  if (await searchStateHasCappedPacks(db)) {
    const written = await db
      .prepare(
        `INSERT INTO search_state (cohort_id, semester_id, category, indexed_at, doc_count, dirty, last_error, content_version, capped_packs)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(cohort_id, semester_id, category) DO UPDATE SET
           indexed_at = excluded.indexed_at,
           doc_count = excluded.doc_count,
           dirty = excluded.dirty,
           last_error = excluded.last_error,
           content_version = excluded.content_version,
           capped_packs = excluded.capped_packs`,
      )
      .bind(...base, cappedPacks)
      .run();
    if (ledger) chargeRowsWritten(ledger, [written as any]);
    return;
  }
  // An instance that has not applied migration 0036 has no capped_packs
  // column. Reading tolerates that, so writing does too: a Worker deployed
  // before the migration lands must not fail every refresh. The count is
  // simply not recorded until the column exists.
  const written = await db
    .prepare(
      `INSERT INTO search_state (cohort_id, semester_id, category, indexed_at, doc_count, dirty, last_error, content_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(cohort_id, semester_id, category) DO UPDATE SET
         indexed_at = excluded.indexed_at,
         doc_count = excluded.doc_count,
         dirty = excluded.dirty,
         last_error = excluded.last_error,
         content_version = excluded.content_version`,
    )
    .bind(...base)
    .run();
}

/** Rebuild every category that a publish has marked dirty. */
export async function refreshDirtyCategories(
  env: any,
  opts?: { nowMs?: number; ledger?: OpLedger; categories?: string[] },
): Promise<RefreshResult[]> {
  const db = env?.DB as D1Database | undefined;
  if (!db) return [];
  const ledger = ensureWriteLedger(opts?.ledger ?? ledgerFrom(env), env);
  const reserve = opReserve(ledger.cap);
  const cohort = cohortOf(env);
  let rows: Array<{ semester_id: string; category: string; dirty: number }> = [];
  try {
    const sql = opts?.categories?.length
      ? `SELECT semester_id, category, dirty FROM search_state WHERE cohort_id = ? AND category IN (${opts.categories.map(() => "?").join(",")})`
      : `SELECT semester_id, category, dirty FROM search_state WHERE cohort_id = ? AND dirty = 1`;
    const statement = opts?.categories?.length
      ? db.prepare(sql).bind(cohort, ...opts.categories)
      : db.prepare(sql).bind(cohort);
    const out = await statement.all<{ semester_id: string; category: string; dirty: number }>();
    rows = out.results ?? [];
  } catch {
    // No search_state table yet (migration not applied): nothing to refresh.
    return [];
  }
  const results: RefreshResult[] = [];
  // One category can be bigger than the whole sweep's budget. With a single
  // shared wall the first category in row order spent it, and every category
  // behind it answered "budget" and stayed dirty — every hour, for good, so
  // their indexes never moved again. Each dirty category now gets an equal
  // share of what is left, so all of them make progress on every run and the
  // per-category rotation in refreshCategory carries each one to the end.
  const share = Math.max(1, Math.floor(Math.max(0, ledger.cap - reserve - ledger.used) / Math.max(1, rows.length)));
  let remainingRows = rows.length;
  for (const row of rows) {
    remainingRows -= 1;
    if (!(SEARCH_CATEGORIES as readonly string[]).includes(row.category)) continue;
    if (opts?.categories?.length && !row.dirty) continue;
    if (ledger.used >= ledger.cap - reserve || (ledger.rowsWritten ?? 0) >= (ledger.rowsWriteCap ?? Number.POSITIVE_INFINITY)) {
      // Out of ops or out of write budget: the category stays dirty,
      // untouched, for the next sweep. Spending a manifest read and a state
      // write to record that would bill rows to say nothing happened.
      results.push({ category: row.category, packs: 0, documents: 0, deletedPacks: 0, complete: false, cappedPacks: 0, rowsWritten: 0, error: "budget" });
      continue;
    }
    const wall = Math.min(ledger.used + share, ledger.cap - reserve);
    // The write cap is shared the same way, recomputed from what is left so
    // a category that needed less than its share hands the rest on, and one
    // large category cannot spend the whole sweep's rows and starve the
    // categories behind it every hour.
    const writeShare = Math.max(
      1,
      Math.floor(Math.max(0, (ledger.rowsWriteCap ?? 0) - (ledger.rowsWritten ?? 0)) / (remainingRows + 1)),
    );
    const writeWall = (ledger.rowsWritten ?? 0) + writeShare;
    results.push(await refreshCategory(env, row.category, { nowMs: opts?.nowMs, ledger, wall, writeWall, semester: row.semester_id ?? "" }));
  }
  return results;
}

/* ──────────────────────────── snippets ─────────────────────────────────── */

/**
 * Cut a display snippet around the first match.
 *
 * The match happened in folded text, so the offsets are mapped back through
 * `foldAligned` — otherwise a query for `الم` would highlight nothing in `ألم`
 * (one character shorter than the query), and a query for `كتاب` would be
 * pointed at a harakat-laden original by byte arithmetic that does not line up.
 */
export function makeSnippet(original: string, tokens: string[], maxLen = 170): string {
  const text = (original ?? "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  if (text.length <= maxLen) return text;
  const { folded, map, source } = foldAligned(text);
  let hit = -1;
  for (const token of tokens) {
    if (!token) continue;
    const at = folded.indexOf(token);
    if (at >= 0 && (hit < 0 || at < hit)) hit = at;
  }
  if (hit < 0) return `${text.slice(0, maxLen).trimEnd()}…`;
  const sourceAt = map[hit] ?? 0;
  const half = Math.floor((maxLen - 30) / 2);
  let start = Math.max(0, sourceAt - half);
  let end = Math.min(source.length, start + maxLen);
  start = Math.max(0, Math.min(start, end - maxLen));
  const head = start > 0 ? "…" : "";
  const tail = end < source.length ? "…" : "";
  return `${head}${source.slice(start, end).trim()}${tail}`;
}

/* ────────────────────────────── query ──────────────────────────────────── */

/** Columns every read wants. `capped_packs` arrived in migration 0036, so a
 *  read that names it fails on an instance that has not applied it. The
 *  selectors ask the database which list it has (see searchStateHasCappedPacks)
 *  rather than treating a missing column as "no index". */
const STATE_COLUMNS = "semester_id, category, indexed_at, doc_count, dirty, last_error, content_version, capped_packs";
const STATE_COLUMNS_LEGACY = "semester_id, category, indexed_at, doc_count, dirty, last_error, content_version";

interface StateRow {
  category: string;
  /** "" is the batch-wide slice. */
  semester_id?: string;
  indexed_at: number | null;
  doc_count: number;
  dirty: number;
  last_error?: string | null;
  content_version?: string | null;
  /** Added by migration 0036; absent on an instance that has not applied it. */
  capped_packs?: number | null;
}

async function readState(db: D1Database, cohort: string, semester: string): Promise<StateRow[]> {
  try {
    // A reader sees their own semester's slice AND the batch-wide one, which is
    // the same rule the documents follow. Reading every slice would report the
    // index as built because some other semester's is.
    const rows = await selectState<{ results?: StateRow[] }>(db, (cols) =>
      db.prepare(`SELECT ${cols} FROM search_state WHERE cohort_id = ? AND (semester_id = ? OR semester_id = '')`)
        .bind(cohort, semester).all<StateRow>(),
    );
    return rows?.results ?? [];
  } catch {
    // No table at all: the migration has not been applied on this instance.
    // That is "not built", never an error the student has to understand.
    return [];
  }
}

/** Candidate terms for the typo fallback, anchored on the token's opening
 *  so a correction never scans the corpus.
 *
 *  Scoped by the SAME visible-set filter as the results: a correction is
 *  shown to the student as "showing results for X", so a term that only
 *  exists in another cohort's or semester's text, in a withdrawn pack the
 *  index has not caught up with, or in a paid pack this reader cannot open
 *  must not be suggestible here.
 *
 *  The candidates come from the FTS rows of visible documents, not from
 *  `search_vocab`: that table is fts5vocab in 'row' mode, where `doc` is
 *  the COUNT of documents containing the term, not a document id — the old
 *  join `d.id = v.doc` therefore matched a term to whichever document's id
 *  happened to equal its frequency (id 1 for every unique term), leaking
 *  invisible vocabulary whenever that document was visible and silently
 *  dropping most corrections when it was not. A prefix MATCH on the anchor
 *  bounds the scan the way the vocab range scan did; the terms are then
 *  read out of the folded title/body text those rows already store. */
async function vocabCandidates(
  db: D1Database,
  token: string,
  filter: { sql: string; binds: string[] },
): Promise<string[]> {
  const anchor = fuzzyAnchor(token);
  if (anchor.length < 2) return [];
  try {
    const rows = await db
      .prepare(
        `SELECT search_fts.title AS title, search_fts.body AS body
           FROM search_fts
           CROSS JOIN search_docs d ON d.id = search_fts.rowid
          WHERE search_fts MATCH ? ${filter.sql}
          LIMIT 200`,
      )
      .bind(`"${anchor.replace(/"/g, "")}"*`, ...filter.binds)
      .all<{ title: string; body: string }>();
    const terms = new Set<string>();
    for (const row of rows.results ?? []) {
      for (const term of `${row.title ?? ""} ${row.body ?? ""}`.split(" ")) {
        if (term.startsWith(anchor)) terms.add(term);
        if (terms.size >= 200) return [...terms];
      }
    }
    return [...terms];
  } catch {
    return [];
  }
}

/**
 * The set of packs each category publishes RIGHT NOW, read from the manifests.
 *
 * This is the authoritative answer to "may this result be shown", and it is
 * deliberately not the index: the index lags by up to an hour by design, and a
 * lagging index must never be able to serve a pack that was withdrawn.
 *
 * Cost per query is one cached lookup. The cache is keyed on the content version
 * the manifest write records in `search_state`, so any publish or unpublish
 * invalidates it immediately, in every isolate that sees the new version. On an
 * instance that has never published since the migration there is no version to
 * key on, so the entry expires on a short timer instead — the only case where
 * withdrawal can lag, and it ends at the first publish.
 *
 * Returns null when the publication state cannot be read at all. The caller
 * turns that into a failed search: an unverifiable result is not a result.
 */
const PUBLISHED_CACHE_TTL_MS = 60_000;
/** What each published pack IS, not just that it exists: the set the SQL
 *  filter uses, and the uid → path map a caller needs to decide whether the
 *  pack is one they may open at all (a paid pack is addressed by its path). */
interface PublishedPacks {
  sets: Map<string, Set<string>>;
  paths: Map<string, Map<string, string>>;
}
/** One entry per scope+version key, bounded: versioned entries never
 *  expire, so an unbounded map would keep every publish's parsed manifests
 *  for the isolate's life. Sixteen covers the live cohort/semester slices;
 *  an evicted slice simply re-reads its manifests once. */
const publishedCache = new Map<string, { at: number; sets: Map<string, Set<string>>; paths: Map<string, Map<string, string>> }>();
const PUBLISHED_CACHE_MAX = 16;
/** Bumped by the test seam so a read in flight across a clear cannot
 *  repopulate the cache with the pre-clear answer. */
let publishedGeneration = 0;

async function publishedSets(env: any, rows: StateRow[]): Promise<PublishedPacks | null> {
  const categories = rows
    .map((r) => r.category)
    .filter((c) => (SEARCH_CATEGORIES as readonly string[]).includes(c));
  if (!categories.length) return { sets: new Map(), paths: new Map() };
  const versionOf = (category: string) => rows.find((r) => r.category === category)?.content_version ?? "";
  // The cohort AND the semester are part of the key: one isolate serves
  // every cohort and every semester slice, and their manifests are
  // different documents. The semester half was missing, so two semesters
  // of one cohort whose version stamps happened to match shared one
  // published set — semester 8's packs answering semester 7's filter.
  // The memo scope rides along so an unscoped caller is keyed by its bucket
  // identity, not by a cohort name another bucket could also claim.
  const key = `${memoScopeId(env)}|${cohortOf(env)}|${semesterOf(env)}|${categories.map((c) => `${c}:${versionOf(c)}`).join("|")}`;
  const versioned = categories.every((c) => Boolean(versionOf(c)));
  const fresh = () => {
    const hit = publishedCache.get(key);
    if (!hit || (!versioned && Date.now() - hit.at >= PUBLISHED_CACHE_TTL_MS)) return null;
    // Refresh recency: the live slices must not be the ones evicted.
    publishedCache.delete(key);
    publishedCache.set(key, hit);
    return { sets: hit.sets, paths: hit.paths };
  };
  const hit = fresh();
  if (hit) return hit;
  // Coalesced per key: a cold isolate answering a burst of searches used
  // to re-read and re-parse every category manifest once per search. A
  // null (unreadable manifests) is shared by the burst and never cached —
  // the next search retries the read.
  const generation = publishedGeneration;
  return coalesce(`published-sets|g${generation}|${key}`, async (): Promise<PublishedPacks | null> => {
    const filled = fresh();
    if (filled) return filled;
    const sets = new Map<string, Set<string>>();
    const paths = new Map<string, Map<string, string>>();
    // The category manifests are independent reads; they used to run one
    // after another, so a cold isolate (or the first search after a
    // publish) paid one R2 round trip per category in series. They stay
    // direct reads, deliberately not the shared R2 JSON memo: this set
    // is the withdrawal authority, and a manifest rewritten without a
    // version-stamp bump (a backfill, a manual R2 repair) must be seen
    // by the next search, not up to a memo TTL later.
    const reads = await Promise.all(categories.map(async (category) => ({
      category,
      read: await readObject(env, `content-manifests/${category}/manifest.json`),
    })));
    for (const { category, read } of reads) {
      if (read.status === "error") return null;
      if (read.status === "missing") {
        // Nothing is published in this category. Every one of its rows is
        // withdrawn, whatever the index still holds.
        sets.set(category, new Set());
        paths.set(category, new Map());
        continue;
      }
      try {
        const manifest = JSON.parse(read.text);
        const packs = manifestPacks(manifest, category);
        sets.set(category, new Set(packs.map((p) => p.uid)));
        paths.set(category, new Map(packs.map((p) => [p.uid, p.path])));
      } catch {
        return null;
      }
    }
    if (generation === publishedGeneration) {
      while (publishedCache.size >= PUBLISHED_CACHE_MAX) {
        const oldest = publishedCache.keys().next().value;
        if (oldest === undefined) break;
        publishedCache.delete(oldest);
      }
      publishedCache.set(key, { at: Date.now(), sets, paths });
    }
    return { sets, paths };
  });
}

/** Test seam: forget the cached publication sets. */
export function clearPublishedCache(): void {
  publishedGeneration += 1;
  publishedCache.clear();
}

/**
 * The published set with the packs this caller may not open taken out.
 *
 * Withdrawn and unaffordable are the same answer to the query — the row must
 * not come back — so the exclusion happens on the set the SQL filter already
 * builds, rather than as a post-filter on the page. A pack whose path cannot be
 * mapped is kept: that means the manifest and the index disagree about a uid,
 * and the publication filter is already the stricter of the two.
 */
function visibleSets(published: PublishedPacks, blocked: Set<string>): Map<string, Set<string>> {
  if (!blocked.size) return published.sets;
  const out = new Map<string, Set<string>>();
  for (const [category, uids] of published.sets) {
    const paths = published.paths.get(category) ?? new Map<string, string>();
    const kept = new Set<string>();
    for (const uid of uids) {
      const path = paths.get(uid) ?? "";
      const packId = path ? packIdFromContentPath(`${category}/${path}`) : null;
      if (!packId || !blocked.has(packId)) kept.add(uid);
    }
    out.set(category, kept);
  }
  return out;
}

/**
 * The uid → pack-path map for one category, from the same cached manifest read
 * the search uses. The edit-event feed carries a uid and a title but no path,
 * so this is how a caller turns "which pack is this?" into "may this reader see
 * it?" without a schema change. Null means the manifest could not be read.
 */
export async function publishedPackPaths(env: any, category: string): Promise<Map<string, string> | null> {
  // Through the shared R2 JSON memo, as the comment above always claimed:
  // the direct read billed one manifest get per edit-event poll that had
  // events to filter, per category, per student. Raw document only — the
  // caller's per-reader paid filter still runs on every poll.
  const read = await readR2JsonMemo(env, `content-manifests/${category}/manifest.json`);
  if (read.status === "error" || read.status === "throttled") return null;
  if (read.status === "missing") return new Map();
  if (!read.parsed || typeof read.parsed !== "object") return null;
  return new Map(manifestPacks(read.parsed, category).map((p) => [p.uid, p.path]));
}

/**
 * SQL that keeps only results from packs that are still published.
 *
 * A category with nothing published contributes no rows at all. The set
 * travels as one JSON bind per category (`json_each`), because D1 bounds the
 * number of bound parameters and a library can hold more packs than that.
 */
/**
 * The semester half of the search filter, alone and exported so it can be run
 * against real rows.
 *
 * A reader in semester 7 sees semester 7's documents AND the batch-wide ones,
 * and must not see semester 8's. The parentheses are load-bearing: the OR is
 * scoped to `d.semester_id` alone, so it cannot widen the cohort or category
 * filter it is concatenated after. Get that wrong and the search still answers —
 * it just answers with another term's material, which looks like the search
 * working.
 *
 * `""` means a batch-level reader: batch-wide documents only.
 */
export function semesterPredicate(semester: string): { sql: string; binds: string[] } {
  return semester
    ? { sql: "AND (d.semester_id = ? OR d.semester_id IS NULL)", binds: [semester] }
    : { sql: "AND d.semester_id IS NULL", binds: [] };
}

function publishedFilter(sets: Map<string, Set<string>>, categories: string[], cohort: string, semester: string): { sql: string; binds: string[] } {
  const parts: string[] = [];
  // The cohort is not a refinement of the publication filter: it is the other
  // half of "may this row be shown", and it is bound first so no caller can
  // build one without it.
  const binds: string[] = [cohort];
  for (const category of categories) {
    const uids = Array.from(sets.get(category) ?? []);
    if (!uids.length) continue; // nothing published here: no row can qualify
    // One JSON bind per category, not one bind per pack. The IN-list form
    // bound every published uid on every search — 306 binds and ~1.4 KB of
    // SQL text for a 300-pack instance, re-parsed per keystroke burst, and
    // growing with the library rather than with the query. `json_each` is
    // already used elsewhere in this Worker, and SQLite materialises the
    // IN-subquery once, so the per-row check is the same ephemeral-index
    // probe the placeholder list was. The set itself is unchanged: it is
    // still read from the manifest on this request path, so a withdrawn or
    // unaffordable pack is excluded exactly as before.
    parts.push(`(d.category = ? AND d.pack_uid IN (SELECT value FROM json_each(?)))`);
    // Binds in the order the SQL text uses them: this category, then its uids.
    binds.push(category, JSON.stringify(uids));
  }
  if (!parts.length) return { sql: "AND 0", binds: [] };
  // The semester half. A reader in semester 7 sees semester 7's documents AND
  // the batch-wide ones, and must not see semester 8's. The parentheses are the
  // point: the OR is scoped to the semester column alone, so it cannot widen
  // the category or cohort filter.
  const semesterFilter = semesterPredicate(semester);
  return { sql: `AND d.cohort_id = ? AND (${parts.join(" OR ")}) ${semesterFilter.sql}`, binds: [...binds, ...semesterFilter.binds] };
}

/**
 * Search the index.
 *
 * Pass 1 is the folded, prefix-aware match. Pass 2 runs only when pass 1
 * matched nothing: it asks the vocabulary for terms within the typo budget
 * and re-runs with those. Arabic tokens get one edit there and only there,
 * on five letters or more — the folds already absorb the spelling variance
 * Arabic actually has, and an edit-distance guess on a three-letter Arabic
 * root is how you end up confidently showing the wrong disease, but a
 * labelled correction beats the empty page a transposed root used to get.
 *
 * Every query is filtered by what is published now, not by what the index
 * believes. A withdrawn pack therefore disappears from search the moment it is
 * withdrawn, even if the index has not been rebuilt.
 */
export interface SearchAccess {
  /** Pack ids this caller may not open at all — a paid pack they hold no grant
   *  for. A hit inside one of them is not shown redacted, it is not shown: a
   *  title, a path and a stem out of a pack someone is selling are the pack's
   *  contents in miniature. The caller decides this (pack-access.ts); the index
   *  only honours it. */
  blockedPacks?: Set<string>;
}

export async function searchContent(
  env: any,
  params: { query: string; limit?: number; offset?: number; categories?: string[] },
  access: SearchAccess = {},
): Promise<SearchOutcome> {
  const db = env?.DB as D1Database | undefined;
  if (!db) return { ok: false, error: "no_database" };
  const limit = Math.max(1, Math.min(50, params.limit ?? 20));
  const offset = Math.max(0, Math.min(500, params.offset ?? 0));
  const parsed = parseQuery(params.query ?? "");
  const cohort = cohortOf(env);
  const semester = semesterOf(env);
  const state = await readState(db, cohort, semester);
  const relevant = params.categories?.length
    ? state.filter((s) => params.categories!.includes(s.category))
    : state;
  const built = relevant.some((s) => s.indexed_at != null);
  const stale = relevant.some((s) => s.dirty === 1);
  const indexedAt = relevant.reduce<number | null>(
    (latest, s) => (s.indexed_at != null && (latest == null || s.indexed_at > latest) ? s.indexed_at : latest),
    null,
  );
  if (!parsed) {
    return { ok: true, page: { items: [], total: 0, totalCapped: false, built, stale, indexedAt, corrected: [] } };
  }

  // A disabled engine is gone, not hidden: the content and manifest
  // routes 404 its category, so its documents must not answer here
  // either — a snippet is the stem, and the typo pass would suggest
  // terms that only exist inside the switched-off deck. State above
  // still reports built/stale for the requested categories; only what
  // may be shown is filtered.
  const searchable = relevant.filter((s) => engineCategoryEnabled(s.category));
  const published = await publishedSets(env, searchable);
  if (!published) {
    // The manifests could not be read, so we cannot say what may be shown.
    // Refusing is the only honest answer: serving the index unchecked is how a
    // withdrawn pack leaks, and an empty page would read as "no such topic".
    return { ok: false, error: "publication state unavailable" };
  }
  const sets = visibleSets(published, access.blockedPacks ?? new Set());
  const filter = publishedFilter(sets, searchable.map((s) => s.category), cohort, semester);

  try {
    const first = await runMatch(db, parsed.expressions.join(" AND "), parsed.tokens, parsed.folded, limit, offset, filter);
    if (first.total > 0 || offset > 0) {
      return { ok: true, page: { ...first, built, stale, indexedAt, corrected: [] } };
    }

    // Pass 2: typo tolerance, bounded by the vocabulary range scan. Latin
    // tokens as before; Arabic tokens of five letters or more get one edit,
    // because this pass only runs when the exact pass matched nothing — the
    // alternative to a labelled correction here is an empty page, and the
    // panel already says what was matched instead. The per-token vocabulary
    // scans are independent, so they run together rather than paying a D1
    // round trip per token in series.
    const corrected: string[] = [];
    const expressions = [...parsed.expressions];
    const corrections = await Promise.all(
      parsed.tokens.map(async (token) => {
        if (!token) return [];
        const candidates = await vocabCandidates(db, token, filter);
        return closestTerms(token, candidates, 4, { arabic: true });
      }),
    );
    for (let i = 0; i < parsed.tokens.length; i++) {
      const terms = corrections[i] ?? [];
      if (!terms.length) continue;
      corrected.push(...terms);
      const ors: string[] = [];
      for (const term of terms) {
        ors.push(`title:"${term}"*`, `body:"${term}"*`);
      }
      expressions[i] = `(${expressions[i]} OR ${ors.join(" OR ")})`;
    }
    if (!corrected.length) {
      return { ok: true, page: { ...first, built, stale, indexedAt, corrected: [] } };
    }
    // Snippets are cut around the corrected terms too: the typed token is by
    // construction absent from the text, so cutting around it alone returned
    // the head of the stem instead of the passage that matched.
    const second = await runMatch(
      db, expressions.join(" AND "), [...parsed.tokens, ...corrected], parsed.folded, limit, offset, filter,
    );
    return { ok: true, page: { ...second, built, stale, indexedAt, corrected: Array.from(new Set(corrected)) } };
  } catch (error) {
    // Loud, and never an empty page: the caller turns this into a 503 with a
    // code so the panel can say "search failed" instead of "no results".
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Candidates ranked per search. The pool is the whole cost control:
 *  FTS5's `rank` top-k walk reads ~2 rows per candidate, so a common
 *  term costs ~1,000 rows_read whatever the library size, against five
 *  rows per match (40,034 at 8,000 matches) for the old full walk. */
const SEARCH_POOL = 500;

/** The title boost, in JS over the bounded pool. The values are the ones
 *  the SQL form used: title is the query 4.0, starts with it 2.0, holds
 *  it as whole words 1.2, plus 0.4 per query token present as a word
 *  (article/clitic forms included, four tokens at most). `title_fold`
 *  is folded text — alphanumerics and single spaces. */
function titleBoost(titleFold: string, tokens: string[], folded: string): number {
  let boost = titleFold === folded ? 4.0
    : titleFold.startsWith(folded) ? 2.0
    : ` ${titleFold} `.includes(` ${folded} `) ? 1.2
    : 0;
  const padded = ` ${titleFold} `;
  for (const token of tokens.slice(0, 4)) {
    const forms = new Set(queryVariants(token));
    if (/^[\u0621-\u064a]+$/.test(token) && !token.startsWith("ال")) forms.add(`ال${token}`);
    if (Array.from(forms).slice(0, 5).some((form) => padded.includes(` ${form}`))) boost += 0.4;
  }
  return boost;
}

/**
 * One bounded MATCH walk, not a full one.
 *
 * Measured on an 8,000-document index: the old query — bm25() over
 * every match, a COUNT(*) OVER () window for the total, title boosts
 * in the ORDER BY — billed 40,034 rows_read for a common term's
 * 20-row page (five per match), and each piece alone forced the full
 * walk (bm25() 24,001, the count join 16,001, a second ORDER BY key
 * 24,001). FTS5's own `rank` column with a plain `ORDER BY rank
 * LIMIT n` is the one form SQLite answers as a top-k walk: 40
 * rows_read for the same page, 400 for a 200-candidate pool. The
 * bm25 column weights (title 8, body 2) live in the table's rank
 * config (migration 0066), so `rank` IS the old score.
 *
 * So: fetch the best SEARCH_POOL candidates by rank, apply the title
 * boosts to those in JS, sort, slice the page, join display columns
 * back for the page rows only. When the pool does not fill the
 * ranking and total are exact, identical to the full walk. When it
 * fills, a document outside the pool cannot be boosted into the page
 * and `total` is the pool size with `totalCapped` set — a lower
 * bound, named as one. The pool is wide (500 against a 20-row page)
 * because the boosts exist for title-phrase documents bm25 under-
 * ranks; with the title column weighted 8x those sit near the top of
 * the pool, not beyond it.
 *
 * CROSS JOIN is load-bearing, not style. With a plain JOIN the planner
 * drives from the covering index on search_docs(cohort_id, semester_id,
 * category, pack_uid) — the filter's equality columns — and evaluates
 * the FTS MATCH once per document row in the cohort. CROSS JOIN, which
 * SQLite treats as a join-order constraint, makes the FTS postings
 * drive and probes search_docs by primary key.
 */
export async function runMatch(
  db: D1Database,
  match: string,
  tokens: string[],
  folded: string,
  limit: number,
  offset: number,
  filter: { sql: string; binds: string[] },
): Promise<{ items: SearchHit[]; total: number; totalCapped: boolean }> {
  const pool = Math.max(SEARCH_POOL, offset + limit);
  const candidates = await db
    .prepare(
      `SELECT d.id AS id, d.title_fold AS title_fold, search_fts.rank AS score
         FROM search_fts
         CROSS JOIN search_docs d ON d.id = search_fts.rowid
        WHERE search_fts MATCH ? ${filter.sql}
        ORDER BY score
        LIMIT ?`,
    )
    .bind(match, ...filter.binds, pool)
    .all<any>();
  const ranked = (candidates.results ?? [])
    .map((row) => ({
      id: Number(row.id),
      score: Number(row.score),
      rank: Number(row.score) - titleBoost(String(row.title_fold), tokens, folded),
    }))
    .sort((a, b) => a.rank - b.rank || a.id - b.id);
  const total = ranked.length;
  const totalCapped = total >= pool;
  const page = ranked.slice(offset, offset + limit);
  if (!page.length) return { items: [], total, totalCapped };
  const display = await db
    .prepare(
      `SELECT id, category, kind, pack_uid, pack_title, item_id, item_index, title, snippet
         FROM search_docs WHERE id IN (${page.map(() => "?").join(",")})`,
    )
    .bind(...page.map((row) => row.id))
    .all<any>();
  const byId = new Map((display.results ?? []).map((row) => [Number(row.id), row]));
  const items = page.flatMap((entry) => {
    const row = byId.get(entry.id);
    if (!row) return [];
    return [{
      kind: String(row.kind),
      category: String(row.category),
      packUid: String(row.pack_uid),
      packTitle: String(row.pack_title),
      itemId: row.item_id == null ? null : String(row.item_id),
      itemIndex: row.item_index == null ? null : Number(row.item_index),
      title: String(row.title),
      snippet: makeSnippet(String(row.snippet), tokens),
      score: entry.score,
    }];
  });
  return { items, total, totalCapped };
}

/** Per-category state for the admin panel. */
export interface SearchStatus {
  categories: Array<{ category: string; indexedAt: number | null; docCount: number; dirty: boolean; lastError: string | null; cappedPacks: number }>;
  documents: number;
  /** Bytes of the text the index itself stores for this cohort (the columns in
   *  search_docs). The FTS side cannot be separated out of the database file, so
   *  this is the part we can attribute exactly. */
  documentBytes: number;
  /** The whole database, as D1 reports it. This is the number the ceiling
   *  applies to: D1's limit is per database, not per table. */
  databaseBytes: number | null;
  /** The ceiling `usagePercent` and `warning` are measured against. */
  ceilingBytes: number;
  usagePercent: number | null;
  /** "ok" | "approaching" (70%) | "critical" (90%), or null when the size could
   *  not be read at all — which is itself worth showing rather than showing a
   *  comforting zero. */
  warning: "ok" | "approaching" | "critical" | null;
}

/**
 * The index's own state, including how big it is getting.
 *
 * The size half exists because search is the one thing on this instance that
 * grows with publishing rather than with use, and the free plan's 500 MB is per
 * database. An owner should see that number long before D1 starts refusing
 * writes.
 */
export async function searchStatus(
  db: D1Database,
  cohort: string = DEFAULT_COHORT,
  opts?: { ceilingBytes?: number; semester?: string },
): Promise<SearchStatus> {
  const state = await readState(db, cohort, opts?.semester ?? "");
  let documents = 0;
  let documentBytes = 0;
  try {
    const row = await db
      .prepare(
        `SELECT COUNT(*) AS n,
                COALESCE(SUM(LENGTH(title) + LENGTH(title_fold) + LENGTH(snippet)), 0) AS bytes
           FROM search_docs WHERE cohort_id = ?`,
      )
      .bind(cohort)
      .first<{ n: number; bytes: number }>();
    documents = Number(row?.n ?? 0);
    documentBytes = Number(row?.bytes ?? 0);
  } catch {
    documents = 0;
    documentBytes = 0;
  }

  // D1 reports the database size on every result. A SELECT is enough, and it
  // costs nothing beyond the round trip the status request already makes.
  let databaseBytes: number | null = null;
  try {
    const probe = await db.prepare("SELECT 1 AS one").run();
    const size = Number((probe.meta as { size_after?: number } | undefined)?.size_after ?? NaN);
    if (Number.isFinite(size) && size > 0) databaseBytes = size;
  } catch {
    databaseBytes = null;
  }

  const ceilingBytes = opts?.ceilingBytes && opts.ceilingBytes > 0 ? opts.ceilingBytes : D1_FREE_CEILING_BYTES;
  const usage = databaseBytes == null ? null : databaseBytes / ceilingBytes;
  const warning: SearchStatus["warning"] =
    usage == null ? null : usage >= SIZE_CRITICAL_AT ? "critical" : usage >= SIZE_WARN_AT ? "approaching" : "ok";

  return {
    categories: state.map((s) => ({
      category: s.category,
      indexedAt: s.indexed_at,
      docCount: Number(s.doc_count ?? 0),
      dirty: s.dirty === 1,
      lastError: s.last_error ?? null,
      // Non-zero means that many packs were too big to index whole; part of
      // them is not searchable and the status says so.
      cappedPacks: Number((s as any).capped_packs ?? 0),
    })),
    documents,
    documentBytes,
    databaseBytes,
    ceilingBytes,
    usagePercent: usage == null ? null : Math.round(usage * 1000) / 10,
    warning,
  };
}

/** Folded form of a query, exported so a caller can echo "showing results for". */
export { foldText };
