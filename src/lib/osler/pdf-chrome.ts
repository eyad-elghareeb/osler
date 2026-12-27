/**
 * When the PDF reader's floating chrome (top bar + mark-up bar) is on screen.
 *
 * The rule Eyad settled (2026-12-27, replacing the two-idle-seconds return):
 * the chrome hides while writing or scrolling and then STAYS hidden until
 * the student asks for it — one finger tap on the page (touch, never the
 * pen: a pen tap is a dot of ink, not a request), or the eye in the corner
 * that appears only while the chrome is hidden (Eyad, 2026-12-27: no
 * floating button over the paper while the tools are already there).
 * Waiting out a timer every time was the hassle; asking is instant and
 * predictable. A mouse arriving at a screen
 * edge, a mouse reading tap, and anything holding the chrome (an open
 * panel, keyboard focus inside it, a text box being edited) also reveal
 * it at once, as before.
 *
 * Hiding still takes real travel — a tap/dot or a small scroll adjustment
 * never hides it — and an open panel holds it against writing and
 * scrolling. Pauses between strokes cannot flicker it back, because
 * nothing brings it back on its own.
 */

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
  scrollTravel: number;
  lastScrollAt: number;
}

export const initialChromeState: ChromeState = {
  hidden: false,
  held: false,
  writing: false,
  scrolling: false,
  scrollTravel: 0,
  lastScrollAt: 0,
};

export type ChromeEvent =
  | { type: "stroke-start" }
  /** `travel` is distance from where the stroke began, not per-event delta. */
  | { type: "stroke-move"; travel: number }
  | { type: "stroke-end" }
  /** `delta` is the scroll offset change since the previous scroll event. */
  | { type: "scroll"; delta: number; now: number }
  | { type: "scroll-end" }
  /** One finger tapped the page (touch only, no pen down, not a pinch):
   *  show the chrome now. The caller classifies the tap; a pen tap never
   *  becomes this event. */
  | { type: "finger-tap" }
  /** The corner eye, on screen only while hidden: it only ever shows. */
  | { type: "corner-button" }
  /** A mouse edge arrival or reading tap: show it now. */
  | { type: "reveal" }
  | { type: "hold"; held: boolean };

export function chromeReducer(state: ChromeState, event: ChromeEvent): ChromeState {
  switch (event.type) {
    case "stroke-start":
      if (state.writing) return state;
      return { ...state, writing: true };
    case "stroke-move":
      if (state.hidden || state.held || event.travel < CHROME_STROKE_TRAVEL_PX) return state;
      return { ...state, hidden: true };
    case "stroke-end":
      // The pen lifting changes nothing about visibility: no timer runs,
      // the chrome returns when the student asks (finger tap / corner).
      if (!state.writing) return state;
      return { ...state, writing: false };
    case "scroll": {
      const burst = event.now - state.lastScrollAt <= CHROME_SCROLL_BURST_MS;
      const scrollTravel = (burst ? state.scrollTravel : 0) + Math.abs(event.delta);
      const hidden = state.hidden || (!state.held && scrollTravel >= CHROME_SCROLL_TRAVEL_PX);
      if (
        state.scrolling &&
        state.hidden === hidden &&
        state.scrollTravel === scrollTravel
      ) {
        return state.lastScrollAt === event.now ? state : { ...state, lastScrollAt: event.now };
      }
      return { ...state, scrolling: true, scrollTravel, lastScrollAt: event.now, hidden };
    }
    case "scroll-end":
      if (!state.scrolling && state.scrollTravel === 0) return state;
      return { ...state, scrolling: false, scrollTravel: 0 };
    case "finger-tap":
      // A finger tap while the pen is mid-stroke is a palm settling, not a
      // request; the caller also withholds it then, and the machine agrees.
      if (state.writing) return state;
      if (!state.hidden && state.scrollTravel === 0) return state;
      return { ...state, hidden: false, scrollTravel: 0 };
    case "corner-button":
      // Reveal only: the eye is not rendered while the chrome is shown,
      // so it can never be the thing that hides it. A stray event with
      // the chrome already up changes nothing.
      if (!state.hidden && state.scrollTravel === 0) return state;
      return { ...state, hidden: false, scrollTravel: 0 };
    case "reveal":
      if (!state.hidden && state.scrollTravel === 0) return state;
      return { ...state, hidden: false, scrollTravel: 0 };
    case "hold":
      if (state.held === event.held && (!event.held || !state.hidden)) return state;
      return event.held
        ? { ...state, held: true, hidden: false, scrollTravel: 0 }
        : { ...state, held: false };
  }
}
