/**
 * oklch() -> sRGB hex.
 *
 * The app's engine accents are authored as oklch() (see ENGINE_META in
 * `@/lib/osler/content`). Canvas accepts oklch() in recent browsers, but a
 * card that renders on an older engine would silently drop the colour, so we
 * convert once here - the same maths the build-time OG script uses.
 */
export function oklchToHex(L: number, C: number, hDeg: number): string {
  const h = (hDeg * Math.PI) / 180;
  const a = C * Math.cos(h);
  const b = C * Math.sin(h);
  const lr = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const mg = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const sb = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const channel = (v: number) => {
    let x = 4.0767416621 * lr - 3.3077115913 * mg + 0.2309699292 * sb;
    if (v === 1) x = -1.2684380046 * lr + 2.6097574011 * mg - 0.3413197165 * sb;
    if (v === 2) x = -0.0041960863 * lr - 0.7034186147 * mg + 1.707614701 * sb;
    x = Math.min(1, Math.max(0, x));
    const g = x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055;
    return Math.round(g * 255)
      .toString(16)
      .padStart(2, "0");
  };
  return `#${channel(0)}${channel(1)}${channel(2)}`;
}

/** Convert any CSS colour the app uses into a canvas-safe hex. */
export function toCanvasColor(color: string): string {
  const value = color.trim();
  const match = value.match(/oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)/);
  if (match) return oklchToHex(Number(match[1]), Number(match[2]), Number(match[3]));
  if (value.startsWith("#")) return value;
  return value;
}
