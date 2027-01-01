import * as React from "react";
import { m as Motion } from "framer-motion";
import { Check, X, Timer, Eye, Loader2 } from "lucide-react";
import type { ContentTreeNode } from "@/lib/osler/types";
import { type WrittenDraft } from "@/lib/osler/storage";
import { useQuizSettings } from "@/hooks/use-quiz-settings";
import { createManualEvaluation, rubricVerdict } from "@/lib/osler/grading";
import { useI18n } from "@/components/osler/i18n-provider";
import { MarkdownContent } from "../markdown-content";
import { choiceLetter, questionAssetBase, imageListOf, ContentImageFigure, SessionData, SessionQuestion, formatMs, readQuestionTimeMs, multiSelectAnswer, questionIsMcq } from "../shared";
import { questionIsCorrect } from "../results-analytics";
import { ExplanationCard } from "../explanation-card";
import { ExhibitPanel } from "../exhibit-panel";
import { dirForContent } from "@/lib/osler/i18n";
import { PeerChoicePercent } from "../peer-choice-percent";
import type { QuestionChoiceStats } from "@/lib/osler/question-stats";
import { WrittenEngineView, WrittenEvaluationPanel } from "../written-engine";
import { OsceEngineView } from "../osce-engine-view";


export interface QuestionContentProps {
  qIdx: number;
  interactive: boolean;
  touchAction?: "none" | "pan-y";
  session: SessionData;
  activeItem: ContentTreeNode;
  readonly: boolean;
  isExamMode: boolean;
  preview: boolean;
  peerStats?: Record<string, QuestionChoiceStats>;
  contentAlignClass: string;
  stemStyle: React.CSSProperties;
  choiceStyle: React.CSSProperties | undefined;
  choicesLabelId: string;
  choicesRowRef: React.RefObject<HTMLDivElement | null>;
  twoColMap: Record<number, boolean>;
  useSplitExplanation: boolean;
  quizSettingsState: ReturnType<typeof useQuizSettings>["settings"];
  t: ReturnType<typeof useI18n>["t"];
  photoImages: Record<string, string[]>;
  setPhotoImages: React.Dispatch<React.SetStateAction<Record<string, string[]>>>;
  writtenAIGrading: string | null;
  writtenChildGrading: { qId: string; childIdx: number } | null;
  handleWrittenAIGrade: (q: SessionQuestion, draft: WrittenDraft) => Promise<void>;
  handleWrittenChildAIGrade: (q: SessionQuestion, draft: WrittenDraft, childIdx: number) => Promise<void>;
  longPressFired: React.RefObject<boolean>;
  startLongPress: (idx: number, e: React.TouchEvent) => void;
  cancelLongPress: () => void;
  onChoiceTouchMove: (e: React.TouchEvent) => void;
  selectWithHaptic: (idx: number) => void;
  onToggleStrikethrough: (idx: number) => void;
  onWrittenDraftChange: (qid: string, draft: WrittenDraft) => void;
  onRubricToggle: (qid: string, idx: number) => void;
  onRate: (qid: string, rating: "easy" | "hard" | "unknown") => void;
}

export function QuestionContent({
  qIdx,
  interactive,
  touchAction = "none",
  session,
  activeItem,
  readonly,
  isExamMode,
  preview,
  peerStats,
  contentAlignClass,
  stemStyle,
  choiceStyle,
  choicesLabelId,
  choicesRowRef,
  twoColMap,
  useSplitExplanation,
  quizSettingsState,
  t,
  photoImages,
  setPhotoImages,
  writtenAIGrading,
  writtenChildGrading,
  handleWrittenAIGrade,
  handleWrittenChildAIGrade,
  longPressFired,
  startLongPress,
  cancelLongPress,
  onChoiceTouchMove,
  selectWithHaptic,
  onToggleStrikethrough,
  onWrittenDraftChange,
  onRubricToggle,
  onRate,
}: QuestionContentProps) {
  const question = session.questions[qIdx];
  if (!question) return null;
  const qSubmitted = readonly || (!isExamMode && session.revealed[qIdx]) || false;
  const qSelected = multiSelectAnswer(session, qIdx);
  // Exam payloads are sanitized: `correct` is always -1 (the key never
  // reaches the client), so MCQ-ness falls back to "has choices" — written
  // exam items carry an empty choices array.
  const qIsMCQ = questionIsMcq(question, session.examAttempt);
  // Per-question written detection: non-MCQ with rubric or modelAnswer
  // (handles mixed sessions where both quiz and written coexist).
  const qIsWritten = !qIsMCQ && (!!question.rubric?.length || !!question.modelAnswer || !!question.examWritten);
  const qStrikethroughs = session.strikethroughs[qIdx] ?? [];
  const qHighlights = session.highlights?.[qIdx] ?? [];
  // Every option (and the stem) renders through `MarkdownContent`, which owns
  // its own full-GFM parse state. A hook cannot be called in here: this is a
  // render helper invoked once PER QUESTION, so a hook would run outside a
  // component's render and in a different order per question.
  const choiceBase = questionAssetBase(question, activeItem);
  const qWrittenDraft = session.writtenDrafts[question.id] ?? {
    text: "",
    rubricChecked: question.rubric ? question.rubric.map(() => false) : [],
    submitted: false,
  };
  const qRating = session.ratings[question.id];
  const qRubricState = session.rubricState[question.id] ?? (question.rubric ? question.rubric.map(() => false) : []);
  const qTimeMs = readQuestionTimeMs(session.questionTimes, question);
  // Peer stats are per-question — resolve once, shared across all choice rows.
  const peerStat = qSubmitted
    ? peerStats?.[`${question.sourceUid ?? activeItem?.uid}::${question.id}`]
    : undefined;

  return (
    <div className="h-full overflow-y-auto osler-scroll pe-1 -me-1 pb-4" style={{ touchAction }}>
      {/* Optional subtle difficulty indicator */}
      {question.difficulty && question.difficulty !== "standard" && (
        <div className="mb-2 text-2xs font-medium text-muted-foreground uppercase tracking-wider">
          {question.difficulty}
        </div>
      )}

      {/* EMQ theme banner — stems of one set share an option list, so the
          theme + instruction stay visible above every stem, linking the
          siblings the way a passage header links its sub-questions. */}
      {question.emqSetId && (
        <div className="mb-3 rounded-xl border border-primary/30 bg-primary/5 px-3 py-2" data-walkthrough="qbank-emq-theme">
          <div className="text-2xs font-semibold uppercase tracking-wider text-primary-bright">
            {t("qbank.session.emqLabel")}{question.emqTheme ? ` · ${question.emqTheme}` : ""}
          </div>
          <div className="text-xs text-muted-foreground mt-0.5">
            {question.emqInstruction || t("qbank.session.emqInstructionDefault")}
          </div>
          {(question.emqTotal ?? 0) > 1 && (
            <div className="text-2xs text-muted-foreground mt-1 tabular-nums">
              {t("qbank.session.emqStemOf", { i: (question.emqIndex ?? 0) + 1, n: question.emqTotal ?? 1 })}
            </div>
          )}
        </div>
      )}

      {/* Stem images */}
      {imageListOf(question.images).length > 0 && (
        <div className="flex flex-col gap-3 mb-4">
          {imageListOf(question.images).map((img) => (
            <ContentImageFigure
              key={img.src}
              img={img}
              category={questionAssetBase(question, activeItem).category}
              path={questionAssetBase(question, activeItem).path}
              className="rounded-xl border border-border max-h-[320px] w-auto mx-auto"
            />
          ))}
        </div>
      )}

      {/* Stem */}
      <div className="relative" data-walkthrough="qbank-question-stem">
        <div className="osler-prose" style={stemStyle} dir={dirForContent(activeItem.lang)} lang={activeItem.lang ?? undefined} data-hl-region="stem">
          <MarkdownContent
            markdown={question.stem}
            category={choiceBase.category}
            packPath={choiceBase.path}
            highlights={qHighlights}
            target="stem"
          />
        </div>
      </div>

      {/* Exam-style supporting exhibits (tables, documents, media). */}
      {question.exhibits && question.exhibits.length > 0 && (
        <ExhibitPanel
          exhibits={question.exhibits}
          category={choiceBase.category}
          path={choiceBase.path}
        />
      )}

      {/* Choices (MCQ only) */}
      {qIsMCQ ? (
        <div className="mt-6 space-y-3" data-walkthrough="qbank-options">
          {/* One line, in every state.
              This used to be two: a caption ("Select one" / "READ ONLY
              REVIEW"), then a bordered status box that only existed once the
              answer landed - so submitting pushed every option down by the
              box's height. The caption and the verdict are one row now, the
              time is pinned to its end, and the row's height is fixed, so
              nothing below it can move. Same rule as the action bar: the
              state changes the words, never the geometry. The time block is
              rendered in every state and only hidden (invisible, so it keeps
              its space) before there is a time to show. */}
          <div
            data-walkthrough="qbank-choices-status"
            className="mb-2 flex h-7 items-center justify-between gap-2 text-xs text-muted-foreground"
          >
            <div className="flex min-w-0 items-center gap-1.5">
              <span
                id={choicesLabelId}
                className="truncate font-semibold uppercase tracking-wider"
              >
                {qSubmitted
                  ? t("qbank.session.readOnly")
                  : question.multiple
                    ? t("qbank.session.selectMany")
                    : t("qbank.session.selectOne")}
              </span>
              {qSubmitted && (
                <>
                  <span aria-hidden className="shrink-0 opacity-40">·</span>
                  <span
                    data-walkthrough="qbank-verdict"
                    className={`flex shrink-0 items-center gap-1 font-semibold ${questionIsCorrect(session, question, qIdx) ? "text-success" : "text-destructive"}`}
                  >
                    {questionIsCorrect(session, question, qIdx)
                      ? <><Check className="size-3.5" />{t("qbank.session.correct")}</>
                      : <><X className="size-3.5" />{t("qbank.session.incorrect")}</>}
                  </span>
                </>
              )}
            </div>
            <span
              data-walkthrough="qbank-time-spent"
              className={`flex shrink-0 items-center gap-1 font-mono tabular-nums ${qTimeMs == null ? "invisible" : ""}`}
            >
              <Timer className="size-3.5" />
              {qTimeMs != null ? formatMs(qTimeMs) : "0s"}
              <span className="hidden font-sans opacity-60 sm:inline">{t("qbank.session.timeSpent")}</span>
            </span>
          </div>
          {qSubmitted && (
            <p role="status" className="sr-only">
              {t("qbank.choice.resultAnnounce", {
                letter: (question.correctOptions ?? [question.correct])
                  .map((i) => choiceLetter(i, activeItem.lang ?? "en"))
                  .join(", "),
              })}
            </p>
          )}
          {(() => {
            const qTwoCol = twoColMap[qIdx] ?? false;
            return (
              <div
                ref={qIdx === session.current ? choicesRowRef : undefined}
                // Radio semantics, not a row of anonymous buttons: the group
                // carries the question's instruction as its name and each
                // option reports whether it is the selected answer.
                role="radiogroup"
                aria-labelledby={choicesLabelId}
                // Up/Down move between choices (the radio pattern). Left/Right
                // stay bound to previous/next question, which this app treats
                // as the primary navigation in a session.
                onKeyDown={(e) => {
                  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
                  const group = e.currentTarget;
                  const radios = Array.from(group.querySelectorAll<HTMLElement>('[role="radio"]'));
                  const at = radios.indexOf(document.activeElement as HTMLElement);
                  if (at === -1) return;
                  e.preventDefault();
                  e.stopPropagation();
                  const next = e.key === "ArrowDown" ? at + 1 : at - 1;
                  radios[(next + radios.length) % radios.length]?.focus();
                }}
                className={qTwoCol ? "grid grid-cols-2 gap-3" : "space-y-3"}
              >
                {question.choices.map((choice, idx) => {
            const isSelected = qSelected.includes(idx);
            const correctSet = question.correctOptions ?? (question.multiple && question.correct >= 0 ? [question.correct] : [question.correct]);
            const isCorrect = correctSet.includes(idx);
            const showResult = qSubmitted;
            const hasStrikethrough = qStrikethroughs.includes(idx);
            let stateClass = "border-border bg-card hover:border-primary/50 hover:bg-primary/5";
            let letterBg = "border-border bg-background text-muted-foreground";
            let letterContent: React.ReactNode = choiceLetter(idx, activeItem.lang ?? "en");

            if (showResult) {
              if (isCorrect) {
                stateClass = "border-success bg-success-soft";
                letterBg = "bg-success text-success-foreground border-success";
                letterContent = <Check className="size-4" />;
              } else if (isSelected && !isCorrect) {
                stateClass = "border-destructive bg-destructive-soft";
                letterBg = "bg-destructive text-destructive-foreground border-destructive";
                letterContent = <X className="size-4" />;
              } else {
                stateClass = "border-border bg-card opacity-60";
              }
            } else if (isSelected) {
              stateClass = "border-primary bg-primary/5 ring-2 ring-primary/15";
              letterBg = "bg-primary text-primary-foreground border-primary";
            }

            // No entrance animation: choices render already settled so a
            // swiped-in question arrives complete (Instagram-style — the
            // page slide IS the transition). The old per-choice stagger
            // replayed on every navigation (up to ~0.44s for the last
            // choice) and read as sluggish. Selection, reveal, and
            // strikethrough feedback is state-driven and unaffected.
            return (
              <Motion.button
                key={idx}
                data-choice-idx={idx}
                initial={false}
                whileTap={qSubmitted || !interactive ? undefined : { scale: 0.99 }}
                // Never use the native `disabled` attr for the submitted
                // state: disabled buttons swallow click events, so the
                // document-capture eraser listener never sees taps on
                // choice highlights after submit. `aria-disabled` keeps
                // the state exposed while events still dispatch; the
                // onClick guard below is what blocks answer changes.
                disabled={!interactive}
                role="radio"
                aria-checked={isSelected}
                tabIndex={isSelected || (qSelected.length === 0 && idx === 0) ? 0 : -1}
                aria-disabled={qSubmitted || undefined}
                onClick={() => {
                  if (!interactive || qSubmitted) return;
                  if (longPressFired.current) {
                    longPressFired.current = false;
                    return;
                  }
                  selectWithHaptic(idx);
                }}
                onContextMenu={(e) => {
                  if (!interactive) return;
                  e.preventDefault();
                  if (longPressFired.current) {
                    longPressFired.current = false;
                    return;
                  }
                  onToggleStrikethrough(idx);
                }}
                onTouchStart={(e) => interactive && startLongPress(idx, e)}
                onTouchEnd={cancelLongPress}
                onTouchMove={onChoiceTouchMove}
                className={`w-full text-start p-3 sm:p-3.5 rounded-xl border-2 transition-colors flex items-start gap-3 ${stateClass} ${
                  qSubmitted ? "cursor-default" : "cursor-pointer"
                } ${hasStrikethrough ? "opacity-60" : ""} osler-touch-target`}
              >
                <div className={`size-7 ${question.multiple ? "rounded-md" : "rounded-full"} border-2 flex items-center justify-center text-sm font-semibold shrink-0 ${letterBg}`}>
                  {letterContent}
                </div>
                <div
                  className={`flex-1 min-w-0 osler-prose ${quizSettingsState.textAffectsChoices ? "" : "text-[14px] leading-relaxed"} pt-0.5 select-text ${hasStrikethrough ? "line-through text-muted-foreground" : ""}`}
                  style={choiceStyle}
                  dir={dirForContent(activeItem.lang)}
                  lang={activeItem.lang ?? undefined}
                >
                  <MarkdownContent
                    markdown={choice}
                    category={choiceBase.category}
                    packPath={choiceBase.path}
                    highlights={qHighlights}
                    target={`choice-${idx}`}
                  />
                  {imageListOf(question.choiceImages?.[idx]).length > 0 && (
                    <div className="flex flex-col gap-2 mt-2">
                      {imageListOf(question.choiceImages?.[idx]).map((img) => (
                        <ContentImageFigure
                          key={img.src}
                          img={img}
                          category={questionAssetBase(question, activeItem).category}
                          path={questionAssetBase(question, activeItem).path}
                          className="rounded-lg border border-border max-h-[200px] w-auto"
                        />
                      ))}
                    </div>
                  )}
                </div>
                {showResult && (
                  <>
                    {/* Correctness is carried by colour and an icon for sighted
                        users; this is the same fact for everyone else. */}
                    <span className="sr-only">
                      {isCorrect
                        ? t("qbank.choice.correctAnswer")
                        : isSelected
                          ? t("qbank.choice.yourAnswerIncorrect")
                          : t("qbank.choice.notSelected")}
                    </span>
                    <PeerChoicePercent stat={peerStat} idx={idx} optionsCount={question.choices.length} />
                  </>
                )}
              </Motion.button>
            );
                })}
              </div>
            );
          })()}
        </div>
      ) : null}

      {/* Written engine: textarea + grading (interactive only — too complex for previews) */}
      {interactive && qIsWritten && (
        <WrittenEngineView
          contentDir={dirForContent(activeItem.lang)}
          question={question}
          draft={qWrittenDraft}
          examMode={isExamMode}
          hideAIGrading={preview || question.sourceUid === "osler.my-content"}
          submitted={qSubmitted}
          grading={writtenAIGrading === question.id}
          onTextChange={(text) =>
            onWrittenDraftChange(question.id, { ...qWrittenDraft, text })
          }
          onRubricToggle={(idx) => {
            const cur = qWrittenDraft.rubricChecked;
            const next = [...cur];
            while (next.length < (question.rubric?.length ?? 0)) next.push(false);
            next[idx] = !next[idx];
            onWrittenDraftChange(question.id, { ...qWrittenDraft, rubricChecked: next });
          }}
          onGradeAI={() => handleWrittenAIGrade(question, qWrittenDraft)}
          onGradeManual={() => {
            // A rubric marks this answer, so the saved mark is the rubric's,
            // not "there is text in the box". Same call the rail makes.
            const eval_ = createManualEvaluation(
              qWrittenDraft.text,
              (photoImages[question.id]?.length ?? 0) > 0,
              rubricVerdict(question.rubric, qRubricState, question.maxScore),
            );
            onWrittenDraftChange(question.id, {
              ...qWrittenDraft,
              submitted: true,
              evaluation: eval_,
            });
          }}
          onPassFail={(v) => {
            const ev = qWrittenDraft.evaluation;
            if (!ev) {
              const manual = createManualEvaluation(qWrittenDraft.text, (photoImages[question.id]?.length ?? 0) > 0);
              manual.manualVerdict = v;
              manual.passed = v === "pass";
              onWrittenDraftChange(question.id, {
                ...qWrittenDraft,
                submitted: true,
                evaluation: manual,
              });
            } else {
              onWrittenDraftChange(question.id, {
                ...qWrittenDraft,
                evaluation: { ...ev, manualVerdict: v, passed: v === "pass" },
              });
            }
          }}
          onChildTextChange={(childIdx, text) => {
            const childAnswers = [...(qWrittenDraft.childAnswers ?? [])];
            while (childAnswers.length <= childIdx) childAnswers.push("");
            childAnswers[childIdx] = text;
            onWrittenDraftChange(question.id, { ...qWrittenDraft, childAnswers });
          }}
          onChildGradeAI={(childIdx) => handleWrittenChildAIGrade(question, qWrittenDraft, childIdx)}
          onChildGradeManual={(childIdx) => {
            const childAns = qWrittenDraft.childAnswers?.[childIdx] ?? "";
            const eval_ = createManualEvaluation(childAns);
            const childEvals = [...(qWrittenDraft.childEvaluations ?? [])];
            childEvals[childIdx] = eval_;
            onWrittenDraftChange(question.id, { ...qWrittenDraft, childEvaluations: childEvals });
          }}
          onChildPassFail={(childIdx, v) => {
            const childEvals = [...(qWrittenDraft.childEvaluations ?? [])];
            const ev = childEvals[childIdx];
            if (ev) {
              childEvals[childIdx] = { ...ev, manualVerdict: v, passed: v === "pass" };
              onWrittenDraftChange(question.id, { ...qWrittenDraft, childEvaluations: childEvals });
            }
          }}
          onPhotoAdd={(dataUrl) =>
            setPhotoImages((prev) => ({
              ...prev,
              [question.id]: [...(prev[question.id] ?? []), dataUrl],
            }))
          }
          onPhotoRemove={(idx) =>
            setPhotoImages((prev) => ({
              ...prev,
              [question.id]: (prev[question.id] ?? []).filter((_, i) => i !== idx),
            }))
          }
          photos={photoImages[question.id] ?? []}
          childGrading={writtenChildGrading && writtenChildGrading.qId === question.id ? writtenChildGrading.childIdx : null}
        />
      )}

      {/* OSCE engine: red flags + differential + rubric (interactive only) */}
      {interactive && session.engine === "osce" && (
        <OsceEngineView
          contentDir={dirForContent(activeItem.lang)}
          question={question}
          rubricState={qRubricState}
          submitted={qSubmitted}
          onRubricToggle={(idx) => onRubricToggle(question.id, idx)}
        />
      )}

      {/* Flashcard: rating buttons (after reveal, interactive only) */}
      {interactive && session.engine === "flashcard" && qSubmitted && (
        <div className="mt-6">
          <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-2">
            {t("qbank.written.rateCard")}
          </h4>
          <div className="grid grid-cols-3 gap-2">
            <button
              onClick={() => onRate(question.id, "hard")}
              className={`px-3 py-2 rounded-lg text-sm font-medium border-2 transition-[color,background-color,border-color,box-shadow,transform] ${
                qRating === "hard"
                  ? "border-destructive bg-destructive-soft text-destructive"
                  : "border-border hover:border-destructive/40"
              }`}
            >
              <X className="size-4 mx-auto mb-1" />
              {t("flash.session.rateHard")}
            </button>
            <button
              onClick={() => onRate(question.id, "unknown")}
              className={`px-3 py-2 rounded-lg text-sm font-medium border-2 transition-[color,background-color,border-color,box-shadow,transform] ${
                qRating === "unknown"
                  ? "border-warning bg-warning-soft text-warning"
                  : "border-border hover:border-warning/40"
              }`}
            >
              <Eye className="size-4 mx-auto mb-1" />
              {t("qbank.session.review")}
            </button>
            <button
              onClick={() => onRate(question.id, "easy")}
              className={`px-3 py-2 rounded-lg text-sm font-medium border-2 transition-[color,background-color,border-color,box-shadow,transform] ${
                qRating === "easy"
                  ? "border-success bg-success-soft text-success"
                  : "border-border hover:border-success/40"
              }`}
            >
              <Check className="size-4 mx-auto mb-1" />
              {t("flash.session.rateEasy")}
            </button>
          </div>
        </div>
      )}

      {/* ── Inline explanation (continuous mode only) ──────────────
          In continuous mode the explanation lives INSIDE the page so
          the user can drag from it to scroll/snap. In split mode it
          lives in the right column (handled separately below).
          Only rendered for the current (interactive) card to avoid
          spoiling the next question's answer. Uses per-question state
          (qSubmitted, qSelected, qHighlights, qWrittenDraft) so it's
          accurate for any question index.
          Spacing: mt-3 (tight, not mt-6), border-t border-border
          (soft separator), py-3 sm:py-4 (compact on mobile). */}
      {interactive && !qSubmitted && session.d1Grading?.[qIdx] && (
        <div className="mt-3 border-t border-border bg-muted/20 py-3 sm:py-4 px-4 sm:px-6 lg:px-8 -me-1 rounded-lg" role="status" aria-live="polite">
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            {t("qbank.banks.grading")}
          </div>
        </div>
      )}

      {interactive && qSubmitted && !useSplitExplanation && (
        <div className="mt-3 border-t border-border bg-muted/20 py-3 sm:py-4 px-4 sm:px-6 lg:px-8 -me-1 rounded-lg">
          <div className={contentAlignClass}>
            {qIsWritten ? (
              <WrittenEvaluationPanel
                draft={qWrittenDraft}
                question={question}
                rubricState={qRubricState}
                item={activeItem}
                lang={activeItem.lang ?? "en"}
                highlights={qHighlights}
                onRubricToggle={(idx) => onRubricToggle(question.id, idx)}
                onPassFail={(v) => {
                  const ev = qWrittenDraft.evaluation;
                  if (!ev) {
                    const manual = createManualEvaluation(qWrittenDraft.text, (photoImages[question.id]?.length ?? 0) > 0);
                    manual.manualVerdict = v;
                    manual.passed = v === "pass";
                    onWrittenDraftChange(question.id, {
                      ...qWrittenDraft,
                      submitted: true,
                      evaluation: manual,
                    });
                  } else {
                    onWrittenDraftChange(question.id, {
                      ...qWrittenDraft,
                      evaluation: { ...ev, manualVerdict: v, passed: v === "pass" },
                    });
                  }
                }}
                onChildPassFail={(childIdx, v) => {
                  const childEvals = [...(qWrittenDraft.childEvaluations ?? [])];
                  const ev = childEvals[childIdx];
                  if (ev) {
                    childEvals[childIdx] = { ...ev, manualVerdict: v, passed: v === "pass" };
                    onWrittenDraftChange(question.id, { ...qWrittenDraft, childEvaluations: childEvals });
                  }
                }}
              />
            ) : (
              <ExplanationCard q={question} selected={qSelected} nonMcq={!qIsMCQ} highlights={qHighlights} packUid={activeItem.uid} questionIdx={qIdx} lang={activeItem.lang ?? "en"} item={activeItem} />
            )}
          </div>
        </div>
      )}

      {/* Non-MCQ explanation panel — exam mode (not tutor).
          Shown inline in continuous mode for non-MCQ questions. */}
      {interactive && qSubmitted && !qIsMCQ && session.mode !== "tutor" && !useSplitExplanation && (
        <div className="mt-3 border-t border-border bg-muted/20 py-3 sm:py-4 px-4 sm:px-6 lg:px-8 -me-1 rounded-lg">
          <div className={contentAlignClass}>
            {qIsWritten ? (
              <WrittenEvaluationPanel
                draft={qWrittenDraft}
                question={question}
                rubricState={qRubricState}
                item={activeItem}
                lang={activeItem.lang ?? "en"}
                highlights={qHighlights}
                onRubricToggle={(idx) => onRubricToggle(question.id, idx)}
                onPassFail={(v) => {
                  const ev = qWrittenDraft.evaluation;
                  if (!ev) {
                    const manual = createManualEvaluation(qWrittenDraft.text, (photoImages[question.id]?.length ?? 0) > 0);
                    manual.manualVerdict = v;
                    manual.passed = v === "pass";
                    onWrittenDraftChange(question.id, {
                      ...qWrittenDraft,
                      submitted: true,
                      evaluation: manual,
                    });
                  } else {
                    onWrittenDraftChange(question.id, {
                      ...qWrittenDraft,
                      evaluation: { ...ev, manualVerdict: v, passed: v === "pass" },
                    });
                  }
                }}
              />
            ) : (
              <ExplanationCard q={question} selected={undefined} nonMcq highlights={qHighlights} packUid={activeItem.uid} questionIdx={qIdx} lang={activeItem.lang ?? "en"} item={activeItem} />
            )}
          </div>
        </div>
      )}
    </div>
  );
}
