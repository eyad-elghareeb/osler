/**
 * Roving focus for a `role="menu"` list.
 *
 * A custom menu that declares `role="menu"` / `role="menuitem"` tells assistive
 * tech that the arrow keys move between items, Home and End jump to the ends,
 * and Tab leaves. Without that, a screen reader announces a menu that behaves
 * like a plain list of buttons. The content context menu shipped that way: it
 * closed on Escape but never took focus, never moved it, and left it on
 * whatever was focused before the right-click.
 *
 * Kept as a pure function so the wrap-around can be tested without a DOM.
 * Returns the index to focus, or null when the key is not ours to handle.
 */
export function menuNavTarget(key: string, index: number, count: number): number | null {
  if (count <= 0) return null;
  switch (key) {
    case "ArrowDown":
      return index < 0 ? 0 : (index + 1) % count;
    case "ArrowUp":
      return index < 0 ? count - 1 : (index - 1 + count) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}
