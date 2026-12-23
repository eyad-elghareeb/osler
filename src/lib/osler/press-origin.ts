/**
 * The press that opened a surface, kept as a RECT rather than as an element.
 *
 * A modal's opener is often gone by the time the modal renders: a menu item
 * unmounts as its menu closes, and the row behind it may re-render. Holding the
 * element would leave us with a detached node and no geometry, so the press is
 * measured when it happens and the numbers are what we keep.
 *
 * ONE GESTURE, ONE ANCHOR. The press is kept until the next one replaces it,
 * not consumed by whoever reads it first: React runs effects twice in
 * development, and a consume-on-read press made the second run fall back to the
 * centre and overwrite the correct origin. Surfaces opened by the same gesture
 * therefore share an anchor, which is the honest answer - they came from the
 * same place. A surface opened with no press at all (keyboard, deep link,
 * programmatic, or a press older than the TTL) centres.
 *
 * Lives here rather than in ui/dialog.tsx because ui/alert-dialog.tsx needs the
 * same capture: two primitives with two private press records would disagree
 * the moment a confirm opens from a press the dialog module never saw.
 */

// Five seconds, not one: the surface a press opens may wait on a lazy
// chunk, and on a slow device that wait alone outlasted a 1s TTL - the
// dialog then centred as if no press had happened, which is the exact
// failure the anchor exists to prevent. A press this old that opened
// nothing is still replaced by the next press before it can mislead.
const PRESS_TTL_MS = 5000;

export type PressRect = { x: number; y: number; w: number; h: number };

let lastPress: (PressRect & { t: number }) | null = null;

function recordPress(e: PointerEvent): void {
  const el = e.target instanceof Element ? e.target : null;
  const r = el?.getBoundingClientRect();
  lastPress =
    r && r.width > 0 && r.height > 0
      ? { x: r.left, y: r.top, w: r.width, h: r.height, t: performance.now() }
      : null;
}

if (typeof document !== "undefined" && typeof performance !== "undefined") {
  document.addEventListener("pointerdown", recordPress, {
    capture: true,
    passive: true,
  });
}

/** The press, if it is still fresh enough to belong to this open. */
export function pressRect(): PressRect | null {
  const press = lastPress;
  if (!press) return null;
  if (performance.now() - press.t > PRESS_TTL_MS) return null;
  return { x: press.x, y: press.y, w: press.w, h: press.h };
}

/** The rect of an explicit anchor element, in the same shape as a press. */
export function rectOf(el: Element | null | undefined): PressRect | null {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  if (!r.width || !r.height) return null;
  return { x: r.left, y: r.top, w: r.width, h: r.height };
}

/**
 * The anchor's centre expressed in the surface's own box space, as a CSS
 * transform-origin. Measured from the *untransformed* box: the surface is
 * already scaling through its entry animation when this runs, so
 * getBoundingClientRect() would return a shrunk rect and pull the origin off by
 * a couple of percent of the box. offsetWidth/offsetLeft ignore the transform;
 * the centring `translate` has to be added back, because that one moves the box
 * on screen. Returns null when the box has no size yet, which the caller
 * retries.
 */
export function anchoredOrigin(
  el: HTMLElement,
  anchor: PressRect,
): string | null {
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  if (!w || !h) return null;
  const cs = getComputedStyle(el);
  const px = (token: string | undefined, basis: number) => {
    if (!token || token === "none") return 0;
    const n = Number.parseFloat(token);
    if (Number.isNaN(n)) return 0;
    return token.trim().endsWith("%") ? (n / 100) * basis : n;
  };
  const parts = cs.translate?.split(" ") ?? [];
  const tx = px(parts[0], w);
  const ty = px(parts[1], h);
  const x = anchor.x + anchor.w / 2 - (el.offsetLeft + tx);
  const y = anchor.y + anchor.h / 2 - (el.offsetTop + ty);
  return `${Math.round(x)}px ${Math.round(y)}px`;
}
