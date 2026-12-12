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
/** Whether this tool puts ink on the page: the pens, the marker and the
 *  eraser, which all need the page's own gestures held off while they work. */
export function toolDrawsInk(tool: string): boolean {
  return (DRAWING_TOOLS as readonly string[]).includes(tool);
}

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
