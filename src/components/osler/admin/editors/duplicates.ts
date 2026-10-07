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
