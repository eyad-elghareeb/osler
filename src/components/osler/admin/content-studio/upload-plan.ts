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
export type DuplicateKind =
  | "queue"
  | "staged"
  | "published"
  | "staged-published"
  | "queue-staged"
  | "queue-published"
  | "queue-staged-published";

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

const UNSAFE_PATH_CHARS = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069?#%]/;

function isReservedSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  return (
    segment.startsWith(".") ||
    lower === "__drafts__" ||
    lower === "thumbs.db" ||
    lower === "desktop.ini"
  );
}

/**
 * Normalize an editable destination-relative path, or refuse it.
 *
 * Empty segments from repeated/leading/trailing slashes are folded away, and
 * the caller must use this normalized value for the duplicate check, the
 * preview, and the eventual R2 key. That single value is what prevents a
 * shadow path such as `qbank//cardiology` from bypassing the check while
 * writing somewhere else. Hidden/reserved segments and bidi/zero-width
 * spoofing characters are refused rather than silently renamed.
 */
export function normalizeUploadPath(path: string): string | null {
  const trimmed = path.normalize("NFC").trim();
  if (!trimmed || trimmed.includes("\\") || UNSAFE_PATH_CHARS.test(trimmed)) return null;
  const segments = trimmed
    .split("/")
    .map((segment) => segment.trim())
    .filter(Boolean);
  if (segments.length === 0) return null;
  if (segments.some((segment) => segment === "." || segment === ".." || isReservedSegment(segment))) {
    return null;
  }
  return segments.join("/");
}

/** Normalize a destination below a category; empty means the category root. */
export function normalizeUploadSubpath(path: string): string | null {
  if (!path.trim()) return "";
  return normalizeUploadPath(path);
}

/**
 * The path a newly dropped file starts with in the preview.
 *
 * Dropping `cardiology/` onto destination `qbank/cardiology` should not
 * create `qbank/cardiology/cardiology`. That fold happens exactly once, when
 * the queue row is created, so the path the admin sees and edits afterwards
 * is byte-for-byte the path that will be written. The uploader itself must
 * never fold again: an admin who deliberately edits a row back to
 * `cardiology/heart.json` gets that exact key, and the duplicate check has
 * already judged that exact key.
 */
export function initialUploadPath(path: string, destination: string): string {
  const normalizedDestination = normalizeUploadPath(destination);
  const destTail = normalizedDestination?.split("/").pop()?.toLowerCase();
  if (!destTail) return path;
  const segments = path.split("/");
  return segments[0]?.trim().toLowerCase() === destTail && segments.length > 1
    ? segments.slice(1).join("/")
    : path;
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

function duplicateKind(inQueue: boolean, inStaged: boolean, inPublished: boolean): DuplicateKind | null {
  if (inQueue && inStaged && inPublished) return "queue-staged-published";
  if (inQueue && inStaged) return "queue-staged";
  if (inQueue && inPublished) return "queue-published";
  if (inQueue) return "queue";
  if (inStaged && inPublished) return "staged-published";
  if (inStaged) return "staged";
  if (inPublished) return "published";
  return null;
}

/**
 * Resolve every preview row against the queue itself and the keys already in
 * staging / published content. Existing keys are destination-relative paths.
 *
 * Duplicate semantics, chosen per duplicate by the admin:
 * - replace: this file wins. For a queue duplicate, earlier rows for the
 *   same path are not saved; when several rows say replace, the last one is
 *   the keeper.
 * - skip: this file is not saved.
 * - keep-both: this file is saved beside the existing one as `name (2).ext`.
 *
 * Excluded and skipped rows do not make a later row a queue duplicate, and a
 * stale decision left over from an earlier destination/path is ignored once
 * the row is no longer a duplicate. A queue duplicate that is also staged or
 * published keeps both facts in its kind, so "replace" never silently means
 * "overwrite the published file" without saying so.
 */
export function resolveUploadPlan(
  entries: UploadPlanEntry[],
  existing: { staged: ReadonlySet<string>; published: ReadonlySet<string> },
): ResolvedUploadEntry[] {
  const staged = new Set([...existing.staged].map((path) => path.normalize("NFC").toLowerCase()));
  const published = new Set([...existing.published].map((path) => path.normalize("NFC").toLowerCase()));
  const seenQueue = new Set<string>();
  const resolved: ResolvedUploadEntry[] = entries.map((entry) => {
    const normalizedPath = normalizeUploadPath(entry.path);
    if (!normalizedPath) {
      return { ...entry, normalizedPath, duplicate: null, finalPath: null, save: false, blocked: entry.include ? "invalid-path" : null };
    }
    const lower = normalizedPath.toLowerCase();
    const inQueue = entry.include && seenQueue.has(lower);
    const duplicate = duplicateKind(inQueue, staged.has(lower), published.has(lower));
    const active = entry.include && !(duplicate && entry.decision === "skip");
    if (active) seenQueue.add(lower);
    if (!entry.include) {
      return { ...entry, normalizedPath, duplicate, finalPath: normalizedPath, save: false, blocked: null };
    }
    if (duplicate && !entry.decision) {
      return { ...entry, normalizedPath, duplicate, finalPath: normalizedPath, save: false, blocked: "duplicate-undecided" };
    }
    if (duplicate && entry.decision === "skip") {
      return { ...entry, normalizedPath, duplicate, finalPath: normalizedPath, save: false, blocked: null };
    }
    return { ...entry, normalizedPath, duplicate, finalPath: normalizedPath, save: true, blocked: null };
  });

  // A queue "replace" means the later file is the keeper; earlier rows with
  // the same path must not race it to the same key. Only earlier rows are
  // disabled, so with several replaces the last one wins, and a disabled
  // row's own undecided-duplicate block does not hold the whole save hostage.
  resolved.forEach((entry, index) => {
    if (!entry.save || !entry.duplicate?.startsWith("queue") || entry.decision !== "replace" || !entry.normalizedPath) return;
    for (let i = 0; i < index; i += 1) {
      const earlier = resolved[i];
      if (
        earlier.normalizedPath?.toLowerCase() === entry.normalizedPath.toLowerCase() &&
        earlier.decision !== "keep-both"
      ) {
        earlier.save = false;
        earlier.blocked = null;
      }
    }
  });

  const taken = new Set<string>([...staged, ...published]);
  for (const entry of resolved) {
    if (entry.save && entry.normalizedPath && !(entry.duplicate && entry.decision === "keep-both")) {
      taken.add(entry.normalizedPath.toLowerCase());
    }
  }
  for (const entry of resolved) {
    if (!entry.save || !entry.normalizedPath || !entry.duplicate || entry.decision !== "keep-both") continue;
    entry.finalPath = keepBothPath(entry.normalizedPath, taken);
    taken.add(entry.finalPath.toLowerCase());
  }

  const finalSeen = new Set<string>();
  for (const entry of resolved) {
    if (!entry.save || !entry.finalPath) continue;
    const lower = entry.finalPath.toLowerCase();
    // Exact collision, or a file/folder collision inside the queue itself
    // (`cardio` beside `cardio/heart.json`): both would create a shadow
    // node the manifest tree has to reconcile arbitrarily.
    const parts = lower.split("/");
    const ancestorCollision = parts.some((_, i) => i > 0 && finalSeen.has(parts.slice(0, i).join("/")));
    const descendantCollision = [...finalSeen].some((seen) => seen.startsWith(`${lower}/`));
    if (finalSeen.has(lower) || ancestorCollision || descendantCollision) {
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
