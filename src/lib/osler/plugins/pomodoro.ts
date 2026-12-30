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
  // Only a real number counts: Number(null) and Number("") are 0,
  // which clamped to a 1-minute phase instead of the default.
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const n = value;
  return Math.min(180, Math.max(1, Math.round(n)));
}

/** Settings from the plugin install record, clamped to sane ranges. */
export function pomodoroSettings(raw: Record<string, unknown> | null | undefined): PomodoroSettings {
  const src = raw ?? {};
  return {
    focusMinutes: clampMinutes(src.focusMinutes, POMODORO_DEFAULTS.focusMinutes),
    breakMinutes: clampMinutes(src.breakMinutes, POMODORO_DEFAULTS.breakMinutes),
    longBreakMinutes: clampMinutes(src.longBreakMinutes, POMODORO_DEFAULTS.longBreakMinutes),
    cyclesBeforeLong: typeof src.cyclesBeforeLong === "number" && Number.isFinite(src.cyclesBeforeLong)
      ? Math.min(12, Math.max(1, Math.round(src.cyclesBeforeLong)))
      : POMODORO_DEFAULTS.cyclesBeforeLong,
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
  // Past the catch-up bound the state is ancient (a week-old tab):
  // reset to a fresh focus instead of pausing at 00:00, where Start
  // would instantly "complete" a phase nobody ran.
  if (completed >= 64) current = idleState(settings);
  return { state: current, completed };
}

export function formatClock(ms: number): string {
  const totalSeconds = Math.ceil(Math.max(0, ms) / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

/**
 * Apply changed settings to the live timer. An untouched phase takes the
 * new full duration; a phase in progress keeps its elapsed fraction, so
 * doubling focus from 25 to 50 halfway through leaves 25 minutes, not a
 * progress bar that jumps backwards. The cycle count is clamped into
 * the new set size.
 */
export function reconcileSettings(
  state: PomodoroState,
  previous: PomodoroSettings,
  next: PomodoroSettings,
  now: number,
): PomodoroState {
  const oldDuration = phaseDurationMs(state.phase, previous);
  const newDuration = phaseDurationMs(state.phase, next);
  const remaining = remainingAt(state, now);
  const fraction = oldDuration > 0 ? Math.min(1, Math.max(0, remaining / oldDuration)) : 1;
  const nextRemaining = Math.round(newDuration * fraction);
  return {
    ...state,
    cycle: Math.min(Math.max(0, state.cycle), next.cyclesBeforeLong),
    endsAt: state.running ? now + nextRemaining : null,
    remainingMs: nextRemaining,
  };
}

/**
 * Persisted state is device-local input, not a trusted shape: a NaN end,
 * a negative remaining or a remaining longer than the phase itself must
 * not strand the widget showing a clock that never ends.
 */
export function sanitizeState(
  raw: Partial<PomodoroState> | null | undefined,
  settings: PomodoroSettings,
  now: number,
): PomodoroState {
  if (!raw || !["focus", "break", "longBreak"].includes(String(raw.phase))) {
    return idleState(settings);
  }
  const phase = raw.phase as PomodoroPhase;
  const duration = phaseDurationMs(phase, settings);
  const cycle = typeof raw.cycle === "number" && Number.isFinite(raw.cycle)
    ? Math.min(settings.cyclesBeforeLong, Math.max(0, Math.floor(raw.cycle)))
    : 0;
  const endsAt = typeof raw.endsAt === "number" && Number.isFinite(raw.endsAt) ? raw.endsAt : null;
  const running = raw.running === true && endsAt !== null;
  let remainingMs = typeof raw.remainingMs === "number" && Number.isFinite(raw.remainingMs)
    ? raw.remainingMs
    : duration;
  if (remainingMs <= 0 || remainingMs > duration) remainingMs = duration;
  return settle(
    { phase, cycle, running, endsAt: running ? endsAt : null, remainingMs },
    settings,
    now,
  ).state;
}

/** Pill drag slop: movement within this is a tap that opens the panel. */
export const POMODORO_DRAG_SLOP_PX = 6;

export function isDragDistance(x0: number, y0: number, x1: number, y1: number): boolean {
  return Math.hypot(x1 - x0, y1 - y0) > POMODORO_DRAG_SLOP_PX;
}
