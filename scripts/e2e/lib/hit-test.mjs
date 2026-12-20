/**
 * Does an overlay actually catch the pointer?
 *
 * A dim scrim that looks right and still eats clicks is the bug this exists
 * for. The click-through flow was written to catch it and could not: the tour
 * spotlights particular elements, so the button it clicked may simply not have
 * been under a strip, in which case the click never had to pass through
 * anything and the flow went green on a tree where the scrim took every
 * pointer event.
 *
 * So the mechanism itself is asserted. `document.elementFromPoint` returns the
 * element a pointer at that point would hit, and it honours `pointer-events`,
 * which is exactly the property the fix changed. Before the fix the hit is the
 * strip; after it, the hit is whatever the user would actually reach.
 *
 * Both halves are pure functions so they can be tested without a browser: a
 * sampling function and a judge. The judge treats an EMPTY sample set as a
 * failure, because a check that sampled nothing must not report clear.
 */

/**
 * Five points for a rect: the centre and four points a third of the way in
 * from each corner. One point would miss a strip with a hole, and a point at
 * the very edge can land on a neighbour.
 */
export function samplePoints(rect) {
  const { left, top, width, height } = rect;
  if (!(width > 0) || !(height > 0)) return [];
  const thirdW = width / 3;
  const thirdH = height / 3;
  return [
    { x: left + width / 2, y: top + height / 2, where: "centre" },
    { x: left + thirdW, y: top + thirdH, where: "top-left third" },
    { x: left + width - thirdW, y: top + thirdH, where: "top-right third" },
    { x: left + thirdW, y: top + height - thirdH, where: "bottom-left third" },
    { x: left + width - thirdW, y: top + height - thirdH, where: "bottom-right third" },
  ].map((p) => ({ ...p, x: Math.round(p.x), y: Math.round(p.y) }));
}

/**
 * Judge the hits. Throws when a point landed on the overlay (or inside it),
 * and throws when there were no samples at all.
 */
export function assertPointsClear(hits, label) {
  if (!Array.isArray(hits) || !hits.length) {
    throw new Error(`${label}: nothing was sampled, so the overlay was not hit-tested`);
  }
  const blocked = hits.filter((h) => h.blocked);
  if (blocked.length) {
    const first = blocked[0];
    throw new Error(
      `${label} catches the pointer at ${blocked.length} of ${hits.length} sampled point(s): (${first.x}, ${first.y}) ${first.where} hits ${first.hit || "nothing"} inside strip ${first.strip ?? "?"}`,
    );
  }
  return hits.length;
}
