/**
 * Small statistics helpers shared by the seams.
 *
 * `percentile` is read by the analytics panels and by the Cloudflare usage
 * panel, which is why it cannot travel with either: it lives below both.
 */

export function percentile(sortedAsc: number[], p: number): number | null {
  if (sortedAsc.length === 0) return null;
  const idx = Math.min(sortedAsc.length - 1, Math.floor((p / 100) * (sortedAsc.length - 1)));
  return sortedAsc[idx];
}
