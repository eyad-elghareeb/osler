/**
 * Content Studio explorer ordering (#1201).
 *
 * The list view's five columns sort the current folder. The order is
 * applied once in `FileExplorer` before either flat view renders, so
 * grid inherits it and keyboard/range selection indices always match
 * what is on screen; the tree view keeps hierarchy order.
 *
 * Folders stay grouped first in both directions — direction reverses
 * within each group, never the grouping. Missing values (a folder has
 * no size, a loose file has no status/updated) sort last in both
 * directions, the same rule AdminTable uses: "none" is not zero.
 *
 * `null` sort is the authored order exactly as supplied (the admin's
 * manual sibling order), and the header cycle returns to it:
 * authored -> ascending -> descending -> authored.
 */

import type { ContentTreeNode } from "@/components/osler/admin/content-tree-pane";

export type ExplorerSortKey = "name" | "status" | "size" | "type" | "updated";
export interface ExplorerSort {
  key: ExplorerSortKey;
  direction: "asc" | "desc";
}

export const EXPLORER_SORT_KEYS: ExplorerSortKey[] = [
  "name",
  "status",
  "size",
  "type",
  "updated",
];

/** Next state for a header click: new column starts ascending, the
 *  active column goes asc -> desc -> back to authored order. */
export function nextExplorerSort(
  current: ExplorerSort | null,
  key: ExplorerSortKey,
): ExplorerSort | null {
  if (!current || current.key !== key) return { key, direction: "asc" };
  if (current.direction === "asc") return { key, direction: "desc" };
  return null;
}

/** Persisted form (`osler-studio-sort`), parsed defensively: a stale or
 *  hand-edited value falls back to authored order, never a crash. */
export function parseExplorerSort(raw: string | null): ExplorerSort | null {
  if (!raw) return null;
  const [key, direction] = raw.split(":");
  if (!EXPLORER_SORT_KEYS.includes(key as ExplorerSortKey)) return null;
  if (direction !== "asc" && direction !== "desc") return null;
  return { key: key as ExplorerSortKey, direction };
}

export function serializeExplorerSort(sort: ExplorerSort | null): string {
  return sort ? `${sort.key}:${sort.direction}` : "";
}

function sortValue(node: ContentTreeNode, key: ExplorerSortKey): string | number | null {
  switch (key) {
    case "name":
      return node.name;
    case "status":
      return node.cloudObject?.status ?? null;
    case "size":
      return node.size != null && node.size > 0 ? node.size : null;
    case "type":
      return node.kind === "folder"
        ? null
        : node.cloudObject?.content_type ?? node.ext ?? null;
    case "updated":
      return node.cloudObject?.updated_at ?? null;
  }
}

export function sortExplorerItems(
  items: ContentTreeNode[],
  sort: ExplorerSort | null,
  lang: string,
): ContentTreeNode[] {
  if (!sort) return items;
  const dir = sort.direction === "asc" ? 1 : -1;
  // Stable sort over a copy: equal values keep authored order.
  return [...items].sort((a, b) => {
    const aFolder = a.kind === "folder";
    const bFolder = b.kind === "folder";
    if (aFolder !== bFolder) return aFolder ? -1 : 1;
    const va = sortValue(a, sort.key);
    const vb = sortValue(b, sort.key);
    if (va == null && vb == null) return 0;
    if (va == null) return 1;
    if (vb == null) return -1;
    if (typeof va === "number" && typeof vb === "number") return (va - vb) * dir;
    return (
      String(va).localeCompare(String(vb), lang, { numeric: true, sensitivity: "base" }) * dir
    );
  });
}
