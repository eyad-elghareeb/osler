"use client";

import * as React from "react";
import { useI18n } from "@/components/osler/i18n-provider";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";
import { StructuredEditorProps, Field, SectionLabel, CollapseContext, itemSnippet, useCollapseState, useFocusScroll, FOCUS_RING_CLASS, ListToolbar, ItemRow, MilkdownEditor, ChaptersEditor, rowKey, useListActions, useRowKeys, useListMutations } from "./shared";
import { freshId } from "@/components/osler/admin/editors/item-clipboard";
import { QuizEditor, QuestionRow } from "./quiz-editor";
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

export function PassagesEditor({ value, onChange, readOnly, r2KeyBase, rawR2Key, focusId, twoColumn = true }: StructuredEditorProps) {
  const { t } = useI18n();
  const dndScope = React.useId();
  const passages: any[] = Array.isArray(value?.passages) ? value.passages : [];
  const keys = useRowKeys(passages);
  // A deep link may target a passage id or a nested question id.
  const focusPassageIndex = focusId
    ? passages.findIndex((p) => p?.id === focusId || (Array.isArray(p?.questions) && p.questions.some((q: any) => q?.id === focusId)))
    : -1;
  const collapseState = useCollapseState(
    keys,
    focusPassageIndex >= 0 ? keys[focusPassageIndex] : undefined,
  );
  // Only scroll at this level when the passage itself is the target — nested
  // question targets are scrolled by the inner QuizEditor once mounted.
  const passageItselfFocused = focusId && passages[focusPassageIndex]?.id === focusId;
  useFocusScroll(passageItselfFocused ? focusId : null);

  // Stable list mutations ride refs (see useListMutations): row callbacks
  // keep identity while untouched passages keep item identity
  // (map-preserve) — memoized rows below then skip re-render.
  const { update, patch: patchPassage, move: movePassage, remove: removePassage, reorder: handleDragReorder, getItems } = useListMutations(value, onChange, "passages");
  const addPassage = React.useCallback(() => {
    update([
      ...getItems(),
      { id: freshId("p"), content: "", questions: [] },
    ]);
  }, [update, getItems]);
  const { rowActions, pasteIntoList, canPaste, pasteBusy } = useListActions({
    kind: "passage",
    idPrefix: "p",
    items: passages,
    onChange: update,
    readOnly,
  });

  return (
    <CollapseContext.Provider value={collapseState}>
      <div className="space-y-2">
        <ListToolbar onAdd={addPassage} addLabel={t("admin.structured.addPassage")} readOnly={readOnly} showCollapseControls onPaste={pasteIntoList} canPaste={canPaste} pasteBusy={pasteBusy} />
        {passages.length === 0 ? (
          <p className="text-sm text-muted-foreground text-center py-6">{t("admin.structured.noPassages")}</p>
        ) : (
        passages.map((p, i) => (
          <PassageRow
            key={keys[i] ?? rowKey(p)}
            p={p}
            index={i}
            total={passages.length}
            rowId={keys[i] ?? rowKey(p)}
            rowActions={rowActions}
            focused={focusPassageIndex === i && !!passageItselfFocused}
            readOnly={readOnly}
            dragScope={dndScope}
            onMove={movePassage}
            onRemove={removePassage}
            onPatch={patchPassage}
            onDragReorder={handleDragReorder}
            r2KeyBase={r2KeyBase}
            rawR2Key={rawR2Key}
            focusId={focusId}
            twoColumn={twoColumn}
          />
      )))}
      </div>
    </CollapseContext.Provider>
  );
}

/**
 * Memoized single passage row. Receives the stable `p` object identity —
 * untouched rows skip re-render when another row is edited (parent patches
 * map-preserve refs). All callbacks are stable (index-arg form), so props
 * compare equal for every row except the edited one. Calls rowActions(i, p)
 * during its OWN render (each call builds a fresh object, so the parent
 * must NOT pre-call it: that would break memo comparison for every row).
 */
export const PassageRow = React.memo(function PassageRow({
  p,
  index: i,
  total,
  rowId,
  rowActions,
  focused,
  readOnly,
  dragScope,
  onMove,
  onRemove,
  onPatch,
  onDragReorder,
  r2KeyBase,
  rawR2Key,
  focusId,
  twoColumn,
}: {
  p: any;
  index: number;
  total: number;
  rowId: string;
  /** Stable factory from useListActions — called during this row's own
   *  render (each call builds a fresh object, so the parent must NOT
   *  pre-call it: that would break memo comparison for every row). */
  rowActions: (index: number, item: any) => Record<string, any>;
  focused: boolean;
  readOnly?: boolean;
  dragScope: string;
  onMove: (i: number, delta: number) => void;
  onRemove: (i: number) => void;
  onPatch: (i: number, patch: any) => void;
  onDragReorder: (from: number, to: number) => void;
  r2KeyBase?: string;
  rawR2Key?: string;
  focusId?: string | null;
  twoColumn?: boolean;
}) {
  const { t } = useI18n();
  const handleMove = React.useCallback((d: number) => onMove(i, d), [onMove, i]);
  const handleRemove = React.useCallback(() => onRemove(i), [onRemove, i]);
  const handleQuestions = React.useCallback((v: any) => onPatch(i, { questions: v.questions }), [onPatch, i]);
  const title = React.useMemo(
    () => `${t("admin.structured.passage", { n: i + 1 })}${itemSnippet(p, ["content", "stem"])}`,
    [t, i, p],
  );
  const contentValue = p.content ?? p.stem ?? "";
  const chapterValue = p.chapter ?? p.chapterId ?? "";
  const useChapterId = !!(p.chapterId && !p.chapter);
  return (
    <div
      data-focus-id={p?.id ?? undefined}
      className={cn(focused && `rounded-lg ${FOCUS_RING_CLASS}`)}
    >
      <ItemRow
        index={i}
        total={total}
        {...rowActions(i, p)}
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
            value={p.id ?? ""}
            onChange={(e) => onPatch(i, { id: e.target.value })}
            readOnly={readOnly}
            className="font-mono text-xs"
          />
        </Field>
        <Field label={t("admin.structured.passageText")} hint="Markdown supported">
          <MilkdownEditor
            value={contentValue}
            onChange={(v) => onPatch(i, { content: v, stem: v })}
            readOnly={readOnly}
            r2KeyBase={r2KeyBase}
            rawR2Key={rawR2Key}
            className="min-h-[120px]"
          />
        </Field>
        <Field label={t("admin.structured.chapterRef")} hint="Assigns the whole passage to a chapter">
          <Input
            value={chapterValue}
            onChange={(e) => {
              const v = e.target.value || undefined;
              onPatch(i, useChapterId ? { chapterId: v } : { chapter: v });
            }}
            readOnly={readOnly}
            placeholder="ch-001"
          />
        </Field>
        <Field label={t("admin.structured.questions")}>
          <QuizEditor
            value={{ questions: p.questions ?? [] }}
            onChange={handleQuestions}
            readOnly={readOnly}
            r2KeyBase={r2KeyBase}
            rawR2Key={rawR2Key}
            focusId={focusId}
            twoColumn={twoColumn}
          />
        </Field>
      </ItemRow>
    </div>
  );
});

// ── Flashcard editor (basic + cloze + subdecks) ────────────────────────────

export function BankEditor({ value, onChange, readOnly, r2KeyBase, rawR2Key, hideChapters, focusId, twoColumn = true }: StructuredEditorProps) {
  const { t } = useI18n();
  const hasPassages = Array.isArray(value?.passages) && value.passages.length > 0;
  const hasFlatQuestions = Array.isArray(value?.questions) && value.questions.length > 0;
  const passthrough = { readOnly, r2KeyBase, rawR2Key, focusId, twoColumn };

  // Chapters stay visible in every shape — the section edits value.chapters
  // directly and preserves all other keys.
  const chapters = <ChaptersEditor value={value} onChange={onChange} readOnly={readOnly} />;
  const emqs = <EmqsEditor value={value} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} focusId={focusId} />;

  // If only passages (classic mode), delegate to PassagesEditor
  if (hasPassages && !hasFlatQuestions) {
    return (
      <div className="space-y-4">
        {!hideChapters && chapters}
        <PassagesEditor value={value} onChange={onChange} {...passthrough} />
        {emqs}
      </div>
    );
  }

  // If only flat questions, render them directly with the bank question shape
  if (!hasPassages && hasFlatQuestions) {
    return (
      <div className="space-y-4">
        {!hideChapters && chapters}
        <BankFlatQuestionsEditor value={value} onChange={onChange} {...passthrough} />
        {emqs}
      </div>
    );
  }

  // Both passages and flat questions — render in sections
  return (
    <div className="space-y-4">
      {!hideChapters && chapters}
      {hasPassages && (
        <div>
          <SectionLabel>{t("admin.structured.passages")}</SectionLabel>
          <PassagesEditor value={value} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} />
        </div>
      )}
      {hasFlatQuestions && (
        <div>
          <SectionLabel>{t("admin.structured.standaloneQuestions")}</SectionLabel>
          <BankFlatQuestionsEditor value={value} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} />
        </div>
      )}
      {emqs}
    </div>
  );
}

// ── Flat questions editor for bank files without passages ─────────────────
export function BankFlatQuestionsEditor({ value, onChange, readOnly, r2KeyBase, rawR2Key, focusId, twoColumn = true }: StructuredEditorProps) {
  const { t } = useI18n();
  const dndScope = React.useId();
  const questions: any[] = Array.isArray(value?.questions) ? value.questions : [];
  const keys = useRowKeys(questions);
  const focusIndex = focusId ? questions.findIndex((q) => q?.id === focusId) : -1;
  const collapseState = useCollapseState(
    keys,
    focusIndex >= 0 ? keys[focusIndex] : undefined,
  );
  useFocusScroll(focusIndex >= 0 ? focusId : null);

  // Stable list mutations ride refs (see useListMutations): row callbacks
  // keep identity while untouched questions keep item identity
  // (map-preserve) — memoized rows below then skip re-render.
  const { update, patch: patchQuestion, move: moveQuestion, remove: removeQuestion, reorder: handleDragReorder, getItems } = useListMutations(value, onChange, "questions");
  const addQuestion = React.useCallback(() => {
    update([
      ...getItems(),
      {
        id: freshId("bq"),
        question: "",
        options: ["", "", "", ""],
        correct: 0,
        explanation: "",
        tags: [],
        difficulty: 2,
      },
    ]);
  }, [update, getItems]);
  const { rowActions, pasteIntoList, canPaste, pasteBusy } = useListActions({
    kind: "question",
    idPrefix: "bq",
    items: questions,
    onChange: update,
    readOnly,
  });

  return (
    <CollapseContext.Provider value={collapseState}>
      <div className="space-y-2">
        <ListToolbar onAdd={addQuestion} addLabel={t("admin.content.editor.addQuestion")} readOnly={readOnly} showCollapseControls onPaste={pasteIntoList} canPaste={canPaste} pasteBusy={pasteBusy} />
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
              rowActions={rowActions}
              focused={focusIndex === i}
              readOnly={readOnly}
              dragScope={dndScope}
              onMove={moveQuestion}
              onRemove={removeQuestion}
              onPatch={patchQuestion}
              onDragReorder={handleDragReorder}
              r2KeyBase={r2KeyBase}
              rawR2Key={rawR2Key}
              idPlaceholder="bq-001"
              withChoiceImages={false}
            />
          ))}
          </div>
        )}
      </div>
    </CollapseContext.Provider>
  );
}

// ── Editor Navigator — compact question grid for quick jumping ────────────
// Similar to the QuestionNavigatorSheet in qbank mobile quiz UI.
// Shows a small floating panel with a grid of numbered cells that
// scroll the corresponding ItemRow into view.
