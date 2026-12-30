/**
 * Pomodoro timer logic for the official floating-widget plugin
 * (`osler.pomodoro`, Eyad 2026-12-30). Pure and timestamp-based: the
 * widget stores `endsAt`, never a ticking counter, so a refresh, a
 * sleeping tab or a phone lock cannot stretch a phase — remaining time
 * is always derived from the clock.
 */

export type PomodoroPhase = "focus" | "break" | "longBreak";

export interface PomodoroSettings {
  focusMinutes: number;
  breakMinutes: number;
  longBreakMinutes: number;
  cyclesBeforeLong: number;
  notify: boolean;
}

export const POMODORO_DEFAULTS: PomodoroSettings = {
  focusMinutes: 25,
  breakMinutes: 5,
  longBreakMinutes: 15,
  cyclesBeforeLong: 4,
  notify: true,
};

export interface PomodoroState {
  phase: PomodoroPhase;
  /** Focus sessions completed in the current set. */
  cycle: number;
  running: boolean;
  /** Epoch ms the running phase ends; null while paused/idle. */
  endsAt: number | null;
  /** Milliseconds left while paused (or the full phase while idle). */
  remainingMs: number;
}

function clampMinutes(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(180, Math.max(1, Math.round(n)));
}

/** Settings from the plugin install record, clamped to sane ranges. */
export function pomodoroSettings(raw: Record<string, unknown> | null | undefined): PomodoroSettings {
  const src = raw ?? {};
  return {
    focusMinutes: clampMinutes(src.focusMinutes, POMODORO_DEFAULTS.focusMinutes),
    breakMinutes: clampMinutes(src.breakMinutes, POMODORO_DEFAULTS.breakMinutes),
    longBreakMinutes: clampMinutes(src.longBreakMinutes, POMODORO_DEFAULTS.longBreakMinutes),
    cyclesBeforeLong: Math.min(12, Math.max(1, Math.round(Number(src.cyclesBeforeLong)) || POMODORO_DEFAULTS.cyclesBeforeLong)),
    notify: src.notify !== false,
  };
}

export function phaseDurationMs(phase: PomodoroPhase, settings: PomodoroSettings): number {
  const minutes = phase === "focus" ? settings.focusMinutes
    : phase === "break" ? settings.breakMinutes
    : settings.longBreakMinutes;
  return minutes * 60_000;
}

export function idleState(settings: PomodoroSettings): PomodoroState {
  return {
    phase: "focus", cycle: 0, running: false, endsAt: null,
    remainingMs: phaseDurationMs("focus", settings),
  };
}

/** Milliseconds left in the phase at `now` (never negative). */
export function remainingAt(state: PomodoroState, now: number): number {
  if (state.running && state.endsAt !== null) return Math.max(0, state.endsAt - now);
  return Math.max(0, state.remainingMs);
}

export function start(state: PomodoroState, now: number): PomodoroState {
  if (state.running) return state;
  return { ...state, running: true, endsAt: now + Math.max(0, state.remainingMs) };
}

export function pause(state: PomodoroState, now: number): PomodoroState {
  if (!state.running) return state;
  return { ...state, running: false, endsAt: null, remainingMs: remainingAt(state, now) };
}

/**
 * The phase after `state`'s phase completes (or is skipped): focus is
 * followed by a break — long after the last cycle of the set — and a
 * break is followed by focus. The next phase starts paused at its full
 * duration unless `autoStart` anchors it to `now`.
 */
export function advance(
  state: PomodoroState,
  settings: PomodoroSettings,
  now: number,
  autoStart = false,
): PomodoroState {
  let phase: PomodoroPhase;
  let cycle = state.cycle;
  if (state.phase === "focus") {
    cycle += 1;
    phase = cycle >= settings.cyclesBeforeLong ? "longBreak" : "break";
  } else {
    if (state.phase === "longBreak") cycle = 0;
    phase = "focus";
  }
  const duration = phaseDurationMs(phase, settings);
  return {
    phase, cycle,
    running: autoStart,
    endsAt: autoStart ? now + duration : null,
    remainingMs: duration,
  };
}

/**
 * Settle a running state against the clock: while the phase has ended,
 * advance (auto-starting each next phase from the previous end, so a
 * tab asleep through a whole break lands in the right phase, not one
 * phase behind). Returns the settled state and how many phases ended.
 */
export function settle(
  state: PomodoroState,
  settings: PomodoroSettings,
  now: number,
): { state: PomodoroState; completed: number } {
  let current = state;
  let completed = 0;
  // Bound the catch-up: a state persisted for a week must not spin.
  while (current.running && current.endsAt !== null && current.endsAt <= now && completed < 64) {
    const endedAt = current.endsAt;
    current = advance(current, settings, endedAt, true);
    completed += 1;
  }
  if (completed >= 64) current = pause(current, now);
  return { state: current, completed };
}

export function formatClock(ms: number): string {
  const totalSeconds = Math.ceil(Math.max(0, ms) / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}
