"use client";

import { m as Motion } from "framer-motion";
import { Check, X, Sparkles } from "lucide-react";
import type { ContentTreeNode } from "@/lib/osler/types";
import { type HighlightItem } from "@/lib/osler/storage";
import { Badge } from "@/components/ui/badge";
import { MarkdownContent } from "./markdown-content";
import { useI18n } from "@/components/osler/i18n-provider";
import { dirForContent } from "@/lib/osler/i18n";
import { MOTION_TRANSITION } from "@/lib/osler/motion";
import { choiceLetter, questionAssetBase, imageListOf, ContentImageFigure, SessionQuestion, Lightbulb } from "./shared";




































































export function ExplanationCard({
  q,
  selected,
  nonMcq,
  highlights: questionHighlights,
  packUid,
  questionIdx,
  lang,
  item,
  onRemoveHighlight,
  instant,
  onOpenExhibit,
}: {
  q: SessionQuestion;
  selected: number | number[] | undefined;
  nonMcq?: boolean;
  highlights?: HighlightItem[];
  packUid?: string;
  questionIdx?: number;
  lang?: string;
  item?: ContentTreeNode;
  onRemoveHighlight?: (id: string) => void;
  /** Render already settled (no enter animation) — for snap-gallery
   *  preview cards, so fast multi-page traverses don't replay a fade per
   *  landing. The committed (interactive) card keeps the entrance. */
  instant?: boolean;
  /** UrWorld mode supplies its exhibit window opener instead of the lightbox. */
  onOpenExhibit?: (src: string, alt: string) => void;
}) {
  const hl = questionHighlights ?? [];

  const { t } = useI18n();
  const base = item ? questionAssetBase(q, item) : { category: "qbank", path: "" };
  // Named for the explanation surfaces below; both share one asset base.
  const explanationBase = base;
  if (nonMcq) {
    return (
      <Motion.div
        initial={instant ? false : { opacity: 0, y: 6 }}
        animate={{ opacity: 1, y: 0 }}
        transition={MOTION_TRANSITION.normal}
        className="rounded-xl border-2 border-success overflow-hidden"
      >
        <div className="px-4 py-3 flex items-center gap-3 bg-success-soft text-success">
          <div className="size-9 rounded-full flex items-center justify-center shrink-0 bg-success text-success-foreground">
            <Sparkles className="size-5" />
          </div>
          <div className="flex-1 min-w-0">
            <div className="text-base font-bold">{t("qbank.explanation.answerRevealed")}</div>
            <div className="text-xs mt-0.5">
              {t("qbank.explanation.reviewPrompt")}
            </div>
          </div>
        </div>
        <div className="bg-card px-5 py-4" data-explanation>
          <div className="flex items-center gap-2 mb-3">
            <Lightbulb className="size-4 text-primary" />
            <h3 className="text-sm font-semibold text-foreground">{t("qbank.explanation.title")}</h3>
          </div>
          <div className="osler-prose text-[14px]" dir={dirForContent(lang)} lang={lang ?? undefined}>
            <MarkdownContent
              markdown={q.explanation || t("qbank.explanation.noExplanation")}
              category={explanationBase.category}
              packPath={explanationBase.path}
              highlights={hl}
              target="explanation"
            />
          </div>
          {imageListOf(q.explanationImages).length > 0 && (
            <div className="flex flex-col gap-3 mt-3">
              {imageListOf(q.explanationImages).map((img) => (
                <ContentImageFigure
                  key={img.src}
                  img={img}
                  category={questionAssetBase(q, item).category}
                  path={questionAssetBase(q, item).path}
                  className="rounded-xl border border-border max-h-[320px] w-auto mx-auto"
                  onOpenExhibit={onOpenExhibit}
                />
              ))}
            </div>
          )}
          {q.tags && q.tags.length > 0 && (
            <div className="mt-4 pt-3 border-t border-border flex flex-wrap gap-1.5">
              {q.tags.map((t) => (
                <Badge key={t} variant="outline" className="text-2xs rounded-md">
                  #{t}
                </Badge>
              ))}
            </div>
          )}
        </div>
      </Motion.div>
    );
  }

  const correctSet = q.correctOptions ?? (q.multiple && q.correct >= 0 ? [q.correct] : [q.correct]);
  const pickedSet = Array.isArray(selected) ? selected : selected !== undefined ? [selected] : [];
  const isCorrect = q.multiple
    ? (() => {
        const hits = pickedSet.filter((i) => correctSet.includes(i)).length;
        const exact = hits === correctSet.length && pickedSet.length === correctSet.length;
        if (q.scoring !== "partial") return exact;
        return Math.max(0, Math.min(1, (hits - (pickedSet.length - hits)) / correctSet.length)) >= 0.5;
      })()
    : pickedSet.length === 1 && pickedSet[0] === q.correct;
  const selectedLetter = pickedSet.length > 0
    ? pickedSet.map((i) => choiceLetter(i, lang)).join(", ")
    : "—";
  const correctLetter = correctSet.filter((i) => i >= 0).map((i) => choiceLetter(i, lang)).join(", ");
  const skipped = !!q.skipped;

  return (
    <Motion.div
      initial={instant ? false : { opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={MOTION_TRANSITION.normal}
      className={`rounded-xl border-2 overflow-hidden ${skipped ? "border-border" : isCorrect ? "border-success" : "border-destructive"}`}
    >
      <div className={`px-4 py-3 flex items-center gap-3 ${skipped ? "bg-muted text-muted-foreground" : isCorrect ? "bg-success-soft text-success" : "bg-destructive-soft text-destructive"}`}>
        <div className={`size-9 rounded-full flex items-center justify-center shrink-0 ${skipped ? "bg-muted-foreground/15 text-muted-foreground" : isCorrect ? "bg-success text-success-foreground" : "bg-destructive text-destructive-foreground"}`}>
          {skipped ? "—" : isCorrect ? <Check className="size-5" /> : <X className="size-5" />}
        </div>
        <div className="flex-1 min-w-0">
          <div className="text-base font-bold">{skipped ? t("qbank.home.unanswered") : isCorrect ? t("qbank.explanation.correct") : t("qbank.explanation.incorrect")}</div>
          <div className="text-xs mt-0.5">
            {t("qbank.explanation.yourAnswer", { letter: selectedLetter })}
            {!isCorrect && (
              <>
                {"  ·  "}{t("qbank.explanation.correctAnswer", { letter: correctLetter })}
              </>
            )}
          </div>
        </div>
      </div>
      <div className="bg-card px-5 py-4" data-explanation>
        <div className="flex items-center gap-2 mb-3">
          <Lightbulb className="size-4 text-primary" />
          <h3 className="text-sm font-semibold text-foreground">{t("qbank.explanation.title")}</h3>
        </div>
        <div className="osler-prose text-[14px]" dir={dirForContent(lang)} lang={lang ?? undefined}>
          <MarkdownContent
            markdown={q.explanation || t("qbank.explanation.noExplanation")}
            category={explanationBase.category}
            packPath={explanationBase.path}
            highlights={hl}
            target="explanation"
          />
        </div>
        {imageListOf(q.explanationImages).length > 0 && (
          <div className="flex flex-col gap-3 mt-3">
            {imageListOf(q.explanationImages).map((img) => (
              <ContentImageFigure
                key={img.src}
                img={img}
                category={questionAssetBase(q, item).category}
                path={questionAssetBase(q, item).path}
                className="rounded-xl border border-border max-h-[320px] w-auto mx-auto"
              />
            ))}
          </div>
        )}
        {q.d1SourceRate && (
          <p className="mt-3 text-2xs text-muted-foreground">
            {t("qbank.banks.sourceRate", { n: String(Math.round(q.d1SourceRate.passRate)) })}
            {q.d1SourceRate.sample != null ? ` · ${t("qbank.banks.sourceSample", { n: String(q.d1SourceRate.sample) })}` : ""}
          </p>
        )}
        {q.tags && q.tags.length > 0 && (
          <div className="mt-4 pt-3 border-t border-border flex flex-wrap gap-1.5">
            <Badge variant="secondary" className="text-2xs rounded-md capitalize">{q.difficulty ?? "standard"}</Badge>
            {q.tags.map((t) => (
              <Badge key={t} variant="outline" className="text-2xs rounded-md">
                #{t}
              </Badge>
            ))}
          </div>
        )}
      </div>
    </Motion.div>
  );
}
