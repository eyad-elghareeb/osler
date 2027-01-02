"use client";

/**
 * My Content page — the host-rendered surface of the official
 * `osler.my-content` plugin (off by default, free). A separate section
 * for the student's own questions and articles: they are never merged
 * into the native QBank/Library lists, they live only in this device's
 * IndexedDB (shared between accounts here, never synced), questions run
 * in the native QBank player/core, and JSON export is the backup.
 * Uninstalling deletes the local database after a warning.
 */

import * as React from "react";
import {
  BookOpen, Download, FolderPlus, HardDrive, ListChecks, Loader2, Pencil,
  Play, Plus, Trash2, Upload, X,
} from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { EmptyState, PageHeader } from "@/components/osler/ui-primitives";
import { MarkdownContent } from "@/components/osler/qbank/markdown-content";
import { useToast } from "@/hooks/use-toast";
import { haptic } from "@/lib/osler/native";
import { downloadBlob } from "@/lib/osler/download";
import { useOslerRouter } from "@/lib/osler/navigation";
import { storage } from "@/lib/osler/storage";
import { cn } from "@/lib/utils";
import {
  CAPS, MY_CONTENT_SOURCE_UID, buildLaunchSpec, cleanFolderName, cleanText, compactOptions,
  exportDocument, exportExceedsImportCaps, findFolderByName, isDue, itemFingerprint,
  manualImageLimit, parseTagsInput, poolIdsOf, previewText, validateImport, validateItem,
  withImageText,
  type MyFolder, type MyImageRef, type MyItem, type MyQuestionType, type PendingItem,
} from "./model";
import {
  MyContentQuotaError, deleteMyFolder, deleteMyItem, importMyContent, listMyContent,
  myImageBlobs, newId, putMyFolder, putMyItem, resolveOrCreateMyFolder,
  setMyContentEnabledFlag,
  type MyContentLibrary,
} from "./db";
import { blobToDataUrl, storePendingImage, storePickedImage } from "./images";

/** Export the whole library as a JSON download. Also offered from the
 *  uninstall warning, so the backup path is one tap before deletion. */
export interface MyContentExportResult {
  count: number;
  /** The backup exceeds one import file's caps and cannot be
   *  re-imported in one piece; callers must warn, not stay silent. */
  tooLargeToReimport: boolean;
}

export async function exportMyContentFile(): Promise<MyContentExportResult> {
  const { items, folders } = await listMyContent();
  const imageIds = items.flatMap((item) => [
    ...item.images, ...item.explanationImages,
    ...(item.subs ?? []).flatMap((s) => s.images),
  ].map((i) => i.id));
  const blobs = await myImageBlobs([...new Set(imageIds)]);
  // A referenced image whose blob is gone must fail the export loudly:
  // a backup that silently drops images is worse than no backup,
  // especially from the uninstall warning.
  if (blobs.size !== new Set(imageIds).size) {
    throw new Error("some My Content images are missing on this device");
  }
  const dataUrls = new Map<string, string>();
  for (const [id, blob] of blobs) dataUrls.set(id, await blobToDataUrl(blob));
  const doc = exportDocument(folders, items, (image) => dataUrls.get(image.id) ?? null);
  const blob = new Blob([JSON.stringify(doc, null, 2)], { type: "application/json" });
  downloadBlob(blob, `osler-my-content-${new Date().toISOString().slice(0, 10)}.json`);
  return {
    count: items.length,
    tooLargeToReimport: exportExceedsImportCaps(
      items.length, folders.length, new Set(imageIds).size, blob.size,
    ),
  };
}

/** Validation/store errors are detailed English strings from the pure
 *  model (tests and logs read them). The UI localizes by category:
 *  Arabic never shows the raw English, and an unmapped error falls
 *  back to a localized generic instead of leaking through. */
const ERROR_RULES: Array<[RegExp, string]> = [
  [/must be an object/, "myContent.err.notObject"],
  [/field .* is refused/, "myContent.err.fieldRefused"],
  [/format must be|only version 1/, "myContent.err.format"],
  [/must be an array/, "myContent.err.listShape"],
  [/contains no questions/, "myContent.err.empty"],
  [/at most \d+|exceed \d+ bytes in total|limited to/, "myContent.err.tooMany"],
  [/already exists|duplicate/, "myContent.err.duplicate"],
  [/folder/, "myContent.err.folder"],
  [/is required|needs a model answer|needs 1-|needs at least/, "myContent.err.required"],
  [/options|correct/, "myContent.err.options"],
  [/unknown question type/, "myContent.err.type"],
  [/image/, "myContent.err.image"],
];
function localizeError(
  error: string, lang: string,
  tr: (key: string, vars?: Record<string, string | number>) => string,
): string {
  if (lang !== "ar" || /[\u0600-\u06FF]/.test(error)) return error;
  if (/images are missing/.test(error)) return tr("myContent.err.missingImage");
  const where = /^(question|article) (\d+)/.exec(error);
  const rule = ERROR_RULES.find(([pattern]) => pattern.test(error));
  const text = tr(rule ? rule[1] : "myContent.err.generic");
  return where ? `${where[1] === "question" ? "سؤال" : "مقال"} ${where[2]}: ${text}` : text;
}

interface ItemProgress {
  attempted: number;
  correct: number;
  wrong: boolean;
  flagged: boolean;
  due: boolean;
  /** Due pool questions (EMQ/passage subs count individually, matching
   *  the session the Due button actually starts). */
  dueCount: number;
  total: number;
}

function progressOf(item: MyItem): ItemProgress {
  const ids = poolIdsOf(item);
  let attempted = 0;
  let correct = 0;
  let wrong = false;
  let flagged = false;
  let dueCount = 0;
  for (const id of ids) {
    const record = storage.getRecord(MY_CONTENT_SOURCE_UID, id);
    if ((record?.attempts ?? 0) > 0) attempted += 1;
    if (record?.correct && (record?.attempts ?? 0) > 0) correct += 1;
    // Dismissed records are hidden by the native wrong/flagged/due
    // pools; the counts here must agree with the session they start.
    if (!record?.dismissed && !record?.correct && (record?.attempts ?? 0) > 0) wrong = true;
    if (!record?.dismissed && record?.flagged) flagged = true;
    if (isDue(record)) dueCount += 1;
  }
  return {
    attempted, correct, wrong, flagged,
    due: dueCount > 0, dueCount, total: ids.length,
  };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const QTYPE_KEYS: Record<MyQuestionType, string> = {
  mcq: "myContent.type.mcq",
  multi: "myContent.type.multi",
  written: "myContent.type.written",
  emq: "myContent.type.emq",
  passage: "myContent.type.passage",
};

export function MyContentPage({ itemId }: { itemId?: string | null }) {
  const { t, lang } = useI18n();
  const tr = t as (key: string, vars?: Record<string, string | number>) => string;
  const { toast } = useToast();
  const { navigate } = useOslerRouter();
  const [library, setLibrary] = React.useState<MyContentLibrary | null>(null);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [tab, setTab] = React.useState<"questions" | "articles">("questions");
  const [folderFilter, setFolderFilter] = React.useState<string | null>(null);
  const [tagFilter, setTagFilter] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [editor, setEditor] = React.useState<{ item: MyItem | null; kind: "question" | "article" } | null>(null);
  const [reader, setReader] = React.useState<MyItem | null>(null);
  const [confirmDelete, setConfirmDelete] = React.useState<MyItem | null>(null);
  const [confirmDeleteFolder, setConfirmDeleteFolder] = React.useState<MyFolder | null>(null);
  const [shownCount, setShownCount] = React.useState(60);
  const [importErrors, setImportErrors] = React.useState<string[] | null>(null);
  const [newFolderName, setNewFolderName] = React.useState("");
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);
  const openedDeepLink = React.useRef<string | null>(null);

  const reload = React.useCallback(async () => {
    try {
      setLibrary(await listMyContent());
      setLoadError(null);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error));
    }
  }, []);

  React.useEffect(() => {
    // The host only renders this page for an installed+enabled plugin;
    // record that on the device so offline search knows the state.
    setMyContentEnabledFlag(true);
    void reload();
    const onChange = () => void reload();
    window.addEventListener("osler-my-content-changed", onChange);
    window.addEventListener("osler-progress-changed", onChange);
    return () => {
      window.removeEventListener("osler-my-content-changed", onChange);
      window.removeEventListener("osler-progress-changed", onChange);
    };
  }, [reload]);

  // A global-search hit deep-links one item: articles open in the
  // reader, questions land highlighted in the list with Play beside them.
  React.useEffect(() => {
    if (!library || !itemId || openedDeepLink.current === itemId) return;
    const item = library.items.find((i) => i.id === itemId);
    if (!item) return;
    openedDeepLink.current = itemId;
    setTab(item.kind === "article" ? "articles" : "questions");
    setFolderFilter(null);
    setTagFilter(null);
    if (item.kind === "article") setReader(item);
    else {
      // Highlighting a card the student cannot see is no landing at
      // all: a search hit deep in a long library must scroll to it.
      window.setTimeout(() => {
        document.getElementById(`my-content-item-${item.id}`)
          ?.scrollIntoView({ block: "center", behavior: "smooth" });
      }, 350);
    }
  }, [library, itemId]);

  const questions = React.useMemo(
    () => (library?.items ?? []).filter((i) => i.kind === "question"),
    [library],
  );
  const articles = React.useMemo(
    () => (library?.items ?? []).filter((i) => i.kind === "article"),
    [library],
  );
  const visible = (tab === "questions" ? questions : articles).filter((item) =>
    (!folderFilter || item.folderId === folderFilter)
    && (!tagFilter || item.tags.includes(tagFilter)));
  const allTags = React.useMemo(
    () => [...new Set((library?.items ?? []).flatMap((i) => i.tags))].sort(),
    [library],
  );
  // A filter whose folder/tag no longer exists (deleted here or in
  // another tab, last tagged item edited) must clear itself — otherwise
  // the list stays empty with no chip left to tap to escape it.
  React.useEffect(() => {
    if (!library) return;
    if (folderFilter && !library.folders.some((f) => f.id === folderFilter)) {
      setFolderFilter(null);
    }
    if (tagFilter && !library.items.some((i) => i.tags.includes(tagFilter))) {
      setTagFilter(null);
    }
  }, [library, folderFilter, tagFilter]);

  const filteredQuestions = questions.filter((item) =>
    (!folderFilter || item.folderId === folderFilter)
    && (!tagFilter || item.tags.includes(tagFilter)));
  // Session buttons act on what the student is looking at (folder + tag
  // filters together), so their counts are the filtered counts too.
  // Progress is read once per question per library load: the counts
  // below and every card used to re-read storage five-plus times per
  // render, which a 10,000-item library feels on every keystroke.
  const progressById = React.useMemo(
    () => new Map(questions.map((q) => [q.id, progressOf(q)])),
    [questions],
  );
  const progressFor = (q: MyItem) => progressById.get(q.id) ?? progressOf(q);
  const dueCount = filteredQuestions.reduce((sum, q) => sum + progressFor(q).dueCount, 0);
  const wrongCount = filteredQuestions.filter((q) => progressFor(q).wrong).length;
  const flaggedCount = filteredQuestions.filter((q) => progressFor(q).flagged).length;
  const attemptedCount = questions.filter((q) => progressFor(q).attempted > 0).length;
  const globalDueCount = questions.reduce((sum, q) => sum + progressFor(q).dueCount, 0);
  // Render a page of cards, not the whole library: 10,000 cards is a
  // frozen phone. A deep-linked item expands the page to include it.
  React.useEffect(() => { setShownCount(60); }, [tab, folderFilter, tagFilter]);
  const deepLinkIndex = itemId ? visible.findIndex((i) => i.id === itemId) : -1;
  const shownItems = visible.slice(0, Math.max(shownCount, deepLinkIndex + 1));

  const startSession = (mode: "all" | "due" | "wrong" | "flagged" | "item", itemId?: string) => {
    haptic("selection");
    navigate("qbank", {
      myContent: buildLaunchSpec({
        mode, itemId,
        folderId: folderFilter ?? undefined,
        tag: tagFilter ?? undefined,
      }),
    });
  };

  const runImport = async (file: File) => {
    setBusy(true);
    try {
      if (file.size > CAPS.importFileBytes) {
        setImportErrors([tr("myContent.importTooLarge", { mb: Math.round(CAPS.importFileBytes / 1024 / 1024) })]);
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(await file.text());
      } catch {
        setImportErrors([tr("myContent.importNotJson")]);
        return;
      }
      const verdict = validateImport(parsed);
      if (!verdict.ok) {
        setImportErrors(verdict.errors);
        return;
      }
      // Exact duplicates are skipped, not doubled: restoring a backup
      // onto a device that already holds it (or importing one file
      // twice) must not split progress across twin items. Read fresh:
      // the page state may predate another tab's import.
      const fresh = await listMyContent().catch(() => library);
      const folderNameById = new Map((fresh?.folders ?? []).map((f) => [f.id, f.name]));
      const seen = new Set((fresh?.items ?? []).map((item) =>
        itemFingerprint(item, item.folderId ? folderNameById.get(item.folderId) ?? null : null)));
      const importFolderName = new Map(verdict.folders.map((f) => [f.importKey, f.name]));
      const pendingItems = verdict.items.filter((pending) => {
        const print = itemFingerprint(
          pending,
          pending.folderId ? importFolderName.get(pending.folderId) ?? null : null,
        );
        if (seen.has(print)) return false;
        seen.add(print);
        return true;
      });
      const skippedDuplicates = verdict.items.length - pendingItems.length;
      if (pendingItems.length === 0) {
        haptic("warning");
        toast({
          title: tr("myContent.imported", { n: 0 }),
          description: `${skippedDuplicates} — ${tr("myContent.err.duplicate")}`,
        });
        return;
      }
      // Decode + re-encode every image before anything is written, so a
      // bad image refuses the whole import with the library untouched.
      const blobs = new Map<string, Blob>();
      const materialise = async (pending: PendingItem): Promise<MyItem> => {
        const convert = async (list: PendingItem["images"]): Promise<MyImageRef[]> => {
          const refs: MyImageRef[] = [];
          for (const image of list) {
            const stored = await storePendingImage(image);
            blobs.set(stored.ref.id, stored.blob);
            refs.push(stored.ref);
          }
          return refs;
        };
        return {
          ...pending,
          id: newId(pending.kind === "article" ? "art" : "q"),
          folderId: null,
          images: await convert(pending.images),
          explanationImages: await convert(pending.explanationImages),
          subs: pending.subs
            ? await Promise.all(pending.subs.map(async (sub) => ({
              ...sub, id: newId("sub"), images: await convert(sub.images),
            })))
            : undefined,
        };
      };
      const items: MyItem[] = [];
      for (const pending of pendingItems) items.push(await materialise(pending));
      // Folders: reuse an existing folder with the same name, else create.
      const existingByName = new Map((fresh?.folders ?? []).map((f) => [f.name.toLowerCase(), f]));
      const newFolders: MyFolder[] = [];
      const folderIdByRef = new Map<string, string>();
      for (const folder of verdict.folders) {
        const existing = existingByName.get(folder.name.toLowerCase());
        if (existing) {
          folderIdByRef.set(folder.importKey, existing.id);
          folderIdByRef.set(folder.name, existing.id);
        } else {
          const created: MyFolder = {
            id: newId("folder"), name: folder.name,
            createdAt: Date.now(), updatedAt: Date.now(),
          };
          newFolders.push(created);
          folderIdByRef.set(folder.importKey, created.id);
          folderIdByRef.set(folder.name, created.id);
        }
      }
      pendingItems.forEach((pending, i) => {
        if (pending.folderId) items[i].folderId = folderIdByRef.get(pending.folderId) ?? null;
      });
      await importMyContent(newFolders, items, blobs);
      haptic("success");
      toast({
        title: tr("myContent.imported", { n: items.length }),
        ...(skippedDuplicates > 0
          ? { description: `${skippedDuplicates} — ${tr("myContent.err.duplicate")}` }
          : {}),
      });
      await reload();
    } catch (error) {
      haptic("error");
      setImportErrors([
        error instanceof MyContentQuotaError
          ? tr("myContent.quota")
          : error instanceof Error ? localizeError(error.message, lang, tr) : tr("myContent.failed"),
      ]);
    } finally {
      setBusy(false);
    }
  };

  const runExport = async () => {
    setBusy(true);
    try {
      const result = await exportMyContentFile();
      haptic(result.tooLargeToReimport ? "warning" : "success");
      toast({
        title: result.tooLargeToReimport
          ? tr("myContent.exportTooLarge")
          : tr("myContent.exported", { n: result.count }),
        ...(result.tooLargeToReimport ? { variant: "destructive" as const } : {}),
      });
    } catch {
      haptic("error");
      toast({ title: tr("myContent.failed"), variant: "destructive" });
    } finally {
      setBusy(false);
    }
  };

  const addFolder = () => {
    // Same identity rule as import: folder names are case-insensitively
    // unique. Re-adding an existing name selects that folder instead of
    // creating a twin.
    const name = cleanFolderName(newFolderName);
    setNewFolderName("");
    if (!name) return;
    const existing = findFolderByName(library?.folders ?? [], name);
    if (existing) { setFolderFilter(existing.id); return; }
    if ((library?.folders.length ?? 0) >= CAPS.libraryFolders) {
      toast({ title: tr("myContent.failed"), variant: "destructive" });
      return;
    }
    void putMyFolder({
      id: newId("folder"), name, createdAt: Date.now(), updatedAt: Date.now(),
    }).then(reload).catch(() =>
      toast({ title: tr("myContent.failed"), variant: "destructive" }));
  };

  if (!library && !loadError) {
    return (
      <div className="osler-page flex-1 min-h-0">
        <div className="osler-page__inner flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground">
          <Loader2 className="size-5 animate-spin" /> {tr("common.loading")}
        </div>
      </div>
    );
  }

  return (
    <div className="osler-page flex-1 min-h-0">
      <div className="osler-page__inner flex flex-col gap-4">
        <PageHeader
          inline
          stackActions
          inlineIcon={BookOpen}
          title={tr("myContent.title")}
          subtitle={tr("myContent.subtitle")}
          actions={(
            <div className="flex flex-wrap gap-2">
              <Button size="sm" disabled={busy} onClick={() => { haptic("light"); setEditor({ item: null, kind: "question" }); }}>
                <Plus className="size-4" /> {tr("myContent.addQuestion")}
              </Button>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => { haptic("light"); setEditor({ item: null, kind: "article" }); }}>
                <Plus className="size-4" /> {tr("myContent.addArticle")}
              </Button>
              <Button size="sm" variant="outline" disabled={busy}
                onClick={() => { haptic("light"); fileInputRef.current?.click(); }}>
                <Upload className="size-4" /> {tr("myContent.import")}
              </Button>
              <Button size="sm" variant="outline" disabled={busy || (library?.items.length ?? 0) === 0}
                onClick={() => void runExport()}>
                <Download className="size-4" /> {tr("myContent.export")}
              </Button>
            </div>
          )}
        />
        <input
          ref={fileInputRef}
          type="file"
          accept="application/json,.json"
          className="hidden"
          aria-label={tr("myContent.import")}
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) void runImport(file);
          }}
        />

        <Card className="flex flex-wrap items-center gap-x-4 gap-y-1 p-3 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <HardDrive className="size-3.5" />
            {tr("myContent.localOnly", { size: formatBytes(library?.usageBytes ?? 0) })}
          </span>
          <span>{tr("myContent.stats", {
            questions: questions.length, articles: articles.length,
            attempted: attemptedCount, due: globalDueCount,
          })}</span>
        </Card>

        {loadError ? (
          <Card className="space-y-3 p-5">
            <p className="text-sm text-destructive">{tr("myContent.loadFailed")}</p>
            <Button size="sm" variant="outline" onClick={() => void reload()}>{tr("common.retry")}</Button>
          </Card>
        ) : null}

        {questions.length > 0 ? (
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={filteredQuestions.length === 0}
              onClick={() => startSession("all")}>
              <Play className="size-4" /> {tr("myContent.startAll")}
            </Button>
            <Button size="sm" variant="outline" disabled={dueCount === 0} onClick={() => startSession("due")}>
              {tr("myContent.startDue", { n: dueCount })}
            </Button>
            <Button size="sm" variant="outline" disabled={wrongCount === 0} onClick={() => startSession("wrong")}>
              {tr("myContent.startWrong")}
            </Button>
            <Button size="sm" variant="outline" disabled={flaggedCount === 0} onClick={() => startSession("flagged")}>
              {tr("myContent.startFlagged")}
            </Button>
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-2" role="group" aria-label={tr("myContent.title")}>
          {(["questions", "articles"] as const).map((value) => (
            <Button
              key={value}
              size="sm"
              variant={tab === value ? "default" : "outline"}
              aria-pressed={tab === value}
              onClick={() => { haptic("selection"); setTab(value); }}
            >
              {value === "questions"
                ? tr("myContent.tabQuestions", { n: questions.length })
                : tr("myContent.tabArticles", { n: articles.length })}
            </Button>
          ))}
          <span className="mx-1 h-5 w-px bg-border" aria-hidden="true" />
          <Button size="sm" variant={!folderFilter ? "secondary" : "ghost"}
            onClick={() => setFolderFilter(null)}>
            {tr("myContent.allFolders")}
          </Button>
          {(library?.folders ?? []).map((folder) => (
            <span key={folder.id} className="inline-flex items-center">
              <Button size="sm" variant={folderFilter === folder.id ? "secondary" : "ghost"}
                onClick={() => setFolderFilter(folderFilter === folder.id ? null : folder.id)}>
                {folder.name}
              </Button>
              <Button size="iconSm" variant="ghost" className="osler-touch-target" aria-label={tr("myContent.deleteFolder", { name: folder.name })}
                onClick={() => { haptic("light"); setConfirmDeleteFolder(folder); }}>
                <X className="size-3.5" />
              </Button>
            </span>
          ))}
          <span className="inline-flex items-center gap-1">
            <Input
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}
              placeholder={tr("myContent.newFolder")}
              aria-label={tr("myContent.newFolder")}
              className="h-8 w-36"
              maxLength={CAPS.folderChars}
              onKeyDown={(e) => {
                if (e.key !== "Enter") return;
                e.preventDefault();
                addFolder();
              }}
            />
            <Button size="iconSm" variant="outline" className="osler-touch-target" aria-label={tr("myContent.addFolder")}
              disabled={!cleanFolderName(newFolderName)}
              onClick={addFolder}>
              <FolderPlus className="size-4" />
            </Button>
          </span>
        </div>

        {allTags.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {allTags.map((tag) => (
              <button
                key={tag}
                type="button"
                aria-pressed={tagFilter === tag}
                onClick={() => setTagFilter(tagFilter === tag ? null : tag)}
                className={cn(
                  "osler-touch-target rounded-full border px-2.5 py-1 text-xs transition-colors",
                  tagFilter === tag
                    ? "border-primary bg-primary/10 text-foreground"
                    : "border-border text-muted-foreground hover:bg-muted/60",
                )}
              >
                {tag}
              </button>
            ))}
          </div>
        ) : null}

        {visible.length === 0 ? (
          folderFilter || tagFilter ? (
            <EmptyState
              icon={tab === "questions" ? ListChecks : BookOpen}
              title={tr("myContent.emptyFiltered")}
              description={tr("myContent.emptyFilteredHint")}
              actions={(
                <Button size="sm" onClick={() => { setFolderFilter(null); setTagFilter(null); }}>
                  {tr("myContent.clearFilters")}
                </Button>
              )}
            />
          ) : (
            <EmptyState
              icon={tab === "questions" ? ListChecks : BookOpen}
              title={tr(tab === "questions" ? "myContent.emptyQuestions" : "myContent.emptyArticles")}
              description={tr("myContent.emptyHint")}
              actions={(
                <div className="flex flex-wrap justify-center gap-2">
                  <Button size="sm" onClick={() => setEditor({
                    item: null, kind: tab === "questions" ? "question" : "article",
                  })}>
                    <Plus className="size-4" />
                    {tr(tab === "questions" ? "myContent.addQuestion" : "myContent.addArticle")}
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => fileInputRef.current?.click()}>
                    <Upload className="size-4" /> {tr("myContent.import")}
                  </Button>
                </div>
              )}
            />
          )
        ) : (
          <div className="grid gap-2 sm:grid-cols-2">
            {shownItems.map((item) => {
              const progress = item.kind === "question" ? progressFor(item) : null;
              const folder = library?.folders.find((f) => f.id === item.folderId);
              return (
                <Card
                  key={item.id}
                  id={`my-content-item-${item.id}`}
                  className={cn("flex flex-col gap-2 p-3.5", itemId === item.id && "border-primary")}
                >
                  <div className="flex items-start gap-2">
                    <div className="min-w-0 flex-1">
                      <div dir="auto" className="break-words text-sm font-semibold">{item.title}</div>
                      <p dir="auto" className="mt-0.5 line-clamp-2 break-words text-xs text-muted-foreground">
                        {previewText(item.kind === "article" ? item.body : item.stem)}
                      </p>
                    </div>
                    {progress?.due && progress.attempted > 0 ? (
                      <Badge variant="secondary">{tr("myContent.due")}</Badge>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                    {item.kind === "question" && item.qtype ? (
                      <Badge variant="outline">{tr(QTYPE_KEYS[item.qtype])}</Badge>
                    ) : null}
                    {folder ? <Badge variant="outline">{folder.name}</Badge> : null}
                    {item.tags.map((tag) => <Badge key={tag} variant="secondary">{tag}</Badge>)}
                    {progress ? (
                      <span>
                        {progress.attempted > 0
                          ? tr("myContent.progress", {
                            correct: progress.correct, attempted: progress.attempted, total: progress.total,
                          })
                          : tr("myContent.notAttempted")}
                        {progress.flagged ? ` · ${tr("myContent.flagged")}` : ""}
                      </span>
                    ) : null}
                  </div>
                  <div className="mt-auto flex gap-1.5">
                    {item.kind === "question" ? (
                      <Button size="sm" onClick={() => startSession("item", item.id)}>
                        <Play className="size-4" /> {tr("myContent.solve")}
                      </Button>
                    ) : (
                      <Button size="sm" onClick={() => { haptic("light"); setReader(item); }}>
                        <BookOpen className="size-4" /> {tr("myContent.read")}
                      </Button>
                    )}
                    <Button size="sm" variant="outline"
                      onClick={() => setEditor({ item, kind: item.kind })}>
                      <Pencil className="size-4" /> {tr("myContent.edit")}
                    </Button>
                    <Button size="sm" variant="ghost" aria-label={tr("myContent.deleteNamed", { name: item.title })}
                      onClick={() => setConfirmDelete(item)}>
                      <Trash2 className="size-4" />
                    </Button>
                  </div>
                </Card>
              );
            })}
          </div>
        )}
        {visible.length > shownItems.length ? (
          <Button variant="outline" className="self-center"
            onClick={() => { haptic("light"); setShownCount((n) => n + 60); }}>
            {tr("myContent.showMore", { n: visible.length - shownItems.length })}
          </Button>
        ) : null}
      </div>

      {editor ? (
        <ItemEditor
          item={editor.item}
          kind={editor.kind}
          folders={library?.folders ?? []}
          onClose={() => setEditor(null)}
          onSaved={async () => { setEditor(null); await reload(); }}
        />
      ) : null}

      {reader ? <ArticleReader item={reader} onClose={() => setReader(null)} /> : null}

      <Dialog open={!!confirmDelete} onOpenChange={(open) => { if (!open) setConfirmDelete(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{tr("myContent.deleteTitle")}</DialogTitle>
            <DialogDescription>
              {tr("myContent.deleteHint", { name: confirmDelete?.title ?? "" })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmDelete(null)}>{tr("common.cancel")}</Button>
            <Button
              variant="destructive"
              onClick={() => {
                const item = confirmDelete;
                setConfirmDelete(null);
                if (!item) return;
                void deleteMyItem(item.id).then(reload).catch(() =>
                  toast({ title: tr("myContent.failed"), variant: "destructive" }));
              }}
            >
              {tr("myContent.delete")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!confirmDeleteFolder} onOpenChange={(open) => { if (!open) setConfirmDeleteFolder(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle dir="auto">
              {tr("myContent.deleteFolder", { name: confirmDeleteFolder?.name ?? "" })}
            </DialogTitle>
            <DialogDescription>
              {tr("myContent.tabQuestions", {
                n: (library?.items ?? []).filter((i) => i.folderId === confirmDeleteFolder?.id && i.kind === "question").length,
              })}
              {" · "}
              {tr("myContent.tabArticles", {
                n: (library?.items ?? []).filter((i) => i.folderId === confirmDeleteFolder?.id && i.kind === "article").length,
              })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmDeleteFolder(null)}>{tr("common.cancel")}</Button>
            <Button
              variant="destructive"
              onClick={() => {
                const folder = confirmDeleteFolder;
                setConfirmDeleteFolder(null);
                if (!folder) return;
                if (folderFilter === folder.id) setFolderFilter(null);
                void deleteMyFolder(folder.id).then(reload).catch(() =>
                  toast({ title: tr("myContent.failed"), variant: "destructive" }));
              }}
            >
              {tr("myContent.delete")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!importErrors} onOpenChange={(open) => { if (!open) setImportErrors(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{tr("myContent.importFailed")}</DialogTitle>
            <DialogDescription>{tr("myContent.importFailedHint")}</DialogDescription>
          </DialogHeader>
          <ul className="max-h-64 list-disc space-y-1 overflow-y-auto ps-5 text-sm text-destructive">
            {(importErrors ?? []).map((error, i) => <li key={i} dir="auto">{localizeError(error, lang, tr)}</li>)}
          </ul>
          <DialogFooter>
            <Button onClick={() => setImportErrors(null)}>{tr("common.close")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function ArticleReader({ item, onClose }: { item: MyItem; onClose: () => void }) {
  const { t } = useI18n();
  const tr = t as (key: string, vars?: Record<string, string | number>) => string;
  const [imageUrls, setImageUrls] = React.useState<Array<{ url: string; alt: string; caption: string }>>([]);
  React.useEffect(() => {
    let alive = true;
    const urls: string[] = [];
    void myImageBlobs(item.images.map((i) => i.id)).then((blobs) => {
      const pairs: Array<{ url: string; alt: string; caption: string }> = [];
      for (const image of item.images) {
        const blob = blobs.get(image.id);
        if (!blob) continue;
        const url = URL.createObjectURL(blob);
        urls.push(url);
        pairs.push({ url, alt: image.alt ?? "", caption: image.caption ?? "" });
      }
      // Closed while loading: the cleanup already ran with an empty
      // list, so revoke here instead of leaking the object URLs.
      if (!alive) {
        for (const url of urls) URL.revokeObjectURL(url);
        return;
      }
      setImageUrls(pairs);
    });
    return () => {
      alive = false;
      for (const url of urls) URL.revokeObjectURL(url);
    };
  }, [item]);
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle dir="auto">{cleanText(item.title, CAPS.titleChars)}</DialogTitle>
          <DialogDescription>{tr("myContent.articleLocal")}</DialogDescription>
        </DialogHeader>
        <div dir="auto" className="min-w-0 break-words">
          <MarkdownContent
            markdown={cleanText(item.body, CAPS.articleChars)}
            category="library"
            packPath=""
            highlights={[]}
            target="body"
          />
        </div>
        {imageUrls.map(({ url, alt, caption }) => (
          <figure key={url} className="flex flex-col gap-1.5">
            <img src={url} alt={alt} className="max-w-full rounded-xl" loading="lazy" decoding="async" />
            {caption ? (
              <figcaption dir="auto" className="text-xs text-muted-foreground">{caption}</figcaption>
            ) : null}
          </figure>
        ))}
        <DialogFooter>
          <Button onClick={onClose}>{tr("common.close")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ── Manual editor ─────────────────────────────────────────────────────── */

interface DraftSub {
  /** Stable identity across edits/deletes of siblings: progress and
   *  images belong to this sub, not to its position in the list. */
  id: string;
  images: MyImageRef[];
  stem: string;
  optionsText: string;
  correctText: string;
  /** Multi-select passage sub: survives an edit even when it has one
   *  correct option (correctText alone cannot express that). */
  multiple?: boolean;
  explanation: string;
}

/** Folder-picker sentinel for "create a folder inline". Never a real
 *  folder id (those are `folder-<uuid>`), and resolved to one on save. */
const NEW_FOLDER_VALUE = "__new__";

function ItemEditor({ item, kind, folders, onClose, onSaved }: {
  item: MyItem | null;
  kind: "question" | "article";
  folders: MyFolder[];
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const { t, lang } = useI18n();
  const tr = t as (key: string, vars?: Record<string, string | number>) => string;
  const { toast } = useToast();
  const [qtype, setQtype] = React.useState<MyQuestionType>(item?.qtype ?? "mcq");
  const [title, setTitle] = React.useState(item?.title ?? "");
  const [stem, setStem] = React.useState(item?.kind === "article" ? "" : item?.stem ?? "");
  const [body, setBody] = React.useState(item?.body ?? "");
  const [passage, setPassage] = React.useState(item?.passage ?? "");
  const [theme, setTheme] = React.useState(item?.emqTheme ?? "");
  const [instruction, setInstruction] = React.useState(item?.emqInstruction ?? "");
  const [options, setOptions] = React.useState<string[]>(
    item?.options?.length ? item.options : ["", "", "", ""],
  );
  const [correct, setCorrect] = React.useState<number[]>(item?.correct ?? [0]);
  const [explanation, setExplanation] = React.useState(item?.explanation ?? "");
  const [modelAnswer, setModelAnswer] = React.useState(item?.modelAnswer ?? "");
  const [rubricText, setRubricText] = React.useState(
    (item?.rubric ?? []).map((r) => `${r.criterion} | ${r.points}`).join("\n"),
  );
  const [subs, setSubs] = React.useState<DraftSub[]>(
    item?.subs?.length
      ? item.subs.map((s) => ({
        id: s.id,
        images: s.images,
        stem: s.stem,
        optionsText: s.options.join("\n"),
        correctText: s.correct.join(","),
        multiple: s.multiple,
        explanation: s.explanation,
      }))
      : [{ id: newId("sub"), images: [], stem: "", optionsText: "", correctText: "0", explanation: "" }],
  );
  const [folderId, setFolderId] = React.useState<string>(item?.folderId ?? "");
  const [newFolderName, setNewFolderName] = React.useState("");
  const [tagsText, setTagsText] = React.useState((item?.tags ?? []).join(", "));
  const [difficulty, setDifficulty] = React.useState(item?.difficulty ? String(item.difficulty) : "");
  const [keptImages, setKeptImages] = React.useState<MyImageRef[]>(item?.images ?? []);
  const [keptExplanationImages, setKeptExplanationImages] = React.useState<MyImageRef[]>(
    item?.explanationImages ?? [],
  );
  const [pickedFiles, setPickedFiles] = React.useState<
    Array<{ file: File; alt: string; caption: string }>
  >([]);
  const [errors, setErrors] = React.useState<string[]>([]);
  const [busy, setBusy] = React.useState(false);

  const save = async () => {
    setBusy(true);
    setErrors([]);
    try {
      // Inline new folder: a blank/invalid name refuses the save up
      // front, before validation or any write, like the page field.
      if (folderId === NEW_FOLDER_VALUE && !cleanFolderName(newFolderName)) {
        setErrors([tr("myContent.err.folder")]);
        return;
      }
      const parseCorrect = (text: string) => text.split(/[,\s]+/).filter(Boolean).map(Number);
      // Blank option rows are placeholders: drop them AND remap the
      // correct indices, or a blank above the answer silently repoints
      // "correct" at the next option.
      const compacted = compactOptions(options, correct);
      const remapShared = (index: number) => compactOptions(options, [index]).correct[0] ?? -1;
      const raw: Record<string, unknown> = kind === "article"
        ? {
          title, body,
          tags: parseTagsInput(tagsText),
          // No difficulty field in the article form; keep the imported one.
          difficulty: item?.difficulty,
        }
        : {
          type: qtype,
          title,
          stem,
          prompt: stem,
          passage,
          theme,
          instruction,
          options: compacted.options,
          correct: qtype === "multi" ? compacted.correct : compacted.correct[0] ?? -1,
          // Fields the form does not expose must survive an edit of an
          // imported item, not be silently reset.
          scoring: qtype === "multi" && item?.qtype === "multi" ? item.scoring : undefined,
          maxScore: qtype === "written" && item?.qtype === "written" ? item.maxScore : undefined,
          wordLimit: qtype === "written" && item?.qtype === "written" ? item.wordLimit : undefined,
          children: qtype === "written" && item?.qtype === "written" ? item.children : undefined,
          explanation,
          modelAnswer,
          rubric: rubricText.split("\n").map((line) => {
            const cut = line.lastIndexOf("|");
            const criterion = (cut >= 0 ? line.slice(0, cut) : line).trim();
            const points = cut >= 0 ? Number(line.slice(cut + 1).trim()) : NaN;
            return criterion ? { criterion, points: points > 0 ? points : 1 } : null;
          }).filter(Boolean),
          stems: subs.map((s) => ({
            stem: s.stem,
            correct: remapShared(parseCorrect(s.correctText)[0] ?? -1),
            explanation: s.explanation,
          })),
          questions: subs.map((s) => {
            const sub = compactOptions(s.optionsText.split("\n"), parseCorrect(s.correctText));
            return {
              ...(s.multiple || sub.correct.length > 1 ? { type: "multi" } : {}),
              stem: s.stem,
              options: sub.options,
              correct: sub.correct,
              explanation: s.explanation,
            };
          }),
          tags: parseTagsInput(tagsText),
          difficulty: difficulty ? Number(difficulty) : undefined,
        };
      const { item: pending, errors: validationErrors } = validateItem(
        raw, kind, kind, { count: 0, bytes: 0 }, Date.now(),
      );
      if (!pending || validationErrors.length) {
        setErrors(validationErrors);
        return;
      }
      if (keptImages.length + pickedFiles.length > manualImageLimit(item?.images.length ?? 0)) {
        setErrors([tr("myContent.tooManyImages")]);
        return;
      }
      const blobs = new Map<string, Blob>();
      const newRefs: MyImageRef[] = [];
      for (const picked of pickedFiles) {
        const stored = await storePickedImage(picked.file);
        blobs.set(stored.ref.id, stored.blob);
        newRefs.push(withImageText(stored.ref, picked.alt, picked.caption));
      }
      // Resolve/create the inline folder only once the item itself is
      // valid and its images stored, so a refused save creates nothing.
      // A same-name folder (this tab or another) is reused, never twinned.
      const resolvedFolderId = folderId === NEW_FOLDER_VALUE
        ? (await resolveOrCreateMyFolder(newFolderName)).id
        : folderId || null;
      const now = Date.now();
      const saved: MyItem = {
        ...pending,
        id: item?.id ?? newId(kind === "article" ? "art" : "q"),
        folderId: resolvedFolderId,
        images: [
          ...keptImages.map((image) => withImageText(image, image.alt, image.caption)),
          ...newRefs,
        ],
        // Explanation images arrive via import; manual edits keep them
        // (their alt/caption are editable below like any other image).
        explanationImages: keptExplanationImages.map(
          (image) => withImageText(image, image.alt, image.caption),
        ),
        // Identity/images ride with the draft sub, so deleting a
        // sibling does not hand its progress/images to the next one.
        subs: pending.subs?.map((sub, i) => ({
          ...sub,
          id: subs[i]?.id ?? newId("sub"),
          images: (subs[i]?.images ?? []).map(
            (image) => withImageText(image, image.alt, image.caption),
          ),
        })),
        createdAt: item?.createdAt ?? now,
        updatedAt: now,
      };
      await putMyItem(saved, blobs);
      haptic("success");
      toast({ title: tr("myContent.saved") });
      await onSaved();
    } catch (error) {
      haptic("error");
      setErrors([
        error instanceof MyContentQuotaError
          ? tr("myContent.quota")
          : error instanceof Error ? localizeError(error.message, lang, tr) : tr("myContent.failed"),
      ]);
    } finally {
      setBusy(false);
    }
  };

  const field = (label: string, node: React.ReactNode) => (
    <label className="flex flex-col gap-1 text-sm">
      <span className="font-medium">{label}</span>
      {node}
    </label>
  );

  // Alt text + caption for one image (kept, explanation, sub-question
  // or newly picked). Values ride in editor state and are cleaned by
  // withImageText on save, exactly as import cleans them.
  const imageTextFields = (
    image: { alt?: string; caption?: string },
    onChange: (patch: { alt?: string; caption?: string }) => void,
  ) => (
    <div className="grid gap-2 sm:grid-cols-2">
      <Input
        value={image.alt ?? ""}
        dir="auto"
        maxLength={CAPS.imageTextChars}
        placeholder={tr("editor.imageAlt")}
        aria-label={tr("editor.imageAlt")}
        onChange={(e) => onChange({ alt: e.target.value })}
      />
      <Input
        value={image.caption ?? ""}
        dir="auto"
        maxLength={CAPS.imageTextChars}
        placeholder={tr("editor.imageCaption")}
        aria-label={tr("editor.imageCaption")}
        onChange={(e) => onChange({ caption: e.target.value })}
      />
    </div>
  );

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent className="max-h-[92dvh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            {tr(item ? "myContent.editTitle" : kind === "article" ? "myContent.addArticle" : "myContent.addQuestion")}
          </DialogTitle>
          <DialogDescription>{tr("myContent.editorHint")}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          {kind === "question" ? field(tr("myContent.field.type"), (
            <select
              value={qtype}
              onChange={(e) => setQtype(e.target.value as MyQuestionType)}
              className="h-9 rounded-md border border-border bg-background px-2 text-sm"
              aria-label={tr("myContent.field.type")}
            >
              {(Object.keys(QTYPE_KEYS) as MyQuestionType[]).map((value) => (
                <option key={value} value={value}>{tr(QTYPE_KEYS[value])}</option>
              ))}
            </select>
          )) : null}
          {field(tr("myContent.field.title"), (
            <Input value={title} onChange={(e) => setTitle(e.target.value)} dir="auto" maxLength={CAPS.titleChars} aria-label={tr("myContent.field.title")} />
          ))}
          {kind === "article" ? field(tr("myContent.field.body"), (
            <Textarea value={body} onChange={(e) => setBody(e.target.value)} rows={12} dir="auto" maxLength={CAPS.articleChars} aria-label={tr("myContent.field.body")} />
          )) : null}
          {kind === "question" && qtype !== "emq" && qtype !== "passage" ? field(
            tr(qtype === "written" ? "myContent.field.prompt" : "myContent.field.stem"),
            <Textarea value={stem} onChange={(e) => setStem(e.target.value)} rows={4} dir="auto" maxLength={CAPS.stemChars} aria-label={tr("myContent.field.stem")} />,
          ) : null}
          {kind === "question" && qtype === "passage" ? field(tr("myContent.field.passage"), (
            <Textarea value={passage} onChange={(e) => setPassage(e.target.value)} rows={6} dir="auto" maxLength={CAPS.articleChars} aria-label={tr("myContent.field.passage")} />
          )) : null}
          {kind === "question" && qtype === "emq" ? (
            <>
              {field(tr("myContent.field.theme"), (
                <Input value={theme} onChange={(e) => setTheme(e.target.value)} dir="auto" maxLength={CAPS.titleChars} aria-label={tr("myContent.field.theme")} />
              ))}
              {field(tr("myContent.field.instruction"), (
                <Input value={instruction} onChange={(e) => setInstruction(e.target.value)} dir="auto" aria-label={tr("myContent.field.instruction")} />
              ))}
            </>
          ) : null}
          {kind === "question" && (qtype === "mcq" || qtype === "multi" || qtype === "emq") ? (
            <div className="flex flex-col gap-2">
              <span className="text-sm font-medium">{tr("myContent.field.options")}</span>
              {options.map((option, i) => (
                <div key={i} className="flex items-center gap-2">
                  {qtype !== "emq" ? (
                    <input
                      type={qtype === "multi" ? "checkbox" : "radio"}
                      name="my-content-correct"
                      checked={correct.includes(i)}
                      aria-label={tr("myContent.field.correctOption", { n: i + 1 })}
                      onChange={() => setCorrect(
                        qtype === "multi"
                          ? correct.includes(i) ? correct.filter((c) => c !== i) : [...correct, i]
                          : [i],
                      )}
                    />
                  ) : null}
                  <Input
                    value={option}
                    dir="auto"
                    aria-label={tr("myContent.field.option", { n: i + 1 })}
                    onChange={(e) => setOptions(options.map((o, j) => j === i ? e.target.value : o))}
                  />
                  <Button size="iconSm" variant="ghost" className="osler-touch-target" aria-label={tr("myContent.removeOption")}
                    disabled={options.length <= 2}
                    onClick={() => {
                      setOptions(options.filter((_, j) => j !== i));
                      setCorrect(correct.filter((c) => c !== i).map((c) => c > i ? c - 1 : c));
                    }}>
                    <X className="size-4" />
                  </Button>
                </div>
              ))}
              <Button size="sm" variant="outline" className="self-start"
                disabled={options.length >= (qtype === "emq" ? CAPS.emqOptions : CAPS.options)}
                onClick={() => setOptions([...options, ""])}>
                <Plus className="size-4" /> {tr("myContent.addOption")}
              </Button>
            </div>
          ) : null}
          {kind === "question" && (qtype === "emq" || qtype === "passage") ? (
            <div className="flex flex-col gap-3">
              <span className="text-sm font-medium">
                {tr(qtype === "emq" ? "myContent.field.stems" : "myContent.field.subQuestions")}
              </span>
              {subs.map((sub, i) => (
                <Card key={sub.id} className="flex flex-col gap-2 p-3">
                  {field(tr("myContent.field.stem"), (
                    <Textarea value={sub.stem} rows={2} dir="auto" aria-label={tr("myContent.field.stem")}
                      onChange={(e) => setSubs(subs.map((s, j) => j === i ? { ...s, stem: e.target.value } : s))} />
                  ))}
                  {qtype === "passage" ? field(tr("myContent.field.optionsPerLine"), (
                    <Textarea value={sub.optionsText} rows={4} dir="auto" aria-label={tr("myContent.field.optionsPerLine")}
                      onChange={(e) => setSubs(subs.map((s, j) => j === i ? { ...s, optionsText: e.target.value } : s))} />
                  )) : null}
                  {/* Pick the correct option itself, not its 0-based
                      number: an index typed from memory silently
                      grades the wrong answer. */}
                  <div className="flex flex-col gap-1 text-sm">
                    <span className="font-medium">{tr("myContent.field.correctAnswer")}</span>
                    {qtype === "emq" ? (
                      <select
                        value={sub.correctText.split(",")[0] ?? ""}
                        aria-label={tr("myContent.field.correctAnswer")}
                        className="h-9 rounded-md border border-border bg-background px-2 text-sm"
                        onChange={(e) => setSubs(subs.map((entry, j) => j === i
                          ? { ...entry, correctText: e.target.value } : entry))}
                      >
                        {options.map((option, optionIndex) => option.trim() ? (
                          <option key={optionIndex} value={optionIndex}>
                            {optionIndex + 1}. {option}
                          </option>
                        ) : null)}
                      </select>
                    ) : (
                      <>
                        {sub.optionsText.split("\n").map((option, optionIndex) => option.trim() ? (
                          <label key={optionIndex} className="inline-flex items-center gap-2 text-sm">
                            <input
                              type={sub.multiple ? "checkbox" : "radio"}
                              name={`my-content-sub-correct-${sub.id}`}
                              checked={sub.correctText.split(",").filter(Boolean).map(Number).includes(optionIndex)}
                              aria-label={tr("myContent.field.correctOption", { n: optionIndex + 1 })}
                              onChange={() => setSubs(subs.map((entry, j) => {
                                if (j !== i) return entry;
                                const current = entry.correctText.split(",")
                                  .filter(Boolean).map(Number);
                                const next = entry.multiple
                                  ? current.includes(optionIndex)
                                    ? current.filter((c) => c !== optionIndex)
                                    : [...current, optionIndex].sort((a, b) => a - b)
                                  : [optionIndex];
                                return { ...entry, correctText: next.join(",") };
                              }))}
                            />
                            <span dir="auto">{optionIndex + 1}. {option}</span>
                          </label>
                        ) : null)}
                        <label className="inline-flex items-center gap-2 text-sm">
                          <input
                            type="checkbox"
                            checked={!!sub.multiple}
                            aria-label={tr("myContent.type.multi")}
                            onChange={(e) => setSubs(subs.map((entry, j) => j === i
                              ? {
                                ...entry,
                                multiple: e.target.checked || undefined,
                                correctText: e.target.checked
                                  ? entry.correctText
                                  : entry.correctText.split(",").filter(Boolean)[0] ?? "0",
                              }
                              : entry))}
                          />
                          {tr("myContent.type.multi")}
                        </label>
                      </>
                    )}
                  </div>
                  {field(tr("myContent.field.explanation"), (
                    <Textarea value={sub.explanation} rows={2} dir="auto" aria-label={tr("myContent.field.explanation")}
                      onChange={(e) => setSubs(subs.map((s, j) => j === i ? { ...s, explanation: e.target.value } : s))} />
                  ))}
                  {sub.images.map((image) => (
                    <div key={image.id} className="flex flex-col gap-1.5">
                      <span className="inline-flex items-center gap-2 text-xs text-muted-foreground">
                        {image.alt || image.mime} · {formatBytes(image.bytes)}
                        <Button size="iconSm" variant="ghost" className="osler-touch-target" aria-label={tr("myContent.removeImage")}
                          onClick={() => setSubs(subs.map((entry, j) => j === i
                            ? { ...entry, images: entry.images.filter((img) => img.id !== image.id) }
                            : entry))}>
                          <X className="size-3.5" />
                        </Button>
                      </span>
                      {imageTextFields(image, (patch) => setSubs(subs.map((entry, j) => j === i
                        ? {
                          ...entry,
                          images: entry.images.map((img) => img.id === image.id
                            ? { ...img, ...patch } : img),
                        }
                        : entry)))}
                    </div>
                  ))}
                  <Button size="sm" variant="ghost" className="self-start" disabled={subs.length <= 1}
                    onClick={() => setSubs(subs.filter((_, j) => j !== i))}>
                    <Trash2 className="size-4" /> {tr("myContent.removeSub")}
                  </Button>
                </Card>
              ))}
              <Button size="sm" variant="outline" className="self-start"
                disabled={subs.length >= (qtype === "passage" ? CAPS.passageQuestions : CAPS.emqStems)}
                onClick={() => setSubs([...subs, {
                  id: newId("sub"), images: [], stem: "", optionsText: "", correctText: "0", explanation: "",
                }])}>
                <Plus className="size-4" /> {tr("myContent.addSub")}
              </Button>
            </div>
          ) : null}
          {kind === "question" && qtype === "written" ? (
            <>
              {field(tr("myContent.field.modelAnswer"), (
                <Textarea value={modelAnswer} onChange={(e) => setModelAnswer(e.target.value)} rows={5} dir="auto" maxLength={CAPS.explanationChars} aria-label={tr("myContent.field.modelAnswer")} />
              ))}
              {field(tr("myContent.field.rubric"), (
                <Textarea value={rubricText} onChange={(e) => setRubricText(e.target.value)} rows={4} dir="auto" aria-label={tr("myContent.field.rubric")} />
              ))}
            </>
          ) : null}
          {kind === "question" && qtype !== "emq" && qtype !== "passage" ? field(
            tr("myContent.field.explanation"),
            <Textarea value={explanation} onChange={(e) => setExplanation(e.target.value)} rows={3} dir="auto" maxLength={CAPS.explanationChars} aria-label={tr("myContent.field.explanation")} />,
          ) : null}
          <div className="grid gap-3 sm:grid-cols-3">
            {field(tr("myContent.field.folder"), (
              <span className="flex flex-col gap-2">
                <select
                  value={folderId}
                  onChange={(e) => setFolderId(e.target.value)}
                  className="h-9 rounded-md border border-border bg-background px-2 text-sm"
                  aria-label={tr("myContent.field.folder")}
                >
                  <option value="">{tr("myContent.noFolder")}</option>
                  {folders.map((folder) => (
                    <option key={folder.id} value={folder.id}>{folder.name}</option>
                  ))}
                  <option value={NEW_FOLDER_VALUE}>{tr("myContent.newFolder")}</option>
                </select>
                {folderId === NEW_FOLDER_VALUE ? (
                  <Input
                    value={newFolderName}
                    dir="auto"
                    autoFocus
                    maxLength={CAPS.folderChars}
                    placeholder={tr("myContent.newFolder")}
                    aria-label={tr("myContent.newFolder")}
                    onChange={(e) => setNewFolderName(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter") e.preventDefault(); }}
                  />
                ) : null}
              </span>
            ))}
            {field(tr("myContent.field.tags"), (
              <Input value={tagsText} onChange={(e) => setTagsText(e.target.value)} dir="auto" aria-label={tr("myContent.field.tags")} />
            ))}
            {kind === "question" ? field(tr("myContent.field.difficulty"), (
              <select
                value={difficulty}
                onChange={(e) => setDifficulty(e.target.value)}
                className="h-9 rounded-md border border-border bg-background px-2 text-sm"
                aria-label={tr("myContent.field.difficulty")}
              >
                <option value="">{tr("myContent.noDifficulty")}</option>
                {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
            )) : null}
          </div>
          <div className="flex flex-col gap-1 text-sm">
            <span className="font-medium">{tr("myContent.field.images")}</span>
            <div className="flex flex-col gap-2">
              {keptImages.map((image) => (
                <div key={image.id} className="flex flex-col gap-1.5">
                  <span className="inline-flex items-center gap-2 text-xs text-muted-foreground">
                    {image.alt || image.mime} · {formatBytes(image.bytes)}
                    <Button size="iconSm" variant="ghost" className="osler-touch-target" aria-label={tr("myContent.removeImage")}
                      onClick={() => setKeptImages(keptImages.filter((i) => i.id !== image.id))}>
                      <X className="size-3.5" />
                    </Button>
                  </span>
                  {imageTextFields(image, (patch) => setKeptImages(
                    keptImages.map((i) => i.id === image.id ? { ...i, ...patch } : i),
                  ))}
                </div>
              ))}
              {keptExplanationImages.map((image) => (
                <div key={image.id} className="flex flex-col gap-1.5">
                  <span className="inline-flex items-center gap-2 text-xs text-muted-foreground">
                    {tr("myContent.explanationImage")} · {image.alt || image.mime} · {formatBytes(image.bytes)}
                    <Button size="iconSm" variant="ghost" className="osler-touch-target" aria-label={tr("myContent.removeImage")}
                      onClick={() => setKeptExplanationImages(
                        keptExplanationImages.filter((i) => i.id !== image.id),
                      )}>
                      <X className="size-3.5" />
                    </Button>
                  </span>
                  {imageTextFields(image, (patch) => setKeptExplanationImages(
                    keptExplanationImages.map((i) => i.id === image.id ? { ...i, ...patch } : i),
                  ))}
                </div>
              ))}
              {pickedFiles.map((picked, i) => (
                <div key={`${picked.file.name}-${i}`} className="flex flex-col gap-1.5">
                  <span className="inline-flex items-center gap-2 text-xs text-muted-foreground">
                    <span dir="auto" className="max-w-56 truncate">{picked.file.name}</span>
                    {" · "}{formatBytes(picked.file.size)}
                    <Button size="iconSm" variant="ghost" className="osler-touch-target" aria-label={tr("myContent.removeImage")}
                      onClick={() => setPickedFiles(pickedFiles.filter((_, j) => j !== i))}>
                      <X className="size-3.5" />
                    </Button>
                  </span>
                  {imageTextFields(picked, (patch) => setPickedFiles(
                    pickedFiles.map((entry, j) => j === i ? { ...entry, ...patch } : entry),
                  ))}
                </div>
              ))}
              <Input
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                multiple
                aria-label={tr("myContent.field.images")}
                onChange={(e) => setPickedFiles((prev) => [
                  ...prev,
                  ...[...(e.target.files ?? [])].map((file) => ({ file, alt: "", caption: "" })),
                ])}
              />
              <span className="text-xs text-muted-foreground">{tr("myContent.imagesHint")}</span>
            </div>
          </div>
          {errors.length ? (
            <ul className="list-disc space-y-1 ps-5 text-sm text-destructive">
              {errors.map((error, i) => <li key={i} dir="auto">{localizeError(error, lang, tr)}</li>)}
            </ul>
          ) : null}
        </div>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>{tr("common.cancel")}</Button>
          <Button disabled={busy} onClick={() => void save()}>
            {busy ? <Loader2 className="size-4 animate-spin" /> : null}
            {tr("myContent.save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
