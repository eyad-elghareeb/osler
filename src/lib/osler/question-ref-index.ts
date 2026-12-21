/**
 * Question reference index — the fetch half.
 *
 * Content is authored as JSON packs and published to R2, so a question's
 * identity has to travel with the content rather than live in one database.
 * The index is generated next to each category manifest by
 * `scripts/generate-content-manifests.js` (and by the Worker's manifest
 * builder on cloud instances) and served as a plain content file:
 *
 *   { "version": 1, "entries": { "<REF>": ["<pack path>", "<item id>"] } }
 *
 * The entry key is the question's site-wide ID when the content carries one.
 * Until the corpus has IDs, the key is the path-qualified item id
 * (`cardiology/acute-coronary#q-ac-001`), which is already unique across packs
 * and needs no content change. The parsing and resolution rules live in
 * question-refs.ts (pure, unit-tested); this module only gets the file here.
 */

import { fetchWithLocalFallback } from "./content";
import { contentFileUrl } from "./content-url";
import type { QuestionRefIndex } from "./question-refs";

export type { QuestionRefIndex, QuestionRefResolution, QuestionRefTarget } from "./question-refs";
export { resolveQuestionRefs } from "./question-refs";

const INDEX_FILE = "qid-index.json";
/**
 * A content fetch that never settles is worse than one that fails: the reader
 * gets a spinner with no end and no way to tell a slow Worker from a 500 from
 * a dead network. Fifteen seconds, not eight: these readers are on phones in
 * Egypt against a cold Worker, and a timeout that fires on a slow-but-working
 * connection is worse than the spinner, because it says the check failed when
 * it did not. The card says "this is taking longer than usual" well before
 * this fires.
 */
const INDEX_TIMEOUT_MS = 15_000;
const indexMemo = new Map<string, Promise<QuestionRefIndex | null>>();

/**
 * Load (and memoize) the index for one category.
 *
 * Returns null when the index is absent or unreadable: an instance whose
 * content predates the index should show "no question index yet", not an
 * error state. The memo is per browser session; a publish bumps the content
 * version, which changes the cache-busted URL on the next full load.
 */
export async function loadQuestionRefIndex(category = "qbank"): Promise<QuestionRefIndex | null> {
  const existing = indexMemo.get(category);
  if (existing) return existing;

  const promise = (async (): Promise<QuestionRefIndex | null> => {
    const primary = contentFileUrl(category, INDEX_FILE);
    const fallback = `/osler-content/${category}/${INDEX_FILE}`;
    try {
      const res = await Promise.race([
        fetchWithLocalFallback(primary, fallback),
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error("qid-index fetch timed out")), INDEX_TIMEOUT_MS);
        }),
      ]);
      if (!res.ok) return null;
      const data = (await res.json()) as Partial<QuestionRefIndex>;
      if (!data || typeof data !== "object" || !data.entries || typeof data.entries !== "object") return null;
      return { version: Number(data.version) || 1, entries: data.entries as QuestionRefIndex["entries"] };
    } catch {
      return null;
    }
  })();

  indexMemo.set(category, promise);
  return promise;
}

/**
 * Load the index with a deadline that does not depend on the fetch settling.
 *
 * This is not a race, and the difference is the whole point. `loadQuestionRefIndex`
 * races its fetch against a 15s reject, which is only a guarantee if BOTH
 * branches settle - and on 2026-12-21 the card sat in "Checking IDs..." past
 * twenty-five seconds in the e2e run, so one of them did not. A race cannot give
 * you the property "the card always leaves loading"; a timer that sets the state
 * itself can, because it does not wait for anything.
 *
 * `onSettle` is called exactly once: by the fetch if it answers first, otherwise
 * by the deadline, and never twice. Returns a cancel for unmount.
 */
export function loadIndexWithin(
  load: () => Promise<QuestionRefIndex | null>,
  timeoutMs: number,
  onSettle: (index: QuestionRefIndex | null) => void,
): () => void {
  let settled = false;
  const settle = (index: QuestionRefIndex | null) => {
    if (settled) return;
    settled = true;
    onSettle(index);
  };
  const timer = setTimeout(() => settle(null), timeoutMs);
  load().then(
    (index) => settle(index),
    () => settle(null),
  );
  return () => clearTimeout(timer);
}

/** Test seam: drop the memo so a caller can load a different index. */
export function resetQuestionRefIndexCache(): void {
  indexMemo.clear();
}
