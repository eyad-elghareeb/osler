"use client";

/**
 * Shared types, constants, and helpers for the Admin Content Studio.
 *
 * The studio is a file-explorer-style UI that replaces the previous narrow
 * tree+preview layout. It exposes the 5 student-facing content categories
 * (library, qbank, flashcard, osce, videos) as top-level "Category" tiles
 * rather than folders, so admins can think of them as sections of the app
 * rather than directories on disk.
 */

import type { LucideIcon } from "lucide-react";
import { BookOpen, FileText, Brain, Stethoscope, Video, ListChecks } from "lucide-react";
import type { ContentType } from "@/components/osler/admin/admin-api";

// Re-exported so every studio module can import the node shape from one place.
export type { ContentTreeNode } from "@/components/osler/admin/content-tree-pane";
import type { ContentTreeNode } from "@/components/osler/admin/content-tree-pane";
import { dateLocale, type UiLang } from "@/lib/osler/i18n";

// ── R2 item shape (a single key in content-files/ or content-staging/) ──────

export interface R2Item {
  key: string;
  size: number;
  uploaded: string | null;
}

// ── Category definitions ────────────────────────────────────────────────────

export interface CategoryDef {
  /** R2 keyspace folder name, e.g. "library". */
  folder: string;
  /** i18n key for the category label. */
  labelKey: string;
  /** i18n key for the one-line description shown under the label. */
  descKey: string;
  /** The ContentType managed objects in this category use. */
  contentType: ContentType;
  /** Icon component for the category tile. */
  icon: LucideIcon;
  /** Semantic accent family for the category tile + badges. */
  accent: "violet" | "amber" | "rose" | "emerald" | "sky" | "slate";
}

/** The 5 student-facing content categories, in the order they appear in the
 *  left rail. Order matters — library first because it's the most generic,
 *  videos last because they're the most passive. */
export const CATEGORIES: CategoryDef[] = [
  {
    folder: "library",
    labelKey: "admin.studio.categoryLibrary",
    descKey: "admin.studio.categoryLibraryDesc",
    contentType: "library",
    icon: BookOpen,
    accent: "violet",
  },
  {
    // The PDF shelf keeps its own storage category: its folder structure is
    // independent of the Library's, which is why it is a rail entry of its own
    // rather than a corner of the library tree.
    folder: "pdf",
    labelKey: "admin.studio.categoryPdf",
    descKey: "admin.studio.categoryPdfDesc",
    contentType: "library",
    icon: FileText,
    accent: "amber",
  },
  {
    folder: "qbank",
    labelKey: "admin.studio.categoryQbank",
    descKey: "admin.studio.categoryQbankDesc",
    contentType: "quiz",
    icon: ListChecks,
    accent: "amber",
  },
  {
    folder: "flashcard",
    labelKey: "admin.studio.categoryFlashcard",
    descKey: "admin.studio.categoryFlashcardDesc",
    contentType: "flashcard",
    icon: Brain,
    accent: "rose",
  },
  {
    folder: "osce",
    labelKey: "admin.studio.categoryOsce",
    descKey: "admin.studio.categoryOsceDesc",
    contentType: "osce",
    icon: Stethoscope,
    accent: "emerald",
  },
  {
    folder: "videos",
    labelKey: "admin.studio.categoryVideos",
    descKey: "admin.studio.categoryVideosDesc",
    contentType: "video",
    icon: Video,
    accent: "sky",
  },
];

/** Map a ContentType to the category folder it lives in. */
export function contentTypeToFolder(ct: ContentType): string {
  switch (ct) {
    case "library": return "library";
    case "quiz":
    case "bank":
    case "written":
    case "mixed":
      return "qbank";
    case "flashcard": return "flashcard";
    case "osce": return "osce";
    case "video": return "videos";
    // Exam packs are draft-only until converted; they live in the managed
    // drafts rail, not a student-facing category folder.
    case "exam": return "exam";
  }
}

/** Map a category folder to its primary ContentType. */
export function folderToContentType(folder: string): ContentType | null {
  const cat = CATEGORIES.find((c) => c.folder === folder);
  return cat?.contentType ?? null;
}

// ── View modes ──────────────────────────────────────────────────────────────

export type ViewMode = "grid" | "list" | "tree";

// ── Accent color classes (Tailwind 4 tokens, subtle and harmonious) ────────

export const ACCENT_CLASSES: Record<CategoryDef["accent"], {
  tile: string;       // background tint for the category rail tile
  tileActive: string; // active state for the category rail tile
  badge: string;      // small badge background/text color
  dot: string;        // small accent dot
  ring: string;       // focus ring color
}> = {
  violet: {
    tile: "bg-primary/5 hover:bg-primary/10 border-border text-foreground",
    tileActive: "bg-primary/10 border-primary/30 text-primary-bright font-semibold shadow-xs",
    badge: "bg-primary/10 text-primary-bright border-primary/20",
    dot: "bg-primary",
    ring: "ring-primary/30",
  },
  amber: {
    tile: "bg-warning/5 hover:bg-warning/10 border-border text-foreground",
    tileActive: "bg-warning/10 border-warning/30 text-warning font-semibold shadow-xs",
    badge: "bg-warning/10 text-warning border-warning/20",
    dot: "bg-warning",
    ring: "ring-warning/30",
  },
  rose: {
    tile: "bg-destructive/5 hover:bg-destructive/10 border-border text-foreground",
    tileActive: "bg-destructive/10 border-destructive/30 text-destructive font-semibold shadow-xs",
    badge: "bg-destructive/10 text-destructive border-destructive/20",
    dot: "bg-destructive",
    ring: "ring-destructive/30",
  },
  emerald: {
    tile: "bg-success/5 hover:bg-success/10 border-border text-foreground",
    tileActive: "bg-success/10 border-success/30 text-success font-semibold shadow-xs",
    badge: "bg-success/10 text-success border-success/20",
    dot: "bg-success",
    ring: "ring-success/30",
  },
  sky: {
    tile: "bg-info/5 hover:bg-info/10 border-border text-foreground",
    tileActive: "bg-info/10 border-info/30 text-info font-semibold shadow-xs",
    badge: "bg-info/10 text-info border-info/20",
    dot: "bg-info",
    ring: "ring-info/30",
  },
  slate: {
    tile: "bg-muted/40 hover:bg-muted/70 border-border text-foreground",
    tileActive: "bg-muted/80 border-border text-foreground font-semibold shadow-xs",
    badge: "bg-muted text-muted-foreground border-border",
    dot: "bg-muted-foreground",
    ring: "ring-border",
  },
};

// ── Status badge colors (subtle semantic tones) ────────────────────────────

/* The label is the status colour, so the fill is that colour's own soft tint —
 * the one pair the audit holds to 4.5:1 (a bare `bg-success/15` or a tint at a
 * different alpha is a different, unchecked pair). */
export const STATUS_BADGE: Record<string, string> = {
  draft: "bg-muted/70 text-muted-foreground border-border",
  pending: "bg-warning-soft text-warning border-warning/30",
  published: "bg-success-soft text-success border-success/30",
  rejected: "bg-destructive-soft text-destructive border-destructive/30",
};

// ── Breadcrumb helpers ──────────────────────────────────────────────────────

export interface Breadcrumb {
  /** Path relative to the category root, e.g. "cardiology/acute-coronary". */
  path: string;
  /** Display label for this segment. */
  label: string;
}

/** Split a folder path into breadcrumb segments. The first segment is always
 *  the category root, the last is the current folder. */
export function pathToBreadcrumbs(categoryFolder: string, categoryLabel: string, path: string): Breadcrumb[] {
  const crumbs: Breadcrumb[] = [{ path: "", label: categoryLabel }];
  if (!path) return crumbs;
  const parts = path.split("/").filter(Boolean);
  let cur = "";
  for (const p of parts) {
    cur = cur ? `${cur}/${p}` : p;
    crumbs.push({ path: cur, label: p });
  }
  return crumbs;
}

// ── Tree helpers (used by the file explorer to enumerate the current folder) ──

/** Find the node at a given path inside a tree. Returns null if not found. */
export function findFolderNode(tree: ContentTreeNode[], categoryFolder: string, path: string): ContentTreeNode | null {
  if (!path) {
    return tree.find((n) => n.id === `unified-root-${categoryFolder}`) ?? null;
  }
  const root = tree.find((n) => n.id === `unified-root-${categoryFolder}`);
  if (!root) return null;
  // Folder nodes store their full key (content-files/<category>/<sub>…), so
  // match against the category-prefixed path, not the category-relative one.
  return findInTree(root, `${categoryFolder}/${path}`);
}

function findInTree(node: ContentTreeNode, path: string): ContentTreeNode | null {
  if (folderPathOf(node) === path) return node;
  for (const child of node.items ?? []) {
    const found = findInTree(child, path);
    if (found) return found;
  }
  return null;
}

/** Find a node anywhere in a forest of trees by its stable id. */
export function findNodeInTree(nodes: ContentTreeNode[], id: string): ContentTreeNode | null {
  for (const n of nodes) {
    if (n.id === id) return n;
    const found = findNodeInTree(n.items ?? [], id);
    if (found) return found;
  }
  return null;
}

/** The R2 keyspace a node lives in. Everything else in the studio assumed
 *  `content-files/`, which silently broke rename (it re-prefixed an already
 *  prefixed key) and made staged files impossible to move. */
export function keyspaceOf(node: ContentTreeNode): "content-staging" | "content-files" {
  return node.r2Key?.startsWith("content-staging/") ? "content-staging" : "content-files";
}

/** The student-facing location of a managed object, or null when it hasn't
 *  been published yet. `target_path` is the path relative to
 *  `content-files/<category>/`; `published_r2_key` is the resolved absolute
 *  key once published. This is the one fact the detail panel was missing --
 *  `sourcePath` is just the object id for a draft, which tells an admin
 *  nothing about where their content will appear. */
export function studentPathOf(obj: { target_path?: string | null; published_r2_key?: string | null }): string | null {
  if (obj.published_r2_key) return obj.published_r2_key.replace(/^content-files\//, "");
  if (obj.target_path) return obj.target_path;
  return null;
}

/** Strip a leading R2 keyspace from a raw key, leaving a category-relative
 *  path ("library/cardiology"). The folder-prefix Worker endpoints
 *  (r2-delete-prefix, r2-rename-prefix) require exactly this shape: they take
 *  the first segment as the category and sweep both keyspaces themselves, so
 *  passing a full "content-files/..." key 400s with "Invalid prefix". */
export function stripKeyspace(key: string | null | undefined): string {
  return (key ?? "").replace(/^content-files\//, "").replace(/^content-staging\//, "").replace(/\/$/, "");
}

/** True for the synthetic "drafts (managed only)" folder.
 *
 *  A bare `id.endsWith("__drafts__")` also matches a real folder the admin
 *  happens to have named `__drafts__`: ensureFolderChain ids are
 *  `r2-folder-<category>-<path with / replaced by ->`, so
 *  `library/cardiology/__drafts__` becomes
 *  `r2-folder-library-cardiology-__drafts__` and ends the same way. The
 *  synthetic node always sits at the category ROOT, so its keyspace-stripped
 *  path has exactly two segments. That is the only reliable distinction, and
 *  the check has to live here rather than be re-derived at each call site. */
export function isDraftsFolder(node: ContentTreeNode): boolean {
  const rel = stripKeyspace(node.r2Key);
  return node.kind === "folder" && rel.split("/").length === 2 && rel.endsWith("__drafts__");
}

/** Compute the relative folder path (e.g. "cardiology/acute-coronary") for a
 *  tree node. Returns "" for the category root. */
export function folderPathOf(node: ContentTreeNode): string {
  return stripKeyspace(node.r2Key);
}

/** Parent path of a given folder path. "cardiology/acute" → "cardiology".
 *  Empty string means "no parent" (already at category root). */
export function parentPath(path: string): string {
  if (!path) return "";
  const idx = path.lastIndexOf("/");
  return idx >= 0 ? path.slice(0, idx) : "";
}

/** Studio folder holding an R2 file key ("qbank/cardio/acs") — the parent
 *  directory with the keyspace stripped. Null when the key is not a
 *  content-files/ (or staging) file path. Used for the rail's "show in
 *  folder" shortcut, which navigates the explorer to the file's location. */
export function studioFolderForKey(key: string | null | undefined): string | null {
  if (!key) return null;
  const rel = stripKeyspace(key);
  if (!rel || rel === key) return null;
  return parentPath(rel) || null;
}

/** Collect every staged (content-staging/) key under a node — the node's
 *  own key if it's a staged file, or all staged descendant keys if it's a
 *  folder. */
export function collectStagedKeys(node: ContentTreeNode): string[] {
  const keys: string[] = [];
  if (node.r2Key?.startsWith("content-staging/")) keys.push(node.r2Key);
  for (const child of node.items ?? []) keys.push(...collectStagedKeys(child));
  return keys;
}

/** True if a node or any descendant is staged. */
export function nodeContainsStaged(n: ContentTreeNode): boolean {
  if (n.staged) return true;
  return !!n.items?.some(nodeContainsStaged);
}

// ── Validation status ──────────────────────────────────────────────────────

export type ValidationState = "unknown" | "valid" | "invalid" | "checking";

// ── Direct-staging upload progress (drag-and-drop into a folder) ──────────

export interface UploadProgress {
  /** Files finished (successfully or not) so far. */
  done: number;
  /** Total files being staged. */
  total: number;
  /** Full folder path they're landing in, e.g. "library/cardiology". */
  dest: string;
  /** Byte progress (0–1) of the file currently uploading. A single large file
   *  would otherwise pin the bar at its file-count position for the whole
   *  transfer, which is indistinguishable from a hang. */
  fraction?: number;
}

// ── Format helpers (re-exported so studio files don't import content-tree-pane) ──

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** "5 min ago" in the admin's own language: the labels were hardcoded English
 *  ("just now", "5m ago") inside a UI that switches to Arabic, and the older
 *  timestamps handed the date format to the device. */
export function formatRelativeTime(
  ts: number,
  t: (key: any, params?: Record<string, string | number>) => string,
  lang: UiLang,
): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return t("dash.timeAgo.justNow");
  if (diff < 3_600_000) return t("dash.timeAgo.minutes", { n: Math.floor(diff / 60_000) });
  if (diff < 86_400_000) return t("dash.timeAgo.hours", { n: Math.floor(diff / 3_600_000) });
  if (diff < 7 * 86_400_000) return t("dash.timeAgo.days", { n: Math.floor(diff / 86_400_000) });
  return new Date(ts).toLocaleDateString(dateLocale(lang));
}
