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
  stagedKeyFor,
  uploadStagedFile,
  type DroppedFile,
} from "@/components/osler/admin/content-dropzone";
import { CATEGORIES, folderPathOf, isDraftsFolder } from "./types";
import { parseContentPrefix } from "./folder-prefix";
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

export function UploadDialog({
  open,
  onClose,
  onStagedUploaded,
  canAdmin,
}: {
  open: boolean;
  onClose: () => void;
  onStagedUploaded: (info: { destination: string; keys: string[] }) => void;
  canAdmin: boolean;
}) {
  const { t, lang } = useI18n();
  const { toast } = useToast();
  const [category, setCategory] = React.useState("qbank");
  const [subpath, setSubpath] = React.useState("");
  const [dropped, setDropped] = React.useState<DroppedFile[]>([]);
  const [uploading, setUploading] = React.useState(false);
  // Byte progress of the file currently uploading. A large file takes many
  // part requests, and without this the dialog shows only a spinner for what
  // may be minutes — indistinguishable from a hang, which is how a failed
  // 100 MB upload looked in the first place.
  const [progress, setProgress] = React.useState<{ name: string; fraction: number } | null>(null);

  React.useEffect(() => {
    if (!open) setDropped([]);
  }, [open]);

  const destination = subpath.trim() ? `${category}/${subpath.trim().replace(/^\/+/, "")}` : category;
  const destinationLabel = `content-staging/${destination}/`;

  async function handleUpload() {
    if (dropped.length === 0) return;
    haptic("light");
    setUploading(true);
    let unique = dropped;
    try {
      unique = Array.from(
        new Map(dropped.map((d) => [stagedKeyFor(d, destination), d])).values(),
      );
    } catch {}
    let success = 0;
    // Files that failed, kept in the queue so a retry re-attempts only them.
    // Previously the whole queue (including successes) stayed staged, so
    // re-clicking Upload re-uploaded everything — billed R2 ops each time.
    const failed: typeof unique = [];
    const landed: string[] = [];
    for (const d of unique) {
      // Small files never report progress (nothing to report in one request),
      // so seed the bar per file — otherwise a [large, small] queue leaves the
      // previous file's 100% on screen through the small one's whole upload.
      setProgress({ name: d.file.name, fraction: 0 });
      try {
        await uploadStagedFile(d, destination, (fraction) => setProgress({ name: d.file.name, fraction }));
        success += 1;
        try {
          landed.push(stagedKeyFor(d, destination));
        } catch {}
      } catch (err) {
        failed.push(d);
        toast({
          title: t("admin.content.browser.uploadFailed", { name: d.file.name }),
          description: String(err),
          variant: "destructive",
        });
      }
    }
    setProgress(null);
    setUploading(false);
    // The queue now holds only what failed, so a retry is a retry — not a
    // duplicate upload of the files that already landed.
    setDropped(failed);
    if (success > 0) {
      toast({
        title: t("admin.content.dropzone.stagedUploaded", { n: success, dest: destinationLabel }),
      });
      onStagedUploaded({ destination, keys: landed });
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-lg p-4 sm:p-6">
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
                <Select aria-label={t("admin.content.upload.destination")} value={category} onValueChange={setCategory}>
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
                    onChange={(e) => setSubpath(e.target.value)}
                    placeholder="qbank/cardiology/…"
                    className="flex-1 h-8 font-mono text-xs"
                  />
                </div>
              </div>
              <p className="text-2xs text-muted-foreground/80 break-all">
                {t("admin.content.upload.destinationPreview", { dest: destinationLabel })}
              </p>
            </div>
          )}

          <ContentDropzone
            onFiles={(files) => {
              setDropped((prev) => {
                try {
                  const seen = new Set(prev.map((p) => stagedKeyFor(p, destination)));
                  const fresh = files.filter((f) => {
                    const k = stagedKeyFor(f, destination);
                    if (seen.has(k)) return false;
                    seen.add(k);
                    return true;
                  });
                  return fresh.length > 0 ? [...prev, ...fresh] : prev;
                } catch {
                  return [...prev, ...files];
                }
              });
            }}
          />

          {dropped.length > 0 && (
            <div className="min-w-0 space-y-1.5">
              <p className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
                {t("admin.content.queuedFiles", { n: dropped.length })}
              </p>
              <div className="max-h-40 min-w-0 space-y-1 overflow-x-hidden overflow-y-auto osler-scroll-y">
                {dropped.map((d, i) => (
                  <div
                    key={i}
                    className="flex min-w-0 items-center gap-2 overflow-hidden px-2 py-1 border border-border rounded-md bg-card/60 text-xs"
                  >
                    <FilePlus className="size-3 text-muted-foreground shrink-0" />
                    <span className="min-w-0 max-w-full flex-1 truncate font-mono">
                      {destinationLabel}{d.relativePath ?? d.file.name}
                    </span>
                    <Button
                      size="iconSm"
                      variant="ghost"
                      onClick={() => setDropped((prev) => prev.filter((_, idx) => idx !== i))}
                      className="shrink-0 text-muted-foreground hover:text-destructive"
                      aria-label={t("common.remove")}
                      title={t("common.remove")}
                    >
                      <X className="size-3.5" />
                    </Button>
                  </div>
                ))}
              </div>
            </div>
          )}
          <p className="text-2xs text-muted-foreground">{t("admin.content.dropzone.hint")}</p>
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
          <Button size="sm" onClick={handleUpload} disabled={uploading || dropped.length === 0}>
            {uploading ? (
              <><Loader2 className="me-1.5 size-3.5 animate-spin" />{t("admin.content.dropzone.uploading", { n: dropped.length })}</>
            ) : (
              <><Upload className="me-1.5 size-3.5" />{t("admin.content.browser.upload")}{dropped.length > 0 ? ` (${dropped.length})` : ""}</>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

