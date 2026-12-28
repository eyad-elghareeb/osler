"use client";

import * as React from "react";
import { CheckCircle2, CirclePlay, Upload, Loader2, HardDrive } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  StructuredEditorProps, Field, SectionLabel, CollapseContext, itemSnippet, useCollapseState, ListToolbar,
  arrayMove, ItemRow, CompactRow, TagListField, MilkdownEditor, rowKey, useListActions, useRowKeys, useListMutations,
} from "./shared";
import { freshId } from "@/components/osler/admin/editors/item-clipboard";
import { uploadVideoForEditor, isVideoFile, formatBytes } from "@/components/osler/admin/editors/video-upload";
import { formatPercent } from "@/lib/number-format";

/**
 * Structured content editors — full React port of
 * tauri-admin/frontend/views/content-editor.js.
 *
 * Each editor matches the full content schema (per-choice images, cloze
 * flashcards, OSCE patient/hiddenProfile/rubric, video YouTube-URL extraction
 * + chapters, written prompt children). Image references use the same
 * `images/<name>` convention as the student app — uploads land in the
 * content_object's R2 folder via the adminApi.uploadFile helper.
 */

export function extractYouTubeId(input: string): string {
  if (!input) return "";
  const s = String(input).trim();
  if (!s) return "";
  if (/^[a-zA-Z0-9_-]{8,32}$/.test(s)) return s;
  const short = s.match(/youtu\.be\/([a-zA-Z0-9_-]{8,32})/);
  if (short) return short[1];
  const watch = s.match(/[?&]v=([a-zA-Z0-9_-]{8,32})/);
  if (watch) return watch[1];
  const embed = s.match(/(?:embed|shorts|v)\/([a-zA-Z0-9_-]{8,32})/);
  if (embed) return embed[1];
  const fallback = s.match(/([a-zA-Z0-9_-]{11})/);
  return fallback ? fallback[1] : "";
}

export function youTubeThumb(id: string): string {
  return id ? `https://i.ytimg.com/vi/${id}/hqdefault.jpg` : "";
}

export function VideoEditor({ value, onChange, readOnly, r2KeyBase, rawR2Key }: StructuredEditorProps) {
  const { t } = useI18n();
  const dndScope = React.useId();
  const videos: any[] = Array.isArray(value?.videos) ? value.videos : [];
  const keys = useRowKeys(videos);
  const collapseState = useCollapseState(keys);
  // Stable list mutations ride refs (see useListMutations): row callbacks
  // keep identity while untouched videos keep item identity
  // (map-preserve) — memoized rows below then skip re-render.
  const { update, patch: patchVideo, move: moveVideo, remove: removeVideo, reorder: handleDragReorder, getItems } = useListMutations(value, onChange, "videos");
  const addVideo = React.useCallback(() => {
    update([
      ...getItems(),
      {
        id: freshId("video"),
        title: "",
        description: "",
        specialty: "",
        topic: "",
        duration: null,
        source: { type: "youtube", id: "" },
        instructor: "",
        tags: [],
        chapters: [],
        relatedArticles: [],
        lang: "en",
      },
    ]);
  }, [update, getItems]);
  const { rowActions, pasteIntoList, canPaste, pasteBusy } = useListActions({
    kind: "video",
    idPrefix: "video",
    items: videos,
    onChange: update,
    readOnly,
  });

  return (
    <CollapseContext.Provider value={collapseState}>
    <div className="space-y-2">
      <ListToolbar
        onAdd={addVideo}
        addLabel={t("admin.structured.addVideo")}
        readOnly={readOnly}
        showCollapseControls
        onPaste={pasteIntoList} canPaste={canPaste} pasteBusy={pasteBusy}
      />
      {videos.length === 0 ? (
        <p className="text-sm text-muted-foreground text-center py-6">{t("admin.structured.noVideos")}</p>
      ) : (
        videos.map((v, i) => (
          <VideoRow
            key={keys[i] ?? rowKey(v)}
            v={v}
            index={i}
            total={videos.length}
            rowId={keys[i] ?? rowKey(v)}
            rowActions={rowActions}
            readOnly={readOnly}
            dragScope={dndScope}
            onMove={moveVideo}
            onRemove={removeVideo}
            onPatch={patchVideo}
            onDragReorder={handleDragReorder}
            r2KeyBase={r2KeyBase}
            rawR2Key={rawR2Key}
          />
        ))
      )}
    </div>
    </CollapseContext.Provider>
  );
}

/**
 * Memoized single video row. Receives the stable `v` object identity —
 * untouched rows skip re-render when another row is edited (parent patches
 * map-preserve refs). All callbacks are stable (index-arg form), so props
 * compare equal for every row except the edited one.
 */
const VideoRow = React.memo(function VideoRow({
  v,
  index: i,
  total,
  rowId,
  rowActions,
  readOnly,
  dragScope,
  onMove,
  onRemove,
  onPatch,
  onDragReorder,
  r2KeyBase,
  rawR2Key,
}: {
  v: any;
  index: number;
  total: number;
  rowId: string;
  /** Stable factory from useListActions — called during this row's own
   *  render (each call builds a fresh object, so the parent must NOT
   *  pre-call it: that would break memo comparison for every row). */
  rowActions: (index: number, item: any) => Record<string, any>;
  readOnly?: boolean;
  dragScope: string;
  onMove: (i: number, delta: number) => void;
  onRemove: (i: number) => void;
  onPatch: (i: number, patch: any) => void;
  onDragReorder: (from: number, to: number) => void;
  r2KeyBase?: string;
  rawR2Key?: string;
}) {
  const { t } = useI18n();
  const handleMove = React.useCallback((d: number) => onMove(i, d), [onMove, i]);
  const handleRemove = React.useCallback(() => onRemove(i), [onRemove, i]);
  const source = v.source ?? { type: "youtube", id: "" };
  const ytId = source.type === "youtube" ? source.id : "";
  const title = React.useMemo(
    () => `${t("admin.structured.video", { n: i + 1 })}${itemSnippet(v, ["title", "description"])}`,
    [t, i, v],
  );
  return (
    <ItemRow
      index={i}
      total={total}
      {...rowActions(i, v)}
      itemId={rowId}
      onMove={handleMove}
      onRemove={handleRemove}
      readOnly={readOnly}
      dragScope={dragScope}
      onDragReorder={onDragReorder}
      title={title}
      collapsible
    >
              <Field label="ID">
                <Input
                  value={v.id ?? ""}
                  onChange={(e) => onPatch(i, { id: e.target.value })}
                  readOnly={readOnly}
                  className="font-mono text-xs"
                  placeholder="ecg-interpretation"
                />
              </Field>
              <Field label="Title">
                <Input
                  value={v.title ?? ""}
                  onChange={(e) => onPatch(i, { title: e.target.value })}
                  readOnly={readOnly}
                />
              </Field>
              <Field label="Description">
                <MilkdownEditor
  value={v.description ?? ""}
  onChange={(v) => onPatch(i, { description: v })}
  readOnly={readOnly}
  r2KeyBase={r2KeyBase}
  rawR2Key={rawR2Key}
  className="min-h-[120px]"
/>
              </Field>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Specialty">
                  <Input
                    value={v.specialty ?? ""}
                    onChange={(e) => onPatch(i, { specialty: e.target.value })}
                    readOnly={readOnly}
                    placeholder={t("admin.structured.specialtyExample")}
                  />
                </Field>
                <Field label="Topic">
                  <Input
                    value={v.topic ?? ""}
                    onChange={(e) => onPatch(i, { topic: e.target.value })}
                    readOnly={readOnly}
                    placeholder={t("admin.structured.videoTitleExample")}
                  />
                </Field>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Instructor">
                  <Input
                    value={v.instructor ?? ""}
                    onChange={(e) => onPatch(i, { instructor: e.target.value })}
                    readOnly={readOnly}
                    placeholder="Dr. Sarah Chen, MD"
                  />
                </Field>
                <Field label="Duration (seconds)">
                  <Input
                    type="number"
                    value={v.duration ?? ""}
                    onChange={(e) => onPatch(i, { duration: e.target.value === "" ? null : Number(e.target.value) })}
                    readOnly={readOnly}
                  />
                </Field>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Language">
                  <Select
                    value={v.lang ?? "en"}
                    onValueChange={(val) => onPatch(i, { lang: val })}
                    disabled={readOnly}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="en">{t("admin.structured.english")}</SelectItem>
                      <SelectItem value="ar">العربية</SelectItem>
                    </SelectContent>
                  </Select>
                </Field>
                <Field label="Custom thumbnail URL (optional)">
                  <Input
                    value={v.thumbnail ?? ""}
                    onChange={(e) => onPatch(i, { thumbnail: e.target.value })}
                    readOnly={readOnly}
                    placeholder="https://… — defaults to YouTube thumbnail"
                  />
                </Field>
              </div>

              <SectionLabel>{t("admin.structured.source")}</SectionLabel>
              <Field label="Source type">
                <Select
                  value={source.type ?? "youtube"}
                  onValueChange={(val) => {
                    const next = val === "youtube"
                      ? { type: "youtube", id: "" }
                      : val === "r2"
                        ? { type: "r2", key: "" }
                        : { type: val, url: "" };
                    onPatch(i, { source: next });
                  }}
                  disabled={readOnly}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="youtube">YouTube (paste any video URL or ID)</SelectItem>
                    <SelectItem value="r2">{t("admin.structured.sourceR2")}</SelectItem>
                    <SelectItem value="mp4">Direct MP4 (CDN or same-origin URL)</SelectItem>
                    <SelectItem value="hls">HLS stream (.m3u8 URL)</SelectItem>
                  </SelectContent>
                </Select>
              </Field>

              {source.type === "r2" ? (
                <R2SourceField
                  sourceKey={source.key ?? ""}
                  onKeyChange={(key) => onPatch(i, { source: { ...source, key } })}
                  readOnly={readOnly}
                  r2KeyBase={r2KeyBase}
                  rawR2Key={rawR2Key}
                />
              ) : source.type === "youtube" ? (
                <Field label="YouTube URL or video ID">
                  <div className="space-y-1.5">
                    <div className="flex items-center gap-2">
                      <CirclePlay className="size-4 text-destructive shrink-0" />
                      <Input
                        value={source.id ?? ""}
                        onChange={(e) => {
                          const extracted = extractYouTubeId(e.target.value);
                          onPatch(i, { source: { ...source, id: extracted || e.target.value.trim() } });
                        }}
                        readOnly={readOnly}
                        placeholder="Paste https://www.youtube.com/watch?v=… OR youtu.be/… OR dQw4w9WgXcQ"
                        className="font-mono text-xs"
                      />
                    </div>
                    {ytId ? (
                      <div className="flex items-center gap-2 text-xs text-success">
                        <CheckCircle2 className="size-3.5" />
                        <span>ID: {ytId}</span>
                        <img
                          src={youTubeThumb(ytId)}
                          alt={t("admin.structured.thumbnailPreview")}
                          className="h-12 rounded-xs border border-border"
                          onError={(e) => { (e.target as HTMLImageElement).style.display = "none"; }}
                          decoding="async" loading="lazy"
                        />
                      </div>
                    ) : (
                      <p className="text-xs text-muted-foreground">
                        Paste a YouTube link above — {t("admin.structured.youtubeHint")}
                      </p>
                    )}
                  </div>
                </Field>
              ) : (
                <Field label="Stream URL">
                  <Input
                    value={source.url ?? ""}
                    onChange={(e) => onPatch(i, { source: { ...source, url: e.target.value } })}
                    readOnly={readOnly}
                    placeholder="https://cdn.example.com/video.mp4"
                    className="font-mono text-xs"
                  />
                </Field>
              )}

              <SectionLabel>{t("admin.structured.chaptersOptional")}</SectionLabel>
              <ChaptersEditor
                chapters={v.chapters ?? []}
                onChange={(c) => onPatch(i, { chapters: c })}
                readOnly={readOnly}
                r2KeyBase={r2KeyBase}
                rawR2Key={rawR2Key}
              />

              <SectionLabel>{t("admin.structured.tagsRelated")}</SectionLabel>
              <TagListField
                label="Tags"
                tags={v.tags ?? []}
                onChange={(t) => onPatch(i, { tags: t })}
                readOnly={readOnly}
              />
              <TagListField
                label="Related articles (article keys)"
                tags={v.relatedArticles ?? []}
                onChange={(t) => onPatch(i, { relatedArticles: t })}
                readOnly={readOnly}
                placeholder="cardiology/asthma.md"
              />
            </ItemRow>
  );
});

/* ── R2 pack-media source ────────────────────────────────────────────
 *
 * Uploads a video file into the pack's `media/` folder and stores the
 * pack-relative reference (`media/<name>`) as `source.key`. Managed drafts
 * stream the raw file with progress; the worker copies `media/` to the
 * student keyspace at publish time.
 */
function R2SourceField({
  sourceKey,
  onKeyChange,
  readOnly,
  r2KeyBase,
  rawR2Key,
}: {
  sourceKey: string;
  onKeyChange: (key: string) => void;
  readOnly?: boolean;
  r2KeyBase?: string;
  rawR2Key?: string;
}) {
  const { t, lang } = useI18n();
  const { toast } = useToast();
  const fileRef = React.useRef<HTMLInputElement>(null);
  const [progress, setProgress] = React.useState<number | null>(null);

  const canUpload = Boolean(r2KeyBase ?? rawR2Key);

  async function handleFile(file: File) {
    if (!isVideoFile(file)) {
      toast({ title: t("admin.structured.videoInvalidType"), variant: "destructive" });
      return;
    }
    // Raw-mode uploads ride a JSON data-URI write capped at ~30 MB by the
    // worker — fail fast with guidance instead of a cryptic 500.
    if (!r2KeyBase && rawR2Key && file.size > 24 * 1024 * 1024) {
      toast({ title: t("admin.structured.videoTooLargeRaw"), variant: "destructive" });
      return;
    }
    haptic("light");
    setProgress(0);
    try {
      const res = await uploadVideoForEditor(
        file,
        { r2KeyBase, rawR2Key, onProgress: setProgress },
      );
      onKeyChange(res.ref);
      haptic("success");
      toast({ title: t("admin.structured.videoUploaded"), description: `${res.ref} · ${formatBytes(res.bytes)}` });
    } catch (err) {
      haptic("error");
      toast({ title: t("admin.structured.videoUploadFailed"), description: String(err), variant: "destructive" });
    } finally {
      setProgress(null);
    }
  }

  return (
    <Field label={t("admin.structured.videoR2Key")}>
      <div className="space-y-1.5">
        <div className="flex items-center gap-2">
          <HardDrive className="size-4 text-muted-foreground shrink-0" />
          <Input
            value={sourceKey}
            onChange={(e) => onKeyChange(e.target.value)}
            readOnly={readOnly}
            placeholder="media/lecture.mp4"
            className="font-mono text-xs"
          />
        </div>
        {progress !== null ? (
          <div className="flex items-center gap-2">
            <Loader2 className="size-3.5 animate-spin text-primary shrink-0" />
            <div className="flex-1 h-1.5 rounded-full bg-muted overflow-hidden">
              <div
                className="h-full rounded-full bg-primary transition-[width] duration-150"
                style={{ width: `${Math.round(progress * 100)}%` }}
              />
            </div>
            <span className="text-xs tabular-nums text-muted-foreground w-9 text-end">
              {formatPercent(lang, Math.round(progress * 100))}
            </span>
          </div>
        ) : !readOnly && (
          <div className="flex items-center gap-2">
            <Button size="sm" variant="outline" onClick={() => fileRef.current?.click()} disabled={!canUpload}>
              <Upload className="size-3.5 me-1.5" />
              {sourceKey ? t("admin.structured.replaceVideo") : t("admin.structured.uploadVideo")}
            </Button>
            {sourceKey && (
              <span className="inline-flex items-center gap-1 text-xs text-success">
                <CheckCircle2 className="size-3.5" />
                {sourceKey}
              </span>
            )}
          </div>
        )}
        {!canUpload && !readOnly && (
          <p className="text-xs text-warning">{t("admin.structured.videoNoDestination")}</p>
        )}
        <p className="text-xs text-muted-foreground">{t("admin.structured.videoR2Hint")}</p>
        <input
          ref={fileRef}
          type="file"
          accept="video/mp4,video/webm,video/quicktime,.mp4,.webm,.m4v,.mov"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void handleFile(f);
            e.target.value = "";
          }}
        />
      </div>
    </Field>
  );
}

export function ChaptersEditor({
  chapters,
  onChange,
  readOnly,
  r2KeyBase,
  rawR2Key,
}: {
  chapters: any[];
  onChange: (next: any[]) => void;
  readOnly?: boolean;
  r2KeyBase?: string;
  rawR2Key?: string;
}) {
  const { t } = useI18n();
  const dndScope = React.useId();
  // Chapters are id-less {time,title}: mutations ride refs so every callback
  // below keeps identity across keystroke renders, and untouched chapter rows
  // (memoized below) skip re-render.
  const itemsRef = React.useRef(chapters);
  itemsRef.current = chapters;
  const onChangeRef = React.useRef(onChange);
  onChangeRef.current = onChange;
  const add = React.useCallback(() => {
    const items = itemsRef.current;
    const lastTime = items.length ? items[items.length - 1].time : 0;
    onChangeRef.current([...items, { time: (lastTime || 0) + 60, title: "" }]);
  }, []);
  const patch = React.useCallback((i: number, p: any) => {
    onChangeRef.current(itemsRef.current.map((c, idx) => (idx === i ? { ...c, ...p } : c)));
  }, []);
  const remove = React.useCallback((i: number) => {
    onChangeRef.current(itemsRef.current.filter((_, idx) => idx !== i));
  }, []);
  const reorder = React.useCallback((from: number, to: number) => {
    onChangeRef.current(arrayMove(itemsRef.current, from, to));
  }, []);
  const { pasteIntoList, canPaste, pasteBusy } = useListActions({
    kind: "chapter",
    idPrefix: "vc",
    items: chapters,
    onChange,
    readOnly,
  });

  return (
    <div className="space-y-1.5">
      <ListToolbar
        onAdd={add}
        addLabel={t("admin.structured.addChapterRow")}
        readOnly={readOnly}
        onPaste={pasteIntoList} canPaste={canPaste} pasteBusy={pasteBusy}
      />
      {/* Index keys are safe here: CompactRow carries no collapse state, and
          content-hash keys would remount the row on every keystroke and drop
          input focus. */}
      {chapters.map((c, i) => (
        <ChapterRow
          key={i}
          c={c}
          index={i}
          total={chapters.length}
          dragScope={dndScope}
          readOnly={readOnly}
          onPatch={patch}
          onRemove={remove}
          onReorder={reorder}
        />
      ))}
    </div>
  );
}

/**
 * Memoized single chapter row. The parent's callbacks are stable (ref-backed
 * above) and `c` keeps identity unless edited, so typing in one chapter's
 * title no longer re-renders its siblings.
 */
const ChapterRow = React.memo(function ChapterRow({
  c,
  index: i,
  total,
  dragScope,
  readOnly,
  onPatch,
  onRemove,
  onReorder,
}: {
  c: any;
  index: number;
  total: number;
  dragScope: string;
  readOnly?: boolean;
  onPatch: (i: number, patch: any) => void;
  onRemove: (i: number) => void;
  onReorder: (from: number, to: number) => void;
}) {
  const { t } = useI18n();
  const handleRemove = React.useCallback(() => onRemove(i), [onRemove, i]);
  return (
    <CompactRow
      index={i}
      total={total}
      onReorder={onReorder}
      onRemove={handleRemove}
      dragScope={dragScope}
      readOnly={readOnly}
    >
      <div className="grid grid-cols-[6rem_1fr] gap-2">
        <Input
          type="number"
          value={c.time ?? 0}
          onChange={(e) => onPatch(i, { time: Number(e.target.value) })}
          readOnly={readOnly}
          placeholder={t("admin.structured.seconds")}
          aria-label={t("admin.structured.seconds")}
          className="text-xs tabular-nums"
        />
        <Input
          value={c.title ?? ""}
          onChange={(e) => onPatch(i, { title: e.target.value })}
          readOnly={readOnly}
          placeholder={t("admin.structured.chapterTitlePlaceholder")}
          aria-label={t("admin.structured.chapterTitlePlaceholder")}
          className="text-xs"
        />
      </div>
    </CompactRow>
  );
});

// ── Written editor (with children) ─────────────────────────────────────────
