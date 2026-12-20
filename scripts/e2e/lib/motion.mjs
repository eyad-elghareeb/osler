/**
 * The pause-under-modal primitive, judged.
 *
 * While a modal is open the primitive pauses CSS and framer animations inside
 * `.osler-page` and plays them again on close. Two things can go wrong and
 * only one of them is visible: an animation that keeps running behind the
 * modal (wasted frames, a page that looks alive under a wall), and - the one
 * this exists for - an animation that resumes from zero, so the page visibly
 * restarts the moment the modal closes.
 *
 * Counting is not enough for the second: a restarted animation is still
 * running, still the same kind, and the count is identical. So the samples
 * carry `currentTime`, and the judge fails when a resumed animation's time is
 * behind where it was when the modal opened.
 *
 * The judging half is pure so it can be tested without a browser; the
 * sampling half runs in the page and lives in the spec.
 */

/** Only the animations that are actually running, not paused or finished. */
export function runningOnly(samples) {
  return (samples || []).filter((s) => s && s.state === "running");
}

/**
 * Nothing inside the page container may still be running, and something
 * outside it must be - otherwise the zero could mean the browser stopped
 * everything for a reason of its own.
 */
export function assertPaused(during, documentRunning, label) {
  const running = runningOnly(during);
  if (running.length) {
    const first = running[0];
    throw new Error(`${label}: ${running.length} animation(s) still running inside .osler-page while the modal is open, e.g. ${first.name}`);
  }
  if (!documentRunning) {
    throw new Error(`${label}: nothing at all was running in the document while the modal was open, so the pause cannot be told apart from a stalled page`);
  }
  return (during || []).length;
}

/**
 * Every animation that was running before must still be there, still running,
 * and no further back in its own timeline than it was. A recreated animation
 * is a restart, which is the failure this checks for.
 */
export function assertResumed(before, after, label) {
  const wasRunning = runningOnly(before);
  if (!wasRunning.length) {
    throw new Error(`${label}: nothing was running before the modal opened, so resuming cannot be observed`);
  }
  const byId = new Map((after || []).map((s) => [s.id, s]));
  const restarted = [];
  const missing = [];
  for (const b of wasRunning) {
    const a = byId.get(b.id);
    if (!a) {
      missing.push(b);
      continue;
    }
    if (a.state !== "running") continue; // paused again or finished; not a restart
    if (a.time + 2 < b.time) restarted.push({ before: b, after: a });
  }
  if (missing.length) {
    throw new Error(
      `${label}: ${missing.length} animation(s) were replaced rather than resumed, e.g. ${missing[0].name} - a recreated animation starts from zero`,
    );
  }
  if (restarted.length) {
    const r = restarted[0];
    throw new Error(`${label}: ${r.after.name} resumed at ${r.after.time}ms after being at ${r.before.time}ms, so it restarted instead of continuing`);
  }
  return wasRunning.length;
}
