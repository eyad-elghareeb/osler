"use client";

/**
 * Advanced export — the source catalog.
 *
 * Two kinds of source are offered, and they are the two an admin actually
 * wants to print:
 *
 *   - PUBLISHED packs — what students see today, read from the public
 *     content index and fetched through the same route the student app
 *     uses. Exporting these produces a booklet identical to the app's.
 *   - DRAFTS — managed packs that have never been published. Their body is
 *     read from the admin API, so an admin can print a work in progress
 *     before it ships.
 *
 * A draft that IS published is not listed twice: the published copy wins.
 *
 * Bodies are loaded LAZILY. The catalog is metadata only (titles, counts,
 * tags) so the picker paints instantly; the body of a pack is fetched the
 * first time it is needed — when the admin selects it, or when the tag
 * facets are computed.
 */

import * as React from "react";
import { loadCategoryTree, loadNodeContent, flattenTree } from "@/lib/osler/content";
import { localContentUrl } from "@/lib/osler/content-url";
import { contentToQuestions, type PoolQuestion } from "@/lib/osler/qbank-pool";
import { resolveContentAsset } from "@/lib/osler/richtext";
import { fetchPdfImage } from "@/lib/osler/pdf/images";
import type { PdfImage } from "@/lib/osler/pdf";
import type { AnyContent, ContentTreeNode, EngineType } from "@/lib/osler/types";
import { adminApi, type ContentObject } from "@/components/osler/admin/admin-api";
import { CATEGORIES } from "@/components/osler/admin/content-studio/types";
import type { PartSource } from "@/lib/osler/pdf/advanced-sources";

/** One exportable source — a pack the admin can pick. */
export interface ExportSource extends PartSource {
  /** Stable id: the pack uid for published packs, the object id for drafts. */
  id: string;
  title: string;
  /** Category folder ("qbank", "library", …). */
  category: string;
  /** Path inside the category, e.g. "cardiology/acute-coronary". */
  path: string;
  /** Engine type of the pack. */
  type: string;
  /** Question count before any filtering. */
  questionCount: number;
  /** Pack-level tags (from the content index). */
  tags: string[];
  /** Where the body comes from. */
  origin: "published" | "draft";
  /** A published draft's live R2 key — used to dedup against its published twin. */
  publishedR2Key?: string;
  /** The body is loaded on demand. */
  load: () => Promise<AnyContent | null>;
}

/** The catalog plus its load state. */
export interface ExportCatalog {
  sources: ExportSource[];
  /** The folder tree the sources live in — the same structure the content
   *  index publishes, so the admin navigates by folder like everywhere else. */
  tree: ContentTreeNode[];
  loading: boolean;
  error: string | null;
  /** Re-read the catalog (after a publish). */
  reload: () => void;
}

/**
 * Keep only the nodes that can be exported, and the folders that hold them.
 *
 * A folder's own type is inherited from the category, so the filter runs on
 * the type, not on the folder's shape.
 */
function pruneToTypes(nodes: ContentTreeNode[], types: Set<string>): ContentTreeNode[] {
  const out: ContentTreeNode[] = [];
  for (const node of nodes) {
    if (!types.has(node.type)) continue;
    if (node.items.length === 0) {
      out.push(node);
      continue;
    }
    const children = pruneToTypes(node.items, types);
    if (children.length > 0) out.push({ ...node, items: children });
  }
  return out;
}

/** Question-bearing engine types — the ones a booklet can print. */
const QUESTION_TYPES = new Set(["quiz", "bank", "written", "mixed"]);

/**
 * Turn a managed draft's body into the content shape the question pool
 * builder understands.
 *
 * A draft body is the pack JSON without the envelope the loader adds
 * (`meta`), and it often omits `type` — the managed record carries that
 * instead. Returns null for a body that is not a JSON object.
 */
export function draftToContent(obj: ContentObject, body: string | null): AnyContent | null {
  if (!body) return null;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const type = (parsed.type as string) ?? obj.content_type;
  return {
    ...parsed,
    type,
    meta: {
      uid: obj.id,
      title: obj.title ?? "",
      lang: (obj.language as "en" | "ar") ?? "en",
    },
  } as AnyContent;
}

/** Is this managed object a draft the admin can export? */
function isExportableDraft(obj: ContentObject): boolean {
  return QUESTION_TYPES.has(obj.content_type) && obj.status !== "published";
}

/**
 * Resolve and rasterize a pack's clinical figures.
 *
 * A figure is part of the question — an ECG trace without it asks the
 * reader to guess what they would have seen — so the figures are fetched
 * with the pack and printed above the stem.
 *
 * Only published packs carry a student-facing image URL; a draft's assets
 * live behind the admin API and are not addressable from the browser.
 */
async function resolveSourceImages(
  source: ExportSource,
  pool: PoolQuestion[],
): Promise<Map<string, PdfImage[]>> {
  const out = new Map<string, PdfImage[]>();
  if (source.origin !== "published") return out;
  for (const q of pool) {
    const list = normalizeImages(q.images);
    if (!list.length) continue;
    const images: PdfImage[] = [];
    for (const img of list) {
      const { primary, fallback } = figureUrls(img.src, source.category, source.path);
      let resolved = await fetchPdfImage(primary, img.alt ?? img.caption);
      // The remote copy may be absent (a pack published without its
      // figures); the bundled copy is the same asset.
      if (!resolved && fallback !== primary) resolved = await fetchPdfImage(fallback, img.alt ?? img.caption);
      if (resolved) images.push(resolved);
    }
    if (images.length) out.set(q.id, images);
  }
  return out;
}

/**
 * Where a figure lives: the published URL, and the bundled copy behind it.
 *
 * A bare filename resolves against the pack's own `images/` folder, the
 * same rule the on-screen renderer uses.
 */
function figureUrls(
  src: string,
  category: string,
  packPath: string,
): { primary: string; fallback: string } {
  const absolute = /^(https?:)?\/\//.test(src) || src.startsWith("data:") || src.startsWith("/");
  const primary = resolveContentAsset(src, category, packPath);
  if (absolute) return { primary, fallback: primary };
  const base = src.includes("/") ? src : `images/${src}`;
  return { primary, fallback: localContentUrl(category, `${packPath}${base}`) };
}

/** A question's figures as a list — the field is a single image or an array. */
function normalizeImages(field: unknown): Array<{ src: string; alt?: string; caption?: string }> {
  if (!field) return [];
  const list = Array.isArray(field) ? field : [field];
  return list
    .map((item) => (typeof item === "string" ? { src: item } : item))
    .filter((item): item is { src: string; alt?: string; caption?: string } => Boolean(item?.src));
}

/**
 * The catalog of exportable sources.
 *
 * The published list comes from the public content index (the same
 * manifests the student app reads), so it costs one small fetch per
 * category and never touches the pack bodies. The draft list comes from
 * the admin API and is only fetched when the caller can use it.
 */
export function useExportCatalog(options?: { includeDrafts?: boolean; enabled?: boolean }): ExportCatalog {
  const includeDrafts = options?.includeDrafts ?? true;
  const enabled = options?.enabled ?? true;
  const [sources, setSources] = React.useState<ExportSource[]>([]);
  const [tree, setTree] = React.useState<ContentTreeNode[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [nonce, setNonce] = React.useState(0);

  React.useEffect(() => {
    if (!enabled) return;
    let cancelled = false;

    async function load() {
      setLoading(true);
      setError(null);
      try {
        const published: ExportSource[] = [];

        // Published packs — the public content index, one fetch per category.
        const trees = await Promise.all(
          CATEGORIES.map(async (cat) => {
            try {
              const nodes = await loadCategoryTree(cat.contentType as Parameters<typeof loadCategoryTree>[0]);
              return { cat, nodes };
            } catch {
              return { cat, nodes: [] as ContentTreeNode[] };
            }
          }),
        );

        for (const { cat, nodes } of trees) {
          for (const leaf of flattenTree(nodes)) {
            if (!QUESTION_TYPES.has(leaf.type)) continue;
            // A folder with no data files is a branch the index still
            // lists — offering it as a source would select a pack that
            // silently exports nothing.
            if (!(leaf.files ?? []).some((f) => f.endsWith(".json"))) continue;
            published.push({
              id: leaf.uid,
              title: leaf.title,
              category: cat.folder,
              // The path KEEPS its trailing slash: the content URL builder
              // appends the file name to it, and dropping the slash welds
              // "acute-coronary" and "images/" into one broken segment.
              path: leaf.path,
              type: leaf.type,
              questionCount: leaf.questionCount ?? 0,
              tags: leaf.tags ?? [],
              description: leaf.description,
              origin: "published",
              load: () => loadNodeContent(leaf).catch(() => null),
            });
          }
        }

        // Drafts — managed packs that are not published yet.
        let drafts: ExportSource[] = [];
        if (includeDrafts) {
          try {
            const objects = await adminApi.listAllContent("all");
            drafts = objects
              .filter(isExportableDraft)
              .map((obj) => ({
                id: obj.id,
                title: obj.title?.trim() || "Untitled",
                category: obj.published_r2_key?.split("/")[1] ?? obj.target_path?.split("/")[0] ?? "qbank",
                path: obj.target_path ?? "",
                type: obj.content_type,
                questionCount: 0,
                tags: [],
                origin: "draft" as const,
                publishedR2Key: obj.published_r2_key ?? undefined,
                load: async () => {
                  const res = await adminApi.getContent(obj.id, { slot: "draft" });
                  return draftToContent(res, res.body ?? null);
                },
              }));
          } catch {
            // A drafts failure must not take the published catalog down with
            // it — the admin can still export what is live.
            drafts = [];
          }
        }

        if (cancelled) return;
        // A published pack and its draft twin are the same content; the
        // published copy is the one students see, so it wins. A draft's object
        // id and a manifest uid are different id spaces, so dedup on the R2
        // key the published copy occupies (`content-files/<cat>/<path>/…`).
        const publishedPrefixes = new Set(published.map((p) => `content-files/${p.category}/${p.path}`));
        const publishedIds = new Set(published.map((p) => p.id));
        const visibleDrafts = drafts.filter((d) =>
          !publishedIds.has(d.id)
          && !(d.publishedR2Key && [...publishedPrefixes].some((prefix) => d.publishedR2Key!.startsWith(prefix)))
        );
        setSources([...published, ...visibleDrafts]);

        // The folder tree: the published packs keep the structure the
        // content index gives them, and the drafts sit under one folder of
        // their own (they have no published location yet).
        const publishedTree = pruneToTypes(
          trees.flatMap(({ nodes }) => nodes),
          QUESTION_TYPES,
        ).filter((node) => node.items.length > 0 || publishedIds.has(node.uid));
        const draftTree: ContentTreeNode[] = visibleDrafts.length
          ? [
              {
                uid: "export-drafts",
                title: "Drafts",
                type: "quiz",
                path: "",
                items: visibleDrafts.map((d) => ({
                  uid: d.id,
                  title: d.title,
                  type: d.type as EngineType,
                  path: d.path,
                  items: [] as ContentTreeNode[],
                })),
              },
            ]
          : [];
        setTree([...publishedTree, ...draftTree]);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    void load();
    return () => {
      cancelled = true;
    };
  }, [includeDrafts, enabled, nonce]);

  const reload = React.useCallback(() => setNonce((n) => n + 1), []);

  return { sources, tree, loading, error, reload };
}

/**
 * Bodies of the selected sources, loaded once and cached for the session.
 *
 * The cache is keyed by source id and lives in a ref, so re-selecting a
 * source never refetches it, and a failed load is remembered as a failure
 * rather than retried on every render.
 */
export interface LoadedSource {
  source: ExportSource;
  content: AnyContent | null;
  /** The question pool for this source (unfiltered). */
  pool: PoolQuestion[];
  /** Rasterized clinical figures, keyed by the pool question's id. */
  images: Map<string, PdfImage[]>;
  error: string | null;
}

export function useSourceBodies(selected: ExportSource[]): {
  loaded: Map<string, LoadedSource>;
  loading: boolean;
} {
  const cacheRef = React.useRef(new Map<string, LoadedSource>());
  /**
   * A NEW Map every time the cache changes. The memos downstream (the tag
   * facets, the booklet's parts) depend on this map's IDENTITY — mutating
   * one in place would leave them holding the previous contents, and the
   * picker would keep showing the old question counts.
   */
  const [snapshot, setSnapshot] = React.useState<Map<string, LoadedSource>>(() => new Map());
  const [loading, setLoading] = React.useState(false);
  const key = selected.map((s) => s.id).join("|");
  const selectedRef = React.useRef(selected);
  selectedRef.current = selected;

  React.useEffect(() => {
    let cancelled = false;
    const missing = selectedRef.current.filter((s) => !cacheRef.current.has(s.id));
    if (missing.length === 0) {
      setLoading(false);
      return;
    }

    setLoading(true);
    void (async () => {
      // Sequential: a burst of twenty pack fetches on a phone saturates the
      // connection and the slowest pack gates the whole panel.
      for (const source of missing) {
        if (cancelled) return;
        try {
          const content = await source.load();
          const pool = content ? contentToQuestions(content, source.id, source.title) : [];
          const images = await resolveSourceImages(source, pool);
          cacheRef.current.set(source.id, { source, content, pool, images, error: content ? null : "unavailable" });
        } catch (err) {
          cacheRef.current.set(source.id, {
            source,
            content: null,
            pool: [],
            images: new Map(),
            error: err instanceof Error ? err.message : String(err),
          });
        }
        setSnapshot(new Map(cacheRef.current));
      }
      if (!cancelled) setLoading(false);
    })();

    return () => {
      cancelled = true;
    };
    // `key` is the identity of the selection; the array identity changes on
    // every render and would restart the effect forever.
  }, [key]);

  return { loaded: snapshot, loading };
}
