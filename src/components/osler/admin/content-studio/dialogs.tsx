"use client";

/**
 * Content Studio dialogs.
 *
 * Extracted from content-studio.tsx so the studio component is a slim
 * orchestrator. Four dialogs live here:
 *
 *   - PathInputDialog     — shared by New file / New folder / Rename (they
 *                           differ only in title, description, and submit
 *                           handler, so one component handles all three).
 *   - DeleteConfirmDialog — folder-vs-file aware confirmation.
 *   - CreateContentDialog — new managed content_object (title + type + lang).
 *   - UploadDialog        — drag-and-drop staging with destination picker.
 *
 * Each dialog is a controlled component: the parent owns the open state and
 * the data, the dialog just renders + calls back. This keeps the studio's
 * render tree shallow and makes the dialogs trivially testable.
 */

import * as React from "react";
import {
  Upload,
  FolderPlus,
  FilePlus,
  Pencil,
  Trash2,
  Loader2,
  X,
} from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import {
  adminApi,
  errText,
  type ContentType,
} from "@/components/osler/admin/admin-api";
import {
  ContentDropzone,
  uploadStagedFile,
  type DroppedFile,
} from "@/components/osler/admin/content-dropzone";
import { CATEGORIES, folderPathOf, isDraftsFolder } from "./types";
import { parseContentPrefix } from "./folder-prefix";
import { FolderUploadPreview } from "./folder-upload-preview";
import {
  initialUploadPath,
  normalizeUploadPath,
  normalizeUploadSubpath,
  resolveUploadPlan,
  uploadPlanReady,
  type DuplicateDecision,
} from "./upload-plan";
import { clearContentCache } from "@/lib/osler/content";
import { invalidateContentVersion } from "@/lib/osler/content-version";
import { clearSearchIndex } from "@/lib/osler/search";
import { cn } from "@/lib/utils";
import type { DialogState } from "./use-content-actions";
import type { ContentTreeNode } from "@/components/osler/admin/content-tree-pane";
import { formatPercent } from "@/lib/number-format";

/** Shared with the ?create=<type> deep-link consumer in content-studio. */
export const CONTENT_TYPE_IDS: ContentType[] = ["quiz", "bank", "flashcard", "written", "mixed", "osce", "library", "video", "exam"];

// ── PathInputDialog (New file / New folder / Rename) ────────────────────────

export function PathInputDialog({
  dialog,
  onPathChange,
  onClose,
  onSubmit,
  busy,
}: {
  dialog: DialogState;
  onPathChange: (path: string) => void;
  onClose: () => void;
  onSubmit: () => Promise<void>;
  busy?: boolean;
}) {
  const { t } = useI18n();
  const open = dialog.pathMode !== null;
  if (!open) return null;

  const mode = dialog.pathMode;
  const titleKey = mode === "newFile"
    ? "admin.content.newFileTitle"
    : mode === "newFolder"
      ? "admin.content.newFolderTitle"
      : "admin.content.renameTitle";
  const descKey = mode === "newFile"
    ? "admin.content.newFileDesc"
    : mode === "newFolder"
      ? "admin.content.newFolderDesc"
      : "admin.content.renameDesc";
  const Icon = mode === "newFile" ? FilePlus : mode === "newFolder" ? FolderPlus : Pencil;
  const actionKey = mode === "rename" ? "admin.content.rename" : "admin.content.create";

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-sm p-4 sm:p-6">
        <DialogHeader>
          <DialogTitle>{t(titleKey as any)}</DialogTitle>
        </DialogHeader>
        <div className="space-y-2 py-2">
          <p className="text-xs text-muted-foreground">{t(descKey as any)}</p>
          <Input aria-label={t(titleKey as any)}
            value={dialog.pathInput}
            onChange={(e) => onPathChange(e.target.value)}
            placeholder={mode === "newFile"
              ? "qbank/cardiology/acute-coronary/questions.json"
              : mode === "newFolder"
                ? "library/cardiology/new-topic"
                : ""}
            className="font-mono text-xs"
            autoFocus
            disabled={busy}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !busy && dialog.pathInput.trim()) onSubmit();
            }}
          />
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose} disabled={busy}>{t("common.cancel")}</Button>
          <Button size="sm" onClick={onSubmit} disabled={busy || !dialog.pathInput.trim()}>
            {busy ? <Loader2 className="me-1.5 size-3.5 animate-spin" /> : <Icon className="me-1.5 size-3.5" />}
            {t(actionKey as any)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── DeleteConfirmDialog ─────────────────────────────────────────────────────

export function DeleteConfirmDialog({
  nodes,
  open,
  onClose,
  onConfirm,
  busy,
}: {
  nodes: ContentTreeNode[];
  open: boolean;
  onClose: () => void;
  onConfirm: () => Promise<void>;
  busy?: boolean;
}) {
  const { t } = useI18n();
  const many = nodes.length > 1;
  const first = nodes[0];
  const singleFolder = !many && first?.kind === "folder" && !isDraftsFolder(first);
  // Blast radius for a folder delete. The client CANNOT know this: the explorer
  // lists lazily, so `first.items` holds only what happens to be loaded, and
  // the delete sweeps content-files/ AND content-staging/ recursively. Guessing
  // from the tree would understate a 400-file folder as "3 items" — so ask the
  // worker, which is the only thing that actually knows. One cheap read-only
  // request, and it reuses the endpoint the Verify dialog already uses.
  const [folderCount, setFolderCount] = React.useState<{ keys: number; truncated: boolean } | null>(null);
  React.useEffect(() => {
    if (!open || !singleFolder || !first) {
      setFolderCount(null);
      return;
    }
    let cancelled = false;
    const parsed = parseContentPrefix(`content-files/${folderPathOf(first)}`);
    if (!parsed.ok) {
      setFolderCount(null);
      return;
    }
    adminApi
      .verifyPrefix(parsed.value.prefix)
      .then((r) => {
        if (!cancelled) setFolderCount({ keys: r.keys, truncated: r.truncated });
      })
      // A failed count must not block the delete — fall back to the previous
      // wording, which names the path and warns there is no undo.
      .catch(() => {
        if (!cancelled) setFolderCount(null);
      });
    return () => {
      cancelled = true;
    };
  }, [open, singleFolder, first]);
  return (
    <AlertDialog
      open={open}
      onOpenChange={(o) => {
        // Keep the dialog pinned while the delete request is in flight so a
        // stray Escape / backdrop click can't dismiss it mid-operation.
        if (!o && !busy) onClose();
      }}
    >
      <AlertDialogContent className="p-4 sm:p-6">
        <AlertDialogHeader>
          <AlertDialogTitle>
            {first?.kind === "folder"
              ? t("admin.content.deleteFolderTitle")
              : t("admin.content.deleteR2Title")}
          </AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="min-w-0 space-y-1.5">
              {many ? (
                <>
                  {/* A batch selection must say so and enumerate what it will
                      touch. The old single-key wording made a 5-node delete
                      read as a 1-node delete. */}
                  <p className="font-medium text-foreground tabular-nums">
                    {t("admin.studio.deleteBatch.title", { n: String(nodes.length) })}
                  </p>
                  <ul className="max-h-40 min-w-0 max-w-full space-y-0.5 overflow-x-hidden overflow-y-auto text-xs">
                    {nodes.slice(0, 12).map((n) => (
                      <li key={n.id} className="max-w-full truncate font-mono">{n.name}</li>
                    ))}
                    {nodes.length > 12 && (
                      <li className="text-muted-foreground">
                        {t("admin.studio.moreItems", { n: String(nodes.length - 12) })}
                      </li>
                    )}
                  </ul>
                  <p className="text-xs text-muted-foreground">
                    {t("admin.studio.confirm.noUndo")}
                  </p>
                </>
              ) : first?.kind === "folder" ? (
                <div className="space-y-1.5">
                  <p className="break-all font-mono text-xs">{t("admin.content.confirmDeleteFolder", { key: folderPathOf(first) })}</p>
                  {/* The count is the point of the dialog: "delete this folder"
                      is unbounded to the reader, and the sweep is recursive
                      across both keyspaces. Renders only once known — a
                      spinner or a guess would be worse than the plain wording. */}
                  {folderCount != null && (
                    <p className={folderCount.keys > 0 ? "font-medium text-destructive tabular-nums" : "text-muted-foreground"}>
                      {folderCount.keys === 0
                        ? t("admin.studio.deleteFolderEmpty")
                        : // A truncated listing is a LOWER BOUND, and understating
                          // what a permanent delete will remove is exactly
                          // backwards. Say "at least" rather than show a number
                          // that reads as exact.
                          t(
                            folderCount.truncated
                              ? "admin.studio.deleteFolderAffectsAtLeast"
                              : "admin.studio.deleteFolderAffects",
                            { n: String(folderCount.keys) },
                          )}
                    </p>
                  )}
                </div>
              ) : first?.managed ? (
                // A managed draft has no R2 key, so the R2 template rendered
                // "Delete  ? This cannot be undone." Name the object instead.
                <p>{t("admin.content.confirmDeleteManaged", { name: first.name })}</p>
              ) : (
                <p>{t("admin.content.confirmDeleteR2", { key: first?.r2Key ?? "" })}</p>
              )}
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel onClick={onClose} disabled={busy}>{t("common.cancel")}</AlertDialogCancel>
          <AlertDialogAction
            onClick={onConfirm}
            disabled={busy}
            className={buttonVariants({ variant: "destructive" })}
          >
            {busy ? <Loader2 className="me-1.5 size-3.5 animate-spin" /> : <Trash2 className="me-1.5 size-3.5" />}
            {t("admin.content.delete")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

// ── CreateContentDialog ─────────────────────────────────────────────────────

export function CreateContentDialog({
  open,
  onClose,
  onCreated,
  initialType,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (id: string) => void;
  /** Optional preset (deep links); only applied when the dialog opens. */
  initialType?: ContentType;
}) {
  const { t } = useI18n();
  const { toast } = useToast();
  const [contentType, setContentType] = React.useState<ContentType>(initialType ?? "library");
  React.useEffect(() => {
    if (open && initialType) setContentType(initialType);
  }, [open, initialType]);
  const [title, setTitle] = React.useState("");
  const [language, setLanguage] = React.useState("en");
  const [busy, setBusy] = React.useState(false);

  async function create() {
    if (!title.trim()) return;
    haptic("light");
    setBusy(true);
    try {
      const res = await adminApi.createContent({
        contentType,
        title: title.trim(),
        language,
      });
      toast({ title: t("admin.content.saved") });
      onCreated(res.id);
    } catch (err) {
      toast({ title: t("admin.toast.failedCreateContent"), description: errText(err), variant: "destructive" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-sm p-4 sm:p-6">
        <DialogHeader>
          <DialogTitle>{t("admin.content.newTitle")}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3 py-2">
          <div>
            <label className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-muted-foreground">
              {t("admin.content.titleField")}
            </label>
            <Input aria-label={t("admin.content.titleField")}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              autoFocus
            />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-muted-foreground">
                {t("admin.content.type")}
              </label>
              <Select aria-label={t("admin.content.type")} value={contentType} onValueChange={(v) => setContentType(v as ContentType)}>
                <SelectTrigger className="h-8 text-xs"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {CONTENT_TYPE_IDS.map((ct) => (
                    <SelectItem key={ct} value={ct}>{ct}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-muted-foreground">
                {t("admin.content.language")}
              </label>
              <Select aria-label={t("admin.content.language")} value={language} onValueChange={setLanguage}>
                <SelectTrigger className="h-8 text-xs"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="en">English</SelectItem>
                  <SelectItem value="ar">العربية</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>{t("common.cancel")}</Button>
          <Button size="sm" onClick={create} disabled={busy || !title.trim()}>
            {busy && <Loader2 className="me-1.5 size-3.5 animate-spin" />}
            {busy ? t("admin.content.creating") : t("admin.content.create")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── UploadDialog ────────────────────────────────────────────────────────────

interface UploadQueueItem {
  id: string;
  dropped: DroppedFile;
  path: string;
  include: boolean;
  decision?: DuplicateDecision;
  hidden: boolean;
  invalidJson: boolean;
}

function isHiddenUploadPath(path: string): boolean {
  return path.split("/").some((segment) =>
    segment.startsWith(".") || segment.toLowerCase() === "thumbs.db" || segment.toLowerCase() === "desktop.ini",
  );
}

function uploadPathFlags(dropped: DroppedFile, path: string): { hidden: boolean; invalidJson: boolean } {
  const hidden = isHiddenUploadPath(path);
  let invalidJson = false;
  if (/\.json$/i.test(path) && dropped.body !== undefined) {
    try { JSON.parse(dropped.body); } catch { invalidJson = true; }
  }
  return { hidden, invalidJson };
}

function queueItem(dropped: DroppedFile, destination: string): UploadQueueItem {
  // Fold a dropped folder's matching first segment exactly once, here, so
  // the preview path is the exact key that will be written and checked.
  const path = initialUploadPath(dropped.relativePath ?? dropped.file.name, destination);
  const { hidden, invalidJson } = uploadPathFlags(dropped, path);
  return {
    id: `${path}:${dropped.file.size}:${dropped.file.lastModified}:${Math.random().toString(36).slice(2)}`,
    dropped,
    path,
    include: !hidden && !invalidJson,
    hidden,
    invalidJson,
  };
}

const MAX_UPLOAD_FILES = 1000;
const MAX_UPLOAD_BYTES_TOTAL = 2 * 1024 * 1024 * 1024;

export function UploadDialog({
  open,
  onClose,
  onStagedUploaded,
  canAdmin,
  canPublish = false,
  initialFiles,
  initialDestination,
}: {
  open: boolean;
  onClose: () => void;
  onStagedUploaded: (info: { destination: string; keys: string[]; published: boolean; complete: boolean }) => void;
  canAdmin: boolean;
  canPublish?: boolean;
  initialFiles?: DroppedFile[];
  initialDestination?: string;
}) {
  const { t, lang } = useI18n();
  const { toast } = useToast();
  const [category, setCategory] = React.useState("qbank");
  const [subpath, setSubpath] = React.useState("");
  const [items, setItems] = React.useState<UploadQueueItem[]>([]);
  const [mode, setMode] = React.useState<"draft" | "publish">("draft");
  const [uploading, setUploading] = React.useState(false);
  const [existing, setExisting] = React.useState<{ staged: Set<string>; published: Set<string> }>({
    staged: new Set(),
    published: new Set(),
  });
  const [checkState, setCheckState] = React.useState<"idle" | "checking" | "ready" | "failed" | "truncated">("idle");
  const [checkNonce, setCheckNonce] = React.useState(0);
  const [checkedSignature, setCheckedSignature] = React.useState("");
  const [pendingPublish, setPendingPublish] = React.useState<string[]>([]);
  // Category whose student index still needs rebuilding after a publish
  // landed. Kept as its own retryable state so a manifest failure is never
  // a dead end with an empty queue.
  const [manifestPending, setManifestPending] = React.useState<string | null>(null);
  const checkCacheRef = React.useRef(new Map<string, { staged: Set<string>; published: Set<string>; truncated: boolean }>());
  const [progress, setProgress] = React.useState<{ name: string; fraction: number } | null>(null);

  React.useEffect(() => {
    if (!open) {
      setItems([]);
      setMode("draft");
      setCheckState("idle");
      setCheckedSignature("");
      setPendingPublish([]);
      setManifestPending(null);
      // A cached duplicate answer is only valid inside one open: the next
      // open must re-check, or a file created since would be overwritten
      // with no decision.
      checkCacheRef.current.clear();
      setExisting({ staged: new Set(), published: new Set() });
      return;
    }
    // Every open starts from the destination it was opened with — never a
    // stale one from the last session. A root/__drafts__ drop passes "" and
    // must land on the default, not wherever the previous upload went.
    let nextCategory = "qbank";
    let nextSubpath = "";
    if (initialDestination) {
      const [head, ...rest] = initialDestination.split("/");
      if (CATEGORIES.some((cat) => cat.folder === head)) {
        nextCategory = head;
        nextSubpath = rest.join("/");
      } else {
        nextSubpath = initialDestination;
      }
    }
    setCategory(nextCategory);
    setSubpath(nextSubpath);
    const startDestination = nextSubpath ? `${nextCategory}/${nextSubpath}` : nextCategory;
    setItems(initialFiles?.length ? initialFiles.map((file) => queueItem(file, startDestination)) : []);
    // initialFiles identity changes per render in the parent; open/initialDestination are the real triggers.
  }, [open, initialDestination]);

  const normalizedSubpath = normalizeUploadSubpath(subpath);
  const destination = normalizedSubpath ? `${category}/${normalizedSubpath}` : category;
  const destinationValid = normalizedSubpath !== null;
  const destinationLabel = mode === "publish"
    ? `content-files/${destination}/`
    : `content-staging/${destination}/`;

  const resolved = React.useMemo(
    () => resolveUploadPlan(items, existing),
    [items, existing],
  );
  const previewItems = React.useMemo(() => {
    const byId = new Map(items.map((item) => [item.id, item]));
    return resolved.map((entry) => {
      const item = byId.get(entry.id)!;
      return {
        ...entry,
        name: item.dropped.file.name,
        size: item.dropped.file.size,
        hidden: item.hidden,
        invalidJson: item.invalidJson,
      };
    });
  }, [items, resolved]);
  const saveCount = resolved.filter((entry) => entry.save).length;
  // The cap counts what will actually be saved: unchecking rows must be
  // able to bring a drop under it.
  const includedItems = items.filter((item) => item.include);
  const totalBytes = includedItems.reduce((sum, item) => sum + item.dropped.file.size, 0);
  const overCap = includedItems.length > MAX_UPLOAD_FILES || totalBytes > MAX_UPLOAD_BYTES_TOTAL;
  // While landed keys await publish (or the index awaits rebuild), the
  // destination and mode are locked: retrying under a different category
  // would split one folder across two homes and regen the wrong index.
  const destinationLocked = pendingPublish.length > 0 || manifestPending !== null;

  // Duplicate discovery happens before a byte is saved. The server is asked
  // about the exact candidate paths only (including keep-both final names,
  // so a generated `name (2).ext` is itself checked before it can overwrite
  // an existing one), debounced so typing a subpath does not list R2 per
  // keystroke, and cached per destination+candidate set. A failed or
  // truncated check blocks saving instead of pretending there are no
  // duplicates to overwrite.
  const candidatePaths = React.useMemo(() => {
    const paths = new Set<string>();
    for (const entry of resolved) {
      if (!entry.include || !entry.normalizedPath) continue;
      paths.add(entry.normalizedPath);
      if (entry.finalPath) paths.add(entry.finalPath);
    }
    return [...paths].sort();
  }, [resolved]);
  const checkSignature = destinationValid && candidatePaths.length > 0
    ? `${destination}\n${candidatePaths.join("\n")}`
    : "";
  React.useEffect(() => {
    if (!open || !checkSignature) {
      if (open && items.length > 0 && !destinationValid) setCheckState("failed");
      return;
    }
    const cached = checkCacheRef.current.get(checkSignature);
    if (cached) {
      setExisting({ staged: cached.staged, published: cached.published });
      setCheckedSignature(checkSignature);
      setCheckState(cached.truncated ? "truncated" : "ready");
      return;
    }
    let alive = true;
    setCheckState("checking");
    const timer = setTimeout(() => {
      // Chunk by parent folder: the server lists each ancestor in two
      // keyspaces (four lists per parent in semester scope) under a
      // 40-list budget, so one request covers ~8 parents; a folder spread
      // over more subfolders is several requests
      // merged here instead of a permanent "truncated" block. Path count
      // per request stays under the server's 1,000 cap too (keep-both
      // final names double the candidate list).
      const byParent = new Map<string, string[]>();
      for (const path of candidatePaths) {
        const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
        const group = byParent.get(parent) ?? [];
        group.push(path);
        byParent.set(parent, group);
      }
      const chunks: string[][] = [];
      let chunk: string[] = [];
      let chunkParents = 0;
      for (const group of byParent.values()) {
        if (chunk.length > 0 && (chunkParents >= 8 || chunk.length + group.length > 900)) {
          chunks.push(chunk);
          chunk = [];
          chunkParents = 0;
        }
        chunk.push(...group);
        chunkParents += 1;
      }
      if (chunk.length > 0) chunks.push(chunk);
      (async () => {
        const staged = new Set<string>();
        const published = new Set<string>();
        let truncated = false;
        for (const paths of chunks) {
          const res = await adminApi.checkUploadDuplicates(destination, paths);
          for (const path of res.staged) staged.add(path);
          for (const path of res.published) published.add(path);
          truncated = truncated || res.truncated;
        }
        return { staged: [...staged], published: [...published], truncated };
      })()
        .then((res) => {
          if (!alive) return;
          const value = {
            staged: new Set(res.staged),
            published: new Set(res.published),
            truncated: res.truncated,
          };
          checkCacheRef.current.set(checkSignature, value);
          setExisting({ staged: value.staged, published: value.published });
          setCheckedSignature(checkSignature);
          setCheckState(res.truncated ? "truncated" : "ready");
        })
        .catch(() => {
          if (alive) setCheckState("failed");
        });
    }, 400);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
    // candidatePaths is folded into checkSignature; destination likewise.
  }, [open, checkSignature, checkNonce]);

  const checkReady = checkState === "ready" && checkedSignature === checkSignature;
  const ready =
    destinationValid &&
    !overCap &&
    (mode === "draft" || canPublish) &&
    ((uploadPlanReady(resolved) && checkReady) ||
      (mode === "publish" && pendingPublish.length > 0 && saveCount === 0 && !resolved.some((entry) => entry.blocked)) ||
      (manifestPending !== null && saveCount === 0 && pendingPublish.length === 0 && !resolved.some((entry) => entry.blocked)));

  async function rebuildManifest(manifestCategory: string): Promise<boolean> {
    // One regen pass is budget-bounded on the free plan and can report
    // partial; loop until it converges instead of publishing into a stale
    // index. The category route answers details[cat].status, not a
    // top-level partial flag.
    for (let pass = 0; pass < 24; pass += 1) {
      const regen = await adminApi.regenerateManifest(manifestCategory);
      const status = regen.details?.[manifestCategory]?.status;
      if (status === "complete") return true;
      // Only a partial pass converges by looping; error/incomplete would
      // just repeat the same failing rebuild 24 times.
      if (status === "partial") continue;
      if (status) return false;
      const partial = regen.partial === true || regen.listingTruncated === true;
      if (!partial) return true;
    }
    return false;
  }

  async function publishLanded(keys: string[]): Promise<{ published: number; remainingKeys: string[]; manifestStale: boolean; manifestCategory: string }> {
    let pending = [...new Set(keys)];
    let published = 0;
    let skipped = 0;
    // The manifest category comes from the keys themselves, never from the
    // dialog's current destination controls.
    const manifestCategory = pending[0]?.replace(/^content-staging\//, "").split("/")[0] ?? category;
    // No fixed run cap: each run is server-bounded, and the loop ends when
    // nothing is pending or a run makes no progress. Only the head slice is
    // sent per run (the server processes a bounded batch), so a 1,000-file
    // publish does not re-upload the whole pending list ~167 times.
    // Manifest regeneration is deferred across batches and done once at
    // the end.
    while (pending.length > 0) {
      const before = pending.length;
      const slice = pending.slice(0, 14);
      const dstToStaged = new Map(slice.map((key) => [key.replace(/^content-staging\//, "content-files/"), key]));
      const res = await adminApi.publishStaged(slice, { deferManifest: true });
      published += res.published.length;
      skipped += (res.skippedKeys ?? []).length;
      const finished = new Set<string>();
      for (const dst of res.published) {
        const staged = dstToStaged.get(dst);
        if (staged) finished.add(staged);
      }
      for (const key of res.skippedKeys ?? []) finished.add(key);
      // Failed keys stay pending: they are still staged and retryable from
      // this dialog instead of being silently dropped from the queue.
      pending = pending.filter((key) => !finished.has(key));
      if (pending.length === 0) break;
      if (pending.length >= before) break;
    }
    let manifestStale = false;
    // Skipped keys mean an earlier attempt already moved them; if that
    // attempt died before regen, this retry must still rebuild the index.
    if (published > 0 || skipped > 0) {
      try {
        manifestStale = !(await rebuildManifest(manifestCategory));
      } catch {
        manifestStale = true;
      }
      clearContentCache();
      invalidateContentVersion();
      clearSearchIndex();
    }
    return { published, remainingKeys: pending, manifestStale, manifestCategory };
  }

  async function handleUpload() {
    if (!ready || uploading) return;
    haptic("light");
    setUploading(true);
    const byId = new Map(items.map((item) => [item.id, item]));
    const toSave = resolved.filter((entry) => entry.save && entry.finalPath);
    const failedIds = new Set<string>();
    const landedById = new Map<string, string>();
    // Bounded concurrency: a folder of small files should not pay one RTT
    // per file in series, and a folder of videos should not open unbounded
    // multipart uploads either.
    let cursor = 0;
    let finishedCount = 0;
    const inFlight = new Map<string, number>();
    const reportProgress = (name: string) => {
      const partial = [...inFlight.values()].reduce((sum, f) => sum + f, 0);
      setProgress({ name, fraction: toSave.length > 0 ? (finishedCount + partial) / toSave.length : 1 });
    };
    const workers = Array.from({ length: Math.min(4, Math.max(1, toSave.length)) }, async () => {
      while (cursor < toSave.length) {
        const entry = toSave[cursor];
        cursor += 1;
        const item = byId.get(entry.id)!;
        const dropped = { ...item.dropped, relativePath: entry.finalPath! };
        try {
          landedById.set(entry.id, await uploadStagedFile(dropped, destination, (fraction) => {
            inFlight.set(entry.id, fraction);
            reportProgress(item.dropped.file.name);
          }));
        } catch (err) {
          failedIds.add(entry.id);
          toast({
            title: t("admin.content.browser.uploadFailed", { name: item.dropped.file.name }),
            description: errText(err),
            variant: "destructive",
          });
        } finally {
          inFlight.delete(entry.id);
          finishedCount += 1;
          reportProgress(item.dropped.file.name);
        }
      }
    });
    await Promise.all(workers);
    setProgress(null);
    const landed = [...landedById.values()];

    let published = false;
    let complete = failedIds.size === 0;
    // Pending keys survive any path that does not publish them.
    let remainingPublish: string[] = [...pendingPublish];
    let nextManifestPending = manifestPending;
    if (manifestPending !== null && landed.length === 0 && pendingPublish.length === 0 && failedIds.size === 0) {
      try {
        const rebuilt = await rebuildManifest(manifestPending);
        nextManifestPending = rebuilt ? null : manifestPending;
        published = rebuilt;
        complete = rebuilt;
        if (rebuilt) {
          clearContentCache();
          invalidateContentVersion();
          clearSearchIndex();
          haptic("success");
          toast({ title: t("admin.content.upload.published", { n: 0 }) });
        } else {
          haptic("error");
          toast({ title: t("admin.studio.manifestStaleWarning"), variant: "destructive" });
        }
      } catch (err) {
        complete = false;
        haptic("error");
        toast({ title: t("admin.studio.manifestStaleWarning"), description: errText(err), variant: "destructive" });
      }
    } else
    if (mode === "publish" && (landed.length > 0 || pendingPublish.length > 0)) {
      const keysToPublish = [...new Set([...pendingPublish, ...landed])];
      if (failedIds.size > 0) {
        // Do not publish a partial folder and call it done: what landed
        // stays staged, the failures stay queued, and the retry publishes
        // the whole set together.
        remainingPublish = keysToPublish;
        complete = false;
        toast({
          title: t("admin.content.upload.publishPartial", { n: failedIds.size }),
          variant: "destructive",
        });
      } else {
        try {
          const result = await publishLanded(keysToPublish);
          remainingPublish = result.remainingKeys;
          nextManifestPending = result.manifestStale ? result.manifestCategory : null;
          published = remainingPublish.length === 0 && !result.manifestStale;
          complete = published;
          if (published) {
            haptic("success");
            toast({ title: t("admin.content.upload.published", { n: result.published }) });
          } else {
            haptic("error");
            toast({
              title: t("admin.content.upload.publishPartial", { n: Math.max(remainingPublish.length, result.manifestStale ? 1 : 0) }),
              description: result.manifestStale ? t("admin.studio.manifestStaleWarning") : undefined,
              variant: "destructive",
            });
          }
        } catch (err) {
          remainingPublish = keysToPublish;
          complete = false;
          haptic("error");
          toast({
            title: t("admin.content.upload.publishPartial", { n: keysToPublish.length }),
            description: errText(err),
            variant: "destructive",
          });
        }
      }
    } else if (landed.length > 0) {
      if (complete) haptic("success");
      toast({ title: t("admin.content.dropzone.stagedUploaded", { n: landed.length, dest: destinationLabel }) });
    }
    setPendingPublish(remainingPublish);
    setManifestPending(nextManifestPending);
    if (landed.length > 0 || published || manifestPending !== null || nextManifestPending !== null) checkCacheRef.current.clear();
    setUploading(false);
    // Only upload failures stay queued; landed-but-unpublished keys live in
    // pendingPublish, so retry never re-uploads what landed and never loses
    // what did not. The parent closes the dialog only on `complete`.
    setItems((prev) => prev.filter((item) => failedIds.has(item.id)));
    if (landed.length > 0 || pendingPublish.length > 0 || manifestPending !== null) {
      onStagedUploaded({ destination, keys: landed, published, complete });
    }
  }

  // A duplicate decision belongs to the destination it was made for:
  // changing category/subpath clears every decision so the new
  // destination's duplicates are asked about afresh.
  const clearDecisions = React.useCallback(() => {
    setItems((prev) => prev.some((item) => item.decision)
      ? prev.map((item) => ({ ...item, decision: undefined }))
      : prev);
  }, []);
  const patchItem = React.useCallback((id: string, patch: Partial<UploadQueueItem>) =>
    setItems((prev) => prev.map((item) => item.id === id ? { ...item, ...patch } : item)), []);
  const handlePathChange = React.useCallback((id: string, path: string) => {
    setItems((prev) => prev.map((item) => {
      if (item.id !== id) return item;
      // Renaming re-runs the hidden/invalid checks: a row renamed to `.env`
      // or to a `.json` name with a broken body must leave the save list,
      // not sail through on the flags computed when it was dropped.
      const flags = uploadPathFlags(item.dropped, path);
      return {
        ...item,
        path,
        decision: undefined,
        ...flags,
        include: item.include && !flags.hidden && !flags.invalidJson,
      };
    }));
  }, []);
  const handleIncludeChange = React.useCallback((id: string, include: boolean) => {
    setItems((prev) => prev.map((item) =>
      item.id === id ? { ...item, include: include && !item.hidden && !item.invalidJson } : item));
  }, []);
  const handleDecisionChange = React.useCallback((id: string, decision: DuplicateDecision) => {
    haptic("selection");
    patchItem(id, { decision });
  }, [patchItem]);
  const handleRemove = React.useCallback((id: string) => {
    setItems((prev) => prev.filter((item) => item.id !== id));
  }, []);
  const handleApplyDecisionToAll = React.useCallback((decision: DuplicateDecision) => {
    haptic("selection");
    setItems((prev) => {
      const byId = new Map(resolved.map((entry) => [entry.id, entry]));
      // Only undecided duplicates take the shortcut; a decision the admin
      // already made row by row is not overwritten.
      return prev.map((item) => {
        const entry = byId.get(item.id);
        return entry?.blocked === "duplicate-undecided" ? { ...item, decision } : item;
      });
    });
  }, [resolved]);

  return (
    <Dialog open={open} onOpenChange={(o) => !o && !uploading && onClose()}>
      <DialogContent className="max-h-[92dvh] overflow-y-auto p-4 sm:max-w-2xl sm:p-6 osler-scroll-y">
        <DialogHeader>
          <DialogTitle>{t("admin.content.dropzone.title")}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3 py-2">
          <p className="text-xs text-muted-foreground">{t(mode === "publish" ? "admin.content.upload.publishDesc" : "admin.content.upload.stagedDesc")}</p>

          {canAdmin && (
            <div className="space-y-1.5 border border-border rounded-lg p-2.5 bg-card/60">
              <label className="block text-2xs font-medium uppercase tracking-wider text-muted-foreground">
                {t("admin.content.upload.destination")}
              </label>
              <div className="flex items-center gap-2">
                <Select aria-label={t("admin.content.upload.destination")} value={category} onValueChange={(value) => { clearDecisions(); setCategory(value); }} disabled={uploading || destinationLocked}>
                  <SelectTrigger className="w-28 h-8 shrink-0 text-xs"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {CATEGORIES.map((cat) => (
                      <SelectItem key={cat.folder} value={cat.folder}>
                        {t(cat.labelKey as any)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <div className="flex items-center flex-1 min-w-0 font-mono text-xs text-muted-foreground">
                  <span className="shrink-0">{mode === "publish" ? "content-files/" : "content-staging/"}</span>
                  <Input aria-label={t("admin.content.upload.destination")}
                    value={subpath}
                    disabled={uploading || destinationLocked}
                    dir="ltr"
                    onChange={(e) => { clearDecisions(); setSubpath(e.target.value); }}
                    placeholder="cardiology/…"
                    className="flex-1 h-8 font-mono text-xs"
                  />
                </div>
              </div>
              <p className="text-2xs text-muted-foreground/80 break-all" dir="ltr">
                {t(mode === "publish" ? "admin.content.upload.destinationPreviewPublish" : "admin.content.upload.destinationPreview", { dest: destinationLabel })}
              </p>
            </div>
          )}

          {!destinationValid && (
            <p className="rounded-md border border-warning/40 bg-warning-soft px-2 py-1.5 text-xs">
              {t("admin.content.upload.preview.invalidDestination")}
            </p>
          )}
          {overCap && (
            <p className="rounded-md border border-warning/40 bg-warning-soft px-2 py-1.5 text-xs">
              {t("admin.content.upload.preview.tooLarge", { n: items.length })}
            </p>
          )}

          <ContentDropzone
            compact={items.length > 0}
            disabled={uploading}
            onFiles={(files) => setItems((prev) => [...prev, ...files.map((file) => queueItem(file, destination))])}
          />

          {items.length > 0 && checkState === "checking" && (
            <p className="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" />
              {t("admin.content.upload.preview.checking")}
            </p>
          )}
          {items.length > 0 && (checkState === "failed" || checkState === "truncated") && (
            <div className="flex flex-wrap items-center gap-2 rounded-md border border-warning/40 bg-warning-soft px-2 py-1.5 text-xs">
              <span className="min-w-0 flex-1">
                {t(checkState === "failed"
                  ? "admin.content.upload.preview.checkFailed"
                  : "admin.content.upload.preview.truncated")}
              </span>
              <Button size="sm" variant="outline" onClick={() => { checkCacheRef.current.clear(); setCheckNonce((n) => n + 1); }}>
                {t("admin.content.upload.preview.retryCheck")}
              </Button>
            </div>
          )}

          {items.length > 0 && (
            <FolderUploadPreview
              items={previewItems}
              disabled={uploading}
              onPathChange={handlePathChange}
              onIncludeChange={handleIncludeChange}
              onDecisionChange={handleDecisionChange}
              onRemove={handleRemove}
              onApplyDecisionToAll={handleApplyDecisionToAll}
            />
          )}

          {manifestPending !== null && pendingPublish.length === 0 && (
            <p className="rounded-md border border-warning/40 bg-warning-soft px-2 py-1.5 text-xs">
              {t("admin.studio.manifestStaleWarning")}
            </p>
          )}
          {(items.length > 0 || pendingPublish.length > 0 || manifestPending !== null) && (
            <fieldset className="grid gap-2 sm:grid-cols-2">
              {(["draft", "publish"] as const).map((value) => (
                <label
                  key={value}
                  className={cn(
                    "flex min-h-11 cursor-pointer items-start gap-2 rounded-lg border border-border bg-card/60 p-2.5",
                    mode === value && "border-primary/50 bg-primary-soft",
                    value === "publish" && !canPublish && "cursor-not-allowed opacity-55",
                  )}
                >
                  <input
                    type="radio"
                    name="folder-upload-mode"
                    value={value}
                    checked={mode === value}
                    disabled={uploading || destinationLocked || (value === "publish" && !canPublish)}
                    onChange={() => { haptic("selection"); setMode(value); }}
                    className="mt-0.5 size-4 shrink-0 accent-primary"
                  />
                  <span className="min-w-0">
                    <span className="block text-xs font-semibold">
                      {t(`admin.content.upload.mode.${value}` as never)}
                    </span>
                    <span className="block text-2xs text-muted-foreground">
                      {t(`admin.content.upload.mode.${value}Desc` as never)}
                    </span>
                  </span>
                </label>
              ))}
            </fieldset>
          )}
          {items.length > 0 && !canPublish && (
            <p className="text-2xs text-muted-foreground">{t("admin.content.upload.noPublishPermission")}</p>
          )}

          {uploading && progress && (
            <div className="space-y-1">
              <div className="flex items-center gap-2 text-2xs text-muted-foreground">
                <span className="min-w-0 flex-1 truncate font-mono">{progress.name}</span>
                <span className="tabular-nums">{formatPercent(lang, Math.round(progress.fraction * 100))}</span>
              </div>
              <div className="h-1 overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full rounded-full bg-primary transition-[border-color,box-shadow,background-color,transform,width] duration-200"
                  style={{ width: `${(progress.fraction * 100).toFixed(2)}%` }}
                />
              </div>
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose} disabled={uploading}>{t("common.cancel")}</Button>
          <Button size="sm" onClick={handleUpload} disabled={uploading || !ready}>
            {uploading ? (
              <><Loader2 className="me-1.5 size-3.5 animate-spin" />{t("admin.content.dropzone.uploading", { n: saveCount })}</>
            ) : (
              <><Upload className="me-1.5 size-3.5" />{manifestPending !== null && saveCount === 0 && pendingPublish.length === 0
                ? t("admin.content.upload.rebuildIndex")
                : t(mode === "publish" ? "admin.content.upload.publishNow" : "admin.content.upload.saveDraft", { n: saveCount + (mode === "publish" ? pendingPublish.length : 0) })}</>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
