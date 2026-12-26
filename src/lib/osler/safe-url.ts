/**
 * Scheme guard for authored URLs that reach a navigable sink (`<a href>`,
 * an exhibit frame/media src) in a student's session.
 *
 * Content authors are staff, but a pack is data: it arrives by import,
 * bundle and MCP as readily as by the editor, and the server-side
 * validator (cloudflare/worker/src/content-validation.ts) can only refuse
 * what is written after its rule existed. This is the render-side mirror
 * for everything already stored: http(s), a protocol-relative or
 * pack-relative path, or a raster/media data URI — never javascript:,
 * data:text/html, vbscript: or file:.
 *
 * Judged on the compact form, because the URL parser strips tabs and
 * newlines anywhere in the string: "\tjavascript:…" is the same scheme
 * wearing a control character, and "/\evil.example" is a
 * protocol-relative host wearing a backslash.
 */
export function safeAuthoredUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const compact = raw.replace(/[\u0000-\u0020\u007f]/g, "");
  if (!compact) return null;
  if (/^https?:\/\//i.test(compact) || compact.startsWith("//")) {
    return compact.length <= 4096 ? compact : null;
  }
  if (/^data:(image\/(png|jpe?g|gif|webp|avif|bmp|svg\+xml)|audio\/[a-z0-9.+-]+|video\/[a-z0-9.+-]+);/i.test(compact)) {
    return compact;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(compact)) return null;
  if (compact.startsWith("/\\") || compact.startsWith("\\\\")) return null;
  return compact.length <= 4096 ? compact : null;
}
