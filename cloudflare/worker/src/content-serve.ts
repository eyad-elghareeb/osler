/**
 * How a stored content object may be served.
 *
 * The bytes are the uploader's, and so is the type: the admin upload route
 * takes its content type from the data URI, and a stored object can be reached
 * by more than one route, so the decision has to be made where the response is
 * built rather than where the object was written. Two rules, and nothing else
 * changes:
 *
 *   · HTML, XHTML, XML and script types download. They are served as
 *     application/octet-stream with an attachment disposition, so a browser
 *     saves the file instead of running it in this origin. "Only an admin can
 *     upload" is not the mitigation it looks like: one careless or compromised
 *     admin account would otherwise plant script that runs in another admin's
 *     session.
 *   · SVG stays inline, because a diagram in a question is legitimate content
 *     and must render in the reader. It carries its own policy on the response,
 *     default-src 'none' with inline styles allowed, which lets the drawing
 *     render and refuses every script, font, image and connection the file
 *     might name.
 *
 * Everything else - images, PDFs, audio, video, JSON, data files - is served
 * exactly as before.
 */

/** Extensions that download rather than render, whatever the stored type says. */
const DOWNLOAD_EXTENSIONS = new Set(["html", "htm", "shtml", "xhtml", "xht", "hta", "mhtml", "xml", "xsl", "xslt", "js", "mjs", "cjs"]);

/** Stored types that download even when the extension looks harmless. */
const DOWNLOAD_TYPES = [
  "text/html",
  "application/xhtml+xml",
  "text/xml",
  "application/xml",
  "application/javascript",
  "text/javascript",
  "application/ecmascript",
  "text/ecmascript",
  "application/x-javascript",
  "text/cache-manifest",
  "text/x-html",
  "application/x-html",
  "text/xsl",
  "application/x-xpinstall",
  "multipart/related",
  "application/x-mimearchive",
];

/** The policy an inline SVG carries. Inline style is what a diagram is drawn
 *  with; nothing else is allowed, and no script can run under it. */
export const SVG_SERVE_CSP = "default-src 'none'; style-src 'unsafe-inline'";

export interface ServeDecision {
  /** The Content-Type to send. */
  contentType: string;
  /** Present when the browser must download rather than render. */
  contentDisposition?: string;
  /** Present when the response carries its own policy (SVG). */
  contentSecurityPolicy?: string;
}

function extOf(pathOrExt: string): string {
  const raw = String(pathOrExt || "").trim().toLowerCase();
  if (!raw) return "";
  if (!raw.includes(".") && !raw.includes("/")) return raw;
  return raw.split(".").pop() ?? "";
}

function baseType(declared: string | null | undefined): string {
  return String(declared ?? "").split(";")[0].trim().toLowerCase();
}

/** A stored type is the uploader's text, and it lands in a response header.
 *  Only a well-formed token/token media type may be served as named:
 *  anything else — a bare word, embedded whitespace or controls, a second
 *  slash, header-shaped text — is not a type a browser should be told, and
 *  falls back to octet-stream rather than being echoed. (The Headers API
 *  rejects some of these outright, which turned one bad stored object into
 *  a 500 on every read; the rest it would have served verbatim.) */
const MEDIA_TYPE_TOKEN = /^[!#$%&'*+\-.^_`|~0-9a-z]+\/[!#$%&'*+\-.^_`|~0-9a-z]+$/;
export function isValidMediaType(type: string): boolean {
  return type.length <= 127 && MEDIA_TYPE_TOKEN.test(type);
}

function fileNameFor(pathOrExt: string): string {
  const base = String(pathOrExt || "").split("/").pop() || "download";
  return base.replace(/[^\w.-]/g, "_") || "download";
}

/**
 * Decide the headers for one stored object.
 *
 * `declaredType` is what the object says it is (R2 custom metadata, or the
 * type the uploader named); `pathOrExt` is the key or the extension. Either
 * alone can lie, so both are consulted: the type catches a `.png` that claims
 * to be HTML, and the extension catches an HTML file stored with no type.
 */
export function contentServeDecision(
  declaredType: string | null | undefined,
  pathOrExt: string,
  fallbackType = "application/octet-stream",
): ServeDecision {
  const ext = extOf(pathOrExt);
  const type = baseType(declaredType);
  // The whole +xml family downloads (SVG excepted, below): an Atom/RSS/
  // XSLT document is XML a browser renders, and XML can carry XHTML or
  // a stylesheet that scripts — naming only text/xml left those inline.
  const looksActive = DOWNLOAD_EXTENSIONS.has(ext) || DOWNLOAD_TYPES.includes(type)
    || (type.endsWith("+xml") && type !== "image/svg+xml");
  if (looksActive) {
    return {
      contentType: "application/octet-stream",
      contentDisposition: `attachment; filename="${fileNameFor(pathOrExt)}"`,
    };
  }
  if (ext === "svg" || type === "image/svg+xml") {
    return { contentType: "image/svg+xml", contentSecurityPolicy: SVG_SERVE_CSP };
  }
  if (isValidMediaType(type)) return { contentType: type };
  const fallback = baseType(fallbackType);
  return { contentType: isValidMediaType(fallback) ? fallback : "application/octet-stream" };
}

/**
 * The content type a provider answer may claim when the Worker relays it.
 *
 * A relayed answer is JSON, or an SSE stream where the caller streams —
 * nothing else a provider (built-in, gateway, or an admin-configured
 * custom base) names is a shape the client parses. Copying the declared
 * type verbatim let a provider answer `text/html` and have the Worker
 * origin serve that HTML as its own; the declared type is the
 * provider's to choose exactly as a stored object's is the uploader's.
 */
export function safeRelayContentType(
  declared: string | null | undefined,
  allowEventStream = false,
): string {
  const raw = String(declared ?? "").trim();
  const base = baseType(raw);
  if (base === "application/json" || base.endsWith("+json")) {
    return /^application\/[\w.+-]+\s*(;\s*charset=[\w-]+)?$/i.test(raw) && base === "application/json"
      ? raw
      : "application/json";
  }
  if (allowEventStream && base === "text/event-stream") return "text/event-stream";
  return "application/json";
}
