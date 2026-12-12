/**
 * Which pointers may paint.
 *
 * A PDF on an iPad is touched by two things at once: the pencil that draws and
 * the hand that holds it. Both arrive as pointer events, so the layer has to
 * decide, pointer by pointer, whether this one is a stroke or the side of a
 * hand, and it has to decide before it calls preventDefault: a touch that is
 * not drawing has to be left to the browser, or the page stops scrolling and
 * pinching under the finger that is only trying to read.
 *
 * The rule is the one Apple Notes uses, minus its switch: the pencil paints,
 * a mouse paints, a finger moves the page. The three tools a hand reaches for
 * without the pencil (eraser, lasso, ruler) take a finger as well, and while
 * one of them is armed the page holds its own pan and pinch off so the finger
 * can erase or loop instead of scrolling. Any touch that arrives while a
 * pencil is down is ignored, because it is a palm.
 */

/** The tools a finger may use. The five pens are deliberately not among them:
 *  the finger is how the page is moved, and a palm is what it looks like when
 *  the hand is not being careful. */
export const FINGER_TOOLS = ["eraser", "lasso", "ruler", "text"] as const;

export type InkPointerType = "pen" | "touch" | "mouse" | (string & {});

/** The tool that moves the page instead of drawing on it. It answers to a
 *  finger through the browser's own pan and pinch, and to a pencil or a mouse
 *  through the layer's own scrolling, so it never holds the page's gestures
 *  off. */
export function toolMovesPage(tool: string): boolean {
  return tool === "pan";
}

/** The tool that puts a typed box on the page instead of drawing on it. It
 *  answers to a finger, because a tap is all it takes. */
export function toolPlacesText(tool: string): boolean {
  return tool === "text";
}

/** Whether this tool draws with ink at all, as opposed to moving the page. */
const DRAWING_TOOLS = ["pen", "chisel", "mono", "marker", "pencil"] as const;

/** Whether this tool answers to a finger. */
export function toolTakesFinger(tool: string): boolean {
  return (FINGER_TOOLS as readonly string[]).includes(tool);
}

/** Whether the page keeps its own pan and pinch while this tool is armed.
 *  `fingerDraws` is the student's own switch, off unless they turned it on:
 *  with it on, a finger paints, so a drawing tool has to hold the page's
 *  gestures and the page is moved with two fingers instead. */
export function toolHoldsPageGestures(tool: string, fingerDraws = false): boolean {
  if (toolTakesFinger(tool)) return true;
  return fingerDraws && (DRAWING_TOOLS as readonly string[]).includes(tool);
}

/** Whether this pointer starts a stroke. A `pencilDown` of true means another
 *  pointer of the pencil kind is already on the screen. */
export function pointerMayPaint(input: {
  pointerType: InkPointerType;
  tool: string;
  pencilDown: boolean;
  /** The student's "draw with a finger" switch. Off by default: a finger is
   *  how the page is moved on every device that has one. */
  fingerDraws?: boolean;
}): boolean {
  const { pointerType, tool, pencilDown, fingerDraws = false } = input;
  if (toolMovesPage(tool) || toolPlacesText(tool)) return false;
  if (pointerType === "pen") return true;
  if (pointerType === "touch") {
    if (pencilDown) return false;
    if (toolTakesFinger(tool)) return true;
    return fingerDraws && (DRAWING_TOOLS as readonly string[]).includes(tool);
  }
  return true;
}

/** Whether this pointer is the one that owns the stroke in progress. A second
 *  pointer that moves must not extend a stroke it did not start, and one that
 *  lifts must not end it: on a device that is a palm arriving and leaving
 *  while the pencil is still writing. */
export function pointerOwnsStroke(pointerId: number, owner: number | null): boolean {
  return owner === null || owner === pointerId;
}

/**
 * Whether a pointer that is merely moving over the page should show the nib.
 *
 * An Apple Pencil reports its position before it touches the glass: the same
 * pointermove, with no button down. That is the one moment a student can see
 * where the pen will land before it lands, and a markup surface that ignores
 * it makes them guess. A finger and a mouse have no such state, so only a pen
 * hovering shows anything.
 */
export function showsNibPreview(input: {
  pointerType: InkPointerType;
  /** True while any button is held, which on a pen means it is touching. */
  down: boolean;
  tool: string;
}): boolean {
  if (input.down) return false;
  if (input.pointerType !== "pen") return false;
  // Only a tool that paints has a nib to show. The eraser and the lasso are
  // gestures, not marks, so a preview of a nib over them would be a lie.
  return (DRAWING_TOOLS as readonly string[]).includes(input.tool);
}

/** Two taps close enough together in time and space to be the pencil's double
 *  tap rather than two dots. Apple's own threshold is not published; 350ms and
 *  12 CSS pixels is the range a hand can hit deliberately and cannot hit by
 *  accident while writing. */
export const DOUBLE_TAP_MS = 350;
export const DOUBLE_TAP_PX = 12;

export interface PenTap {
  /** When the tap ended, in milliseconds. */
  at: number;
  /** Where it landed, in CSS pixels. */
  x: number;
  y: number;
}

/** Whether this pen tap completes a double tap started by `previous`. */
export function isDoubleTap(previous: PenTap | null, next: PenTap): boolean {
  if (!previous) return false;
  if (next.at - previous.at > DOUBLE_TAP_MS) return false;
  if (next.at < previous.at) return false;
  return Math.hypot(next.x - previous.x, next.y - previous.y) <= DOUBLE_TAP_PX;
}
