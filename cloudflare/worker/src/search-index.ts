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

import { foldAligned, foldText, closestTerms, fuzzyAnchor, indexText, parseQuery } from "./search-normalise";
import { ledgerFrom, opReserve, type OpLedger } from "./backfill-scope";

/** Categories whose packs carry question text today. */
export const SEARCH_CATEGORIES = ["qbank"] as const;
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
  await db.prepare(`CREATE INDEX IF NOT EXISTS search_docs_pack ON search_docs(category, pack_uid)`).run();
  await db
    .prepare(
      `CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(title, body, tokenize = 'unicode61 remove_diacritics 2')`,
    )
    .run();
  await db.prepare(`CREATE VIRTUAL TABLE IF NOT EXISTS search_vocab USING fts5vocab(search_fts, 'row')`).run();
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS search_state (
        category TEXT PRIMARY KEY,
        indexed_at INTEGER,
        doc_count INTEGER NOT NULL DEFAULT 0,
        dirty INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        content_version TEXT
      )`,
    )
    .run();
}

/* ─────────────────────────── dirty marking ─────────────────────────────── */

/**
 * Record that a category's published content changed.
 *
 * Called from the one place every content change passes through (the manifest
 * write). Never throws: a search index that cannot be marked dirty must not be
 * able to fail the publish that marked it.
 */
export async function markSearchDirty(env: any, categories: string[], nowMs: number): Promise<void> {
  const db = env?.DB as D1Database | undefined;
  if (!db) return;
  const wanted = Array.from(new Set(categories.filter((c) => (SEARCH_CATEGORIES as readonly string[]).includes(c))));
  if (!wanted.length) return;
  try {
    for (const category of wanted) {
      await db
        .prepare(
          `INSERT INTO search_state (category, indexed_at, doc_count, dirty) VALUES (?, NULL, 0, 1)
           ON CONFLICT(category) DO UPDATE SET dirty = 1`,
        )
        .bind(category)
        .run();
    }
  } catch {
    // A database that has not had the migration yet, or a transient D1 error.
    // The next publish marks it again; the cron also sweeps on its own.
    void nowMs;
  }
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
  const docs: SearchDocInput[] = [];
  const push = (doc: SearchDocInput | null) => {
    if (!doc) return;
    if (docs.length >= MAX_DOCS_PER_PACK) return;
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

  return docs;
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
  /** False when the op budget ran out; the category stays dirty. */
  complete: boolean;
  error?: string;
}

async function r2Text(env: any, key: string): Promise<string | null> {
  if (!env?.CONTENT) return null;
  try {
    const obj = await env.CONTENT.get(key);
    if (!obj) return null;
    if (typeof obj.size === "number" && obj.size > MAX_PACK_BYTES) return null;
    return await obj.text();
  } catch {
    return null;
  }
}

async function deletePackDocs(db: D1Database, category: string, packUid: string): Promise<void> {
  const ids = await db
    .prepare(`SELECT id FROM search_docs WHERE category = ? AND pack_uid = ?`)
    .bind(category, packUid)
    .all<{ id: number }>();
  const rows = ids.results ?? [];
  if (!rows.length) return;
  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    const chunk = rows.slice(i, i + BATCH_SIZE);
    const statements = chunk.map((r) => db.prepare(`DELETE FROM search_fts WHERE rowid = ?`).bind(r.id));
    statements.push(db.prepare(`DELETE FROM search_docs WHERE category = ? AND pack_uid = ?`).bind(category, packUid));
    await db.batch(statements);
  }
}

/**
 * Replace one pack's documents.
 *
 * Delete-then-insert rather than diff: a pack is small, and a diff would need
 * to prove it handled every field that feeds the index. Ids come back from
 * `last_row_id` so each FTS row is written against its document's rowid.
 */
async function replacePackDocs(
  db: D1Database,
  category: string,
  packUid: string,
  docs: SearchDocInput[],
  nowMs: number,
): Promise<number> {
  await deletePackDocs(db, category, packUid);
  if (!docs.length) return 0;
  for (let i = 0; i < docs.length; i += BATCH_SIZE) {
    const chunk = docs.slice(i, i + BATCH_SIZE);
    const insert = db
      .prepare(
        `INSERT INTO search_docs
          (doc_key, kind, category, pack_uid, pack_title, item_id, item_index, lang, title, title_fold, snippet, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
    const results = await db.batch(
      chunk.map((doc) =>
        insert.bind(
          doc.docKey,
          doc.kind,
          doc.category,
          doc.packUid,
          doc.packTitle,
          doc.itemId,
          doc.itemIndex,
          doc.lang,
          doc.title,
          foldText(doc.title),
          doc.snippet,
          nowMs,
        ),
      ),
    );
    const ids = results.map((r) => Number((r.meta as { last_row_id?: number } | undefined)?.last_row_id ?? 0));
    if (ids.some((id) => !id)) throw new Error("search index write returned no row id");
    const fts = db.prepare(`INSERT INTO search_fts (rowid, title, body) VALUES (?, ?, ?)`);
    const ftsResults = await db.batch(
      chunk.map((doc, index) =>
        fts.bind(ids[index] || null, foldText(doc.title), indexText(`${doc.title} ${doc.body}`)),
      ),
    );
    // A statement that silently did nothing would leave a document with no
    // index row: searchable never, invisible forever. Fail loudly instead.
    const failed = ftsResults.find((r) => !r.success) ?? results.find((r) => !r.success);
    if (failed) throw new Error(`search index write failed: ${(failed as { error?: string }).error ?? "unknown"}`);
  }
  return docs.length;
}

/**
 * Rebuild one category from what is published right now.
 *
 * The manifest is the source of truth for what exists, so a pack that was
 * unpublished, renamed or deleted simply is not in the list — and its documents
 * are deleted by the reconcile at the end. That is why no delete hook is needed
 * for correctness.
 */
export async function refreshCategory(
  env: any,
  category: string,
  opts?: { nowMs?: number; ledger?: OpLedger },
): Promise<RefreshResult> {
  const db = env?.DB as D1Database | undefined;
  const result: RefreshResult = { category, packs: 0, documents: 0, deletedPacks: 0, complete: true };
  if (!db) return { ...result, complete: false, error: "no_database" };
  if (!env?.CONTENT) return { ...result, complete: false, error: "no_content_storage" };
  const nowMs = opts?.nowMs ?? Date.now();
  const ledger = opts?.ledger ?? ledgerFrom(env);
  const reserve = opReserve(ledger.cap);

  try {
    ledger.used += 1;
    const raw = await r2Text(env, `content-manifests/${category}/manifest.json`);
    if (raw == null) {
      // No manifest means nothing is published in this category. That is an
      // empty index, not an error: the state row records it as indexed at zero.
      await writeState(db, category, nowMs, 0, null, false);
      return result;
    }
    let manifest: any;
    try {
      manifest = JSON.parse(raw);
    } catch {
      throw new Error(`manifest for ${category} is not valid JSON`);
    }
    const packs = manifestPacks(manifest, category);
    const seen = new Set<string>();

    for (const pack of packs) {
      if (ledger.used >= ledger.cap - reserve) {
        result.complete = false;
        break;
      }
      ledger.used += 1;
      const body = await r2Text(env, `content-files/${category}/${pack.path}${pack.file}`);
      if (body == null) continue; // listed but unreadable: leave whatever is indexed
      let data: any;
      try {
        data = JSON.parse(body);
      } catch {
        continue; // one broken file must not empty the category's index
      }
      const docs = extractPackDocuments(data, {
        category,
        packUid: pack.uid,
        packTitle: pack.title,
        lang: pack.lang,
      });
      result.packs += 1;
      result.documents += await replacePackDocs(db, category, pack.uid, docs, nowMs);
      seen.add(pack.uid);
    }

    // Reconcile: documents whose pack is no longer published go.
    if (result.complete) {
      const indexed = await db
        .prepare(`SELECT DISTINCT pack_uid FROM search_docs WHERE category = ?`)
        .bind(category)
        .all<{ pack_uid: string }>();
      for (const row of indexed.results ?? []) {
        if (seen.has(row.pack_uid)) continue;
        await deletePackDocs(db, category, row.pack_uid);
        result.deletedPacks += 1;
      }
      const count = await db
        .prepare(`SELECT COUNT(*) AS n FROM search_docs WHERE category = ?`)
        .bind(category)
        .first<{ n: number }>();
      await writeState(db, category, nowMs, Number(count?.n ?? 0), null, false);
    } else {
      // Partial: what landed is real, but the category is still stale.
      const count = await db
        .prepare(`SELECT COUNT(*) AS n FROM search_docs WHERE category = ?`)
        .bind(category)
        .first<{ n: number }>();
      await writeState(db, category, nowMs, Number(count?.n ?? 0), null, true);
    }
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await writeState(db, category, null, 0, message, true).catch(() => {});
    return { ...result, complete: false, error: message };
  }
}

async function writeState(
  db: D1Database,
  category: string,
  indexedAt: number | null,
  docCount: number,
  lastError: string | null,
  dirty: boolean,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO search_state (category, indexed_at, doc_count, dirty, last_error)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(category) DO UPDATE SET
         indexed_at = excluded.indexed_at,
         doc_count = excluded.doc_count,
         dirty = excluded.dirty,
         last_error = excluded.last_error`,
    )
    .bind(category, indexedAt, docCount, dirty ? 1 : 0, lastError)
    .run();
}

/** Rebuild every category that a publish has marked dirty. */
export async function refreshDirtyCategories(
  env: any,
  opts?: { nowMs?: number; ledger?: OpLedger; categories?: string[] },
): Promise<RefreshResult[]> {
  const db = env?.DB as D1Database | undefined;
  if (!db) return [];
  const ledger = opts?.ledger ?? ledgerFrom(env);
  const reserve = opReserve(ledger.cap);
  let rows: Array<{ category: string; dirty: number }> = [];
  try {
    const sql = opts?.categories?.length
      ? `SELECT category, dirty FROM search_state WHERE category IN (${opts.categories.map(() => "?").join(",")})`
      : `SELECT category, dirty FROM search_state WHERE dirty = 1`;
    const statement = opts?.categories?.length
      ? db.prepare(sql).bind(...opts.categories)
      : db.prepare(sql);
    const out = await statement.all<{ category: string; dirty: number }>();
    rows = out.results ?? [];
  } catch {
    // No search_state table yet (migration not applied): nothing to refresh.
    return [];
  }
  const results: RefreshResult[] = [];
  for (const row of rows) {
    if (!(SEARCH_CATEGORIES as readonly string[]).includes(row.category)) continue;
    if (opts?.categories?.length && !row.dirty) continue;
    if (ledger.used >= ledger.cap - reserve) {
      results.push({ category: row.category, packs: 0, documents: 0, deletedPacks: 0, complete: false, error: "budget" });
      continue;
    }
    results.push(await refreshCategory(env, row.category, { nowMs: opts?.nowMs, ledger }));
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

interface StateRow {
  category: string;
  indexed_at: number | null;
  doc_count: number;
  dirty: number;
  last_error?: string | null;
}

async function readState(db: D1Database): Promise<StateRow[]> {
  try {
    const rows = await db
      .prepare(`SELECT category, indexed_at, doc_count, dirty, last_error FROM search_state`)
      .all<StateRow>();
    return rows.results ?? [];
  } catch {
    // No table: the migration has not been applied on this instance. That is
    // "not built", never an error the student has to understand.
    return [];
  }
}

/** Candidate terms from the index's own vocabulary, anchored on the token's
 *  opening so a typo fallback never scans the corpus. */
async function vocabCandidates(db: D1Database, token: string): Promise<string[]> {
  const anchor = fuzzyAnchor(token);
  if (anchor.length < 2) return [];
  try {
    const rows = await db
      .prepare(`SELECT term FROM search_vocab WHERE term >= ? AND term < ? LIMIT 200`)
      .bind(anchor, `${anchor}\uffff`)
      .all<{ term: string }>();
    return (rows.results ?? []).map((r) => r.term);
  } catch {
    return [];
  }
}

/**
 * Search the index.
 *
 * Pass 1 is the folded, prefix-aware match. Pass 2 runs only when pass 1 came
 * back short and only for Latin tokens: it asks the vocabulary for terms within
 * the typo budget and re-runs with those. Arabic tokens are never corrected —
 * the folds already absorb the spelling variance Arabic actually has, and an
 * edit-distance guess on a three-letter Arabic root is how you end up
 * confidently showing the wrong disease.
 */
export async function searchContent(
  db: D1Database,
  params: { query: string; limit?: number; offset?: number; categories?: string[] },
): Promise<SearchOutcome> {
  const limit = Math.max(1, Math.min(50, params.limit ?? 20));
  const offset = Math.max(0, Math.min(500, params.offset ?? 0));
  const parsed = parseQuery(params.query ?? "");
  const state = await readState(db);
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
    return { ok: true, page: { items: [], total: 0, built, stale, indexedAt, corrected: [] } };
  }

  try {
    const first = await runMatch(db, parsed.expressions.join(" AND "), parsed.tokens, parsed.folded, limit, offset);
    if (first.total > 0 || offset > 0) {
      return { ok: true, page: { ...first, built, stale, indexedAt, corrected: [] } };
    }

    // Pass 2: typo tolerance, Latin only, bounded by the vocabulary range scan.
    const corrected: string[] = [];
    const expressions = [...parsed.expressions];
    for (let i = 0; i < parsed.tokens.length; i++) {
      const token = parsed.tokens[i];
      if (!token) continue;
      const candidates = await vocabCandidates(db, token);
      const terms = closestTerms(token, candidates, 4);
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
    const second = await runMatch(db, expressions.join(" AND "), parsed.tokens, parsed.folded, limit, offset);
    return { ok: true, page: { ...second, built, stale, indexedAt, corrected: Array.from(new Set(corrected)) } };
  } catch (error) {
    // Loud, and never an empty page: the caller turns this into a 503 with a
    // code so the panel can say "search failed" instead of "no results".
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function runMatch(
  db: D1Database,
  match: string,
  tokens: string[],
  folded: string,
  limit: number,
  offset: number,
): Promise<{ items: SearchHit[]; total: number }> {
  const countRow = await db
    .prepare(`SELECT COUNT(*) AS n FROM search_fts WHERE search_fts MATCH ?`)
    .bind(match)
    .first<{ n: number }>();
  const total = Number(countRow?.n ?? 0);
  if (!total) return { items: [], total: 0 };
  const rows = await db
    .prepare(
      `SELECT d.category, d.kind, d.pack_uid, d.pack_title, d.item_id, d.item_index, d.title, d.snippet,
              bm25(search_fts, 8.0, 2.0) AS score
         FROM search_fts
         JOIN search_docs d ON d.id = search_fts.rowid
        WHERE search_fts MATCH ?
        ORDER BY (bm25(search_fts, 8.0, 2.0) - CASE WHEN d.title_fold LIKE ? THEN 2.0 ELSE 0 END) ASC, d.id ASC
        LIMIT ? OFFSET ?`,
    )
    .bind(match, `${folded}%`, limit, offset)
    .all<any>();
  const items = (rows.results ?? []).map((row) => ({
    kind: String(row.kind),
    category: String(row.category),
    packUid: String(row.pack_uid),
    packTitle: String(row.pack_title),
    itemId: row.item_id == null ? null : String(row.item_id),
    itemIndex: row.item_index == null ? null : Number(row.item_index),
    title: String(row.title),
    snippet: makeSnippet(String(row.snippet), tokens),
    score: Number(row.score),
  }));
  return { items, total };
}

/** Per-category state for the admin panel. */
export async function searchStatus(db: D1Database): Promise<{
  categories: Array<{ category: string; indexedAt: number | null; docCount: number; dirty: boolean; lastError: string | null }>;
  documents: number;
}> {
  const state = await readState(db);
  let documents = 0;
  try {
    const row = await db.prepare(`SELECT COUNT(*) AS n FROM search_docs`).first<{ n: number }>();
    documents = Number(row?.n ?? 0);
  } catch {
    documents = 0;
  }
  return {
    categories: state.map((s) => ({
      category: s.category,
      indexedAt: s.indexed_at,
      docCount: Number(s.doc_count ?? 0),
      dirty: s.dirty === 1,
      lastError: s.last_error ?? null,
    })),
    documents,
  };
}

/** Folded form of a query, exported so a caller can echo "showing results for". */
export { foldText };
