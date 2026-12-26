/**
 * Folder-upload preview planning.
 *
 * A dropped folder is not saved until the admin has seen the exact tree,
 * edited any destination paths, chosen draft vs publish, and answered for
 * every duplicate. These helpers keep that decision logic pure and testable:
 * the dialog owns files and network calls, this module owns path safety,
 * duplicate classification, keep-both naming, and the final save list.
 */

export type DuplicateDecision = "replace" | "skip" | "keep-both";
export type DuplicateKind = "queue" | "staged" | "published" | "staged-published";

export interface UploadPlanEntry {
  id: string;
  /** Editable path below the chosen destination. */
  path: string;
  include: boolean;
  decision?: DuplicateDecision;
}

export interface ResolvedUploadEntry extends UploadPlanEntry {
  normalizedPath: string | null;
  duplicate: DuplicateKind | null;
  /** Path that will actually be written after the duplicate decision. */
  finalPath: string | null;
  /** True when this entry is the one that will be uploaded. */
  save: boolean;
  /** Why saving is blocked, when it is. */
  blocked: "invalid-path" | "duplicate-undecided" | "final-path-collision" | null;
}

export interface UploadTreeNode {
  name: string;
  path: string;
  folders: UploadTreeNode[];
  entryIds: string[];
}

/** Normalize an editable destination-relative path, or refuse it. */
export function normalizeUploadPath(path: string): string | null {
  const trimmed = path.trim().replace(/^\/+|\/+$/g, "");
  if (!trimmed || trimmed.includes("\\")) return null;
  const segments = trimmed.split("/").filter((segment) => segment.trim());
  if (segments.some((segment) => segment.trim() === "." || segment.trim() === "..")) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return segments.map((segment) => segment.trim()).join("/");
}

function keepBothPath(path: string, taken: ReadonlySet<string>): string {
  const slash = path.lastIndexOf("/");
  const dir = slash >= 0 ? path.slice(0, slash + 1) : "";
  const name = slash >= 0 ? path.slice(slash + 1) : path;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let n = 2; ; n += 1) {
    const candidate = `${dir}${stem} (${n})${ext}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

/**
 * Resolve every preview row against the queue itself and the keys already in
 * staging / published content. Existing keys are destination-relative paths.
 *
 * Duplicate semantics, chosen per duplicate by the admin:
 * - replace: this file wins. For a queue duplicate, earlier rows for the
 *   same path are not saved.
 * - skip: this file is not saved.
 * - keep-both: this file is saved beside the existing one as `name (2).ext`.
 */
export function resolveUploadPlan(
  entries: UploadPlanEntry[],
  existing: { staged: ReadonlySet<string>; published: ReadonlySet<string> },
): ResolvedUploadEntry[] {
  const staged = new Set([...existing.staged].map((path) => path.toLowerCase()));
  const published = new Set([...existing.published].map((path) => path.toLowerCase()));
  const seenQueue = new Set<string>();
  const resolved: ResolvedUploadEntry[] = entries.map((entry) => {
    const normalizedPath = normalizeUploadPath(entry.path);
    if (!normalizedPath) {
      return { ...entry, normalizedPath, duplicate: null, finalPath: null, save: false, blocked: entry.include ? "invalid-path" : null };
    }
    const lower = normalizedPath.toLowerCase();
    const inQueue = seenQueue.has(lower);
    seenQueue.add(lower);
    const inStaged = staged.has(lower);
    const inPublished = published.has(lower);
    const duplicate: DuplicateKind | null = inQueue
      ? "queue"
      : inStaged && inPublished
        ? "staged-published"
        : inStaged
          ? "staged"
          : inPublished
            ? "published"
            : null;
    if (!entry.include || entry.decision === "skip") {
      return { ...entry, normalizedPath, duplicate, finalPath: normalizedPath, save: false, blocked: null };
    }
    if (duplicate && !entry.decision) {
      return { ...entry, normalizedPath, duplicate, finalPath: normalizedPath, save: false, blocked: "duplicate-undecided" };
    }
    return { ...entry, normalizedPath, duplicate, finalPath: normalizedPath, save: true, blocked: null };
  });

  // A queue "replace" means the later file is the keeper; earlier rows with
  // the same path must not race it to the same key.
  for (const entry of resolved) {
    if (!entry.save || entry.duplicate !== "queue" || entry.decision !== "replace" || !entry.normalizedPath) continue;
    for (const earlier of resolved) {
      if (earlier.id !== entry.id && earlier.normalizedPath?.toLowerCase() === entry.normalizedPath.toLowerCase()) {
        earlier.save = false;
      }
    }
  }

  const taken = new Set<string>([...staged, ...published]);
  for (const entry of resolved) {
    if (entry.save && entry.normalizedPath && entry.decision !== "keep-both") {
      taken.add(entry.normalizedPath.toLowerCase());
    }
  }
  for (const entry of resolved) {
    if (!entry.save || !entry.normalizedPath || entry.decision !== "keep-both") continue;
    entry.finalPath = keepBothPath(entry.normalizedPath, taken);
    taken.add(entry.finalPath.toLowerCase());
  }

  const finalSeen = new Set<string>();
  for (const entry of resolved) {
    if (!entry.save || !entry.finalPath) continue;
    const lower = entry.finalPath.toLowerCase();
    if (finalSeen.has(lower)) {
      entry.save = false;
      entry.blocked = "final-path-collision";
    } else {
      finalSeen.add(lower);
    }
  }
  return resolved;
}

export function uploadPlanReady(resolved: ResolvedUploadEntry[]): boolean {
  return resolved.some((entry) => entry.save) && resolved.every((entry) => !entry.blocked);
}

/** Build the folder tree shown in the preview, folders before files. */
export function buildUploadTree(entries: ResolvedUploadEntry[]): UploadTreeNode {
  const root: UploadTreeNode = { name: "", path: "", folders: [], entryIds: [] };
  const byPath = new Map<string, UploadTreeNode>([["", root]]);
  const sorted = [...entries].sort((a, b) =>
    (a.normalizedPath ?? a.path).localeCompare(b.normalizedPath ?? b.path),
  );
  for (const entry of sorted) {
    const path = entry.normalizedPath ?? entry.path;
    const segments = path.split("/").filter(Boolean);
    let parent = root;
    let current = "";
    for (const segment of segments.slice(0, -1)) {
      current = current ? `${current}/${segment}` : segment;
      let node = byPath.get(current);
      if (!node) {
        node = { name: segment, path: current, folders: [], entryIds: [] };
        byPath.set(current, node);
        parent.folders.push(node);
      }
      parent = node;
    }
    parent.entryIds.push(entry.id);
  }
  const sortNode = (node: UploadTreeNode) => {
    node.folders.sort((a, b) => a.name.localeCompare(b.name));
    node.folders.forEach(sortNode);
  };
  sortNode(root);
  return root;
}
