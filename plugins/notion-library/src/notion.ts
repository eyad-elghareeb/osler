/**
 * Notion library link parsing (official `osler.notion-library`).
 *
 * Notion only allows embedding a PUBLISHED page, and only through its
 * embed URL: `https://<workspace>.notion.site/ebd/<page-id>` (the code
 * behind Share → Publish → "Embed this page"). The published link
 * itself (`…notion.site/Page-Title-<id>`) refuses framing
 * (frame-ancestors 'self'), so we derive the embed URL from it.
 * Students may paste the link or the whole embed code; both parse.
 */

export const NOTION_PLUGIN_ID = "osler.notion-library";
export const NOTION_LINKS_KEY = "links";
export const NOTION_MAX_LINKS = 100;

export interface NotionLink {
  id: string;
  title: string;
  /** The published page URL the student pasted (open-in-Notion). */
  url: string;
  /** The derived embed URL rendered in the Library reader. */
  embedUrl: string;
  addedAt: number;
}

const PAGE_ID_RE = /([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

/** Extract the first https URL from pasted text / embed code. */
export function extractPastedUrl(input: string): string | null {
  const src = input.match(/src\s*=\s*["']([^"']+)["']/i)?.[1];
  const candidate = src ?? input.match(/https:\/\/[^\s"'<>]+/i)?.[0];
  return candidate ? candidate.replace(/&amp;/g, "&") : null;
}

/**
 * Parse a pasted Notion link/embed code into {url, embedUrl}, or null
 * when it is not a published notion.site page. Private workspace links
 * (www.notion.so/…) are refused: they cannot embed and would show a
 * login wall — the UI explains publishing instead.
 */
export function parseNotionLink(input: string): { url: string; embedUrl: string } | null {
  const raw = extractPastedUrl(input.trim());
  if (!raw) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  const host = parsed.hostname.toLowerCase();
  if (!host.endsWith(".notion.site")) return null;
  const idMatch = parsed.pathname.match(PAGE_ID_RE);
  if (!idMatch) return null;
  const pageId = idMatch[1].replace(/-/g, "").toLowerCase();
  const embedUrl = `https://${host}/ebd/${pageId}`;
  // Keep the student's own published URL for "Open in Notion"; an
  // embed URL pasted directly opens the same page without /ebd/.
  const url = parsed.pathname.startsWith("/ebd/")
    ? `https://${host}/${pageId}`
    : `https://${host}${parsed.pathname}`;
  return { url, embedUrl };
}

export function sanitizeNotionLinks(value: unknown): NotionLink[] {
  if (!Array.isArray(value)) return [];
  const out: NotionLink[] = [];
  for (const entry of value.slice(0, NOTION_MAX_LINKS)) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const parsed = typeof e.url === "string" ? parseNotionLink(e.url) : null;
    if (!parsed) continue;
    out.push({
      id: typeof e.id === "string" && e.id ? e.id.slice(0, 64) : parsed.embedUrl,
      title: typeof e.title === "string" && e.title.trim()
        ? e.title.trim().slice(0, 200)
        : "Notion",
      url: parsed.url,
      embedUrl: parsed.embedUrl,
      addedAt: typeof e.addedAt === "number" && Number.isFinite(e.addedAt) ? e.addedAt : 0,
    });
  }
  return out;
}
