"use client";

import * as React from "react";
import { CheckCircle2, ImagePlus, Plus, Trash2, Tags } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { cn } from "@/lib/utils";
import { AnimatedDisclosure } from "@/components/osler/ui-primitives";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { StructuredEditorProps, Field, CollapseContext, questionSnippet, useCollapseState, useFocusScroll, FOCUS_RING_CLASS, ListToolbar, arrayMove, ItemRow, OptionsPreview, TagListField, ImageListField, MilkdownEditor, ChaptersEditor, rowKey, useListActions, useRowKeys } from "./shared";
import { freshId } from "@/components/osler/admin/editors/item-clipboard";
import { PassagesEditor } from "./bank-editor";
import { EmqsEditor } from "./emq-editor";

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

export function QuizEditor({ value, onChange, readOnly, r2KeyBase, rawR2Key, hideChapters, hideEmqs, focusId, twoColumn = true }: StructuredEditorProps & { hideEmqs?: boolean }) {
  const { t } = useI18n();
  const dndScope = React.useId();
  const questions: any[] = Array.isArray(value?.questions) ? value.questions : [];
  const keys = useRowKeys(questions);
  // Hooks must run before the passages early-return below — the value shape
  // can change between renders, and a conditional hook crashes React.
  const focusIndex = focusId ? questions.findIndex((q) => q?.id === focusId) : -1;
  const collapseState = useCollapseState(
    keys,
    focusIndex >= 0 ? keys[focusIndex] : undefined,
  );
  useFocusScroll(focusIndex >= 0 ? focusId : null);

  // Stable list mutations: `onChange` from the parent is the only dep, so
  // row callbacks keep identity while untouched questions keep item
  // identity (map-preserve) — memoized rows below then skip re-render.
  const onChangeRef = React.useRef(onChange);
  onChangeRef.current = onChange;
  const valueRef = React.useRef(value);
  valueRef.current = value;
  const update = React.useCallback((next: any[]) => {
    onChangeRef.current({ ...valueRef.current, questions: next });
  }, []);
  const questionsRef = React.useRef(questions);
  questionsRef.current = questions;
  const addQuestion = React.useCallback(() => {
    const qs = questionsRef.current;
    update([
      ...qs,
      {
        id: freshId("q"),
        question: "",
        options: ["", "", "", ""],
        correct: 0,
        explanation: "",
        tags: [],
        difficulty: 2,
      },
    ]);
  }, [update]);
  const moveQuestion = React.useCallback((i: number, delta: number) => {
    const qs = questionsRef.current;
    const j = i + delta;
    if (j < 0 || j >= qs.length) return;
    const next = [...qs];
    [next[i], next[j]] = [next[j], next[i]];
    update(next);
  }, [update]);
  const removeQuestion = React.useCallback((i: number) => {
    update(questionsRef.current.filter((_, idx) => idx !== i));
  }, [update]);
  const patchQuestion = React.useCallback((i: number, patch: any) => {
    update(questionsRef.current.map((q, idx) => (idx === i ? { ...q, ...patch } : q)));
  }, [update]);
  const handleDragReorder = React.useCallback((from: number, to: number) => {
    update(arrayMove(questionsRef.current, from, to));
  }, [update]);
  const { rowActions, pasteIntoList, canPaste, pasteBusy } = useListActions({
    kind: "question",
    idPrefix: "q",
    items: questions,
    onChange: update,
    readOnly,
  });
  const addLabel = t("admin.content.editor.addQuestion");

  if (Array.isArray(value?.passages)) {
    return (
      <div className="space-y-4">
        <PassagesEditor value={value} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} focusId={focusId} twoColumn={twoColumn} />
        {!hideEmqs && <EmqsEditor value={value} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} focusId={focusId} />}
      </div>
    );
  }

  return (
    <CollapseContext.Provider value={collapseState}>
      <div className="space-y-2">
        {!hideChapters && <ChaptersEditor value={value} onChange={onChange} readOnly={readOnly} />}
        <ListToolbar onAdd={addQuestion} addLabel={addLabel} readOnly={readOnly} showCollapseControls onPaste={pasteIntoList} canPaste={canPaste} pasteBusy={pasteBusy} />
        {questions.length === 0 ? (
          <p className="text-sm text-muted-foreground text-center py-6">{t("admin.structured.noQuestions")}</p>
        ) : (
          <div className={cn("grid grid-cols-1 gap-1.5 items-start", twoColumn && "2xl:grid-cols-2")}>
          {questions.map((q, i) => (
            <QuestionRow
              key={keys[i] ?? rowKey(q)}
              q={q}
              index={i}
              total={questions.length}
              rowId={keys[i] ?? rowKey(q)}
              rowActionProps={rowActions(i, q)}
              focused={focusIndex === i}
              readOnly={readOnly}
              dragScope={dndScope}
              onMove={moveQuestion}
              onRemove={removeQuestion}
              onPatch={patchQuestion}
              onDragReorder={handleDragReorder}
              r2KeyBase={r2KeyBase}
              rawR2Key={rawR2Key}
            />
          ))}
          </div>
      )}
        {!hideEmqs && <EmqsEditor value={value} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} focusId={focusId} />}
      </div>
    </CollapseContext.Provider>
  );
}

/**
 * Memoized single question row. Receives the stable `q` object identity —
 * untouched rows skip re-render when another row is edited (parent patches
 * map-preserve refs). All callbacks are stable (index-arg form), so props
 * compare equal for every row except the edited one.
 */
const QuestionRow = React.memo(function QuestionRow({
  q,
  index: i,
  total,
  rowId,
  rowActionProps,
  focused,
  readOnly,
  dragScope,
  onMove,
  onRemove,
  onPatch,
  onDragReorder,
  r2KeyBase,
  rawR2Key,
}: {
  q: any;
  index: number;
  total: number;
  rowId: string;
  rowActionProps: Record<string, any>;
  focused: boolean;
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
  const handleChoices = React.useCallback((options: any[], correct: number) => onPatch(i, { options, correct }), [onPatch, i]);
  const title = React.useMemo(
    () => `${t("admin.content.editor.question", { n: i + 1 })}${questionSnippet(q)}`,
    [t, i, q],
  );
  const preview = React.useMemo(() => <OptionsPreview item={q} />, [q]);
  const stemValue = q.question ?? q.stem ?? "";
  const explanationValue = q.explanation ?? "";
  const choicesValue = q.options ?? q.choices ?? [];
  const tagsValue = q.tags ?? [];
  const chapterValue = q.chapter ?? q.chapterId ?? "";
  const hasImages = !!(q.images || q.choiceImages || q.explanationImages);
  const useChapterId = !!(q.chapterId && !q.chapter);
  return (
    <div
      data-focus-id={q?.id ?? undefined}
      className={cn(focused && `rounded-lg ${FOCUS_RING_CLASS}`)}
    >
      <ItemRow
        index={i}
        total={total}
        {...rowActionProps}
        itemId={rowId}
        onMove={handleMove}
        onRemove={handleRemove}
        readOnly={readOnly}
        dragScope={dragScope}
        onDragReorder={onDragReorder}
        title={title}
        collapsible
        collapsedPreview={preview}
      >
            <Field label="ID">
              <Input
                value={q.id ?? ""}
                onChange={(e) => onPatch(i, { id: e.target.value })}
                readOnly={readOnly}
                className="font-mono text-xs h-8"
                placeholder="q-001"
              />
            </Field>
            <Field label={t("admin.content.editor.stem")} hint="Markdown supported">
              <MilkdownEditor
  value={stemValue}
  onChange={(v) => onPatch(i, { question: v, stem: v })}
  readOnly={readOnly}
  r2KeyBase={r2KeyBase}
  rawR2Key={rawR2Key}
  className="min-h-[120px]"
  placeholder={t("admin.structured.questionTextHint")}
/>
            </Field>
            <ChoicesEditor
              choices={choicesValue}
              correct={q.correct}
              onChange={handleChoices}
              readOnly={readOnly}
            />
            <Field label={t("admin.content.editor.explanation")} hint="Markdown supported">
              <MilkdownEditor
  value={explanationValue}
  onChange={(v) => onPatch(i, { explanation: v })}
  readOnly={readOnly}
  r2KeyBase={r2KeyBase}
  rawR2Key={rawR2Key}
  className="min-h-[120px]"
/>
            </Field>
            {/* Images section — collapsed by default; auto-expands for
                questions that already carry images. */}
            <AnimatedDisclosure
              label={t("admin.structured.images")}
              icon={ImagePlus}
              defaultOpen={hasImages}
            >
              <div className="space-y-2">
                <ImageListField
                  label="Stem image(s)"
                  images={q.images}
                  onChange={(v) => onPatch(i, { images: v })}
                  readOnly={readOnly}
                  r2KeyBase={r2KeyBase}
                  rawR2Key={rawR2Key}
                  hint="ecg.png, images/ecg.png, or an https:// CDN URL"
                />
                <ChoiceImagesEditor
                  choices={choicesValue}
                  choiceImages={q.choiceImages}
                  onChange={(v) => onPatch(i, { choiceImages: v })}
                  readOnly={readOnly}
                  r2KeyBase={r2KeyBase}
                  rawR2Key={rawR2Key}
                />
                <ImageListField
                  label="Explanation image(s)"
                  images={q.explanationImages}
                  onChange={(v) => onPatch(i, { explanationImages: v })}
                  readOnly={readOnly}
                  r2KeyBase={r2KeyBase}
                  rawR2Key={rawR2Key}
                  hint="ecg.png, images/ecg.png, or an https:// CDN URL"
                />
              </div>
            </AnimatedDisclosure>
            <TagListField
              label="Tags"
              tags={tagsValue}
              onChange={(v) => onPatch(i, { tags: v })}
              readOnly={readOnly}
            />
            <Field label="Difficulty (1-5)">
              <Input
                type="number"
                min={1}
                max={5}
                value={q.difficulty ?? 2}
                onChange={(e) => onPatch(i, { difficulty: Number(e.target.value) })}
                readOnly={readOnly}
                className="w-24 h-8"
              />
            </Field>
            <Field label={t("admin.structured.chapterRef")} hint="Matches a chapter id or title above">
              <Input
                value={chapterValue}
                onChange={(e) => {
                  const v = e.target.value || undefined;
                  onPatch(i, useChapterId ? { chapterId: v } : { chapter: v });
                }}
                readOnly={readOnly}
                placeholder="ch-001"
                className="h-8"
              />
            </Field>
      </ItemRow>
    </div>
  );
});

export const ChoicesEditor = React.memo(function ChoicesEditor({
  choices,
  correct,
  onChange,
  readOnly,
}: {
  choices: any[];
  correct: number;
  onChange: (choices: any[], correct: number) => void;
  readOnly?: boolean;
}) {
  const { t } = useI18n();
  // Normalize: each choice may be either a string or { text, correct }.
  const strings: string[] = choices.map((c) => (typeof c === "string" ? c : c?.text ?? ""));

  function addChoice() {
    onChange([...strings, ""], correct);
  }
  function patchChoice(i: number, v: string) {
    onChange(strings.map((s, idx) => (idx === i ? v : s)), correct);
  }
  function removeChoice(i: number) {
    const next = strings.filter((_, idx) => idx !== i);
    let nextCorrect = correct;
    if (correct === i) nextCorrect = 0;
    else if (correct > i) nextCorrect -= 1;
    onChange(next, nextCorrect);
  }
  function setCorrect(i: number) {
    onChange(strings, i);
  }

  return (
    <Field label={t("admin.content.editor.choices")}>
      <div className="space-y-1.5">
        {strings.map((c, i) => (
          <div key={i} className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => !readOnly && setCorrect(i)}
              disabled={readOnly}
              className={cn(
                "size-7 rounded-full border flex items-center justify-center shrink-0 transition-colors",
                correct === i
                  ? "bg-success border-success text-success-foreground"
                  : "border-border text-transparent hover:border-success/50",
              )}
              aria-label={correct === i ? t("admin.structured.correctAnswer") : t("admin.structured.markAsCorrect")}
              title={correct === i ? t("admin.structured.correctAnswer") : t("admin.structured.markAsCorrect")}
            >
              {correct === i && <CheckCircle2 className="size-3.5" />}
            </button>
            <Input
              value={c}
              onChange={(e) => patchChoice(i, e.target.value)}
              readOnly={readOnly}
              className="flex-1"
              placeholder={`Option ${i + 1}`}
            />
            {!readOnly && (
              <Button
                size="iconSm"
                variant="ghost"
                className="text-destructive hover:text-destructive hover:bg-destructive/10"
                onClick={() => removeChoice(i)}
              >
                <Trash2 className="size-3.5" />
              </Button>
            )}
          </div>
        ))}
        {!readOnly && (
          <Button size="sm" variant="ghost" onClick={addChoice} className="text-xs">
            <Plus className="size-3 me-1" />
            Add choice
          </Button>
        )}
      </div>
    </Field>
  );
});

export const ChoiceImagesEditor = React.memo(function ChoiceImagesEditor({
  choices,
  choiceImages,
  onChange,
  readOnly,
  r2KeyBase,
  rawR2Key,
}: {
  choices: any[];
  choiceImages: any[] | undefined;
  onChange: (next: any[]) => void;
  readOnly?: boolean;
  r2KeyBase?: string;
  rawR2Key?: string;
}) {
  // Always pad to choices.length
  const arr = React.useMemo(() => {
    const base = Array.isArray(choiceImages) ? [...choiceImages] : [];
    while (base.length < choices.length) base.push(undefined);
    return base.slice(0, choices.length);
  }, [choiceImages, choices.length]);

  return (
    <Field label="Per-choice image(s)">
      <div className="space-y-2">
        {arr.map((im, i) => (
          <div key={i} className="border-s-2 border-border ps-2">
            <div className="text-xs font-medium mb-1 text-muted-foreground">Choice {i + 1}</div>
            <ImageListField
              label=""
              images={im}
              onChange={(v) => {
                const next = [...arr];
                next[i] = v;
                onChange(next);
              }}
              readOnly={readOnly}
              r2KeyBase={r2KeyBase}
              rawR2Key={rawR2Key}
            />
          </div>
        ))}
      </div>
    </Field>
  );
});

// ── Passages editor (quiz mode + bank mode) ────────────────────────────────