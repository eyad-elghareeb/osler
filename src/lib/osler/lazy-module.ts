/**
 * One shared module-load promise that is retried after a rejection.
 *
 * The markdown renderer loads its parser plugins dynamically so they stay out
 * of the initial bundle, and it memoises the load promise so a second question
 * costs nothing. Memoising with `??=` alone also memoises the FAILURE: one
 * rejected import — a flaky connection, a chunk rotated by a deploy under an
 * open tab, a service-worker race — and every later render for the life of the
 * page inherits it, with no way back short of a reload.
 *
 * A rejected dynamic import is a fact about the network, not about the code, so
 * the slot is cleared and the next caller tries again. Browsers do not keep a
 * failed chunk fetch in the module map, so that retry really does re-fetch.
 */
export function createRetryingLoader<T>(load: () => Promise<T>): () => Promise<T> {
  let promise: Promise<T> | null = null;
  return () => {
    const current = (promise ??= load());
    // Clear only the promise that actually rejected: if the slot was refilled
    // by a later caller in the meantime, that newer attempt must survive. The
    // handler also keeps a rejection from surfacing as unhandled — the caller
    // awaiting `current` is the one that decides what the failure means.
    current.catch(() => {
      if (promise === current) promise = null;
    });
    return current;
  };
}
