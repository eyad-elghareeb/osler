"use client";

import * as React from "react";
import { ImagePlus, Tags } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { Input } from "@/components/ui/input";
import { AnimatedDisclosure } from "@/components/osler/ui-primitives";
import { StructuredEditorProps, Field, SectionLabel, CollapseContext, questionSnippet, itemSnippet, useCollapseState, useFocusScroll, FOCUS_RING_CLASS, ListToolbar, arrayMove, ItemRow, OptionsPreview, TagListField, ImageListField, MilkdownEditor, ChaptersEditor, rowKey, useListActions } from "./shared";
import { freshId } from "@/components/osler/admin/editors/item-clipboard";
import { QuizEditor, ChoicesEditor } from "./quiz-editor";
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
  // A deep link may target a passage id or a nested question id.
  const focusPassageIndex = focusId
    ? passages.findIndex((p) => p?.id === focusId || (Array.isArray(p?.questions) && p.questions.some((q: any) => q?.id === focusId)))
    : -1;
  const collapseState = useCollapseState(
    passages.map(rowKey),
    focusPassageIndex >= 0 ? rowKey(passages[focusPassageIndex]) : undefined,
  );
  // Only scroll at this level when the passage itself is the target — nested
  // question targets are scrolled by the inner QuizEditor once mounted.
  const passageItselfFocused = focusId && passages[focusPassageIndex]?.id === focusId;
  useFocusScroll(passageItselfFocused ? focusId : null);

  function update(next: any[]) {
    onChange({ ...value, passages: next });
  }
  const { rowActions, pasteIntoList, canPaste, pasteBusy } = useListActions({
    kind: "passage",
    idPrefix: "p",
    items: passages,
    onChange: update,
    readOnly,
  });

  function addPassage() {
    update([
      ...passages,
      { id: freshId("p"), content: "", questions: [] },
    ]);
  }
  function patchPassage(i: number, patch: any) {
    update(passages.map((p, idx) => (idx === i ? { ...p, ...patch } : p)));
  }
  function removePassage(i: number) {
    update(passages.filter((_, idx) => idx !== i));
  }
  function movePassage(i: number, delta: number) {
    const j = i + delta;
    if (j < 0 || j >= passages.length) return;
    const next = [...passages];
    [next[i], next[j]] = [next[j], next[i]];
    update(next);
  }

  return (
    <CollapseContext.Provider value={collapseState}>
      <div className="space-y-3">
        <ListToolbar onAdd={addPassage} addLabel={t("admin.structured.addPassage")} readOnly={readOnly} showCollapseControls onPaste={pasteIntoList} canPaste={canPaste} pasteBusy={pasteBusy} />
        {passages.length === 0 ? (
          <p className="text-sm text-muted-foreground text-center py-6">{t("admin.structured.noPassages")}</p>
        ) : (
        passages.map((p, i) => (
          <div
            key={rowKey(p)}
            data-focus-id={p?.id ?? undefined}
            className={focusPassageIndex === i && passageItselfFocused ? `rounded-lg ${FOCUS_RING_CLASS}` : undefined}
          >
          <ItemRow
            index={i}
            total={passages.length}
            {...rowActions(i, p)}
            onMove={(d) => movePassage(i, d)}
            onRemove={() => removePassage(i)}
            readOnly={readOnly}
            dragScope={dndScope}
            onDragReorder={(from, to) => update(arrayMove(passages, from, to))}
            title={`${t("admin.structured.passage", { n: i + 1 })}${itemSnippet(p, ["content", "stem"])}`}
            collapsible
          >
          <Field label="ID">
            <Input
              value={p.id ?? ""}
              onChange={(e) => patchPassage(i, { id: e.target.value })}
              readOnly={readOnly}
              className="font-mono text-xs"
            />
          </Field>
          <Field label={t("admin.structured.passageText")} hint="Markdown supported">
            <MilkdownEditor
  value={p.content ?? p.stem ?? ""}
  onChange={(v) => patchPassage(i, { content: v, stem: v })}
  readOnly={readOnly}
  r2KeyBase={r2KeyBase}
  rawR2Key={rawR2Key}
  className="min-h-[120px]"
/>
          </Field>
          <Field label={t("admin.structured.chapterRef")} hint="Assigns the whole passage to a chapter">
            <Input
              value={p.chapter ?? p.chapterId ?? ""}
              onChange={(e) => {
                const v = e.target.value || undefined;
                patchPassage(i, p.chapterId && !p.chapter ? { chapterId: v } : { chapter: v });
              }}
              readOnly={readOnly}
              placeholder="ch-001"
            />
          </Field>
          <Field label={t("admin.structured.questions")}>
            <QuizEditor
              value={{ questions: p.questions ?? [] }}
              onChange={(v) => patchPassage(i, { questions: v.questions })}
              readOnly={readOnly}
              r2KeyBase={r2KeyBase}
              rawR2Key={rawR2Key}
              focusId={focusId}
              twoColumn={twoColumn}
            />
          </Field>
        </ItemRow>
          </div>
      )))}
      </div>
    </CollapseContext.Provider>
  );
}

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
  const focusIndex = focusId ? questions.findIndex((q) => q?.id === focusId) : -1;
  const collapseState = useCollapseState(
    questions.map(rowKey),
    focusIndex >= 0 ? rowKey(questions[focusIndex]) : undefined,
  );
  useFocusScroll(focusIndex >= 0 ? focusId : null);

  function update(next: any[]) {
    onChange({ ...value, questions: next });
  }
  const { rowActions, pasteIntoList, canPaste, pasteBusy } = useListActions({
    kind: "question",
    idPrefix: "bq",
    items: questions,
    onChange: update,
    readOnly,
  });

  function addQuestion() {
    update([
      ...questions,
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
  }
  function moveQuestion(i: number, delta: number) {
    const j = i + delta;
    if (j < 0 || j >= questions.length) return;
    const next = [...questions];
    [next[i], next[j]] = [next[j], next[i]];
    update(next);
  }
  function removeQuestion(i: number) {
    update(questions.filter((_, idx) => idx !== i));
  }
  function patchQuestion(i: number, patch: any) {
    update(questions.map((q, idx) => (idx === i ? { ...q, ...patch } : q)));
  }

  return (
    <CollapseContext.Provider value={collapseState}>
      <div className="space-y-3">
        <ListToolbar onAdd={addQuestion} addLabel={t("admin.content.editor.addQuestion")} readOnly={readOnly} showCollapseControls onPaste={pasteIntoList} canPaste={canPaste} pasteBusy={pasteBusy} />
        {questions.length === 0 ? (
          <p className="text-sm text-muted-foreground text-center py-6">{t("admin.structured.noQuestions")}</p>
        ) : (
          <div className={twoColumn ? "grid grid-cols-1 gap-2 2xl:grid-cols-2 items-start" : "grid grid-cols-1 gap-2 items-start"}>
          {questions.map((q, i) => (
            <div
              key={rowKey(q)}
              data-focus-id={q?.id ?? undefined}
              className={focusIndex === i ? `rounded-lg ${FOCUS_RING_CLASS}` : undefined}
            >
            <ItemRow
              index={i}
              total={questions.length}
              {...rowActions(i, q)}
              onMove={(d) => moveQuestion(i, d)}
              onRemove={() => removeQuestion(i)}
              readOnly={readOnly}
              dragScope={dndScope}
              onDragReorder={(from, to) => update(arrayMove(questions, from, to))}
              title={`${t("admin.content.editor.question", { n: i + 1 })}${questionSnippet(q)}`}
              collapsible
              collapsedPreview={<OptionsPreview item={q} />}
            >
              <Field label="ID">
                <Input
                  value={q.id ?? ""}
                  onChange={(e) => patchQuestion(i, { id: e.target.value })}
                  readOnly={readOnly}
                  className="font-mono text-xs"
                  placeholder="bq-001"
                />
              </Field>
              <Field label={t("admin.content.editor.stem")} hint="Markdown supported">
                <MilkdownEditor
  value={q.question ?? q.stem ?? ""}
  onChange={(v) => patchQuestion(i, { question: v, stem: v })}
  readOnly={readOnly}
  r2KeyBase={r2KeyBase}
  rawR2Key={rawR2Key}
  className="min-h-[120px]"
/>
              </Field>
              <ChoicesEditor
                choices={q.options ?? q.choices ?? []}
                correct={q.correct}
                onChange={(options, correct) => patchQuestion(i, { options, correct })}
                readOnly={readOnly}
              />
              <Field label={t("admin.content.editor.explanation")} hint="Markdown supported">
                <MilkdownEditor
  value={q.explanation ?? ""}
  onChange={(v) => patchQuestion(i, { explanation: v })}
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
                defaultOpen={!!(q.images || q.choiceImages || q.explanationImages)}
              >
                <div className="space-y-3">
                  <ImageListField
                    label="Stem image(s)"
                    images={q.images}
                    onChange={(v) => patchQuestion(i, { images: v })}
                    readOnly={readOnly}
                    r2KeyBase={r2KeyBase}
                    rawR2Key={rawR2Key}
                    hint="ecg.png, images/ecg.png, or an https:// CDN URL"
                  />
                  <ImageListField
                    label="Explanation image(s)"
                    images={q.explanationImages}
                    onChange={(v) => patchQuestion(i, { explanationImages: v })}
                    readOnly={readOnly}
                    r2KeyBase={r2KeyBase}
                    rawR2Key={rawR2Key}
                    hint="ecg.png, images/ecg.png, or an https:// CDN URL"
                  />
                </div>
              </AnimatedDisclosure>
              <TagListField
                label="Tags"
                tags={q.tags ?? []}
                onChange={(v) => patchQuestion(i, { tags: v })}
                readOnly={readOnly}
              />
              <Field label="Difficulty (1-5)">
                <Input
                  type="number"
                  min={1}
                  max={5}
                  value={q.difficulty ?? 2}
                  onChange={(e) => patchQuestion(i, { difficulty: Number(e.target.value) })}
                  readOnly={readOnly}
                  className="w-24"
                />
              </Field>
              <Field label={t("admin.structured.chapterRef")} hint="Matches a chapter id or title above">
                <Input
                  value={q.chapter ?? q.chapterId ?? ""}
                  onChange={(e) => {
                    const v = e.target.value || undefined;
                    patchQuestion(i, q.chapterId && !q.chapter ? { chapterId: v } : { chapter: v });
                  }}
                  readOnly={readOnly}
                  placeholder="ch-001"
                />
              </Field>
            </ItemRow>
            </div>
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