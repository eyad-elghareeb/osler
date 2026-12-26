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
  resolveUploadPlan,
  uploadPlanReady,
  type DuplicateDecision,
} from "./upload-plan";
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

function queueItem(dropped: DroppedFile): UploadQueueItem {
  const path = dropped.relativePath ?? dropped.file.name;
  const hidden = isHiddenUploadPath(path);
  let invalidJson = false;
  if (/\.json$/i.test(path) && dropped.body !== undefined) {
    try { JSON.parse(dropped.body); } catch { invalidJson = true; }
  }
  return {
    id: `${path}:${dropped.file.size}:${dropped.file.lastModified}:${Math.random().toString(36).slice(2)}`,
    dropped,
    path,
    include: !hidden && !invalidJson,
    hidden,
    invalidJson,
  };
}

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
  onStagedUploaded: (info: { destination: string; keys: string[]; published: boolean }) => void;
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
  const [progress, setProgress] = React.useState<{ name: string; fraction: number } | null>(null);

  React.useEffect(() => {
    if (!open) {
      setItems([]);
      setMode("draft");
      setCheckState("idle");
      return;
    }
    if (initialDestination) {
      const [head, ...rest] = initialDestination.split("/");
      if (CATEGORIES.some((cat) => cat.folder === head)) {
        setCategory(head);
        setSubpath(rest.join("/"));
      } else {
        setSubpath(initialDestination);
      }
    }
    if (initialFiles?.length) setItems(initialFiles.map(queueItem));
  }, [open, initialDestination, initialFiles]);

  const destination = subpath.trim() ? `${category}/${subpath.trim().replace(/^\/+|\/+$/g, "")}` : category;
  const destinationLabel = `content-staging/${destination}/`;

  // Duplicate discovery happens before a byte is saved: one bounded listing
  // per keyspace under the destination, never a request per file. A failed
  // or truncated check blocks saving instead of pretending there are no
  // duplicates to overwrite.
  React.useEffect(() => {
    if (!open || items.length === 0) return;
    let alive = true;
    setCheckState("checking");
    const collect = async (scope: "content-staging" | "content-files") => {
      const found = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < 10; page += 1) {
        const listed = await adminApi.listR2Keys(destination, cursor, scope);
        for (const item of listed.items || []) {
          const prefix = `${scope}/${destination}/`;
          if (item.key.startsWith(prefix)) found.add(item.key.slice(prefix.length));
        }
        if (!listed.cursor) return { found, truncated: false };
        cursor = listed.cursor;
      }
      return { found, truncated: true };
    };
    Promise.all([collect("content-staging"), collect("content-files")])
      .then(([staged, published]) => {
        if (!alive) return;
        setExisting({ staged: staged.found, published: published.found });
        setCheckState(staged.truncated || published.truncated ? "truncated" : "ready");
      })
      .catch(() => {
        if (alive) setCheckState("failed");
      });
    return () => { alive = false; };
  }, [open, destination, items.length, checkNonce]);

  const resolved = React.useMemo(
    () => resolveUploadPlan(items, existing),
    [items, existing],
  );
  const previewItems = React.useMemo(
    () => resolved.map((entry) => {
      const item = items.find((candidate) => candidate.id === entry.id)!;
      return {
        ...entry,
        name: item.dropped.file.name,
        size: item.dropped.file.size,
        hidden: item.hidden,
        invalidJson: item.invalidJson,
      };
    }),
    [items, resolved],
  );
  const saveCount = resolved.filter((entry) => entry.save).length;
  const ready = uploadPlanReady(resolved) && checkState === "ready" && (mode === "draft" || canPublish);

  async function publishLanded(keys: string[]): Promise<number> {
    let pending = [...new Set(keys)];
    let published = 0;
    for (let run = 0; run < 50 && pending.length > 0; run += 1) {
      const before = pending.length;
      const dstToStaged = new Map(pending.map((key) => [key.replace(/^content-staging\//, "content-files/"), key]));
      const res = await adminApi.publishStaged(pending);
      published += res.published.length;
      const finished = new Set<string>();
      for (const dst of res.published) {
        const staged = dstToStaged.get(dst);
        if (staged) finished.add(staged);
      }
      for (const key of res.failedKeys ?? []) finished.add(key);
      for (const key of res.skippedKeys ?? []) finished.add(key);
      pending = pending.filter((key) => !finished.has(key));
      if (res.complete || res.remaining === 0 || pending.length === 0) break;
      if (res.published.length === 0 && pending.length >= before) break;
    }
    return published;
  }

  async function handleUpload() {
    if (!ready) return;
    haptic("light");
    setUploading(true);
    const byId = new Map(items.map((item) => [item.id, item]));
    const toSave = resolved.filter((entry) => entry.save && entry.finalPath);
    const failedIds = new Set<string>();
    const landed: string[] = [];
    for (const entry of toSave) {
      const item = byId.get(entry.id)!;
      const dropped = { ...item.dropped, relativePath: entry.finalPath! };
      setProgress({ name: item.dropped.file.name, fraction: 0 });
      try {
        landed.push(await uploadStagedFile(dropped, destination, (fraction) =>
          setProgress({ name: item.dropped.file.name, fraction })));
      } catch (err) {
        failedIds.add(entry.id);
        toast({
          title: t("admin.content.browser.uploadFailed", { name: item.dropped.file.name }),
          description: String(err),
          variant: "destructive",
        });
      }
    }
    setProgress(null);

    let published = false;
    if (mode === "publish" && landed.length > 0 && failedIds.size === 0) {
      try {
        const count = await publishLanded(landed);
        published = count === landed.length;
        if (published) {
          toast({ title: t("admin.content.upload.published", { n: count }) });
        } else {
          toast({
            title: t("admin.content.upload.publishPartial", { n: landed.length - count }),
            variant: "destructive",
          });
        }
      } catch (err) {
        toast({
          title: t("admin.content.upload.publishPartial", { n: landed.length }),
          description: String(err),
          variant: "destructive",
        });
      }
    } else if (landed.length > 0) {
      toast({ title: t("admin.content.dropzone.stagedUploaded", { n: landed.length, dest: destinationLabel }) });
    }
    setUploading(false);
    // Only failures stay queued, so retry never re-uploads what landed.
    setItems((prev) => prev.filter((item) => failedIds.has(item.id)));
    if (landed.length > 0) onStagedUploaded({ destination, keys: landed, published });
  }

  const patchItem = (id: string, patch: Partial<UploadQueueItem>) =>
    setItems((prev) => prev.map((item) => item.id === id ? { ...item, ...patch } : item));

  return (
    <Dialog open={open} onOpenChange={(o) => !o && !uploading && onClose()}>
      <DialogContent className="max-h-[92dvh] overflow-y-auto p-4 sm:max-w-2xl sm:p-6 osler-scroll-y">
        <DialogHeader>
          <DialogTitle>{t("admin.content.dropzone.title")}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3 py-2">
          <p className="text-xs text-muted-foreground">{t("admin.content.upload.stagedDesc")}</p>

          {canAdmin && (
            <div className="space-y-1.5 border border-border rounded-lg p-2.5 bg-card/60">
              <label className="block text-2xs font-medium uppercase tracking-wider text-muted-foreground">
                {t("admin.content.upload.destination")}
              </label>
              <div className="flex items-center gap-2">
                <Select aria-label={t("admin.content.upload.destination")} value={category} onValueChange={setCategory} disabled={uploading}>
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
                  <span className="shrink-0">content-staging/</span>
                  <Input aria-label={t("admin.content.upload.destination")}
                    value={subpath}
                    disabled={uploading}
                    onChange={(e) => setSubpath(e.target.value)}
                    placeholder="cardiology/…"
                    className="flex-1 h-8 font-mono text-xs"
                  />
                </div>
              </div>
              <p className="text-2xs text-muted-foreground/80 break-all" dir="ltr">
                {t("admin.content.upload.destinationPreview", { dest: destinationLabel })}
              </p>
            </div>
          )}

          <ContentDropzone
            compact={items.length > 0}
            onFiles={(files) => setItems((prev) => [...prev, ...files.map(queueItem)])}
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
              {checkState === "failed" && (
                <Button size="sm" variant="outline" onClick={() => setCheckNonce((n) => n + 1)}>
                  {t("admin.content.upload.preview.retryCheck")}
                </Button>
              )}
            </div>
          )}

          {items.length > 0 && (
            <FolderUploadPreview
              items={previewItems}
              disabled={uploading}
              onPathChange={(id, path) => patchItem(id, { path, decision: undefined })}
              onIncludeChange={(id, include) => patchItem(id, { include })}
              onDecisionChange={(id, decision) => patchItem(id, { decision })}
              onRemove={(id) => setItems((prev) => prev.filter((item) => item.id !== id))}
              onApplyDecisionToAll={(decision) =>
                setItems((prev) => prev.map((item) => {
                  const entry = resolved.find((candidate) => candidate.id === item.id);
                  return entry?.duplicate && item.include ? { ...item, decision } : item;
                }))}
            />
          )}

          {items.length > 0 && (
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
                    disabled={uploading || (value === "publish" && !canPublish)}
                    onChange={() => setMode(value)}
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
              <><Upload className="me-1.5 size-3.5" />{t(mode === "publish" ? "admin.content.upload.publishNow" : "admin.content.upload.saveDraft", { n: saveCount })}</>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
