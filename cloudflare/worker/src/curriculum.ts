/**
 * Curriculum — dedicated R2 document.
 *
 * The teaching plan (folder → lecture tree, notes, study links) used to live
 * inside `_osler.config.json`'s `curriculum` section, wedged into the same
 * envelope the whole site config writes through. It is its own artifact with
 * its own edit cadence, so it now gets its own R2 file: writes never touch
 * site identity, engines, or themes; the config envelope stops carrying it
 * (config PUT forwards a `curriculum` section here, single-writer) and public
 * consumers read it standalone from GET /v1/curriculum. `/v1/config` overlays
 * the seed-or-live doc over itself so clients that only ever load config
 * (loadConfig, the tracker's picker) keep a stable payload shape.
 *
 * Doc shape: `{ schemaVersion, tracks, tree, courses, updatedAt, updatedBy }`
 * — `courses` is the app's legacy flat mirror, derived on every write. A
 * missing doc falls back to the config's embedded `curriculum` (fresh or
 * pre-migration instances), and an empty instance gets zeros — never an
 * error, so the picker just renders an empty plan.
 */

import { coalesceScoped, memoScopeId } from "./caching";
import { isCalendarDate } from "./core";

export const CURRICULUM_KEY = "_osler.curriculum.json";
export const CONFIG_KEY = "_osler.config.json";

export interface CurriculumDoc {
  schemaVersion: 1;
  tracks: Array<Record<string, unknown>>;
  tree: Array<Record<string, unknown>>;
  courses: Array<Record<string, unknown>>;
  updatedAt: number | null;
  updatedBy: string | null;
}

export interface MinimalEnv {
  CONTENT?: R2Bucket;
  /** Request scope, when bound: the doc lives under the cohort/semester
   *  prefix, so the memo is keyed by scope, not by bucket identity (the
   *  scoped bucket is a fresh Proxy per request). */
  COHORT?: string;
  SEMESTER?: string | null;
}

export const EMPTY_CURRICULUM: CurriculumDoc = {
  schemaVersion: 1,
  tracks: [],
  tree: [],
  courses: [],
  updatedAt: null,
  updatedBy: null,
};

/** Derive the legacy flat `courses` mirror from a curriculum tree — one
 *  course per root folder, holding every descendant lecture in document
 *  order (the same rule the app's coursesFromTree applies on save). */
export function deriveCourses(tree: unknown[]): Array<Record<string, unknown>> {
  const flat = (nodes: unknown[]): unknown[] => {
    const out: unknown[] = [];
    for (const n of nodes) {
      if (n && typeof n === "object" && !Array.isArray(n)) {
        const node = n as Record<string, unknown>;
        if (node.type === "folder") out.push(...flat(Array.isArray(node.children) ? node.children : []));
        else if (node.type === "lecture") out.push(node);
      }
    }
    return out;
  };
  return tree
    .filter((n): n is Record<string, unknown> => !!n && typeof n === "object" && !Array.isArray(n) && (n as Record<string, unknown>).type === "folder")
    .map((root) => ({
      id: String(root.id),
      name: String(root.name),
      lectures: flat(Array.isArray(root.children) ? root.children : []),
    }));
}

/**
 * Structural validation for a curriculum tree, normalized to the MCP
 * curriculum_write guards (which the app's editor respects on load):
 * object nodes, string ids ≤80 unique, folder names required, lecture date
 * YYYY-MM-DD, ≤80-char subjects, link kinds known, external links need a
 * url. Depth counts node generations from the root array — folder levels
 * may nest six deep (the sixth carries lectures only), ≤500 nodes per level.
 * Returns lecture count.
 */
export function validateCurriculumTree(tree: unknown[]): number {
  const seenIds = new Set<string>();
  let lectures = 0;
  const LINK_KINDS = new Set(["qbank", "flashcard", "osce", "video", "library", "external"]);
  const walk = (nodes: unknown[], depth: number): void => {
    if (depth > 5) throw new Error("curriculum tree is too deep (max 6 folder levels)");
    if (nodes.length > 500) throw new Error("curriculum tree is too large (max 500 nodes per level)");
    for (const n of nodes) {
      if (!n || typeof n !== "object" || Array.isArray(n)) throw new Error("Every curriculum node must be an object");
      const node = n as Record<string, unknown>;
      if (typeof node.id !== "string" || !node.id.trim() || node.id.length > 80) throw new Error("Every node needs an id string (≤80 chars)");
      if (seenIds.has(node.id)) throw new Error(`Duplicate curriculum id: ${node.id}`);
      seenIds.add(node.id);
      if (node.type === "folder") {
        if (typeof node.name !== "string" || !node.name.trim()) throw new Error(`Folder ${node.id} needs a name`);
        // Absent defaults to empty; a present non-array is data the
        // write would silently empty, so it is refused instead.
        if (node.children !== undefined && !Array.isArray(node.children)) {
          throw new Error(`Folder ${node.id}: children must be an array`);
        }
        walk(Array.isArray(node.children) ? node.children : (node.children = []), depth + 1);
      } else if (node.type === "lecture") {
        if (typeof node.name !== "string" || !node.name.trim()) throw new Error(`Lecture ${node.id} needs a name`);
        if (node.date != null && !isCalendarDate(node.date)) throw new Error(`Lecture ${node.id}: date must be YYYY-MM-DD`);
        if (node.subject != null && (typeof node.subject !== "string" || node.subject.length > 80)) throw new Error(`Lecture ${node.id}: subject must be a short string`);
        if (Array.isArray(node.links)) {
          for (const l of node.links) {
            if (!l || typeof l !== "object" || !LINK_KINDS.has(String((l as Record<string, unknown>).kind))) {
              throw new Error(`Lecture ${node.id}: each link needs kind one of ${[...LINK_KINDS].join("|")}`);
            }
            const link = l as Record<string, unknown>;
            // http(s) only, the same rule the client normalizer and the
            // tracker apply: a stored javascript:/data: href is a click
            // away from running in a reader's session, and the server is
            // the one writer every consumer trusts.
            if (link.kind === "external" && (typeof link.url !== "string" || link.url.length > 2048 || !/^https?:\/\/\S+$/.test(link.url))) {
              throw new Error(`Lecture ${node.id}: external links need an http(s) url`);
            }
            // The client drops non-external links without a uid, so accepting
            // them here would silently lose the link on import.
            if (link.kind !== "external" && (typeof link.uid !== "string" || !link.uid.trim())) throw new Error(`Lecture ${node.id}: ${String(link.kind)} links need a uid`);
          }
        } else if (node.links !== undefined) {
          throw new Error(`Lecture ${node.id}: links must be an array`);
        } else node.links = [];
        if (node.todos !== undefined && !Array.isArray(node.todos)) {
          throw new Error(`Lecture ${node.id}: todos must be an array`);
        }
        if (!Array.isArray(node.todos)) node.todos = [];
        lectures++;
      } else {
        throw new Error(`Node ${String(node.id)}: type must be "folder" or "lecture"`);
      }
    }
  };
  walk(tree, 0);
  return lectures;
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Reverse of deriveCourses: rebuild a folder/lecture tree from the legacy
 *  flat courses mirror. Needed for instances seeded before the R2 tree existed
 *  — without it both MCP and the tracker see an empty curriculum. */
export function coursesToTree(courses: unknown[]): Array<Record<string, unknown>> {
  return courses.flatMap((c) => {
    if (!isRecord(c)) return [];
    const lectures = Array.isArray(c.lectures) ? c.lectures : [];
    return [{
      id: String(c.id ?? `course-${c.name ?? "course"}`),
      name: String(c.name ?? "Course"),
      type: "folder",
      children: lectures.filter(isRecord).map((l) => ({ ...l, type: "lecture" })),
    }];
  });
}

const CURRICULUM_TTL_MS = 60_000;
/** Per-scope memo. Keyed by memoScopeId: cohort/semester for scoped
 *  requests (whose bucket Proxy identity changes every request, so the old
 *  bucket-identity check never hit there), bucket identity otherwise. */
const curriculumCache = new Map<string, { doc: CurriculumDoc; expires: number }>();
/** Bumped on write so a read that started before it cannot repopulate the
 *  memo with the pre-write doc, and post-write readers do not join it. */
let curriculumGeneration = 0;

/** Normalize loose shapes into a doc — array coercion + courses derivation
 *  when the stored mirror is missing (config seeds carry only a tree). */
function normalizeDoc(raw: unknown, updatedAt: number | null, updatedBy: string | null): CurriculumDoc {
  const cur = (isRecord(raw) ? (raw as Record<string, unknown>).curriculum ?? raw : {}) as Record<string, unknown>;
  const storedCourses = Array.isArray(cur.courses) ? cur.courses : null;
  const storedTree = Array.isArray(cur.tree) ? (cur.tree as Array<Record<string, unknown>>) : [];
  // An empty tree on a courses-only seed is NOT an empty curriculum.
  const tree = storedTree.length > 0
    ? storedTree
    : (storedCourses && storedCourses.length > 0 ? coursesToTree(storedCourses) : []);
  const tracks = Array.isArray(cur.tracks) ? cur.tracks : [];
  return {
    schemaVersion: 1,
    tracks, 
    tree,
    courses: storedCourses && storedCourses.length > 0 ? storedCourses : deriveCourses(tree),
    updatedAt,
    updatedBy,
  };
}

/** Read the dedicated doc, falling back to the config's embedded curriculum
 *  (seed for fresh/pre-migration instances) and finally to an empty plan. */
export async function readCurriculumDoc(env: MinimalEnv): Promise<CurriculumDoc> {
  // Four callers (MCP read, admin GET, /v1/config on every app boot, public
  // GET) used to each hit R2. One short-lived per-isolate cache removes that
  // repeated read without introducing cross-isolate staleness beyond 60s,
  // and coalescing removes the cold-isolate burst: concurrent readers share
  // the one in-flight R2 read instead of each starting their own.
  const scope = memoScopeId(env);
  const hit = curriculumCache.get(scope);
  if (hit && Date.now() < hit.expires) return hit.doc;
  const generation = curriculumGeneration;
  return coalesceScoped(env, `curriculum|g${generation}`, async () => {
    const filled = curriculumCache.get(scope);
    if (filled && Date.now() < filled.expires) return filled.doc;
    const doc = await readCurriculumDocUncached(env);
    if (generation === curriculumGeneration) {
      if (curriculumCache.size > 64) curriculumCache.clear();
      curriculumCache.set(scope, { doc, expires: Date.now() + CURRICULUM_TTL_MS });
    }
    return doc;
  });
}

async function readCurriculumDocUncached(env: MinimalEnv): Promise<CurriculumDoc> {
  const own = await env.CONTENT?.get(CURRICULUM_KEY);
  if (own) {
    try {
      const raw = JSON.parse(await own.text()) as Record<string, unknown>;
      return normalizeDoc(raw, typeof raw?.updatedAt === "number" ? raw.updatedAt : null, typeof raw?.updatedBy === "string" ? raw.updatedBy : null);
    } catch {
      // Corrupt dedicated doc: fall through to the config seed.
    }
  }
  const cfg = await env.CONTENT?.get(CONFIG_KEY);
  if (cfg) {
    try {
      return normalizeDoc(JSON.parse(await cfg.text()), null, null);
    } catch { /* no usable seed */ }
  }
  return { ...EMPTY_CURRICULUM };
}

/** Validate + stamp + persist. Never touches `_osler.config.json` — the
 *  config envelope manages its own sections; the curriculum doc owns itself.
 *  Throws an Error with a user-safe message on invalid input. 
 *  Cap: 1.5 MB serialized — lecture plans are small; a wild write cannot 
 *  bloat the key. */
export async function writeCurriculumDoc(env: MinimalEnv, curriculum: unknown, updatedBy: string | null): Promise<CurriculumDoc> {
  if (!env.CONTENT) throw new Error("Content storage not configured");
  const payload = (isRecord(curriculum) ? curriculum : {}) as Record<string, unknown>;
  if (payload.tree === undefined) throw new Error("curriculum.tree is required");
  if (!Array.isArray(payload.tree)) throw new Error("curriculum.tree must be an array");
  validateCurriculumTree(payload.tree as unknown[]);
  const doc = normalizeDoc(payload, Date.now(), updatedBy);
  const serialized = JSON.stringify(doc, null, 2);
  if (serialized.length > 1_500_000) throw new Error("curriculum too large — keep it under 1.5 MB serialized");
  await env.CONTENT.put(CURRICULUM_KEY, serialized, { httpMetadata: { contentType: "application/json" } });
  // The next read (MCP or config overlay) must see the new document, not the
  // cached copy from before this write.
  curriculumGeneration += 1;
  curriculumCache.set(memoScopeId(env), { doc, expires: Date.now() + CURRICULUM_TTL_MS });
  return doc;
}

/** Folder/lecture totals for a validated tree (the response shape both the
 *  admin PUT and the MCP write echo). */
export function countTreeNodes(tree: unknown[]): { lectures: number; folders: number } {
  let lectures = 0;
  let folders = 0;
  const walk = (nodes: unknown[]): void => {
    for (const n of nodes) {
      if (!isRecord(n)) continue;
      const node = n as Record<string, unknown>;
      if (node.type === "folder") {
        folders++;
        walk(Array.isArray(node.children) ? node.children : []);
      } else if (node.type === "lecture") lectures++;
    }
  };
  walk(tree);
  return { lectures, folders };
}
