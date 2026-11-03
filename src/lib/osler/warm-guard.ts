/**
 * Interaction-aware warm guard.
 *
 * Chunk evaluations and other idle maintenance must never share the main
 * thread with a user gesture. Listeners open a cooldown window and any
 * deferred step waits for the window to close (the work still completes —
 * at the first quiet slot):
 *  - pointer events (down/move): the gesture family. pointerdown opens the
 *    window; pointermove is REQUIRED for drags — a swipe-back drag longer
 *    than WINDOW_MS outlives its pointerdown's window (one pointerdown, no
 *    move listener), an idle callback fired mid-drag and a 57 KB route-chunk
 *    evaluation landed inside the gesture window. While the pointer is
 *    moving, the window stays open; work resumes only 1.5 seconds after
 *    the LAST motion.
 *  - wheel: scrolls likewise refresh the window.
 *  - keydown: keyboard-driven activity.
 */

const WINDOW_MS = 1500;

let guardInstalled = false;
let cooldownUntil = 0;

function markGesture() {
  cooldownUntil = performance.now() + WINDOW_MS;
}

export function installWarmGestureGuard(): void {
  if (typeof window === "undefined" || guardInstalled) return;
  guardInstalled = true;
  for (const t of ["pointerdown", "pointermove", "wheel", "keydown"] as const) {
    window.addEventListener(t, markGesture, { capture: true, passive: true });
  }
}

/** Run `run` once the gesture cooldown window has closed, re-checking at
 * 400ms ticks. Never throws the caller's error out of a timer loop. */
export function whenQuiet(run: () => void): void {
  const tick = () => {
    if (performance.now() >= cooldownUntil) run();
    else window.setTimeout(tick, 400);
  };
  tick();
}
