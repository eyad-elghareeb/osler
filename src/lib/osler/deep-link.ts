/**
 * Deep links for Osler content.
 *
 * Two things live here:
 *
 * 1. The CONTEXT MENU path — content cards declare their canonical route via
 *    `data-ctx-link` (a relative app path such as `/library?article=…`,
 *    produced by `routeFor` / `routeForContentNode`). Right-clicking (or
 *    long-pressing) anywhere inside such a card lets the context menu copy /
 *    share a link that opens that exact content directly — not just the
 *    current page.
 *
 * 2. The LINK → ROUTE mapping — one link shape (`{ kind, uid }`) travels
 *    through the study tracker, the admin curriculum editor and the global
 *    search. `linkToRoute` / `contentHref` are the ONLY places that turn
 *    that shape into a route, so a link attached in one place opens the same
 *    content everywhere else.
 *
 * Two id spaces exist:
 *   • a PACK id — the manifest leaf uid, engine-prefixed
 *     (`quiz-…`, `bank-…`, `written-…`, `flashcard-…`, `video-…`,
 *     `library-…`, `osce-…`);
 *   • an ITEM id inside a pack — a video's stable id
 *     (`<packUid>::<rawId>[::<source>]`), a library article's file path.
 *
 * Both must resolve. A pack id opens the pack (its first item); an item id
 * opens the item itself. `isPackUid` tells them apart — note that a stable
 * video id STARTS with a pack uid, so the `::` separator has to be checked
 * first or every video would be mistaken for its own pack.
 */

import type { ContentTreeNode } from "./types";
import { routeFor, type OslerRouteParams } from "./navigation";
import { isPdfPath } from "./pdf-file";
import type { OslerView } from "@/components/osler/app-shell";
import type { TrackerLink } from "@plugins/study-tracker/src/lib/types";
import { safeAuthoredUrl } from "./safe-url";

/** Manifest pack uids are engine-prefixed; item ids inside a pack are not. */
const PACK_UID = /^(quiz|bank|written|mixed|flashcard|video|library|osce)-/;

/**
 * True when `id` names a content PACK rather than an item inside one.
 *
 * The stable video id (`<packUid>::<rawId>`) begins with a pack uid, so the
 * `::` check has to come first — otherwise a video would resolve as its own
 * pack and open the wrong thing.
 */
export function isPackUid(id: string | null | undefined): boolean {
  if (!id) return false;
  if (id.includes("::")) return false;
  if (id.includes("/")) return false;
  if (/\.[a-z0-9]+$/i.test(id)) return false;
  return PACK_UID.test(id);
}

/** The route a content link opens (null for links with no target). */
export function linkToRoute(link: TrackerLink): { view: OslerView; params: OslerRouteParams } | null {
  const uid = link.uid ?? "";
  switch (link.kind) {
    case "qbank":
      return { view: "qbank", params: { uid } };
    case "flashcard":
      return { view: "flashcards", params: { uid } };
    case "osce":
      return { view: "osce", params: { uid } };
    case "video":
      return { view: "videos", params: isPackUid(uid) ? { uid } : { video: uid } };
    case "library":
      // A PDF is not a Library item any more — its own section owns it, and a
      // link that landed in the Library would open a hub that cannot show it.
      if (isPdfPath(uid)) return { view: "pdfs", params: { article: uid } };
      return { view: "library", params: isPackUid(uid) ? { uid } : { article: uid } };
    default:
      return null;
  }
}

/**
 * The shareable URL for a content link.
 *
 * External links keep their own href; Osler links resolve to the route that
 * opens them. The result is a path (not an absolute URL) — `absoluteDeepLink`
 * turns it into one when copying.
 */
export function contentHref(link: TrackerLink): string {
  if (link.kind === "external") {
    // The writers all require http(s), but a stored link predates rules:
    // a javascript:/data: href here executes in the reader's session on
    // click, so the sink re-checks rather than trusting the record.
    const safe = safeAuthoredUrl(link.url);
    return safe && /^https?:\/\//i.test(safe) ? safe : "#";
  }
  const route = linkToRoute(link);
  if (!route) return "#";
  return routeFor(route.view, route.params);
}

/**
 * Write a query param into the address bar in place.
 *
 * `replaceState`, not a router push: the open item is a STATE change inside
 * a mounted studio (the hubs stay mounted by design — see the qbank studio's
 * self-load note), so a push would unmount nothing yet add a history entry
 * for every item the user glanced at. Replacing keeps Back meaningful and
 * makes the URL the single source of truth for what is on screen, which is
 * what "Copy link" shares.
 */
/**
 * The Google sign-in ticket in a `#cloudAuth=<ticket>` fragment.
 * `undefined` means no ticket fragment at all; `null` means one was
 * present but its percent-encoding is malformed — a failed sign-in the
 * caller reports, never a URIError thrown out of the session effect
 * (which trapped the login form behind its signing-in overlay).
 */
export function cloudAuthTicketFromHash(hash: string): string | null | undefined {
  const match = hash.match(/^#cloudAuth=([^&]+)/);
  if (!match) return undefined;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

export function syncUrlParam(param: string, value: string | null): void {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  if (value) url.searchParams.set(param, value);
  else url.searchParams.delete(param);
  const query = url.searchParams.toString();
  window.history.replaceState(null, "", `${url.pathname}${query ? `?${query}` : ""}${url.hash}`);
}

/**
 * Canonical route for a content-tree node, by engine type.
 *
 * A library leaf holds ONE article file, so it links to that exact article
 * (`?article=<path>`) — the shared URL opens the same page, not the pack's
 * first item. Video and library FOLDERS are packs (a folder can hold
 * several videos), so they link by pack uid (`?uid=`), which the hub resolves
 * to the pack's first item. A PDF is a Library file but not a Library *item*:
 * it links to the PDFs section, which is the only hub that shows it.
 */
export function routeForContentNode(
  node: Pick<ContentTreeNode, "type" | "uid"> & Partial<Pick<ContentTreeNode, "path" | "files">>,
): string | null {
  switch (node.type) {
    case "library": {
      // A text article stays in the Library; a PDF links into its own section.
      // Text wins when a folder holds both, because that is the half the
      // Library card actually shows.
      const files = node.files ?? [];
      const text = files.find((f) => /\.(md|html|epub)$/i.test(f));
      if (text && node.path) return routeFor("library", { article: `${node.path}${text}` });
      const pdf = files.find((f) => isPdfPath(f));
      if (pdf && node.path) return routeFor("pdfs", { article: `${node.path}${pdf}` });
      return routeFor("library", { uid: node.uid });
    }
    case "flashcard":
      return routeFor("flashcards", { uid: node.uid });
    case "osce":
      return routeFor("osce", { uid: node.uid });
    case "video":
      return routeFor("videos", { uid: node.uid });
    default:
      return routeFor("qbank", { uid: node.uid });
  }
}

export interface ResolvedContentLink {
  /** Absolute URL that opens the content directly. */
  href: string;
  /** Card-declared title (share text), when available. */
  title: string | null;
}

/** Read the `data-ctx-link` / `data-ctx-title` pair from the target's card. */
export function resolveContentLink(target: EventTarget | null): ResolvedContentLink | null {
  const el = target as HTMLElement | null;
  const holder = el?.closest?.("[data-ctx-link]") as HTMLElement | null;
  const path = holder?.getAttribute("data-ctx-link");
  if (!holder || !path || !isAppPath(path)) return null;
  return {
    href: absoluteDeepLink(path),
    title: holder.getAttribute("data-ctx-title"),
  };
}

/**
 * True only for a same-origin app path: one leading slash, never two.
 * `data-ctx-link` is read off the DOM, so authored markup that survives a
 * renderer (a raw-HTML embed, a plugin page, a future surface) can plant
 * the attribute — and `//evil.example/x`, `/\evil.example`, an absolute
 * URL or a `javascript:` spelling resolved through `new URL(path, origin)`
 * would hand the student a share/copy link that leaves Osler (or executes)
 * while wearing the card's title. The cards this serves only ever declare
 * `routeFor(...)` paths, so anything else is not a content link.
 * Judged on the compact form, like safe-url.ts: the URL parser strips
 * tabs/newlines and leading C0 controls before reading the host/scheme.
 */
function isAppPath(path: string): boolean {
  const compact = path.replace(/[\u0000-\u0020\u007f]/g, "");
  return compact.startsWith("/") && !compact.startsWith("//") && !compact.startsWith("/\\");
}

/**
 * Canonical absolute URL for an app route. Static-export pages live at
 * trailing-slash paths (`/library/?article=…`), so links copied for sharing
 * must carry the slash — without it some hosts redirect or render a 404 and
 * social platforms refuse to preview.
 */
export function absoluteDeepLink(path: string): string {
  // The sink re-checks, not only resolveContentLink: every caller means
  // "an app route on this origin", so a protocol-relative, absolute or
  // script-scheme spelling resolves to the origin root, never off-origin.
  if (!isAppPath(path)) return new URL("/", window.location.origin).toString();
  const match = /^([^?#]*)([?#].*)?$/.exec(path);
  const pathname = match?.[1] ?? path;
  const query = match?.[2] ?? "";
  const normalized = pathname === "/" || pathname.endsWith("/") ? pathname : `${pathname}/`;
  return new URL(`${normalized}${query}`, window.location.origin).toString();
}

/** Mark an element as linkable; returns `{}` (no-op spread) when `link` is
 *  null/undefined so callers can spread unconditionally. */
export function ctxLinkAttrs(
  link: string | null | undefined,
  title?: string,
): { "data-ctx-link"?: string; "data-ctx-title"?: string } {
  if (!link) return {};
  return title
    ? { "data-ctx-link": link, "data-ctx-title": title }
    : { "data-ctx-link": link };
}
