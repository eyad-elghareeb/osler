"use client";

/**
 * The two surfaces of the annotations experiment:
 *
 *  - `AnnotationsDock` sits over the Library reader: one pill that opens the
 *    list of what this student has written on the article in front of them,
 *    plus the note editor. It also mirrors a newly painted highlight into an
 *    annotation, which is the save path: a highlight alone is a colour, an
 *    annotation is a thing you can come back to.
 *  - `AnnotationsFromReading` sits on the Notes hub: everything marked, grouped
 *    by the article it came from, with a way back to the passage and a way to
 *    turn it into a real note.
 *
 * Both are mounted unconditionally by their hosts and return `null` unless the
 * experiment is on, so the shipped app runs no part of this when the flag is
 * off — no store is opened, no listener is added.
 */

import * as React from "react";
import Link from "next/link";
import { NotebookPen, X } from "lucide-react";
import { useI18n } from "./i18n-provider";
import { useModalFocus } from "@/lib/osler/use-modal-focus";
import { isExperimentalOn } from "@/lib/osler/experimental";
import { annotationsStore } from "@/lib/osler/annotations-store";
import { articleHighlights, notes, settings } from "@/lib/osler/storage";
import {
  buildBackup,
  contextAround,
  fingerprint,
  groupBySource,
  noteDraftFrom,
  noteIdFor,
  parseBackup,
  reanchorAll,
  sourceHref,
  type Annotation,
  type AnnotationSource,
} from "@/lib/osler/annotations";
import {
  DEFAULT_TOOL_SETTINGS,
  TOOL_SETTINGS_KEY,
  normaliseToolSettings,
  readPenPresets,
  readToolSettings,
  serialiseToolSettings,
  type AnnotationToolId,
  type ToolSettings,
} from "@/lib/osler/annotation-tools";

/** The element the reader paints into; its text is the coordinate space the
 *  highlighter's offsets were measured against. */
const ARTICLE_BODY_SELECTOR = ".library-article";

function readArticleText(): string {
  if (typeof document === "undefined") return "";
  return document.querySelector(ARTICLE_BODY_SELECTOR)?.textContent ?? "";
}

/** Where a document lives. One helper in the model owns that decision, so a
 *  PDF mark links to the PDF reader rather than to the library. */
function articleHref(source: AnnotationSource): string {
  return sourceHref(source) ?? `/library/?article=${encodeURIComponent(source.path)}`;
}

function AnnotationCard({
  item,
  onSaveNote,
  onDelete,
  onToNote,
  toNoteLabel,
  stale = false,
  staleLabel,
}: {
  item: Annotation;
  onSaveNote: (id: string, note: string) => void;
  onDelete: (id: string) => void;
  onToNote: (item: Annotation) => void;
  toNoteLabel: string;
  /** The passage this mark was made on is no longer in the article. */
  stale?: boolean;
  staleLabel?: string;
}) {
  const { t } = useI18n();
  const [editing, setEditing] = React.useState(false);
  const [draft, setDraft] = React.useState(item.note ?? "");
  const quote = item.anchor.kind === "text" ? item.anchor.quote : "";
  // A mark on a PDF has no quote to show: the page is what identifies it, so
  // the card says which page instead of showing nothing.
  const page =
    item.anchor.kind === "rects" || item.anchor.kind === "ink" ? item.anchor.page + 1 : null;

  return (
    <div className="rounded-xl border border-border bg-card p-3 flex flex-col gap-2">
      {stale && staleLabel ? (
        <p className="text-2xs font-medium uppercase tracking-wide text-warning">{staleLabel}</p>
      ) : null}
      {quote ? (
        <p className="text-xs text-muted-foreground border-s-2 border-primary/40 ps-2 line-clamp-3">
          {quote}
        </p>
      ) : page ? (
        <p className="text-xs text-muted-foreground border-s-2 border-primary/40 ps-2">
          {t("annotations.page", { page })}
        </p>
      ) : null}
      {editing ? (
        <div className="flex flex-col gap-2">
          <textarea aria-label={t("annotations.note.placeholder")}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={t("annotations.note.placeholder")}
            rows={3}
            className="w-full rounded-lg border border-border bg-background px-2.5 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          />
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                onSaveNote(item.id, draft);
                setEditing(false);
              }}
              className="h-8 rounded-lg bg-primary px-3 text-xs font-medium text-primary-foreground"
            >
              {t("annotations.note.save")}
            </button>
            <button
              type="button"
              onClick={() => {
                setDraft(item.note ?? "");
                setEditing(false);
              }}
              className="h-8 rounded-lg px-3 text-xs font-medium text-muted-foreground hover:text-foreground"
            >
              {t("annotations.cancel")}
            </button>
          </div>
        </div>
      ) : (
        <>
          {item.note ? (
            <p className="text-sm whitespace-pre-wrap">{item.note}</p>
          ) : (
            <p className="text-xs text-muted-foreground">{t("annotations.note.empty")}</p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setEditing(true)}
              className="h-8 rounded-lg border border-border px-3 text-xs font-medium hover:bg-muted/60"
            >
              {item.note ? t("annotations.note.edit") : t("annotations.note.add")}
            </button>
            <button
              type="button"
              onClick={() => onToNote(item)}
              className="h-8 rounded-lg border border-border px-3 text-xs font-medium hover:bg-muted/60"
            >
              {toNoteLabel}
            </button>
            <button
              type="button"
              onClick={() => onDelete(item.id)}
              className="h-8 rounded-lg px-3 text-xs font-medium text-muted-foreground hover:text-destructive"
            >
              {t("annotations.delete")}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

export function AnnotationsDock({ articlePath }: { articlePath: string | null }) {
  const { t } = useI18n();
  const enabled = isExperimentalOn("annotations");
  const [items, setItems] = React.useState<Annotation[]>([]);
  const [open, setOpen] = React.useState(false);
  const [loadFailed, setLoadFailed] = React.useState(false);
  // A note that could not be created used to fail silently: the dock stayed
  // open and nothing said the tap had done nothing.
  const [noteFailed, setNoteFailed] = React.useState(false);
  const [backupNote, setBackupNote] = React.useState<string | null>(null);
  // A sheet over the reader is a modal: it has to take focus, keep Tab inside
  // it, and give focus back to the pill when it closes.
  const sheetRef = useModalFocus<HTMLDivElement>(open);

  React.useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  const reload = React.useCallback(() => {
    if (!enabled || !articlePath) return;
    annotationsStore
      .listForSource(articlePath)
      .then((next) => {
        setItems(next);
        setLoadFailed(false);
      })
      // A failed read used to render as "nothing marked yet", which reads as
      // "my highlights are gone". Keep the failure separate from the empty list.
      .catch(() => {
        setItems([]);
        setLoadFailed(true);
      });
  }, [enabled, articlePath]);

  React.useEffect(() => {
    reload();
  }, [reload]);

  // The save path: a highlight painted in the reader becomes an annotation.
  // Existing ids are skipped, so re-running this can never overwrite a note
  // the student wrote on that passage.
  React.useEffect(() => {
    if (!enabled || !articlePath) return;
    let cancelled = false;

    const mirror = async () => {
      const highlights = articleHighlights.get(articlePath);
      if (!highlights.length) return;
      const existing = await annotationsStore.listForSource(articlePath);
      const known = new Set(existing.map((item) => item.id));
      const bodyText = readArticleText();
      const sourcePrint = bodyText ? fingerprint(bodyText) : undefined;
      for (const highlight of highlights) {
        if (cancelled) return;
        const id = `hl:${articlePath}:${highlight.id}`;
        if (known.has(id)) continue;
        const range = highlight.ranges?.[0];
        const start = typeof range?.start === "number" ? range.start : -1;
        const end = typeof range?.end === "number" ? range.end : -1;
        const context = contextAround(bodyText, start, end);
        await annotationsStore.save({
          id,
          kind: "highlight",
          source: { type: "article", path: articlePath, fingerprint: sourcePrint },
          anchor: {
            kind: "text",
            quote: highlight.text,
            start,
            end,
            before: context.before,
            after: context.after,
          },
          color: highlight.color,
        });
      }
      if (!cancelled) reload();
    };

    void mirror();
    window.addEventListener("osler-article-highlights-changed", mirror);
    window.addEventListener("osler-annotations-changed", reload);
    return () => {
      cancelled = true;
      window.removeEventListener("osler-article-highlights-changed", mirror);
      window.removeEventListener("osler-annotations-changed", reload);
    };
  }, [enabled, articlePath, reload]);

  if (!enabled || !articlePath) return null;

  // A mark whose passage is no longer in the text is kept and said out loud:
  // content gets re-published, a sentence gets reworded, and a student's note
  // must never disappear because of it. The list shows the mark as not found
  // rather than dropping it, and says how many are in that state.
  const bodyText = readArticleText();
  const stale = new Set(bodyText ? reanchorAll(items, bodyText).stale : []);

  const saveNote = (id: string, note: string) => {
    void annotationsStore.updateNote(id, note).then(reload);
  };
  const remove = (id: string) => {
    // The note made from this mark goes with it: a note left behind is prose
    // with nothing to open it from, and its own tombstone keeps a pull from
    // another device bringing it back.
    void notes.delete(noteIdFor(id)).catch(() => {});
    void annotationsStore.remove(id).then(reload);
  };
  const toNote = (item: Annotation) => {
    const draft = noteDraftFrom(item);
    const now = Date.now();
    void notes
      .save({
        id: noteIdFor(item.id),
        title: draft.title,
        body: draft.body,
        tags: draft.tags,
        createdAt: now,
        updatedAt: now,
      })
      .then(() => {
        setNoteFailed(false);
        setOpen(false);
      })
      .catch(() => setNoteFailed(true));
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="fixed bottom-24 end-4 z-40 flex h-11 items-center gap-2 rounded-full border border-border bg-card px-4 text-xs font-medium shadow-lg hover:bg-muted/60"
      >
        <NotebookPen className="size-4" />
        {t("annotations.dock.button", { count: items.length })}
      </button>

      {open && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-0 sm:items-center sm:p-6">
          <div
            ref={sheetRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-label={t("annotations.dock.title")}
            className="flex max-h-[80vh] w-full max-w-lg flex-col gap-3 overflow-y-auto rounded-t-2xl border border-border bg-background p-4 sm:rounded-2xl"
          >
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold">{t("annotations.dock.title")}</h2>
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label={t("annotations.close")}
                className="size-8 rounded-lg hover:bg-muted/60 flex items-center justify-center"
              >
                <X className="size-4" />
              </button>
            </div>
            {loadFailed ? (
              <p className="flex items-center gap-2 text-xs text-destructive">
                {t("annotations.loadFailed")}
                <button type="button" onClick={reload} className="underline underline-offset-2">
                  {t("common.retry")}
                </button>
              </p>
            ) : items.length === 0 ? (
              <p className="text-xs text-muted-foreground">{t("annotations.dock.empty")}</p>
            ) : (
              <div className="flex flex-col gap-2">
                {items.map((item) => (
                  <AnnotationCard
                    key={item.id}
                    item={item}
                    onSaveNote={saveNote}
                    onDelete={remove}
                    onToNote={toNote}
                    toNoteLabel={t("annotations.toNote")}
                    stale={stale.has(item.id)}
                    staleLabel={t("annotations.staleTag")}
                  />
                ))}
              </div>
            )}
            {stale.size > 0 && (
              <p className="text-[11px] text-warning">{t("annotations.stale", { count: stale.size })}</p>
            )}
            {noteFailed && <p className="text-[11px] text-destructive">{t("annotations.noteFailed")}</p>}
            <p className="text-[11px] text-muted-foreground">{t("annotations.localOnly")}</p>
          </div>
        </div>
      )}
    </>
  );
}

export function AnnotationsFromReading({ scope = "all" }: { scope?: "all" | "pdf" } = {}) {
  const { t } = useI18n();
  const enabled = isExperimentalOn("annotations");
  const [items, setItems] = React.useState<Annotation[]>([]);
  const [loadFailed, setLoadFailed] = React.useState(false);
  // A note that could not be created used to fail silently: the dock stayed
  // open and nothing said the tap had done nothing.
  const [noteFailed, setNoteFailed] = React.useState(false);
  const [backupNote, setBackupNote] = React.useState<string | null>(null);
  // The pens, so a backup carries them and a restore puts them back. They are
  // preferences in their own settings record, so nothing here can reach a
  // stroke: a restore of the marks and a restore of the pens are separate
  // writes, and neither can resurrect or re-colour the other.
  const [pens, setPens] = React.useState<Record<AnnotationToolId, ToolSettings>>(DEFAULT_TOOL_SETTINGS);

  React.useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void settings
      .get(TOOL_SETTINGS_KEY)
      .then((raw) => {
        if (!cancelled) setPens(readToolSettings(raw));
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [enabled]);

  const reload = React.useCallback(() => {
    if (!enabled) return;
    annotationsStore
      .list()
      .then((next) => {
        setItems(next);
        setLoadFailed(false);
      })
      .catch(() => {
        setItems([]);
        setLoadFailed(true);
      });
  }, [enabled]);

  React.useEffect(() => {
    reload();
    window.addEventListener("osler-annotations-changed", reload);
    return () => window.removeEventListener("osler-annotations-changed", reload);
  }, [reload]);

  if (!enabled) return null;

  // The PDFs hub shows the same list narrowed to what was marked in a PDF, so
  // a student can find a page they marked without opening the documents one by
  // one. One component, one merge, one set of links.
  const shown = scope === "pdf" ? items.filter((item) => item.source.type === "pdf") : items;
  const groups = groupBySource(shown);
  const total = shown.length;
  const emptyText = scope === "pdf" ? t("annotations.pdfMarks.empty") : t("annotations.reading.empty");
  // A PDF is a document, not an article: the same list, the same count, the
  // right word for what it is counting.
  const subtitle = scope === "pdf"
    ? groups.length === 1
      ? t("annotations.pdfMarks.subtitleOne", { count: total })
      : t("annotations.pdfMarks.subtitle", { count: total, sources: groups.length })
    : t("annotations.reading.subtitle", { count: total, sources: groups.length });
  const openLabel = scope === "pdf" ? t("annotations.pdfMarks.open") : t("annotations.openSource");

  const toNote = (item: Annotation) => {
    const draft = noteDraftFrom(item);
    const now = Date.now();
    void notes
      .save({
        id: noteIdFor(item.id),
        title: draft.title,
        body: draft.body,
        tags: draft.tags,
        createdAt: now,
        updatedAt: now,
      })
      .then(() => setNoteFailed(false))
      .catch(() => setNoteFailed(true));
  };

  /** A file the student owns: sync only helps a device that is signed in and
   *  online, and this is the fallback for the one that is not. */
  const saveBackup = () => {
    void annotationsStore.backup().then((records) => {
      const blob = new Blob([JSON.stringify(buildBackup(records, Date.now(), { ...pens }), null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `osler-marks-${new Date().toISOString().slice(0, 10)}.json`;
      link.click();
      URL.revokeObjectURL(url);
    });
  };

  const restoreBackup = (file: File) => {
    void file
      .text()
      .then((text) => parseBackup(text))
      .then((read) => {
        if (read.error) {
          setBackupNote(t("annotations.backup.failed"));
          return;
        }
        // A file written before the pens had settings of their own carries no
        // pens, and that is not an error: the marks still come back.
        if (read.tools) {
          const restored = normaliseToolSettings(read.tools);
          setPens(restored);
          // Keep the student's extra pens: a backup of the five base
          // pens must not delete presets it never knew about.
          void settings.get(TOOL_SETTINGS_KEY)
            .then((raw) => settings.set(TOOL_SETTINGS_KEY, serialiseToolSettings(restored, readPenPresets(raw))))
            .catch(() => {});
        }
        return annotationsStore.importAll(read.items).then((live) => {
          setBackupNote(t("annotations.backup.restored", { count: live.length }));
          reload();
        });
      });
  };

  return (
    <section className="rounded-xl border border-border bg-card p-3 flex flex-col gap-3">
      <div className="flex items-start justify-between gap-2">
        <h2 className="text-sm font-semibold">
          {scope === "pdf" ? t("annotations.pdfMarks.title") : t("annotations.reading.title")}
        </h2>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={saveBackup}
            className="rounded-lg px-2 py-1 text-[11px] text-muted-foreground hover:bg-muted/60"
          >
            {t("annotations.backup.export")}
          </button>
          <label className="cursor-pointer rounded-lg px-2 py-1 text-[11px] text-muted-foreground hover:bg-muted/60">
            {t("annotations.backup.import")}
            <input
              type="file"
              accept="application/json,.json"
              className="sr-only"
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) restoreBackup(file);
                event.target.value = "";
              }}
            />
          </label>
        </div>
      </div>
      {backupNote && <p className="text-xs text-muted-foreground">{backupNote}</p>}
      {noteFailed && <p className="text-xs text-destructive">{t("annotations.noteFailed")}</p>}
      <div>
        <p className="sr-only">{subtitle}</p>
        {loadFailed ? (
          <p className="flex items-center gap-2 text-xs text-destructive">
            {t("annotations.loadFailed")}
            <button type="button" onClick={reload} className="underline underline-offset-2">
              {t("common.retry")}
            </button>
          </p>
        ) : (
          <p className="text-xs text-muted-foreground">
            {total === 0
              ? emptyText
              : subtitle}
          </p>
        )}
      </div>
      {groups.map((group) => (
        <div key={`${group.source.type}:${group.source.path}`} className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-medium truncate">
              {group.source.title || group.source.path}
            </p>
            <Link
              href={articleHref(group.source)}
              className="text-xs text-primary hover:underline shrink-0"
            >
              {openLabel}
            </Link>
          </div>
          {group.items.map((item) => (
            <AnnotationCard
              key={item.id}
              item={item}
              onSaveNote={(id, note) => {
                void annotationsStore.updateNote(id, note).then(reload);
              }}
              onDelete={(id) => {
                void annotationsStore.remove(id).then(reload);
              }}
              onToNote={toNote}
              toNoteLabel={t("annotations.toNote")}
            />
          ))}
        </div>
      ))}
      <p className="text-[11px] text-muted-foreground">{t("annotations.localOnly")}</p>
    </section>
  );
}
