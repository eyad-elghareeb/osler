/**
 * A tiny TTL cache for remote search answers.
 *
 * Typing is backspace-heavy — "potassium" -> "potassiu" ->
 * "potassium" — and reopening the panel re-asks the same query;
 * each used to be a Worker request and an index walk. Answers live
 * for a minute, bounded at 50 entries with the oldest evicted
 * first. The caller keys entries by URL plus credential, so one
 * reader never inherits another reader's entitlement-filtered page,
 * and only successful answers are stored.
 *
 * Pure and dependency-free so the panel path and the tests share it.
 */
export class SearchCache<T> {
  private entries = new Map<string, { at: number; value: T }>();

  constructor(
    private ttlMs = 60_000,
    private max = 50,
  ) {}

  get(key: string, now: number): T | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    if (now - hit.at >= this.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    // Refresh recency: the queries being typed are the ones kept.
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit.value;
  }

  set(key: string, value: T, now: number): void {
    this.entries.delete(key);
    while (this.entries.size >= this.max) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.entries.set(key, { at: now, value });
  }
}
