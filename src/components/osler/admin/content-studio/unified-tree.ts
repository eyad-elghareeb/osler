"use client";

/**
 * Unified tree builder for the Content Studio.
 *
 * Walks the R2 keys under content-files/<category>/ and produces a folder
 * tree. Each file leaf is then matched against the managed objects list —
 * if the file's basename matches "<objectId>.<ext>" and an object with that
 * id exists in `managed`, we attach the object to the leaf and mark it
 * managed=true. Managed objects that have no R2 counterpart (e.g. drafts
 * that have never been published) are appended under a synthetic
 * "Drafts (managed only)" folder per category, so admins can still find
 * and edit them.
 *
 * Extracted from content-studio.tsx so the studio component stays a slim
 * orchestrator and the tree-merge logic is testable in isolation.
 */

import type { ContentObject, ContentType } from "@/components/osler/admin/admin-api";
import type { ContentTreeNode } from "@/components/osler/admin/content-tree-pane";
import { isDraftsFolder } from "./types";

export interface R2Item {
  key: string;
  size: number;
  uploaded: string | null;
}

export function buildUnifiedTree(
  categoryFolder: string,
  _contentType: ContentType,
  r2Items: R2Item[] = [],
  stagedItems: R2Item[] = [],
  managed: ContentObject[] = [],
  statusFilter: string,
  categoryLabel: string,
  /** Manual display order from config `contentOrder`, keyed by
   *  `<category>/<relative path>`. */
  contentOrder: Record<string, number> = {},
  /** Folder icons from config `folderIcons`, same key shape as `contentOrder`. */
  folderIcons: Record<string, string> = {},
): ContentTreeNode[] {
  const roots: ContentTreeNode[] = [];
  const folderMap = new Map<string, ContentTreeNode>();
  const consumedObjectIds = new Set<string>();

  const catPrefix = `${categoryFolder}/`;
  const stripCat = (rel: string): string =>
    rel.startsWith(catPrefix) ? rel.slice(catPrefix.length) : rel;
  // A pack is a folder in storage; its data file is only a child of that
  // folder. Ordering is therefore keyed by the containing folder's path —
  // the same key the manifest builders use.
  const orderOf = (rel: string): number | undefined =>
    contentOrder[`${categoryFolder}/${rel.replace(/^\/+|\/+$/g, "")}`];
  const iconOf = (rel: string): string | undefined =>
    folderIcons[`${categoryFolder}/${rel.replace(/^\/+|\/+$/g, "")}`];

  function ensureFolderChain(rel: string): ContentTreeNode | null {
    const parts = rel.split("/").filter(Boolean);
    let parent: ContentTreeNode | null = null;
    let cur = "";
    for (const seg of parts) {
      cur = cur ? `${cur}/${seg}` : seg;
      if (!folderMap.has(cur)) {
        const folder: ContentTreeNode = {
          id: `r2-folder-${categoryFolder}-${cur.replace(/\//g, "-")}`,
          name: seg,
          kind: "folder",
          r2Key: `content-files/${categoryFolder}${cur ? "/" + cur : ""}`,
          order: orderOf(cur),
          icon: iconOf(cur),
          items: [],
        };
        folderMap.set(cur, folder);
        if (parent) parent.items!.push(folder);
        else roots.push(folder);
      }
      parent = folderMap.get(cur) ?? null;
    }
    return parent;
  }

  function placeLeaf(rel: string, leaf: ContentTreeNode): void {
    const parts = rel.split("/");
    parts.pop();
    const dir = parts.join("/");
    leaf.order = orderOf(dir);
    const parent = ensureFolderChain(dir);
    if (parent) parent.items!.push(leaf);
    else roots.push(leaf);
  }

  const normalizeKey = (key: string): string => {
    return key
      .replace(/^content-files\//, "")
      .replace(/^content-staging\//, "")
      .replace(/^content\//, "")
      .replace(/^\/+/, "");
  };

  // Article sidecar metadata (`<article>.meta.json`) is managed by the
  // article editor's Metadata panel — never shown as a standalone file.
  const isMetaFile = (fileName: string): boolean => /\.meta\.json$/i.test(fileName);

  // Pack asset folders (images/, assets/, media/) are reachable through
  // their owning pack node. On big instances asset keys outnumber pack
  // files 7:1; listing each as a leaf blew up the explorer tree and the
  // hydration pass that builds it.
  const ASSET_DIR_RE = /\/(images|assets|media)\//i;
  const isPackDocKey = (fileName: string): boolean =>
    /\.(json|md|html?|txt|epub|pdf)$/i.test(fileName);

  const isInCategory = (normalized: string): boolean => {
    return normalized.startsWith(catPrefix) || normalized === categoryFolder;
  };

  // 1. Process managed items that have a published_r2_key or r2_key_base
  for (const obj of managed) {
    const rawKey = obj.published_r2_key || (obj.status === "published" ? obj.r2_key_base : null);
    if (!rawKey) continue;

    const normalized = normalizeKey(rawKey);
    if (isInCategory(normalized)) {
      const passesFilter = statusFilter === "all" || obj.status === statusFilter;
      if (!passesFilter) {
        consumedObjectIds.add(obj.id);
        continue;
      }
      const rel = stripCat(normalized);
      const parts = rel.split("/").filter(Boolean);
      const fileName = parts[parts.length - 1] || obj.id;
      const ext = fileName.includes(".")
        ? fileName.split(".").pop() ?? (obj.content_type === "library" ? "md" : "json")
        : (obj.content_type === "library" ? "md" : "json");

      const fileNode: ContentTreeNode = {
        id: `cloud-${obj.id}`,
        name: obj.title?.trim() || fileName,
        kind: "file",
        ext,
        size: obj.body?.length,
        r2Key: obj.published_r2_key || `content-files/${normalized}`,
        sourcePath: obj.id,
        managed: true,
        cloudObject: obj,
      };
      consumedObjectIds.add(obj.id);
      placeLeaf(rel, fileNode);
    }
  }

  // 2. Process legacy raw R2 items if present (fallback)
  for (const item of r2Items) {
    const normalized = normalizeKey(item.key);
    if (!isInCategory(normalized)) continue;

    const rel = stripCat(normalized);
    const parts = rel.split("/").filter(Boolean);
    const fileName = parts.pop() ?? "";
    // A `.keep` marker stands in for an empty folder — materialize the folder
    // chain so admins can see (and navigate into) folders that hold no files yet.
    if (fileName === ".keep") {
      ensureFolderChain(parts.join("/"));
      continue;
    }
    if (isMetaFile(fileName)) continue;
    if (ASSET_DIR_RE.test(rel) || !isPackDocKey(fileName)) continue;
    if (managed.some((o) => (o.published_r2_key && normalizeKey(o.published_r2_key) === normalized) && consumedObjectIds.has(o.id))) continue;

    const fileNode: ContentTreeNode = {
      id: `r2-file-${rel}`,
      name: fileName,
      kind: "file",
      ext: fileName.split(".").pop() ?? "",
      size: item.size,
      r2Key: item.key,
      sourcePath: item.key,
      managed: false,
    };
    placeLeaf(rel, fileNode);
  }

  // 3. Process staged items if present (fallback)
  for (const item of stagedItems) {
    const normalized = normalizeKey(item.key);
    if (!isInCategory(normalized)) continue;

    const rel = stripCat(normalized);
    const parts = rel.split("/").filter(Boolean);
    const fileName = parts.pop() ?? "";
    if (fileName === ".keep") continue;
    if (isMetaFile(fileName)) continue;
    if (ASSET_DIR_RE.test(rel) || !isPackDocKey(fileName)) continue;
    const fileNode: ContentTreeNode = {
      id: `staged-file-${rel}`,
      name: fileName,
      kind: "file",
      ext: fileName.split(".").pop() ?? "",
      size: item.size,
      r2Key: item.key,
      sourcePath: item.key,
      staged: true,
    };
    placeLeaf(rel, fileNode);
  }

  // 4. Drafts and unplaced managed objects
  const orphanManaged = managed.filter((o) => !consumedObjectIds.has(o.id));
  const visibleOrphans = orphanManaged.filter((o) => statusFilter === "all" || o.status === statusFilter);
  if (visibleOrphans.length > 0) {
    const draftsFolder: ContentTreeNode = {
      id: `r2-folder-${categoryFolder}-__drafts__`,
      name: `${categoryLabel} · drafts (managed only)`,
      kind: "folder",
      r2Key: `content-files/${categoryFolder}/__drafts__`,
      items: visibleOrphans
        .slice()
        .sort((a, b) => b.updated_at - a.updated_at)
        .map((obj) => ({
          id: `cloud-${obj.id}`,
          name: obj.title ?? "Untitled",
          kind: "file" as const,
          ext: obj.content_type === "library" ? "md" : "json",
          size: obj.body?.length,
          sourcePath: obj.id,
          cloudObject: obj,
          managed: true,
        })),
    };
    roots.push(draftsFolder);
  }

  function sortTree(nodes: ContentTreeNode[]): ContentTreeNode[] {
    nodes.sort((a, b) => {
      const aIsDrafts = isDraftsFolder(a) ? 1 : 0;
      const bIsDrafts = isDraftsFolder(b) ? 1 : 0;
      if (aIsDrafts !== bIsDrafts) return aIsDrafts - bIsDrafts;
      const ao = a.order;
      const bo = b.order;
      if (typeof ao === "number" && typeof bo === "number" && ao !== bo) return ao - bo;
      if (typeof ao === "number" && typeof bo !== "number") return -1;
      if (typeof ao !== "number" && typeof bo === "number") return 1;
      if (a.kind !== b.kind) return a.kind === "folder" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const n of nodes) if (n.items) n.items = sortTree(n.items);
    return nodes;
  }
  return sortTree(roots);
}

/** Keys that may become a loose leaf in the explorer: pack data documents
 *  and their readable counts. Asset folders (images/, assets/, media/) are
 *  skipped — they belong to their owning pack — along with stray binaries. */
export function keepR2Item(item: { key: string }): boolean {
  const normalized = item.key
    .replace(/^content-files\//, "")
    .replace(/^content-staging\//, "")
    .replace(/^content\//, "")
    .replace(/^\/+/, "");
  const fileName = normalized.split("/").pop() ?? "";
  if (fileName === ".keep" || /\.meta\.json$/i.test(fileName)) return true;
  return !/\/(images|assets|media)\//i.test(normalized) && /\.(json|md|html?|txt|epub|pdf)$/i.test(fileName);
}

/** Count leaf nodes (files) in a tree. */
export function countLeaves(node: ContentTreeNode): number {
  let n = 0;
  if (node.kind === "file") n += 1;
  for (const child of node.items ?? []) n += countLeaves(child);
  return n;
}
