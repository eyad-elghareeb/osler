/**
 * Advanced booklet generator — a multi-source question book with a
 * two-level table of contents, real page numbers, and answer keys placed
 * inline, per chapter, at the end of the book, or not at all.
 *
 * The structure is two levels deep:
 *
 *   PART   — one selected source pack
 *     CHAPTER — one block of questions inside that pack
 *
 * The table of contents lists parts, and (at depth 2) their chapters. Page
 * numbers are real: the booklet is rendered once to learn where every part
 * and chapter starts, then rendered again with those numbers wired into
 * the contents links — exactly the two-pass trick the single-chapter
 * compilation generator uses, extended to two levels.
 *
 * The PDF engine owns pagination, chrome, question rendering and answer
 * keys; this generator owns the booklet's STRUCTURE — which part opens,
 * where the contents page sits, how answer keys are distributed.
 */

import { hasArabic } from "@/lib/osler/arabic";
import type { jsPDF } from "jspdf";
import { C } from "../tokens";
import { lh, sp } from "../layout";
import { F, hs } from "../fonts";
import { tlabel } from "../text";
import { PdfDoc } from "../doc";
import type { AdvancedPdfConfig, FullQuestion, QuestionDrawOpts } from "../types";
import { applyPdfBranding } from "../branding";
/** Where each part and chapter started, learned in the measure pass. */
interface TocTargets {
  /** Part index → the physical page its opener is on. */
  partPages: number[];
  /** [partIndex][chapterIndex] → the physical page its opener is on. */
  chapterPages: number[][];
}

function renderBooklet(cfg: AdvancedPdfConfig, known: TocTargets | null): { doc: jsPDF; targets: TocTargets } {
  const lang = cfg.lang ?? "en";
  const doc = new PdfDoc(cfg.page, cfg.cover.title, cfg.styleMode, cfg.fontSize, cfg.fontType, lang, "content");
  const L = doc.L;
  const t = doc.t;
  const totalQ = cfg.parts.reduce(
    (n, p) => n + p.chapters.reduce((m, c) => m + c.questions.length, 0),
    0,
  );
  doc.setMeta({ title: cfg.cover.title, author: cfg.author, subject: t("pdf.meta.quizBooklet") });

  const partPages: number[] = [];
  const chapterPages: number[][] = [];
  const multiPart = cfg.parts.length > 1;
  // The contents page exists only when there is something to list: at least
  // two parts, or one part with more than one chapter.
  const showToc =
    cfg.includeToc &&
    (multiPart || cfg.parts.some((p) => p.chapters.length > 1));

  if (cfg.includeCover) {
    doc.drawCover(
      applyPdfBranding({
        ...cfg.cover,
        // The top level of this booklet is a SOURCE, not a chapter.
        countUnit: {
          one: t("pdf.tpl.sourceSingular"),
          two: t("pdf.tpl.sourceDual"),
          few: t("pdf.tpl.sourceMany"),
          many: t("pdf.tpl.sourceMany"),
        },
      }, cfg.branding),
      totalQ,
      cfg.parts.length,
    );    doc.addBookmark(t("pdf.tpl.cover"));
    doc.newPage({
      header: showToc ? { label: t("pdf.tpl.contents").toUpperCase(), section: "contents" } : { label: t("pdf.tpl.questions"), section: "questions" },
    });
  } else {
    doc.setHeader(t("pdf.tpl.questions"), "questions");
    doc.y = L.mt;
    doc.drawChrome();
  }
  const contentStartPage = cfg.includeCover ? 2 : 1;

  if (showToc) {
    doc.addBookmark(t("pdf.tpl.contents"));
    drawContentsTitle(doc);
    cfg.parts.forEach((part, pi) => {
      const target = known ? known.partPages[pi] : doc.page;
      // The description line, not the meta line: the trailing edge already
      // carries the question count, and printing it twice reads as a bug.
      doc.drawTocEntry(pi + 1, part.title, countPartQuestions(part), part.description ?? "", target);
      // Only the REAL chapters are listed. The synthetic chapter that
      // collects the questions no declared chapter claimed is a data carrier,
      // not a section of the book — listing it would put "All questions" in
      // the contents with nothing behind it.
      if (cfg.tocDepth > 1) {
        part.chapters.forEach((ch, ci) => {
          // A HIDDEN chapter is a flow segment, not a section of the book:
          // it gets no contents entry. Two things produce one — the
          // synthetic chapter that collects the questions no declared
          // chapter claimed, and a pack whose chapters were stripped.
          if (ch.hidden) return;
          const chTarget = known ? known.chapterPages[pi]?.[ci] : doc.page;
          doc.drawTocSubEntry(ch.title, ch.questions.length, chTarget);
        });
      }
    });
    doc.newPage({ header: { label: t("pdf.tpl.questions"), section: "questions" } });
  }

  let globalQ = 0;
  /** Chapter counter across the WHOLE document. The answer-key links are
   *  resolved per chapter, so this must not restart at every part — a
   *  chapter index that restarted would make a part's second chapter
   *  resolve its questions' links against the first chapter's key page. */
  let chapterSeq = 0;
  /** The printed chapter number, also global so two parts never show the
   *  same "CHAPTER 02". */
  let chapterNo = 0;
  const allAnswers: Array<{ num: number; q: FullQuestion; key: number }> = [];

  cfg.parts.forEach((part, pi) => {
    // The part opener is full width — suspend the column flow so the fresh
    // page's chrome doesn't draw the divider through the title.
    doc.twoColEnabled = false;
    if (pi > 0) {
      doc.newPage({ header: { label: t("pdf.tpl.questions"), section: "questions" } });
    }
    // The page is recorded AFTER the break: a link that points at the page
    // the part ENDS on is a link to the wrong section.
    partPages[pi] = doc.page;
    const chapterItem = doc.addBookmark(
      multiPart ? `${String(pi + 1).padStart(2, "0")}. ${part.title}` : part.title,
    );
    doc.drawChapterHeader(pi + 1, part.title, part.description ?? "", !multiPart, {
      label: t("pdf.tpl.source"),
    });

    /**
     * The chapter whose answer key is still open — the key page is drawn
     * when the NEXT chapter starts (or when the part ends), so a hidden
     * chapter's questions land in the key of the chapter they continue.
     */
    let openChapter: {
      idx: number;
      no: number | null;
      title: string;
      item: unknown;
      answers: Array<{ num: number; q: FullQuestion; key: number }>;
    } | null = null;

    const closeChapter = () => {
      if (!openChapter) return;
      const pending = openChapter;
      openChapter = null;
      if (cfg.answersMode !== "endchapter" || pending.answers.length === 0) return;
      doc.newPage({ header: { label: t("pdf.tpl.answerKey").toUpperCase(), section: "answers" } });
      doc.addBookmark(t("pdf.tpl.answerKey"), pending.item);
      doc.drawAnswerKeyBanner(
        pending.no != null
          ? t("pdf.tpl.chapterAnswerKey", { n: pending.no })
          : t("pdf.tpl.partAnswerKey"),
      );
      for (const entry of pending.answers) {
        doc.drawAnswerBlock(entry.q, entry.num, cfg.showExplanations, entry.key);
      }
      // Resolve AFTER the blocks are drawn — each block records the page it
      // landed on, so every question's link can target its own answer.
      doc.resolveAnswerKeyLinks(pending.idx);
    };

    // The question number: per source it restarts at 1, across the booklet
    // it runs 1..N. The LINK key stays document-wide either way — two
    // sources can both print "1".
    let partQ = 0;

    part.chapters.forEach((ch, ci) => {
      const isFirstOfPart = ci === 0;
      const isHidden = ch.hidden === true;

      // A chapter inside a multi-chapter part gets its own opener; the first
      // chapter of a part shares the part's opener, so it is not repeated.
      // A HIDDEN chapter gets NEITHER — its questions simply continue the
      // flow of the chapter before it.
      if (!isHidden) {
        closeChapter();
        if (!isFirstOfPart) {
          doc.twoColEnabled = false;
          doc.newPage({ header: { label: t("pdf.tpl.questions"), section: "questions" } });
        }
        chapterNo += 1;
        if (isFirstOfPart && multiPart && part.chapters.length > 1) {
          // The part opener already showed the part title — add the chapter
          // title beneath it so the reader knows what is inside.
          doc.drawChapterSubHeader(ch.title, ch.description ?? "", {
            num: chapterNo,
            label: t("pdf.tpl.chapter"),
          });
        } else if (!isFirstOfPart) {
          doc.drawChapterHeader(chapterNo, ch.title, ch.description ?? "", false, {
            label: t("pdf.tpl.chapter"),
          });
        }
      }

      // The page is recorded AFTER the opener, for the same reason the
      // part's is: the link has to land where the chapter starts.
      chapterPages[pi] = chapterPages[pi] ?? [];
      chapterPages[pi][ci] = doc.page;

      // A hidden chapter continues the previous one, so its questions link
      // to THAT chapter's key — and it shares its link index. When it
      // starts a part there is no chapter to continue, so it opens one of
      // its own: the questions still need a key to point at.
      const chapterIdx = isHidden && openChapter ? openChapter.idx : chapterSeq++;
      // A hidden chapter gets NO bookmark of its own — its title is gone
      // from the booklet, so it must be gone from the outline too. Its
      // answer key hangs under the part instead.
      const chItem = isHidden
        ? chapterItem
        : doc.addBookmark(
            multiPart && part.chapters.length > 1 ? `${String(pi + 1)}.${String(ci + 1)} ${ch.title}` : ch.title,
            chapterItem,
          );

      const drawOpts: QuestionDrawOpts = {
        answersMode: cfg.answersMode,
        showExplanations: cfg.answersMode === "inline" || cfg.answersMode === "bottom" ? cfg.showExplanations : false,
        styleMode: cfg.styleMode,
        twoCol: cfg.twoCol,
        chapterIdx,
        linkKey: globalQ + 1,
      };
      doc.beginFlow(cfg.twoCol);

      const chapterAnswers: Array<{ num: number; q: FullQuestion; key: number }> = [];
      for (const q of ch.questions) {
        globalQ++;
        partQ++;
        const printed = cfg.questionNumbering === "perSource" ? partQ : globalQ;
        doc.drawQuestion(q, printed, drawOpts);
        if (cfg.answersMode !== "inline" && cfg.answersMode !== "none" && !q.isWritten) {
          const entry = { num: printed, q, key: globalQ };
          allAnswers.push(entry);
          chapterAnswers.push(entry);
        }
      }

      if (isHidden) {
        // Fold into the chapter being continued. When it starts the part
        // there is none, so it opens a chapter of its own — with no
        // printed number, because a stripped part has no chapters.
        if (openChapter) {
          openChapter.answers.push(...chapterAnswers);
        } else {
          openChapter = {
            idx: chapterIdx,
            no: null,
            title: ch.title,
            item: chItem,
            answers: chapterAnswers,
          };
        }
      } else {
        openChapter = {
          idx: chapterIdx,
          no: chapterNo,
          title: ch.title,
          item: chItem,
          answers: chapterAnswers,
        };
      }
    });

    closeChapter();
  });

  if (cfg.answersMode === "endbook" && allAnswers.length > 0) {
    doc.newPage({ header: { label: t("pdf.tpl.answerKey").toUpperCase(), section: "answers" } });
    doc.addBookmark(t("pdf.tpl.answerKey"));
    doc.drawAnswerKeyBanner(t("pdf.tpl.completeAnswerKey"));
    for (const entry of allAnswers) {
      doc.drawAnswerBlock(entry.q, entry.num, cfg.showExplanations, entry.key);
    }
    doc.resolveAnswerKeyLinks(-1);
  }

  doc.finalize(contentStartPage);
  return { doc: doc.doc, targets: { partPages, chapterPages } };
}

/** Questions in one part. */
function countPartQuestions(part: { chapters: Array<{ questions: unknown[] }> }): number {
  return part.chapters.reduce((n, c) => n + c.questions.length, 0);
}

/** The contents page's own heading + double rule. */
function drawContentsTitle(doc: PdfDoc): void {
  const L = doc.L;
  doc.doc.setFont(F.H, hs("bold"));
  doc.doc.setFontSize(18 * L.typeScale);
  doc.doc.setTextColor(...C.INK);
  const tocTitle = doc.t("pdf.tpl.tableOfContents");
  if (hasArabic(tocTitle)) {
    doc.doc.setFont("Cairo", hs("bold"));
    doc.doc.text(tocTitle, L.ms + L.fw, doc.y, { align: "right" });
  } else {
    doc.doc.text(tocTitle, L.ms, doc.y);
  }
  doc.y += sp(4, L.density);
  doc.y = doc.doubleRule(doc.y, L.fw);
  doc.y += sp(1.5, L.density);
}

/**
 * Multi-source question booklet — cover, two-level table of contents with
 * real page numbers, per-part and per-chapter question flows, and answer
 * keys.
 *
 * Uses a silent measure pass to learn the real page of every part and
 * chapter before the final render, so the contents links stay correct no
 * matter how long each section runs.
 */
export function generateAdvancedPdf(cfg: AdvancedPdfConfig): jsPDF {
  let targets: TocTargets | null = null;
  if (cfg.includeToc) {
    targets = renderBooklet(cfg, null).targets;
  }
  return renderBooklet(cfg, targets).doc;
}
