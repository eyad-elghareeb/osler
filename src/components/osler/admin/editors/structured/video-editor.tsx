"use client";

import * as React from "react";
import { CheckCircle2, CirclePlay, Plus, Trash2, Tags, Upload, Loader2, HardDrive } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  StructuredEditorProps, Field, SectionLabel, CollapseContext, itemSnippet, useCollapseState, ListToolbar,
  arrayMove, ItemRow, CompactRow, TagListField, MilkdownEditor, rowKey, useListActions,
} from "./shared";
import { freshId } from "@/components/osler/admin/editors/item-clipboard";
import { uploadVideoForEditor, isVideoFile, formatBytes } from "@/components/osler/admin/editors/video-upload";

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
  const collapseState = useCollapseState(videos.map(rowKey));
  const { rowActions, pasteIntoList, canPaste, pasteBusy } = useListActions({
    kind: "video",
    idPrefix: "video",
    items: videos,
    onChange: update,
    readOnly,
  });

  function update(next: any[]) {
    onChange({ ...value, videos: next });
  }
  function addVideo() {
    update([
      ...videos,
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
  }
  function patchVideo(i: number, patch: any) {
    update(videos.map((v, idx) => (idx === i ? { ...v, ...patch } : v)));
  }
  function removeVideo(i: number) {
    update(videos.filter((_, idx) => idx !== i));
  }
  function moveVideo(i: number, delta: number) {
    const j = i + delta;
    if (j < 0 || j >= videos.length) return;
    update(arrayMove(videos, i, j));
  }

  return (
    <CollapseContext.Provider value={collapseState}>
    <div className="space-y-3">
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
        videos.map((v, i) => {
          const source = v.source ?? { type: "youtube", id: "" };
          const ytId = source.type === "youtube" ? source.id : "";
          return (
            <ItemRow
              key={rowKey(v)}
              index={i}
              total={videos.length}
              {...rowActions(i, v)}
              onMove={(d) => moveVideo(i, d)}
              onRemove={() => removeVideo(i)}
              readOnly={readOnly}
              dragScope={dndScope}
              onDragReorder={(from, to) => update(arrayMove(videos, from, to))}
              title={`${t("admin.structured.video", { n: i + 1 })}${itemSnippet(v, ["title", "description"])}`}
              collapsible
            >
              <Field label="ID">
                <Input
                  value={v.id ?? ""}
                  onChange={(e) => patchVideo(i, { id: e.target.value })}
                  readOnly={readOnly}
                  className="font-mono text-xs"
                  placeholder="ecg-interpretation"
                />
              </Field>
              <Field label="Title">
                <Input
                  value={v.title ?? ""}
                  onChange={(e) => patchVideo(i, { title: e.target.value })}
                  readOnly={readOnly}
                />
              </Field>
              <Field label="Description">
                <MilkdownEditor
  value={v.description ?? ""}
  onChange={(v) => patchVideo(i, { description: v })}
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
                    onChange={(e) => patchVideo(i, { specialty: e.target.value })}
                    readOnly={readOnly}
                    placeholder={t("admin.structured.specialtyExample")}
                  />
                </Field>
                <Field label="Topic">
                  <Input
                    value={v.topic ?? ""}
                    onChange={(e) => patchVideo(i, { topic: e.target.value })}
                    readOnly={readOnly}
                    placeholder={t("admin.structured.videoTitleExample")}
                  />
                </Field>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Instructor">
                  <Input
                    value={v.instructor ?? ""}
                    onChange={(e) => patchVideo(i, { instructor: e.target.value })}
                    readOnly={readOnly}
                    placeholder="Dr. Sarah Chen, MD"
                  />
                </Field>
                <Field label="Duration (seconds)">
                  <Input
                    type="number"
                    value={v.duration ?? ""}
                    onChange={(e) => patchVideo(i, { duration: e.target.value === "" ? null : Number(e.target.value) })}
                    readOnly={readOnly}
                  />
                </Field>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Language">
                  <Select
                    value={v.lang ?? "en"}
                    onValueChange={(val) => patchVideo(i, { lang: val })}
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
                    onChange={(e) => patchVideo(i, { thumbnail: e.target.value })}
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
                    patchVideo(i, { source: next });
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
                  onKeyChange={(key) => patchVideo(i, { source: { ...source, key } })}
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
                          patchVideo(i, { source: { ...source, id: extracted || e.target.value.trim() } });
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
                          className="h-12 rounded border border-border"
                          onError={(e) => { (e.target as HTMLImageElement).style.display = "none"; }}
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
                    onChange={(e) => patchVideo(i, { source: { ...source, url: e.target.value } })}
                    readOnly={readOnly}
                    placeholder="https://cdn.example.com/video.mp4"
                    className="font-mono text-xs"
                  />
                </Field>
              )}

              <SectionLabel>{t("admin.structured.chaptersOptional")}</SectionLabel>
              <ChaptersEditor
                chapters={v.chapters ?? []}
                onChange={(c) => patchVideo(i, { chapters: c })}
                readOnly={readOnly}
                r2KeyBase={r2KeyBase}
                rawR2Key={rawR2Key}
              />

              <SectionLabel>{t("admin.structured.tagsRelated")}</SectionLabel>
              <TagListField
                label="Tags"
                tags={v.tags ?? []}
                onChange={(t) => patchVideo(i, { tags: t })}
                readOnly={readOnly}
              />
              <TagListField
                label="Related articles (article keys)"
                tags={v.relatedArticles ?? []}
                onChange={(t) => patchVideo(i, { relatedArticles: t })}
                readOnly={readOnly}
                placeholder="cardiology/asthma.md"
              />
            </ItemRow>
          );
        })
      )}
    </div>
    </CollapseContext.Provider>
  );
}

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
  const { t } = useI18n();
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
              {Math.round(progress * 100)}%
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
  const { rowActions, pasteIntoList, canPaste, pasteBusy } = useListActions({
    kind: "chapter",
    idPrefix: "vc",
    items: chapters,
    onChange,
    readOnly,
  });

  function add() {
    const lastTime = chapters.length ? chapters[chapters.length - 1].time : 0;
    onChange([...chapters, { time: (lastTime || 0) + 60, title: "" }]);
  }
  function patch(i: number, patch: any) {
    onChange(chapters.map((c, idx) => (idx === i ? { ...c, ...patch } : c)));
  }
  function remove(i: number) {
    onChange(chapters.filter((_, idx) => idx !== i));
  }
  return (
    <div className="space-y-1.5">
      <ListToolbar
        onAdd={add}
        addLabel={t("admin.structured.addChapterRow")}
        readOnly={readOnly}
        onPaste={pasteIntoList} canPaste={canPaste} pasteBusy={pasteBusy}
      />
      {chapters.map((c, i) => (
        <CompactRow
          key={rowKey(c)}
          index={i}
          total={chapters.length}
          onReorder={(from, to) => onChange(arrayMove(chapters, from, to))}
          onRemove={() => remove(i)}
          dragScope={dndScope}
          readOnly={readOnly}
        >
          <div className="grid grid-cols-[6rem_1fr] gap-2">
            <Input
              type="number"
              value={c.time ?? 0}
              onChange={(e) => patch(i, { time: Number(e.target.value) })}
              readOnly={readOnly}
              placeholder={t("admin.structured.seconds")}
              aria-label={t("admin.structured.seconds")}
              className="text-xs tabular-nums"
            />
            <Input
              value={c.title ?? ""}
              onChange={(e) => patch(i, { title: e.target.value })}
              readOnly={readOnly}
              placeholder={t("admin.structured.chapterTitlePlaceholder")}
              aria-label={t("admin.structured.chapterTitlePlaceholder")}
              className="text-xs"
            />
          </div>
        </CompactRow>
      ))}
    </div>
  );
}

// ── Written editor (with children) ─────────────────────────────────────────