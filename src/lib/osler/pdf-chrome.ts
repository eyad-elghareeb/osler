/**
 * When the PDF reader's floating chrome (top bar + mark-up bar) is on screen.
 *
 * The rule Eyad settled: the chrome hides while writing or scrolling and
 * comes back after two idle seconds. The first version poked a 2s timer on
 * every pointer-move and scroll event, which flickered and stranded in
 * ways a timer alone cannot express:
 *
 * - a tap to place a dot (or read) hid the chrome as surely as a stroke;
 * - a few pixels of scroll adjustment hid it, then it popped back;
 * - a pen held down, thinking mid-line for over two seconds, got the
 *   chrome back over the writing, because the timer ran from the last
 *   movement rather than from the end of the activity;
 * - a panel left open (outline, search, pen options) had the bar fade
 *   out from under it, or resurfaced with the chrome two seconds later;
 * - there was no way to ask for the chrome back except waiting.
 *
 * So the decision is a small state machine, pure and tested, and the reader
 * only feeds it events and runs the one timer it asks for (`revealAt`):
 *
 * - hiding takes real travel: a stroke must move, a scroll must travel,
 *   before the chrome leaves — a tap never hides it;
 * - while a stroke or a scroll is in progress the chrome cannot return,
 *   however long the hand rests; the two seconds run from the activity
 *   ending, so pauses between strokes shorter than that never flicker;
 * - a reading tap, a pointer arriving at the screen edge, or anything
 *   holding the chrome (an open panel, keyboard focus inside it, a text
 *   box being edited) reveals it at once and keeps it;
 * - momentum scrolling is one activity: scroll events keep it alive, and
 *   the caller reports the end once they stop, so the reveal is timed
 *   from the last scroll movement, not from the finger lifting.
 */

export const CHROME_REVEAL_MS = 2000;
/** How far a stroke must travel before it counts as writing, in CSS px. */
export const CHROME_STROKE_TRAVEL_PX = 6;
/** How far a scroll burst must travel before it counts as scrolling. */
export const CHROME_SCROLL_TRAVEL_PX = 28;
/** Scroll events closer than this are one burst; a longer gap resets travel. */
export const CHROME_SCROLL_BURST_MS = 400;
/** How long after the last scroll event the caller reports the scroll ended. */
export const CHROME_SCROLL_END_MS = 160;

export interface ChromeState {
  hidden: boolean;
  /** Something needs the chrome kept: open panel, focus inside, editing. */
  held: boolean;
  writing: boolean;
  scrolling: boolean;
  /** When to reveal, if a reveal is counting down. The caller timers this. */
  revealAt: number | null;
  scrollTravel: number;
  lastScrollAt: number;
}

export const initialChromeState: ChromeState = {
  hidden: false,
  held: false,
  writing: false,
  scrolling: false,
  revealAt: null,
  scrollTravel: 0,
  lastScrollAt: 0,
};

export type ChromeEvent =
  | { type: "stroke-start" }
  /** `travel` is distance from where the stroke began, not per-event delta. */
  | { type: "stroke-move"; travel: number }
  | { type: "stroke-end"; now: number }
  /** `delta` is the scroll offset change since the previous scroll event. */
  | { type: "scroll"; delta: number; now: number }
  /** `now` is when the last scroll movement happened, not when this fired. */
  | { type: "scroll-end"; now: number }
  /** A reading tap, an edge arrival, a keypress: show it now. */
  | { type: "reveal" }
  | { type: "hold"; held: boolean }
  | { type: "tick"; now: number };

export function chromeReducer(state: ChromeState, event: ChromeEvent): ChromeState {
  switch (event.type) {
    case "stroke-start":
      // A new stroke cancels a pending reveal even before it moves: the
      // hand is back, and chrome returning under it is the flicker.
      if (state.writing && state.revealAt === null) return state;
      return { ...state, writing: true, revealAt: null };
    case "stroke-move":
      if (state.hidden || state.held || event.travel < CHROME_STROKE_TRAVEL_PX) return state;
      return { ...state, hidden: true, revealAt: null };
    case "stroke-end": {
      if (!state.writing && state.revealAt !== null) return state;
      const revealAt =
        state.hidden && !state.scrolling && !state.held ? event.now + CHROME_REVEAL_MS : state.revealAt;
      return { ...state, writing: false, revealAt };
    }
    case "scroll": {
      const burst = event.now - state.lastScrollAt <= CHROME_SCROLL_BURST_MS;
      const scrollTravel = (burst ? state.scrollTravel : 0) + Math.abs(event.delta);
      const hidden = state.hidden || (!state.held && scrollTravel >= CHROME_SCROLL_TRAVEL_PX);
      if (
        state.scrolling &&
        state.hidden === hidden &&
        state.scrollTravel === scrollTravel &&
        state.revealAt === null
      ) {
        return state.lastScrollAt === event.now ? state : { ...state, lastScrollAt: event.now };
      }
      return { ...state, scrolling: true, scrollTravel, lastScrollAt: event.now, hidden, revealAt: null };
    }
    case "scroll-end": {
      if (!state.scrolling && state.revealAt !== null) return state;
      const revealAt =
        state.hidden && !state.writing && !state.held ? event.now + CHROME_REVEAL_MS : state.revealAt;
      return { ...state, scrolling: false, scrollTravel: 0, revealAt };
    }
    case "reveal":
      if (!state.hidden && state.revealAt === null && state.scrollTravel === 0) return state;
      return { ...state, hidden: false, revealAt: null, scrollTravel: 0 };
    case "hold":
      if (state.held === event.held && (!event.held || !state.hidden)) return state;
      return event.held
        ? { ...state, held: true, hidden: false, revealAt: null, scrollTravel: 0 }
        : { ...state, held: false };
    case "tick":
      if (state.revealAt === null || event.now < state.revealAt) return state;
      // The activity outlasted the countdown (a resting pen, a long
      // momentum scroll): drop the reveal rather than show over it. The
      // activity's end event schedules a fresh one.
      if (state.writing || state.scrolling || state.held) return { ...state, revealAt: null };
      return { ...state, hidden: false, revealAt: null, scrollTravel: 0 };
  }
}
