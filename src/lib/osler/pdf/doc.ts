/**
 * PdfDoc — the stateful page/chrome/content model shared by every PDF
 * generator: page flow with real two-column support, running header/footer
 * chrome, covers, TOC entries, question rendering, answer keys, score
 * summary and review lists. One class, one concern: putting structured
 * content onto paginated, chrome-wrapped pages.
 */
import { jsPDF } from "jspdf";
import { registerPdfFonts } from "../pdf-fonts";
import { bidiReorder, fallbackArabicPres, hasArabic, shapeArabicLetters } from "@/lib/osler/arabic";
import type { StringKey } from "@/lib/osler/i18n";
import { AR_DATE_LOCALE } from "@/lib/osler/i18n";
import { formatPercent } from "@/lib/number-format";
import { C, DOC_THEMES, R, edge, type PdfDocTheme, type RGB, type SectionKey, type ThemePalette } from "./tokens";
import { computeLayout, lh, sp, type Layout, type PdfPageConfig, type StyleMode } from "./layout";
import { choiceLetter, clamp, makeT, normalizeText, ordinalSuffix, stripMd, tracked, tlabel, trunc } from "./text";
import { imageBox } from "./images";
import { F, hs, resolveFonts } from "./fonts";
import { parseMarkdownBlocks, type MdBlock } from "./markdown";
import { drawMarkdownBlocks, measureMarkdownBlocks } from "./markdown-render";
import { drawCheck, drawCross, drawInfo, drawPulseMark, drawWarning } from "./icons";
import type {
  CoverConfig,
  FullQuestion,
  PdfLang,
  QuestionDrawOpts,
  QuestionReviewItem,
  ScoreSummaryData,
} from "./types";

/**
 * Air between a heading's rule (or number chip) and the first line beneath it,
 * in millimetres. Headings return a *content top* rather than a baseline, so a
 * following line can never reach back up into the rule — see `baseAt`.
 */
const HEADING_GAP = 3.0;

export class PdfDoc {
  doc: jsPDF;
  L: Layout;
  y = 0;
  page = 1;
  title: string;
  lang: PdfLang;
  t: (key: StringKey, params?: Record<string, string | number>) => string;

  headerLabel = "";
  section: SectionKey = "questions";

  /** Accent palette for this document family (see `PdfDocTheme`). */
  T: ThemePalette;

  colX = 0;
  col: 0 | 1 = 0;
  colTopY = 0;
  twoColEnabled = false;

  /** Chapter number → the physical page it starts on (for TOC + bookmarks). */
  chapterPages: number[] = [];

  /**
   * Pending "See Answer Key" link annotations. Each entry records the
   * position of a "See Answer Key" text on a question page plus the
   * question number it belongs to. When the matching answer block's page
   * is known, `resolveAnswerKeyLinks()` adds `doc.link()` annotations
   * pointing at that question's answer directly.
   */
  pendingAnswerKeyLinks: Array<{ page: number; x: number; y: number; w: number; h: number; chapterIdx: number; qNum: number }> = [];
  /** Question number → page + vertical anchor of its answer block. */
  answerPages: Record<number, { page: number; top: number }> = {};
  /** "bottom" mode: the answer that landed on each physical page. */
  private pageAnswers = new Map<number, Array<{ num: number; letter: string }>>();

  constructor(cfg: PdfPageConfig, title: string, styleMode: StyleMode, fontSizeOpt?: "small" | "medium" | "large", fontTypeOpt?: "serif" | "sans", lang: PdfLang = "en", theme: PdfDocTheme = "content") {
    this.L = computeLayout(cfg, styleMode, fontSizeOpt, fontTypeOpt);
    this.title = title;
    this.lang = lang;
    this.t = makeT(lang);
    this.T = DOC_THEMES[theme] ?? DOC_THEMES.content;
    this.doc = new jsPDF({ orientation: cfg.orientation, unit: "mm", format: cfg.pageSize });
    (this.doc as any).internal.events.subscribe("preProcessText", (args: any) => {
      const t = args.text;
      if (typeof t === "string") {
        args.text = fallbackArabicPres(t);
      } else if (Array.isArray(t)) {
        for (let i = 0; i < t.length; i++) {
          if (Array.isArray(t[i])) {
            t[i][0] = fallbackArabicPres(t[i][0]);
          } else if (typeof t[i] === "string") {
            t[i] = fallbackArabicPres(t[i]);
          }
        }
      }
    });
    // jsPDF ships its own preProcessText hook (`processArabic`) that
    // re-shapes Arabic letters based on their neighbors in the string —
    // but by the time text reaches this hook, our doc.text wrapper below
    // has ALREADY shaped + bidi-reordered it into final visual order. On
    // a reordered string, "neighboring" characters are no longer logical
    // neighbors, so jsPDF's re-shaping can spuriously trigger things like
    // a LAM-ALEF ligature merge wherever a reordered lam happens to land
    // next to an alef — corrupting words such as "المزمن" into a garbled
    // "لامزمن"-looking result. That corruption is especially likely for
    // the handful of isolated-form letters our Cairo-fallback map (just
    // above / in arabic.ts) converts back to basic codepoints, since only
    // basic codepoints are recognized by jsPDF's re-shaper.
    // We already do correct, adjacency-aware shaping ourselves (see the
    // doc.text wrapper below), so we remove jsPDF's own hook for this
    // document instance. This doesn't affect `splitTextToSize`/width
    // measurement, which calls `processArabic` directly rather than via
    // this event.
    {
      const topics = (this.doc as any).internal.events.getTopics?.();
      const builtinProcessArabic = (this.doc as any).processArabic;
      if (topics?.preProcessText && builtinProcessArabic) {
        for (const token of Object.keys(topics.preProcessText)) {
          if (topics.preProcessText[token][0] === builtinProcessArabic) {
            delete topics.preProcessText[token];
          }
        }
      }
    }
    this.doc.setLineHeightFactor(1.15);
    this.y = this.L.mt;
    const registered = registerPdfFonts(this.doc);
    if (!registered && typeof console !== "undefined") {
      console.warn("[osler/pdf] Custom fonts were not ready in time — falling back to core PDF fonts.");
    }
    resolveFonts(this.doc, this.L.fontType);

    // Every d.text() call with Arabic text is bidi-reordered here, once,
    // for the whole document — instead of relying on jsPDF's own built-in
    // `__bidiEngine__` (via isInputVisual/isOutputVisual). That engine is a
    // simplified UAX#9 implementation that mis-reorders lines containing
    // multiple direction changes — e.g. a Latin acronym in parentheses
    // sitting mid-sentence in an Arabic paragraph ("... وبلغم (COPD) مريض
    // ...") — and can shuffle whole phrases rather than just the acronym.
    //
    // `bidi-js` (the same library PDFKit ships with) is a much more
    // complete implementation and already lived in ./arabic.ts, unused.
    // We now run its two-stage pipeline ourselves, per line, right before
    // the text reaches jsPDF:
    //   1. `shapeArabicLetters` — contextual letter shaping, logical order
    //   2. `bidiReorder`        — UAX#9 reordering into visual order
    // and then tell jsPDF the text is already in final visual order
    // (isInputVisual=true, isOutputVisual=true — a no-op for its own
    // engine) so it doesn't reorder it a second time.
    //
    // Shaping must run BEFORE reordering (not after, and not left to
    // jsPDF's own preProcessText hook here) because letter-joining forms
    // depend on *logical* adjacency; reordering first would compute joins
    // against the wrong neighbours. jsPDF's built-in `processArabic`
    // shaping hook still fires after this, but it only recognizes basic
    // Arabic-block codepoints (U+0600–U+06FF); since our text is already
    // in presentation-form codepoints by then, it's a safe no-op.
    {
      const doc = this.doc;
      const origText: any = doc.text.bind(doc);
      const toVisual = (line: string) => bidiReorder(shapeArabicLetters(line));
      doc.text = ((text: any, x: number, y: number, options?: any, ...rest: any[]) => {
        const isArr = Array.isArray(text);
        const containsArabic = isArr
          ? text.some((t: any) => (typeof t === "string" ? hasArabic(t) : Array.isArray(t) && typeof t[0] === "string" && hasArabic(t[0])))
          : typeof text === "string" && hasArabic(text);

        if (containsArabic) {
          text = isArr
            ? text.map((t: any) => {
                if (typeof t === "string") return toVisual(t);
                if (Array.isArray(t)) return [toVisual(t[0]), t[1], t[2]];
                return t;
              })
            : toVisual(text);
          options = { ...options, isInputVisual: true, isOutputVisual: true };
        }
        return origText(text, x, y, options, ...rest);
      }) as any;
    }
  }

  // ── Metadata ──

  setMeta(meta: { title: string; author?: string; subject?: string }): void {
    this.doc.setDocumentProperties({
      title: meta.title,
      author: meta.author || "Osler",
      creator: "Osler",
      subject: meta.subject ?? "Generated by Osler",
    });
  }

  /** Locale-aware long date for covers/meta lines — follows the doc language
   *  instead of hardcoding en-US (which printed English month names in AR
   *  documents). */
  formatToday(): string {
    return this.formatDate(Date.now());
  }

  formatDate(ts: number | Date): string {
    return new Date(ts).toLocaleDateString(this.lang === "ar" ? AR_DATE_LOCALE : "en-US", {
      year: "numeric",
      month: "long",
      day: "numeric",
    });
  }

  // ── Bookmarks (native PDF outline) ──

  addBookmark(title: string, parent: unknown = null): unknown {
    try {
      return this.doc.outline.add(parent as never, title, { pageNumber: this.page });
    } catch {
      return null;
    }
  }

  // ── Page chrome ──

  setHeader(label: string, section: SectionKey): void {
    this.headerLabel = label;
    this.section = section;
  }

  drawChrome(): void {
    const d = this.doc;
    const { pw, ph, ms, hh, fh, typeScale } = this.L;
    const tint = C.SECTION[this.section];

    // Top hairline — the one saturated line on every content page (theme accent).
    d.setFillColor(...this.T.accent);
    d.rect(0, 0, pw, 0.85, "F");

    // Header band = space between the accent hairline and the header rule.
    // The pill floats exactly midway in that band; label & title baselines
    // are offset by half their cap height so both read optically centered.
    const bandCenter = (0.85 + hh) / 2;
    const capMm = (fontPx: number) => (fontPx * 0.3528 * 0.72) / 2;

    const titleAr = hasArabic(this.title);

    let pillW = 0;
    if (this.headerLabel) {
      const headerAr = hasArabic(this.headerLabel);
      const label = headerAr ? this.headerLabel : tracked(this.headerLabel.toUpperCase());
      d.setFont(headerAr ? "Cairo" : F.H, hs("bold"));
      d.setFontSize(6.4 * typeScale);
      const padX = 4.2;
      pillW = d.getTextWidth(label) + padX * 2;
      const pillH = 5.6 * typeScale;
      const pillX = titleAr ? ms : pw - ms - pillW;
      const pillY = bandCenter - pillH / 2;
      d.setFillColor(...tint.bg);
      d.roundedRect(pillX, pillY, pillW, pillH, pillH / 2, pillH / 2, "F");
      d.setTextColor(...tint.fg);
      d.text(label, pillX + pillW / 2, bandCenter + capMm(6.4 * typeScale), { align: "center" });
    }

    // Document title, tracked small caps — left for LTR docs, right for
    // Arabic ones. Truncated to the space that actually remains next to the
    // pill: tracked caps expand ~2×, which previously let long titles run
    // underneath it.
    const baseline = bandCenter + capMm(7.4 * typeScale);
    const maxTitleW = this.L.fw - (pillW ? pillW + 5 : 0);
    d.setFont(titleAr ? "Cairo" : F.Hm, hs("normal"));
    d.setFontSize(7.4 * typeScale);
    d.setTextColor(...C.INK);
    let titleRaw = trunc(this.title, 52);
    if (titleAr) {
      while (titleRaw.length > 2 && d.getTextWidth(`${titleRaw}\u2026`) > maxTitleW) {
        titleRaw = titleRaw.slice(0, -1);
      }
      d.text(d.getTextWidth(titleRaw) > maxTitleW ? `${titleRaw}\u2026` : titleRaw, ms + this.L.fw, baseline, { align: "right" });
    } else {
      const fitsTracked = (s: string) => d.getTextWidth(tracked(s.toUpperCase())) <= maxTitleW;
      if (!fitsTracked(titleRaw)) {
        while (titleRaw.length > 2 && !fitsTracked(`${titleRaw}\u2026`)) {
          titleRaw = titleRaw.slice(0, -1);
        }
        titleRaw = `${titleRaw}\u2026`;
      }
      d.text(tracked(titleRaw.toUpperCase()), ms, baseline);
    }

    // Header rule.
    d.setDrawColor(...C.RULE);
    d.setLineWidth(0.3);
    d.line(ms, hh, pw - ms, hh);

    // Two-column divider — drawn only while a two-column question flow is
    // actually active. Full-width sections (chapter openers, answer key,
    // review, report) must never get a stray divider through their content.
    if (this.twoColEnabled && this.section === "questions") {
      d.setDrawColor(...C.RULE_SOFT);
      d.setLineWidth(0.25);
      d.line(ms + this.L.cw + this.L.gu / 2, this.L.mt, ms + this.L.cw + this.L.gu / 2, ph - this.L.mb);
    }

    // Footer rule.
    const footerRuleY = ph - fh;
    d.setDrawColor(...C.RULE);
    d.setLineWidth(0.3);
    d.line(ms, footerRuleY, pw - ms, footerRuleY);

    const footerBaseline = ph - fh * 0.34;

    // Footer mirrors with the header: brand wordmark on the reading-start
    // corner, short doc title on the opposite edge.
    d.setFont(F.Hl, hs("normal"));
    d.setFontSize(6.2 * typeScale);
    d.setTextColor(...C.MUTED);
    if (titleAr) {
      d.text(tracked("OSLER"), pw - ms, footerBaseline, { align: "right" });
    } else {
      d.text(tracked("OSLER"), ms, footerBaseline);
    }

    // Short doc title (helps loose printed pages find their way home).
    const shortTitle = trunc(this.title, 34);
    d.setFont(hasArabic(shortTitle) ? "Cairo" : F.Hl, hs("normal"));
    d.setFontSize(6.2 * typeScale);
    d.setTextColor(...C.MUTED);
    if (titleAr) {
      d.text(shortTitle, ms, footerBaseline);
    } else {
      d.text(shortTitle, pw - ms, footerBaseline, { align: "right" });
    }

    // Page-number slot is intentionally left blank — stamped in finalize()
    // once the true page count is known.
  }

  private drawFooterPageNumber(current: number, total: number): void {
    const d = this.doc;
    const { pw, fh, ph, typeScale } = this.L;
    const y = ph - fh * 0.34;
    const cur = String(current).padStart(2, "0");
    const rest = ` / ${String(total).padStart(2, "0")}`;

    d.setFont(F.H, hs("bold"));
    d.setFontSize(7 * typeScale);
    const w1 = d.getTextWidth(cur);
    d.setFont(F.Hn, hs("normal"));
    d.setFontSize(7 * typeScale);
    const w2 = d.getTextWidth(rest);

    let x = pw / 2 - (w1 + w2) / 2;
    d.setFont(F.H, hs("bold"));
    d.setTextColor(...C.INK);
    d.text(cur, x, y);
    x += w1;
    d.setFont(F.Hn, hs("normal"));
    d.setTextColor(...C.MUTED);
    d.text(rest, x, y);
  }

  /** Loops every rendered content page and stamps accurate "NN / total" numbers. */
  finalize(contentStartPage: number): void {
    const totalPages = this.doc.getNumberOfPages();
    const totalNumbered = Math.max(1, totalPages - contentStartPage + 1);
    for (let p = contentStartPage; p <= totalPages; p++) {
      this.doc.setPage(p);
      this.drawPageAnswerStrip(p);
      this.drawFooterPageNumber(p - contentStartPage + 1, totalNumbered);
    }
    this.doc.setPage(totalPages);
  }

  /**
   * Finalizes the current page's chrome, creates a new page, optionally
   * switches the running header label/section, and draws chrome for the
   * new page. Passing `header` here (rather than calling `setHeader()`
   * mid-page) is what keeps section transitions — Contents → Questions,
   * Questions → Answer Key, etc. — from drawing two overlapping header
   * pills on the same page.
   */
  /**
   * Starts a fresh page and draws its chrome exactly once. The previous
   * "redraw chrome on page exit" pass double-printed every hairline/text
   * stroke and made flowing layout flags impossible to change cleanly at
   * section boundaries. `twoCol` explicitly sets the column-flow mode for
   * the new page; any non-question section always flows single-column.
   */
  newPage(opts: { header?: { label: string; section: SectionKey }; twoCol?: boolean } = {}): void {
    this.doc.addPage();
    this.page++;
    this.col = 0;
    this.colX = this.L.ms;
    this.y = this.L.mt;
    this.colTopY = this.L.mt;
    if (opts.twoCol !== undefined) this.twoColEnabled = opts.twoCol;
    if (opts.header) {
      this.headerLabel = opts.header.label;
      this.section = opts.header.section;
      if (opts.header.section !== "questions") this.twoColEnabled = false;
    }
    this.drawChrome();
  }

  /** Start (or restart) a flowing content region — plain single column, or real two-column. */
  beginFlow(twoCol: boolean): void {
    this.twoColEnabled = twoCol;
    this.col = 0;
    this.colX = this.L.ms;
    this.colTopY = this.y;
  }

  /**
   * Ensure `needed` mm of vertical room exists at the current position.
   * In two-column mode, an overflowing left column flips to the right
   * column at the same top instead of jumping straight to a new page.
   */
  checkPage(needed: number): void {
    if (this.y + needed <= this.L.ph - this.L.mb) return;
    if (this.twoColEnabled && this.col === 0) {
      this.col = 1;
      this.colX = this.L.ms + this.L.cw + this.L.gu;
      this.y = this.colTopY;
    } else {
      this.newPage();
    }
  }

  // ── Drawing primitives ──

  /** The single text-drawing entry point: markdown-strips, normalizes, and RTL-switches. */
  text(
    str: string,
    x: number,
    y: number,
    opts: {
      font?: "H" | "Hn" | "Hm" | "Hl" | "B" | "Bi" | "Bb";
      style?: "normal" | "bold" | "italic" | "bolditalic";
      size?: number;
      color?: RGB;
      align?: "left" | "center" | "right";
      maxW?: number;
      lineFactor?: number;
      /**
       * Flowing mode: chunk lines through `checkPage` so long stems /
       * paragraphs break at the column bottom instead of overrunning the
       * footer margin (the classic two-column overflow bug). Requires the
       * caller to have positioned `this.y` at `y`.
       */
      paginate?: boolean;
    } = {},
  ): number {
    const d = this.doc;
    const raw = stripMd(str);
    const isArabic = hasArabic(raw);

    let font: string;
    let style: string;
    if (isArabic) {
      const af = opts.font ?? "B";
      font = af === "Hm" || af === "Bb" ? F.Arm : F.Ar;
      style = af === "H" || opts.style === "bold" ? "bold" : "normal";
    } else {
      font = F[opts.font ?? "B"];
      style = opts.style ?? "normal";
    }

    const size = (opts.size ?? 9.5) * this.L.typeScale * this.L.fontSizeMultiplier;
    d.setFont(font, hs(style));
    d.setFontSize(size);
    d.setTextColor(...(opts.color ?? C.CHARCOAL));

    const maxW = opts.maxW ?? this.L.fw;
    // Pass raw (logical-order) text to d.text() — the doc.text wrapper
    // installed in the constructor shapes + bidi-reorders Arabic lines
    // (via arabic.ts's shapeArabicLetters + bidiReorder) before jsPDF
    // ever sees them, so no per-call bidi flags are needed here.
    const normalized = normalizeText(raw);
    const lines: string[] = d.splitTextToSize(normalized, maxW);
    const lineH = lh(size, isArabic ? 1.3 : (opts.lineFactor ?? 1.45));

    if (opts.paginate && lines.length > 1) {
      this.y = y;
      let cx = x;
      for (let i = 0; i < lines.length; ) {
        const fit = Math.max(1, Math.floor((this.L.ph - this.L.mb - this.y) / lineH));
        const chunk = lines.slice(i, i + fit);
        if (isArabic) d.text(chunk, cx + maxW, this.y, { align: "right" });
        else d.text(chunk, cx, this.y, { align: opts.align ?? "left" });
        i += chunk.length;
        this.y += chunk.length * lineH;
        if (i < lines.length) {
          this.checkPage(lineH * 2);
          cx = this.colX;
        }
      }
      return this.y;
    }

    if (isArabic) {
      d.text(lines, x + maxW, y, { align: "right" });
    } else {
      d.text(lines, x, y, { align: opts.align ?? "left" });
    }
    return y + lines.length * lineH;
  }

  hRule(y: number, w: number, thick = 0.3, color: RGB = C.RULE, x?: number): number {
    this.doc.setDrawColor(...color);
    this.doc.setLineWidth(thick);
    this.doc.line(x ?? this.L.ms, y, (x ?? this.L.ms) + w, y);
    return y + 3.6 * this.L.density;
  }

  doubleRule(y: number, w: number): number {
    const d = this.doc;
    d.setDrawColor(...this.T.accent);
    d.setLineWidth(1.6);
    d.line(this.L.ms, y, this.L.ms + w, y);
    d.setLineWidth(0.5);
    d.line(this.L.ms, y + 2.4, this.L.ms + w, y + 2.4);
    return y + 8 * this.L.density;
  }

  trackedLabel(text: string, x: number, y: number, size = 10, color: RGB = C.PRIMARY_DEEP, maxW?: number): number {
    const d = this.doc;
    const isAr = hasArabic(text);
    d.setFont(isAr ? "Cairo" : F.H, hs("bold"));
    d.setFontSize(size * this.L.typeScale);
    d.setTextColor(...color);
    if (isAr) {
      d.text(text, x + (maxW ?? this.L.fw), y, { align: "right" });
    } else {
      d.text(tracked(text), x, y);
    }
    return y + lh(size * this.L.typeScale, 1.2);
  }

  // ── Surface components ──
  //
  // The print counterparts of the app's shared primitives. Every one of them
  // is deliberately shaped like its screen twin — `cardSurface` is
  // `OslerCard`, `badge` is `Badge`, `headingRow` is `SectionHeading`,
  // `metricBar` is `MetricBar` — so a printed page and the view it came from
  // read as the same design system.

  /**
   * `OslerCard`: rounded surface, hairline border, and the offset hairline
   * that stands in for `--shadow-e1`. Print has no blur, so elevation is
   * drawn as a soft second edge peeking out below the surface.
   */
  private cardSurface(
    x: number,
    y: number,
    w: number,
    h: number,
    o: { fill?: RGB; border?: RGB; radius?: number; shadow?: boolean } = {},
  ): void {
    const d = this.doc;
    const radius = o.radius ?? R.card;
    if (o.shadow !== false) {
      d.setFillColor(...C.SHADOW);
      d.roundedRect(x + 0.5, y + 0.7, w, h, radius, radius, "F");
    }
    d.setFillColor(...(o.fill ?? C.WHITE));
    d.setDrawColor(...(o.border ?? C.RULE));
    d.setLineWidth(0.35);
    d.roundedRect(x, y, w, h, radius, radius, "FD");
  }

  /** A full-width accent rule with rounded caps — the divider under a heading. */
  private accentRule(y: number, w: number, x: number, color: RGB, h = 1.0): void {
    const d = this.doc;
    d.setFillColor(...color);
    d.roundedRect(x, y, w, h, h / 2, h / 2, "F");
  }

  /** The app's numbered chip (`SectionHeading`'s `size-5 rounded-full`). */
  private numberChip(str: string, x: number, cy: number, h: number, fg: RGB, bg: RGB): number {
    const d = this.doc;
    const w = h + Math.max(0, str.length - 1) * h * 0.32;
    d.setFillColor(...bg);
    d.roundedRect(x, cy - h / 2, w, h, R.chip, R.chip, "F");
    d.setFont(F.H, hs("bold"));
    const size = h * 1.62;
    d.setFontSize(size);
    d.setTextColor(...fg);
    d.text(str, x + w / 2, cy + size * 0.3528 * 0.36, { align: "center" });
    return w;
  }

  /** The app's `Badge`: soft tint, hairline in the same hue, label in the tone. */
  private badge(label: string, x: number, cy: number, tone: RGB, tint: RGB, sizePt: number, rightEdge?: number): number {
    const d = this.doc;
    const isAr = hasArabic(label);
    const txt = isAr ? label : tracked(label.toUpperCase());
    d.setFont(isAr ? "Cairo" : F.H, hs("bold"));
    d.setFontSize(sizePt);
    const padX = sizePt * 0.62;
    const w = d.getTextWidth(txt) + padX * 2;
    const h = Math.max(4.6, sizePt * 0.3528 * 2.1);
    const bx = rightEdge !== undefined ? rightEdge - w : x;
    d.setFillColor(...tint);
    d.setDrawColor(...edge(tone, tint));
    d.setLineWidth(0.25);
    d.roundedRect(bx, cy - h / 2, w, h, h / 2, h / 2, "FD");
    d.setTextColor(...tone);
    d.text(txt, bx + w / 2, cy + sizePt * 0.3528 * 0.36, { align: "center" });
    return w;
  }

  /**
   * Baseline for a line whose em-box top sits at `top`. Text follows a rule,
   * a chip or another line by way of this: anchoring a baseline straight onto
   * the element below lets tall glyphs rise back into it.
   */
  private baseAt(top: number, sizePt: number): number {
    return top + sizePt * 0.3528 * 1.05;
  }

  /**
   * Height a `headingRow` consumes (chip row + rule + the gap below). Shared
   * with `estimateQuestionH` so the two can never drift apart — a heading that
   * draws taller than it reserves is how content overruns a column bottom.
   */
  private headingRowH(): number {
    return 5.2 * this.L.typeScale + 1.2 + 1.0 + HEADING_GAP;
  }

  /**
   * The app's `SectionHeading`: an optional numbered chip, then an uppercase
   * tracked label, then the accent rule beneath — the one heading treatment
   * used by every section of every document. Returns the y at which the
   * section's first line starts (its em-box top), so callers pass it through
   * `baseAt` and tall glyphs clear the rule instead of rising into it.
   */
  private headingRow(
    label: string,
    num: string | null,
    x: number,
    y: number,
    w: number,
    tone: RGB,
    tint: RGB,
    withRule = true,
  ): number {
    const d = this.doc;
    const ts = this.L.typeScale;
    const isAr = hasArabic(label);
    const chipH = 5.2 * ts;
    const cy = y + chipH / 2;
    const size = 8.0 * ts;

    let tx = x;
    if (num) {
      const chipW = chipH + Math.max(0, num.length - 1) * chipH * 0.32;
      this.numberChip(num, isAr ? x + w - chipW : x, cy, chipH, tone, tint);
      // Chip-to-label air matches the callout label row: a dark chip beside
      // tracked caps needs ~4mm to read as separated, not adjacent.
      tx = isAr ? x + w - chipW - 4.2 : x + chipW + 4.2;
    }

    d.setFont(isAr ? "Cairo" : F.H, hs("bold"));
    d.setFontSize(size);
    d.setTextColor(...C.MUTED);
    d.text(isAr ? label : tracked(label.toUpperCase()), tx, cy + size * 0.3528 * 0.36, {
      align: isAr ? "right" : "left",
    });

    const ruleY = y + chipH + 1.2;
    if (!withRule) return y + chipH + HEADING_GAP;
    this.accentRule(ruleY, w, x, tone, 1.0);
    return ruleY + 1.0 + HEADING_GAP;
  }

  /**
   * The app's `MetricBar` as a segmented distribution: a rounded track with
   * one fully-rounded pill per populated segment. Pills rather than butted
   * rectangles because a print bar cannot clip a rounded end.
   */
  private metricBar(x: number, y: number, w: number, h: number, segs: Array<{ v: number; c: RGB }>): void {
    const d = this.doc;
    const shown = segs.filter((s) => s.v > 0);
    const total = segs.reduce((a, s) => a + s.v, 0) || 1;
    const gap = shown.length > 1 ? Math.min(1.8, w * 0.012) : 0;
    const avail = w - gap * (shown.length - 1);

    d.setFillColor(...C.RULE_SOFT);
    d.roundedRect(x, y, w, h, h / 2, h / 2, "F");

    let sx = x;
    for (const s of shown) {
      const sw = Math.max(h, (s.v / total) * avail);
      d.setFillColor(...s.c);
      d.roundedRect(sx, y, sw, h, h / 2, h / 2, "F");
      sx += sw + gap;
    }
  }

  /** A legend dot + label row — pairs with `metricBar`. */
  private legend(x: number, y: number, items: Array<{ label: string; c: RGB }>, sizePt: number): number {
    const d = this.doc;
    d.setFontSize(sizePt);
    let lx = x;
    for (const it of items) {
      d.setFillColor(...it.c);
      d.circle(lx + 1.1, y - 0.75, 1.1, "F");
      d.setTextColor(...C.MUTED);
      d.text(it.label, lx + 3.4, y);
      lx += d.getTextWidth(it.label) + 9;
    }
    return y;
  }

  /** Rounded callout panel (explanation / model answer / rubric). */
  calloutBox(
    label: string,
    body: string,
    y: number,
    w: number,
    x: number,
    bg: RGB,
    tone: RGB,
    icon: "check" | "info" | "warning" = "info",
  ): number {
    const d = this.doc;
    const density = this.L.density;
    const ts = this.L.typeScale;
    const bodySize = 8.6 * ts;
    // Mirror text(): the user font-size multiplier applies to the draw size.
    const effBody = bodySize * this.L.fontSizeMultiplier;
    const padY = sp(2.4, density);
    const padX = 1.4 + sp(2.6, density);
    const bodyMaxW = w - padX * 2 - 0.4;
    const isAr = hasArabic(label) || hasArabic(body);

    const rawBody = stripMd(body);
    d.setFont(isAr ? "Cairo" : F.Bi, hs(isAr ? "normal" : "italic"));
    d.setFontSize(effBody);
    // jsPDF's getStringUnitWidth applies processArabic internally,
    // so splitTextToSize measures shaped widths even from raw text.
    const bodyLines: string[] = d.splitTextToSize(normalizeText(rawBody), bodyMaxW);
    // Reserve exactly the leading the box draws with (see below).
    const bodyLineH = lh(effBody, isAr ? 1.3 : 1.45);
    const bodyH = bodyLines.length * bodyLineH;
    // The label gets its own line box, and the body starts one ascent below
    // it. Centring the label inside a taller row instead would leave the
    // body's ascenders rising into the label's descender space.
    const labelSize = 6.8 * ts;
    const labelH = lh(labelSize, 1.55);
    const labelBase = padY + labelH * 0.62;
    const totalH = padY + labelH + bodyH + sp(1.4, density);

    this.checkPage(totalH + 6);
    // checkPage may have flipped to the other column — the box must draw
    // there, not at the caller's now-stale x.
    x = this.colX;
    const boxY = this.y;

    // Surface: soft tint + a hairline of the tone (the app's notice card).
    d.setFillColor(...bg);
    d.setDrawColor(...edge(tone, bg));
    d.setLineWidth(0.35);
    d.roundedRect(x, boxY, w, totalH, R.tile, R.tile, "FD");

    // Accent rail on the reading-start edge, inset so it reads as a rule
    // inside the card rather than a second border.
    d.setFillColor(...tone);
    d.roundedRect(isAr ? x + w - 1.75 : x + 0.35, boxY + 2, 1.4, totalH - 4, 0.7, 0.7, "F");

    // Label row: tone icon + uppercase tracked label.
    const labelCy = boxY + labelBase - labelSize * 0.3528 * 0.36;
    const iconCx = isAr ? x + w - padX - 1.4 : x + padX + 1.4;
    if (icon === "check") drawCheck(d, iconCx, labelCy, 3.4, tone);
    else if (icon === "warning") drawWarning(d, iconCx, labelCy, 1.9, tone);
    else drawInfo(d, iconCx, labelCy, 1.7, tone);

    d.setFont(isAr ? "Cairo" : F.H, hs("bold"));
    d.setFontSize(labelSize);
    d.setTextColor(...tone);
    // The check's ink reaches ~1.9mm past its centre (arms + line width);
    // 5.7mm of offset leaves ~2.4mm of real air before the first letter.
    const labelX = isAr ? x + w - padX - 5.7 : x + padX + 5.7;
    d.text(isAr ? label : tracked(label.toUpperCase()), labelX, boxY + labelBase, {
      align: isAr ? "right" : "left",
    });

    // Draw at the reserved leading, line by line — a single d.text() array
    // would use jsPDF's 1.15x leading and strand the reserved air.
    d.setFont(isAr ? "Cairo" : F.Bi, hs(isAr ? "normal" : "italic"));
    d.setFontSize(effBody);
    d.setTextColor(...C.SLATE);
    const bodyTop = boxY + padY + labelH + effBody * 0.3528 * 0.78;
    bodyLines.forEach((ln, i) => {
      const ly = bodyTop + i * bodyLineH;
      if (isAr) d.text(ln, x + padX + bodyMaxW, ly, { align: "right" });
      else d.text(ln, x + padX, ly);
    });

    return boxY + totalH + sp(1.5, density);
  }

  /**
   * Height a markdown callout occupies, in millimetres.
   *
   * The estimate pass and the draw pass must agree or the box overruns the
   * footer, so both measure the same wrapped lines at the same body width.
   */
  markdownBoxHeight(body: string, w: number): number {
    const density = this.L.density;
    const ts = this.L.typeScale;
    const padY = sp(2.4, density);
    const padX = 1.4 + sp(2.6, density);
    const labelH = lh(6.8 * ts, 1.55);
    const bodySize = 8.6 * ts * this.L.fontSizeMultiplier;
    const blocks = parseMarkdownBlocks(body);
    return (
      padY +
      labelH +
      measureMarkdownBlocks(this, blocks, w - padX * 2 - 0.4, bodySize, density) +
      sp(1.4, density) +
      sp(2.4, density)
    );
  }

  /**
   * Rounded callout whose body is markdown: headings, bold and italic runs,
   * bullet and numbered lists, tables, code and rules, instead of the single
   * flattened italic paragraph `calloutBox` draws.
   *
   * The written-exam model answer is authored in markdown, so flattening it
   * deleted the structure the author wrote. A long answer is split into chunks
   * that each fit one column, so it breaks across columns and pages the way the
   * rest of the content does instead of overrunning the footer. The label rides
   * the first chunk.
   */
  markdownBox(
    label: string,
    body: string,
    y: number,
    w: number,
    x: number,
    bg: RGB,
    tone: RGB,
    icon: "check" | "info" | "warning" = "info",
  ): number {
    const d = this.doc;
    const density = this.L.density;
    const ts = this.L.typeScale;
    const padY = sp(2.4, density);
    const padX = 1.4 + sp(2.6, density);
    const labelSize = 6.8 * ts;
    const labelH = lh(labelSize, 1.55);
    const bodySize = 8.6 * ts * this.L.fontSizeMultiplier;
    const bodyMaxW = w - padX * 2 - 0.4;
    const isAr = hasArabic(label) || hasArabic(body);
    const blocks = parseMarkdownBlocks(body);

    // Chunk the blocks so every surface fits the column it starts in.
    const available = this.L.ph - this.L.mb - this.colTopY - sp(7, density);
    const chunks: { blocks: MdBlock[]; h: number }[] = [];
    let chunk: MdBlock[] = [];
    let chunkH = 0;
    for (const block of blocks) {
      const blockH = measureMarkdownBlocks(this, [block], bodyMaxW, bodySize, density);
      if (chunk.length && chunkH + blockH > available) {
        chunks.push({ blocks: chunk, h: chunkH });
        chunk = [];
        chunkH = 0;
      }
      chunk.push(block);
      chunkH += blockH;
    }
    if (chunk.length) chunks.push({ blocks: chunk, h: chunkH });

    this.y = y;
    chunks.forEach((part, index) => {
      const first = index === 0;
      const headH = first ? padY + labelH : padY * 0.5;
      const totalH = headH + part.h + sp(2.2, density);
      this.checkPage(totalH + 6);
      // checkPage may have flipped column or page: draw where the cursor is now.
      const boxX = this.colX;
      const boxY = this.y;

      d.setFillColor(...bg);
      d.setDrawColor(...edge(tone, bg));
      d.setLineWidth(0.35);
      d.roundedRect(boxX, boxY, w, totalH, R.tile, R.tile, "FD");

      d.setFillColor(...tone);
      d.roundedRect(isAr ? boxX + w - 1.75 : boxX + 0.35, boxY + 2, 1.4, totalH - 4, 0.7, 0.7, "F");

      if (first) {
        const labelBase = padY + labelH * 0.62;
        const labelCy = boxY + labelBase - labelSize * 0.3528 * 0.36;
        const iconCx = isAr ? boxX + w - padX - 1.4 : boxX + padX + 1.4;
        if (icon === "check") drawCheck(d, iconCx, labelCy, 3.4, tone);
        else if (icon === "warning") drawWarning(d, iconCx, labelCy, 1.9, tone);
        else drawInfo(d, iconCx, labelCy, 1.7, tone);
        d.setFont(isAr ? "Cairo" : F.H, hs("bold"));
        d.setFontSize(labelSize);
        d.setTextColor(...tone);
        const labelX = isAr ? boxX + w - padX - 5.7 : boxX + padX + 5.7;
        d.text(isAr ? label : tracked(label.toUpperCase()), labelX, boxY + labelBase, {
          align: isAr ? "right" : "left",
        });
      }

      const endY = drawMarkdownBlocks(this, part.blocks, boxX + padX, boxY + headH, bodyMaxW, bodySize, density);
      this.y = Math.max(boxY + totalH, endY + sp(1.6, density));
    });

    return this.y + sp(1.5, density);
  }

  /**
   * The correct answer, as a rectangular verdict bar: a `success` soft tint
   * with a hairline of the same hue, a bold label in `success`, and a solid
   * chip carrying the check. Full-width and square-cornered, so it stacks
   * flush with the explanation callout below it and can never overrun
   * narrow two-column gutters. A filled block would shout louder than the
   * app ever does; the colour belongs in the icon and the label.
   */
  correctBadge(letter: string, optText: string, y: number, w: number, x: number): number {
    const d = this.doc;
    const density = this.L.density;
    const ts = this.L.typeScale;
    const h = 7.2 * ts;
    const size = 8.2 * ts;

    this.checkPage(h + sp(4, density));
    // checkPage may have flipped to the other column — the badge must draw
    // there, not at the caller's now-stale x.
    x = this.colX;
    const boxY = this.y;

    // The label's font must cover every script in it. In an Arabic UI the
    // head is Arabic even when the answer text is Latin, and Helvetica has
    // no Arabic glyphs — the prefix drew blank.
    const head = `${this.t("pdf.tpl.correctAnswer")} — ${letter}.`;
    const labelAr = hasArabic(head) || hasArabic(optText);
    d.setFont(labelAr ? "Cairo" : F.H, hs("bold"));
    d.setFontSize(size);

    const chipR = h * 0.34;
    const padLeft = 1.3;
    // Chip-to-text air: the dark chip and the bold label read as touching
    // below ~3mm. The bar is full-width, so this only ever adds whitespace.
    const inset = padLeft + chipR * 2 + 3.4;
    const labelMax = w - inset - 2.4;

    // The head (verdict + letter) is never truncated; tail words are shed
    // until the TRACKED string truly fits. Tracking inserts a real space
    // per glyph, so a character budget alone always overshoots and maxWidth
    // shears the label mid-word. Measuring the final string under the label
    // font (Arabic goes untracked to preserve cursive joining) keeps every
    // width honest.
    const tailWords = stripMd(optText).split(/\s+/).filter(Boolean);
    let kept = tailWords.length;
    const renderLabel = (n: number): string => {
      const tail = tailWords.slice(0, n).join(" ") + (n < tailWords.length ? "…" : "");
      const full = tail ? `${head}  ${tail}` : head;
      return labelAr ? full : tracked(full);
    };
    let labelTxt = renderLabel(kept);
    while (kept > 1 && d.getTextWidth(labelTxt) > labelMax) {
      kept -= 1;
      labelTxt = renderLabel(kept);
    }
    const boxW = w;

    d.setFillColor(...C.SUCCESS_SOFT);
    d.setDrawColor(...edge(C.SUCCESS, C.SUCCESS_SOFT));
    d.setLineWidth(0.3);
    d.roundedRect(x, boxY, boxW, h, 1.5, 1.5, "FD");

    const chipCx = labelAr ? x + boxW - padLeft - chipR : x + padLeft + chipR;
    d.setFillColor(...C.SUCCESS_DEEP);
    d.circle(chipCx, boxY + h / 2, chipR, "F");
    // The glyph must live INSIDE the chip: at 1.6x it overran the circle and
    // bled white onto the pill and the label's first letter.
    drawCheck(d, chipCx, boxY + h / 2, chipR * 0.95, C.WHITE);

    d.setTextColor(...C.SUCCESS);
    d.text(labelTxt, labelAr ? x + boxW - inset : x + inset, boxY + h / 2 + size * 0.3528 * 0.36, {
      align: labelAr ? "right" : "left",
      maxWidth: labelMax,
    });

    return boxY + h + sp(2, density);
  }

  // ── Cover page ──

  /**
   * Cover, composed the way the app composes a light page: a flat paper
   * ground (no gradient, no glow — print has no light to fall), the
   * original app logo at the top of the hierarchy, and the app's own
   * component shapes (an eyebrow label, an accent rule, stat tiles as
   * `OslerCard`s) carrying the identity. Ink, slate and muted text read
   * exactly like the screen the export came from, and the page stays
   * legible in grayscale.
   */
  /**
   * Count-aware noun for tile labels. English needs one/many; Arabic needs
   * one (1), dual (2), paucal (3–10) and plural (11+) — "12 أسئلة" is as
   * wrong as "1 Questions", so the 1/many shortcut cannot stand.
   */
  private countNoun(n: number, forms: { one: string; two: string; few: string; many: string }): string {
    if (this.lang !== "ar") return n === 1 ? forms.one : forms.many;
    if (n === 1) return forms.one;
    if (n === 2) return forms.two;
    return n <= 10 ? forms.few : forms.many;
  }

  drawCover(cfg: CoverConfig, totalQ: number, chCount: number): void {
    const d = this.doc;
    const { pw, ph } = this.L;
    const ts = this.L.typeScale;
    const isArDoc = hasArabic(cfg.title || "") || this.lang === "ar";

    // ── Ground: flat paper. The slim accent bar is the same chrome every
    // content page carries, so the cover still belongs to the document.
    d.setFillColor(...C.PAPER);
    d.rect(0, 0, pw, ph, "F");
    d.setFillColor(...this.T.accent);
    d.rect(0, 0, pw, 0.85, "F");

    // ── Measure, then place the block so it sits optically centred ──
    const eyebrow = tlabel((cfg.eyebrow ?? this.t("pdf.tpl.oslerReport")).toUpperCase());
    const eyebrowSize = 8 * ts;
    const logo = clamp(pw * 0.15, 24, 30);
    const title = normalizeText(cfg.title || this.t("pdf.tpl.report"));
    const titleSize = clamp(pw * 0.12, 22, 34);
    const titleSpace = isArDoc ? 0 : -titleSize * 0.02;
    d.setFont(isArDoc ? "Cairo" : F.H, hs("bold"));
    d.setFontSize(titleSize);
    const titleLines: string[] = d.splitTextToSize(title, pw * 0.74);

    const subSize = clamp(pw * 0.05, 10.5, 15);
    const subLines: string[] = cfg.subtitle
      ? (() => {
          const subAr = hasArabic(cfg.subtitle!);
          d.setFont(subAr ? "Cairo" : F.Bi, hs(subAr ? "normal" : "italic"));
          d.setFontSize(subSize);
          return d.splitTextToSize(normalizeText(cfg.subtitle!), pw * 0.6);
        })()
      : [];

    const metaBits = [cfg.author, cfg.date].filter(Boolean) as string[];
    const descSize = 8.8 * ts;
    const descAr = !!cfg.description && hasArabic(cfg.description);
    const descLead = descAr ? 1.35 : 1.4;
    const descLines: string[] = cfg.description
      ? (() => {
          // Split with the face it will be drawn in, or the wrap is measured
          // against the wrong glyph widths.
          d.setFont(descAr ? F.Ar : F.Hn, hs("normal"));
          d.setFontSize(descSize);
          return d.splitTextToSize(normalizeText(cfg.description!), pw * 0.6);
        })()
      : [];

    const tiles: Array<{ value: string; label: string }> = [];
    if (chCount > 0) {
      // The tile's noun is the cover's own: a plain booklet counts CHAPTERS,
      // the advanced booklet's top level is a SOURCE and overrides it.
      const unit = cfg.countUnit ?? {
        one: this.t("pdf.tpl.chapterSingular"),
        two: this.t("pdf.tpl.chapterDual"),
        few: this.t("pdf.tpl.chapters"),
        many: this.t("pdf.tpl.chapterMany"),
      };
      tiles.push({ value: String(chCount), label: tlabel(this.countNoun(chCount, unit).toUpperCase()) });
    }
    if (totalQ > 0) {
      tiles.push({ value: String(totalQ), label: tlabel(this.countNoun(totalQ, { one: this.t("pdf.tpl.questionSingular"), two: this.t("pdf.tpl.questionDual"), few: this.t("pdf.tpl.questionsPlural"), many: this.t("pdf.tpl.questionMany") }).toUpperCase()) });
    }
    const tileW = tiles.length ? Math.min(pw * 0.27, 54) : 0;
    const tileH = 21 * ts;
    const tileGap = 6;

    const features = (cfg.features ?? []).slice(0, 4);

    const gap = { eyebrow: 13, logo: 13, title: 5.5, rule: 9, sub: 7, meta: 9.5, tiles: 12, desc: 4, feat: 4 };
    const totalH =
      eyebrowSize * 0.3528 +
      gap.eyebrow +
      logo +
      gap.logo +
      titleLines.length * lh(titleSize, isArDoc ? 1.25 : 1.06) +
      gap.title +
      1.1 +
      gap.rule +
      (subLines.length ? subLines.length * lh(subSize, hasArabic(cfg.subtitle || "") ? 1.25 : 1.42) + gap.sub : 0) +
      (metaBits.length ? 8 * 0.3528 + gap.meta : 0) +
      (tiles.length ? tileH + gap.tiles : 0) +
      (descLines.length ? descLines.length * lh(descSize, descLead) + gap.desc : 0) +
      (features.length ? features.length * 6.8 + gap.feat : 0);

    let cy = Math.max(ph * 0.11, (ph - totalH) * 0.44);

    // Eyebrow.
    d.setFont(hasArabic(eyebrow) ? F.Ar : F.Hl, hs("normal"));
    d.setFontSize(eyebrowSize);
    d.setTextColor(...C.MUTED);
    d.text(eyebrow, pw / 2, cy, { align: "center" });
    cy += eyebrowSize * 0.3528 + gap.eyebrow;

    // Brand mark — the original app logo. When the preload didn't survive
    // (offline export, missing asset) the drawn pulse chip stands in, so
    // the cover never renders a hole.
    const logoTop = cy;
    const logoOk = cfg.logoDataUrl?.startsWith("data:image/")
      ? (() => {
          try {
            d.addImage(cfg.logoDataUrl!, "PNG", pw / 2 - logo / 2, logoTop, logo, logo);
            return true;
          } catch {
            return false;
          }
        })()
      : false;
    if (!logoOk) {
      d.setFillColor(...this.T.accentTint);
      d.setDrawColor(...edge(this.T.accent, this.T.accentTint));
      d.setLineWidth(0.4);
      d.roundedRect(pw / 2 - logo / 2, logoTop, logo, logo, logo * 0.3, logo * 0.3, "FD");
      drawPulseMark(d, pw / 2, logoTop + logo / 2, logo * 0.3, this.T.accent, this.T.accentDeep);
    }
    cy += logo + gap.logo;

    // Title, with real negative tracking (large text wants to tighten).
    d.setFont(isArDoc ? "Cairo" : F.H, hs("bold"));
    d.setFontSize(titleSize);
    d.setTextColor(...C.INK);
    d.text(titleLines, pw / 2, cy, { align: "center", lineHeightFactor: isArDoc ? 1.25 : 1.06, ...(titleSpace ? { charSpace: titleSpace } : {}) });
    cy += titleLines.length * lh(titleSize, isArDoc ? 1.25 : 1.06) + gap.title;

    // Accent rule.
    this.accentRule(cy, pw * 0.18, pw / 2 - pw * 0.09, this.T.accent, 1.1);
    cy += 1.1 + gap.rule;

    // Subtitle.
    if (subLines.length) {
      const subAr = hasArabic(cfg.subtitle!);
      d.setFont(subAr ? "Cairo" : F.Bi, hs(subAr ? "normal" : "italic"));
      d.setFontSize(subSize);
      d.setTextColor(...C.SLATE);
      d.text(subLines, pw / 2, cy, { align: "center", lineHeightFactor: subAr ? 1.25 : 1.42 });
      cy += subLines.length * lh(subSize, subAr ? 1.25 : 1.42) + gap.sub;
    }

    // Meta.
    if (metaBits.length) {
      const meta = metaBits.join("   ·   ");
      const metaAr = hasArabic(meta);
      d.setFont(metaAr ? F.Ar : F.Hl, hs("normal"));
      d.setFontSize(8 * ts);
      d.setTextColor(...C.MUTED);
      d.text(metaAr ? meta : tlabel(meta), pw / 2, cy, { align: "center" });
      cy += 8 * 0.3528 + gap.meta;
    }

    // Stat tiles — the app's StatTile on a light page: white card, hairline
    // border, ink value, muted label.
    if (tiles.length) {
      const rowW = tiles.length * tileW + (tiles.length - 1) * tileGap;
      let tx = pw / 2 - rowW / 2;
      for (const tile of tiles) {
        this.cardSurface(tx, cy, tileW, tileH, {
          fill: C.WHITE,
          border: C.RULE,
          radius: R.tile,
        });
        d.setFont(F.H, hs("bold"));
        d.setFontSize(19 * ts);
        d.setTextColor(...C.INK);
        d.text(tile.value, tx + tileW / 2, cy + tileH * 0.48, { align: "center" });
        d.setFont(hasArabic(tile.label) ? "Cairo" : F.H, hs("bold"));
        d.setFontSize(6.6 * ts);
        d.setTextColor(...C.MUTED);
        d.text(tile.label, tx + tileW / 2, cy + tileH - 5.4, { align: "center" });
        tx += tileW + tileGap;
      }
      cy += tileH + gap.tiles;
    }

    // Description.
    if (descLines.length) {
      d.setFont(descAr ? F.Ar : F.Hn, hs("normal"));
      d.setFontSize(descSize);
      d.setTextColor(...C.SLATE);
      d.text(descLines, pw / 2, cy, { align: "center", lineHeightFactor: descLead });
      cy += descLines.length * lh(descSize, descLead) + gap.desc;
    }

    // Feature checklist, as the app lists them — a check column and a line.
    // The text is anchored with jsPDF's own alignment rather than a measured
    // width: getTextWidth under-measures shaped Arabic, which slid the icon
    // into the first word. Aligned edges also make the checks a neat column.
    if (features.length) {
      const lead = pw / 2 - pw * 0.34;
      const trail = pw / 2 + pw * 0.34;
      for (const f of features) {
        const fAr = hasArabic(f);
        const ft = fAr ? normalizeText(f) : tlabel(f);
        d.setFont(fAr ? F.Ar : F.Hn, hs("normal"));
        d.setFontSize(8.6 * ts);
        d.setTextColor(...C.SLATE);
        if (fAr) {
          d.text(ft, trail, cy, { align: "right" });
          // 5.6, not 4.2: jsPDF's own metric is slightly optimistic about the
          // drawn width, so the longest line overshoots its anchor by a
          // millimetre or two and would otherwise graze the check.
          drawCheck(d, trail + 5.6, cy - 1.5, 3.2, this.T.accent);
        } else {
          d.text(ft, lead, cy, { align: "left" });
          drawCheck(d, lead - 6, cy - 1.5, 3.2, this.T.accent);
        }
        cy += 6.8;
      }
    }

    // The instance link, in a small box above the footer note. The booklet
    // was printed FROM an instance and the reader may want to open it —
    // so the box carries the URL and the URL is clickable.
    if (cfg.instanceUrl) {
      const boxW = Math.min(pw * 0.56, 100);
      const boxH = 9.2;
      const boxY = ph - 28;
      const bx = pw / 2 - boxW / 2;
      d.setFillColor(...this.T.accentTint);
      d.setDrawColor(...edge(this.T.accent, this.T.accentTint));
      d.setLineWidth(0.35);
      d.roundedRect(bx, boxY, boxW, boxH, 2.4, 2.4, "FD");

      // The scheme is noise in a printed box; the host is the address.
      const label = cfg.instanceUrl.replace(/^https?:\/\//, "").replace(/\/$/, "");
      d.setFont(F.Hn, hs("normal"));
      d.setFontSize(7.8 * ts);
      d.setTextColor(...C.SLATE);
      d.text(trunc(label, 52), pw / 2, boxY + boxH / 2 + 1.4, { align: "center" });
      d.link(bx, boxY, boxW, boxH, { url: cfg.instanceUrl });
    }

    // Footer note, whispered.
    // These are single-line, absolutely positioned — a pasted paragraph would
    // bleed off both page edges, so cap them like the instance-URL box.
    const foot = trunc(cfg.footerNote ?? this.t("pdf.tpl.preparedByOsler"), 80);
    const footAr = hasArabic(foot);
    d.setFont(footAr ? F.Ar : F.Hl, hs("normal"));
    d.setFontSize(7.4 * ts);
    d.setTextColor(...C.MUTED_SOFT);
    d.text(footAr ? normalizeText(foot) : tlabel(foot), pw / 2, ph - 14, { align: "center" });
    if (cfg.collaborationText) {
      const collab = trunc(cfg.collaborationText, 80);
      const collabAr = hasArabic(collab);
      d.setFont(collabAr ? F.Ar : F.Hl, hs("normal"));
      d.setFontSize(6.9 * ts);
      d.setTextColor(...C.MUTED);
      d.text(collabAr ? normalizeText(collab) : tlabel(collab), pw / 2, ph - 10, { align: "center" });
    }
  }

  // ── Table of contents ──

  /**
   * A contents row, shaped like the app's list rows: a numbered chip, the
   * medium-weight title, the item count on the trailing edge, and the
   * description indented to align with the title above it.
   */
  drawTocEntry(chNum: number, title: string, qCount: number, desc: string, targetPage: number): void {
    const d = this.doc;
    const density = this.L.density;
    const ts = this.L.typeScale;
    const fw = this.L.fw;
    const ms = this.L.ms;
    this.checkPage(sp(6, density) + (desc ? 8 : 0));

    const entryTop = this.y;
    const num = String(chNum).padStart(2, "0");
    const chipH = 6.6 * ts;
    const chipW = chipH + Math.max(0, num.length - 1) * chipH * 0.32;
    const cy = this.y + chipH / 2;
    const titleAr = hasArabic(title);

    this.numberChip(num, titleAr ? ms + fw - chipW : ms, cy, chipH, this.T.accent, this.T.accentTint);

    const titleSize = 10.6 * ts;
    d.setFont(titleAr ? "Cairo" : F.Hm, hs("normal"));
    d.setFontSize(titleSize);
    d.setTextColor(...C.INK);
    const titleX = titleAr ? ms + fw - chipW - 3.2 : ms + chipW + 3.2;
    d.text(trunc(title, 58), titleX, cy + titleSize * 0.3528 * 0.36, { align: titleAr ? "right" : "left" });

    d.setFont(F.Hn, hs("normal"));
    d.setFontSize(7.6 * ts);
    d.setTextColor(...C.MUTED);
    const qLabel = `${qCount} ${this.t("pdf.tpl.q")}`;
    if (hasArabic(qLabel)) d.setFont("Cairo", hs("normal"));
    d.text(qLabel, titleAr ? ms : ms + fw, cy + 7.6 * ts * 0.3528 * 0.36, { align: titleAr ? "left" : "right" });

    const linkH = desc ? 15 : 10;
    d.link(ms, entryTop - 5, fw, linkH, { pageNumber: targetPage });
    this.y += chipH + sp(1.2, density);

    if (desc) {
      const descAr = hasArabic(desc);
      const descSize = 8.4 * ts;
      d.setFont(descAr ? "Cairo" : F.Bi, hs(descAr ? "normal" : "italic"));
      d.setFontSize(descSize);
      d.setTextColor(...C.MUTED);
      const indent = chipW + 3.2;
      const lines: string[] = d.splitTextToSize(stripMd(desc), fw - indent);
      if (descAr) d.text(lines, ms + fw - indent, this.y, { align: "right" });
      else d.text(lines, ms + indent, this.y);
      this.y += lines.length * lh(descSize, descAr ? 1.3 : 1.45) + sp(1, density);
    }

    this.y = this.hRule(this.y, fw, 0.25);
    this.y += sp(0.5, density);
  }

  /**
   * A second-level contents row — a chapter nested under its part.
   *
   * The part row is a numbered chip with a heavy title; the chapter row is
   * deliberately quieter: an indent, a hairline dot, and the title in the
   * medium weight, so the two levels never compete for attention.
   */
  drawTocSubEntry(title: string, qCount: number, targetPage: number): void {
    const d = this.doc;
    const density = this.L.density;
    const ts = this.L.typeScale;
    const fw = this.L.fw;
    const ms = this.L.ms;
    this.checkPage(sp(5, density));

    const indent = 9;
    const entryTop = this.y;
    const titleAr = hasArabic(title);
    const titleSize = 9.2 * ts;

    // Hairline dot — the level marker, no chip.
    d.setFillColor(...C.RULE_SOFT);
    d.circle(ms + indent - 3.2, this.y - 1.2, 0.7, "F");

    d.setFont(titleAr ? "Cairo" : F.Hm, hs("normal"));
    d.setFontSize(titleSize);
    d.setTextColor(...C.SLATE);
    const titleX = titleAr ? ms + fw : ms + indent;
    d.text(trunc(title, 64), titleX, this.y, { align: titleAr ? "right" : "left" });

    // The question count sits on the trailing edge, on the same baseline.
    d.setFont(F.Hn, hs("normal"));
    d.setFontSize(7.2 * ts);
    d.setTextColor(...C.MUTED);
    const qLabel = `${qCount} ${this.t("pdf.tpl.q")}`;
    d.text(qLabel, titleAr ? ms : ms + fw, this.y, { align: titleAr ? "left" : "right" });

    // The link covers the row's text area, not the whole frame width — a
    // full-width click target would swallow the part row's own link.
    d.link(ms + indent, entryTop - 3.4, fw - indent, 8, { pageNumber: targetPage });
    this.y += sp(2.6, density);
  }

  // ── Chapter header ──

  /**
   * Chapter opener. A single-chapter document gets a title page — the title,
   * a centred accent rule, the description. A multi-chapter document gets the
   * app's numbered section heading above the title, so the chapter is
   * addressable the same way a section is on screen.
   */
  drawChapterHeader(
    chNum: number,
    title: string,
    desc: string,
    isSingle: boolean,
    opts?: { label?: string },
  ): void {
    const d = this.doc;
    const fw = this.L.fw;
    const ms = this.L.ms;
    const density = this.L.density;
    const ts = this.L.typeScale;
    this.chapterPages[chNum] = this.page;

    if (isSingle) {
      this.checkPage(30);
      if (title) {
        const titleAr = hasArabic(title);
        const size = 20 * ts;
        d.setFont(titleAr ? "Cairo" : F.H, hs("bold"));
        d.setFontSize(size);
        d.setTextColor(...C.INK);
        const lines: string[] = d.splitTextToSize(title, fw);
        // Both scripts center — a lone chapter opener reads as a title page.
        d.text(lines, ms + fw / 2, this.y, {
          align: "center",
          lineHeightFactor: titleAr ? 1.25 : 1.1,
          ...(titleAr ? {} : { charSpace: -size * 0.02 }),
        });
        this.y += lines.length * lh(size, titleAr ? 1.25 : 1.1) + sp(1.5, density);
      }
      if (desc) {
        const descAr = hasArabic(desc);
        d.setFont(descAr ? "Cairo" : F.Bi, hs(descAr ? "normal" : "italic"));
        d.setFontSize(9.5 * ts);
        d.setTextColor(...C.MUTED);
        const lines: string[] = d.splitTextToSize(stripMd(desc), fw - 10);
        d.text(lines, ms + fw / 2, this.y, { align: "center" });
        this.y += lines.length * lh(9.5 * ts) + sp(2.5, density);
      }
      this.accentRule(this.y, fw * 0.22, ms + fw * 0.39, this.T.accent, 1.0);
      this.y += 1.0 + sp(1.5, density);
    } else {
      this.checkPage(34);
      // The section label is the document's own word for this level: a
      // single-chapter booklet calls it a CHAPTER, the advanced booklet's
      // top level is a SOURCE.
      const sectionLabel = opts?.label ?? this.t("pdf.tpl.chapter");
      this.y = this.headingRow(sectionLabel, String(chNum).padStart(2, "0"), ms, this.y, fw, this.T.accent, this.T.accentTint, false);
      // The heading returns a top, not a baseline: place the title's em-box
      // there so its ascenders clear the chip instead of rising into it.
      this.y = this.baseAt(this.y, 16 * ts);

      const titleAr = hasArabic(title);
      const size = 16 * ts;
      d.setFont(titleAr ? "Cairo" : F.H, hs("bold"));
      d.setFontSize(size);
      d.setTextColor(...C.INK);
      if (titleAr) {
        const lines: string[] = d.splitTextToSize(title, fw);
        d.text(lines, ms + fw, this.y, { align: "right", lineHeightFactor: 1.3 });
        this.y += lines.length * lh(size, 1.3);
      } else {
        d.text(title, ms, this.y, { charSpace: -size * 0.02 });
        this.y += lh(size, 1.15);
      }
      this.y += sp(1.5, density);

      if (desc) {
        const descAr = hasArabic(desc);
        d.setFont(descAr ? "Cairo" : F.Bi, hs(descAr ? "normal" : "italic"));
        d.setFontSize(8.6 * ts);
        d.setTextColor(...C.MUTED);
        const lines: string[] = d.splitTextToSize(stripMd(desc), fw - 10);
        if (descAr) d.text(lines, ms + fw - 5, this.y, { align: "right" });
        else d.text(lines, ms, this.y);
        this.y += lines.length * lh(8.6 * ts, descAr ? 1.3 : 1.45) + sp(2, density);
      }
      this.accentRule(this.y, fw, ms, this.T.accent, 1.2);
      this.y += 1.2 + sp(2.5, density);
    }
  }

  /**
   * The chapter title shown beneath a part opener.
   *
   * A part with several chapters opens with the part's title (the numbered
   * section heading), and each chapter inside it needs its own name — but a
   * full chapter opener page per chapter would triple the page count for a
   * two-chapter pack. This is the in-flow variant: a smaller title with a
   * rule, drawn where the questions begin.
   */
  drawChapterSubHeader(
    title: string,
    desc: string,
    opts?: { num?: number; label?: string },
  ): void {
    const d = this.doc;
    const fw = this.L.fw;
    const ms = this.L.ms;
    const density = this.L.density;
    const ts = this.L.typeScale;

    this.checkPage(26);
    this.y += sp(1.5, density);

    // The section label ("CHAPTER 01") sits above the title, in the muted
    // tracked caps the heading row uses — quieter than the full heading,
    // because the part's own heading already dominates this block.
    //
    // The label gets a FULL line box. Advancing by less than its own line
    // height put the title's cap height inside the label's body, and the
    // two read as one collided line.
    if (opts?.num != null) {
      const label = opts.label ?? this.t("pdf.tpl.chapter");
      const num = String(opts.num).padStart(2, "0");
      const isAr = hasArabic(label);
      const labelSize = 7.2 * ts;
      d.setFont(isAr ? "Cairo" : F.H, hs("bold"));
      d.setFontSize(labelSize);
      d.setTextColor(...C.MUTED);
      const text = isAr ? `${label} ${num}` : tracked(`${label} ${num}`);
      d.text(text, ms, this.y);
      this.y += lh(labelSize, 1.5) + sp(0.4, density);
    }

    const titleAr = hasArabic(title);
    const size = 12.5 * ts;
    d.setFont(titleAr ? "Cairo" : F.H, hs("bold"));
    d.setFontSize(size);
    d.setTextColor(...C.INK);
    if (titleAr) {
      const lines = d.splitTextToSize(title, fw);
      d.text(lines, ms + fw, this.y, { align: "right", lineHeightFactor: 1.3 });
      this.y += lines.length * lh(size, 1.3);
    } else {
      d.text(title, ms, this.y, { charSpace: -size * 0.02 });
      this.y += lh(size, 1.15);
    }
    this.y += sp(0.8, density);

    if (desc) {
      const descAr = hasArabic(desc);
      d.setFont(descAr ? "Cairo" : F.Bi, hs(descAr ? "normal" : "italic"));
      d.setFontSize(8.6 * ts);
      d.setTextColor(...C.MUTED);
      const lines = d.splitTextToSize(stripMd(desc), fw - 10);
      if (descAr) d.text(lines, ms + fw - 5, this.y, { align: "right" });
      else d.text(lines, ms, this.y);
      this.y += lines.length * lh(8.6 * ts, descAr ? 1.3 : 1.45) + sp(1.2, density);
    }

    // The rule closes the block. The question that follows starts with its
    // own number chip, so the gap after the rule has to clear the chip's
    // height — a smaller advance put the chip on the rule.
    const ruleY = this.y + sp(0.6, density);
    this.accentRule(ruleY, fw * 0.35, ms, this.T.accent, 1.0);
    this.y = ruleY + 1.0 + sp(2.2, density);
  }

  // ── Question rendering ──

  estimateQuestionH(q: FullQuestion, opts: QuestionDrawOpts): number {
    const d = this.doc;
    const density = this.L.density;
    const ts = this.L.typeScale;
    const cw = opts.twoCol ? this.L.cw : this.L.fw;
    const am = opts.answersMode ?? "inline";
    const style = opts.styleMode ?? "standard";
    const showExpl = opts.showExplanations ?? true;
    const written = q.isWritten ?? false;

    const saveFont = d.getFont();
    const saveSize = d.getFontSize();

    let h = 0;

    // ── Header row ──
    if (style === "mcqnotes") {
      h += sp(1.5, density);
    } else {
      // headingRowH() is the exact height headingRow() consumes; the extra
      // 0.6mm is the same slack the previous fixed estimate carried.
      h += this.headingRowH() + 0.6;
    }

    // ── Figures ──
    // The figures sit above the stem, so their height is reserved BEFORE
    // the stem is measured. The box is computed through the same helper
    // the draw uses — a disagreement here is how a page overruns its
    // footer.
    for (const img of q.images ?? []) {
      const box = imageBox(img, cw - 2, this.L.ph * 0.42);
      if (!box.w || !box.h) continue;
      h += box.h + sp(1.6, density);
      if (img.alt) {
        const altAr = hasArabic(img.alt);
        d.setFont(altAr ? "Cairo" : F.Bi, hs(altAr ? "normal" : "italic"));
        d.setFontSize(7.6 * ts);
        const lines = d.splitTextToSize(normalizeText(stripMd(img.alt)), cw - 12).length;
        h += lines * lh(7.6 * ts, altAr ? 1.3 : 1.35) + sp(0.5, density);
      }
    }

    // ── Stem ──
    if (q.stem) {
      const sSize = style === "mcqnotes" ? 8.4 : 9.5;
      const raw = stripMd(q.stem);
      const isAr = hasArabic(raw);
      d.setFont(isAr ? "Cairo" : F[style === "mcqnotes" ? "Hm" : "B"], hs("normal"));
      d.setFontSize(sSize * ts);
      const stemLines = d.splitTextToSize(normalizeText(raw), cw - 2).length;
      h += stemLines * lh(sSize * ts, isAr ? 1.3 : 1.45) + sp(1.5, density);
    }

    // ── Choices ──
    if (!written && q.choices.length > 0) {
      for (const c of q.choices) {
        const raw = stripMd(c);
        const isAr = hasArabic(raw);
        d.setFont(isAr ? "Cairo" : F.B, hs("normal"));
        d.setFontSize(8.6 * ts);
        const cl = d.splitTextToSize(normalizeText(raw), cw - (isAr ? 13 : 15)).length;
        h += cl * lh(8.6 * ts, isAr ? 1.3 : 1.45) + sp(0.4, density);
      }
    }

    // ── Inline answer + explanation ──
    if ((am === "inline" || am === "bottom") && !written) {
      // Mirrors drawQuestion: no answer badge when an explanation follows.
      if (showExpl && !q.explanation && q.correct >= 0 && q.correct < q.choices.length) {
        h += sp(0.5, density) + sp(4.5, density) + sp(2, density);
      }
      if (showExpl && q.explanation) {
        h += sp(0.5, density);
        const pad = sp(3, density);
        const xRaw = stripMd(q.explanation);
        const xAr = hasArabic(xRaw);
        d.setFont(xAr ? "Cairo" : F.Bi, hs(xAr ? "normal" : "italic"));
        d.setFontSize(8.6 * ts);
        const bl = d.splitTextToSize(normalizeText(xRaw), cw - pad * 2).length;
        h += sp(4, density) + bl * lh(8.6 * ts, xAr ? 1.3 : 1.45) + sp(1.5, density) + sp(1.5, density);
      }
    }

    if (written && q.modelAnswer) {
      // Measured by the same markdown walk the draw uses: a markdown answer
      // wraps to more lines than its flattened text, so a stale estimate here
      // pushed the box into the footer.
      h += sp(0.5, density) + this.markdownBoxHeight(q.modelAnswer, cw);
    }

    // "See Answer Key" pointer line + trailing hairline — previously
    // omitted, which made checkPage break columns a few mm too early.
    if ((am === "endchapter" || am === "endbook") && !written) {
      h += sp(1.5, density) + 3;
    }
    h += sp(0.75, density);

    d.setFont(saveFont.fontName, saveFont.fontStyle);
    d.setFontSize(saveSize);
    return h;
  }

  /**
   * The box a question's figures occupy, in millimetres.
   *
   * The estimate and the draw MUST agree on this box or the page
   * overflows its footer — so both go through this one function.
   */
  private imageBoxFor(q: FullQuestion, cw: number): { w: number; h: number }[] {
    if (!q.images?.length) return [];
    const maxW = cw - 2;
    const maxH = this.L.ph * 0.42;
    return q.images.map((img) => imageBox(img, maxW, maxH)).filter((b) => b.w > 0 && b.h > 0);
  }

  /**
   * Draw a question's figures above the stem.
   *
   * A clinical figure is part of the question — an ECG trace without it
   * asks the reader to guess what they would have seen. Each figure is
   * framed in a hairline (print has no drop shadow) with its caption
   * beneath, in the muted italic the article body uses for captions.
   */
  private drawQuestionImages(q: FullQuestion, cw: number): void {
    if (!q.images?.length) return;
    const d = this.doc;
    const density = this.L.density;
    const ts = this.L.typeScale;

    q.images.forEach((img, i) => {
      const box = imageBox(img, cw - 2, this.L.ph * 0.42);
      if (!box.w || !box.h) return;
      this.checkPage(box.h + 8);
      // checkPage may have flipped to the other column — draw where the
      // content actually is now.
      const x = this.colX + (cw - box.w) / 2;
      const y = this.y;

      d.setFillColor(255, 255, 255);
      d.setDrawColor(...C.RULE);
      d.setLineWidth(0.3);
      d.rect(x, y, box.w, box.h, "FD");
      try {
        d.addImage(img.data, "PNG", x + 0.3, y + 0.3, box.w - 0.6, box.h - 0.6);
      } catch {
        // An undecodable raster leaves an empty frame rather than breaking
        // the page.
      }
      this.y += box.h;

      if (img.alt) {
        const altAr = hasArabic(img.alt);
        d.setFont(altAr ? "Cairo" : F.Bi, hs(altAr ? "normal" : "italic"));
        d.setFontSize(7.6 * ts);
        d.setTextColor(...C.MUTED);
        const lines = d.splitTextToSize(normalizeText(stripMd(img.alt)), cw - 12);
        if (altAr) d.text(lines, x + box.w, this.y + 2, { align: "right" });
        else d.text(lines, x, this.y + 2);
        this.y += lines.length * lh(7.6 * ts, altAr ? 1.3 : 1.35) + sp(0.5, density);
      }
      this.y += sp(i === q.images!.length - 1 ? 1.6 : 0.8, density);
    });
  }

  drawQuestion(q: FullQuestion, qNum: number, opts: QuestionDrawOpts): void {
    const d = this.doc;
    const density = this.L.density;
    const answersMode = opts.answersMode ?? "inline";
    const showExpl = opts.showExplanations ?? true;
    const style = opts.styleMode ?? "standard";
    const isWritten = q.isWritten ?? false;

    this.checkPage(this.estimateQuestionH(q, opts) + 8);
    // A stem can paginate mid-draw; the on-page key must follow the page the
    // stem STARTED on, not wherever the last option happened to land.
    const stemPage = this.page;
    // Derive column state AFTER checkPage — it may have switched columns
    let cw = opts.twoCol ? this.L.cw : this.L.fw;
    let x = this.colX;

    // ── Header row ──
    if (style === "mcqnotes") {
      d.setFont(F.Hm, hs("normal"));
      d.setFontSize(7 * this.L.typeScale);
      d.setTextColor(...C.MUTED);
      const qLabel = `${this.t("pdf.tpl.q")}${qNum}`;
      const mcqAr = hasArabic(qLabel);
      if (mcqAr) {
        d.setFont("Cairo", hs("normal"));
        d.text(qLabel, x + cw, this.y, { align: "right" });
      } else {
        d.text(qLabel, x, this.y);
      }
      this.y += sp(1.5, density);
    } else {
      const rowTop = this.y;
      this.y = this.headingRow(this.t("pdf.tpl.question"), String(qNum), x, this.y, cw, this.T.accent, this.T.accentTint);
      // The heading returns a top, not a baseline: the stem's em-box goes
      // there so its ascenders clear the rule instead of rising into it.
      this.y = this.baseAt(this.y, 9.5);
      // Session verdict pill: when the question was revealed (results export),
      // stamp the outcome at the row's free end so a skim down the page reads
      // as a column of green/red. It lives inside the heading band the
      // estimate already reserves, so pagination is unaffected.
      if (opts.revealed && q.correct >= 0 && !isWritten) {
        const answered = opts.userAnswer !== undefined && opts.userAnswer >= 0;
        const ok = answered && opts.userAnswer === q.correct;
        const tone: RGB = !answered ? C.MUTED : ok ? C.SUCCESS : C.DANGER;
        const tint: RGB = !answered ? C.RULE_SOFT : ok ? C.SUCCESS_SOFT : C.DANGER_SOFT;
        const word = !answered ? this.t("pdf.tpl.unanswered") : ok ? this.t("pdf.tpl.correct") : this.t("pdf.tpl.incorrect");
        const pillCy = rowTop + (5.2 * this.L.typeScale) / 2;
        if (this.lang === "ar") this.badge(word, x, pillCy, tone, tint, 7.2);
        else this.badge(word, x, pillCy, tone, tint, 7.2, x + cw);
      }
    }

    // ── Figures ──
    this.drawQuestionImages(q, cw);

    // ── Stem ──
    if (q.stem) {
      const stemFont: "B" | "Hm" = style === "mcqnotes" ? "Hm" : "B";
      const stemSize = style === "mcqnotes" ? 8.4 : 9.5;
      this.y = this.text(q.stem, x, this.y, {
        font: stemFont,
        size: stemSize,
        color: C.CHARCOAL,
        maxW: cw - 2,
        paginate: true,
      });
      this.y += sp(1.5, density);
    }

    // ── Options ──
    if (!isWritten && q.choices.length > 0) {
      const showInline = answersMode === "inline" || answersMode === "bottom";
      const revealedQ = opts.revealed ?? false;
      for (let i = 0; i < q.choices.length; i++) {
        // The stem may have paginated across a column/page break — re-derive
        // the drawing column before every choice.
        cw = opts.twoCol ? this.L.cw : this.L.fw;
        x = this.colX;
        const letter = choiceLetter(i, this.lang);
        const isCorrect = i === q.correct;
        // Tutor-style marking: correct choice always emerald; in session
        // reports a wrong pick is additionally crossed out in crimson.
        const markCorrect = isCorrect && (showInline || revealedQ);
        const markWrong = revealedQ && opts.userAnswer === i && !isCorrect;
        const highlight = markCorrect || markWrong;
        const markColor: RGB = markWrong ? C.DANGER : C.SUCCESS_DEEP;
        const choiceText = q.choices[i];
        const isChoiceArabic = hasArabic(stripMd(choiceText));

        // The letter marker is the app's chip: a tinted rounded square, so the
        // options read as a list of selectable rows rather than a column of
        // floating letters. Geometry (the 13mm marker zone) is unchanged, so
        // the pagination estimate still measures this row correctly.
        const ts2 = this.L.typeScale;
        const chipH = 4.8 * ts2;
        const chipCy = this.y - 1.35;
        const chipFill = highlight ? (markWrong ? C.DANGER_SOFT : C.SUCCESS_SOFT) : C.RULE_SOFT;
        const chipX = isChoiceArabic ? x + cw - chipH : x;
        d.setFillColor(...chipFill);
        d.roundedRect(chipX, chipCy - chipH / 2, chipH, chipH, 1.4, 1.4, "F");
        // The letter may be Arabic (an Arabic document labels its options in
        // the abjad order) — Helvetica has no Arabic glyphs and would draw it
        // blank, exactly as the verdict bar did before.
        d.setFont(hasArabic(letter) ? F.Ar : F.H, hs("bold"));
        d.setFontSize(8.4 * ts2);
        d.setTextColor(...(highlight ? markColor : C.PRIMARY));
        d.text(letter, chipX + chipH / 2, chipCy + 8.4 * ts2 * 0.3528 * 0.34, { align: "center" });
        const markCx = isChoiceArabic ? x + cw - 8.9 : x + 8.9;
        if (markCorrect) drawCheck(d, markCx, chipCy, 2.6, C.SUCCESS_DEEP);
        else if (markWrong) drawCross(d, markCx, chipCy, 2.6, C.DANGER);

        this.y = isChoiceArabic
          ? this.text(choiceText, x, this.y, {
              font: "B", size: 8.6,
              color: (highlight ? markColor : C.SLATE),
              // Mirrors the LTR letter column: text right edge lands beside
              // the check/letter zone instead of 15mm short of it.
              maxW: cw - 13,
              align: "right",
              paginate: true,
            })
          : this.text(choiceText, x + 13, this.y, {
              font: highlight ? "Bb" : "B",
              size: 8.6,
              color: (highlight ? markColor : C.SLATE),
              maxW: cw - 15,
              paginate: true,
            });
        this.y += sp(0.4, density);
      }
    }

    // ── Inline answer + explanation ──
    if ((answersMode === "inline" || answersMode === "bottom") && !isWritten) {
      // Inline mode already ticks the correct choice in green, so the badge
      // would only say it a second time whenever an explanation follows. Keep
      // it when there is no explanation — there it is the only statement of
      // the answer.
      const badge = showExpl && !q.explanation && q.correct >= 0 && q.correct < q.choices.length;
      if (badge) {
        this.y += sp(0.5, density);
        cw = opts.twoCol ? this.L.cw : this.L.fw; x = this.colX;
        this.y = this.correctBadge(choiceLetter(q.correct, this.lang), q.choices[q.correct], this.y, cw, x);
      }
      if (showExpl && q.explanation) {
        this.y += sp(0.5, density);
        cw = opts.twoCol ? this.L.cw : this.L.fw; x = this.colX;
        this.y = this.calloutBox(this.t("pdf.tpl.explanation"), q.explanation, this.y, cw, x, C.SUCCESS_SOFT, C.SUCCESS, "check");
      }
    }

    if (isWritten && q.modelAnswer) {
      this.y += sp(0.5, density);
      cw = opts.twoCol ? this.L.cw : this.L.fw; x = this.colX;
      this.y = this.markdownBox(this.t("pdf.tpl.modelAnswer"), q.modelAnswer, this.y, cw, x, C.PRIMARY_SOFT, C.PRIMARY, "info");
    }

    if ((answersMode === "endchapter" || answersMode === "endbook") && !isWritten) {
      // Choices may have paginated across a column break — re-derive here so
      // both the link rect and the text land in the active column.
      cw = opts.twoCol ? this.L.cw : this.L.fw;
      x = this.colX;
      const seeAnswerText = this.t("pdf.tpl.seeAnswerKey");
      const arrow = this.lang === "ar" ? " ←" : " ->";
      const fullText = seeAnswerText + arrow;
      const seeAnswerAr = hasArabic(seeAnswerText);
      d.setFont(seeAnswerAr ? "Cairo" : F.Hn, hs("normal"));
      d.setFontSize(7 * this.L.typeScale);
      d.setTextColor(...C.PRIMARY);
      const textW = d.getTextWidth(fullText);
      // Record the position of this "See Answer Key" text plus its question
      // number, so a hyperlink to THAT question's answer block can be added
      // once its page is known. The text is right-aligned at (x + cw), so
      // the clickable rect spans from (x + cw - textW) to (x + cw).
      this.pendingAnswerKeyLinks.push({
        page: this.page,
        x: x + cw - textW - 1,
        y: this.y - 3.5,
        w: textW + 2,
        h: 5,
        chapterIdx: opts.chapterIdx ?? -1,
        // The link is keyed by the question's LINK key, not its printed
        // number: when the numbering restarts per source, two questions
        // can carry the same number and the keys must stay distinct.
        qNum: opts.linkKey ?? qNum,
      });
      d.text(fullText, x + cw, this.y, { align: "right" });
      this.y += sp(1.5, density);
    }

    this.y = this.hRule(this.y, cw, 0.25, C.RULE, x);
    this.y += sp(0.75, density);

    if (answersMode === "bottom" && !isWritten && q.correct >= 0 && q.correct < q.choices.length) {
      // Print the NUMBER THE STUDENT SEES. linkKey is a document-wide anchor
      // for "See Answer Key" links and does not match perSource printing.
      const list = this.pageAnswers.get(stemPage) ?? [];
      list.push({ num: qNum, letter: choiceLetter(q.correct, this.lang) });
      this.pageAnswers.set(stemPage, list);
    }
  }

  /** One slim answer row per page, just above the footer rule: "12 A  13 C …".
   *  Unlike an end-of-book key, the answer to a question is always on the page
   *  where its stem was printed — no page flipping while marking. */
  private drawPageAnswerStrip(page: number): void {
    const answers = this.pageAnswers.get(page);
    if (!answers?.length) return;
    const d = this.doc;
    const { pw, ph, fh, mb, ms, fw, typeScale } = this.L;
    const rtl = this.lang === "ar";
    // Sit just below the content bottom margin (mb) and above the footer rule.
    const y = ph - fh - 1.2;
    const size = 6.6 * typeScale;
    const gap = 3.2 * typeScale;

    const label = this.t("pdf.tpl.answerKeyShort");
    const arabic = hasArabic(label);
    // Cairo's Arabic subset is registered, but Helvetica has no Arabic glyphs.
    const font = arabic ? F.Ar : F.H;
    const fontStyle = arabic ? hs("normal") : hs("bold");
    const display = (s: string) => (arabic ? normalizeText(s) : s);
    d.setFont(font, fontStyle);
    d.setFontSize(size);
    const labelW = d.getTextWidth(display(label)) + gap;
    const avail = fw - labelW - 2;

    let chips = answers.map((a) => display(`${a.num} ${a.letter}`));
    let widths = chips.map((chip) => d.getTextWidth(chip) + gap * 1.6);
    let total = widths.reduce((sum, w) => sum + w, 0);
    // A dense page can hold more chips than fit on one line — show as many
    // as fit and summarise the rest instead of running off the paper.
    if (total > avail) {
      let shown = 0;
      let used = 0;
      while (shown < chips.length) {
        // Reserve the "+N" summary whenever accepting this chip would leave
        // answers out — otherwise the last chip fits but the summary chip
        // is appended past the pill's width.
        const remainingAfter = answers.length - shown - 1;
        const more = remainingAfter > 0
          ? d.getTextWidth(`+${remainingAfter}`) + gap * 1.6
          : 0;
        if (used + widths[shown] + more > avail) break;
        used += widths[shown];
        shown++;
      }
      const rest = answers.length - shown;
      chips = chips.slice(0, shown);
      if (rest > 0) chips.push(`+${rest}`);
      widths = chips.map((chip) => d.getTextWidth(chip) + gap * 1.6);
      total = widths.reduce((sum, w) => sum + w, 0);
    }

    const boxW = Math.min(fw, labelW + total + 2);
    const boxX = rtl ? pw - ms - boxW : ms;
    // Keep the whole pill inside the [ph-mb, ph-fh] gap — on A5 portrait
    // that gap is only ~3.5mm, tighter than the default pill height.
    const h = Math.min(4.6, fh - 0.8, Math.max(2.6, mb - fh - 0.4));
    d.setFillColor(...C.PRIMARY_SOFT);
    d.setDrawColor(...C.RULE_SOFT);
    d.setLineWidth(0.2);
    d.roundedRect(boxX, y - h + 0.8, boxW, h, h / 2, h / 2, "FD");

    d.setFont(font, fontStyle);
    d.setTextColor(...C.PRIMARY);
    d.text(display(label), rtl ? pw - ms - 1 : ms + 1, y, { align: rtl ? "right" : "left" });

    let x = rtl ? pw - ms - labelW : ms + labelW;
    for (let i = 0; i < chips.length; i++) {
      d.setFont(font, fontStyle);
      d.setTextColor(...C.INK);
      const chipX = rtl ? x - widths[i] + gap * 0.8 : x + gap * 0.8;
      d.text(chips[i], chipX, y);
      x += rtl ? -widths[i] : widths[i];
    }
  }

  // ── Answer key ──

  /**
   * Resolve all pending "See Answer Key" links for the given chapter
   * (or all chapters if chapterIdx is -1) to point at the current page.
   * Must be called AFTER the answer key banner has been drawn on the
   * target page, so that `this.page` is the answer key's page number.
   */
  resolveAnswerKeyLinks(chapterIdx: number): void {
    const fallbackPage = this.page;
    const d = this.doc;
    for (const link of this.pendingAnswerKeyLinks) {
      if (chapterIdx === -1 || link.chapterIdx === chapterIdx) {
        // Each question jumps straight to ITS answer block — the recorded
        // XYZ anchor lands the view at the block itself, not the page top.
        const target = this.answerPages[link.qNum];
        d.setPage(link.page);
        d.link(
          link.x,
          link.y,
          link.w,
          link.h,
          target
            ? { pageNumber: target.page, top: target.top, magFactor: "XYZ" }
            : { pageNumber: fallbackPage },
        );
        d.setPage(fallbackPage);
      }
    }
    // Remove resolved links
    this.pendingAnswerKeyLinks = this.pendingAnswerKeyLinks.filter(
      (l) => !(chapterIdx === -1 || l.chapterIdx === chapterIdx),
    );
  }

  /**
   * The answer-key opener: the one deliberately FILLED surface in a booklet
   * (a filled fill is right for a single call to attention), in the site's
   * own `success` hue, with a white icon chip and the title in white caps.
   */
  drawAnswerKeyBanner(title: string): void {
    const d = this.doc;
    const density = this.L.density;
    const fw = this.L.fw;
    const ms = this.L.ms;
    const ts = this.L.typeScale;
    const bannerH = sp(9.5, density);
    this.checkPage(bannerH + sp(3, density));

    const titleAr = hasArabic(title);
    const y = this.y;

    this.cardSurface(ms, y, fw, bannerH, { fill: C.SUCCESS_DEEP, border: C.SUCCESS_DEEP, radius: R.tile, shadow: false });

    // White icon chip on the reading-start edge, the colour carried at full
    // strength the way the app's badges carry it.
    const chipCx = titleAr ? ms + fw - 7.2 : ms + 7.2;
    d.setFillColor(...C.WHITE);
    d.circle(chipCx, y + bannerH / 2, 3.1, "F");
    drawCheck(d, chipCx, y + bannerH / 2, 4.6, C.SUCCESS_DEEP);

    const size = 10.5 * ts;
    d.setFont(titleAr ? "Cairo" : F.H, hs("bold"));
    d.setFontSize(size);
    d.setTextColor(...C.WHITE);
    const textX = titleAr ? ms + fw - 12.6 : ms + 12.6;
    d.text(titleAr ? title : tracked(title), textX, y + bannerH / 2 + size * 0.3528 * 0.36, {
      align: titleAr ? "right" : "left",
    });

    this.y += bannerH + sp(2.5, density);
    this.colTopY = this.y;
  }

  drawAnswerBlock(q: FullQuestion, qNum: number, showExpl: boolean, key?: number): void {
    const d = this.doc;
    const density = this.L.density;

    this.checkPage(sp(11, density));
    // Must read column state AFTER checkPage — it may have switched columns
    let cw = this.twoColEnabled ? this.L.cw : this.L.fw;
    let x = this.colX;

    // Remember where THIS question's answer landed (page + vertical anchor)
    // so its "See Answer Key" link can jump to the block itself. A little
    // headroom above the header line keeps the label in view.
    //
    // The key is the question's LINK key, not its printed number: a booklet
    // that numbers per source prints "1" twice, and the second "1" would
    // otherwise overwrite the first one's anchor.
    this.answerPages[key ?? qNum] = { page: this.page, top: Math.max(this.L.mt - 4, this.y - 8) };

    this.y = this.headingRow(this.t("pdf.tpl.answers"), String(qNum), x, this.y, cw, C.SUCCESS_DEEP, C.SUCCESS_SOFT);
    this.y = this.baseAt(this.y, 8);

    this.y = this.text(`"${trunc(stripMd(q.stem), 110)}"`, x, this.y, {
      font: "Bi",
      size: 8,
      color: C.MUTED,
      maxW: cw,
      paginate: true,
    });
    this.y += sp(1.5, density);

    if (q.correct >= 0 && q.correct < q.choices.length) {
      cw = this.twoColEnabled ? this.L.cw : this.L.fw;
      x = this.colX;
      this.y = this.correctBadge(choiceLetter(q.correct, this.lang), q.choices[q.correct], this.y, cw, x);
    }

    if (q.explanation && showExpl) {
      cw = this.twoColEnabled ? this.L.cw : this.L.fw;
      x = this.colX;
      this.y += sp(0.5, density);
      this.y = this.text(q.explanation, x, this.y, { font: "B", size: 8.8, color: C.CHARCOAL, maxW: cw, paginate: true });
      this.y += sp(1, density);
    }

    cw = this.twoColEnabled ? this.L.cw : this.L.fw;
    x = this.colX;
    this.y = this.hRule(this.y, cw, 0.3, C.SUCCESS_SOFT);
    this.y += sp(1.5, density);
  }

  // ── Score summary ──

  drawScoreSummary(score: ScoreSummaryData): void {
    const d = this.doc;
    const density = this.L.density;
    const fw = this.L.fw;
    const x = this.L.ms;
    const ts = this.L.typeScale;

    this.checkPage(sp(15, density));
    const cardH = sp(12.5, density);
    d.setFillColor(...C.PAPER);
    d.setDrawColor(...C.RULE);
    d.setLineWidth(0.35);
    d.roundedRect(x, this.y, fw, cardH, 1.6, 1.6, "FD");

    const colW = fw / 3;
    const midX = x + colW;
    const rightX = x + 2 * colW;

    const scoreCol: RGB = score.pct >= 70 ? C.SUCCESS_DEEP : score.pct >= 50 ? this.T.accentDeep : C.DANGER;

    d.setDrawColor(...C.RULE);
    d.setLineWidth(0.25);
    d.line(midX, this.y + 4, midX, this.y + cardH - 4);
    d.line(rightX, this.y + 4, rightX, this.y + cardH - 4);

    // Verdict rail — the card's outer rail carries the score colour so the
    // outcome reads before a single number is parsed. Mirrored for RTL.
    d.setFillColor(...scoreCol);
    d.roundedRect(this.lang === "ar" ? x + fw - 4 : x + 2.4, this.y + 2.6, 1.6, cardH - 5.2, 0.8, 0.8, "F");

    // Col 1 — score.
    let cx = x + colW / 2;
    d.setFont(F.Hn, hs("normal"));
    d.setFontSize(6.6 * ts);
    d.setTextColor(...C.MUTED);
    d.text(tlabel(this.t("pdf.tpl.yourScore")), cx, this.y + cardH * 0.22, { align: "center" });

    // Cairo for Arabic: it is the only registered family carrying the
    // Arabic percent sign (U+066A) — Poppins/helvetica would drop it.
    d.setFont(this.lang === "ar" ? F.Ar : F.H, hs("bold"));
    d.setFontSize(25 * ts);
    d.setTextColor(...scoreCol);
    d.text(formatPercent(this.lang, score.pct, { isolate: false }), cx, this.y + cardH * 0.6, { align: "center" });

    d.setFont(F.Hn, hs("normal"));
    d.setFontSize(6.6 * ts);
    d.setTextColor(...C.MUTED);
    d.text(tlabel(`${score.correct} ${this.t("pdf.tpl.of")} ${score.total} ${this.t("pdf.tpl.correctCount")}`), cx, this.y + cardH * 0.85, { align: "center" });

    // Col 2 — percentile.
    cx = midX + colW / 2;
    d.setFont(F.Hn, hs("normal"));
    d.setFontSize(6.6 * ts);
    d.setTextColor(...C.MUTED);
    d.text(tlabel(this.t("pdf.tpl.percentile")), cx, this.y + cardH * 0.22, { align: "center" });

    d.setFont(F.H, hs("bold"));
    d.setFontSize(25 * ts);
    d.setTextColor(...C.PRIMARY);
    d.text(`${score.percentile}`, cx, this.y + cardH * 0.6, { align: "center" });
    const numW = d.getTextWidth(`${score.percentile}`);
    // English ordinals decline (1st/2nd/3rd/4th); Arabic omits the marker.
    const ordinal = this.lang === "ar" ? "" : ordinalSuffix(score.percentile);
    if (ordinal) {
      d.setFont(F.Hn, hs("normal"));
      d.setFontSize(7.5 * ts);
      d.text(ordinal, cx + numW / 2 + 2, this.y + cardH * 0.5);
    }

    d.setFontSize(6.6 * ts);
    d.setTextColor(...C.MUTED);
    d.text(tlabel(this.t("pdf.tpl.higherThan", { n: score.percentile })), cx, this.y + cardH * 0.85, { align: "center" });

    // Col 3 — stats.
    const stats: [string, string][] = [
      [this.t("pdf.tpl.answered"), `${score.answered}/${score.total}`],
      [this.t("pdf.tpl.incorrect"), `${score.incorrect}`],
      [this.t("pdf.tpl.flagged"), `${score.flagged}`],
      [this.t("pdf.tpl.totalTime"), score.totalTime],
      [this.t("pdf.tpl.avgPerQ"), score.avgTime],
    ];
    let sy = this.y + cardH * 0.18;
    const rowH = cardH * 0.16;
    for (const [label, value] of stats) {
      d.setFont(F.Hn, hs("normal"));
      d.setFontSize(6.2 * ts);
      d.setTextColor(...C.MUTED);
      d.text(label, rightX + 6, sy);
      d.setFont(F.H, hs("bold"));
      d.setFontSize(6.6 * ts);
      d.setTextColor(...C.INK);
      d.text(value, rightX + colW - 6, sy, { align: "right" });
      sy += rowH;
    }

    this.y += cardH + sp(3, density);

    // Distribution bar.
    this.checkPage(sp(5, density));
    d.setFont(F.H, hs("bold"));
    d.setFontSize(8.6 * ts);
    d.setTextColor(...C.INK);
    d.text(tlabel(this.t("pdf.tpl.scoreDistribution")), x, this.y);
    this.y += sp(2.5, density);

    const barH = 3.2;
    const tot = score.total || 1;
    const correctW = (score.correct / tot) * fw;
    const incorrectW = (score.incorrect / tot) * fw;

    d.setFillColor(...C.RULE_SOFT);
    d.roundedRect(x, this.y, fw, barH, 1.2, 1.2, "F");
    if (correctW > 0) {
      d.setFillColor(...C.PRIMARY);
      d.roundedRect(x, this.y, correctW, barH, 1.2, 1.2, "F");
    }
    if (incorrectW > 0) {
      d.setFillColor(...C.DANGER);
      d.rect(x + correctW, this.y, incorrectW, barH, "F");
    }
    this.y += barH + sp(2, density);

    d.setFontSize(6.2 * ts);
    const legends: [string, RGB][] = [
      [this.t("pdf.tpl.correctCount"), C.PRIMARY],
      [this.t("pdf.tpl.incorrect"), C.DANGER],
      [this.t("pdf.tpl.unanswered"), C.MUTED],
    ];
    let lx = x;
    for (const [label, col] of legends) {
      d.setFillColor(...col);
      d.circle(lx + 1.4, this.y - 0.8, 1.2, "F");
      d.setTextColor(...C.MUTED);
      d.text(label, lx + 4, this.y);
      lx += d.getTextWidth(label) + 10;
    }
    this.y += sp(3, density);
  }

  // ── Question review list ──

  drawQuestionReview(items: QuestionReviewItem[]): void {
    const d = this.doc;
    const density = this.L.density;
    const ts = this.L.typeScale;

    this.checkPage(sp(6, density));
    d.setFont(F.H, hs("bold"));
    d.setFontSize(10.5 * ts);
    d.setTextColor(...C.INK);
    d.text(tlabel(this.t("pdf.tpl.questionReview")), this.L.ms, this.y);
    this.y += sp(3.5, density);

    for (const q of items) {
      this.checkPage(sp(3, density));
      const rowH = sp(2.2, density);
      const badgeR = 2.6;
      const badgeCx = this.L.ms + badgeR;
      const badgeCy = this.y - 1.4;

      if (q.unanswered) {
        d.setFillColor(...C.RULE_SOFT);
        d.circle(badgeCx, badgeCy, badgeR, "F");
        d.setFont(F.H, hs("bold"));
        d.setFontSize(6.2 * ts);
        d.setTextColor(...C.MUTED);
        d.text(String(q.num), badgeCx, badgeCy + 1, { align: "center" });
      } else if (q.correct) {
        d.setFillColor(...C.PRIMARY_SOFT);
        d.circle(badgeCx, badgeCy, badgeR, "F");
        drawCheck(d, badgeCx, badgeCy, badgeR * 0.95, C.PRIMARY);
      } else {
        d.setFillColor(...C.DANGER_SOFT);
        d.circle(badgeCx, badgeCy, badgeR, "F");
        drawCross(d, badgeCx, badgeCy, badgeR * 0.95, C.DANGER);
      }

      this.y = this.text(q.stem, this.L.ms + 10, this.y, {
        font: "B",
        size: 7.6,
        color: C.CHARCOAL,
        maxW: this.L.fw - 14,
        paginate: true,
      });
      this.y += rowH;
    }
    this.y += sp(1.5, density);
  }
}

