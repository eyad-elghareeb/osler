/**
 * Which pointers may paint.
 *
 * The rule is Eyad's, and it is absolute: the pen writes, the finger
 * scrolls. A touch never annotates — not with a pen, not with the eraser,
 * not with the lasso — because on an iPad the finger and the palm are how
 * the page is held and moved, and any tool a finger can work is a tool a
 * palm can fire by accident. The one exception is the student's own
 * finger-writing toggle, for a device with no pen at all: with it on, a
 * finger works every tool and the page's gestures are held while it does.
 * A touch that arrives while a pencil is down is a palm and is ignored
 * either way. The decision happens before preventDefault: a touch that is
 * not writing is left to the browser, so scrolling and pinching never
 * compete with annotation.
 */

/** No tool takes a finger by default. Kept as a named empty set so the
 *  rule has one place to change if a tool ever earns an exception. */
export const FINGER_TOOLS = [] as const;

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

/** Whether this tool answers to a finger without the toggle. None do. */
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
  if (!fingerDraws) return false;
  return tool !== "pan" && tool !== "none";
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
    return fingerDraws;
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
