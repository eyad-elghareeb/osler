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
  // A folder graph that points back at itself — two admins moving X under Y and
  // Y under X, or a merge of both — would recurse here until the stack gives out.
  const seen = new Set<string>([rootId]);
  const walk = (parentId: string) => {
    for (const child of byParent.get(parentId) ?? []) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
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
  const seen = new Set<string>();
  let cursor: string | null = folderId;
  while (cursor != null) {
    const node = byId.get(cursor);
    if (!node) return [];
    // A cyclic graph would spin here forever; stop at the repeat and render the
    // part of the path that is real.
    if (seen.has(node.id)) break;
    seen.add(node.id);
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
