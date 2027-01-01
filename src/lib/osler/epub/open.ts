/**
 * EPUB archive access (thin adapter over `epubjs`).
 *
 * All format work — ZIP extraction, OPF/spine parsing, NCX/nav TOC, resource
 * rewriting to blob URLs, CFI ranges — is epubjs's job. This module only:
 *   - lazy-loads epubjs so it never enters the main bundle,
 *   - opens an archive into a `Book` plus flattened reader metadata,
 *   - builds the chapter list *lazily* (`loadChapters`), so a heavy NCX never
 *     delays the first page,
 *   - owns teardown (book destroy + cover blob-URL revoke).
 *
 * Rendering, themes, link interception, highlights, and next/prev live in
 * `epub-reader.tsx`, which drives the returned `Book` through epubjs's own
 * `Rendition` API.
 */

import type { Book } from "epubjs";
import { chaptersFromNav, chaptersFromSpine } from "./manifest";
import { installRemoteResourceBlock } from "./remote";
import { EPUB_CHAPTERS_TIMEOUT_MS, EPUB_COVER_TIMEOUT_MS, EPUB_ENGINE_TIMEOUT_MS, EPUB_READY_TIMEOUT_MS, EPUB_RTL_LANGS } from "./tokens";
import { EpubOpenError, type EpubMetadata, type EpubTocEntry, type OpenEpubBook } from "./types";
import { parseZipCentralDirectory, verifyZipEntryDeclaredSize, zipCentralDirectoryRange } from "@plugins/_host/local-package";
import { contentRequestHeaders, ensureGuestCredential, isContentApiUrl } from "../guest-credential";
import { ensureMediaToken, withMediaToken } from "../media-token";

function readingDir(language: string): "ltr" | "rtl" {
  const primary = language.trim().toLowerCase().split(/[-_]/)[0];
  return EPUB_RTL_LANGS.has(primary) ? "rtl" : "ltr";
}

type EpubFactory = (input: ArrayBuffer | Blob) => Book;

let epubFactoryPromise: Promise<EpubFactory> | null = null;

/**
 * Start loading the epubjs engine without waiting for it. The reader calls
 * this the moment a book is requested so the ~100–400ms module fetch +
 * parse overlaps the archive download instead of following it. Failures are
 * swallowed here and re-thrown (once) by `loadEpubFactory`, so a failed
 * preload never poisons retries.
 */
export function preloadEpubEngine(): void {
  void loadEpubFactory().catch(() => {});
}

async function loadEpubFactory(): Promise<EpubFactory> {
  epubFactoryPromise ??= (async () => {
    let mod: { default?: unknown };
    try {
      mod = (await import("epubjs")) as unknown as { default?: unknown };
    } catch {
      throw new EpubOpenError("engine", "epubjs failed to load");
    }
    // ESM build exposes the factory as `.default`; tolerate a CJS shape where
    // the module itself is the factory.
    const factory = typeof mod.default === "function" ? mod.default : mod;
    if (typeof factory !== "function") throw new EpubOpenError("engine", "unexpected epubjs module shape");
    return factory as EpubFactory;
  })().catch((err) => {
    epubFactoryPromise = null;
    throw err;
  });
  return Promise.race([
    epubFactoryPromise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new EpubOpenError("engine", "epubjs timed out")), EPUB_ENGINE_TIMEOUT_MS)),
  ]);
}


/**
 * Real-world EPUB sections are often not well-formed XML (`&nbsp;` / `&copy;`
 * with no entity declaration, unclosed `<br>`, HTML5 markup in a `.xhtml`
 * file). epubjs parses them as strict XML, so the browser's "This page
 * contains the following errors" parser-error document ended up as the page
 * text. Fall back to the lenient HTML parser and re-serialize to XHTML so the
 * section renders like it does in other readers.
 */
function hasParserError(doc: Document | null | undefined): boolean {
  try {
    return !!doc && doc.getElementsByTagName("parsererror").length > 0;
  } catch {
    return false;
  }
}

function repairMarkup(source: string): Document | null {
  try {
    const lenient = new DOMParser().parseFromString(source, "text/html");
    if (!lenient.documentElement || !lenient.body) return null;
    const xml = new XMLSerializer().serializeToString(lenient);
    const strict = new DOMParser().parseFromString(xml, "application/xhtml+xml");
    return hasParserError(strict) ? lenient : strict;
  } catch {
    return null;
  }
}

function installTolerantSectionParser(book: Book): void {
  try {
    const archive = (book as unknown as {
      archive?: { handleResponse?: (response: unknown, type?: string) => unknown };
    }).archive;
    const original = archive?.handleResponse;
    if (!archive || typeof original !== "function") return;
    archive.handleResponse = (response: unknown, type?: string) => {
      const parsed = original.call(archive, response, type);
      if ((type === "xhtml" || type === "html" || type === "htm") && typeof response === "string" && hasParserError(parsed as Document)) {
        return repairMarkup(response) ?? parsed;
      }
      return parsed;
    };
  } catch {
    // Patch failed — strict parsing still works for well-formed books.
  }
}

/** Resolve to null instead of hanging — pathological NCX files exist. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([
    promise.catch(() => null),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), ms)),
  ]);
}

/**
 * Open an EPUB archive for reading. Throws an `EpubOpenError` carrying a code
 * the reader maps to localized copy.
 *
 * `sectionLabel` supplies the localized "Section {n}" used by the spine-derived
 * chapter fallback for books without a navigation document.
 */
export async function openEpubBook(
  data: ArrayBuffer | Blob,
  sectionLabel: (n: number) => string,
): Promise<OpenEpubBook> {
  const ePub = await loadEpubFactory();
  const book = ePub(data);
  installTolerantSectionParser(book);
  // A book is untrusted: remote images, stylesheets and fonts are blocked
  // before a section reaches the iframe (see remote.ts for why the CSP is not
  // the place for this).
  installRemoteResourceBlock(book);

  try {
    await Promise.race([
      book.ready,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("book.ready timed out")), EPUB_READY_TIMEOUT_MS)),
    ]);
  } catch {
    try {
      book.destroy();
    } catch {
      // ignore secondary teardown failures
    }
    throw new EpubOpenError("invalid", "the archive could not be opened");
  }

  // Metadata + spine are cheap (already parsed from the OPF). The navigation
  // document is deliberately NOT awaited here — it is the expensive one.
  const [metadata, spine] = await Promise.all([
    book.loaded.metadata.catch(() => null),
    book.loaded.spine.catch(() => []),
  ]);

  const spineList = Array.isArray(spine) ? spine : [];
  const spineLength = spineList.length || (book.spine as unknown as { spineItems?: unknown[] })?.spineItems?.length || 0;

  // Sanitize every section before it reaches an iframe: publisher `<script>`
  // elements have no script rights in the section sandbox, so removing them
  // avoids blocked-script errors. Publisher stylesheets stay intact; blob:
  // styles are allowed by the app CSP so book layout and typography survive.
  // Registered on the spine's
  // shared content hooks (which every section runs pre-serialization), NOT
  // on the rendition hooks (which fire after the iframe already parsed and
  // logged). Failures must never break the open.
  //
  // NOTE: sections are XML documents, where type selectors only match
  // no-namespace elements — `querySelectorAll("script")` silently matches
  // nothing on XHTML. `getElementsByTagName` is namespace-agnostic and is
  // what epubjs itself uses.
  try {
    const spineHooks = (
      book.spine as unknown as {
        hooks?: { content?: { register?: (...fns: Array<(doc: Document) => void>) => void } };
      }
    )?.hooks?.content;
    spineHooks?.register?.((doc: Document) => {
      try {
        removeElementsByTag(doc, "script");
      } catch {
        // A half-parsed section document — the sandbox/CSP blocks apply anyway.
      }
    });
  } catch {
    // Hook registration failed — the reader's DOM-level strip still applies.
  }
  if (!spineLength) {
    try {
      book.destroy();
    } catch {
      // ignore teardown failures
    }
    throw new EpubOpenError("empty", "the book has no spine");
  }

  let cover: string | null = null;
  try {
    const url = await withTimeout(book.coverUrl(), EPUB_COVER_TIMEOUT_MS);
    cover = typeof url === "string" && url ? url : null;
  } catch {
    cover = null;
  }

  const language = typeof metadata?.language === "string" ? metadata.language : "en";

  let chapters: EpubTocEntry[] | null = null;
  const loadChapters = async (): Promise<EpubTocEntry[]> => {
    if (chapters) return chapters;
    const navigation = await withTimeout(book.loaded.navigation, EPUB_CHAPTERS_TIMEOUT_MS);
    const fromNav = chaptersFromNav(book, navigation?.toc);
    chapters = fromNav.length ? fromNav : chaptersFromSpine(book, sectionLabel);
    return chapters;
  };

  return {
    book,
    metadata: {
      title: (typeof metadata?.title === "string" && metadata.title.trim()) || "",
      creator: typeof metadata?.creator === "string" ? metadata.creator.trim() : "",
      language,
      dir: readingDir(language),
      coverUrl: cover,
    },
    spineLength,
    initialChapters: chaptersFromSpine(book, sectionLabel),
    loadChapters,
    destroy: () => {
      if (cover) {
        try {
          URL.revokeObjectURL(cover);
        } catch {
          // already revoked — harmless
        }
      }
      try {
        book.destroy();
      } catch {
        // ignore teardown failures during unmount
      }
    },
  };
}

/** Remove every element with the given tag name (live collection, backwards). */
function removeElementsByTag(doc: Document, tag: string): void {
  const els = doc?.getElementsByTagName?.(tag);
  if (!els) return;
  for (let i = els.length - 1; i >= 0; i--) {
    try {
      els[i]?.parentNode?.removeChild(els[i]);
    } catch {
      // Already detached — harmless.
    }
  }
}

/** Streaming download progress, reported while the archive arrives. */
export interface EpubDownloadProgress {
  /** Bytes received so far. */
  loaded: number;
  /** From `content-length` — null when the server doesn't send one. */
  total: number | null;
}

/**
 * Fetch the archive with cancellation (fast article switching) and progress.
 *
 * The body streams through a reader so the landing overlay can show a
 * determinate progress bar on multi-megabyte books, and the chunks assemble
 * straight into a Blob: epubjs (via JSZip) opens Blobs natively, which skips
 * the extra full-archive copy an `arrayBuffer()` round-trip would add.
 */
/** Largest archive the reader will assemble in memory.
 *
 * A book is tens of megabytes at most; the body used to stream into a Blob
 * with no bound at all, so a body that never ended — or one far larger than a
 * book — grew the tab until the browser killed it, taking the reader with it. */
const MAX_EPUB_BYTES = 200_000_000;

/** One refusal message for both the streamed and the blob fallback path. */
function tooLargeArchive(): EpubOpenError {
  return new EpubOpenError("invalid", "the book is larger than the reader will open");
}

export async function fetchEpubArchive(
  url: string,
  signal?: AbortSignal,
  onProgress?: (progress: EpubDownloadProgress) => void,
): Promise<Blob> {
  // Same credential dance as every other content fetch (content.ts): the
  // shell's fileUrl was built at render time, so its media token may be
  // absent (signed-in tab, none minted yet) or expired (15-minute TTL, the
  // shell is cached for the session). A bare fetch of that URL 401s on a
  // cloud instance and read as "the book couldn't be downloaded" — mint
  // first, present the session/guest headers, and retry once on 401 with
  // fresh credentials.
  // Credentials only ever go to the content API: a blob/local preview or
  // any other origin gets a plain fetch, no headers, no mint, no retry.
  const onApi = isContentApiUrl(url);
  if (onApi) await ensureMediaToken();
  const attempt = () => onApi
    ? fetch(withMediaToken(url), { signal, headers: contentRequestHeaders() })
    : fetch(url, { signal });
  let res: Response;
  try {
    res = await attempt();
    if (onApi && res.status === 401) {
      await res.body?.cancel().catch(() => {});
      await ensureGuestCredential(true);
      await ensureMediaToken(true);
      res = await attempt();
    }
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    throw new EpubOpenError("network", "the book request failed");
  }
  if (!res.ok) throw new EpubOpenError("network", `HTTP ${res.status}`);
  const totalRaw = Number(res.headers.get("content-length"));
  const total = Number.isFinite(totalRaw) && totalRaw > 0 ? totalRaw : null;
  if (!res.body || typeof res.body.getReader !== "function") {
    try {
      const fallback = await res.blob();
      if (fallback.size > MAX_EPUB_BYTES) throw tooLargeArchive();
      onProgress?.({ loaded: fallback.size, total: fallback.size });
      return normalizeEpubArchive(fallback);
    } catch (err) {
      if (err instanceof EpubOpenError) throw err;
      throw new EpubOpenError("network", "the book body could not be read");
    }
  }
  const reader = res.body.getReader();
  const chunks: BlobPart[] = [];
  let loaded = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        loaded += value.byteLength;
        if (loaded > MAX_EPUB_BYTES) {
          // Stop the download. The cancel can reject on some runtimes and that
          // is the cancel working, so it is swallowed; the cap is the news.
          try {
            const cancelled = reader.cancel();
            if (cancelled && typeof cancelled.then === "function") cancelled.then(undefined, () => {});
          } catch {}
          throw tooLargeArchive();
        }
        onProgress?.({ loaded, total });
      }
    }
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    if (err instanceof EpubOpenError) throw err;
    throw new EpubOpenError("network", "the book body could not be read");
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Already closed with the stream — harmless.
    }
  }
  return normalizeEpubArchive(new Blob(chunks, { type: "application/epub+zip" }));
}

/**
 * Some published books were stored as the admin editor's staging body:
 * the literal text `data:application/epub+zip;base64,...` instead of ZIP
 * bytes. epubjs never settles on that text, leaving the reader on its
 * landing overlay forever. Decode that legacy shape (and reject non-ZIP
 * bodies immediately with a retryable invalid-book error).
 */
/** Declared-shape budget for the reader, matching the admin EPUB
 *  extractor's ceilings: epubjs (JSZip) inflates whole entries with
 *  no cap, so a published book whose directory declares gigabytes —
 *  or ten thousand chapters, duplicate paths JSZip silently dedupes,
 *  encrypted entries — must refuse here, before the engine opens it.
 *  The directory read is tail-only; each entry is then verified to
 *  actually inflate to its declaration (streamed and discarded), so
 *  a lying declaration cannot smuggle a bomb past the budget. */
const EPUB_MAX_ENTRIES = 10_000;
const EPUB_MAX_UNCOMPRESSED_BYTES = 1_000_000_000;
const EPUB_MAX_ENTRY_BYTES = 128_000_000;
const EPUB_MAX_CENTRAL_BYTES = 16_000_000;

async function assertEpubZipBudget(blob: Blob): Promise<void> {
  const tailSize = Math.min(blob.size, 22 + 65_536);
  const tail = new Uint8Array(await blob.slice(blob.size - tailSize).arrayBuffer());
  const range = zipCentralDirectoryRange(tail, blob.size);
  if (!range || range.count > EPUB_MAX_ENTRIES || range.size > EPUB_MAX_CENTRAL_BYTES) {
    throw new EpubOpenError("invalid", "the book archive directory is unreadable or too large");
  }
  const central = new Uint8Array(await blob.slice(range.offset).arrayBuffer());
  const entries = parseZipCentralDirectory(central, range.offset);
  if (!entries) throw new EpubOpenError("invalid", "the book archive directory is unreadable");
  const seen = new Set<string>();
  let total = 0;
  for (const entry of entries) {
    if (entry.path.endsWith("/")) continue;
    if (seen.has(entry.path)) throw new EpubOpenError("invalid", "the book archive has duplicate entries");
    seen.add(entry.path);
    if ((entry.flags & 0x0001) || (entry.method !== 0 && entry.method !== 8)
      || entry.uncompressed > EPUB_MAX_ENTRY_BYTES) {
      throw new EpubOpenError("invalid", "the book archive has an unreadable entry");
    }
    total += entry.uncompressed;
    if (total > EPUB_MAX_UNCOMPRESSED_BYTES) throw tooLargeArchive();
  }
  // The declared shape is only a pre-check: epubjs/JSZip inflates
  // whole entries uncapped and never compares against the
  // declaration, so a directory declaring a 1 KB chapter whose
  // deflate stream expands to gigabytes passed the budget above and
  // exhausted the tab inside JSZip. Verify every entry actually
  // inflates to its declaration (streamed, output discarded, abort
  // past the declaration) before the engine sees the archive.
  // Sequential: parallel verification multiplies CPU, not safety.
  for (const entry of entries) {
    if (entry.path.endsWith("/")) continue;
    let verified: boolean;
    try {
      verified = await verifyZipEntryDeclaredSize(blob, entry, range.offset);
    } catch {
      // No DecompressionStream on this platform: the declared-shape
      // budget above is the only guard available, exactly the
      // pre-existing behaviour — refusing would break every book
      // there, and the archive-size cap still bounds the input.
      return;
    }
    if (!verified) {
      throw new EpubOpenError("invalid", "the book archive entry does not inflate to its declared size");
    }
  }
}

async function normalizeEpubArchive(blob: Blob): Promise<Blob> {
  const head = new Uint8Array(await blob.slice(0, 64).arrayBuffer());
  const isZip = head.length > 4 && head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04;
  if (isZip) {
    await assertEpubZipBudget(blob);
    return blob;
  }
  const prefix = new TextDecoder().decode(head);
  if (!/^data:[^;,]*;base64,/i.test(prefix)) throw new EpubOpenError("invalid", "the archive is not an EPUB ZIP");
  const text = await blob.text();
  const comma = text.indexOf(",");
  const b64 = text.slice(comma + 1).replace(/\s+/g, "");
  let binary: string;
  try { binary = atob(b64); } catch { throw new EpubOpenError("invalid", "the stored EPUB data URI is corrupt"); }
  if (binary.length > MAX_EPUB_BYTES) throw tooLargeArchive();
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  if (!(bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04)) {
    throw new EpubOpenError("invalid", "the stored EPUB data URI is not a ZIP");
  }
  const decoded = new Blob([bytes], { type: "application/epub+zip" });
  await assertEpubZipBudget(decoded);
  return decoded;
}
