"use client";

/**
 * PdfsAdmin — the PDF shelf, managed from the admin instead of by hand in the
 * content tree.
 *
 * The shelf at /pdfs reads whatever the library content tree holds, so this
 * page writes nothing of its own: it lists the real `content-files/library/`
 * keys, groups them by folder, and edits the SAME `<file>.meta.json` sidecar
 * the content editor writes. A title changed here is the title the shelf and
 * the article reader show, because both read that sidecar.
 *
 * Permissions are the studio's: the page is readable by any admin identity and
 * only `manageContent` can save, which is the same gate that governs the
 * content editor's metadata panel.
 */

import * as React from "react";
import { Folder, FileText, Loader2, RotateCcw, Search, ExternalLink, Link2, FolderInput, Trash2 } from "lucide-react";
import { AdminPageFrame } from "@/components/osler/admin/admin-page-frame";
import { adminApi, errText } from "@/components/osler/admin/admin-api";
import { useAdminIdentity } from "@/components/osler/admin/admin-context";
import { EmptyState, FormNotice, LoadingState } from "@/components/osler/ui-primitives";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/components/osler/i18n-provider";
import { useToast } from "@/hooks/use-toast";
import { haptic } from "@/lib/osler/native";
import { contentFileUrl } from "@/lib/osler/content-url";
import { isPdfPath } from "@/lib/osler/pdf-file";
import { cn } from "@/lib/utils";

/** Every key this page touches lives under the library category. */
const LIBRARY_PREFIX = "content-files/library/";
/** Hard stop on pagination, so a huge bucket cannot hang the page. */
const MAX_PAGES = 20;

interface PdfRow {
  /** Full R2 key, e.g. content-files/library/ent/ENT-E-book/ENT E-book.pdf */
  key: string;
  /** Path relative to the library root — what `?article=` carries. */
  path: string;
  /** Folder path relative to the library root ("" for the root shelf). */
  folder: string;
  /** File name without the folder. */
  name: string;
  size: number;
  /** Sidecar key, when one exists in the listing. */
  sidecarKey: string | null;
  /** Parsed sidecar (title/lang/…), or null when there is none. */
  meta: Record<string, unknown> | null;
  title: string;
}

/** `<file>.pdf` → `<file>.meta.json`, the sidecar the readers merge. */
function sidecarKeyFor(key: string): string {
  return key.replace(/\.[^./]+$/, ".meta.json");
}

function titleFromName(name: string): string {
  return name.replace(/\.pdf$/i, "").replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function folderOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

function formatSize(bytes: number): string {
  if (!bytes) return "—";
  const mb = bytes / (1024 * 1024);
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function PdfsAdmin() {
  const { t } = useI18n();
  const identity = useAdminIdentity();
  const canManage = identity.capabilities.manageContent;
  const { toast } = useToast();

  const [rows, setRows] = React.useState<PdfRow[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [query, setQuery] = React.useState("");
  const [savingKey, setSavingKey] = React.useState<string | null>(null);
  const [draftTitles, setDraftTitles] = React.useState<Record<string, string>>({});
  const [moveTarget, setMoveTarget] = React.useState<PdfRow | null>(null);
  const [moveFolder, setMoveFolder] = React.useState("");
  const [moveName, setMoveName] = React.useState("");
  const [deleteTarget, setDeleteTarget] = React.useState<PdfRow | null>(null);
  const [busy, setBusy] = React.useState(false);

  const load = React.useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      // One paginated walk of the library prefix: it lists the PDFs AND their
      // sidecars, so a missing sidecar costs no extra 404 probe.
      const keys: Array<{ key: string; size: number }> = [];
      let cursor: string | null = null;
      for (let page = 0; page < MAX_PAGES; page++) {
        const res = await adminApi.listR2Keys(LIBRARY_PREFIX, cursor ?? undefined, "content-files");
        keys.push(...res.items.map((item) => ({ key: item.key, size: item.size })));
        cursor = res.cursor;
        if (!cursor) break;
      }

      const sidecarKeys = new Set(keys.map((item) => item.key).filter((key) => key.endsWith(".meta.json")));
      const pdfs = keys.filter((item) => isPdfPath(item.key));

      // Sidecars only for PDFs that have one, in bounded batches so a large
      // library does not open a hundred requests at once.
      const sidecarText = new Map<string, string>();
      const withSidecar = pdfs.filter((item) => sidecarKeys.has(sidecarKeyFor(item.key)));
      for (let i = 0; i < withSidecar.length; i += 8) {
        const batch = withSidecar.slice(i, i + 8);
        await Promise.all(
          batch.map(async (item) => {
            try {
              const res = await adminApi.getR2Content(sidecarKeyFor(item.key));
              sidecarText.set(item.key, res.body);
            } catch {
              // A sidecar that cannot be read is treated as absent — the
              // filename title still shows, and saving rewrites it.
            }
          }),
        );
      }

      const next: PdfRow[] = pdfs.map((item) => {
        const path = item.key.slice(LIBRARY_PREFIX.length);
        const name = path.slice(path.lastIndexOf("/") + 1);
        const raw = sidecarText.get(item.key);
        let meta: Record<string, unknown> | null = null;
        if (raw) {
          try {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) meta = parsed as Record<string, unknown>;
          } catch {
            meta = null;
          }
        }
        const title = typeof meta?.title === "string" && meta.title.trim() ? meta.title.trim() : titleFromName(name);
        return {
          key: item.key,
          path,
          folder: folderOf(path),
          name,
          size: item.size,
          sidecarKey: sidecarKeys.has(sidecarKeyFor(item.key)) ? sidecarKeyFor(item.key) : null,
          meta,
          title,
        };
      });

      next.sort((a, b) => a.folder.localeCompare(b.folder) || a.title.localeCompare(b.title));
      setRows(next);
      setDraftTitles({});
    } catch (err) {
      setLoadError(errText(err));
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load]);

  const saveTitle = React.useCallback(
    async (row: PdfRow) => {
      const next = (draftTitles[row.key] ?? row.title).trim();
      if (!next || next === row.title) {
        setDraftTitles((d) => {
          const copy = { ...d };
          delete copy[row.key];
          return copy;
        });
        return;
      }
      haptic("selection");
      setSavingKey(row.key);
      try {
        // Merge over the existing sidecar so a title edit never drops the
        // language, specialty or tags an editor already set.
        const body = JSON.stringify({ ...(row.meta ?? {}), title: next }, null, 2);
        await adminApi.uploadFile(row.sidecarKey ?? sidecarKeyFor(row.key), body);
        setRows((all) => all.map((item) => (item.key === row.key ? { ...item, title: next, sidecarKey: sidecarKeyFor(row.key) } : item)));
        setDraftTitles((d) => {
          const copy = { ...d };
          delete copy[row.key];
          return copy;
        });
        toast({ title: t("admin.pdfs.saved") });
      } catch (err) {
        toast({ title: t("admin.pdfs.saveFailed"), description: errText(err), variant: "destructive" });
      } finally {
        setSavingKey(null);
      }
    },
    [draftTitles, t, toast],
  );

  /** Rebuild the library manifest after a key moved or disappeared, so the
   *  shelf stops listing a file that is no longer there. */
  const refreshManifest = React.useCallback(async () => {
    try {
      await adminApi.regenerateManifest("library", "library/");
    } catch (err) {
      toast({
        title: t("admin.pdfs.manifestFailed"),
        description: errText(err),
        variant: "destructive",
      });
    }
  }, [t, toast]);

  const openMove = React.useCallback((row: PdfRow) => {
    haptic("light");
    setMoveTarget(row);
    setMoveFolder(row.folder);
    setMoveName(row.name);
  }, []);

  const confirmMove = React.useCallback(async () => {
    if (!moveTarget) return;
    const folder = moveFolder.trim().replace(/^\/+|\/+$/g, "");
    const name = moveName.trim().endsWith(".pdf") ? moveName.trim() : `${moveName.trim()}.pdf`;
    const to = `${LIBRARY_PREFIX}${folder ? `${folder}/` : ""}${name}`;
    if (to === moveTarget.key) {
      setMoveTarget(null);
      return;
    }
    setBusy(true);
    try {
      await adminApi.renameR2Key(moveTarget.key, to);
      // The sidecar travels with the file, or the title would be left behind
      // under the old path.
      if (moveTarget.sidecarKey) {
        try {
          await adminApi.renameR2Key(moveTarget.sidecarKey, sidecarKeyFor(to));
        } catch {
          // A sidecar that could not move is not worth failing the whole
          // operation: the file is where the admin asked for it.
        }
      }
      await refreshManifest();
      setMoveTarget(null);
      toast({ title: t("admin.pdfs.moved") });
      void load();
    } catch (err) {
      toast({ title: t("admin.pdfs.moveFailed"), description: errText(err), variant: "destructive" });
    } finally {
      setBusy(false);
    }
  }, [moveTarget, moveFolder, moveName, refreshManifest, toast, t, load]);

  const confirmDelete = React.useCallback(async () => {
    if (!deleteTarget) return;
    setBusy(true);
    try {
      await adminApi.deleteR2Key(deleteTarget.key);
      if (deleteTarget.sidecarKey) {
        try {
          await adminApi.deleteR2Key(deleteTarget.sidecarKey);
        } catch {
          // Leaving an orphan sidecar is harmless; it is never listed.
        }
      }
      await refreshManifest();
      setDeleteTarget(null);
      toast({ title: t("admin.pdfs.deleted") });
      void load();
    } catch (err) {
      toast({ title: t("admin.pdfs.deleteFailed"), description: errText(err), variant: "destructive" });
    } finally {
      setBusy(false);
    }
  }, [deleteTarget, refreshManifest, toast, t, load]);

  const copyShelfLink = React.useCallback(
    async (row: PdfRow) => {
      haptic("light");
      const href = `${window.location.origin}/pdfs/?article=${encodeURIComponent(row.path)}`;
      try {
        await navigator.clipboard.writeText(href);
        toast({ title: t("admin.pdfs.copied") });
      } catch (err) {
        toast({
          title: t("admin.pdfs.copyFailed"),
          description: errText(err),
          variant: "destructive",
        });
      }
    },
    [t, toast],
  );

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((row) =>
      `${row.title} ${row.name} ${row.folder}`.toLowerCase().includes(q),
    );
  }, [rows, query]);

  const groups = React.useMemo(() => {
    const map = new Map<string, PdfRow[]>();
    for (const row of filtered) {
      const list = map.get(row.folder) ?? [];
      list.push(row);
      map.set(row.folder, list);
    }
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [filtered]);

  return (
    <AdminPageFrame
      title={t("admin.pdfs.title")}
      subtitle={t("admin.pdfs.subtitle")}
      inlineIcon={FileText}
      breadcrumbs={[{ label: t("admin.nav.content"), href: "/admin/content" }, { label: t("admin.nav.pdfs") }]}
      actions={
        <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
          <RotateCcw className={cn("size-3.5 me-1.5", loading && "animate-spin")} />
          {t("admin.pdfs.refresh")}
        </Button>
      }
    >
      {!canManage && (
        <FormNotice tone="warning" message={t("admin.pdfs.readOnly")} className="mb-4" />
      )}

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div className="relative min-w-56 flex-1">
          <Search className="pointer-events-none absolute inset-y-0 start-3 my-auto size-4 text-muted-foreground" />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t("admin.pdfs.search")}
            aria-label={t("admin.pdfs.search")}
            className="ps-9"
          />
        </div>
        <span className="text-xs text-muted-foreground tabular-nums">
          {filtered.length === 1 ? t("admin.pdfs.countOne") : t("admin.pdfs.count", { n: filtered.length })}
        </span>
      </div>

      {loading && rows.length === 0 ? (
        <LoadingState className="py-16" />
      ) : loadError ? (
        <EmptyState
          icon={FileText}
          title={t("admin.pdfs.loadFailed")}
          description={loadError}
          actions={
            <Button variant="outline" onClick={() => void load()}>
              {t("common.retry")}
            </Button>
          }
        />
      ) : groups.length === 0 ? (
        <EmptyState
          icon={FileText}
          title={query ? t("admin.pdfs.noResults") : t("admin.pdfs.empty")}
          description={query ? t("admin.pdfs.noResultsDesc") : t("admin.pdfs.emptyDesc")}
        />
      ) : (
        <div className="space-y-5">
          {groups.map(([folder, items]) => (
            <section key={folder || "__root"} className="rounded-xl border border-border bg-card">
              <header className="flex items-center gap-2 border-b border-border px-4 py-2.5">
                <Folder className="size-3.5 text-muted-foreground" />
                <h2 className="truncate text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  {folder || t("admin.pdfs.rootFolder")}
                </h2>
                <span className="ms-auto text-2xs text-muted-foreground tabular-nums">
                  {items.length === 1
                    ? t("admin.pdfs.folderCountOne")
                    : t("admin.pdfs.folderCount", { n: items.length })}
                </span>
              </header>
              <ul className="divide-y divide-border">
                {items.map((row) => (
                  <li key={row.key} className="flex flex-wrap items-center gap-3 px-4 py-3">
                    <div className="min-w-0 flex-1">
                      <Input
                        value={draftTitles[row.key] ?? row.title}
                        disabled={!canManage || savingKey === row.key}
                        aria-label={t("admin.pdfs.titleLabel")}
                        onChange={(event) =>
                          setDraftTitles((d) => ({ ...d, [row.key]: event.target.value }))
                        }
                        onBlur={() => void saveTitle(row)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            event.preventDefault();
                            (event.target as HTMLInputElement).blur();
                          }
                          if (event.key === "Escape") {
                            setDraftTitles((d) => {
                              const copy = { ...d };
                              delete copy[row.key];
                              return copy;
                            });
                            (event.target as HTMLInputElement).blur();
                          }
                        }}
                        className="h-9 max-w-md font-medium"
                      />
                      <p className="mt-1 truncate text-2xs text-muted-foreground" title={row.path}>
                        {row.name} · {formatSize(row.size)}
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {savingKey === row.key && (
                        <Loader2 className="size-4 animate-spin text-muted-foreground" aria-hidden />
                      )}
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => void copyShelfLink(row)}
                        title={t("admin.pdfs.copyLink")}
                        aria-label={t("admin.pdfs.copyLink")}
                      >
                        <Link2 className="size-4" />
                      </Button>
                      {canManage && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => openMove(row)}
                          title={t("admin.pdfs.move")}
                          aria-label={t("admin.pdfs.move")}
                        >
                          <FolderInput className="size-4" />
                        </Button>
                      )}
                      {canManage && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            haptic("warning");
                            setDeleteTarget(row);
                          }}
                          title={t("admin.pdfs.delete")}
                          aria-label={t("admin.pdfs.delete")}
                          className="text-destructive hover:text-destructive"
                        >
                          <Trash2 className="size-4" />
                        </Button>
                      )}
                      <a
                        href={contentFileUrl("library", row.path)}
                        target="_blank"
                        rel="noreferrer"
                        className="osler-icon-btn flex size-9 items-center justify-center"
                        title={t("admin.pdfs.open")}
                        aria-label={t("admin.pdfs.open")}
                      >
                        <ExternalLink className="size-4" />
                      </a>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}

      <Dialog open={!!moveTarget} onOpenChange={(open) => !open && !busy && setMoveTarget(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("admin.pdfs.moveTitle")}</DialogTitle>
            <DialogDescription>{t("admin.pdfs.moveDesc")}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <label className="block text-xs font-medium text-muted-foreground">
              {t("admin.pdfs.moveFolder")}
              <Input
                value={moveFolder}
                onChange={(event) => setMoveFolder(event.target.value)}
                placeholder={t("admin.pdfs.moveFolderHint")}
                className="mt-1"
              />
            </label>
            <label className="block text-xs font-medium text-muted-foreground">
              {t("admin.pdfs.moveName")}
              <Input
                value={moveName}
                onChange={(event) => setMoveName(event.target.value)}
                className="mt-1"
              />
            </label>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setMoveTarget(null)} disabled={busy}>
              {t("common.cancel")}
            </Button>
            <Button onClick={() => void confirmMove()} disabled={busy || !moveName.trim()}>
              {busy && <Loader2 className="size-4 me-1.5 animate-spin" />}
              {t("admin.pdfs.moveConfirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!deleteTarget} onOpenChange={(open) => !open && !busy && setDeleteTarget(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("admin.pdfs.deleteTitle")}</DialogTitle>
            <DialogDescription>
              {t("admin.pdfs.deleteDesc", { name: deleteTarget?.name ?? "" })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteTarget(null)} disabled={busy}>
              {t("common.cancel")}
            </Button>
            <Button variant="destructive" onClick={() => void confirmDelete()} disabled={busy}>
              {busy && <Loader2 className="size-4 me-1.5 animate-spin" />}
              {t("admin.pdfs.deleteConfirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </AdminPageFrame>
  );
}
