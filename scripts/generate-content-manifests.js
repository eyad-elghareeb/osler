/**
 * Osler content manifest generator.
 *
 * Walks public/osler-content/ category folders (flashcard, qbank, osce, library)
 * and generates a manifest.json in each category root describing the full
 * folder hierarchy. Each manifest is a recursive tree of ContentTreeNode objects.
 *
 * Usage: node scripts/generate-content-manifests.js
 *
 * Folder → EngineType mapping:
 *   flashcard/ → "flashcard"
 *   osce/      → "osce"
 *   library/   → "library"
 *   pdf/       → "library" (the PDF shelf: own category, library-typed files)
 *   qbank/     → auto-detected from data file keys
 */

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(`generate-content-manifests — rebuild manifest.json per content category.
Usage: node scripts/generate-content-manifests.js
       osler content manifests [--live] [--json]   (dry-run plan without --live)
Writes into public/osler-content/. Exit 0/1.`);
  process.exit(0);
}
const fs = require("fs");
const path = require("path");

const CONTENT_DIR = path.resolve(__dirname, "..", "public", "osler-content");
const CONFIG_PATH = path.resolve(__dirname, "..", "public", "osler.config.json");
const MANIFEST_NAME = "manifest.json";
/** Question-reference index written next to each manifest (see collectQuestionRefs). */
const QID_INDEX_NAME = "qid-index.json";
/**
 * An optional per-folder weight, and nothing else.
 *
 * The content tree has no folder objects - a node's title is its directory
 * name - so a folder-level review weight needs a file to live in, and this is
 * it: one key, `reviewWeight`, beside the packs it governs. It travels with
 * the content and survives a pack moving within its folder, which is what the
 * instance config could not promise. A missing file is not an error: every
 * folder that has never had a weight keeps working exactly as it did.
 *
 * Deliberately one key. A second thing that wants to live here is a separate
 * decision, not an addition.
 */
const FOLDER_META_NAME = "folder.json";

/** Read a folder's own weight, or 0 when there is no folder.json / no weight. */
function readFolderWeight(dirPath) {
  try {
    const file = path.join(dirPath, FOLDER_META_NAME);
    if (!fs.existsSync(file)) return 0;
    const data = JSON.parse(fs.readFileSync(file, "utf-8"));
    const value = data && typeof data === "object" ? data.reviewWeight : undefined;
    if (typeof value !== "number" || !Number.isFinite(value)) return 0;
    return Math.min(100, Math.max(0, Math.round(value)));
  } catch {
    return 0;
  }
}

/**
 * Manual display order, keyed by `<category>/<relative path>` — the same map
 * the worker reads from `_osler.config.json` on cloud instances, kept here in
 * the public config so a self-hosted build honours admin reordering too.
 * Order is attached to each manifest node and applied at every sort site; a
 * node with no entry keeps its alphabetical position and sorts after nodes
 * that were explicitly ordered.
 */
function loadContentOrder() {
  try {
    const map = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8"))?.contentOrder;
    if (!map || typeof map !== "object" || Array.isArray(map)) return {};
    return Object.fromEntries(
      Object.entries(map).filter(([, rank]) => typeof rank === "number" && Number.isFinite(rank)),
    );
  } catch {
    return {};
  }
}
const CONTENT_ORDER = loadContentOrder();

/**
 * Curated folder icons, keyed the same way as the order map. The Worker stamps
 * the same names from the cloud config; keeping the reader here means a
 * self-hosted build (which has no Worker manifest pass) still shows the icons
 * an admin assigned. Unknown names are dropped rather than trusted — the app
 * would render nothing for them, and a typo should not survive a build.
 */
function loadFolderIcons() {
  try {
    const map = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8"))?.folderIcons;
    if (!map || typeof map !== "object" || Array.isArray(map)) return {};
    return Object.fromEntries(
      Object.entries(map).filter(([key, name]) => key.length <= 200 && typeof name === "string" && /^[a-z0-9-]{1,40}$/.test(name)),
    );
  } catch {
    return {};
  }
}
const FOLDER_ICONS = loadFolderIcons();

function iconFor(category, folderPath) {
  const rel = String(folderPath || "").replace(/^\/+|\/+$/g, "");
  return FOLDER_ICONS[rel ? `${category}/${rel}` : category];
}

function orderFor(category, folderPath) {
  const rel = String(folderPath || "").replace(/^\/+|\/+$/g, "");
  // The category root is `<category>` (no trailing slash) — the key the admin
  // writer and the worker use too.
  return CONTENT_ORDER[rel ? `${category}/${rel}` : category];
}

/** Sibling comparator: manual rank first, alphabetical as the tie-breaker. */
function compareByOrder(a, b) {
  // A root-level pack represents the category itself — always first.
  const aRoot = !a.path || a.path === "/";
  const bRoot = !b.path || b.path === "/";
  if (aRoot !== bRoot) return aRoot ? -1 : 1;
  const ao = a.order;
  const bo = b.order;
  if (typeof ao === "number" && typeof bo === "number" && ao !== bo) return ao - bo;
  if (typeof ao === "number" && typeof bo !== "number") return -1;
  if (typeof ao !== "number" && typeof bo === "number") return 1;
  return a.title.localeCompare(b.title);
}

// Folders that hold binary assets (images, audio, uploaded video) next to a
// pack's JSON. They contain no content data files and must not be scanned as
// content nodes. `media/` holds admin-uploaded video files (see the `r2`
// video source type); its entries are rolled into the parent pack's `images`
// list with their `media/` prefix so precache URLs resolve correctly.
const ASSET_FOLDERS = new Set(["images", "assets", "media"]);

/**
 * Display names that must not be derived from the folder name.
 *
 * A node's title IS its folder name — that is the content convention — but a
 * folder can be misspelled (`qbank/Opthalmo`, missing the `h`). Correcting it
 * in storage would move every key, change every uid, and reset each student's
 * saved sessions, SM-2 state and bookmarks, which are keyed by path/uid. So the
 * spelling is corrected in the DISPLAY name and the path is left alone.
 *
 * Keyed by category + category-relative folder path, with no trailing slash.
 * MUST stay identical to `CONTENT_TITLE_OVERRIDES` in
 * `cloudflare/worker/src/r2-keys.ts`, which is the table the live instance's
 * manifest regeneration reads — if these two drift, a regenerated manifest
 * reverts the correction on one deployment path and not the other. Removing an
 * entry is a 3-step recipe and must happen AFTER the folder itself is fixed:
 * see `docs/rclone-direct-upload.md` § "Removing an override when it is no
 * longer needed".
 */
const CONTENT_TITLE_OVERRIDES = {
  // ── Instance-specific overrides ──────────────────────────────────────────
  // Entries here are DATA for one live instance, not behaviour for the product,
  // and each one is commented out in `osler` so a self-hosted or template
  // instance never carries a folder name it does not have. Add yours on the
  // instance and comment it out here.
  //
  // "qbank/Opthalmo": "Ophthalmology", // osler-mu61 only — folder is misspelled in storage
};

/** Title for a folder node: the override for this folder, else its title-cased name. */
function folderNodeTitle(category, folderPath, fallback) {
  return CONTENT_TITLE_OVERRIDES[`${category}/${folderPath.replace(/^\/+|\/+$/g, "")}`] || fallback;
}

/** The folder-name → title rule, used everywhere a node title is derived. */
function titleFromDirName(dirName) {
  return dirName.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

// Direct folder name → type mapping
const FOLDER_TYPE_MAP = {
  flashcard: "flashcard",
  osce: "osce",
  library: "library",
  // The PDF shelf: its own storage category, so its folder structure is
  // independent of the Library's, but every file in it is a library document.
  pdf: "library",
  videos: "video",
};

// Data key → EngineType inference for qbank
const DATA_TYPE_KEYS = [
  { key: "stations", type: "osce" },
  { key: "passages", type: "bank" },
  { key: "prompts", type: "written" },
  { key: "questions", type: "quiz" },
  { key: "emqs", type: "quiz" },
  { key: "cards", type: "flashcard" },
  { key: "videos", type: "video" },
];

/**
 * Read the engine type from a data JSON file.
 * First checks for an explicit `type` field at the top level.
 * Falls back to inferring from data keys (questions → quiz, etc.).
 * A file holding both MCQ keys (questions/passages) and written `prompts`
 * is a `mixed` pack (MCQ + written).
 */
function inferTypeFromData(filePath) {
  try {
    const raw = fs.readFileSync(filePath, "utf-8");
    const data = JSON.parse(raw);
    // Explicit type field takes priority
    if (data.type && typeof data.type === "string") return data.type;
    // Mixed pack: MCQ content (questions, passages, or EMQ sets) alongside written prompts
    const hasMcq =
      (Array.isArray(data.questions) && data.questions.length > 0) ||
      (Array.isArray(data.passages) && data.passages.length > 0) ||
      (Array.isArray(data.emqs) && data.emqs.length > 0);
    const hasWritten = Array.isArray(data.prompts) && data.prompts.length > 0;
    if (hasMcq && hasWritten) return "mixed";
    // Fallback: infer from data keys
    for (const { key, type } of DATA_TYPE_KEYS) {
      if (Array.isArray(data[key]) && data[key].length > 0) return type;
    }
  } catch {
    // ignore parse errors
  }
  return null;
}

/**
 * Read display and study metadata from a pack's JSON files. Keeping this in
 * the manifest lets pack browsers render complete cards before the pack body
 * is requested for a study session.
 *
 * For OSCE packs we also collect a per-station summary (id, title, specialty,
 * difficulty, type, time) and derive tags/description from station fields, so
 * the OSCE lobby can render full pack cards from the manifest alone — without
 * fetching the heavy stations.json (patient profiles, rubrics, hidden info).
 */
function getPackMetadata(dirPath, fileNames) {
  const metadata = {
    questionCount: 0,
    itemCount: 0,
    // The pack's authored title. Spread after the folder-derived node title
    // at every leaf, so an Arabic pack titled in Arabic stops displaying
    // its English folder name ("Arabic Clinical Quiz") in search and pack
    // browsers. Branch folders have no meta and keep the folder title.
    // Mirrors mergeFileMetas in the Worker, which spreads the same way.
    title: undefined,
    description: undefined,
    lang: undefined,
    /** Admin review weight for this pack, 0-100. Read from the data file's own
     *  top level (or its `meta` block) so it travels WITH the content; the
     *  client reads it off the manifest node, which is the only surface that
     *  reaches every question without a second fetch. Highest wins when a pack
     *  ships several data files. */
    reviewWeight: 0,
    tags: new Set(),
    stationSummary: [],
    stationSpecialties: new Set(),
    stationDifficulties: new Set(),
    stationTypes: new Set(),
    stationTimeMax: 0,
  };

  for (const fileName of fileNames.filter((name) => name.endsWith(".json") && name !== FOLDER_META_NAME)) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(dirPath, fileName), "utf-8"));
      const meta = data.meta && typeof data.meta === "object" ? data.meta : {};
      if (!metadata.title && typeof meta.title === "string" && meta.title.trim()) metadata.title = meta.title.trim().slice(0, 200);
      if (!metadata.description && typeof meta.description === "string") metadata.description = meta.description;
      if (!metadata.lang && (meta.lang === "en" || meta.lang === "ar")) metadata.lang = meta.lang;
      const weight = typeof data.reviewWeight === "number" ? data.reviewWeight : meta.reviewWeight;
      if (typeof weight === "number" && Number.isFinite(weight) && weight > metadata.reviewWeight) {
        metadata.reviewWeight = weight;
      }

      for (const { key } of DATA_TYPE_KEYS) {
        const entries = Array.isArray(data[key]) ? data[key] : [];
        metadata.itemCount += entries.length;
        if (key === "passages") {
          metadata.questionCount += entries.reduce(
            (count, passage) => count + (Array.isArray(passage?.questions) ? passage.questions.length : 1),
            0,
          );
        } else if (key === "emqs") {
          // Each EMQ set scores one point per stem, so stems drive the
          // question count while the set itself is the browsable item.
          // (Set-level tags are collected by the generic loop below.)
          metadata.questionCount += entries.reduce(
            (count, set) => count + (Array.isArray(set?.stems) ? set.stems.length : 0),
            0,
          );
          for (const set of entries) {
            for (const stem of Array.isArray(set?.stems) ? set.stems : []) {
              if (!Array.isArray(stem?.tags)) continue;
              for (const tag of stem.tags) {
                if (typeof tag === "string" && tag.trim()) metadata.tags.add(tag.trim());
              }
            }
          }
        } else {
          metadata.questionCount += entries.length;
        }
        for (const entry of entries) {
          if (!Array.isArray(entry?.tags)) continue;
          for (const tag of entry.tags) {
            if (typeof tag === "string" && tag.trim()) metadata.tags.add(tag.trim());
          }
        }

        // OSCE station summary — capture enough to render pack cards & a
        // station picker without loading the full stations.json. We strip
        // patient.hiddenProfile/rubric/questions which are session-only.
        if (key === "stations") {
          for (const station of entries) {
            if (!station || typeof station !== "object") continue;
            const id = typeof station.id === "string" ? station.id : undefined;
            const title = typeof station.title === "string" ? station.title : undefined;
            const specialty = typeof station.specialty === "string" ? station.specialty : undefined;
            const difficulty = typeof station.difficulty === "string" ? station.difficulty : undefined;
            const type = typeof station.type === "string" ? station.type : undefined;
            const time = typeof station.time === "number" ? station.time : undefined;
            if (specialty) metadata.stationSpecialties.add(specialty);
            if (difficulty) metadata.stationDifficulties.add(difficulty);
            if (type) metadata.stationTypes.add(type);
            if (typeof time === "number" && time > metadata.stationTimeMax) metadata.stationTimeMax = time;
            metadata.stationSummary.push({ id, title, specialty, difficulty, type, time });
          }
        }
      }
    } catch {
      // A malformed optional data file should not prevent other packs from publishing.
    }
  }

  // Non-JSON library resources are individual readable entries. Their file
  // names are already listed on the node, so count them without fetching any
  // content at runtime.
  metadata.itemCount += fileNames.filter((name) => !name.endsWith(".json")).length;

  // For OSCE packs with no explicit description, derive one from the station
  // specialties so the lobby card has useful context.
  if (!metadata.description && metadata.stationSummary.length > 0) {
    const specialties = Array.from(metadata.stationSpecialties).sort();
    if (specialties.length > 0) {
      metadata.description = `${metadata.stationSummary.length} station${metadata.stationSummary.length === 1 ? "" : "s"} · ${specialties.join(", ")}`;
    }
  }

  // OSCE packs don't carry entry.tags today — derive tag chips from
  // specialty/difficulty so the lobby card can show filters without loading
  // the pack body. Skip generic difficulties ("Easy/Medium/Hard") to keep
  // chips clinically meaningful, but always include specialties.
  if (metadata.stationSummary.length > 0) {
    for (const specialty of metadata.stationSpecialties) {
      if (typeof specialty === "string" && specialty.trim()) metadata.tags.add(specialty.trim());
    }
    for (const type of metadata.stationTypes) {
      if (typeof type === "string" && type.trim()) metadata.tags.add(type.trim());
    }
  }

  const result = {
    questionCount: metadata.questionCount,
    itemCount: metadata.itemCount,
    // Only a real weight ships: an absent field is what "this file is not exam
    // material" looks like on the node, and the review gate counts them.
    ...(metadata.reviewWeight > 0 ? { reviewWeight: metadata.reviewWeight } : {}),
    ...(metadata.title ? { title: metadata.title } : {}),
    ...(metadata.description ? { description: metadata.description } : {}),
    ...(metadata.lang ? { lang: metadata.lang } : {}),
    ...(metadata.tags.size > 0 ? { tags: Array.from(metadata.tags).sort() } : {}),
  };

  // Only attach station summary for actual OSCE packs (avoids bloating
  // quiz/bank/library manifests).
  if (metadata.stationSummary.length > 0) {
    result.stationSummary = metadata.stationSummary;
    result.stationSpecialties = Array.from(metadata.stationSpecialties).sort();
    result.stationDifficulties = Array.from(metadata.stationDifficulties).sort();
    result.stationTypes = Array.from(metadata.stationTypes).sort();
    if (metadata.stationTimeMax > 0) result.stationTimeMax = metadata.stationTimeMax;
  }

  return result;
}

function summarizeChildren(children) {
  // Roll up child metadata into a branch summary. For OSCE we also aggregate
  // station-level info so a parent folder (e.g. "Cardiology" with multiple
  // OSCE sub-packs) can render a card without descending into its children.
  const summary = {
    questionCount: 0,
    itemCount: 0,
    packCount: 0,
    stationSummary: [],
    stationSpecialties: new Set(),
    stationDifficulties: new Set(),
    stationTypes: new Set(),
    stationTimeMax: 0,
  };
  for (const child of children) {
    summary.questionCount += child.questionCount ?? 0;
    summary.itemCount += child.itemCount ?? 0;
    summary.packCount += child.packCount ?? 0;
    if (Array.isArray(child.stationSummary)) {
      for (const s of child.stationSummary) summary.stationSummary.push(s);
    }
    for (const sp of child.stationSpecialties ?? []) summary.stationSpecialties.add(sp);
    for (const d of child.stationDifficulties ?? []) summary.stationDifficulties.add(d);
    for (const tp of child.stationTypes ?? []) summary.stationTypes.add(tp);
    if (typeof child.stationTimeMax === "number" && child.stationTimeMax > summary.stationTimeMax) {
      summary.stationTimeMax = child.stationTimeMax;
    }
  }
  const out = {
    questionCount: summary.questionCount,
    itemCount: summary.itemCount,
    packCount: summary.packCount,
  };
  if (summary.stationSummary.length > 0) {
    out.stationSummary = summary.stationSummary;
    out.stationSpecialties = Array.from(summary.stationSpecialties).sort();
    out.stationDifficulties = Array.from(summary.stationDifficulties).sort();
    out.stationTypes = Array.from(summary.stationTypes).sort();
    if (summary.stationTimeMax > 0) out.stationTimeMax = summary.stationTimeMax;
  }
  return out;
}

/**
 * Infer engine type from a folder by reading its .json data files.
 */
function inferTypeFromFolder(dirPath) {
  if (!fs.existsSync(dirPath)) return null;
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith(".json") && entry.name !== MANIFEST_NAME && entry.name !== QID_INDEX_NAME && entry.name !== FOLDER_META_NAME) {
      const type = inferTypeFromData(path.join(dirPath, entry.name));
      if (type) return type;
    }
  }
  return null;
}

/**
 * Sanitize a folder name to create a URL-safe path segment.
 */
function sanitize(name) {
  if (typeof name !== "string") return "";
  return name.replace(/[\s]+/g, "-").replace(/[^a-zA-Z0-9_-]/g, "").toLowerCase() || name;
}

/**
 * Build a uid from the category type and the relative path segments.
 */
function buildUid(type, segments) {
  const parts = [type, ...(Array.isArray(segments) ? segments : [segments]).map(sanitize)].filter(Boolean);
  return parts.join("-");
}

/**
 * Get list of data JSON filenames in a directory (excluding manifest and
 * article sidecar meta files).
 */
function getDataFileNames(dirPath) {
  if (!fs.existsSync(dirPath)) return [];
  return fs.readdirSync(dirPath, { withFileTypes: true })
    .filter((e) => e.isFile() && (e.name.endsWith(".json") || e.name.endsWith(".md") || e.name.endsWith(".pdf") || e.name.endsWith(".html") || e.name.endsWith(".epub")) && e.name !== MANIFEST_NAME && e.name !== QID_INDEX_NAME && e.name !== FOLDER_META_NAME)
    .map((e) => e.name)
    .filter((name) => !isArticleMetaFile(name))
    .sort();
}

/** Sidecar metadata for library articles (`<article>.meta.json`) — never a
 *  content data file; the client merges it over frontmatter at load time. */
function isArticleMetaFile(name) {
  return /\.meta\.json$/i.test(name);
}

/**
 * Get list of binary asset filenames in a directory's `images` subfolder
 * (e.g. png/jpg/svg/gif/webp) plus uploaded video/audio files in its
 * `media/` subfolder. Returned relative to the pack folder (`images/x.png`,
 * `media/lecture.mp4`) so the client can build precache URLs as
 * `<base>/<entry>` — mirroring the worker's manifest regen, which rolls
 * `media/` entries up with their prefix.
 */
function getImageFileNames(dirPath) {
  const out = [];
  const imagesDir = path.join(dirPath, "images");
  if (fs.existsSync(imagesDir) && fs.statSync(imagesDir).isDirectory()) {
    for (const e of fs.readdirSync(imagesDir, { withFileTypes: true })) {
      // Extension set mirrors the worker regen (index.ts) so local and R2
      // manifests list the same entries for the same folder.
      if (e.isFile() && /\.(png|jpe?g|svg|gif|webp|avif|bmp|mp3|m4a|mp4|webm|m4v|mov)$/i.test(e.name)) out.push(e.name);
    }
  }
  const mediaDir = path.join(dirPath, "media");
  if (fs.existsSync(mediaDir) && fs.statSync(mediaDir).isDirectory()) {
    for (const e of fs.readdirSync(mediaDir, { withFileTypes: true })) {
      if (e.isFile() && /\.(mp3|m4a|mp4|webm|m4v|mov|m3u8)$/i.test(e.name)) out.push(`media/${e.name}`);
    }
  }
  return out.sort();
}

/**
 * Recursively scan a directory and build content tree nodes.
 */
function scanDirectory(dirPath, relativePath, parentType, category = "", inheritedWeight = 0) {
  if (!fs.existsSync(dirPath)) return [];

  const relOf = (name) => (relativePath ? `${relativePath}/${name}` : name);
  const entries = fs.readdirSync(dirPath, { withFileTypes: true })
    .filter((e) => !e.name.startsWith(".") && e.name !== MANIFEST_NAME && e.name !== QID_INDEX_NAME)
    .sort((a, b) => {
      // Only directories become ordered nodes here; data files at this level
      // are folded into a single pack/root node, so their order is irrelevant.
      const ao = a.isDirectory() ? orderFor(category, relOf(a.name)) : undefined;
      const bo = b.isDirectory() ? orderFor(category, relOf(b.name)) : undefined;
      if (typeof ao === "number" && typeof bo === "number" && ao !== bo) return ao - bo;
      if (typeof ao === "number" && typeof bo !== "number") return -1;
      if (typeof ao !== "number" && typeof bo === "number") return 1;
      return a.name.localeCompare(b.name);
    });

  const subdirs = entries.filter((e) => e.isDirectory() && !ASSET_FOLDERS.has(e.name));
  const dataFiles = entries.filter(
    (e) => e.isFile() && (e.name.endsWith(".json") || e.name.endsWith(".md") || e.name.endsWith(".pdf") || e.name.endsWith(".html") || e.name.endsWith(".epub")) && !isArticleMetaFile(e.name)
  );

  const nodes = [];

  // Files stored directly in a category root share the root path. Keep them in
  // a root node even when sibling folders exist; otherwise the recursive walk
  // only emits folder children and silently drops root-level articles/books.
  if (!relativePath && dataFiles.length > 0) {
    const type = parentType || inferTypeFromFolder(dirPath) || "quiz";
    const files = dataFiles.map((e) => e.name).sort();
    nodes.push({
      uid: buildUid(type, []),
      title: category,
      type,
      path: "",
      order: orderFor(category, ""),
      icon: iconFor(category, ""),
      files,
      images: getImageFileNames(dirPath),
      items: [],
      packCount: 1,
      ...getPackMetadata(dirPath, files),
    });
  }

  for (const dir of subdirs) {
    const childPath = path.join(dirPath, dir.name);
    const childRelative = relativePath ? `${relativePath}/${dir.name}` : dir.name;

    const childEntries = fs.readdirSync(childPath, { withFileTypes: true })
      .filter((e) => !e.name.startsWith(".") && e.name !== MANIFEST_NAME && e.name !== QID_INDEX_NAME);

    const grandSubdirs = childEntries.filter((e) => e.isDirectory() && !ASSET_FOLDERS.has(e.name));

    if (grandSubdirs.length > 0) {
      // Branch node — has subfolders, recurse
      const folderWeight = readFolderWeight(childPath);
      const children = scanDirectory(childPath, childRelative, parentType, category, folderWeight > 0 ? folderWeight : inheritedWeight);
      // A branch over nothing but image-only orphans is not content either
      // (mirrors pruneEmptyLeafNodes in the worker and the client's prune).
      if (children.length === 0 && getDataFileNames(childPath).length === 0) continue;
      const type = parentType || inferTypeFromFolder(childPath) || "quiz";
      const uid = buildUid(type, childRelative.split("/"));
      nodes.push({
        uid,
        title: folderNodeTitle(category, childRelative, titleFromDirName(dir.name)),
        type,
        path: childRelative + "/",
        order: orderFor(category, childRelative),
        icon: iconFor(category, childRelative),
        files: getDataFileNames(childPath),
        images: getImageFileNames(childPath),
        items: children,
        packCount: countLeaves(children),
        ...summarizeChildren(children),
        // A folder's own weight governs everything inside it; an exam's own
        // number overrides it (see resolveReviewWeight on the client).
        ...(folderWeight > 0 ? { folderWeight } : {}),
      });
    } else {
      // Leaf node — has data files, no subfolders. A folder holding only
      // images/ is an orphan a rename left behind, not a pack: listing it
      // gave students a card that could never load.
      const files = getDataFileNames(childPath);
      if (files.length === 0) continue;
      const type = parentType || inferTypeFromFolder(childPath) || "quiz";
      const uid = buildUid(type, childRelative.split("/"));
      const ownWeight = readFolderWeight(childPath);
      const metadata = getPackMetadata(childPath, files);
      // The exam's own number wins; with none, it inherits the nearest folder
      // that has one. That is the whole rule, applied here rather than in the
      // client, so every reader of the manifest sees one number per pack.
      const effectiveWeight = metadata.reviewWeight > 0 ? metadata.reviewWeight : ownWeight > 0 ? ownWeight : inheritedWeight;
      nodes.push({
        uid,
        title: folderNodeTitle(category, childRelative, titleFromDirName(dir.name)),
        type,
        path: childRelative + "/",
        order: orderFor(category, childRelative),
        icon: iconFor(category, childRelative),
        files,
        images: getImageFileNames(childPath),
        items: [],
        packCount: 1,
        ...metadata,
        ...(effectiveWeight > 0 ? { reviewWeight: effectiveWeight } : {}),
        ...(ownWeight > 0 ? { folderWeight: ownWeight } : {}),
      });
    }
  }

  // If no subdirs but has data files at this level, make this folder a leaf node
  if (subdirs.length === 0 && dataFiles.length > 0 && relativePath) {
    const type = parentType || inferTypeFromFolder(dirPath) || "quiz";
    const uid = buildUid(type, relativePath.split("/"));
    const files = dataFiles.map((e) => e.name).sort();
    return [{
      uid,
      title: folderNodeTitle(category, relativePath, titleFromDirName(path.basename(dirPath))),
      type,
      path: relativePath + "/",
      order: orderFor(category, relativePath),
      icon: iconFor(category, relativePath),
      files,
      images: getImageFileNames(dirPath),
      items: [],
      packCount: 1,
      ...getPackMetadata(dirPath, files),
    }];
  }

  return nodes.sort(compareByOrder);
}

/* ── Question reference index ───────────────────────────────────────── */

/**
 * Scored item ids inside one pack body. Mirrors the pool the QBank builds
 * (`contentToQuestions`): flat questions, written prompts, passage
 * sub-questions and EMQ stems. Passages, EMQ sets and chapters are containers,
 * not questions, so they are not addressable.
 */
function scoredItemsOf(data) {
  const out = [];
  const push = (item) => {
    if (!item || typeof item !== "object") return;
    if (typeof item.id !== "string" || !item.id.trim()) return;
    const qid =
      typeof item.qid === "string" && item.qid.trim()
        ? item.qid.trim()
        : typeof item.qid === "number"
          ? item.qid
          : undefined;
    out.push({ id: item.id, qid });
  };
  if (Array.isArray(data.questions)) data.questions.forEach(push);
  if (Array.isArray(data.prompts)) data.prompts.forEach(push);
  if (Array.isArray(data.passages)) {
    for (const passage of data.passages) {
      if (Array.isArray(passage?.questions)) passage.questions.forEach(push);
    }
  }
  if (Array.isArray(data.emqs)) {
    for (const set of data.emqs) {
      if (Array.isArray(set?.stems)) set.stems.forEach(push);
    }
  }
  return out;
}

/**
 * Build the `<ref> → [pack path, item id]` map for one leaf pack.
 *
 * A question's site-wide ID (`qid`) wins when the content carries one. Until
 * the corpus has IDs, the key is the path-qualified item id — already unique
 * across packs and needing no content change — so the lookup works today and
 * keeps working when the format lands.
 */
function collectQuestionRefs(category, node) {
  const entries = {};
  const packPath = String(node.path || "").replace(/\/+$/, "");
  const dir = path.join(CONTENT_DIR, category, packPath);
  for (const fileName of (node.files || []).filter((name) => name.endsWith(".json"))) {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(path.join(dir, fileName), "utf-8"));
    } catch {
      continue;
    }
    for (const item of scoredItemsOf(data)) {
      // Every key per item is load-bearing. The site-wide number is what a
      // student reads and types; the stored form verbatim (`Q-1042`, any
      // authored ID) is what a paste of the old form names; the
      // path-qualified id is what a reference written before the corpus was
      // numbered still names, and it stays self-describing on its own. The
      // number used to replace the path key, which silently stopped every
      // pre-numbering ref from resolving - two existing flows caught it.
      // Additive, in both directions. Mirrors the Worker's collectQuestionRefs
      // (cloudflare/worker/src/qid-index.ts), including a number stored as a
      // JSON number or in the legacy `Q-1042` form answering to its bare key.
      if (typeof item.qid === "string" && item.qid.trim()) entries[item.qid.trim().toUpperCase()] = [packPath, item.id];
      const bare =
        typeof item.qid === "number" && Number.isSafeInteger(item.qid) && item.qid >= 1 && item.qid <= 9_999_999
          ? String(item.qid)
          : typeof item.qid === "string"
            ? (/^(?:[qQ]\s*[-_ ]?\s*)?([1-9][0-9]{0,6})$/.exec(item.qid.trim())?.[1] ?? null)
            : null;
      if (bare) entries[bare] = [packPath, item.id];
      entries[`${packPath}#${item.id}`.toUpperCase()] = [packPath, item.id];
    }
  }
  return entries;
}

/** Walk every leaf (pack) node in a category tree. */
function forEachLeaf(items, visit) {
  for (const item of items) {
    if (item.items && item.items.length > 0) forEachLeaf(item.items, visit);
    else visit(item);
  }
}

function generate() {
  const categories = fs.readdirSync(CONTENT_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => e.name);

  // Content version stamp — bumped on every generator run so the client can
  // cache-bust manifest requests (mirrors the Worker's content-manifests/
  // version.json on cloud instances). Manifest reads go through
  // /osler-content/content-version.json first, then manifests via ?v=<stamp>.
  const version = `${Date.now()}`;

  for (const category of categories) {
    const categoryPath = path.join(CONTENT_DIR, category);
    const parentType = FOLDER_TYPE_MAP[category] || null; // null = auto-detect per folder

    const items = scanDirectory(categoryPath, "", parentType, category);

    // Derive manifest type: for mixed categories (qbank), use the most common type
    const manifestType = parentType || (items.length > 0 ? getDominantType(items) : "quiz");

    const manifest = {
      type: manifestType,
      items,
      version,
    };

    const manifestPath = path.join(categoryPath, MANIFEST_NAME);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf-8");
    console.log(`✓ Generated ${category}/manifest.json (${countLeaves(items)} leaf items)`);

    // Question reference index — the lookup behind "build a test from IDs".
    // Written beside the manifest so it ships with the content it describes.
    // Keys are sorted so a regeneration only diffs when a question changed.
    const refEntries = {};
    forEachLeaf(items, (leaf) => Object.assign(refEntries, collectQuestionRefs(category, leaf)));
    const refKeys = Object.keys(refEntries).sort();
    if (refKeys.length > 0) {
      const sorted = {};
      for (const key of refKeys) sorted[key] = refEntries[key];
      fs.writeFileSync(
        path.join(categoryPath, QID_INDEX_NAME),
        JSON.stringify({ version: 1, entries: sorted }, null, 2),
        "utf-8",
      );
      console.log(`✓ Generated ${category}/${QID_INDEX_NAME} (${refKeys.length} question refs)`);
    }
  }

  fs.writeFileSync(
    path.join(CONTENT_DIR, "content-version.json"),
    JSON.stringify({ version, updatedAt: Date.now() }, null, 2),
    "utf-8"
  );
  console.log(`✓ content-version.json (v${version})`);

  console.log("\nDone. Run this script after adding or removing content folders.");
}

/**
 * Get the most common type across all leaf nodes in a tree.
 */
function getDominantType(items) {
  const counts = {};
  function walk(list) {
    for (const item of list) {
      if (item.items && item.items.length > 0) {
        walk(item.items);
      } else {
        counts[item.type] = (counts[item.type] || 0) + 1;
      }
    }
  }
  walk(items);
  const entries = Object.entries(counts);
  if (entries.length === 0) return "quiz";
  return entries.sort((a, b) => b[1] - a[1])[0][0];
}

function countLeaves(items) {
  let count = 0;
  for (const item of items) {
    if (item.items.length === 0) count++;
    else count += countLeaves(item.items);
  }
  return count;
}

generate();
