/**
 * The question-reference index: `<ref>` → [pack path, item id].
 *
 * The QBank's "Build from IDs" panel resolves a pasted question ID through a
 * single generated file per category. Content is JSON packs in R2, so the
 * identity of a question has to travel with the content rather than live in a
 * table: a file next to the packs is the same on every instance that holds the
 * same pack, needs no content rewrite, and can be rebuilt from the content at
 * any time.
 *
 * Every form a reader can name an item by lives in one map, all pointing at
 * the same [pack path, item id]:
 *
 *   · the bare site-wide number (`1042`) — what a student types into search;
 *   · the stored `qid` verbatim when it is not that number (a legacy
 *     `Q-1042`, or any other authored ID) — what a paste of the old form names;
 *   · the path-qualified item id (`cardiology/acute-coronary#q-ac-001`),
 *     which is already unique across packs and needs no content change.
 *
 * The keys are additive, never either/or. The alias is a permanent fallback,
 * not a migration step: content that ships in the repo and lands on many
 * instances keeps it forever, because a per-instance number cannot be the
 * identity of a shared file — and a reference written before the corpus was
 * numbered must keep resolving after it is. The local manifest generator
 * (`scripts/generate-content-manifests.js`) emits the same keys; the two
 * builders disagreeing is how a ref resolved on a bundled instance and
 * stopped resolving on a cloud one.
 *
 * This module is pure on purpose. The search-index rebuild feeds it the pack
 * bodies it has already read and writes the result; the rules here are pinned
 * by the question-reference section of __tests__/search-index.test.ts.
 */

/** File name, beside the category's packs. Also the name the pack scan must
 *  skip so the index never becomes a phantom pack. */
export const QID_INDEX_FILE = "qid-index.json";

/** Where the file lives for one category, relative to the bucket root. */
export function qidIndexKey(category: string): string {
  return `content-files/${category}/${QID_INDEX_FILE}`;
}

export interface QidIndex {
  version: 1;
  entries: Record<string, [string, string]>;
}

export interface QuestionRef {
  ref: string;
  /** Category-relative pack folder, no trailing slash. */
  path: string;
  id: string;
}

/**
 * Every addressable item in one pack body.
 *
 * Mirrors the QBank's own pool: flat questions, passage sub-questions, EMQ
 * stems and written prompts. Passages, EMQ sets and chapters are containers,
 * not questions, so they are not addressable. Written prompts are included
 * even though the search extractor skips them — a written test can be built
 * from IDs too, and the two consumers want different subsets.
 *
 * An item with no `id` cannot be addressed, so it is left out rather than
 * given a positional key that would change the next time the pack is edited.
 */
export function collectQuestionRefs(data: unknown, packPath: string): QuestionRef[] {
  const path = String(packPath ?? "").replace(/\/+$/, "");
  const out: QuestionRef[] = [];
  const push = (item: any) => {
    if (!item || typeof item !== "object") return;
    if (typeof item.id !== "string" || !item.id.trim()) return;
    const id = item.id.trim();
    const keys = new Set<string>([`${path}#${id}`.toUpperCase()]);
    // The stored form, verbatim: a legacy `Q-1042` or any other authored ID
    // stays pasteable exactly as written.
    if (typeof item.qid === "string" && item.qid.trim()) keys.add(item.qid.trim().toUpperCase());
    // The bare number, whenever the stored value names one. The editor and
    // the backfill store bare digits, but a pack that arrived by import or
    // raw JSON can carry the number as a JSON number or in the legacy
    // `Q-1042` form — both display as question 1042 and both must answer to
    // a typed "1042", which only ever looks up the bare key (ref-lookup.ts).
    // Canonical digits only: `Q-007` is a distinct legacy ID, not question 7.
    const bare =
      typeof item.qid === "number" && Number.isSafeInteger(item.qid) && item.qid >= 1 && item.qid <= 9_999_999
        ? String(item.qid)
        : typeof item.qid === "string"
          ? (/^(?:[qQ]\s*[-_ ]?\s*)?([1-9][0-9]{0,6})$/.exec(item.qid.trim())?.[1] ?? null)
          : null;
    if (bare) keys.add(bare);
    for (const ref of keys) out.push({ ref, path, id });
  };

  const body = (data ?? {}) as any;
  if (Array.isArray(body.questions)) body.questions.forEach(push);
  if (Array.isArray(body.prompts)) body.prompts.forEach(push);
  if (Array.isArray(body.passages)) {
    for (const passage of body.passages) {
      if (Array.isArray(passage?.questions)) passage.questions.forEach(push);
    }
  }
  if (Array.isArray(body.emqs)) {
    for (const set of body.emqs) {
      if (Array.isArray(set?.stems)) set.stems.forEach(push);
    }
  }
  return out;
}

/**
 * Fold per-pack refs into the file body.
 *
 * First writer wins for a repeated key: two packs carrying the same qid is a
 * content mistake (a copied pack that should have been re-stamped), and the
 * index must still be deterministic rather than let the last pack read win.
 *
 * "First" has to mean first in a fixed order, not first in whatever order R2
 * listed the packs - sorting by the key alone leaves two packs that claim the
 * same qid tied, and a tie is resolved by scan order, which is the very thing
 * this is meant not to depend on. The sort below is the guarantee: key, then
 * pack path, then item id, so the winner of a collision is a property of the
 * content. search-index.test.ts "is deterministic when two packs claim the
 * same id" holds it to that.
 */
export function buildQidIndex(refs: QuestionRef[]): QidIndex {
  const entries: Record<string, [string, string]> = {};
  const byKeyThenPath = (a: QuestionRef, b: QuestionRef) =>
    a.ref < b.ref ? -1 : a.ref > b.ref ? 1
    : a.path < b.path ? -1 : a.path > b.path ? 1
    : a.id < b.id ? -1 : a.id > b.id ? 1
    : 0;
  const sorted = [...refs].sort(byKeyThenPath);
  for (const { ref, path, id } of sorted) {
    if (!ref || !id) continue;
    if (!entries[ref]) entries[ref] = [path, id];
  }
  return { version: 1, entries };
}
