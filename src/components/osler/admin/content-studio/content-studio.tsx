"use client";

/**
 * Content Studio — the revamped admin content management UI.
 *
 *   ┌─────────┬────────────────────────────────────────┬──────────┐
 *   │ Category│ Toolbar (single row: nav, breadcrumbs, │  Detail  │
 *   │ Rail    │ search, filters, Upload/New actions)   │  Panel   │
 *   │         ├────────────────────────────────────────┤          │
 *   │ Library │   File Explorer (grid/list)            │          │
 *   │ Q-Bank  │                                        │          │
 *   │ Flashcrd│                                        │          │
 *   │ OSCE    │                                        │          │
 *   │ Videos  │                                        │          │
 *   └─────────┴────────────────────────────────────────┴──────────┘
 *
 * This file is a slim orchestrator — it owns the studio's *state* (which
 * folder is open, which items are selected, the view mode) and delegates:
 *   - Side effects (API calls, toasts)        → useContentActions hook
 *   - Tree merging                            → buildUnifiedTree helper
 *   - Dialogs                                 → dialogs.tsx
 *   - Sub-views (rail, toolbar, explorer, …)  → sibling components
 *
 * Keeping this file under ~400 lines makes the data-flow easy to follow:
 * state lives here, mutations flow through the hook, rendering flows down
 * to the sub-components.
 */

import { readLocal, writeLocal } from "@/lib/osler/local";
import * as React from "react";
import { useRouter } from "next/navigation";
import { AlertCircle, RefreshCw, Loader2, FolderInput, Copy, UploadCloud, Trash2, X, Archive, FolderTree } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { useShortcutBindings } from "@/hooks/use-shortcuts";
import { matchSingleChordBinding } from "@/components/osler/qbank/shared";
import { OptInBlock, useAutoPrime } from "@/components/osler/admin/opt-in-data";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import {
  adminApi,
  errText,
  type ContentObject,
  type ContentType,
  type AdminCapabilities,
} from "@/components/osler/admin/admin-api";
import { EmptyState } from "@/components/osler/ui-primitives";
import { loadCategoryTree } from "@/lib/osler/content";

import type { ContentTreeNode } from "@/components/osler/admin/content-tree-pane";

import {
  CATEGORIES,
  folderPathOf,
  parentPath,
  pathToBreadcrumbs,
  findFolderNode,
  findNodeInTree,
  type ValidationState,
  type ViewMode,
  type R2Item,
  type UploadProgress, isDraftsFolder, stripKeyspace, studioFolderForKey } from "./types";
import { buildUnifiedTree, countLeaves, keepR2Item } from "./unified-tree";
import { CategoryRail } from "./category-rail";
import { QuestionBanksPanel } from "@/components/osler/admin/question-banks-panel";
import { QbankAnalysisPanel } from "@/components/osler/admin/qbank-analysis-panel";
import {
  Dialog,
  DialogContent,
  DialogTitle,
} from "@/components/ui/dialog";
import { FileExplorer, type ContextMenuActions } from "./file-explorer";
import { DetailPanel } from "./detail-panel";
import { ExplorerToolbar, type StatusFilter } from "./explorer-toolbar";
import { FolderIconDialog } from "./folder-icon-dialog";
import { MyWorkButton } from "./my-work-button";
import { BulkConfirmDialog, type BulkDanger } from "./bulk-confirm-dialog";
import { collectStagedKeys } from "./types";
import { useAdminIdentity } from "@/components/osler/admin/admin-context";
import { useAdminSettings } from "@/components/osler/admin/admin-settings-context";
import type { AdminRecentItem } from "@/components/osler/admin/admin-settings-context";
import { ConvertDialog } from "./convert-dialog";
import { PublishDivergedDialog } from "./publish-diverged-dialog";
import { VerifyFolderDialog } from "./verify-folder-dialog";
import { CopyFolderDialog } from "./copy-folder-dialog";
import { buildPrefix, type ContentCategory } from "./folder-prefix";
import { MoveContentDialog } from "./move-dialog";
import { ImportBundleDialog } from "./import-dialog";
import { PdfImportDialog } from "./pdf-import-dialog";
import { ExportBundleDialog } from "./export-dialog";
import type { BundlePack } from "./bundle";
import { ContentSearchModal } from "./search-modal";
import {
  CONTENT_TYPE_IDS,
  PathInputDialog,
  DeleteConfirmDialog,
  CreateContentDialog,
  UploadDialog,
} from "./dialogs";
import {
  filesToDropped,
  stagedKeyFor,
  uploadStagedFile,
  type DroppedFile,
} from "@/components/osler/admin/content-dropzone";
import { useContentActions } from "./use-content-actions";
import { buildManifestAdminTree } from "./manifest-tree";

// ── Main component ──────────────────────────────────────────────────────────

/**
 * Bounded-concurrency pool: `fn` runs over `items` with at most `size`
 * workers in flight. Used to hydrate R2 listings without firing the whole
 * category set at the Worker at once.
 */
async function pool<T>(items: T[], size: number, fn: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (cursor < items.length) {
      const item = items[cursor++];
      await fn(item);
    }
  });
  await Promise.all(workers);
}

export interface ContentStudioProps {
  capabilities: AdminCapabilities;
  /** Folder to open first (`?folder=` from an editor back-navigation).
   *  Falls back to the last-visited folder, then the root. */
  initialFolder?: string;
}

/** localStorage key for the last-visited studio folder, so an editor's back
 *  button can return exactly where the admin was. */
export const STUDIO_LAST_FOLDER_KEY = "osler-studio-last-folder";

/** True for folder paths the studio can actually open. */
function isValidStudioFolder(path: string): boolean {
  if (!path) return true;
  return /^(qbank|flashcard|osce|library|videos)(\/[^?]*)?$/.test(path);
}

/** Top-level config sections the worker's config PUT accepts. `curriculum` is
 *  deliberately excluded: the Worker forwards it to the dedicated curriculum
 *  document, and echoing the config snapshot here would overwrite live edits
 *  with a stale seed tree. */
const CONFIG_SAVE_KEYS = new Set([
  "site", "engines", "themes", "defaults", "cloud", "email", "wizard", "sync",
  "contentOrder", "folderIcons", "worker", "schemaVersion", "$schema", "$comment",
]);

/** Locate a node's sibling array and its index inside it — needed to swap a
 *  folder/pack with the neighbour above or below it. */
function findSiblings(nodes: ContentTreeNode[], id: string): { siblings: ContentTreeNode[]; index: number } | null {
  for (const node of nodes) {
    if (node.id === id) return { siblings: nodes, index: nodes.indexOf(node) };
    if (node.items) {
      const found = findSiblings(node.items, id);
      if (found) return found;
    }
  }
  return null;
}

export function ContentStudio({ capabilities, initialFolder }: ContentStudioProps) {
  const { t, rtl } = useI18n();
  const { toast } = useToast();
  const router = useRouter();
  // Drives the "My work" panel: only the caller's own content is theirs to
  // act on, so ownership is read from the identity, not from a prop.
  const identity = useAdminIdentity();
  // Editor shortcuts (pinned + recent) for the category rail.
  const { settings: adminSettings, update: updateAdminSettings } = useAdminSettings();

  // Open a shortcut item in the editor (managed `?id=` or raw `?key=`).
  const openShortcutItem = React.useCallback((item: AdminRecentItem) => {
    if (item.rawKey) router.push(`/admin/content/raw?key=${encodeURIComponent(item.rawKey)}`);
    else router.push(`/admin/content?id=${encodeURIComponent(item.id)}`);
  }, [router]);
  const toggleShortcutPin = React.useCallback((item: AdminRecentItem) => {
    const pinned = adminSettings.pinnedItems;
    if (pinned.some((p) => p.id === item.id)) {
      updateAdminSettings("pinnedItems", pinned.filter((p) => p.id !== item.id));
    } else {
      updateAdminSettings("pinnedItems", [{ ...item, at: Date.now() }, ...pinned.filter((p) => p.id !== item.id)].slice(0, 30));
    }
  }, [adminSettings.pinnedItems, updateAdminSettings]);
  const removeShortcutRecent = React.useCallback((id: string) => {
    updateAdminSettings("recentItems", adminSettings.recentItems.filter((r) => r.id !== id), undefined, { silent: true });
  }, [adminSettings.recentItems, updateAdminSettings]);
  // Pinned folders for quick access — plain studio paths ("qbank/cardio"),
  // persisted like pinned items. The drafts overlay is synthetic (no R2
  // path), so it can never be pinned.
  const togglePinFolder = React.useCallback((folder: string) => {
    const normalized = folder.replace(/^\/+|\/+$/g, "");
    if (!normalized || normalized.split("/").includes("__drafts__")) return;
    haptic("selection");
    const pinned = adminSettings.pinnedFolders ?? [];
    if (pinned.includes(normalized)) {
      updateAdminSettings("pinnedFolders", pinned.filter((f) => f !== normalized));
    } else {
      updateAdminSettings("pinnedFolders", [normalized, ...pinned.filter((f) => f !== normalized)].slice(0, 30));
    }
  }, [adminSettings.pinnedFolders, updateAdminSettings]);
  // Icon-dialog state lives above setFolderIcon because that callback reads
  // `iconSaving` in its body and its dependency array — declaring them below
  // is a temporal-dead-zone crash on the first render of the studio.
  const [iconDialogOpen, setIconDialogOpen] = React.useState(false);
  const [iconSaving, setIconSaving] = React.useState(false);
  // Assign (or clear) the open folder's icon and push it to students.
  // The config is read-modify-written because the worker's PUT replaces the
  // whole document, and the manifest rebuild is what actually carries the
  // icon to the app — writing the config alone would leave every student
  // looking at the old glyph until some unrelated content write rebuilt it.
  const setFolderIcon = React.useCallback((folder: string, icon: string | null) => {
    const normalized = folder.replace(/^\/+|\/+$/g, "");
    if (!normalized || iconSaving) return;
    setIconSaving(true);
    void (async () => {
      const cfg = await adminApi.getSiteConfig();
      const base = cfg.folderIcons && typeof cfg.folderIcons === "object" && !Array.isArray(cfg.folderIcons)
        ? cfg.folderIcons as Record<string, string>
        : {};
      const updated = { ...base };
      if (icon) updated[normalized] = icon;
      else delete updated[normalized];
      // The worker's PUT accepts a fixed allowlist; echoing an instance-owned
      // section it does not know would make the save 400.
      const safeCfg = Object.fromEntries(Object.entries(cfg).filter(([key]) => CONFIG_SAVE_KEYS.has(key)));
      await adminApi.putSiteConfig({ ...safeCfg, folderIcons: updated });
      setFolderIcons(updated);
      const category = normalized.split("/")[0];
      let rebuildPending = false;
      if (category) {
        const result = await adminApi.regenerateManifest(category);
        const outcome = result.results?.[category];
        rebuildPending = result.partial === true || (!!outcome && outcome !== "ok");
      }
      haptic("success");
      toast({ title: t(rebuildPending ? "admin.studio.folderIcon.pending" : "admin.studio.folderIcon.saved") });
      setIconDialogOpen(false);
    })().catch((err) => {
      haptic("error");
      toast({ title: t("admin.studio.folderIcon.failed"), description: errText(err), variant: "destructive" });
    }).finally(() => setIconSaving(false));
  }, [iconSaving, t, toast]);

  const railShortcuts = {
    pinned: adminSettings.pinnedItems,
    // The rail is a shortcut strip, not an archive — the full history stays
    // in settings (and feeds pinning), but only the last 5 show so the
    // category tiles are never pushed out of view.
    recent: adminSettings.recentItems.slice(0, 5),
    onOpenItem: openShortcutItem,
    onTogglePin: toggleShortcutPin,
    onRemoveRecent: removeShortcutRecent,
  };

  /**
   * Bulk-storage permission, resolved ONCE and declared before every use.
   *
   * `bulkStorage` is a newer capability than this client, so an older worker
   * omits it entirely. Reading it directly would silently remove every bulk
   * button — adopt, GC, verify, copy — from a full admin the moment the client
   * deployed ahead of the worker. Falling back to `manageUsers` reproduces
   * exactly what those older workers granted (both are `isAdmin` today), so the
   * rollout is invisible and the fallback lives in one place instead of ten.
   */
  const canBulkStorage = capabilities.bulkStorage ?? capabilities.manageUsers;

  // ── Tree state ────────────────────────────────────────────────────────
  const [unifiedObjects, setUnifiedObjects] = React.useState<ContentObject[]>([]);
  const [unifiedR2ByCat, setUnifiedR2ByCat] = React.useState<Record<string, R2Item[]>>({});
  const [unifiedStagedByCat, setUnifiedStagedByCat] = React.useState<Record<string, R2Item[]>>({});
  const [manifestTree, setManifestTree] = React.useState<ContentTreeNode[]>([]);
  const [unifiedLoading, setUnifiedLoading] = React.useState(false);
  // Bumped by retry affordances to re-run the manifest pass: its base deps
  // (loadUnified, t, studioPrimed) are stable for the life of the mount, so
  // without this key a manifest failure could never be retried — the R2-only
  // retry could not heal the half of the tree that comes from manifests.
  const [manifestReloadKey, setManifestReloadKey] = React.useState(0);
  // Manual folder/pack order from the shared admin config. Kept here so both
  // the admin tree (below) and the student manifest (on regenerate) use the
  // same map; the reorder handlers write it back through the config API.
  const [contentOrder, setContentOrder] = React.useState<Record<string, number>>({});
  // Folder icons from the shared config, same key shape as contentOrder. Kept
  // in state so the tree, the toolbar control and the picker all read one
  // map, and a save updates every surface without a reload.
  const [folderIcons, setFolderIcons] = React.useState<Record<string, string>>({});
  // Deferred: the studio's manifest pass + full R2 listing wait for an
  // explicit click (the workspace is unusable without the tree anyway).
  const [studioPrimed, setStudioPrimed] = React.useState(false);
  React.useEffect(() => {
    if (!studioPrimed || !canBulkStorage) return;
    let cancelled = false;
    void adminApi.getSiteConfig()
      .then((cfg) => {
        const map = cfg?.contentOrder;
        if (cancelled || !map || typeof map !== "object" || Array.isArray(map)) return;
        setContentOrder(Object.fromEntries(
          Object.entries(map).filter(([, rank]) => typeof rank === "number" && Number.isFinite(rank)),
        ) as Record<string, number>);
        const icons = cfg?.folderIcons;
        if (icons && typeof icons === "object" && !Array.isArray(icons)) {
          setFolderIcons(Object.fromEntries(
            Object.entries(icons).filter(([, name]) => typeof name === "string"),
          ) as Record<string, string>);
        }
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [studioPrimed, canBulkStorage]);
  const [statusFilter, setStatusFilter] = React.useState<StatusFilter>("all");
  const [r2Missing, setR2Missing] = React.useState(false);
  /** Irreversible bulk operations confirm first. `backfill` and `gcOrphans`
   *  walk the whole bucket with no undo; the toolbar used to fire them
   *  straight from an overflow menu. */
  const [bulkDanger, setBulkDanger] = React.useState<BulkDanger | null>(null);

  // ── Navigation state ──────────────────────────────────────────────────
  // Opens where the admin last was: explicit `?folder=` first (editor back
  // navigation), then the last-visited folder, then the root — so editing
  // several files in one folder is back-and-forth, not drill-down each time.
  const [activeFolder, setActiveFolder] = React.useState<string>(() => {
    if (initialFolder && isValidStudioFolder(initialFolder)) return initialFolder;
    const last = readLocal(STUDIO_LAST_FOLDER_KEY) ?? "";
    return isValidStudioFolder(last) ? last : "";
  });
  React.useEffect(() => {
    writeLocal(STUDIO_LAST_FOLDER_KEY, activeFolder);
  }, [activeFolder]);
  const [verifyOpen, setVerifyOpen] = React.useState(false);
  const [copyOpen, setCopyOpen] = React.useState(false);
  const [history, setHistory] = React.useState<string[]>(() => [activeFolder]);
  const [historyIdx, setHistoryIdx] = React.useState(0);

  // ── UI state ──────────────────────────────────────────────────────────
  const [viewMode, setViewModeState] = React.useState<ViewMode>(() => {
    return (readLocal("osler-studio-view-mode") as ViewMode) || "grid";
  });

  const setViewMode = React.useCallback((m: ViewMode) => {
    setViewModeState(m);
    writeLocal("osler-studio-view-mode", m);
  }, []);

  const [search, setSearch] = React.useState("");
  const [searchModalOpen, setSearchModalOpen] = React.useState(false);
  const [selectedIds, setSelectedIds] = React.useState<Set<string>>(new Set());
  const [validationStates, setValidationStates] = React.useState<Map<string, ValidationState>>(new Map());
  // Collapsible side panels — persisted to localStorage so the choice
  // survives reloads. Both default to open.
  const [railOpen, setRailOpen] = React.useState(() => readLocal("osler-studio-rail-open") !== "0");
  const [detailOpen, setDetailOpen] = React.useState(() => readLocal("osler-studio-detail-open") !== "0");
  const [mobileRailOpen, setMobileRailOpen] = React.useState(false);
  const [mobileDetailOpen, setMobileDetailOpen] = React.useState(false);
  React.useEffect(() => {
    writeLocal("osler-studio-rail-open", railOpen ? "1" : "0");
  }, [railOpen]);
  React.useEffect(() => {
    writeLocal("osler-studio-detail-open", detailOpen ? "1" : "0");
  }, [detailOpen]);

  // ── Dialog state (create / upload) ────────────────────────────────────
  const [createOpen, setCreateOpen] = React.useState(false);
  /** Preset type for the create dialog — only used by the ?create=<type>
   *  deep link (e.g. the exams dialog's "Create an exam pack" CTA). */
  const [createType, setCreateType] = React.useState<ContentType | undefined>(undefined);
  const [uploadOpen, setUploadOpen] = React.useState(false);
  /** The D1 question-bank registry. A bank is not a folder, so it opens its own
   *  surface from the rail rather than a tree. */
  const [banksOpen, setBanksOpen] = React.useState(false);
  const [importOpen, setImportOpen] = React.useState(false);
  const [pdfImportOpen, setPdfImportOpen] = React.useState(false);
  const [exportOpen, setExportOpen] = React.useState(false);
  /** Nodes the export dialog will bundle (set by whichever entry opened it). */
  const [exportNodes, setExportNodes] = React.useState<ContentTreeNode[]>([]);
  const [importPreload, setImportPreload] = React.useState<BundlePack[] | null>(null);
  const openExportDialog = React.useCallback((nodes: ContentTreeNode | ContentTreeNode[]) => {
    haptic("selection");
    setExportNodes(Array.isArray(nodes) ? nodes : [nodes]);
    setExportOpen(true);
  }, []);

  // ?create=<type> deep link — mount-time only, the param is consumed and
  // stripped so a browser refresh never re-opens the dialog surprise-style.
  const didConsumeCreateParam = React.useRef(false);
  React.useEffect(() => {
    if (didConsumeCreateParam.current) return;
    didConsumeCreateParam.current = true;
    const param = new URLSearchParams(window.location.search).get("create");
    if (!param) return;
    if (param) {
      const type = CONTENT_TYPE_IDS.find((t) => t === param);
      if (type) {
        setCreateType(type);
        setCreateOpen(true);
      }
    }
    router.replace("/admin/content/");
  }, []);

  // ── Staged-upload overlap ─────────────────────────────────────────────
  // A folder upload that mirrors the library layout (e.g. an edited
  // qbank/Family tree) lands in staging next to packs it overlaps. Publishing
  // the staged copies would fork them; instead, offer the matching drafts
  // for update through the bundle import preview.
  const checkStagedOverlap = React.useCallback(async (keys: string[]) => {
    const packKeys = keys
      .filter((k) => k.startsWith("content-staging/") && /\.(json|md|html?)$/i.test(k) && !/\.meta\.json$/i.test(k))
      .slice(0, 50);
    if (!packKeys.length) return;
    const matches: { stagedKey: string; object: { id: string; title: string | null; content_type: string; updated_at: number } }[] = [];
    for (const stagedKey of packKeys) {
      const counterpart = stagedKey.replace(/^content-staging\//, "content-files/");
      try {
        const res = await adminApi.lookupByR2Key(counterpart);
        if (res.found && res.object) {
          matches.push({ stagedKey, object: res.object });
        }
      } catch {}
    }
    if (!matches.length) return;
    const entries: BundlePack[] = [];
    for (const m of matches) {
      try {
        const { body } = await adminApi.getR2Content(m.stagedKey);
        if (typeof body === "string" && body) {
          entries.push({
            id: m.object.id,
            contentType: m.object.content_type,
            title: m.object.title ?? "",
            language: "en",
            targetPath: null,
            publishedKey: null,
            status: "",
            updatedAt: m.object.updated_at ?? null,
            body,
          });
        }
      } catch {}
    }
    if (!entries.length) return;
    setImportPreload(entries);
    setImportOpen(true);
    toast({
      title: t("admin.studio.overlapFound", { count: String(entries.length) }),
    });
  }, [t, toast]);
  // Live progress of a direct-staging drag-and-drop upload.
  const [uploadJob, setUploadJob] = React.useState<UploadProgress | null>(null);

  // Generation guard — overlapping reloads (refresh while a background pass
  // is still running) must not let the older pass overwrite newer state.
  const loadGen = React.useRef(0);
  // Mirror of the open folder for hydration prioritization only (kept out of
  // the callback deps so navigating never re-triggers a full reload).
  const activeFolderRef = React.useRef(activeFolder);
  activeFolderRef.current = activeFolder;

  // ── Load unified tree (managed objects + loose R2 keys) ──────────────
  //
  // Manifests paint first (see the mount effect below — memoized in
  // content.ts, so revisits skip the network). This pass then hydrates the
  // heavier R2 state progressively: the open category's content-files first
  // with bounded concurrency, merging each category into the tree as it
  // resolves instead of waiting for the slowest one. The rarely-populated
  // content-staging scope fills in on a deferred second pass so it never
  // blocks the interactive tree.
  const loadUnified = React.useCallback(async ({ background = false }: { background?: boolean } = {}) => {
    const gen = ++loadGen.current;
    const alive = () => gen === loadGen.current;
    if (!background) setUnifiedLoading(true);
    setR2Missing(false);
    try {
      const res = await adminApi.listAllContent("all");
      if (!alive()) return;
      setUnifiedObjects(res);

      // Fetch loose R2 keys per category so folders created via `.keep`
      // markers and files outside the managed set still render. Follows the
      // cursor so categories with many keys don't silently truncate.
      if (canBulkStorage) {
        const activeCat = activeFolderRef.current.split("/")[0] || null;
        const ordered = [...CATEGORIES].sort((a, b) =>
          a.folder === activeCat ? -1 : b.folder === activeCat ? 1 : 0);
        const collect = async (
          folder: string,
          scope: "content-files" | "content-staging",
        ): Promise<R2Item[] | null> => {
          const items: R2Item[] = [];
          let cursor: string | undefined;
          for (let page = 0; page < 10; page++) {
            let listed;
            try {
              listed = await adminApi.listR2Keys(folder, cursor, scope);
            } catch (err: any) {
              if (err?.status === 503) setR2Missing(true);
              return null;
            }
            if (!alive()) return null;
            // Asset folders (images/, assets/, media/) reach the tree through
            // their owning pack. Skipping the ~87% of keys that are images
            // here halves both payload and the tree-builder work.
            items.push(...(listed.items || []).filter(keepR2Item));
            if (!listed.cursor) break;
            cursor = listed.cursor;
          }
          return items;
        };
        // Pass 1 — content-files, two categories at a time, hydrating each
        // into the tree the moment it resolves.
        await pool(ordered, 2, async (cat) => {
          const items = await collect(cat.folder, "content-files");
          if (items && alive()) {
            setUnifiedR2ByCat((prev) => ({ ...prev, [cat.folder]: items }));
          }
        });
        if (!alive()) return;
        if (!background) setUnifiedLoading(false);
        // Pass 2 — staging scope (rarely populated) fills in right after.
        await pool(ordered, 2, async (cat) => {
          const items = await collect(cat.folder, "content-staging");
          if (items && alive()) {
            setUnifiedStagedByCat((prev) => ({ ...prev, [cat.folder]: items }));
          }
        });
      }
    } catch (err: any) {
      if (err?.status === 503) {
        setR2Missing(true);
        setUnifiedObjects([]);
        setUnifiedR2ByCat({});
        setUnifiedStagedByCat({});
        return;
      }
      toast({ title: t("admin.toast.failedLoadContent"), variant: "destructive" });
    } finally {
      // A stale generation must never clear a newer run's spinner.
      if (!background && alive()) setUnifiedLoading(false);
    }
  }, [canBulkStorage, toast, t]);

  React.useEffect(() => {
    if (!studioPrimed) return;
    let cancelled = false;

    async function loadManifestFirst() {
      const results = await Promise.all(
        CATEGORIES.map(async (category) => {
          try {
            const nodes = await loadCategoryTree(category.contentType as Parameters<typeof loadCategoryTree>[0]);
            return { category, nodes };
          } catch {
            return null;
          }
        }),
      );
      const roots = results
        .filter((result): result is NonNullable<typeof result> => result !== null)
        .map(({ category, nodes }) => buildManifestAdminTree(category.folder, t(category.labelKey as any), nodes));

      if (cancelled) return;
      if (roots.length > 0) {
        setManifestTree(roots);
        setUnifiedLoading(false);
      }
      void loadUnified({ background: roots.length > 0 });
    }

    void loadManifestFirst();
    return () => { cancelled = true; };
  }, [loadUnified, t, studioPrimed, manifestReloadKey]);

  // ── Build the unified tree ────────────────────────────────────────────
  const unifiedTree = React.useMemo(() => {
    const typeToCat: Record<string, string> = {
      quiz: "qbank", bank: "qbank", written: "qbank", mixed: "qbank",
      flashcard: "flashcard", osce: "osce",
      library: "library", video: "videos",
      // Exam packs never publish (students get them through /v1/exams with
      // the answer key stripped, or via conversion to quiz/bank), so they own
      // no R2 prefix of their own — without a home here they'd fall into an
      // unconsumed "exam" bucket and drop out of every category tree. They
      // surface where they convert to: qbank's drafts rail.
      exam: "qbank",
    };
    const managedByCat = new Map<string, ContentObject[]>();
    for (const obj of unifiedObjects) {
      const cat = typeToCat[obj.content_type] ?? obj.content_type;
      if (!managedByCat.has(cat)) managedByCat.set(cat, []);
      managedByCat.get(cat)!.push(obj);
    }

    // Progressive swap: a category's unified tree replaces its manifest
    // part the moment its own R2 walk resolves — the Studio paints
    // manifests first, then per-category R2 state, instead of holding the
    // whole tab on an all-or-nothing flip.
    return CATEGORIES.map((cat) => {
      const r2 = unifiedR2ByCat[cat.folder];
      if (r2) {
        return {
          id: `unified-root-${cat.folder}`,
          name: t(cat.labelKey as any),
          kind: "folder" as const,
          items: buildUnifiedTree(
            cat.folder,
            cat.contentType,
            r2,
            unifiedStagedByCat[cat.folder] ?? [],
            managedByCat.get(cat.folder) ?? [],
            statusFilter,
            t(cat.labelKey as any),
            contentOrder,
            folderIcons,
          ),
        };
      }
      return (
        manifestTree.find((n) => n.id === `unified-root-${cat.folder}`) ?? {
          id: `unified-root-${cat.folder}`,
          name: t(cat.labelKey as any),
          kind: "folder" as const,
          items: [] as ContentTreeNode[],
        }
      );
    });
  }, [manifestTree, unifiedObjects, unifiedR2ByCat, unifiedStagedByCat, statusFilter, contentOrder, folderIcons, t]);

  // ── Derived: current category + path ──────────────────────────────────
  const { currentCategory, currentPathWithinCat } = React.useMemo(() => {
    if (!activeFolder) return { currentCategory: null, currentPathWithinCat: "" };
    const parts = activeFolder.split("/");
    const cat = CATEGORIES.find((c) => c.folder === parts[0]) ?? null;
    return { currentCategory: cat, currentPathWithinCat: parts.slice(1).join("/") };
  }, [activeFolder]);

  // ── Derived: items in the current folder ──────────────────────────────
  const currentFolderItems = React.useMemo<ContentTreeNode[]>(() => {
    if (!activeFolder) {
      // "All categories" — show the 5 category tiles as folder entries
      return CATEGORIES.map((cat) => ({
        id: `unified-root-${cat.folder}`,
        name: t(cat.labelKey as any),
        kind: "folder" as const,
        r2Key: `content-files/${cat.folder}`,
        items: unifiedTree.find((n) => n.id === `unified-root-${cat.folder}`)?.items ?? [],
      })) as ContentTreeNode[];
    }
    const node = findFolderNode(unifiedTree, currentCategory!.folder, currentPathWithinCat);
    return node?.items ?? [];
  }, [activeFolder, unifiedTree, currentCategory, currentPathWithinCat, t]);

  // ── Derived: filtered + counts + selected ─────────────────────────────
  const filteredItems = React.useMemo(() => {
    if (!search.trim()) return currentFolderItems;
    const q = search.toLowerCase();
    return currentFolderItems.filter((n) => n.name.toLowerCase().includes(q));
  }, [currentFolderItems, search]);

  const counts = React.useMemo(() => {
    const out: Record<string, number> = {};
    let total = 0;
    for (const cat of CATEGORIES) {
      const root = unifiedTree.find((n) => n.id === `unified-root-${cat.folder}`);
      const count = root ? countLeaves(root) : 0;
      out[cat.folder] = count;
      total += count;
    }
    out.__total = total;
    return out;
  }, [unifiedTree]);

  const selectedNodes = React.useMemo(
    () => selectedIds.size === 0
      ? []
      : Array.from(selectedIds).map((id) => findNodeInTree(unifiedTree, id)).filter((n): n is ContentTreeNode => n != null),
    [unifiedTree, selectedIds],
  );

  // Tree view mode renders the full category hierarchy (not just the current
  // folder's children). At the root level it shows every category; once a
  // category is active it narrows to that category's tree.
  const treeViewRoots = React.useMemo(() => {
    if (!currentCategory) return unifiedTree;
    return unifiedTree.filter((n) => n.id === `unified-root-${currentCategory.folder}`);
  }, [unifiedTree, currentCategory]);

  // ── Auto-validate managed objects (automation) ────────────────────────
  // Validation runs with a small concurrency pool. Each call is a Worker
  // round-trip that re-reads + validates the draft body server-side, so a
  // sequential loop turns a folder with many managed files into a long
  // serial waterfall — the pool keeps badge fill-in fast without
  // stampeding the Worker with all requests at once.
  React.useEffect(() => {
    if (!capabilities.manageContent) return;
    // Library articles (.md) aren't JSON — the server validator only checks
    // JSON pack shapes, so validating them here would flag every article
    // invalid. Skip them; the editor's markdown preview is the check.
    const managedInView = currentFolderItems.filter(
      (n) => n.managed && n.cloudObject && n.cloudObject.content_type !== "library"
    );
    if (managedInView.length === 0) return;

    setValidationStates((prev) => {
      const next = new Map(prev);
      for (const n of managedInView) {
        if (!next.has(n.id)) next.set(n.id, "checking");
      }
      return next;
    });

    let cancelled = false;
    let cursor = 0;
    async function validateNext() {
      while (!cancelled && cursor < managedInView.length) {
        const n = managedInView[cursor++];
        if (!n.cloudObject) continue;
        try {
          const res = await adminApi.validateContent(n.cloudObject.id);
          if (cancelled) return;
          setValidationStates((prev) => {
            const next = new Map(prev);
            next.set(n.id, res.errors.length === 0 ? "valid" : "invalid");
            return next;
          });
        } catch {
          if (cancelled) return;
          setValidationStates((prev) => {
            const next = new Map(prev);
            next.delete(n.id);
            return next;
          });
        }
      }
    }
    const workers = Array.from(
      { length: Math.min(4, managedInView.length) },
      () => validateNext(),
    );
    void Promise.all(workers);
    return () => { cancelled = true; };
  }, [currentFolderItems, capabilities.manageContent]);

  // ── Actions hook (side effects) ───────────────────────────────────────
  const { actions, dialog, setDialog } = useContentActions({
    capabilities: { ...capabilities, bulkStorage: canBulkStorage },
    onMutated: () => { setSelectedIds(new Set()); loadUnified(); },
    onPromoted: (id) => router.push(`/admin/content?id=${encodeURIComponent(id)}`),
    onConverted: (id) => router.push(`/admin/content?id=${encodeURIComponent(id)}`),
  });

  // ── Navigation handlers ───────────────────────────────────────────────
  function navigateTo(path: string) {
    if (path === activeFolder) return;
    const newHistory = history.slice(0, historyIdx + 1).concat(path);
    setHistory(newHistory);
    setHistoryIdx(newHistory.length - 1);
    setActiveFolder(path);
    setSelectedIds(new Set());
    setSearch("");
  }
  /** Navigate the explorer to the folder holding a recent item's file.
   *  Entries recorded before the folder was stored gain it on next open. */
  function goToItemFolder(item: AdminRecentItem) {
    const folder = item.folder ?? (item.rawKey ? studioFolderForKey(item.rawKey) : null);
    if (!folder) return;
    haptic("selection");
    navigateTo(folder);
  }
  function goBack() {
    if (historyIdx <= 0) return;
    const newIdx = historyIdx - 1;
    setHistoryIdx(newIdx);
    setActiveFolder(history[newIdx]);
    setSelectedIds(new Set());
    setSearch("");
  }
  function goForward() {
    if (historyIdx >= history.length - 1) return;
    const newIdx = historyIdx + 1;
    setHistoryIdx(newIdx);
    setActiveFolder(history[newIdx]);
    setSelectedIds(new Set());
    setSearch("");
  }
  function goUp() {
    if (!activeFolder) return;
    const parent = parentPath(currentPathWithinCat);
    if (parent === currentPathWithinCat) return;
    const newPath = currentCategory ? `${currentCategory.folder}${parent ? "/" + parent : ""}` : "";
    navigateTo(newPath);
  }

  // ── Selection / open handlers ─────────────────────────────────────────
  function handleOpenFolder(node: ContentTreeNode) {
    navigateTo(folderPathOf(node));
  }
  function handleOpen(node: ContentTreeNode) {
    haptic("selection");
    if (node.managed && node.cloudObject) {
      router.push(`/admin/content?id=${encodeURIComponent(node.cloudObject.id)}`);
    } else if (node.r2Key) {
      router.push(`/admin/content/raw?key=${encodeURIComponent(node.r2Key)}`);
    }
  }
  /**
   * Seamless drag-and-drop into an open folder: files dropped on the explorer
   * (or on a folder tile) are staged directly into content-staging/<target>/
   * with an inline progress overlay, then the tree reloads and the explorer
   * navigates into the resolved folder so the files appear right where they
   * landed. Falls back to the upload dialog when no folder resolved.
   */
  async function handleDropFiles(
    files: File[],
    paths: Map<File, string>,
    targetPath?: string,
  ) {
    if (!canBulkStorage) return;
    haptic("light");
    const dest = (targetPath || activeFolder || "").trim();
    if (!dest || dest.split("/").includes("__drafts__")) {
      setUploadOpen(true);
      return;
    }

    let dropped: DroppedFile[];
    try {
      dropped = await filesToDropped(files, paths);
    } catch (err) {
      toast({ title: t("admin.toast.failedReadFiles"), description: errText(err), variant: "destructive" });
      return;
    }
    // Deduplicate by the exact staging key a re-drop would overwrite.
    const seen = new Set<string>();
    const unique = dropped.filter((d) => {
      try {
        const k = stagedKeyFor(d, dest);
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      } catch {
        return false;
      }
    });
    if (unique.length === 0) return;

    setUploadJob({ done: 0, total: unique.length, dest });
    let done = 0;
    let failed = 0;
    for (const d of unique) {
      try {
        await uploadStagedFile(d, dest, (fraction) => setUploadJob({ done, total: unique.length, dest, fraction }));
        done += 1;
      } catch {
        failed += 1;
      }
      setUploadJob({ done, total: unique.length, dest });
    }
    setUploadJob(null);

    if (failed === 0) {
      toast({ title: t("admin.studio.dropStaged", { n: done, dest: `content-staging/${dest}/` }) });
    } else if (done > 0) {
      toast({ title: t("admin.studio.dropStagedPartial", { ok: done, total: unique.length, fail: failed }), variant: "destructive" });
    } else {
      toast({ title: t("admin.studio.dropFailed"), variant: "destructive" });
    }

    if (dest !== activeFolder) navigateTo(dest);
    loadUnified();
  }

  // ── Global Keyboard Shortcuts ─────────────────────────────────────────
  const studioBindings = useShortcutBindings();
  React.useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      // A focused child (the file explorer's own key handling, a dialog) may
      // already have acted on this key. React attaches its listeners at the
      // root container, so those run BEFORE this window-level listener, and
      // running the same action twice opens two dialogs.
      if (e.defaultPrevented) return;
      const activeEl = document.activeElement;
      const isInput = activeEl && (
        activeEl.tagName === "INPUT" ||
        activeEl.tagName === "TEXTAREA" ||
        activeEl.tagName === "SELECT" ||
        (activeEl as HTMLElement).isContentEditable
      );

      // admin.palette (Ctrl+K / ⌘K by default) -> Search Modal. Resolved
      // against the user's bindings so the shortcut is remappable like the
      // rest of the app; the studio's own search surface is what opens.
      if (matchSingleChordBinding(e, studioBindings, "admin") === "admin.palette") {
        e.preventDefault();
        setSearchModalOpen(true);
        return;
      }

      // Global shortcuts active when not typing in an input
      if (!isInput) {
        // Alt+Arrow -> history navigation. The toolbar tooltips advertised
        // these before they existed; the arrow keys are the natural gesture
        // and the nav buttons sit right there, so honour them.
        if (e.altKey) {
          if (e.key === "ArrowLeft") { e.preventDefault(); goBack(); return; }
          if (e.key === "ArrowRight") { e.preventDefault(); goForward(); return; }
          if (e.key === "ArrowUp") { e.preventDefault(); goUp(); return; }
        }

        // plain F5 is the browser's reload key and is left alone. Hijacking it
        // to re-fetch R2 listings broke the universal "the page looks stale,
        // hit F5" reflex, and it behaved inconsistently because the handler is
        // gated on not-typing-in-an-input. The status-bar Refresh button is the
        // explicit affordance.

        // Alt+1 / Alt+2 / Alt+3 -> View mode
        if (e.altKey && e.key === "1") {
          e.preventDefault();
          setViewMode("tree");
          return;
        }
        if (e.altKey && e.key === "2") {
          e.preventDefault();
          setViewMode("grid");
          return;
        }
        if (e.altKey && e.key === "3") {
          e.preventDefault();
          setViewMode("list");
          return;
        }

        // Ctrl+N -> New content
        if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === "n" || e.key === "N")) {
          e.preventDefault();
          if (capabilities.manageUsers) setCreateOpen(true);
          return;
        }

        // Ctrl+Shift+N -> New folder
        if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === "n" || e.key === "N")) {
          e.preventDefault();
          if (canBulkStorage) {
            actions.openNewFolderDialog(activeFolder.endsWith("/__drafts__") ? "" : activeFolder);
          }
          return;
        }

        // Ctrl+U -> Upload
        if ((e.ctrlKey || e.metaKey) && (e.key === "u" || e.key === "U")) {
          e.preventDefault();
          if (canBulkStorage) setUploadOpen(true);
          return;
        }

        // F2 -> Rename selected.
        // The file explorer ALSO binds F2 on its focused row. Two handlers
        // on the same key meant a press with the list focused opened the
        // rename dialog twice; the explorer owns the key (it knows the
        // cursor row), and `openRenameDialog` holds the drafts/managed
        // guards that used to be duplicated here.
        if (e.key === "F2" && selectedNodes.length === 1 && capabilities.manageUsers) {
          e.preventDefault();
          actions.openRenameDialog(selectedNodes[0]);
          return;
        }

        // Ctrl+M -> Move selected. Meta+M is excluded: on macOS it is the OS
        // minimize-window accelerator, and preventDefault cannot stop it, so
        // binding it there just swallowed the keypress and opened nothing.
        if (e.ctrlKey && (e.key === "m" || e.key === "M") && selectedNodes.length > 0 && capabilities.manageUsers) {
          e.preventDefault();
          actions.openMoveDialog(selectedNodes);
          return;
        }
      }
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [actions, activeFolder, selectedNodes, setViewMode, canBulkStorage, studioBindings]);

  // ── Context menu actions (wire the hook into the explorer's shape) ────
  // Irreversible bulk operations confirm first (see `bulkDanger` above).
  // The dialog stays mounted until the action settles, so its own busy state
  // is the thing that reports progress. It used to be dismissed in the same
  // click that started the work, which made the `busy` prop dead and left the
  // operation running with no visible feedback at all.
  const [bulkRunning, setBulkRunning] = React.useState(false);
  /** Nodes a confirmed bulk op will act on. Held explicitly because the
   *  detail panel and context menu pass their own target, which is not always
   *  the current selection. */
  const [bulkNodes, setBulkNodes] = React.useState<ContentTreeNode[]>([]);
  const requestBulkConfirm = React.useCallback(
    (kind: BulkDanger) => (nodes?: ContentTreeNode | ContentTreeNode[]) => {
      setBulkNodes(nodes ? (Array.isArray(nodes) ? nodes : [nodes]) : []);
      setBulkDanger(kind);
    },
    [],
  );
  // Only a published folder below a category has a student-facing order. A
  // category tile, a staged pack or the drafts overlay has no manifest node
  // to move, so reordering it would toast success while doing nothing.
  const isReorderable = (node: ContentTreeNode): boolean =>
    node.kind === "folder" && !isDraftsFolder(node) &&
    !!node.r2Key?.startsWith("content-files/") && stripKeyspace(node.r2Key).includes("/");

  // Reorder is hidden while searching: the explorer shows a filtered list but
  // ranks are assigned from the full tree, so a search-active move would swap
  // with a sibling the admin cannot see.
  const canReorder = canBulkStorage && !search.trim();
  const canMove = (node: ContentTreeNode, delta: number): boolean => {
    if (!canReorder || !isReorderable(node)) return false;
    const found = findSiblings(unifiedTree, node.id);
    if (!found) return false;
    // Index among reorderable siblings only — files and the drafts folder
    // have no manifest node and must not become invisible swap targets.
    const ranks = found.siblings.filter(isReorderable);
    const pos = ranks.findIndex((n) => n.id === node.id);
    return pos >= 0 && pos + delta >= 0 && pos + delta < ranks.length;
  };

  // One reorder at a time. The config PUT is a whole-document replace, so two
  // overlapping writes would snapshot the same ranks and clobber each other.
  const reorderingRef = React.useRef(false);
  const [reordering, setReordering] = React.useState(false);

  // Reorder a folder/pack among its siblings and persist the resulting ranks.
  // Packs are folders in storage, so this single handler covers both "folder"
  // and "content pack" ordering. The config is read-modify-written because the
  // worker's PUT replaces the whole document; a manifest rebuild then pushes
  // the new order to students on their next hub load.
  const reorderNode = React.useCallback((node: ContentTreeNode, delta: number) => {
    if (reorderingRef.current || !canBulkStorage || search.trim() || !isReorderable(node)) return;
    const found = findSiblings(unifiedTree, node.id);
    if (!found) return;
    const ranks = found.siblings.filter(isReorderable);
    const pos = ranks.findIndex((n) => n.id === node.id);
    const target = pos + delta;
    if (pos < 0 || target < 0 || target >= ranks.length) return;
    reorderingRef.current = true;
    setReordering(true);
    haptic("selection");

    const reordered = [...ranks];
    [reordered[pos], reordered[target]] = [reordered[target], reordered[pos]];

    const rel = stripKeyspace(node.r2Key);
    const category = rel.split("/")[0];
    void (async () => {
      const cfg = await adminApi.getSiteConfig();
      // Build ranks from the config we just read, not the state snapshot this
      // handler captured — another admin tab may have written in between.
      const base = cfg.contentOrder && typeof cfg.contentOrder === "object" && !Array.isArray(cfg.contentOrder)
        ? cfg.contentOrder as Record<string, number>
        : {};
      const updated = { ...base };
      for (let i = 0; i < reordered.length; i++) {
        const sibRel = stripKeyspace(reordered[i].r2Key);
        if (sibRel) updated[sibRel] = i;
      }
      // Prune ranks for folders/packs that no longer exist in this category.
      // Without this, a move or delete leaves orphan keys behind until the
      // worker's 2,000-entry cap makes every later reorder fail with a 400.
      const liveKeys = new Set<string>();
      const collectKeys = (nodes: ContentTreeNode[]) => {
        for (const n of nodes) {
          if (n.r2Key) liveKeys.add(stripKeyspace(n.r2Key));
          if (n.items?.length) collectKeys(n.items);
        }
      };
      // Only prune from an unfiltered view — otherwise ranks for packs whose
      // status is hidden by the current filter would be silently deleted.
      if (statusFilter === "all") {
        collectKeys(unifiedTree);
        for (const key of Object.keys(updated)) {
          if (key.startsWith(`${category}/`) && !liveKeys.has(key)) delete updated[key];
        }
      }
      // The worker's PUT accepts a fixed allowlist; echoing an instance-owned
      // section it does not know would make every reorder 400.
      const safeCfg = Object.fromEntries(Object.entries(cfg).filter(([key]) => CONFIG_SAVE_KEYS.has(key)));
      await adminApi.putSiteConfig({ ...safeCfg, contentOrder: updated });
      // The rank is already persisted here. Apply it locally before the
      // rebuild so a rebuild failure leaves the admin view consistent with
      // what a reload would show.
      setContentOrder(updated);
      let rebuildPending = false;
      if (category) {
        const result = await adminApi.regenerateManifest(category);
        const outcome = result.results?.[category];
        // The no-prefix regenerate response has results[category] =
        // "ok" | "partial" | "incomplete" | "error: <msg>" and NO top-level
        // `partial` (that field only exists on the prefix path). Treat every
        // non-"ok" outcome as pending, so a failed/partial rebuild is never
        // reported as a fully-applied green "Order saved".
        rebuildPending = result.partial === true || (!!outcome && outcome !== "ok");
      }
      haptic("success");
      toast({ title: t(rebuildPending ? "admin.studio.reorder.pending" : "admin.studio.reorder.saved") });
    })().catch((err) => {
      haptic("error");
      toast({ title: t("admin.studio.reorder.failed"), description: errText(err), variant: "destructive" });
    }).finally(() => {
      reorderingRef.current = false;
      setReordering(false);
    });
  }, [unifiedTree, canBulkStorage, search, toast, t]);

  const contextActions: ContextMenuActions = {
    onOpen: handleOpen,
    onRename: actions.openRenameDialog,
    onDelete: actions.openDeleteDialog,
    onMove: (nodes) => actions.openMoveDialog(nodes),
    onDuplicate: actions.duplicate,
    onDownload: actions.download,
    onDownloadFolder: (node) => void actions.downloadFolder(node),
    onExport: (node) => openExportDialog(node),
    onPromote: actions.promote,
    onPublishStaged: actions.publishStaged,
    onDiscardStaged: requestBulkConfirm("discardStaged"),
    // When a folder node is right-clicked, the context menu passes its path.
    // When the empty area is right-clicked, it passes "". We fall back to
    // activeFolder so new files/folders always land in the current directory.
    onNewFile: (path) => actions.openNewFileDialog(
      path || (activeFolder.endsWith("/__drafts__") ? "" : activeFolder)
    ),
    onNewFolder: (path) => actions.openNewFolderDialog(
      path || (activeFolder.endsWith("/__drafts__") ? "" : activeFolder)
    ),
    onNewContent: () => setCreateOpen(true),
    onUpload: () => setUploadOpen(true),
    onSearch: () => setSearchModalOpen(true),
    onSelectAll: () => setSelectedIds(new Set(filteredItems.map((i) => i.id))),
    onConvert: actions.openConvertDialog,
    onPublish: actions.publish,
    // Folder-scoped adoption goes through the same confirm dialog as the
    // whole-bucket sweep; runBulkConfirm derives the prefix from the node.
    onBackfillFolder: (node) => requestBulkConfirm("backfill")(node),
    // Unpublish removes content from every student hub, so it confirms
    // through the same dialog as the other irreversible bucket operations.
    // The BulkConfirmDialog already carries an unpublish variant; it was
    // simply never reached, because this passed the action straight through.
    onUnpublish: (node) => requestBulkConfirm("unpublish")(node),
    onPinFolder: (node) => togglePinFolder(folderPathOf(node)),
    isFolderPinned: (node) => (adminSettings.pinnedFolders ?? []).includes(folderPathOf(node)),
    onMoveUp: canReorder ? (node) => reorderNode(node, -1) : undefined,
    onMoveDown: canReorder ? (node) => reorderNode(node, 1) : undefined,
    canMoveUp: (node) => canMove(node, -1),
    canMoveDown: (node) => canMove(node, 1),
    reordering,
  };

  const runBulkConfirm = React.useCallback(() => {
    const kind = bulkDanger;
    if (!kind) return;
    // Prefer the explicit target; fall back to the selection for the
    // whole-bucket operations that have no per-node target.
    const nodes = bulkNodes.length ? bulkNodes : selectedNodes;
    const work = (async () => {
      if (kind === "backfill") {
        // Folder entry point (context menu) carries its node in bulkNodes;
        // the toolbar entry carries none and sweeps the whole bucket.
        const folder = nodes.find(
          (n) => n.kind === "folder" && n.r2Key?.startsWith("content-files/") && !isDraftsFolder(n),
        );
        const prefix = folder ? `content-files/${stripKeyspace(folder.r2Key)}/` : undefined;
        await actions.backfill(prefix);
      }
      else if (kind === "gcOrphans") await actions.gcOrphans();
      else if (kind === "discardStaged" && nodes.length) await actions.discardStaged(nodes);
      else if (kind === "unpublish" && nodes[0]) await actions.unpublish(nodes[0]);
    })();
    setBulkRunning(true);
    // A rejection here would otherwise be unhandled AND leave bulkRunning
    // stuck true, which pins the dialog open forever.
    void work
      .catch((err) => console.error("bulk operation failed:", err))
      .finally(() => {
        setBulkRunning(false);
        setBulkDanger(null);
        setBulkNodes([]);
      });
  }, [bulkDanger, bulkNodes, actions, selectedNodes]);

  // ── Selection bulk-action bar ─────────────────────────────────────────
  // Multi-select previously only drove the status-bar count. The floating
  // bar below turns it into real bulk operations reusing the same actions
  // as the context menu / detail panel, so large-pack management doesn't
  // require opening items one by one.
  const [bulkBusy, setBulkBusy] = React.useState(false);
  const stagedSelectedCount = React.useMemo(
    () => selectedNodes.flatMap(collectStagedKeys).length,
    [selectedNodes],
  );
  const bulkDuplicate = React.useCallback(async () => {
    if (selectedNodes.length === 0 || bulkBusy) return;
    haptic("light");
    setBulkBusy(true);
    try {
      for (const node of selectedNodes) {
        await actions.duplicate(node);
      }
    } finally {
      setBulkBusy(false);
    }
  }, [selectedNodes, actions, bulkBusy]);

  // ── Render: deferred gate ──────────────────────────────────────────────
  // After every hook so hook order never changes between the prompt and
  // the studio renders. The studio paints its chrome only with a tree
  // behind it, so the prompt replaces the whole workspace; the deep-link
  // shortcut bar stays out of reach until the admin asks for data.
  useAutoPrime(() => { setStudioPrimed(true); setUnifiedLoading(true); });
  if (!studioPrimed) {
    return (
      <OptInBlock
        icon={FolderTree}
        title={t("admin.studio.title")}
        busy={unifiedLoading}
        onAction={() => { setStudioPrimed(true); setUnifiedLoading(true); }}
      />
    );
  }

  // ── Render: R2 not configured ─────────────────────────────────────────
  // Fires only when NOTHING can paint: manifests failed AND no managed/R2
  // data exists. unifiedTree always carries the five category fallback
  // roots, so gating on its length would make this branch unreachable —
  // check the actual data sources instead.
  if (r2Missing && manifestTree.length === 0 && unifiedObjects.length === 0) {
    return (
      <EmptyState
        icon={AlertCircle}
        title={t("admin.content.noR2")}
        description={t("admin.content.noR2Desc")}
        actions={
          <Button
            size="sm"
            variant="outline"
            // Same contract as the r2 banner above: bump the key only — the
            // manifest effect owns the loadUnified call, so overlapping
            // generations can never leave the loading flag armed.
            onClick={() => setManifestReloadKey((k) => k + 1)}
            disabled={unifiedLoading}
          >
            {unifiedLoading ? <Loader2 className="me-1.5 size-3.5 animate-spin" /> : <RefreshCw className="me-1.5 size-3.5" />}
            {t("admin.studio.refresh")}
          </Button>
        }
      />
    );
  }

  const breadcrumbs = currentCategory
    ? pathToBreadcrumbs(currentCategory.folder, t(currentCategory.labelKey as any), currentPathWithinCat)
        .map((crumb) => (crumb.path === "__drafts__"
          ? { ...crumb, label: t("admin.studio.draftsFolder") }
          : crumb))
    : [{ path: "", label: t("admin.studio.breadcrumbRoot") }];

  // Prefill for the rclone-flow dialogs: whatever folder is on screen, so the
  // common case is one click. `__drafts__` is a studio-only overlay, not an R2
  // prefix, so it must never leak into a content-files/ path.
  const folderPrefixPrefill = currentCategory
    ? buildPrefix(currentCategory.folder as ContentCategory, currentPathWithinCat === "__drafts__" ? "" : currentPathWithinCat)
    : undefined;

  // One prop source for both the desktop aside and the mobile sheet — a new
  // action is wired once rather than drifting between two copies.
  const detailPanelProps = {
    selectedNodes,
    categoryContentType: currentCategory?.contentType ?? "library",
    validationStates,
    onOpen: handleOpen,
    onRename: actions.openRenameDialog,
    onDelete: actions.openDeleteDialog,
    onMove: (nodes: ContentTreeNode | ContentTreeNode[]) => actions.openMoveDialog(nodes),
    onMoveUp: contextActions.onMoveUp,
    onMoveDown: contextActions.onMoveDown,
    canMoveUp: contextActions.canMoveUp,
    canMoveDown: contextActions.canMoveDown,
    reordering,
    onDuplicate: actions.duplicate,
    onDownload: actions.download,
    onExport: (nodes: ContentTreeNode | ContentTreeNode[]) => openExportDialog(nodes),
    onConvert: actions.openConvertDialog,
    onPromote: actions.promote,
    onPublishStaged: actions.publishStaged,
    onDiscardStaged: requestBulkConfirm("discardStaged"),
    onPublish: actions.publish,
    onUnpublish: requestBulkConfirm("unpublish"),
    canManage: capabilities.manageUsers,
    busy: actions.publishingStaged,
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* The studio is the one admin hub with no AdminPageFrame, so it has no
          visible h1. Give screen readers the page identity without adding a
          visual header above the toolbar. */}
      <h1 className="sr-only">{t("admin.nav.content")}</h1>

      {/* R2 listing is unreachable (503) but manifests still paint — say so
          above the workspace instead of silently showing a reduced tree.
          Retrying the strip re-runs the manifest pass too, so whichever half
          failed is healed. */}
      {r2Missing && (
        <div className="flex shrink-0 items-center gap-2 border-b border-destructive/30 bg-destructive-soft px-3 sm:px-4 py-2 text-xs text-destructive">
          <AlertCircle className="size-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1">{t("admin.content.noR2Desc")}</span>
          {/* Retry bumps only the manifest-reload key — the manifest effect
              owns the loadUnified call (with the right background flag), so
              two overlapping generations can never arm the loading flag and
              then skip clearing it. */}
          <button
            type="button"
            onClick={() => { haptic("selection"); setManifestReloadKey((k) => k + 1); }}
            className="shrink-0 font-medium underline underline-offset-2 hover:opacity-80"
          >
            {t("admin.studio.refresh")}
          </button>
        </div>
      )}

      {/* Single toolbar - navigation, breadcrumbs, search/filters, and the
          Upload / New folder / New content actions all live in one row. */}
      <ExplorerToolbar
        breadcrumbs={breadcrumbs}
        canGoBack={historyIdx > 0}
        canGoForward={historyIdx < history.length - 1}
        canGoUp={!!currentPathWithinCat}
        onBack={goBack}
        onForward={goForward}
        onUp={goUp}
        onBreadcrumbClick={(path) => {
          const newPath = currentCategory ? `${currentCategory.folder}${path ? "/" + path : ""}` : "";
          navigateTo(newPath);
        }}
        myWork={
          // Review feedback loop: without this, a content author has no signal
          // that a verdict exists on anything they submitted. A toolbar button
          // with a count badge — not a banner, which displaced this whole row.
          identity.user ? (
            <MyWorkButton objects={unifiedObjects} userId={identity.user.id} />
          ) : null
        }
        onOpenSearchModal={() => setSearchModalOpen(true)}
        statusFilter={statusFilter}
        onStatusFilterChange={setStatusFilter}
        viewMode={viewMode}
        onViewModeChange={setViewMode}
        onRefresh={loadUnified}
        loading={unifiedLoading}
        canManage={capabilities.manageUsers}
        onNewFile={() => actions.openNewFileDialog(activeFolder.endsWith("/__drafts__") ? "" : activeFolder)}
        onNewFolder={() => actions.openNewFolderDialog(activeFolder.endsWith("/__drafts__") ? "" : activeFolder)}
        onUpload={() => setUploadOpen(true)}
        onNewContent={() => setCreateOpen(true)}
        onImport={capabilities.manageUsers ? () => setImportOpen(true) : undefined}
        onPdfImport={capabilities.manageUsers ? () => setPdfImportOpen(true) : undefined}
        onRegenerateManifests={canBulkStorage ? actions.regenerateManifests : undefined}
        onRegenerateFolderManifest={
          canBulkStorage && currentCategory && currentPathWithinCat && !currentPathWithinCat.split("/").includes("__drafts__")
            ? () => { if (folderPrefixPrefill) void actions.regenerateFolderManifest(folderPrefixPrefill); }
            : undefined
        }
        regenerating={actions.regenerating}
        onBackfill={canBulkStorage ? requestBulkConfirm("backfill") : undefined}
        backfilling={actions.backfilling}
        backfillProgress={actions.backfillProgress}
        onCancelBackfill={canBulkStorage ? actions.cancelBackfill : undefined}
        onGcOrphans={canBulkStorage ? requestBulkConfirm("gcOrphans") : undefined}
        gcRunning={actions.gcRunning}
        gcProgress={actions.gcProgress}
        onCancelGc={canBulkStorage ? actions.cancelGc : undefined}
        onVerifyFolder={canBulkStorage ? () => setVerifyOpen(true) : undefined}
        onCopyFolder={canBulkStorage ? () => setCopyOpen(true) : undefined}
        railOpen={railOpen}
        onToggleRail={() => {
          if (window.innerWidth < 768) {
            setMobileRailOpen(true);
          } else {
            setRailOpen((v) => !v);
          }
        }}
        detailOpen={detailOpen}
        onToggleDetail={() => {
          if (window.innerWidth < 768) {
            setMobileDetailOpen(true);
          } else {
            setDetailOpen((v) => !v);
          }
        }}
        folderPin={
          activeFolder && !activeFolder.split("/").includes("__drafts__")
            ? {
                pinned: (adminSettings.pinnedFolders ?? []).includes(activeFolder),
                onToggle: () => togglePinFolder(activeFolder),
              }
            : null
        }
        folderIcon={
          activeFolder && !activeFolder.split("/").includes("__drafts__")
            ? {
                icon: folderIcons[activeFolder] ?? null,
                onPick: () => {
                  haptic("selection");
                  setIconDialogOpen(true);
                },
              }
            : null
        }
      />

      <FolderIconDialog
        open={iconDialogOpen}
        onOpenChange={setIconDialogOpen}
        folderPath={activeFolder}
        current={folderIcons[activeFolder] ?? null}
        busy={iconSaving}
        onSelect={(icon) => setFolderIcon(activeFolder, icon)}
      />

      {/* Three-pane layout — all panes are resizable via drag handles.
          Side panes are conditionally rendered based on the collapse
          toggles in the header. When a side pane is collapsed, its
          resize handle is removed too so the center pane fills the space. */}
      <ResizablePanelGroup direction="horizontal" className="flex-1 min-h-0">
        {railOpen && (
          <>
            <ResizablePanel
              id="rail"
              order={1}
              defaultSize={16}
              minSize={10}
              maxSize={25}
              className="hidden md:flex min-h-0 bg-card/30"
            >
              <aside className="h-full w-full border-e border-border bg-card/30">
                <CategoryRail
                  activeFolder={activeFolder || null}
                  onSelect={navigateTo}
                  counts={counts}
                  totalCount={counts.__total ?? 0}
                  onDropFiles={handleDropFiles}
                  onOpenBanks={() => setBanksOpen(true)}
                  banksActive={banksOpen}
                  {...railShortcuts}
                  onOpenItemFolder={(item) => goToItemFolder(item)}
                  pinnedFolders={adminSettings.pinnedFolders ?? []}
                  onOpenFolder={navigateTo}
                  onUnpinFolder={togglePinFolder}
                />
              </aside>
            </ResizablePanel>
            {/* The rail panel is CSS-hidden below md — its drag handle must be
                too, or a dead handle sits in the flex row on phones. */}
            <ResizableHandle className="hidden md:flex" />
          </>
        )}

        <ResizablePanel id="explorer" order={2} minSize={30} className="flex min-h-0 flex-col">
          <section className="flex h-full min-h-0 flex-col">
            <div className="relative flex-1 min-h-0 overflow-hidden">
              {/* The explorer stays mounted across reloads so the last tree
                  stays visible under the refresh overlay. Swapping the whole
                  pane for a spinner blanked the tree on every reload, and the
                  FileExplorer's own loading overlay was unreachable dead code
                  as long as this branch unmounted it. */}
              <FileExplorer
                  items={filteredItems}
                  treeRoots={treeViewRoots}
                  query={search}
                  selectedIds={selectedIds}
                  onSelectionChange={setSelectedIds}
                  onOpen={handleOpen}
                  onOpenFolder={handleOpenFolder}
                  viewMode={viewMode}
                  loading={unifiedLoading}
                  canManage={capabilities.manageUsers}
                  onDropFiles={handleDropFiles}
                  dropTargetPath={activeFolder}
                  uploadJob={uploadJob}
                  contextActions={contextActions}
                />
            </div>

            {/* Selection bulk-action bar — floats above the status bar while
                anything is selected. Same actions as the context menu so
                behavior can't drift between the two surfaces. */}
            {selectedIds.size > 0 && (
              <div className="shrink-0 border-t border-border bg-card/95 px-2 sm:px-3 py-1.5">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="text-xs font-medium text-primary tabular-nums me-1">
                    {t("admin.studio.statusBar.selected", { n: String(selectedIds.size) })}
                  </span>
                  {capabilities.manageUsers && (
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs"
                      disabled={bulkBusy}
                      onClick={() => { haptic("selection"); actions.openMoveDialog(selectedNodes); }}
                    >
                      <FolderInput className="me-1 size-3" />
                      {t("admin.studio.context.move")}
                    </Button>
                  )}
                  {capabilities.manageUsers && (
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs"
                      disabled={bulkBusy}
                      onClick={() => void bulkDuplicate()}
                    >
                      {bulkBusy ? (
                        <Loader2 className="me-1 size-3 animate-spin" />
                      ) : (
                        <Copy className="me-1 size-3" />
                      )}
                      {t("admin.studio.duplicate")}
                    </Button>
                  )}
                  {capabilities.manageUsers && stagedSelectedCount > 0 && (
                    <Button
                      size="sm"
                      className="h-7 text-xs bg-success-soft text-success border border-success/30 hover:bg-success-soft/70 active:bg-success-soft/95"
                      disabled={bulkBusy || actions.publishingStaged}
                      onClick={() => { haptic("light"); void actions.publishStaged(selectedNodes); }}
                    >
                      <UploadCloud className="me-1 size-3" />
                      {t("admin.studio.publishStaged")}
                    </Button>
                  )}
                  {capabilities.manageUsers && (
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs"
                      disabled={bulkBusy}
                      onClick={() => openExportDialog(selectedNodes)}
                    >
                      <Archive className="me-1 size-3" />
                      {t("admin.studio.exportBundle")}
                    </Button>
                  )}
                  {capabilities.manageUsers && (
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs text-destructive border-destructive/30 hover:bg-destructive-soft active:bg-destructive-soft/80 hover:text-destructive"
                      disabled={bulkBusy}
                      onClick={() => { haptic("warning"); actions.openDeleteDialog(selectedNodes); }}
                    >
                      <Trash2 className="me-1 size-3" />
                      {t("admin.studio.batchDelete")}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-7 text-xs text-muted-foreground"
                    onClick={() => { haptic("selection"); setSelectedIds(new Set()); }}
                    aria-label={t("admin.studio.clearSelection")}
                  >
                    <X className="me-1 size-3" />
                    {t("admin.studio.clearSelection")}
                  </Button>
                </div>
              </div>
            )}

            {/* Status bar */}
            <div className="flex shrink-0 items-center gap-2 border-t border-border bg-card px-2 sm:px-3 py-1.5 text-xs text-muted-foreground">
              <span>{t("admin.studio.statusBar.items", { n: String(filteredItems.length) })}</span>
              {selectedIds.size > 0 && (
                <>
                  <span className="hidden sm:inline">·</span>
                  <span className="hidden sm:inline font-medium text-primary">
                    {t("admin.studio.statusBar.selected", { n: String(selectedIds.size) })}
                  </span>
                </>
              )}
              <span className="ms-auto flex items-center gap-1">
                {/* A real button. This was a <span> with a refresh icon in
                    it, so it looked clickable and did nothing. */}
                <button
                  type="button"
                  onClick={() => void loadUnified()}
                  disabled={unifiedLoading}
                  title={t("admin.studio.shortcutRefresh")}
                  className="flex items-center gap-1 rounded px-1 py-0.5 transition-colors hover:bg-muted/60 active:bg-muted/95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-60"
                >
                  {unifiedLoading ? (
                    <Loader2 className="size-3 animate-spin" />
                  ) : (
                    <RefreshCw className="size-3" />
                  )}
                  <span className="hidden sm:inline">{t("admin.studio.refresh")}</span>
                </button>
              </span>
            </div>
          </section>
        </ResizablePanel>

        {detailOpen && (
          <>
            {/* Same dead-handle rule as the rail above on phones. */}
            <ResizableHandle className="hidden md:flex" />
            <ResizablePanel
              id="detail"
              order={3}
              defaultSize={24}
              minSize={15}
              maxSize={40}
              className="hidden md:flex min-h-0 bg-card/30"
            >
              <aside className="h-full w-full border-s border-border bg-card/30">
                <DetailPanel {...detailPanelProps} />
              </aside>
            </ResizablePanel>
          </>
        )}
      </ResizablePanelGroup>

      {/* ── Mobile sheets for side panels ──────────────────────────────── */}
      <Sheet open={mobileRailOpen} onOpenChange={setMobileRailOpen}>
        <SheetContent side={rtl ? "right" : "left"} className="w-72 max-w-[calc(100vw-2rem)] p-0">
          <div className="flex h-full flex-col">
            <div className="h-[calc(3.5rem+var(--osler-top-inset,0px))] shrink-0 border-b border-border flex items-center px-4 osler-titlebar-pt">
              <SheetTitle className="text-sm font-semibold">{t("admin.studio.allCategories")}</SheetTitle>
            </div>
            <div className="flex-1 overflow-y-auto safe-pb">
              <CategoryRail
                activeFolder={activeFolder || null}
                onSelect={(folder) => {
                  navigateTo(folder);
                  setMobileRailOpen(false);
                }}
                counts={counts}
                totalCount={counts.__total ?? 0}
                onDropFiles={handleDropFiles}
                onOpenBanks={() => {
                  setMobileRailOpen(false);
                  setBanksOpen(true);
                }}
                banksActive={banksOpen}
                {...railShortcuts}
                pinnedFolders={adminSettings.pinnedFolders ?? []}
                onOpenFolder={(folder) => {
                  navigateTo(folder);
                  setMobileRailOpen(false);
                }}
                onUnpinFolder={togglePinFolder}
                onOpenItem={(item) => {
                  setMobileRailOpen(false);
                  openShortcutItem(item);
                }}
                onOpenItemFolder={(item) => {
                  setMobileRailOpen(false);
                  goToItemFolder(item);
                }}
              />
            </div>
          </div>
        </SheetContent>
      </Sheet>

      <Sheet open={mobileDetailOpen} onOpenChange={setMobileDetailOpen}>
        <SheetContent side={rtl ? "left" : "right"} className="w-80 max-w-[calc(100vw-2rem)] p-0">
          <div className="flex h-full flex-col">
            <div className="h-[calc(3.5rem+var(--osler-top-inset,0px))] shrink-0 border-b border-border flex items-center px-4 osler-titlebar-pt">
              <SheetTitle className="text-sm font-semibold">{t("admin.studio.quickActions")}</SheetTitle>
            </div>
            <div className="flex-1 overflow-y-auto safe-pb">
              <DetailPanel {...detailPanelProps} />
            </div>
          </div>
        </SheetContent>
      </Sheet>

      {/* D1 question banks: its own surface, opened from the rail. No tree, no
          drop target - a bank is a table, not a folder. */}
      <Dialog open={banksOpen} onOpenChange={setBanksOpen}>
        <DialogContent className="sm:max-w-3xl p-0">
          <DialogTitle className="sr-only">{t("admin.banks.title")}</DialogTitle>
          <div className="max-h-[80vh] overflow-y-auto">
            <QuestionBanksPanel />
            <QbankAnalysisPanel />
          </div>
        </DialogContent>
      </Dialog>

      {/* ── Dialogs ──────────────────────────────────────────────────────── */}
      <CreateContentDialog
        open={createOpen}
        initialType={createType}
        onClose={() => { setCreateOpen(false); setCreateType(undefined); }}
        onCreated={(id) => router.push(`/admin/content?id=${encodeURIComponent(id)}`)}
      />
      <UploadDialog
        open={uploadOpen}
        onClose={() => setUploadOpen(false)}
        onStagedUploaded={({ keys }) => { setUploadOpen(false); loadUnified(); void checkStagedOverlap(keys); }}
        canAdmin={capabilities.manageUsers}
      />
      <ImportBundleDialog
        open={importOpen}
        onClose={() => { setImportOpen(false); setImportPreload(null); }}
        preview={actions.previewBundleImport}
        runImport={actions.importBundleContent}
        initialPacks={importPreload}
      />
      <PdfImportDialog
        open={pdfImportOpen}
        onClose={() => setPdfImportOpen(false)}
        preview={actions.previewBundleImport}
        runImport={actions.importBundleContent}
        onImported={(id) => router.push(`/admin/content?id=${encodeURIComponent(id)}`)}
      />
      <ExportBundleDialog
        open={exportOpen}
        nodes={exportNodes}
        onClose={() => setExportOpen(false)}
        onDownload={(opts) => actions.exportPacks(exportNodes, opts)}
      />
      <PathInputDialog
        dialog={dialog}
        onPathChange={(path) => setDialog((d) => ({ ...d, pathInput: path }))}
        onClose={actions.closePathDialog}
        onSubmit={actions.submitPathDialog}
        busy={actions.mutating}
      />
      <DeleteConfirmDialog
        nodes={dialog.deleteNodes}
        open={dialog.deleteOpen}
        onClose={actions.closeDeleteDialog}
        onConfirm={actions.confirmDelete}
        busy={actions.mutating}
      />
      <BulkConfirmDialog
        danger={bulkDanger}
        count={
          // Derived from the same target the operation will use, so the
          // number the dialog promises and the number of files destroyed
          // cannot disagree.
          bulkDanger === "discardStaged" && (bulkNodes.length || selectedNodes.length)
            ? (bulkNodes.length ? bulkNodes : selectedNodes).flatMap(collectStagedKeys).length
            : undefined
        }
        targetName={
          bulkDanger === "unpublish" && (bulkNodes[0] ?? selectedNodes[0])
            ? (bulkNodes[0] ?? selectedNodes[0]).name
            : bulkDanger === "backfill" && bulkNodes[0]?.kind === "folder"
              ? folderPathOf(bulkNodes[0])
              : undefined
        }
        busy={bulkRunning || actions.publishingStaged}
        onCancel={() => { if (!bulkRunning) setBulkDanger(null); }}
        onConfirm={runBulkConfirm}
      />
      <ConvertDialog
        open={dialog.convertOpen}
        onOpenChange={(o) => !o && actions.closeConvertDialog()}
        node={dialog.convertNode}
        onConverted={(id) => { actions.closeConvertDialog(); router.push(`/admin/content?id=${encodeURIComponent(id)}`); }}
      />
      <PublishDivergedDialog
        open={dialog.divergedPublish !== null}
        onOpenChange={(o) => { if (!o) actions.closeDivergedDialog(); }}
        packTitle={dialog.divergedPublish?.node.name ?? ""}
        detail={dialog.divergedPublish?.detail ?? ""}
        busy={actions.divergedBusy}
        onUseLive={() => { const p = dialog.divergedPublish; if (p) void actions.confirmDivergedUseLive(p.node); }}
        onForcePublish={() => { const p = dialog.divergedPublish; if (p) void actions.confirmDivergedForce(p.node, p.targetPath); }}
      />
      <VerifyFolderDialog
        open={verifyOpen}
        onOpenChange={setVerifyOpen}
        initialPrefix={folderPrefixPrefill}
      />
      <CopyFolderDialog
        open={copyOpen}
        onOpenChange={setCopyOpen}
        initialFrom={folderPrefixPrefill}
        onCopied={loadUnified}
      />
      <MoveContentDialog
        open={dialog.moveOpen}
        onClose={actions.closeMoveDialog}
        targetNodes={dialog.moveNodes}        categoryFolder={currentCategory?.folder ?? "library"}
        unifiedTree={unifiedTree}
        onConfirmMove={actions.confirmMove}
      />
      <ContentSearchModal
        open={searchModalOpen}
        onClose={() => setSearchModalOpen(false)}
        unifiedTree={unifiedTree}
        onOpenItem={handleOpen}
        onNavigateToFolder={navigateTo}
        initialCategory={currentCategory?.folder ?? null}
      />
    </div>
  );
}
