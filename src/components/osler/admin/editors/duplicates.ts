/**
 * Near-duplicate question detection (framework-free).
 *
 * Two uses: intra-pack warnings on save (cheap, runs synchronously) and an
 * on-demand library scan (shingle index + trigram refine, fast enough for
 * thousands of questions without blocking the tab).
 */

/** Minimum question/stem handled by every extractor below. */
export interface DraftStem {
  id: string;
  stem: string;
}

/** Pull every answerable stem out of a parsed pack body: flat questions,
 *  EMQ set stems, and bank passage sub-questions. */
export function extractStems(parsed: any): DraftStem[] {
  if (!parsed || typeof parsed !== "object") return [];
  const out: DraftStem[] = [];
  const push = (id: unknown, stem: unknown, fallback: string) => {
    if (typeof stem !== "string") return;
    const text = stem.trim();
    if (!text) return;
    out.push({ id: typeof id === "string" && id ? id : fallback, stem: text });
  };
  if (Array.isArray(parsed.questions)) {
    parsed.questions.forEach((q: any, i: number) =>
      push(q?.id, q?.question ?? q?.stem, `q${i + 1}`),
    );
  }
  if (Array.isArray(parsed.emqs)) {
    parsed.emqs.forEach((set: any, si: number) => {
      if (Array.isArray(set?.stems)) {
        set.stems.forEach((s: any, i: number) =>
          push(s?.id, s?.question ?? s?.stem, `emq${si + 1}s${i + 1}`),
        );
      }
    });
  }
  if (Array.isArray(parsed.passages)) {
    parsed.passages.forEach((p: any, pi: number) => {
      if (Array.isArray(p?.questions)) {
        p.questions.forEach((q: any, i: number) =>
          push(q?.id, q?.question ?? q?.stem, `p${pi + 1}q${i + 1}`),
        );
      }
    });
  }
  return out;
}

/** Normalize for comparison: lowercase, strip punctuation/formatting and
 *  collapse whitespace. Two stems that differ only in quoting, option
 *  letters, or line breaks normalize identically. */
export function normalizeStem(s: string): string {
  return s
    .toLowerCase()
    .replace(/[`*_~#>|\\/\-_+=(){}\[\]]/g, " ")
    .replace(/[^a-z0-9\u0600-\u06ff\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function trigrams(s: string): Set<string> {
  const grams = new Set<string>();
  const t = `  ${s} `;
  for (let i = 0; i + 3 <= t.length; i++) grams.add(t.slice(i, i + 3));
  return grams;
}

/** Trigram Jaccard similarity over normalized stems (0–1). */
export function trigramSimilarity(a: string, b: string): number {
  const na = normalizeStem(a);
  const nb = normalizeStem(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const ga = trigrams(na);
  const gb = trigrams(nb);
  let inter = 0;
  for (const g of ga) if (gb.has(g)) inter++;
  return inter / (ga.size + gb.size - inter);
}

export interface StemPair {
  a: DraftStem;
  b: DraftStem;
  score: number;
}

/** All intra-pack pairs at or above threshold (default 0.85). Skips
 *  very short stems (< 24 normalized chars) — greetings and one-liners
 *  ("Define X") collide constantly and are never real duplicates. */
export function findIntraPackDuplicates(
  stems: DraftStem[],
  threshold = 0.85,
): StemPair[] {
  const pairs: StemPair[] = [];
  for (let i = 0; i < stems.length; i++) {
    for (let j = i + 1; j < stems.length; j++) {
      if (normalizeStem(stems[i].stem).length < 24) continue;
      if (normalizeStem(stems[j].stem).length < 24) continue;
      const score = trigramSimilarity(stems[i].stem, stems[j].stem);
      if (score >= threshold) {
        pairs.push({ a: stems[i], b: stems[j], score });
      }
    }
  }
  pairs.sort((x, y) => y.score - x.score);
  return pairs;
}

/** One library question with its pack address for the results list. */
export interface LibraryStem extends DraftStem {
  packTitle: string;
  packPath: string;
}

export interface LibraryMatch {
  draftId: string;
  draftStem: string;
  packTitle: string;
  packPath: string;
  matchStem: string;
  score: number;
}

function wordShingles(normalized: string, k = 3): string[] {
  const words = normalized.split(" ").filter(Boolean);
  if (words.length < k) return words.length > 0 ? [words.join(" ")] : [];
  const out: string[] = [];
  for (let i = 0; i + k <= words.length; i++) {
    out.push(words.slice(i, i + k).join(" "));
  }
  return out;
}

/** Inverted index: 3-word shingle → library entry indices. Built once per
 *  scan, then each draft stem only scores entries it shares shingles with
 *  instead of the whole library. */
export function buildShingleIndex(entries: LibraryStem[]): Map<string, number[]> {
  const index = new Map<string, number[]>();
  entries.forEach((e, i) => {
    for (const sh of wordShingles(normalizeStem(e.stem))) {
      const list = index.get(sh);
      if (list) list.push(i);
      else index.set(sh, [i]);
    }
  });
  return index;
}

/** Draft stems vs the library. Short drafts (< 24 chars) and entries from
 *  `skipPaths` (the pack being edited — saving a published pack must not
 *  flag itself) are excluded. Returns matches at or above threshold,
 *  best first, capped at `limit`. */
export function findLibraryMatches(
  drafts: DraftStem[],
  entries: LibraryStem[],
  index: Map<string, number[]>,
  skipPaths: string[],
  threshold = 0.8,
  limit = 50,
): LibraryMatch[] {
  const skip = new Set(skipPaths);
  const matches: LibraryMatch[] = [];
  for (const d of drafts) {
    const norm = normalizeStem(d.stem);
    if (norm.length < 24) continue;
    const votes = new Map<number, number>();
    for (const sh of wordShingles(norm)) {
      const list = index.get(sh);
      if (!list) continue;
      for (const i of list) votes.set(i, (votes.get(i) ?? 0) + 1);
    }
    for (const [i, shared] of votes) {
      // Single-shingle overlap on a long draft is noise, not signal.
      if (shared < 2 && norm.split(" ").length > 6) continue;
      const e = entries[i];
      if (skip.has(e.packPath)) continue;
      const score = trigramSimilarity(d.stem, e.stem);
      if (score >= threshold) {
        matches.push({
          draftId: d.id,
          draftStem: d.stem,
          packTitle: e.packTitle,
          packPath: e.packPath,
          matchStem: e.stem,
          score,
        });
      }
    }
  }
  matches.sort((x, y) => y.score - x.score);
  return matches.slice(0, limit);
}

// ── Intra-pack merging ───────────────────────────────────────────────────
// Merging folds item B into item A (A keeps its id and position; B is
// removed). Tags union, longer text wins per field, and whichever side has
// the fuller option list keeps its answer key with it — so no merge can
// silently re-key a question.

/** Union of two string arrays, preserving first-seen order. */
export function unionStrings(a: unknown, b: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]) {
    const s = String(v ?? "").trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

/** Longer of two text values (trimmed comparison, winner returned raw). */
function longerText(a: unknown, b: unknown): unknown {
  const sa = typeof a === "string" ? a : "";
  const sb = typeof b === "string" ? b : "";
  if (!sa.trim()) return b;
  if (!sb.trim()) return a;
  return sb.trim().length > sa.trim().length ? b : a;
}

/** Non-empty-count of an option list (string or { text } entries). */
function optionWeight(list: unknown): number {
  if (!Array.isArray(list)) return -1;
  let n = 0;
  for (const o of list) {
    const t = typeof o === "string" ? o : (o as any)?.text ?? "";
    if (String(t ?? "").trim()) n++;
  }
  return n + list.length / 100;
}

/** Union of two image-ref fields (string | object | array of either). */
function unionImages(a: unknown, b: unknown): unknown {
  const norm = (v: unknown): unknown[] => {
    if (v == null) return [];
    return Array.isArray(v) ? v : [v];
  };
  const merged: unknown[] = [];
  const seen = new Set<string>();
  for (const v of [...norm(a), ...norm(b)]) {
    const key = typeof v === "string" ? v : JSON.stringify(v);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(v);
  }
  if (merged.length === 0) return undefined;
  return merged;
}

/** Fold `drop` into `keep`: tags union, longest text wins, fuller option
 *  list wins with its own answer key. Never mutates its inputs. */
export function mergeDuplicateItems(keep: any, drop: any): any {
  if (!keep || typeof keep !== "object") return drop;
  if (!drop || typeof drop !== "object") return keep;
  const next: any = { ...keep };
  for (const f of ["question", "stem", "prompt", "content", "modelAnswer", "sampleAnswer", "explanation", "label"]) {
    if (f in keep || f in drop) next[f] = longerText(keep[f], drop[f]);
  }
  // Options travel with their answer key: take whichever side is fuller.
  const kOpts = Array.isArray(keep.options) ? keep.options : Array.isArray(keep.choices) ? keep.choices : null;
  const dOpts = Array.isArray(drop.options) ? drop.options : Array.isArray(drop.choices) ? drop.choices : null;
  if (kOpts || dOpts) {
    const useDrop = optionWeight(dOpts) > optionWeight(kOpts);
    const src = useDrop ? drop : keep;
    if (Array.isArray(keep.options) || Array.isArray(drop.options)) next.options = src.options ?? src.choices ?? keep.options;
    else next.choices = src.choices ?? src.options ?? keep.choices;
    next.correct = typeof src.correct === "number" ? src.correct : keep.correct;
  }
  const tags = unionStrings(keep.tags, drop.tags);
  if (tags.length > 0) next.tags = tags;
  else delete next.tags;
  // Written-prompt rubric: union by serialized value (string or object rows).
  if (Array.isArray(keep.rubric) || Array.isArray(drop.rubric)) {
    const seen = new Set<string>();
    const rubric: unknown[] = [];
    for (const r of [...(keep.rubric ?? []), ...(drop.rubric ?? [])]) {
      const key = typeof r === "string" ? r : JSON.stringify(r);
      if (seen.has(key)) continue;
      seen.add(key);
      rubric.push(r);
    }
    if (rubric.length > 0) next.rubric = rubric;
  }
  for (const f of ["images", "explanationImages", "choiceImages"]) {
    const merged = unionImages(keep[f], drop[f]);
    if (merged !== undefined) next[f] = merged;
    else delete next[f];
  }
  for (const f of ["difficulty", "wordLimit", "chapter", "chapterId", "time"]) {
    if (next[f] == null && drop[f] != null) next[f] = drop[f];
  }
  // Passage children / nested questions: keep both sides' unique ids.
  for (const f of ["questions", "children"]) {
    const ka = Array.isArray(keep[f]) ? keep[f] : null;
    const db = Array.isArray(drop[f]) ? drop[f] : null;
    if (ka || db) {
      const seen = new Set<string>();
      const out: unknown[] = [];
      for (const it of [...(ka ?? []), ...(db ?? [])]) {
        const key = (it as any)?.id != null ? String((it as any).id) : JSON.stringify(it);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(it);
      }
      next[f] = out;
    }
  }
  // A longer correct-side option list already carried its key above; when
  // neither side had options there is nothing to re-key.
  return next;
}

export interface LocatedItem {
  item: any;
  holder: any[];
  index: number;
}

/** Find a question/prompt/stem by id across every pack shape. Searches
 *  flat questions, passage sub-questions, prompts (+ children), EMQ stems. */
export function locateItem(parsed: any, id: string): LocatedItem | null {
  if (!parsed || typeof parsed !== "object") return null;
  const scan = (holder: unknown): LocatedItem | null => {
    if (!Array.isArray(holder)) return null;
    const i = holder.findIndex((it: any) => it?.id === id);
    return i >= 0 ? { item: holder[i], holder, index: i } : null;
  };
  let found = scan(parsed.questions);
  if (found) return found;
  if (Array.isArray(parsed.passages)) {
    for (const p of parsed.passages) {
      found = scan((p as any)?.questions);
      if (found) return found;
    }
  }
  found = scan(parsed.prompts);
  if (found) return found;
  if (Array.isArray(parsed.prompts)) {
    for (const p of parsed.prompts) {
      found = scan((p as any)?.children);
      if (found) return found;
    }
  }
  if (Array.isArray(parsed.emqs)) {
    for (const set of parsed.emqs) {
      found = scan((set as any)?.stems);
      if (found) return found;
    }
  }
  return null;
}

/** Merge B into A inside a cloned pack body. Returns the new body plus the
 *  merged item, or null when either id is missing (stale pair). */
export function mergeParsedPair(parsed: any, idA: string, idB: string): { next: any; merged: any } | null {
  if (!parsed || idA === idB) return null;
  let next: any;
  try {
    next = JSON.parse(JSON.stringify(parsed));
  } catch {
    return null;
  }
  const locA = locateItem(next, idA);
  const locB = locateItem(next, idB);
  if (!locA || !locB || locA.item === locB.item) return null;
  const merged = mergeDuplicateItems(locA.item, locB.item);
  locA.holder[locA.index] = merged;
  const bIdx = locB.holder.indexOf(locB.item);
  if (bIdx >= 0) locB.holder.splice(bIdx, 1);
  return { next, merged };
}
