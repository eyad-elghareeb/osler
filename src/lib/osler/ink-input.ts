/**
 * Which pointers may paint.
 *
 * Two input modes, the student's choice, remembered:
 *
 * - "touch" (touch drawing): while a drawing tool is armed, one finger
 *   (or the pencil) works that tool and nothing else — the page does not
 *   scroll under the stroke, because a stroke that also drags the page
 *   is the conflict that made writing feel broken. Scrolling returns the
 *   moment no tool is armed, or with the pan tool.
 * - "pencil-only": only the pencil (or a mouse) works the armed tool.
 *   One finger always moves the page, tool armed or not, the way
 *   GoodNotes' pen mode behaves — the hand that scrolls and the hand
 *   that writes never compete.
 *
 * Two fingers always move and pinch the page in either mode, armed or
 * not, so the student is never trapped in a tool.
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

/** Who may work an armed tool: the pencil alone, or a finger too. */
export type DrawInputMode = "pencil-only" | "touch";

/** The settings record the mode is remembered in. */
export const DRAW_INPUT_MODE_KEY = "annotations:draw-input-mode:v1";

export function readDrawInputMode(raw: string | null | undefined): DrawInputMode {
  return raw === "pencil-only" ? "pencil-only" : "touch";
}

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

/** Whether an armed tool holds the HOST's swipe-back off. Every armed
 *  tool does — wider than toolHoldsPageGestures, because the host's
 *  drag-to-dismiss is not the page's pan: a lasso loop, a ruled line and
 *  a pan that starts at the edge are all horizontal gestures the host
 *  would otherwise read as "go back" (Eyad, 2026-12-28: some tools still
 *  triggered swipe-to-go-back — the ones this list used to miss). The
 *  pan tool still moves the page; it just moves the page instead of
 *  dismissing it. Putting the tool down hands swipe-back back. */
export function toolHoldsHostGestures(tool: string): boolean {
  return tool !== "none";
}

/** Whether a context menu on the reader surface is the reader's to
 *  refuse. While a tool is armed the whole surface refuses it — a long
 *  press mid-stroke, in the margins or on the chrome, must not pop the
 *  browser's menu or callout over the annotation. With no tool armed
 *  the page surface (page, margins, ink) still refuses it: paper is
 *  not a link, and its callout is already off in CSS. The chrome keeps
 *  its native menu while reading, and an editor — a typed box being
 *  written in, the search field, a mark's note — always keeps its own:
 *  its paste menu is the student's, not the reader's to take. */
export function readerOwnsContextMenu(input: {
  tool: string;
  editable: boolean;
  onPageSurface: boolean;
}): boolean {
  if (input.editable) return false;
  return input.onPageSurface || toolHoldsHostGestures(input.tool);
}

/** Whether this pointer starts a stroke. `pencilDown` means a pencil is
 *  already on the screen; `penNearby` means one was seen hovering a
 *  moment ago, so a touch now is the palm that follows it. */
export function pointerMayPaint(input: {
  pointerType: InkPointerType;
  tool: string;
  pencilDown: boolean;
  penNearby?: boolean;
  /** Defaults to touch drawing, the behaviour before the toggle. */
  mode?: DrawInputMode;
}): boolean {
  const { pointerType, tool, pencilDown, penNearby = false, mode = "touch" } = input;
  if (toolMovesPage(tool) || toolPlacesText(tool) || tool === "none") return false;
  if (pointerType === "pen") return true;
  if (pointerType === "touch") {
    // Pencil-only: a finger is for moving the page, never for painting —
    // not even a careful one, and not even with no pencil in sight.
    if (mode === "pencil-only") return false;
    return !pencilDown && !penNearby;
  }
  return true;
}

/** Whether this pointer moves the page with one finger while a tool is
 *  armed: in pencil-only mode a finger does (unless it is the palm that
 *  follows the pencil down), and the pan tool's finger does in either
 *  mode. A pencil never pans while a drawing tool is armed — it is the
 *  thing that writes. */
export function pointerMayPan(input: {
  pointerType: InkPointerType;
  tool: string;
  pencilDown: boolean;
  mode?: DrawInputMode;
}): boolean {
  const { pointerType, tool, pencilDown, mode = "touch" } = input;
  if (tool === "none") return false;
  // A tap with the text tool places the box and opens writing, in
  // either mode: it is a tap, not a stroke, and a finger that panned
  // instead was the text tool simply not working in pencil-only mode.
  if (toolPlacesText(tool)) return false;
  if (toolMovesPage(tool)) return true;
  if (mode !== "pencil-only") return false;
  return pointerType === "touch" && !pencilDown;
}

/** Whether this pointer is the one that owns the stroke in progress. A second
 *  pointer that moves must not extend a stroke it did not start, and one that
 *  lifts must not end it: on a device that is a palm arriving and leaving
 *  while the pencil is still writing. */
export function pointerOwnsStroke(pointerId: number, owner: number | null): boolean {
  return owner === null || owner === pointerId;
}
