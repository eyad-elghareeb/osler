"use client";

/**
 * Exam folder tree helpers (shared by the student exams hub and the admin
 * console). Folders arrive flat and server-ordered (position hint, then
 * name) — everything here is pure derivation, no fetching.
 */

import type { ExamFolderInfo } from "@/lib/osler/cloud";

/** folderId → its subtree's folder ids (self last), memoized per list. */
export function folderSubtreeIds(folders: ExamFolderInfo[], rootId: string): string[] {
  const byParent = new Map<string | null, ExamFolderInfo[]>();
  for (const f of folders) {
    const list = byParent.get(f.parentId) ?? [];
    list.push(f);
    byParent.set(f.parentId, list);
  }
  const ids: string[] = [];
  const walk = (parentId: string) => {
    for (const child of byParent.get(parentId) ?? []) {
      ids.push(child.id);
      walk(child.id);
    }
  };
  walk(rootId);
  ids.push(rootId);
  return ids;
}

/** Children of one folder, in the server's order (position, then name). */
export function folderChildren(folders: ExamFolderInfo[], parentId: string | null): ExamFolderInfo[] {
  return folders.filter((f) => f.parentId === parentId);
}

/** Root → leaf chain of ancestors, included the folder itself (empty when
 *  unknown — stale folder references render as "All exams"). */
export function folderPath(folders: ExamFolderInfo[], folderId: string | null): ExamFolderInfo[] {
  if (!folderId) return [];
  const byId = new Map(folders.map((f) => [f.id, f]));
  const chain: ExamFolderInfo[] = [];
  let cursor: string | null = folderId;
  while (cursor != null) {
    const node = byId.get(cursor);
    if (!node) return [];
    chain.unshift(node);
    cursor = node.parentId;
  }
  return chain;
}

/** Exams inside a folder's subtree (root included); unfiled exams only show
 *  under "All exams", never inside a folder view. */
export function examsInSubtree<ExamLike extends { folderId: string | null }>(
  exams: ExamLike[],
  folders: ExamFolderInfo[],
  folderId: string,
): ExamLike[] {
  const ids = new Set(folderSubtreeIds(folders, folderId));
  return exams.filter((e) => e.folderId != null && ids.has(e.folderId));
}

/** Direct-exam count per folder id, over a filtered exam list (share the
 *  list you actually display, e.g. active exams only). */
export function folderExamCounts<ExamLike extends { folderId: string | null }>(exams: ExamLike[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const e of exams) {
    if (e.folderId == null) continue;
    counts.set(e.folderId, (counts.get(e.folderId) ?? 0) + 1);
  }
  return counts;
}
