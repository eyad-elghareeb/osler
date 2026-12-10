/**
 * Focus-trap arithmetic, kept free of React and of the DOM so it can be tested
 * in node (see `scripts/test-modal-focus.mjs`).
 *
 * The app has no focus-trap dependency, and the custom dialogs that matter
 * (a blocking account-conflict decision, the sync modal, the OSCE image viewer)
 * are hand-rolled overlays. Without a trap, Tab walks out of the dialog into the
 * page behind it, which for a blocking decision means the keyboard user is
 * typing into a screen they cannot see.
 */

/** Everything a browser will hand focus to inside a dialog. */
export const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type=hidden])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
  "[contenteditable='true']",
].join(",");

/**
 * Where Tab should land next inside a trap of `count` focusable elements.
 *
 * `activeIndex` is the current element's index, or -1 when focus is outside the
 * list (an empty dialog, a click on the backdrop, or the container itself). The
 * result wraps: past the last element comes the first, and Shift+Tab from the
 * first goes to the last. A trap with nothing focusable returns -1 so the
 * caller can keep focus on the container instead of letting it escape.
 */
export function nextTrapIndex(activeIndex: number, count: number, shift: boolean): number {
  if (count <= 0) return -1;
  if (activeIndex < 0) return shift ? count - 1 : 0;
  const step = shift ? -1 : 1;
  return (activeIndex + step + count) % count;
}
