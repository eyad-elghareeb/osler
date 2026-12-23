/**
 * Arrow-key navigation for tablists and radiogroups (the WAI-ARIA roving
 * tabindex pattern), shared so every hand-rolled tab strip behaves the same:
 * Tab lands on the selected item only, Left/Right move between items and
 * activate them, Home/End jump to the ends.
 *
 * In RTL the visual order flips, so Left and Right swap meaning: pressing
 * the key that points at the next item on screen moves to it.
 */

export interface RovingKeyEvent {
  key: string;
  currentTarget: HTMLElement;
  preventDefault: () => void;
}

/** Index the key moves to, or -1 when the key is not a roving key. */
export function rovingTargetIndex(
  key: string,
  index: number,
  count: number,
  rtl: boolean,
): number {
  if (count <= 0 || index < 0) return -1;
  switch (key) {
    case "Home":
      return 0;
    case "End":
      return count - 1;
    case "ArrowRight":
      return (index + (rtl ? -1 : 1) + count) % count;
    case "ArrowLeft":
      return (index + (rtl ? 1 : -1) + count) % count;
    default:
      return -1;
  }
}

/**
 * onKeyDown for a tablist/radiogroup container. Items are the enabled
 * elements matching `selector` inside the container; moving focuses the
 * target and clicks it, so selection follows focus (automatic activation,
 * the pattern the qbank hub already shipped).
 */
export function rovingKeyDown(selector: string) {
  return (event: RovingKeyEvent) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>(selector),
    ).filter((el) => !(el as HTMLButtonElement).disabled);
    const index = items.indexOf(document.activeElement as HTMLElement);
    const rtl = document.documentElement.dir === "rtl";
    const target = rovingTargetIndex(event.key, index, items.length, rtl);
    if (target < 0) return;
    event.preventDefault();
    items[target].focus();
    items[target].click();
  };
}
