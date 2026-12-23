import type { ContentObject } from "@/components/osler/admin/admin-api";

// ── Types ──────────────────────────────────────────────────────────────────

export interface ContentTreeNode {
  /** Stable id for the node (used as React key) */
  id: string;
  /** Display name */
  name: string;
  /** "folder" (has children) or "file" (leaf) */
  kind: "folder" | "file";
  /**
   * The folder's own review weight, from `folder.json` via the generated
   * manifest. Absent means the folder has no weight - which is a different
   * state from 0, and the admin panel says so in words rather than showing a
   * number that was never set.
   */
  folderWeight?: number;
  /** File extension for file nodes ("md", "json", …) */
  ext?: string;
  /** File size in bytes for file nodes */
  size?: number;
  /** Children for folder nodes */
  items?: ContentTreeNode[];
  /** Original source path: for cloud objects the content object id; for
   *  R2 files the R2 key. */
  sourcePath?: string;
  /** For cloud nodes: the underlying ContentObject (leaf only) */
  cloudObject?: ContentObject;
  /** For R2-tab nodes: the full R2 key (e.g. "content-files/library/asthma.md"). */
  r2Key?: string;
  /** For R2-tab folder nodes: the prefix to list when refreshing. */
  r2Prefix?: string;
  /** True when this leaf is a managed content_object (has D1 metadata). Used
   *  by the unified browser to badge files as "managed" vs "loose". */
  managed?: boolean;
  /** True when this leaf lives under content-staging/ — private, not yet
   *  published to students. */
  staged?: boolean;
  /** Admin-assigned display order among siblings (lower first). */
  order?: number;
  /** Admin-assigned folder icon name (curated set, see `@/lib/osler/folder-icons`). */
  icon?: string;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
