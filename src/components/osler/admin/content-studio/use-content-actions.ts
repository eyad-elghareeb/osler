"use client";

/**
 * useContentActions — a hook that bundles every R2 / managed-object action
 * the Content Studio needs (create file, create folder, rename, delete,
 * duplicate, download, promote, publish, discard, regenerate manifests, …).
 *
 * Extracted from content-studio.tsx so the studio component is a slim
 * orchestrator: it owns the *state* (which dialogs are open, which node is
 * selected) and the hook owns the *side effects* (API calls, toasts, tree
 * reloads). This keeps each piece under 200 lines and makes the actions
 * testable without rendering any UI.
 *
 * The hook returns a stable `actions` object plus a handful of dialog-state
 * setters the parent renders into <PathInputDialog /> / <DeleteConfirmDialog />.
 */

import * as React from "react";
import { useRouter } from "next/navigation";
import { useI18n } from "@/components/osler/i18n-provider";
import { useToast } from "@/hooks/use-toast";
import { haptic } from "@/lib/osler/native";
import {
  adminApi,
  errText,
  type AdminCapabilities,
} from "@/components/osler/admin/admin-api";
import { AdminApiError } from "@/components/osler/admin/admin-api/transport";
import { r2KeyToWorkerUrl } from "@/components/osler/admin/editors/image-upload";
import type { ContentTreeNode } from "@/components/osler/admin/content-tree-pane";
import { clearContentCache } from "@/lib/osler/content";
import { invalidateContentVersion } from "@/lib/osler/content-version";
import { clearSearchIndex } from "@/lib/osler/search";
import { collectStagedKeys, folderPathOf, keyspaceOf, stripKeyspace, isDraftsFolder } from "./types";
import { downloadBlob } from "@/lib/osler/download";
import { buildBundle, bundleFileName, BUNDLE_MAX_ASSETS, type BundlePack, type BundleSource } from "./bundle";
import type { BundleImportItemResult, BundleImportResult } from "@/components/osler/admin/admin-api";
import { LIVE_DIVERGED_MARKER } from "./publish-diverged-dialog";

// ── Types ───────────────────────────────────────────────────────────────────

/** Best-effort student-facing target path for a managed node, derived from
 *  the location it's already published to (or browsed at). Keeps quick
 *  publishes inside the file's original folder instead of letting the
 *  worker fall back to "<objectId>.<ext>" at the category root. */
export function deriveTargetPath(node: ContentTreeNode): string | undefined {
  const key = node.cloudObject?.published_r2_key ?? node.r2Key;
  if (!key || !key.startsWith("content-files/")) return undefined;
  const rel = key.slice("content-files/".length);
  if (!rel || !rel.includes("/")) return undefined;
  // Strip the leading category folder — hybridPublish re-prepends it.
  const withoutCat = rel.slice(rel.indexOf("/") + 1);
  return withoutCat || undefined;
}

/** Readable text for a caught request error — shared from admin-api beside
 *  AdminApiError, which defines the shape it reads. */

/** Retry a bounded-run request up to 3 attempts with linear backoff. A single
 *  transient 5xx/timeout mid-folder must not abort a 20-run publish loop and
 *  discard the progress already banked — the loop resumes from `pending`. */
async function callWithRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
    }
  }
  throw last;
}

/** Folder-download bounds: at most this many files / bytes total / bytes per
 *  file in one zip. Skips are counted aloud, never silent. */
const FOLDER_MAX_FILES = 500;
const FOLDER_MAX_BYTES = 100_000_000;
const FOLDER_MAX_FILE_BYTES = 15_000_000;
/** Max packs per downloaded bundle — keeps one export a quick round of
 *  reads instead of a tab-OOMing select-all over the whole tree. */
const EXPORT_MAX_PACKS = 25;
/** The import endpoint takes max 10 packs per call — bigger bundles chunk. */
const IMPORT_CHUNK_PACKS = 10;
/** …and chunk by payload too: data-URI images inflate fast, and the import
 *  route answers 413 past ~12 MB. */
const IMPORT_CHUNK_BYTES = 7_000_000;
/** Per-pack image file ceiling for the zip path (mirrors the server cap). */
const EXPORT_IMAGE_FILE_BYTES = 5_000_000;
/** Bounded parallel fetch: pack bodies and images download 4-at-a-time so a
 *  25-pack export neither stalls sequentially nor hammers with a full fan-out. */
async function mapPool<T, R>(items: T[], size: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

/** Extensions whose bytes survive the text round-trip that duplication uses.
 *  Text-but-unlisted formats (svg, xml) are included deliberately: refusing
 *  them with a message about "images, PDF, EPUB" was misleading. */
const TEXT_COPYABLE = new Set(["json", "md", "html", "htm", "txt", "csv", "svg", "xml", "webmanifest"]);

/** Extension of a key, or null for a dotless name. `split(".").pop()` alone
 *  returns the whole key for "…/README", which then failed the extension test
 *  and reported the file as a binary image. */
function extOf(key: string): string | null {
  const name = key.split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return null;
  return name.slice(dot + 1).toLowerCase();
}

/** Does an R2 key already exist? Used to avoid clobbering an existing copy.
 *  Bounded: an unbounded probe loop turns a folder with many copies into a
 *  long silent stall.
 *  Fail-closed: only a 404 means "free". Any other error (network, auth,
 *  500) rethrows so the duplicate aborts instead of silently overwriting an
 *  existing copy it could not see. */
const MAX_COPY_PROBES = 20;
async function keyExists(key: string): Promise<boolean> {
  try {
    const res = await adminApi.getR2Content(key);
    return typeof res.body === "string";
  } catch (err) {
    // AdminApiError carries the HTTP status on `.status`; the message is the
    // server's bare error string ("Not found"), so matching /404/ against it
    // never fired and every free-key probe rethrew. Only a real 404 means
    // "free" — anything else aborts the duplicate instead of risking a clobber.
    if (err instanceof AdminApiError && err.status === 404) return false;
    throw err;
  }
}

export interface DialogState {
  /** The path shown in the PathInputDialog (new-file / new-folder / rename). */
  pathInput: string;
  /** The original R2 key being renamed (used as the `from` arg). */
  pathParent: string;
  /** Whether the rename target is a folder (recursive prefix move). */
  renameIsFolder: boolean;
  /** Which R2 keyspace the new file/folder/rename target belongs to.
   *  Defaults to `content-files`; a rename of a staged node stays staged. */
  pathKeyspace?: "content-staging" | "content-files";
  /** Which PathInputDialog variant is open. */
  pathMode: "newFile" | "newFolder" | "rename" | null;
  /** Delete confirmation. */
  deleteNodes: ContentTreeNode[];
  deleteOpen: boolean;
  /** Convert dialog. */
  convertNode: ContentTreeNode | null;
  convertOpen: boolean;
  /** Publish-divergence dialog: the live student file changed since the last
   *  publish, so publishing the draft needs an explicit choice. */
  divergedPublish: { node: ContentTreeNode; targetPath: string | null; detail: string } | null;
  /** Move dialog. */
  moveNodes: ContentTreeNode[];
  moveOpen: boolean;
}

export interface ContentActions {
  /** Open the PathInputDialog in "new file" mode. */
  openNewFileDialog: (parentPath: string) => void;
  /** Open the PathInputDialog in "new folder" mode. */
  openNewFolderDialog: (parentPath: string) => void;
  /** Open the PathInputDialog in "rename" mode. */
  openRenameDialog: (node: ContentTreeNode) => void;
  /** Close the PathInputDialog (cancel). */
  closePathDialog: () => void;
  /** Submit the PathInputDialog (creates file/folder or renames). */
  submitPathDialog: () => Promise<void>;
  /** Open the delete confirmation for a node. */
  openDeleteDialog: (node: ContentTreeNode | ContentTreeNode[]) => void;
  /** Close the delete confirmation (cancel). */
  closeDeleteDialog: () => void;
  /** Confirm the delete. */
  confirmDelete: () => Promise<void>;
  /** Open the convert dialog for a node. */
  openConvertDialog: (node: ContentTreeNode) => void;
  /** Close the convert dialog. */
  closeConvertDialog: () => void;
  /** Open the move dialog for one or more nodes. */
  openMoveDialog: (nodes: ContentTreeNode | ContentTreeNode[]) => void;
  /** Close the move dialog. */
  closeMoveDialog: () => void;
  /** Confirm moving nodes to a destination folder. */
  confirmMove: (destinationFolder: string, nodes: ContentTreeNode[]) => Promise<void>;
  /** Duplicate a node's R2 key. */
  duplicate: (node: ContentTreeNode) => Promise<void>;
  /** Download a node's R2 body as a blob. */
  download: (node: ContentTreeNode) => Promise<void>;
  /** Download a whole folder as a zip (recursive, capped, skips reported). */
  downloadFolder: (node: ContentTreeNode) => Promise<void>;
  /** Download managed packs as an offline-editable bundle (draft bodies). */
  exportPacks: (nodes: ContentTreeNode | ContentTreeNode[], opts?: { includeImages?: boolean }) => Promise<void>;
  /** Dry-run a bundle re-upload: match + validation preview, writes nothing. */
  previewBundleImport: (packs: BundlePack[]) => Promise<BundleImportResult>;
  /** Apply a bundle re-upload (chunked), toast the outcome, refresh the tree. */
  importBundleContent: (packs: BundlePack[]) => Promise<BundleImportResult>;
  /** Promote a loose R2 key to a managed content_object. */
  promote: (node: ContentTreeNode) => Promise<void>;
  /** Publish all staged keys under a node. */
  publishStaged: (node: ContentTreeNode | ContentTreeNode[]) => Promise<void>;
  /** Discard all staged keys under a node. */
  discardStaged: (node: ContentTreeNode | ContentTreeNode[]) => Promise<void>;
  /** Direct-publish a managed object. When the live student file changed
   *  since the last publish the worker refuses, and the divergence dialog
   *  opens instead of a toast — `force` skips the dialog (dialog confirm). */
  publish: (node: ContentTreeNode, opts?: { force?: boolean }) => Promise<void>;
  /** Close the publish-divergence dialog. */
  closeDivergedDialog: () => void;
  /** Load the live student file into the draft (divergence dialog). */
  confirmDivergedUseLive: (node: ContentTreeNode) => Promise<void>;
  /** Publish despite the divergence (divergence dialog). */
  confirmDivergedForce: (node: ContentTreeNode, targetPath: string | null) => Promise<void>;
  /** Which divergence-dialog action is in flight, if any. */
  divergedBusy: null | "live" | "force";
  /** Unpublish a managed object. */
  unpublish: (node: ContentTreeNode) => Promise<void>;
  /** Regenerate every category manifest. */
  regenerateManifests: () => Promise<void>;
  /** Rebuild one open folder subtree and report when another pass is needed. */
  regenerateFolderManifest: (prefix: string) => Promise<void>;
  /** Whether the manifest regeneration is in flight. */
  regenerating: boolean;
  /** Whether an adopt() call is in flight. */
  adopting: boolean;
  /** Batch backfill raw files in content-files/ to managed content_objects. */
  backfill: (prefix?: string) => Promise<void>;
  /** Whether a backfill is in flight. */
  backfilling: boolean;
  /** Non-null while an import sweep runs: live counts plus a Stop affordance. */
  backfillProgress: { runs: number; backfilled: number } | null;
  cancelBackfill: () => void;
  /** Sweep orphaned managed R2 objects (failed-backfill debris). */
  gcOrphans: () => Promise<void>;
  /** Whether an orphan sweep is in flight. */
  gcRunning: boolean;
  /** Live counts while the orphan sweep runs. */
  gcProgress: { runs: number; deleted: number } | null;
  cancelGc: () => void;
  /** A staged publish/discard is in flight. */
  publishingStaged: boolean;
  /** Whether a confirm-dialog mutation (delete / path submit) is in flight. */
  mutating: boolean;
}

export interface UseContentActionsArgs {
  capabilities: AdminCapabilities;
  /** Called after any mutation so the tree reloads. */
  onMutated: () => void;
  /** Called after a successful promote — navigates to the new editor. */
  onPromoted: (id: string) => void;
  /** Called after a successful convert — navigates to the new editor. */
  onConverted: (id: string) => void;
}

// ── Hook ────────────────────────────────────────────────────────────────────

export function useContentActions({
  capabilities,
  onMutated,
  onPromoted,
  onConverted,
}: UseContentActionsArgs) {
  const { t } = useI18n();
  const { toast } = useToast();
  const router = useRouter();

  const [dialog, setDialog] = React.useState<DialogState>({
    pathInput: "",
    pathParent: "",
    renameIsFolder: false,
    pathMode: null,
    deleteNodes: [],
    deleteOpen: false,
    convertNode: null,
    convertOpen: false,
    divergedPublish: null,
    moveNodes: [],
    moveOpen: false,
  });
  const [divergedBusy, setDivergedBusy] = React.useState<null | "live" | "force">(null);
  const [adopting, setAdopting] = React.useState(false);
  const [regenerating, setRegenerating] = React.useState(false);
  const [backfilling, setBackfilling] = React.useState(false);
  /** Live counts for the import sweep. There is no honest total — the server's
   *  listing is itself budget-limited — so counts, not a fake progress bar. */
  const [backfillProgress, setBackfillProgress] = React.useState<{ runs: number; backfilled: number } | null>(null);
  const backfillCancel = React.useRef(false);
  const [gcRunning, setGcRunning] = React.useState(false);
  const [gcProgress, setGcProgress] = React.useState<{ runs: number; deleted: number } | null>(null);
  const gcCancel = React.useRef(false);
  /** A staged publish/discard is in flight. These are the most consequential
   *  operations in the studio (they move files into or out of the
   *  student-facing keyspace) and previously had no state at all, so the
   *  detail panel could fire N concurrent requests with no spinner and no
   *  double-submit guard. */
  const [publishingStaged, setPublishingStaged] = React.useState(false);
  /** Synchronous mirror of the above, so the re-entrancy check cannot be
   *  bypassed by two clicks landing before React re-renders. */
  const publishingStagedRef = React.useRef(false);
  /** One unpublish at a time (see unpublish below). */
  const unpublishingRef = React.useRef(false);
  /** A confirm-dialog mutation (delete / path submit) is in flight — used to
   *  disable the dialog's submit button and prevent double-submits. */
  const [mutating, setMutating] = React.useState(false);

  // ── Auto-rebuild helper ───────────────────────────────────────────────
  /** Drop this browser's cached manifests/content-version. */
  const invalidateLocalCaches = React.useCallback(() => {
    clearContentCache();
    invalidateContentVersion();
    clearSearchIndex();
  }, []);

  /**
   * Ask the Worker to rebuild a category manifest server-side.
   *
   * Only needed for operations whose Worker handler does NOT already touch
   * the manifest. Every R2 keyspace endpoint (r2-key delete, r2-rename,
   * r2-delete-prefix, r2-rename-prefix) regenerates on completion, and each
   * one bumps the content version as part of that write, so calling this
   * afterwards issued a second full-category rebuild - a paged list plus one
   * get per JSON file - for a manifest that was already correct. Those paths
   * use `invalidateLocalCaches` instead.
   */
  const autoRebuildForCategory = React.useCallback((categoryOrKey: string) => {
    if (!capabilities.bulkStorage || !categoryOrKey) return;
    const clean = categoryOrKey
      .replace(/^content-files\//, "")
      .replace(/^content-staging\//, "")
      .replace(/^content\//, "")
      .replace(/^\/+/, "");
    const cat = clean.split("/")[0];
    if (cat && ["library", "pdf", "qbank", "flashcard", "osce", "videos"].includes(cat)) {
      adminApi.regenerateManifest(cat).then(() => {
        invalidateLocalCaches();
      }).catch((err) => {
        // Background best-effort — surface briefly so failures aren't
        // silently swallowed (students would keep serving stale manifests).
        console.warn("manifest regen failed:", cat, err);
      });
    }
  }, [capabilities.bulkStorage, invalidateLocalCaches]);

  // ── Backfill ──────────────────────────────────────────────────────────
  /**
   * Adopt unregistered raw files into managed content_objects.
   *
   * Pass a folder's full R2 prefix to backfill just that subtree (the
   * folder context-menu entry); omit it for the legacy whole-bucket sweep.
   * Each worker run is bounded, so this loops until `complete` — with a
   * higher guard than the original 20×8, which stalled out once the library
   * grew past ~160 unadopted files. Every run is retried, so a transient
   * 5xx mid-sweep resumes instead of failing the whole operation.
   */
  async function backfill(prefix?: string) {
    if (!capabilities.bulkStorage) return;
    setBackfilling(true);
    // A large folder is many sequential round trips — up to 200 on a free plan.
    // An operator watching a bare "Importing…" spinner for a minute with no
    // counts and no way out is the failure mode here, so the loop reports as it
    // goes and stays interruptible: shouldCancel is polled between runs, and
    // every run is idempotent, so stopping mid-sweep loses nothing.
    backfillCancel.current = false;
    setBackfillProgress({ runs: 0, backfilled: 0 });
    try {
      const scoped = !!prefix;
      // One-shot server-side adopt: verify-list, adopt via the shared core
      // and folder manifest rebuild happen per run on the worker, so one
      // client call usually finishes a folder. Falls back to the legacy
      // two-step path for whole-bucket runs (no prefix).
      if (scoped && prefix) {
        // 200 runs, not 60: a Workers Free instance spends ~40 subrequests per
        // run, so it adopts a handful of packs where a paid plan adopts 40. A
        // large folder needs more passes there, and the loop is cheap (300 ms
        // spacing) next to having the operator click again.
        const res = await adminApi.adoptFolderAuto(prefix, {
          limit: 20,
          maxRuns: 200,
          shouldCancel: () => backfillCancel.current,
          onProgress: (p) => setBackfillProgress({ runs: p.runs, backfilled: p.backfilled }),
        });
        // A zero-file verify is a path typo, not a backfill — the server
        // reports its listing, so surface it instead of a hollow success.
        if (res.verified && res.verified.dataFiles === 0) {
          haptic("warning");
          toast({
            title: t("admin.toast.backfillEmpty"),
            description: `${prefix} — ${t("admin.toast.backfillEmptyDesc", { keys: String(res.verified.keys) })}`,
            variant: "destructive",
          });
          return;
        }
        haptic(res.complete ? "success" : "warning");
        toast({
          title: res.complete
            ? t("admin.toast.backfillSuccess")
            : t("admin.toast.backfillTruncated"),
          description:
            `${prefix} — ` +
            t("admin.toast.backfillSuccessDesc", {
              backfilled: String(res.backfilled),
              existing: String(0),
            }) +
            (res.complete ? "" : ` (${t("admin.toast.backfillRuns", { runs: String(res.runs) })})`) +
            // Per-file problems the server reported. A successful import can
            // still have adopted a pack whose working copy is missing images,
            // and the toast is the only place an operator will ever see it.
            (res.errors.length
              ? ` ${t("admin.toast.backfillProblems", { n: String(res.errors.length) })}: ${res.errors[0]}`
              : ""),
          variant: res.complete && !res.errors.length ? "default" : "destructive",
        });
        invalidateLocalCaches();
        onMutated();
        return;
      }
      // Legacy whole-bucket path (toolbar entry with no folder): the shared
      // backfill endpoint loops until complete, then manifests rebuild.
      const res = await adminApi.backfillFolderAuto("", {
        limit: 20,
        maxRuns: 200,
      });
      // Whole-bucket runs keep the legacy full rebuild. A rebuild failure must
      // not mask a successful adopt — but it must be SAID: otherwise the toast
      // reports success while the student-facing index is stale.
      let rebuildFailed = false;
      try {
        autoRebuildForCategory("all");
      } catch {
        rebuildFailed = true;
      }
      const hasProblems = res.errors.length > 0 || rebuildFailed;
      haptic(res.complete && !hasProblems ? "success" : "warning");
      toast({
        title: res.complete
          ? t("admin.toast.backfillSuccess")
          : t("admin.toast.backfillTruncated"),
        description:
          t("admin.toast.backfillSuccessDesc", {
            backfilled: String(res.backfilled),
            existing: String(0),
          }) +
          (res.complete ? "" : ` (${t("admin.toast.backfillRuns", { runs: String(res.runs) })})`) +
          (res.errors.length
            ? ` ${t("admin.toast.backfillProblems", { n: String(res.errors.length) })}: ${res.errors[0]}`
            : "") +
          (rebuildFailed ? ` ${t("admin.toast.backfillManifestStale")}` : ""),
        variant: res.complete && !hasProblems ? "default" : "destructive",
      });
      invalidateLocalCaches();
      onMutated();
    } catch (err) {
      haptic("error");
      // The worker returns the actual reason ("Content storage not configured",
      // "Forbidden", "DB write failed for content-files/qbank/x: …"); dropping
      // it leaves an operator with a red toast and nothing to act on.
      toast({ title: t("admin.toast.backfillFailed"), description: errText(err), variant: "destructive" });
    } finally {
      setBackfilling(false);
      setBackfillProgress(null);
      backfillCancel.current = false;
    }
  }

  /** Stop the import sweep between runs. Already-imported items stay imported;
   *  re-running resumes rather than repeating. */
  function cancelBackfill() {
    backfillCancel.current = true;
  }

  // ── Orphan GC ──────────────────────────────────────────────────────────
  async function gcOrphans() {
    if (!capabilities.bulkStorage) return;
    setGcRunning(true);
    gcCancel.current = false;
    setGcProgress({ runs: 0, deleted: 0 });
    try {
      const res = await adminApi.gcOrphans({
        shouldCancel: () => gcCancel.current,
        onProgress: (p) => setGcProgress({ runs: p.runs, deleted: p.deleted }),
      });
      haptic(res.cancelled ? "warning" : "success");
      toast({
        title: t("admin.toast.gcOrphansSuccess"),
        description:
          t("admin.toast.gcOrphansSuccessDesc", {
            deleted: String(res.deleted),
            remaining: String(res.remaining),
          }) +
          (res.cancelled ? ` ${t("admin.studio.cancelledEarly")}` : ""),
      });
      onMutated();
    } catch (err) {
      haptic("error");
      toast({ title: t("admin.toast.gcOrphansFailed"), description: errText(err), variant: "destructive" });
    } finally {
      setGcRunning(false);
      setGcProgress(null);
      gcCancel.current = false;
    }
  }

  /** Stop the orphan sweep between runs. Deleted files stay deleted. */
  function cancelGc() {
    gcCancel.current = true;
  }

  // ── Path validation ───────────────────────────────────────────────────
  /** The R2 keyspaces that own a manifest. A path whose first segment is
   *  not one of these belongs to no category, so no manifest lists it and the
   *  explorer never renders it - an invisible orphan. Checking only for a "/"
   *  let "foo/bar.json" through, which is the same failure one segment
   *  deeper. */
  const CONTENT_CATEGORIES = ["library", "pdf", "qbank", "flashcard", "osce", "videos"] as const;

  /** The category a new/renamed path lands in, or null if it lands nowhere. */
  function categoryOfPath(raw: string): string | null {
    const first = raw.replace(/^\/+/, "").split("/")[0];
    return (CONTENT_CATEGORIES as readonly string[]).includes(first) ? first : null;
  }

  function pathError(raw: string): string | null {
    const p = raw.replace(/^\/+/, "");
    if (!p) return t("admin.content.pathRequired");
    // `p` already had leading slashes stripped above, so p.startsWith("/")
    // here was unreachable.
    if (p.split("/").some((seg) => seg === "..") || p.includes("\\")) {
      return t("admin.content.pathInvalidChars");
    }
    if (!categoryOfPath(p)) return t("admin.content.unknownCategory");
    return null;
  }

  // ── PathInputDialog openers ───────────────────────────────────────────
  function openNewFileDialog(parentPath: string) {
    // Explicitly reset the keyspace. It is a per-dialog field, and a staged
    // rename left it set to "content-staging" for the rest of the session, so
    // every later "New file" silently created into staging while reporting
    // success - content students could never see.
    setDialog((d) => ({
      ...d,
      pathMode: "newFile",
      pathParent: parentPath,
      pathKeyspace: "content-files",
      pathInput: parentPath ? `${parentPath}/new-file.json` : "new-file.json",
    }));
  }
  function openNewFolderDialog(parentPath: string) {
    setDialog((d) => ({
      ...d,
      pathMode: "newFolder",
      pathParent: parentPath,
      pathKeyspace: "content-files",
      pathInput: parentPath ? `${parentPath}/new-folder` : "new-folder",
    }));
  }
  function openRenameDialog(node: ContentTreeNode) {
    // Guards live here, not in the keyboard handler: every rename entry point
    // (F2, the context menu, the detail panel) routes through this function,
    // and the studio's window-level F2 branch previously carried its own copy
    // of them — which is how a keypress reached a guarded path while a menu
    // click did not.
    // The synthetic drafts folder is a view over managed objects, not a real
    // R2 folder: renaming it posts a key the Worker rejects.
    if (isDraftsFolder(node)) {
      toast({ title: t("admin.studio.renameDraftsFolderHint"), variant: "destructive" });
      return;
    }
    // A managed object has no R2 key; its title/target path are edited in the
    // editor, not here.
    if (!node.r2Key) {
      toast({ title: t("admin.studio.renameManagedUnsupported"), variant: "destructive" });
      return;
    }
    // Prefill with the path RELATIVE TO THE KEYSPACE, not the full R2 key.
    // The submit path re-adds the keyspace prefix, so a full key produced
    // `content-files/content-files/library/a.md` — the Worker accepted it and
    // the file silently relocated into a junk subfolder, vanishing from its
    // category with no manifest rebuild and no error.
    setDialog((d) => ({
      ...d,
      pathMode: "rename",
      pathParent: node.r2Key ?? "",
      pathKeyspace: keyspaceOf(node),
      pathInput: folderPathOf(node) || node.name,
      renameIsFolder: node.kind === "folder",
    }));
  }
  function closePathDialog() {
    // Clear the keyspace with the mode: it describes the node the dialog was
    // opened for, and must never survive into the next dialog.
    setDialog((d) => ({ ...d, pathMode: null, pathKeyspace: undefined }));
  }

  // ── PathInputDialog submit ────────────────────────────────────────────
  // `dialog` is read through a ref: the actions object is memoized, so a
  // closure over the state variable would go stale between the dialog
  // opening (setDialog) and the user clicking submit — leaving pathMode
  // null and silently no-op-ing every New file / New folder / Rename.
  const dialogRef = React.useRef(dialog);
  dialogRef.current = dialog;

  async function submitPathDialog() {
    const d = dialogRef.current;
    if (!capabilities.manageUsers || !d.pathMode || mutating) return;
    const pathErr = pathError(d.pathInput);
    if (pathErr) {
      haptic("error");
      toast({ title: t("admin.content.invalidPath"), description: pathErr, variant: "destructive" });
      return;
    }
    const cleaned = d.pathInput.replace(/^\/+/, "");
    const keyspace = d.pathKeyspace ?? "content-files";
    haptic("light");
    setMutating(true);
    try {
      if (d.pathMode === "newFile") {
        const key = `${keyspace}/${cleaned}`;
        const isJson = key.endsWith(".json");
        const isMd = key.endsWith(".md");
        // upload-file requires a non-empty body, so a .png/.txt/.epub path
        // used to fail with "key and body required" *after* the dialog had
        // already looked like it succeeded.
        if (!isJson && !isMd) {
          toast({
            title: t("admin.content.unsupportedNewFile"),
            description: t("admin.content.unsupportedNewFileDesc"),
            variant: "destructive",
          });
          return;
        }
        // The category check already ran in pathError above, so a path that
        // would create an invisible orphan never reaches this point.
        await adminApi.uploadFile(key, isJson ? "{}" : "# New article\n");
        toast({ title: t("admin.toast.created", { path: d.pathInput }) });
        autoRebuildForCategory(cleaned);
      } else if (d.pathMode === "newFolder") {
        await adminApi.createR2Folder(`${keyspace}/${cleaned}`);
        toast({ title: t("admin.toast.createdFolder", { path: d.pathInput }) });
        autoRebuildForCategory(cleaned);
      } else if (d.pathMode === "rename") {
        // A managed draft has no R2 key, so `pathParent` is empty and the
        // rename used to post from="" and take a 400 from the Worker. Drafts
        // are renamed through the editor (title / target path), not here.
        if (!d.pathParent) {
          toast({ title: t("admin.studio.renameManagedUnsupported"), variant: "destructive" });
          return;
        }
        // A rename must land inside a real category folder, exactly like a new
        // file - pathError above already enforces that. Renaming library/a.md
        // to a.md produced content-files/a.md, a key no manifest lists, so the
        // file silently disappeared from every student hub with no error.
        const fromCategory = categoryOfPath(stripKeyspace(d.pathParent));
        if (fromCategory && categoryOfPath(cleaned) !== fromCategory) {
          toast({
            title: t("admin.studio.renameCrossCategory"),
            description: t("admin.studio.renameCrossCategoryDesc", { from: fromCategory }),
            variant: "destructive",
          });
          return;
        }
        // r2-rename is restricted to content-files/ by the Worker, so a
        // staged file cannot be renamed at all. Say so up front rather than
        // firing a request that is guaranteed to 400.
        if (d.pathParent.startsWith("content-staging/")) {
          toast({ title: t("admin.studio.move.stagedUnsupported", { name: d.pathParent.split("/").pop() ?? d.pathParent }), variant: "destructive" });
          return;
        }
        const to = `${keyspace}/${cleaned}`;
        if (to === d.pathParent) {
          closePathDialog();
          return;
        }
        if (d.renameIsFolder) {
          // r2-rename-prefix takes keyspace-free prefixes on both ends, while
          // r2-rename (the single-file branch below) takes full content-files
          // keys. `pathParent` is the full R2 key, so strip it here.
          const fromFolder = stripKeyspace(d.pathParent);
          // Two distinct failures, two distinct messages. This used to report
          // "is a whole category" for a cross-category rename, naming neither
          // the source nor the destination.
          if (!fromFolder.includes("/")) {
            toast({ title: t("admin.studio.move.categoryRootUnsupported", { name: fromFolder }), variant: "destructive" });
            return;
          }
          if (cleaned.split("/")[0] !== fromFolder.split("/")[0]) {
            toast({ title: t("admin.studio.move.crossCategoryUnsupported", { name: fromFolder }), variant: "destructive" });
            return;
          }
          const res = await adminApi.renameR2Folder(fromFolder, cleaned);
          // Same bounded-run caveat as the move path: a folder past the
          // per-run budget is only partly renamed, and the manifest is not
          // rebuilt because the run never completed.
          if (!res.complete && res.remaining > 0) {
            toast({
              title: t("admin.studio.folderRenamePartial", { name: fromFolder, left: String(res.remaining) }),
              variant: "destructive",
            });
            return;
          }
          const renameNotes = [
            res.manifestStale ? t("admin.studio.manifestStaleWarning") : null,
            res.skippedLongKeys > 0 ? t("admin.studio.move.skippedLongKeys", { name: fromFolder, n: String(res.skippedLongKeys) }) : null,
          ].filter((s): s is string => !!s);
          toast({ title: t("admin.toast.renamedFolder", { path: d.pathInput }), description: renameNotes.length ? renameNotes.join("\n") : undefined, variant: renameNotes.length ? "destructive" : "default" });
          // The Worker regenerates the manifest when the bounded run completes.
        } else {
          const res = await adminApi.renameR2Key(d.pathParent, to);
          toast({
            title: t("admin.toast.renamed", { path: d.pathInput }),
            description: res.manifestStale ? t("admin.studio.manifestStaleWarning") : undefined,
            variant: res.manifestStale ? "destructive" : "default",
          });
          // r2-rename already regenerated both affected categories and bumped
          // the content version; only this browser's caches need dropping.
          invalidateLocalCaches();
        }
      }
      setDialog((s) => ({ ...s, pathMode: null }));
      onMutated();
    } catch (err) {
      const key = d.pathMode === "newFile"
        ? "admin.toast.createFailed"
        : d.pathMode === "newFolder"
          ? "admin.toast.createFolderFailed"
          : "admin.toast.renameFailed";
      toast({ title: t(key as any, { error: String(err) }), variant: "destructive" });
    } finally {
      setMutating(false);
    }
  }

  // ── Move ──────────────────────────────────────────────────────────────
  function openMoveDialog(nodes: ContentTreeNode | ContentTreeNode[]) {
    const list = Array.isArray(nodes) ? nodes : [nodes];
    setDialog((d) => ({ ...d, moveNodes: list, moveOpen: true }));
  }
  function closeMoveDialog() {
    setDialog((d) => ({ ...d, moveOpen: false, moveNodes: [] }));
  }

  async function confirmMove(destinationFolder: string, nodes: ContentTreeNode[]) {
    if (!capabilities.bulkStorage || nodes.length === 0) return;
    const destClean = destinationFolder.replace(/^\/+/, "").replace(/\/+$/, "");
    let movedCount = 0;
    const failures: string[] = [];
    let staleManifest = false;

    for (const node of nodes) {
      try {
        if (node.kind === "folder") {
          // r2-rename-prefix likewise takes keyspace-free prefixes on BOTH
          // ends, and rejects the move outright if the two sides name different
          // categories. Both are enforced client-side here so the failure is a
          // readable toast rather than a 400.
          const from = folderPathOf(node);
          if (!from.includes("/")) {
            failures.push(t("admin.studio.move.categoryRootUnsupported", { name: node.name }));
            continue;
          }
          if (destClean.split("/")[0] !== from.split("/")[0]) {
            failures.push(t("admin.studio.move.crossCategoryUnsupported", { name: node.name }));
            continue;
          }
          // Moving a folder into itself or under itself. Both sides are checked
          // here for a readable toast, and the Worker rejects it too — the
          // destination would otherwise be rewritten as the move goes.
          // The move dialog pins the category for a folder selection, so this
          // is the most inviting path in it.
          const dest = `${destClean}/${node.name}`;
          if (dest === from || dest.startsWith(`${from}/`)) {
            failures.push(t("admin.studio.move.intoItself", { name: node.name }));
            continue;
          }
          const res = await adminApi.renameR2Folder(from, dest);
          if (!res.complete && res.remaining > 0) {
            failures.push(t("admin.studio.folderMovePartial", { name: node.name, left: String(res.remaining) }));
            continue;
          }
          staleManifest = staleManifest || res.manifestStale;
          if (res.skippedLongKeys > 0) {
            failures.push(t("admin.studio.move.skippedLongKeys", { name: node.name, n: String(res.skippedLongKeys) }));
          }
          movedCount++;
        } else {
          const rawKey = node.r2Key ?? "";
          if (rawKey) {
            // r2-rename is restricted to content-files/ by the Worker, so a
            // staged file cannot be moved at all. Say so up front rather than
            // firing a request that is guaranteed to 400.
            if (rawKey.startsWith("content-staging/")) {
              failures.push(t("admin.studio.move.stagedUnsupported", { name: node.name }));
              continue;
            }
            await adminApi.renameR2Key(rawKey, `content-files/${destClean}/${node.name}`)
              .then((res) => { if (res.manifestStale) staleManifest = true; });
            movedCount++;
          } else if (node.managed && node.cloudObject) {
            // A managed object with no R2 key has no student-facing copy to
            // move yet. Publishing it at the destination is the only way to
            // honour the move; an unpublished draft simply reports why.
            if (node.cloudObject.status === "published") {
              await adminApi.publishDirect(node.cloudObject.id, {
                targetPath: `${destClean}/${node.name}`,
                hybrid: true,
              });
              movedCount++;
            } else {
              failures.push(t("admin.studio.move.draftUnsupported", { name: node.name }));
            }
          } else {
            failures.push(t("admin.studio.move.itemFailed", { name: node.name, error: t("admin.studio.move.noKey") }));
          }
        }
      } catch (err) {
        // Keep the real reason. The old code logged to the console and then
        // reported a hardcoded "Could not move items" for every failure mode.
        failures.push(t("admin.studio.move.itemFailed", { name: node.name, error: errText(err) }));
      }
    }

    if (movedCount > 0) {
      const notes = staleManifest
        ? [...failures.slice(0, 2), t("admin.studio.manifestStaleWarning")]
        : failures.slice(0, 3);
      haptic(failures.length > 0 || staleManifest ? "warning" : "success");
      toast({
        title: nodes.length === 1
          ? t("admin.studio.move.success", { name: nodes[0].name, dest: destClean })
          : t("admin.studio.move.batchSuccess", { n: String(movedCount), dest: destClean }),
        description: notes.length > 0 ? notes.join("\n") : undefined,
        variant: failures.length > 0 || staleManifest ? "destructive" : "default",
      });
      // r2-rename and r2-rename-prefix both regenerate the affected manifests
      // and bump the content version server-side, so a client rebuild here
      // would be a second full-category scan for a manifest already correct.
      invalidateLocalCaches();
      onMutated();
    } else {
      haptic("error");
      toast({
        title: t("admin.studio.move.failed", { error: failures[0] ?? "" }),
        description: failures.length > 1 ? failures.slice(1, 4).join("\n") : undefined,
        variant: "destructive",
      });
    }
  }

  // ── Delete ────────────────────────────────────────────────────────────
  // Accepts a node or a selection: the detail panel's batch summary passes
  // every selected node, and the confirm dialog reports the count. It used
  // to pass only `nodes[0]` while the button still read "Batch delete", so a
  // 5-node selection silently deleted one node and left four behind.
  function openDeleteDialog(target: ContentTreeNode | ContentTreeNode[]) {
    const nodes = Array.isArray(target) ? target : [target];
    setDialog((d) => ({ ...d, deleteNodes: nodes, deleteOpen: true }));
  }
  function closeDeleteDialog() {
    setDialog((d) => ({ ...d, deleteOpen: false, deleteNodes: [] }));
  }
  /**
   * Delete one node.
   *
   * Returns the success toast text, or `{ failed: reason }` for a node that
   * could not be deleted. The distinction matters in a batch: the synthetic
   * Drafts folder returns a reason, and reporting it as a success would make
   * "Deleted 3 items" cover a node that is still there.
   */
  async function deleteOne(node: ContentTreeNode): Promise<string | { failed: string; mutated?: boolean }> {
    if (node.kind === "folder") {
      // Synthetic folder - there is nothing on R2 to delete.
      if (isDraftsFolder(node)) {
        return { failed: t("admin.studio.deleteDraftsFolderHint") };
      }
      const path = folderPathOf(node);
      // r2-delete-prefix takes the prefix WITHOUT a keyspace: it splits the
      // first segment and requires it to be a known category, then sweeps both
      // content-files/ and content-staging/ itself. Passing "content-files/library"
      // made the first segment "content-files", which is not a category, so
      // every folder delete answered 400.
      if (!path.includes("/")) {
        return { failed: t("admin.studio.deleteCategoryRootBlocked", { name: node.name }) };
      }
      const res = await adminApi.deleteR2Folder(path);
      if (res.deleted === 0) {
        // Nothing under it, so nothing to do. "Deleted 0 file(s)" as a success
        // reads as a broken button.
        return { failed: t("admin.studio.folderDeleteEmpty", { name: node.name }) };
      }
      // The Worker regenerates the manifest itself, but only once the bounded
      // run COMPLETES. A folder larger than the per-run budget stops partway,
      // so report the remainder instead of a clean "Deleted N files" - the
      // folder is now only partly gone and the manifest still describes the
      // old layout.
      if (!res.complete && res.remaining > 0) {
        // `mutated` matters: real keys were deleted even though the run did
        // not finish, so this must count as a change for the toast and the
        // tree reload. Reporting it as an untouched node claimed "nothing was
        // deleted" while hundreds of files were gone, and skipped the reload
        // that would have shown the truth.
        return {
          failed: t("admin.studio.folderDeletePartial", {
            name: node.name,
            done: String(res.deleted),
            left: String(res.remaining),
          }),
          mutated: true,
        };
      }
      if (res.manifestStale) {
        return `${t("admin.toast.deletedFolder", { name: node.name, n: String(res.deleted) })} ${t("admin.studio.manifestStaleWarning")}`;
      }
      return t("admin.toast.deletedFolder", { name: node.name, n: String(res.deleted) });
    }
    // Managed objects are deleted through their record, not an R2 key. The
    // draft children of the synthetic "drafts" folder are built without an
    // r2Key, so checking that first refused the one delete that does work and
    // made the folder's own hint ("delete the drafts individually") a dead end.
    if (node.managed && node.cloudObject) {
      await adminApi.deleteContent(node.cloudObject.id);
      return t("admin.toast.deleted", { name: node.name });
    }
    if (!node.r2Key) return { failed: t("admin.studio.deleteFailedNoKey", { name: node.name }) };
    await adminApi.deleteR2Key(node.r2Key);
    // The r2-key handler regenerates the category manifest and bumps the
    // content version itself.
    invalidateLocalCaches();
    return t("admin.toast.deleted", { name: node.name });
  }
  // Reads dialog state through dialogRef (see submitPathDialog) — a direct
  // closure went stale inside the memoized actions object, so every
  // context-menu / detail-panel delete silently early-returned.
  async function confirmDelete() {
    const nodes = dialogRef.current.deleteNodes;
    if (!nodes.length || mutating) return;
    haptic("warning");
    setMutating(true);
    try {
      const failures: string[] = [];
      const messages: string[] = [];
      let mutated = false;
      for (const node of nodes) {
        try {
          const res = await deleteOne(node);
          if (typeof res === "string") messages.push(res);
          else {
            failures.push(`${node.name}: ${res.failed}`);
            if (res.mutated) mutated = true;
          }
        } catch (err) {
          // Keep going: a batch delete that aborts on the first failure
          // leaves the user unsure which of the selected nodes survived.
          failures.push(t("admin.studio.move.itemFailed", { name: node.name, error: errText(err) }));
        }
      }
      if (messages.length) {
        haptic(failures.length ? "warning" : "success");
        toast({
          title: nodes.length === 1
            ? messages[0]
            : t("admin.studio.deleteBatch.done", { n: String(messages.length) }),
          description: failures.length ? failures.slice(0, 3).join("\n") : undefined,
          variant: failures.length ? "destructive" : "default",
        });
      }
      if (messages.length === 0) {
        haptic(failures.length && mutated ? "warning" : "error");
        toast({
          title: mutated
            ? t("admin.studio.deleteBatch.partial", { n: String(failures.length) })
            : t("admin.studio.deleteBatch.failed", { n: String(failures.length) }),
          description: failures.slice(0, 3).join("\n"),
          variant: "destructive",
        });
      }
      // Only reload when something actually changed. This used to be
      // unconditional, so a selection where every delete failed still paid a
      // full ~12-request tree reload on top of the failure toast. A partial
      // folder delete counts as changed: real keys are gone and the tree is
      // currently lying about it.
      if (messages.length || mutated) onMutated();
      setDialog((d) => ({ ...d, deleteOpen: false, deleteNodes: [] }));
    } catch (err) {
      toast({ title: t("admin.toast.deleteFailedR2", { error: errText(err) }), variant: "destructive" });
    } finally {
      setMutating(false);
    }
  }

  // ── Convert ───────────────────────────────────────────────────────────
  function openConvertDialog(node: ContentTreeNode) {
    setDialog((d) => ({ ...d, convertNode: node, convertOpen: true }));
  }
  function closeConvertDialog() {
    setDialog((d) => ({ ...d, convertOpen: false, convertNode: null }));
  }

  // ── Duplicate ─────────────────────────────────────────────────────────
  async function duplicate(node: ContentTreeNode) {
    if (!capabilities.manageUsers) return;
    // Managed drafts have no R2 key to copy. Say so - these three used to
    // return silently, so clicking Duplicate or Download on a draft looked
    // like a broken button rather than an inapplicable action.
    if (!node.r2Key) {
      toast({ title: t("admin.studio.actionNeedsFile", { name: node.name }), variant: "destructive" });
      return;
    }
    // A .json/.md duplicate can round-trip as text. Anything else - png, jpg,
    // epub, pdf - must go through the binary path: r2-content decodes with
    // obj.text(), which mangles bytes into replacement characters, and the
    // copy was then written back and auto-published as a corrupt file with a
    // success toast.
    const ext = extOf(node.r2Key);
    if (ext === null || !TEXT_COPYABLE.has(ext)) {
      toast({ title: t("admin.studio.duplicateBinaryUnsupported", { name: node.name }), variant: "destructive" });
      return;
    }
    // Keep the original casing: lower-casing turned "a.JSON" into "a-copy.json",
    // a different key from the source.
    const base = node.r2Key.slice(0, node.r2Key.length - ext.length - 1);
    const space = node.r2Key.startsWith("content-staging/") ? "content-staging" : "content-files";
    let copyKey = `${base}-copy.${ext}`;
    // Never silently clobber an existing copy: the old fixed "-copy" suffix
    // meant a second duplicate overwrote the first with no warning. Bounded so
    // a folder with many copies cannot turn this into a silent stall.
    // Inside the try: a probe error (network/auth) must toast, not escape as
    // an unhandled rejection — all three call sites are fire-and-forget.
    try {
      for (let n = 2, probes = 0; probes < MAX_COPY_PROBES && (await keyExists(copyKey)); n++, probes++) {
        copyKey = `${base}-copy-${n}.${ext}`;
      }
      // Probe budget exhausted with every candidate taken: uploading now
      // would silently overwrite -copy-21. Abort instead.
      if (await keyExists(copyKey)) {
        toast({ title: t("admin.studio.duplicateTooManyCopies", { name: node.name }), variant: "destructive" });
        return;
      }
      const { body } = await adminApi.getR2Content(node.r2Key);
      if (typeof body !== "string") throw new Error("unexpected response shape");
      // upload-file rejects an empty body with a bare 400, which surfaced as
      // the raw worker string. Refuse with something actionable instead.
      if (!body) {
        toast({ title: t("admin.studio.duplicateEmptyUnsupported", { name: node.name }), variant: "destructive" });
        return;
      }
      await adminApi.uploadFile(copyKey, body);
      toast({ title: t("admin.toast.duplicated", { path: copyKey.replace(`${space}/`, "") }) });
      if (space === "content-files") autoRebuildForCategory(copyKey);
      onMutated();
    } catch (err) {
      toast({ title: t("admin.toast.duplicateFailed", { error: errText(err) }), variant: "destructive" });
    }
  }

  // ── Bundle export / import ──────────────────────────────────────────
  // The bundle carries draft bodies (the editable working copy, even for
  // published packs) plus the updatedAt token, so re-uploading an edited
  // bundle refuses stale overwrites instead of reverting newer work.
  // Downloads cap at 25 packs; uploads chunk at the server's 10-per-call.
  // ── Download ──────────────────────────────────────────────────────────
  async function download(node: ContentTreeNode) {
    if (!node.r2Key) {
      toast({ title: t("admin.studio.actionNeedsFile", { name: node.name }), variant: "destructive" });
      return;
    }
    try {
      const url = node.r2Key.startsWith("content-staging/")
        ? null
        : r2KeyToWorkerUrl(node.r2Key);
      let blob: Blob;
      if (url) {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`${res.status}`);
        blob = await res.blob();
      } else {
        blob = await adminApi.getR2Binary(node.r2Key);
      }
      downloadBlob(blob, node.name);
    } catch (err) {
      console.error("Download failed:", err);
      toast({ title: t("admin.toast.downloadFailed"), description: errText(err), variant: "destructive" });
    }
  }

  // ── Folder download ─────────────────────────────────────────────────────
  // A recursive zip of a whole folder (subject, lecture set, image folder).
  // Bounded on three axes — file count, total bytes, per-file bytes — with
  // every skip counted aloud, so a truncated zip never passes as complete.
  async function downloadFolder(node: ContentTreeNode) {
    const root = (node.r2Key ?? "").replace(/\/+$/, "");
    // Drafts are synthetic (no R2 path) and manifests are not browsable here.
    if (!root || !/^(content-files|content-staging)\//.test(root)) return;
    haptic("light");
    try {
      const scope = root.startsWith("content-staging/") ? "content-staging" : "content-files";
      const prefix = root.replace(/^(content-files|content-staging|content-manifests)\//, "");
      const keys: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      for (;;) {
        const res = await adminApi.listR2Keys(prefix, cursor, scope as "content-files" | "content-staging");
        for (const item of res.items || []) {
          if (item.key.endsWith("/")) continue;
          keys.push(item.key);
          if (keys.length >= FOLDER_MAX_FILES) break;
        }
        if (!res.cursor || keys.length >= FOLDER_MAX_FILES || ++pages >= 5) break;
        cursor = res.cursor;
      }
      if (!keys.length) {
        toast({ title: t("admin.studio.downloadFolder"), description: t("admin.studio.folderEmpty"), variant: "destructive" });
        return;
      }
      toast({ title: t("admin.studio.downloadFolder"), description: t("admin.studio.folderZipping", { count: String(keys.length) }) });
      const mod = await import("jszip");
      const JSZip = (mod as { default?: unknown }).default ?? mod;
      const zip = new (JSZip as any)();
      let bytes = 0;
      let skipped = 0;
      const fetched = await mapPool(keys, 4, async (key) => {
        try {
          const blob = await adminApi.getR2Binary(key);
          if (blob.size > FOLDER_MAX_FILE_BYTES || bytes + blob.size > FOLDER_MAX_BYTES) {
            skipped += 1;
            return null;
          }
          bytes += blob.size;
          return { key, blob };
        } catch {
          skipped += 1;
          return null;
        }
      });
      for (const f of fetched) {
        if (!f) continue;
        zip.file(f.key.slice(root.length + 1) || f.key.split("/").pop()!, f.blob);
      }
      const blob = await zip.generateAsync({ type: "blob" });
      const leaf = root.split("/").pop() ?? "folder";
      const day = new Date().toISOString().slice(0, 10);
      downloadBlob(blob, `osler-folder-${leaf}-${day}.zip`);
      haptic("success");
      toast({
        title: t("admin.toast.exported", { count: String(keys.length - skipped) }),
        description: skipped > 0 ? t("admin.studio.folderSkipped", { count: String(skipped) }) : undefined,
      });
    } catch (err) {
      console.error("Folder download failed:", err);
      haptic("error");
      toast({ title: t("admin.toast.exportFailed", { error: errText(err) }), variant: "destructive" });
    }
  }

  async function exportPacks(target: ContentTreeNode | ContentTreeNode[], opts?: { includeImages?: boolean }) {
    const picked = Array.isArray(target) ? target : [target];
    const nodes = picked.filter((n) => n.cloudObject?.id);
    if (nodes.length === 0) {
      toast({ title: t("admin.studio.exportNeedsManaged"), variant: "destructive" });
      return;
    }
    const unmanaged = picked.length - nodes.length;
    const capped = nodes.slice(0, EXPORT_MAX_PACKS);
    haptic("light");
    try {
      // One unreadable pack must not abort the other 24 — failures collect
      // inline and the export proceeds with whatever loaded.
      const loaded = await mapPool(capped, 4, async (node) => {
        try {
          return { ok: true as const, obj: await adminApi.getContent(node.cloudObject!.id, { slot: "draft" }), name: node.name };
        } catch (err) {
          return { ok: false as const, error: errText(err), name: node.name };
        }
      });
      const sources: BundleSource[] = [];
      let skipped = 0;
      const loadFailures: string[] = [];
      const objs: { id: string; content_type: string; title: string; language: string; target_path: string | null; published_r2_key: string | null; status: string; updated_at: number; body: string; r2_key_base: string }[] = [];
      loaded.forEach((r, i) => {
        if (!r.ok) {
          loadFailures.push(`${r.name}: ${r.error}`);
          return;
        }
        const obj = r.obj;
        if (typeof obj.body !== "string" || !obj.body) {
          skipped += 1;
          return;
        }
        objs.push(obj as typeof objs[number]);
        sources.push({
          id: obj.id, contentType: obj.content_type, title: obj.title ?? capped[i].name,
          language: obj.language, targetPath: obj.target_path ?? null,
          publishedKey: obj.published_r2_key ?? null, status: obj.status,
          updatedAt: obj.updated_at, body: obj.body,
        });
      });
      if (sources.length === 0) {
        if (loadFailures.length) {
          toast({ title: t("admin.toast.exportFailed", { error: loadFailures[0] }), variant: "destructive" });
        } else {
          toast({ title: t("admin.studio.exportEmpty"), variant: "destructive" });
        }
        return;
      }
      // packId -> successfully fetched blobs, filled below when requested.
      const assetBlobs = new Map<string, { rel: string; blob: Blob }[]>();
      let assetsSkipped = 0;
      if (opts?.includeImages) {
        const withBase = objs.filter((o) => typeof o.body === "string" && o.body && o.r2_key_base);
        const relsByPack = await mapPool(withBase, 4, async (obj) => {
          try {
            return await listDraftAssets(obj.r2_key_base, obj.content_type);
          } catch {
            assetsSkipped += 1;
            return [] as string[];
          }
        });
        const jobs: { packId: string; rel: string }[] = [];
        withBase.forEach((obj, i) => {
          const rels = relsByPack[i];
          if (rels.length > BUNDLE_MAX_ASSETS) assetsSkipped += rels.length - BUNDLE_MAX_ASSETS;
          for (const rel of rels.slice(0, BUNDLE_MAX_ASSETS)) jobs.push({ packId: obj.id, rel });
        });
        const fetched = await mapPool(jobs, 4, async ({ packId, rel }) => {
          try {
            const blob = await adminApi.getAssetBlob(packId, rel);
            if (blob.size > EXPORT_IMAGE_FILE_BYTES) {
              assetsSkipped += 1;
              return null;
            }
            return { packId, rel, blob };
          } catch {
            assetsSkipped += 1;
            return null;
          }
        });
        for (const f of fetched) {
          if (!f) continue;
          const list = assetBlobs.get(f.packId) ?? [];
          list.push({ rel: f.rel, blob: f.blob });
          assetBlobs.set(f.packId, list);
        }
      }
      if (opts?.includeImages) {
        const mod = await import("jszip");
        const JSZip = (mod as { default?: unknown }).default ?? mod;
        const zip = new (JSZip as any)();
        zip.file("bundle.json", JSON.stringify(buildBundle(sources)));
        for (const [packId, blobs] of assetBlobs) {
          for (const { rel, blob } of blobs) zip.file(`assets/${packId}/${rel}`, blob);
        }
        const blob = await zip.generateAsync({ type: "blob" });
        downloadBlob(blob, bundleFileName(sources.length).replace(/\.json$/, ".zip"));
      } else {
        downloadBlob(new Blob([JSON.stringify(buildBundle(sources))], { type: "application/json" }), bundleFileName(sources.length));
      }
      haptic("success");
      const notes = [
        ...(capped.length < nodes.length ? [t("admin.studio.exportCapped", { count: String(EXPORT_MAX_PACKS) })] : []),
        ...(unmanaged > 0 ? [t("admin.studio.exportUnmanaged", { count: String(unmanaged) })] : []),
        ...(skipped > 0 ? [t("admin.studio.exportSkipped", { count: String(skipped) })] : []),
        ...(assetsSkipped > 0 ? [t("admin.studio.assetsSkipped", { count: String(assetsSkipped) })] : []),
        ...(loadFailures.length ? loadFailures.slice(0, 2) : []),
      ];
      toast({
        title: t("admin.toast.exported", { count: String(sources.length) }),
        description: notes.length ? notes.join(" · ") : undefined,
      });
    } catch (err) {
      console.error("Bundle export failed:", err);
      toast({ title: t("admin.toast.exportFailed", { error: errText(err) }), variant: "destructive" });
    }
  }

  /** Draft image/media paths for the bundle zip (read-only listing). */
  async function listDraftAssets(r2Base: string, contentType: string): Promise<string[]> {
    const out: string[] = [];
    for (const folder of contentType === "video" ? ["images", "media"] : ["images"]) {
      const res = await adminApi.listR2Keys(`${r2Base}/${folder}`, undefined, "content");
      for (const item of res.items || []) {
        const rel = item.key.slice(r2Base.length + 1);
        if (!rel || rel.endsWith("/")) continue;
        if (/^(draft|pending|published)\.json$/.test(rel)) continue;
        out.push(rel);
      }
    }
    return out;
  }

  async function runImportChunks(packs: BundlePack[], dryRun: boolean): Promise<BundleImportResult> {
    const aggregate: BundleImportResult = { total: 0, succeeded: 0, failed: 0, ...(dryRun ? { dryRun: true as const } : {}), results: [] };
    // Chunk by count AND payload: data-URI images inflate fast and the
    // import route answers 413 past ~12 MB.
    const entryBytes = (p: BundlePack) =>
      p.body.length + (p.assets?.reduce((n, a) => n + (a.dataUri?.length ?? 0) + (a.text?.length ?? 0), 0) ?? 0);
    let chunk: BundlePack[] = [];
    let chunkBytes = 0;
    const chunks: BundlePack[][] = [];
    for (const p of packs) {
      const size = entryBytes(p);
      if ((chunk.length >= IMPORT_CHUNK_PACKS || chunkBytes + size > IMPORT_CHUNK_BYTES) && chunk.length) {
        chunks.push(chunk);
        chunk = [];
        chunkBytes = 0;
      }
      chunk.push(p);
      chunkBytes += size;
    }
    if (chunk.length) chunks.push(chunk);
    for (const group of chunks) {
      try {
        const res = await adminApi.importPacks(
          group.map((p) => ({
            id: p.id || undefined,
            contentType: p.contentType || undefined,
            title: p.title || undefined,
            language: p.language,
            targetPath: p.targetPath,
            publishedKey: p.publishedKey,
            body: p.body,
            expectedUpdatedAt: p.updatedAt ?? undefined,
            ...(p.assets?.length ? { assets: p.assets } : {}),
          })),
          { dryRun },
        );
        aggregate.total += res.total;
        aggregate.succeeded += res.succeeded;
        aggregate.failed += res.failed;
        aggregate.results.push(...res.results);
      } catch (err) {
        // Transport-level failure (413 over the size cap, network drop):
        // mark this chunk's packs failed inline and continue with the rest
        // instead of discarding the chunks that already applied.
        for (const p of group) {
          aggregate.total += 1;
          aggregate.failed += 1;
          aggregate.results.push({ ok: false, id: p.id || null, title: p.title, error: errText(err) });
        }
      }
    }
    return aggregate;
  }

  async function previewBundleImport(packs: BundlePack[]): Promise<BundleImportResult> {
    return runImportChunks(packs, true);
  }

  async function importBundleContent(packs: BundlePack[]): Promise<BundleImportResult> {
    haptic("light");
    try {
      const aggregate = await runImportChunks(packs, false);
      const updated = aggregate.results.filter((r) => r.ok && r.action === "updated").length;
      const created = aggregate.results.filter((r) => r.ok && r.action === "created").length;
      const failed = aggregate.results.filter((r) => !r.ok);
      if (failed.length === 0) haptic("success");
      else haptic("error");
      toast({
        title: t("admin.studio.importResults", { updated: String(updated), created: String(created), failed: String(failed.length) }),
        description: failed.length
          ? failed.slice(0, 3).map((r) => `${r.title ?? r.id ?? "?"}: ${r.error ?? "?"}`).join("\n")
          : undefined,
        variant: failed.length ? "destructive" : undefined,
      });
      onMutated();
      return aggregate;
    } catch (err) {
      haptic("error");
      console.error("Bundle import failed:", err);
      toast({ title: t("admin.toast.importFailed", { error: errText(err) }), variant: "destructive" });
      throw err;
    }
  }

  // ── Promote (adopt) ───────────────────────────────────────────────────
  async function promote(node: ContentTreeNode) {
    if (!capabilities.publishDirect) return;
    if (!node.r2Key) {
      toast({ title: t("admin.studio.actionNeedsFile", { name: node.name }), variant: "destructive" });
      return;
    }
    setAdopting(true);
    try {
      const res = await adminApi.adoptR2Key(node.r2Key);
      toast({
        title: res.alreadyExisted
          ? t("admin.toast.adoptAlreadyManaged")
          : t("admin.toast.adopted", { id: res.id.slice(0, 8) }),
      });
      autoRebuildForCategory(node.r2Key);
      onPromoted(res.id);
    } catch (err: any) {
      toast({ title: t("admin.toast.adoptFailed", { error: String(err?.message ?? err) }), variant: "destructive" });
    } finally {
      setAdopting(false);
    }
  }

  // ── Staged publish / discard ──────────────────────────────────────────
  // The worker bounds each run (free-plan subrequest cap) and reports the
  // remainder — loop until complete so large staged folders don't publish
  // or discard partially.
  async function publishStaged(target: ContentTreeNode | ContentTreeNode[]) {
    if (!capabilities.publishDirect) return;
    // Accept a whole selection: the batch summary passes every staged node,
    // and the staged keys of each are collected together so one publish run
    // covers the lot. Collapsing to the first node meant a 5-folder selection
    // published one folder and reported success.
    const nodes = Array.isArray(target) ? target : [target];
    const keys = nodes.flatMap(collectStagedKeys);
    if (keys.length === 0) return;
    // Re-entrancy guard. `publishingStaged` is only advisory UI state; two
    // runs (e.g. one from the detail panel, one from the context menu) could
    // overlap, and the first to finish would clear the flag while the second
    // was mid-loop - re-enabling the buttons and producing a bogus
    // "Nothing was published" toast for keys the first run had already moved.
    // The context menu has no disabled state to read, so a second click would
    // otherwise be a completely silent no-op.
    if (publishingStagedRef.current) {
      toast({ title: t("admin.studio.stagedBusy") });
      return;
    }
    publishingStagedRef.current = true;
    setPublishingStaged(true);
    try {
      let published = 0;
      let failed = 0;
      let staleManifest = false;
      // The worker moves only the head of the list it is sent
      // (MAX_PUBLISH_PER_RUN) and reports the rest as `remaining` — so every
      // run must send only the keys still pending. Re-sending the full list
      // re-processed the same head forever (already-moved keys skip silently)
      // and published exactly one batch per manual publish, which is why
      // large folders needed repeated "publish all staged" clicks to finish.
      let pending = [...new Set(keys)];
      const toDst = (staged: string) => staged.startsWith("content-staging/")
        ? `content-files/${staged.slice("content-staging/".length)}`
        : staged;
      const publishedCategories = new Set<string>();
      for (let run = 0; pending.length > 0; run++) {
        const before = pending.length;
        const slice = pending.slice(0, 14);
        const dstToStaged = new Map(slice.map((k) => [toDst(k), k]));
        const res = await callWithRetry(() => adminApi.publishStaged(slice, { deferManifest: true }));
        for (const dst of res.published) publishedCategories.add(dst.replace(/^content-files\//, "").split("/")[0]);
        published += res.published.length;
        // Drop every key with a known outcome so the next run advances to
        // fresh keys: moved keys via the dst→staged mapping, refused/missing
        // keys via the explicit lists newer workers return.
        const finished = new Set<string>();
        for (const dst of res.published) {
          const staged = dstToStaged.get(dst);
          if (staged) finished.add(staged);
        }
        // The Worker counts a key it refused (e.g. a bad first path segment)
        // as `failed` and leaves it staged, but `published` can be 0 while
        // `complete` stays false forever. The old loop broke on the empty
        // array and then toasted "Published 0 file(s)" as if it had worked.
        if (Array.isArray(res.failedKeys)) {
          for (const k of res.failedKeys) finished.add(k);
          failed += res.failedKeys.length;
        } else if (res.failed > 0) {
          // Old worker without per-key lists: the same refused keys are
          // re-reported every run they fall in, so summing would count one
          // bad key N times — take the max instead.
          failed = Math.max(failed, res.failed);
        }
        if (Array.isArray(res.skippedKeys)) {
          for (const k of res.skippedKeys) finished.add(k);
        }
        pending = pending.filter((k) => !finished.has(k));
        if (res.manifestStale) staleManifest = true;
        if (pending.length === 0) break;
        // No forward progress (nothing moved, pending didn't shrink): the
        // remaining keys are stuck against this worker — stop instead of
        // burning the other 40+ runs on the same head.
        if (pending.length >= before) break;
      }
      if (published > 0 || staleManifest) {
        for (const cat of publishedCategories) {
          try {
            let guard = 0;
            for (;;) {
              const regen = await adminApi.regenerateManifest(cat);
              const status = (regen as { details?: Record<string, { status?: string }> })?.details?.[cat]?.status;
              if (status !== "partial" || ++guard >= 24) { if (status !== undefined && status !== "complete") staleManifest = true; break; }
            }
          } catch { staleManifest = true; }
        }
      }
      if (published === 0) {
        toast({
          title: t("admin.studio.publishStagedNone"),
          // Blame the real cause: if keys were refused, say how many, rather
          // than sending the admin to check their folder structure.
          description: failed > 0
            ? t("admin.studio.publishStagedNoneFailed", { n: String(failed) })
            : t("admin.studio.publishStagedNoneDesc"),
          variant: "destructive",
        });
        return;
      }
      // Hitting the run cap without the Worker reporting completion means the
      // folder is only partly published, and the manifest reflects only the
      // runs that did complete. Say so instead of reporting a clean success.
      // `pending` is authoritative for what's left — the Worker's `remaining`
      // is relative to each run's sent list.
      const remaining = pending.length;
      const truncated = remaining > 0 && failed === 0;
      haptic(failed > 0 || truncated || staleManifest ? "warning" : "success");
      toast({
        title: truncated
          ? t("admin.studio.publishStagedTruncated", { n: String(published), left: String(remaining) })
          : t("admin.toast.publishedStaged", { n: String(published) }),
        description: [
          failed > 0 ? t("admin.studio.publishStagedPartial", { n: String(failed) }) : null,
          staleManifest ? t("admin.studio.manifestStaleWarning") : null,
        ].filter(Boolean).join("\n") || undefined,
        variant: failed > 0 || truncated || staleManifest ? "destructive" : "default",
      });
      // One local invalidation, not one rebuild per staged key. This used to
      // be `keys.forEach(k => autoRebuildForCategory(k))`, which issued a
      // full-category rebuild per file - publishing a 200-file staged folder
      // fired 200 regenerate-manifest requests, each a paged list plus a get
      // per JSON in the category. publish-staged already regenerates and bumps
      // the content version server-side on every run.
      invalidateLocalCaches();
      onMutated();
    } catch (err) {
      toast({ title: t("admin.toast.publishStagedFailed", { error: errText(err) }), variant: "destructive" });
    } finally {
      publishingStagedRef.current = false;
      setPublishingStaged(false);
    }
  }
  async function discardStaged(target: ContentTreeNode | ContentTreeNode[]) {
    if (!capabilities.bulkStorage) return;
    const nodes = Array.isArray(target) ? target : [target];
    const keys = nodes.flatMap(collectStagedKeys);
    // A confirmed dialog with no staged keys (selection changed between
    // confirm and run) would otherwise close silently — a destructive action
    // producing zero feedback reads as a dead button.
    if (keys.length === 0) {
      toast({ title: t("admin.studio.discardStagedNone"), description: t("admin.studio.discardStagedNoneDesc") });
      return;
    }
    if (publishingStagedRef.current) {
      toast({ title: t("admin.studio.stagedBusy") });
      return;
    }
    publishingStagedRef.current = true;
    setPublishingStaged(true);
    try {
      let deleted = 0;
      // Same head-of-list batching as publish-staged: the worker deletes the
      // first MAX_DISCARD_PER_RUN of the sent list in order (deletes are
      // idempotent), so each run sends only what is still pending — otherwise
      // every run re-counted the same head and `remaining` never moved.
      let pending = [...new Set(keys)];
      for (let run = 0; run < 50 && pending.length > 0; run++) {
        const res = await callWithRetry(() => adminApi.discardStaged(pending));
        const n = Math.min(res.deleted, pending.length);
        deleted += n;
        pending = pending.slice(n);
        if (pending.length === 0) break;
        if (res.deleted === 0) break;
      }
      const remaining = pending.length;
      // A zero-delete run means the keys were already gone. Reporting that as
      // a green "Discarded 0 file(s)" success, then reloading the whole tree,
      // read as a no-op button. Say what happened instead.
      if (deleted === 0) {
        toast({
          title: t("admin.studio.discardStagedNone"),
          description: t("admin.studio.discardStagedNoneDesc"),
        });
        return;
      }
      const truncated = remaining > 0;
      haptic(truncated ? "warning" : "success");
      toast({
        title: truncated
          ? t("admin.studio.discardStagedPartial", { n: String(deleted), left: String(remaining) })
          : t("admin.toast.discardedStaged", { n: String(deleted) }),
        variant: truncated ? "destructive" : "default",
      });
      onMutated();
    } catch (err) {
      toast({ title: t("admin.toast.discardStagedFailed", { error: errText(err) }), variant: "destructive" });
    } finally {
      publishingStagedRef.current = false;
      setPublishingStaged(false);
    }
  }

  // ── Managed publish / unpublish ───────────────────────────────────────
  async function requestPublish(node: ContentTreeNode, targetPath: string | null, force: boolean) {
    if (!node.cloudObject) return;
    await adminApi.publishDirect(node.cloudObject.id, { ...(targetPath ? { targetPath } : {}), ...(force ? { force: true } : {}) });
    setDialog((d) => ({ ...d, divergedPublish: null }));
    toast({ title: t("admin.content.published") });
    // hybridPublish regenerates the category manifest and bumps the content
    // version itself.
    invalidateLocalCaches();
    onMutated();
  }
  async function publish(node: ContentTreeNode, opts?: { force?: boolean }) {
    // The one mutator in this file that lacked the capability check every
    // other one has. Both call sites gate on canManage today, so this is
    // defence in depth rather than a live hole.
    if (!capabilities.publishDirect) return;
    if (!node.cloudObject) return;
    try {
      // Preserve the object's existing student-facing location: without a
      // targetPath the worker falls back to "<objectId>.<ext>" at the
      // category root, which orphans the file's original folder.
      const targetPath = deriveTargetPath(node) ?? null;
      await requestPublish(node, targetPath, opts?.force === true);
    } catch (err: any) {
      const msg = errText(err);
      if (opts?.force !== true && msg.includes(LIVE_DIVERGED_MARKER)) {
        // The live student file changed since the last publish — publishing
        // blind would delete that change, so ask instead of toasting.
        const targetPath = deriveTargetPath(node) ?? null;
        setDialog((d) => ({ ...d, divergedPublish: { node, targetPath, detail: msg } }));
        return;
      }
      toast({ title: t("admin.toast.publishFailed"), description: String(err?.message ?? err), variant: "destructive" });
    }
  }
  function closeDivergedDialog() {
    if (divergedBusy) return;
    setDialog((d) => ({ ...d, divergedPublish: null }));
  }
  async function confirmDivergedUseLive(node: ContentTreeNode) {
    if (!node.cloudObject || divergedBusy) return;
    setDivergedBusy("live");
    try {
      await adminApi.syncFromLive(node.cloudObject.id);
      haptic("success");
      setDialog((d) => ({ ...d, divergedPublish: null }));
      toast({ title: t("admin.toast.liveLoaded") });
      invalidateLocalCaches();
      onMutated();
    } catch (err) {
      haptic("error");
      toast({ title: t("admin.toast.syncFailed", { error: errText(err) }), variant: "destructive" });
    } finally {
      setDivergedBusy(null);
    }
  }
  async function confirmDivergedForce(node: ContentTreeNode, targetPath: string | null) {
    if (!node.cloudObject || divergedBusy) return;
    setDivergedBusy("force");
    try {
      await requestPublish(node, targetPath, true);
      haptic("success");
    } catch (err: any) {
      haptic("error");
      const msg = errText(err);
      if (msg.includes(LIVE_DIVERGED_MARKER)) {
        const freshTarget = deriveTargetPath(node) ?? null;
        setDialog((d) => ({ ...d, divergedPublish: { node, targetPath: freshTarget, detail: msg } }));
        return;
      }
      toast({ title: t("admin.toast.publishFailed"), description: String(err?.message ?? err), variant: "destructive" });
    } finally {
      setDivergedBusy(null);
    }
  }
  async function unpublish(node: ContentTreeNode) {
    if (!capabilities.publishDirect) return;
    if (!node.cloudObject) return;
    // One unpublish per click: a second request finds nothing published and
    // reports a failure over an unpublish that worked, on the action that takes
    // an item away from students.
    if (unpublishingRef.current) return;
    unpublishingRef.current = true;
    try {
      await adminApi.unpublish(node.cloudObject.id);
      toast({ title: t("admin.toast.unpublished") });
      // The unpublish cascade regenerates the affected manifests.
      invalidateLocalCaches();
      onMutated();
    } catch (err: any) {
      toast({ title: t("admin.toast.unpublishFailed", { error: String(err?.message ?? err) }), variant: "destructive" });
    } finally {
      unpublishingRef.current = false;
    }
  }

  // ── Regenerate manifests ──────────────────────────────────────────────
  async function regenerateManifests() {
    if (!capabilities.bulkStorage) return;
    setRegenerating(true);
    try {
      const res = await adminApi.regenerateManifest("all");
      clearContentCache();
      invalidateContentVersion();
      clearSearchIndex();
      onMutated();
      const results = Object.entries(res.results ?? {});
      const failed = results.filter(([, value]) => !["ok", "empty", "partial"].includes(value));
      const partial = results.filter(([, value]) => value === "partial");
      if (failed.length === 0) {
        if (partial.length) {
          toast({
            title: t("admin.studio.manifestsPartial"),
            description: t("admin.studio.manifestsPartialDesc", { n: String(partial.length) }),
          });
        } else {
          toast({ title: t("admin.toast.manifestsRegenerated") });
        }
      } else {
        toast({ title: t("admin.toast.regeneratedWithErrors", { n: String(failed.length) }), variant: "destructive" });
      }
    } catch (err) {
      toast({ title: t("admin.toast.regenerateFailed", { error: String(err) }), variant: "destructive" });
    } finally {
      setRegenerating(false);
    }
  }

  async function regenerateFolderManifest(prefix: string) {
    if (!capabilities.bulkStorage || !prefix) return;
    setRegenerating(true);
    try {
      let res = await adminApi.regenerateManifest("all", prefix);
      if (!res.ok) throw new Error(t("admin.toast.regenerateFailed", { error: prefix }));
      for (let pass = 1; res.partial && !res.listingTruncated && pass < 20; pass++) {
        res = await adminApi.regenerateManifest("all", prefix);
        if (!res.ok) throw new Error(t("admin.toast.regenerateFailed", { error: prefix }));
      }
      clearContentCache();
      invalidateContentVersion();
      clearSearchIndex();
      onMutated();
      if (res.partial || res.listingTruncated) {
        haptic("warning");
        toast({
          title: t("admin.studio.folderManifestPartial"),
          description: t("admin.studio.folderManifestPartialDesc", { n: String(res.staleFolderCount ?? res.staleFolders?.length ?? 0) }),
        });
      } else {
        haptic("success");
        toast({ title: t("admin.studio.folderManifestRebuilt") });
      }
    } catch (err) {
      haptic("error");
      toast({ title: t("admin.toast.regenerateFailed", { error: String(err) }), variant: "destructive" });
    } finally {
      setRegenerating(false);
    }
  }

  // ── Stable actions object ─────────────────────────────────────────────
  const actions: ContentActions = React.useMemo(() => ({
    openNewFileDialog,
    openNewFolderDialog,
    openRenameDialog,
    closePathDialog,
    submitPathDialog,
    openDeleteDialog,
    closeDeleteDialog,
    confirmDelete,
    openConvertDialog,
    closeConvertDialog,
    openMoveDialog,
    closeMoveDialog,
    confirmMove,
    duplicate,
    download,
    downloadFolder,
    exportPacks,
    previewBundleImport,
    importBundleContent,
    promote,
    publishStaged,
    discardStaged,
    publish,
    closeDivergedDialog,
    confirmDivergedUseLive,
    confirmDivergedForce,
    divergedBusy,
    unpublish,
    regenerateManifests,
    regenerateFolderManifest,
    regenerating,
    adopting,
    backfill,
    backfilling,
    backfillProgress,
    cancelBackfill,
    gcOrphans,
    gcRunning,
    gcProgress,
    cancelGc,
    publishingStaged,
    mutating,
  }), [capabilities, onMutated, onPromoted, adopting, regenerating, backfilling, gcRunning, publishingStaged, mutating, divergedBusy, t, toast, router, autoRebuildForCategory]);

  return { actions, dialog, setDialog };
}
