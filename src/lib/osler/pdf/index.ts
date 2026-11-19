/**
 * Osler PDF module — public entry point.
 * ─────────────────────────────────
 * Structure (one file, one concern):
 *   tokens.ts               design tokens: colors, section tints, accent themes
 *   text.ts                 markdown/HTML stripping, normalization, BiDi labels
 *   fonts.ts                font map + webfont resolution
 *   icons.ts                vector icon strokes (check / cross / pulse)
 *   layout.ts               page geometry, spacing grid, style-mode density
 *   types.ts                public config/options/result contracts
 *   doc.ts                  PdfDoc — paginated page/chrome/content model
 *   generators/*.ts         one engine per document family
 *   download.ts             filename sanitization + save
 *
 * The heavy engines (jsPDF + generators) are LAZY-LOADED: this barrel stays
 * free of static engine imports, so the dependency only downloads when an
 * export is actually triggered. Consumers always import from
 * `@/lib/osler/pdf` — never from the internal files.
 */
import type { jsPDF } from "jspdf";
import type { AdvancedPdfConfig, ArticlePdfConfig, CoverConfig, DashboardPdfConfig, PdfExportConfig, PdfExportOptions, ResultsPdfConfig } from "./types";

export type { PdfPageConfig } from "./layout";
export type {
  AdvancedPdfChapter,
  AdvancedPdfConfig,
  AdvancedPdfPart,
  ArticlePdfConfig,
  CoverConfig,
  DashboardPdfConfig,
  FullQuestion,
  AnswersMode,
  PdfBranding,
  PdfExportConfig,
  PdfExportOptions,
  PdfImage,
  PdfLang,
  QuestionReviewItem,
  ResultsPdfConfig,
  ScoreSummaryData,
} from "./types";

export { downloadPdf } from "./download";
export { applyPdfBranding } from "./branding";

/**
 * PDF font data is intentionally loaded only for an export. The font files
 * are several megabytes once decoded, so eager startup loading can make
 * older Android Chrome terminate the entire PWA under memory pressure.
 */
async function ensurePdfFonts(): Promise<void> {
  const { loadPdfFonts } = await import("../pdf-fonts");
  await loadPdfFonts();
}

const COVER_LOGO_SRC = "/assets/icons/icon-512.png";
let coverLogoCache: string | null | undefined;

/**
 * The original app logo as a PNG data URL jsPDF can embed. Fetched once
 * per session and cached — every export family shares it. Returns null
 * when the fetch fails (offline / missing asset); the cover then falls
 * back to the drawn vector mark instead of breaking the export.
 */
async function loadCoverLogo(): Promise<string | null> {
  if (coverLogoCache !== undefined) return coverLogoCache;
  try {
    const res = await fetch(COVER_LOGO_SRC);
    if (!res.ok) throw new Error(`logo fetch: ${res.status}`);
    const blob = await res.blob();
    if (!/^image\/(png|jpeg)/.test(blob.type)) throw new Error(`logo type: ${blob.type}`);
    coverLogoCache = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  } catch {
    coverLogoCache = null;
  }
  return coverLogoCache;
}

/**
 * Hands the preloaded logo to whichever cover shape the config carries —
 * `cover` directly (compilation) or nested under `opts` (results,
 * dashboard, article). Never overwrites an explicitly provided logo.
 */
async function withCoverLogo(cfg: { cover?: CoverConfig; opts?: PdfExportOptions }): Promise<void> {
  const logo = await loadCoverLogo();
  if (!logo) return;
  if (cfg.cover && !cfg.cover.logoDataUrl) cfg.cover.logoDataUrl = logo;
  if (cfg.opts && !cfg.opts.logoDataUrl) cfg.opts.logoDataUrl = logo;
}

/** Multi-chapter quiz booklet with cover, linked TOC and answer keys. */
export async function generateQuizCompilationPdf(cfg: PdfExportConfig): Promise<jsPDF> {
  await ensurePdfFonts();
  await withCoverLogo(cfg);
  const { generateQuizCompilationPdf: generate } = await import("./generators/compilation");
  return generate(cfg);
}

/** Single-attempt session results with tutor-style answer marking. */
export async function generateResultsPdf(cfg: ResultsPdfConfig): Promise<jsPDF> {
  await ensurePdfFonts();
  await withCoverLogo(cfg);
  const { generateResultsPdf: generate } = await import("./generators/results");
  return generate(cfg);
}

/** Overall performance report with pack-by-pack breakdown. */
export async function generateDashboardPdf(cfg: DashboardPdfConfig): Promise<jsPDF> {
  await ensurePdfFonts();
  await withCoverLogo(cfg);
  const { generateDashboardPdf: generate } = await import("./generators/dashboard");
  return generate(cfg);
}

/** Library article rendered to mirror the print view. */
export async function generateArticlePdf(cfg: ArticlePdfConfig): Promise<jsPDF> {
  await ensurePdfFonts();
  await withCoverLogo(cfg);
  const { generateArticlePdf: generate } = await import("./generators/article");
  return generate(cfg);
}

/**
 * Advanced multi-source booklet — several packs, a two-level table of
 * contents with real page numbers, and answer keys placed inline, per
 * chapter, at the end of the book, or not at all.
 */
export async function generateAdvancedPdf(cfg: AdvancedPdfConfig): Promise<jsPDF> {
  await ensurePdfFonts();
  await withCoverLogo(cfg);
  const { generateAdvancedPdf: generate } = await import("./generators/advanced");
  return generate(cfg);
}
