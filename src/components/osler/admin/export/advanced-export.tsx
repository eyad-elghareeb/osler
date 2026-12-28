"use client";

/**
 * Advanced export — the panel.
 *
 * One screen that answers "what do I want printed, and how?":
 *
 *   1. SOURCES  — pick the packs (published or drafts), grouped by
 *      category, searchable.
 *   2. TAGS     — narrow the selection to the clinical topics you want.
 *   3. OPTIONS  — the document's shape: cover, contents, answer key,
 *      columns, page, font, language, and how questions are grouped.
 *   4. EXPORT   — a PDF booklet or a CSV, from the same selection.
 *
 * The selection and the tag filter are shared by both formats — an admin
 * who has narrowed the content once should not have to narrow it again to
 * take a spreadsheet instead of a booklet.
 */

import * as React from "react";
import { FileSpreadsheet, FileText, ImagePlus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useI18n } from "@/components/osler/i18n-provider";
import { errText } from "@/components/osler/admin/admin-api";
import { SegmentedControl, SectionHeading } from "@/components/osler/ui-primitives";
import { haptic } from "@/lib/osler/native";
import { rovingKeyDown } from "@/lib/osler/roving-focus";
import { useToast } from "@/hooks/use-toast";
import { usePinnedBottomBar } from "@/hooks/use-pinned-bottom-bar";
import { ensureUiLang } from "@/lib/osler/i18n";
import {
  buildPart,
  chaptersOf,
  countTagsAcross,
  regroupIntoFixedSize,
  stripChapters,
  type TagFacet,
} from "@/lib/osler/pdf/advanced-sources";
import {
  downloadPdf,
  generateAdvancedPdf,
  type AdvancedPdfPart,
  type PdfPageConfig,
} from "@/lib/osler/pdf";
import { SourcePicker } from "./source-picker";
import { TagFilter } from "./tag-filter";
import { buildCsv, downloadCsv } from "./csv";
import { useExportCatalog, useSourceBodies, type ExportSource } from "./use-export-sources";
import { fileToDataUri } from "@/components/osler/admin/editors/image-upload";

/** The export formats on offer. */
type ExportFormat = "pdf" | "csv";

/** How the questions of a pack are grouped into chapters. */
type ChapterMode = "pack" | "fixed" | "strip";

/** How the questions are numbered across the booklet. */
type NumberingMode = "continuous" | "perSource";

const PAGE_SIZES = ["a4", "a3", "a5", "letter"] as const;
const ANSWER_MODES = ["inline", "endchapter", "endbook", "bottom", "none"] as const;
const STYLE_MODES = ["standard", "compact", "mcqnotes"] as const;
const CHAPTER_SIZES = [10, 20, 50] as const;

/**
 * A segmented control that wraps instead of squeezing or hiding its labels.
 *
 * `fullWidth` splits the row evenly between the options, which is right for
 * short labels ("A4", "Serif") and wrong for long ones: "Keep the pack's
 * own chapters" in half a phone's width overflows its own pill. Sizing the
 * control to its content and scrolling the row hid the last options behind
 * a cut edge with no scroll affordance — on a phone the Grouping and
 * Answer key rows showed one and a half options and nothing said the rest
 * existed. Wrapping keeps every option visible at its natural width.
 */
function WrapSegment<T extends string>({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: T;
  onChange: (v: T) => void;
  options: Array<{ value: T; label: string }>;
}) {
  return (
    <SegmentedControl<T>
      label={label}
      value={value}
      onChange={onChange}
      options={options}
      fullWidth
      className="flex-wrap"
    />
  );
}

export function AdvancedExport() {
  const { t } = useI18n();
  const { toast } = useToast();
  const actionBarRef = React.useRef<HTMLDivElement | null>(null);
  // The bar owns the bottom edge; floating surfaces (assistant pill) rest
  // above it instead of covering the Generate button.
  usePinnedBottomBar(actionBarRef);

  // ── Selection state ──
  const [format, setFormat] = React.useState<ExportFormat>("pdf");
  /** The selected packs, IN ORDER — the booklet prints them in this order. */
  const [selectedIds, setSelectedIds] = React.useState<string[]>([]);
  const [tags, setTags] = React.useState<string[]>([]);

  // ── Document options ──
  const [title, setTitle] = React.useState("");
  const [subtitle, setSubtitle] = React.useState("");
  const [author, setAuthor] = React.useState("");
  const [includeCover, setIncludeCover] = React.useState(true);
  const [includeToc, setIncludeToc] = React.useState(true);
  const [tocDepth, setTocDepth] = React.useState<"1" | "2">("2");
  const [answersMode, setAnswersMode] = React.useState<(typeof ANSWER_MODES)[number]>("endbook");
  const [showExplanations, setShowExplanations] = React.useState(true);
  const [twoCol, setTwoCol] = React.useState(false);
  const [styleMode, setStyleMode] = React.useState<(typeof STYLE_MODES)[number]>("standard");
  const [pageSize, setPageSize] = React.useState<(typeof PAGE_SIZES)[number]>("a4");
  const [orientation, setOrientation] = React.useState<"portrait" | "landscape">("portrait");
  const [fontSize, setFontSize] = React.useState<"small" | "medium" | "large">("medium");
  const [fontType, setFontType] = React.useState<"serif" | "sans">("serif");
  const [lang, setLang] = React.useState<"en" | "ar">("en");
  const [chapterMode, setChapterMode] = React.useState<ChapterMode>("pack");
  const [chapterSize, setChapterSize] = React.useState<number>(20);
  const [numbering, setNumbering] = React.useState<NumberingMode>("continuous");

  // ── Branding / collaboration (admin export only) ──
  const [logoDataUrl, setLogoDataUrl] = React.useState<string | undefined>();
  const [footerText, setFooterText] = React.useState("");
  const [collaborationText, setCollaborationText] = React.useState("");
  const logoInputRef = React.useRef<HTMLInputElement>(null);

  const [busy, setBusy] = React.useState(false);
  const [titleTouched, setTitleTouched] = React.useState(false);

  const { sources, tree, loading, error, reload } = useExportCatalog();
  const selectedSources = React.useMemo(
    () => selectedIds.map((id) => sources.find((s) => s.id === id)).filter((s): s is ExportSource => !!s),
    [sources, selectedIds],
  );
  const { loaded } = useSourceBodies(selectedSources);

  // The title defaults to a sensible booklet name until the admin edits it,
  // and falls back to it again if the admin clears the field — an empty
  // title would otherwise be saved as "export.pdf".
  const effectiveTitle = (titleTouched ? title : "").trim() || t("admin.export.defaultTitle");
  const effectiveSubtitle = subtitle.trim();
  const effectiveAuthor = author.trim() || t("admin.export.defaultAuthor");

  // ── Tag facets across the selected sources ──
  const facets = React.useMemo<TagFacet[]>(() => {
    const pools = selectedSources
      .map((s) => loaded.get(s.id)?.pool)
      .filter((p): p is NonNullable<typeof p> => !!p);
    return countTagsAcross(pools);
  }, [selectedSources, loaded]);

  // ── The parts (the booklet's structure) ──
  const parts = React.useMemo<AdvancedPdfPart[]>(() => {
    const fallback = t("admin.export.chapters.all");
    const built: AdvancedPdfPart[] = [];
    for (const source of selectedSources) {
      const loadedSource = loaded.get(source.id);
      if (!loadedSource?.content) continue;
      const part = buildPart(source, loadedSource.pool, {
        tags,
        fallbackChapterTitle: fallback,
        chapters: chaptersOf(loadedSource.content),
        images: loadedSource.images,
      });
      if (part.chapters.length === 0) continue;
      // "Strip" flattens a pack's blocks into one continuous run — the
      // pack's own chapter structure is dropped, not just its titles.
      if (chapterMode === "strip") built.push(stripChapters(part));
      else if (chapterMode === "fixed") built.push(regroupIntoFixedSize(part, chapterSize));
      else built.push(part);
    }
    return built;
  }, [selectedSources, loaded, tags, chapterMode, chapterSize, t]);

  /** Sources whose body could not be read — they contribute nothing and
   *  the admin must be told which, or a pack silently vanishes. */
  const failedSources = React.useMemo(
    () => selectedSources.filter((s) => {
      const entry = loaded.get(s.id);
      return entry ? !!entry.error : false;
    }),
    [selectedSources, loaded],
  );

  const totalQuestions = React.useMemo(
    () => parts.reduce((n, p) => n + p.chapters.reduce((m, c) => m + c.questions.length, 0), 0),
    [parts],
  );

  // Questions matching the tag filter, before the chapter regrouping.
  const matchedQuestions = React.useMemo(() => {
    const selected = new Set(tags);
    let n = 0;
    for (const source of selectedSources) {
      const pool = loaded.get(source.id)?.pool ?? [];
      n += selected.size === 0
        ? pool.length
        : pool.filter((q) => q.tags?.some((tag) => selected.has(tag))).length;
    }
    return n;
  }, [selectedSources, loaded, tags]);

  const canExport = parts.length > 0 && totalQuestions > 0 && !busy;

  const handleLogoFile = async (file: File | undefined) => {
    if (!file) return;
    if (!/^image\/(png|jpeg)$/.test(file.type) || file.size > 2_000_000) {
      haptic("error");
      toast({ title: t("admin.export.branding.logoInvalid"), variant: "destructive" });
      return;
    }
    try {
      setLogoDataUrl(await fileToDataUri(file));
      haptic("success");
    } catch (error) {
      haptic("error");
      toast({ title: t("admin.export.branding.logoInvalid"), description: errText(error), variant: "destructive" });
    }
  };

  const handleExport = async () => {
    if (!canExport) {
      haptic("error");
      toast({ title: t("admin.export.nothingToExport"), variant: "destructive" });
      return;
    }
    setBusy(true);
    haptic("light");
    try {
      if (format === "csv") {
        downloadCsv(buildCsv(parts), effectiveTitle);
        haptic("success");
        toast({ title: t("admin.export.csvReady"), description: t("admin.export.csvReadyDesc", { n: String(totalQuestions) }) });
        return;
      }

      // The PDF engines translate with an explicit language, so make sure
      // that dictionary is in memory first. A failed load only degrades to
      // the English fallback table — never block the export on it.
      await ensureUiLang(lang).catch(() => {});

      const page: PdfPageConfig = { pageSize, orientation };
      const doc = await generateAdvancedPdf({
        page,
        cover: {
          title: effectiveTitle,
          subtitle: effectiveSubtitle || undefined,
          author: effectiveAuthor,
          date: undefined,
          // The booklet says where it came from: the instance the admin is
          // standing on, linked from the cover.
          instanceUrl: typeof window !== "undefined" ? window.location.origin : undefined,
        },
        branding: {
          logoDataUrl,
          footerNote: footerText.trim() || undefined,
          collaborationText: collaborationText.trim() || undefined,
        },
        includeCover,
        includeToc,
        tocDepth: tocDepth === "2" ? 2 : 1,
        questionNumbering: numbering,
        styleMode,
        answersMode,
        showExplanations,
        twoCol,
        author: effectiveAuthor,
        fontSize,
        fontType,
        lang,
        parts,
      });
      downloadPdf(doc, effectiveTitle);
      haptic("success");
      toast({
        title: t("admin.export.pdfReady"),
        description: t("admin.export.pdfReadyDesc", {
          parts: String(parts.length),
          n: String(totalQuestions),
        }),
      });
    } catch (err) {
      haptic("error");
      toast({
        title: t("admin.export.failed"),
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    } finally {
      setBusy(false);
    }
  };

  const tabButton = (value: ExportFormat, label: string, Icon: React.ComponentType<{ className?: string }>) => {
    const active = format === value;
    return (
      <button
        key={value}
        type="button"
        role="tab"
        id={`export-tab-${value}`}
        aria-selected={active}
        aria-controls="export-panel"
        tabIndex={active ? 0 : -1}
        onClick={() => { haptic("selection"); setFormat(value); }}
        className={
          active
            ? "inline-flex min-h-11 items-center gap-1.5 whitespace-nowrap border-b-2 border-primary px-3 py-2 text-sm font-semibold text-primary"
            : "inline-flex min-h-11 items-center gap-1.5 whitespace-nowrap border-b-2 border-transparent px-3 py-2 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground"
        }
      >
        <Icon className="size-4" />
        {label}
      </button>
    );
  };

  return (
    <div className="space-y-4 pb-28 md:pb-24">
      {/* Format tabs — the selection and the tag filter are shared by both. */}
      <div role="tablist" aria-label={t("admin.export.format")} onKeyDown={rovingKeyDown('[role="tab"]')} className="flex gap-1 border-b border-border">
        {tabButton("pdf", t("admin.export.format.pdf"), FileText)}
        {tabButton("csv", t("admin.export.format.csv"), FileSpreadsheet)}
      </div>

      {error && (
        <div className="rounded-xl border border-destructive/30 bg-destructive-soft px-4 py-3 text-sm text-destructive">
          {error}
          <Button variant="link" size="sm" onClick={reload} className="ms-2">
            {t("common.retry")}
          </Button>
        </div>
      )}

      <div role="tabpanel" id="export-panel" aria-labelledby={`export-tab-${format}`} className="grid items-start gap-4 lg:grid-cols-2">
        {/* Sources stay in view while the longer options column scrolls,
            so the selection is never a scroll away from the settings. */}
        <div className="min-w-0 space-y-4 lg:sticky lg:top-4">
          <SourcePicker
            sources={sources}
            tree={tree}
            selected={selectedIds}
            onChange={setSelectedIds}
            loading={loading}
            disabled={busy}
            failed={new Set(failedSources.map((s) => s.id))}
          />

          <TagFilter
            facets={facets}
            selected={tags}
            onChange={setTags}
            matched={matchedQuestions}
            total={selectedSources.reduce((n, s) => n + (loaded.get(s.id)?.pool.length ?? 0), 0)}
            disabled={busy}
          />
        </div>

        <div className="min-w-0 space-y-4">
          {/* ── Document ── */}
          <section className="osler-card--default">
            <SectionHeading>{t("admin.export.options.document")}</SectionHeading>
            <div className="space-y-3">
              <div className="space-y-1">
                <Label className="text-xs" htmlFor="adv-export-title">{t("pdf.coverTitle")}</Label>
                <Input
                  id="adv-export-title"
                  value={titleTouched ? title : effectiveTitle}
                  onChange={(e) => { setTitleTouched(true); setTitle(e.target.value); }}
                  disabled={busy}
                />
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label className="text-xs" htmlFor="adv-export-subtitle">{t("pdf.coverSubtitle")}</Label>
                  <Input
                    id="adv-export-subtitle"
                    value={subtitle}
                    onChange={(e) => setSubtitle(e.target.value)}
                    disabled={busy}
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs" htmlFor="adv-export-author">{t("pdf.author")}</Label>
                  <Input
                    id="adv-export-author"
                    value={author}
                    onChange={(e) => setAuthor(e.target.value)}
                    placeholder={t("admin.export.defaultAuthor")}
                    disabled={busy}
                  />
                </div>
              </div>

              <div className="flex items-center justify-between gap-3">
                <Label className="min-w-0 text-xs">{t("pdf.includeCover")}</Label>
                <Switch
                  checked={includeCover}
                  onCheckedChange={(v) => { haptic("selection"); setIncludeCover(v); }}
                  disabled={busy}
                  aria-label={t("pdf.includeCover")}
                />
              </div>
            </div>
          </section>

          {/* ── Branding / collaboration (admin only) ── */}
          <section className="osler-card--default">
            <SectionHeading>{t("admin.export.branding.title")}</SectionHeading>
            <div className="space-y-3">
              <div>
                <Label className="text-xs" htmlFor="adv-export-logo">{t("admin.export.branding.logo")}</Label>
                <input
                  ref={logoInputRef}
                  id="adv-export-logo"
                  type="file"
                  accept="image/png,image/jpeg"
                  className="sr-only"
                  disabled={busy}
                  onChange={(e) => { void handleLogoFile(e.target.files?.[0]); e.target.value = ""; }}
                />
                <div className="mt-1.5 flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => { haptic("selection"); logoInputRef.current?.click(); }}
                    disabled={busy}
                    className="gap-1.5"
                  >
                    <ImagePlus className="size-3.5" />
                    {t("admin.export.branding.upload")}
                  </Button>
                  {logoDataUrl && (
                    <>
                      {/* img-eager-ok: paints with the first frame, so it cannot wait for a scroll */}
                      <img src={logoDataUrl} alt="" className="size-8 rounded-xs object-contain" decoding="async" />
                      <Button
                        type="button"
                        variant="ghost"
                        size="iconSm"
                        aria-label={t("admin.export.branding.remove")}
                        onClick={() => { haptic("selection"); setLogoDataUrl(undefined); }}
                        disabled={busy}
                      >
                        <X className="size-3.5" />
                      </Button>
                    </>
                  )}
                </div>
                <p className="mt-1 text-xs text-muted-foreground">{t("admin.export.branding.logoHint")}</p>
              </div>
              <div>
                <Label className="text-xs" htmlFor="adv-export-footer">{t("admin.export.branding.footer")}</Label>
                <Input
                  id="adv-export-footer"
                  value={footerText}
                  onChange={(e) => setFooterText(e.target.value)}
                  maxLength={80}
                  disabled={busy}
                />
              </div>
              <div>
                <Label className="text-xs" htmlFor="adv-export-collab">{t("admin.export.branding.collaboration")}</Label>
                <Input
                  id="adv-export-collab"
                  value={collaborationText}
                  onChange={(e) => setCollaborationText(e.target.value)}
                  maxLength={80}
                  disabled={busy}
                />
                <p className="mt-1 text-xs text-muted-foreground">{t("admin.export.branding.collaborationHint")}</p>
              </div>
            </div>
          </section>

          {/* ── Structure ── */}
          <section className="osler-card--default">
            <SectionHeading>{t("admin.export.options.structure")}</SectionHeading>
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-3">
                <Label className="min-w-0 text-xs">{t("admin.export.options.toc")}</Label>
                <Switch
                  checked={includeToc}
                  onCheckedChange={(v) => { haptic("selection"); setIncludeToc(v); }}
                  disabled={busy}
                  aria-label={t("admin.export.options.toc")}
                />
              </div>

              {includeToc && (
                <div className="space-y-1">
                  <Label className="min-w-0 text-xs">{t("admin.export.options.tocDepth")}</Label>
                  <WrapSegment
                    label={t("admin.export.options.tocDepth")}
                    value={tocDepth}
                    onChange={(v) => { haptic("selection"); setTocDepth(v); }}
                    options={[
                      { value: "1" as const, label: t("admin.export.options.tocDepth.parts") },
                      { value: "2" as const, label: t("admin.export.options.tocDepth.chapters") },
                    ]}
                  />
                </div>
              )}

              <div className="space-y-1">
                <Label className="min-w-0 text-xs">{t("admin.export.options.chapters")}</Label>
                <WrapSegment
                  label={t("admin.export.options.chapters")}
                  value={chapterMode}
                  onChange={(v) => { haptic("selection"); setChapterMode(v); }}
                  options={[
                    { value: "pack" as const, label: t("admin.export.options.chapters.pack") },
                    { value: "fixed" as const, label: t("admin.export.options.chapters.fixed") },
                    { value: "strip" as const, label: t("admin.export.options.chapters.strip") },
                  ]}
                />
              </div>

              {chapterMode === "fixed" && (
                <div className="space-y-1">
                  <Label className="min-w-0 text-xs">{t("admin.export.options.chapters.size")}</Label>
                  <SegmentedControl
                    label={t("admin.export.options.chapters.size")}
                    value={String(chapterSize)}
                    onChange={(v) => { haptic("selection"); setChapterSize(Number(v)); }}
                    options={CHAPTER_SIZES.map((n) => ({ value: String(n), label: String(n) }))}
                    fullWidth
                  />
                </div>
              )}

              {chapterMode === "strip" && (
                <p className="text-xs text-muted-foreground">{t("admin.export.options.chapters.stripHint")}</p>
              )}

              <div className="space-y-1">
                <Label className="min-w-0 text-xs">{t("admin.export.options.numbering")}</Label>
                <WrapSegment
                  label={t("admin.export.options.numbering")}
                  value={numbering}
                  onChange={(v) => { haptic("selection"); setNumbering(v); }}
                  options={[
                    { value: "continuous" as const, label: t("admin.export.options.numbering.continuous") },
                    { value: "perSource" as const, label: t("admin.export.options.numbering.perSource") },
                  ]}
                />
              </div>
            </div>
          </section>

          {/* ── Answer key ── */}
          {format === "pdf" && (
            <section className="osler-card--default">
              <SectionHeading>{t("admin.export.options.answerKey")}</SectionHeading>
              <div className="space-y-3">
                <div className="space-y-1">
                  <Label className="min-w-0 text-xs">{t("admin.export.options.answerPlacement")}</Label>
                  <WrapSegment
                    label={t("pdf.answersMode")}
                    value={answersMode}
                    onChange={(v) => { haptic("selection"); setAnswersMode(v); }}
                    options={ANSWER_MODES.map((m) => ({ value: m, label: t(`pdf.answer.${m}` as "pdf.answer.inline") }))}
                  />
                </div>
                <div className="flex items-center justify-between gap-3">
                  <Label className="min-w-0 text-xs">{t("pdf.showExplanations")}</Label>
                  <Switch
                    checked={showExplanations}
                    onCheckedChange={(v) => { haptic("selection"); setShowExplanations(v); }}
                    disabled={busy}
                    aria-label={t("pdf.showExplanations")}
                  />
                </div>
              </div>
            </section>
          )}

          {/* ── Layout ── */}
          {format === "pdf" && (
            <section className="osler-card--default">
              <SectionHeading>{t("admin.export.options.layout")}</SectionHeading>
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-3">
                  <Label className="min-w-0 text-xs">{t("pdf.twoColumn")}</Label>
                  <Switch
                    checked={twoCol}
                    onCheckedChange={(v) => { haptic("selection"); setTwoCol(v); }}
                    disabled={busy}
                    aria-label={t("pdf.twoColumn")}
                  />
                </div>

                <div className="space-y-1">
                  <Label className="min-w-0 text-xs">{t("pdf.styleMode")}</Label>
                  <SegmentedControl
                    label={t("pdf.styleMode")}
                    value={styleMode}
                    onChange={(v) => { haptic("selection"); setStyleMode(v); }}
                    options={STYLE_MODES.map((m) => ({ value: m, label: t(`pdf.style.${m}` as "pdf.style.standard") }))}
                    fullWidth
                  />
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label className="min-w-0 text-xs">{t("pdf.pageSize")}</Label>
                    <SegmentedControl
                      label={t("pdf.pageSize")}
                      value={pageSize}
                      onChange={(v) => { haptic("selection"); setPageSize(v); }}
                      options={PAGE_SIZES.map((p) => ({ value: p, label: t(`pdf.pageSize.${p}` as "pdf.pageSize.a4") }))}
                      fullWidth
                    />
                  </div>
                  <div className="space-y-1">
                    <Label className="min-w-0 text-xs">{t("pdf.orientation")}</Label>
                    <SegmentedControl
                      label={t("pdf.orientation")}
                      value={orientation}
                      onChange={(v) => { haptic("selection"); setOrientation(v); }}
                      options={[
                        { value: "portrait" as const, label: t("pdf.portrait") },
                        { value: "landscape" as const, label: t("pdf.landscape") },
                      ]}
                      fullWidth
                    />
                  </div>
                  <div className="space-y-1">
                    <Label className="min-w-0 text-xs">{t("pdf.fontSize")}</Label>
                    <SegmentedControl
                      label={t("pdf.fontSize")}
                      value={fontSize}
                      onChange={(v) => { haptic("selection"); setFontSize(v); }}
                      options={(["small", "medium", "large"] as const).map((s) => ({
                        value: s,
                        label: t(`pdf.fontSize.${s}` as "pdf.fontSize.medium"),
                      }))}
                      fullWidth
                    />
                  </div>
                  <div className="space-y-1">
                    <Label className="min-w-0 text-xs">{t("pdf.fontType")}</Label>
                    <SegmentedControl
                      label={t("pdf.fontType")}
                      value={fontType}
                      onChange={(v) => { haptic("selection"); setFontType(v); }}
                      options={[
                        { value: "serif" as const, label: t("pdf.fontType.serif") },
                        { value: "sans" as const, label: t("pdf.fontType.sans") },
                      ]}
                      fullWidth
                    />
                  </div>
                </div>

                <div className="space-y-1">
                  <Label className="min-w-0 text-xs">{t("pdf.lang")}</Label>
                  <SegmentedControl
                    label={t("pdf.lang")}
                    value={lang}
                    onChange={(v) => { haptic("selection"); setLang(v); }}
                    options={[
                      { value: "en" as const, label: t("pdf.lang.en") },
                      { value: "ar" as const, label: t("pdf.lang.ar") },
                    ]}
                    fullWidth
                  />
                </div>
              </div>
            </section>
          )}
        </div>
      </div>

      {/* ── Action bar ──
          Pinned flush to the bottom of the page (Eyad, 2026-12-26: not a
          floating card). Fixed to the content column: past the sidebar on
          md+, above the mobile capsule on phones. Registered as a pinned
          bottom bar so the assistant pill floats above it. */}
      <div
        ref={actionBarRef}
        className="fixed inset-x-0 bottom-[calc(min(env(safe-area-inset-bottom,0px),2.5rem)+4rem)] z-40 border-y border-border bg-card/95 backdrop-blur md:start-[var(--admin-sidebar-w,240px)] md:bottom-0 md:border-b-0"
      >
        <div className="mx-auto flex w-full max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-3 md:px-6 lg:px-8">
        <div className="min-w-0 text-sm">
          {parts.length === 0 ? (
            <span className="text-muted-foreground">{t("admin.export.nothingSelected")}</span>
          ) : (
            <span className="font-medium tabular-nums">
              {t("admin.export.summary", {
                parts: String(parts.length),
                n: String(totalQuestions),
              })}
            </span>
          )}
        </div>
        <Button size="lg" onClick={handleExport} loading={busy} disabled={!canExport} className="w-full sm:w-auto">
          {!busy && (format === "pdf" ? (
            <FileText className="size-4 me-1.5" />
          ) : (
            <FileSpreadsheet className="size-4 me-1.5" />
          ))}
          {busy
            ? t("pdf.generating")
            : format === "pdf"
              ? t("admin.export.action.pdf")
              : t("admin.export.action.csv")}
        </Button>
        </div>
      </div>
    </div>
  );
}

/** The source list, re-exported for the panel's own use. */
export type { ExportSource };
