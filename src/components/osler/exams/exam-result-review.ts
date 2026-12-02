/**
 * Convert a released exam result into the same review-session shape the
 * Study Tracker uses, so a result opens in QuizView instead of the bespoke
 * per-question card list.
 *
 * The worker has already permuted options into display order and strips the
 * answer key until release, so `answer`/`options` are used verbatim here.
 * No `examAttempt` is set on the session — that flag enables the live,
 * key-stripped exam chrome and would hide the very answers being reviewed.
 */

import type { ExamAttemptResult, ExamResultQuestion } from "@/lib/osler/cloud";
import { examAssetRef, examRewriteAssetText } from "@/lib/osler/exams";
import { rubricItems, type PoolQuestion } from "@/lib/osler/qbank-pool";
import type { ContentImage } from "@/lib/osler/types";
import type { HighlightItem, WrittenDraft, WrittenEvaluation } from "@/lib/osler/storage";
import type { StringKey } from "@/lib/osler/i18n";

function imagesOf(raw: unknown): ContentImage[] {
  if (raw == null) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  return list
    .map((item): ContentImage => (typeof item === "string" ? { src: item } : (item as ContentImage)))
    .filter((item) => !!item?.src);
}

export interface ExamResultReview {
  pool: PoolQuestion[];
  meta: {
    title: string;
    engine: "quiz";
    mode: "timed";
    isReview: boolean;
    packLang?: string;
    savedAnswers: Record<number, number>;
    savedMultiAnswers: Record<number, number[]>;
    savedRevealed: Record<number, boolean>;
    savedFlagged: Record<number, boolean>;
    savedDrafts: Record<string, WrittenDraft>;
    savedRubricState: Record<string, boolean[]>;
    savedQuestionTimes: Record<string, number>;
    savedHighlights: Record<number, HighlightItem[]>;
  };
}

export function examResultReviewSession(
  result: ExamAttemptResult,
  t: (key: StringKey, params?: Record<string, string | number>) => string,
): ExamResultReview | null {
  if (result.resultsPending || !result.released || !result.questions?.length) return null;
  const assets = { assetBase: result.assetBase ?? "", assetTicket: result.assetTicket ?? "" };
  const resolve = (raw: unknown): ContentImage[] =>
    imagesOf(raw).map((img) => ({ ...img, src: examAssetRef(img.src, assets) }));
  const text = (value: string) => examRewriteAssetText(value, assets);
  const exhibits = (raw: unknown) => (Array.isArray(raw) ? raw : [])
    .filter((ex): ex is Record<string, any> => !!ex && typeof ex === "object")
    .map((ex) => ({
      ...ex,
      id: String(ex.id ?? ""),
      ...(typeof ex.title === "string" ? { title: text(ex.title) } : {}),
      ...(typeof ex.content === "string" ? { content: text(ex.content) } : {}),
      ...(typeof ex.src === "string" ? { src: examAssetRef(ex.src, assets) } : {}),
      ...(ex.images != null ? { images: resolve(ex.images) } : {}),
    }));

  const pool: PoolQuestion[] = [];
  const savedAnswers: Record<number, number> = {};
  const savedRevealed: Record<number, boolean> = {};
  const savedFlagged: Record<number, boolean> = {};
  const savedDrafts: ExamResultReview["meta"]["savedDrafts"] = {};
  const savedRubricState: Record<string, boolean[]> = {};

  result.questions.forEach((q: ExamResultQuestion, i: number) => {
    const isWritten = q.type === "written";
    const passage = q.passage?.content ? `${text(q.passage.content)}\n\n` : "";
    const correct = isWritten || q.answer == null ? -1 : q.answer;
    pool.push({
      id: q.id,
      stem: `${passage}${text(q.question)}`,
      images: [...resolve(q.images), ...resolve(q.passage?.images)].length
        ? [...resolve(q.images), ...resolve(q.passage?.images)]
        : undefined,
      explanationImages: resolve(q.explanationImages).length ? resolve(q.explanationImages) : undefined,
      choices: (q.options ?? []).map(text),
      correct,
      skipped: q.chosen == null && !isWritten,
      explanation: text(q.explanation ?? ""),
      exhibits: exhibits(q.exhibits).length ? exhibits(q.exhibits) : undefined,
      modelAnswer: q.modelAnswer ? text(q.modelAnswer) : undefined,
      rubric: rubricItems(q.rubric),
      emqSetId: q.emq?.setId,
      emqTheme: q.emq?.theme,
      emqInstruction: q.emq?.instruction,
      emqIndex: q.emq?.index,
      emqTotal: q.emq?.total,
      examWritten: isWritten,
    } as PoolQuestion);

    savedRevealed[i] = true;
    if (!isWritten && typeof q.chosen === "number") savedAnswers[i] = q.chosen;
    if (isWritten && typeof q.chosen === "string") {
      savedDrafts[q.id] = {
        text: q.chosen,
        rubricChecked: [],
        submitted: true,
        ...(q.pending || q.score == null
          ? {}
          : {
              evaluation: {
                score: Math.round(q.score * 100),
                passed: q.correct === true,
                strengths: [],
                gaps: [],
                feedback: q.feedback ?? "",
                source: t("exam.result.teacherFeedback") as string,
              },
            }),
      };
      savedRubricState[q.id] = [];
    }
  });

  return {
    pool,
    meta: {
      title: result.exam?.title ?? t("exam.result.reviewTitle"),
      engine: "quiz",
      mode: "timed",
      isReview: true,
      packLang: result.exam?.language,
      savedAnswers,
      savedMultiAnswers: {},
      savedRevealed,
      savedFlagged,
      savedDrafts,
      savedRubricState,
      savedQuestionTimes: {},
      savedHighlights: {},
    },
  };
}
