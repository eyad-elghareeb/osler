/**
 * Support-thread list shaping.
 *
 * `GET/POST /v1/support/threads` has two branches. The authenticated one
 * selects the caller's own threads; the guest one accepts a map of thread id →
 * access token and returns only the threads whose token passes a timing-safe
 * hash comparison. Both return the same shape, and `support.ts` on the client
 * reads `thread.messages` off THAT list response to recover a ticket's root
 * message and its latest admin reply — merging the result over the locally
 * cached record, so a thread that came back without its messages overwrites
 * good local data with `""` / `null`.
 *
 * So the messages have to be inlined here, not left to the per-thread
 * `GET /v1/support/threads/:id` endpoint, which this list path never calls.
 *
 * The grouping is keyed off the caller's already-authorized thread list rather
 * than off the message rows, so a message belonging to any other thread can
 * never be attached — the visibility boundary is structural instead of relying
 * on the WHERE clause alone.
 */

export interface SupportMessageRow {
  thread_id?: unknown;
}

/**
 * Attach each thread's messages, oldest first, to a list of thread rows.
 *
 * `threads` must already be in wire shape — callers pass D1 rows through
 * `mapSupportThreadRow` first, because that is what parses `context` and
 * validates `status` against the known set. This helper only groups.
 *
 * Thread ids and `thread_id` both come from D1 and are validated the same way
 * (a non-string is ignored) rather than trusted through a cast — the call
 * sites hand over `D1Result.results`, which is untyped.
 *
 * @param threads Thread rows the caller is already authorized to see. Defines
 *   the visibility boundary: nothing outside this list is ever returned.
 * @param rows Raw `support_messages` rows, already filtered to
 *   `deleted_at IS NULL` and ordered by `created_at ASC, id ASC` by the caller.
 *   Row order is preserved within each thread.
 * @param mapMessage Projects a raw message row to the wire shape.
 */
export function supportThreadsWithMessages<T, M>(
  threads: readonly T[],
  rows: readonly (SupportMessageRow & Record<string, unknown>)[],
  mapMessage: (row: never) => M,
): Array<T & { messages: M[] }> {
  const authorized = new Set<string>();
  for (const thread of threads) {
    const id = (thread as { id?: unknown })?.id;
    if (typeof id === "string") authorized.add(id);
  }
  const byThread = new Map<string, M[]>();
  for (const row of rows) {
    const key = typeof row.thread_id === "string" ? row.thread_id : null;
    // A row for a thread outside `threads` is dropped, not queued.
    if (key === null || !authorized.has(key)) continue;
    const list = byThread.get(key);
    if (list) list.push(mapMessage(row as never));
    else byThread.set(key, [mapMessage(row as never)]);
  }
  return threads.map((thread) => ({
    ...thread,
    messages: byThread.get((thread as { id?: unknown })?.id as string) ?? [],
  }));
}
