/**
 * Which pointers may paint.
 *
 * Eyad's rule, settled on the iPad: drawing is touch-exclusive. While a
 * drawing tool is armed, one finger (or the pencil) works that tool and
 * nothing else — the page does not scroll under the stroke, because a
 * stroke that also drags the page is the conflict that made writing feel
 * broken. Scrolling returns the moment no tool is armed (tap the tool
 * again to put it down), and two fingers always move and pinch the page,
 * armed or not, so the student is never trapped in a tool.
 *
 * Palm rejection rides on the pencil: a touch that arrives while the
 * pencil is down, or just after it was seen hovering, is a palm and is
 * ignored. With no pencil in play a finger is simply the hand that
 * writes, which is the whole point on a device without one.
 *
 * The decision happens before preventDefault: a touch that is not
 * writing is left to the browser, so scrolling and pinching outside a
 * tool never compete with annotation.
 */

export type InkPointerType = "pen" | "touch" | "mouse" | (string & {});

/** The tool that moves the page instead of drawing on it. It answers to a
 *  finger through the browser's own pan and pinch, and to a pencil or a mouse
 *  through the layer's own scrolling, so it never holds the page's gestures
 *  off. Not in the bar any more — putting the tool down is the scroll
 *  gesture — but old sessions may still name it. */
export function toolMovesPage(tool: string): boolean {
  return tool === "pan";
}

/** The tool that puts a typed box on the page instead of drawing on it. */
export function toolPlacesText(tool: string): boolean {
  return tool === "text";
}

/** Whether this tool draws with ink at all, as opposed to moving the page. */
const DRAWING_TOOLS = ["pen", "chisel", "mono", "marker", "pencil"] as const;

/** Whether this tool puts ink on the page, as opposed to moving it. */
export function toolDrawsInk(tool: string): boolean {
  return (DRAWING_TOOLS as readonly string[]).includes(tool);
}

/** Whether an armed tool holds the page's own pan and pinch off. Every
 *  armed tool does: one finger belongs to the tool, and the layer itself
 *  answers the two-finger move/pinch so the page is never stuck. With no
 *  tool armed the page is the page's own. */
export function toolHoldsPageGestures(tool: string): boolean {
  return tool !== "pan" && tool !== "none";
}

/** Whether this pointer starts a stroke. `pencilDown` means a pencil is
 *  already on the screen; `penNearby` means one was seen hovering a
 *  moment ago, so a touch now is the palm that follows it. */
export function pointerMayPaint(input: {
  pointerType: InkPointerType;
  tool: string;
  pencilDown: boolean;
  penNearby?: boolean;
}): boolean {
  const { pointerType, tool, pencilDown, penNearby = false } = input;
  if (toolMovesPage(tool) || toolPlacesText(tool) || tool === "none") return false;
  if (pointerType === "pen") return true;
  if (pointerType === "touch") return !pencilDown && !penNearby;
  return true;
}

/** Whether this pointer is the one that owns the stroke in progress. A second
 *  pointer that moves must not extend a stroke it did not start, and one that
 *  lifts must not end it: on a device that is a palm arriving and leaving
 *  while the pencil is still writing. */
export function pointerOwnsStroke(pointerId: number, owner: number | null): boolean {
  return owner === null || owner === pointerId;
}
