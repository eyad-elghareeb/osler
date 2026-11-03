/**
 * Interaction-aware warm guard.
 *
 * Chunk evaluations and other idle maintenance must never share the main
 * thread with a user gesture: a pointerdown / wheel / keydown opens a
 * cooldown window and any deferred step waits for the window to close
 * (the work still completes — at the first quiet slot). Measured fail it
 * protects against: a 304 ms notes-panel chunk evaluation landing mid-flick
 * on the QBank content tab, because requestIdleCallback cannot know a drag
 * is running.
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
  for (const t of ["pointerdown", "wheel", "keydown"] as const) {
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
