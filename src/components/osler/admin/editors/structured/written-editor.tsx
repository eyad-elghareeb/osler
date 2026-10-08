"use client";

import * as React from "react";
import { useI18n } from "@/components/osler/i18n-provider";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  StructuredEditorProps, Field, SectionLabel, CollapseContext, itemSnippet, useCollapseState, useFocusScroll,
  FOCUS_RING_CLASS, ListToolbar, arrayMove, ItemRow, TagListField, MilkdownEditor, ChaptersEditor,
  rowKey, useListActions,
} from "./shared";
import { freshId } from "@/components/osler/admin/editors/item-clipboard";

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

export function WrittenEditor({ value, onChange, readOnly, r2KeyBase, rawR2Key, hideChapters, focusId, twoColumn = true }: StructuredEditorProps) {
  const { t } = useI18n();
  const dndScope = React.useId();
  const prompts: any[] = Array.isArray(value?.prompts) ? value.prompts : [];
  const focusIndex = focusId ? prompts.findIndex((p) => p?.id === focusId) : -1;
  const collapseState = useCollapseState(
    prompts.map(rowKey),
    focusIndex >= 0 ? rowKey(prompts[focusIndex]) : undefined,
  );
  useFocusScroll(focusIndex >= 0 ? focusId : null);

  function update(next: any[]) {
    onChange({ ...value, prompts: next });
  }
  const { rowActions, pasteIntoList, canPaste, pasteBusy } = useListActions({
    kind: "prompt",
    idPrefix: "w",
    items: prompts,
    onChange: update,
    readOnly,
  });

  function addPrompt() {
    update([
      ...prompts,
      {
        id: freshId("w"),
        prompt: "",
        modelAnswer: "",
        explanation: "",
        rubric: [],
        wordLimit: 500,
        tags: [],
        children: [],
      },
    ]);
  }
  function patchPrompt(i: number, patch: any) {
    update(prompts.map((p, idx) => (idx === i ? { ...p, ...patch } : p)));
  }
  function removePrompt(i: number) {
    update(prompts.filter((_, idx) => idx !== i));
  }
  function movePrompt(i: number, delta: number) {
    const j = i + delta;
    if (j < 0 || j >= prompts.length) return;
    update(arrayMove(prompts, i, j));
  }

  return (
    <CollapseContext.Provider value={collapseState}>
      <div className="space-y-3">
        {!hideChapters && <ChaptersEditor value={value} onChange={onChange} readOnly={readOnly} />}
        <ListToolbar onAdd={addPrompt} addLabel={t("admin.structured.addPrompt")} readOnly={readOnly} showCollapseControls onPaste={pasteIntoList} canPaste={canPaste} pasteBusy={pasteBusy} />
        {prompts.length === 0 ? (
          <p className="text-sm text-muted-foreground text-center py-6">{t("admin.structured.noPrompts")}</p>
        ) : (
          <div className={twoColumn ? "grid grid-cols-1 gap-2 2xl:grid-cols-2 items-start" : "grid grid-cols-1 gap-2 items-start"}>
          {prompts.map((p, i) => (
            <div
              key={rowKey(p)}
              data-focus-id={p?.id ?? undefined}
              className={focusIndex === i ? `rounded-lg ${FOCUS_RING_CLASS}` : undefined}
            >
            <ItemRow
              index={i}
              total={prompts.length}
              {...rowActions(i, p)}
              onMove={(d) => movePrompt(i, d)}
              onRemove={() => removePrompt(i)}
              readOnly={readOnly}
              dragScope={dndScope}
              onDragReorder={(from, to) => update(arrayMove(prompts, from, to))}
              title={`${t("admin.structured.prompt", { n: i + 1 })}${itemSnippet(p, ["prompt"])}`}
              collapsible
            >
            <Field label="ID">
              <Input
                value={p.id ?? ""}
                onChange={(e) => patchPrompt(i, { id: e.target.value })}
                readOnly={readOnly}
                className="font-mono text-xs"
                placeholder="w-001"
              />
            </Field>
            <Field label="Prompt">
              <MilkdownEditor
  value={p.prompt ?? ""}
  onChange={(v) => patchPrompt(i, { prompt: v })}
  readOnly={readOnly}
  r2KeyBase={r2KeyBase}
  rawR2Key={rawR2Key}
  className="min-h-[120px]"
/>
            </Field>
            <Field label="Model Answer" hint="Markdown supported">
              <MilkdownEditor
  value={p.modelAnswer ?? ""}
  onChange={(v) => patchPrompt(i, { modelAnswer: v })}
  readOnly={readOnly}
  r2KeyBase={r2KeyBase}
  rawR2Key={rawR2Key}
  className="min-h-[120px]"
/>
            </Field>
            <Field label="Explanation" hint="Markdown supported">
              <MilkdownEditor
  value={p.explanation ?? ""}
  onChange={(v) => patchPrompt(i, { explanation: v })}
  readOnly={readOnly}
  r2KeyBase={r2KeyBase}
  rawR2Key={rawR2Key}
  className="min-h-[120px]"
/>
            </Field>
            <Field label="Rubric" hint="One item per line">
              <Textarea
                value={Array.isArray(p.rubric) ? p.rubric.join("\n") : ""}
                onChange={(e) => patchPrompt(i, { rubric: e.target.value.split("\n").filter(Boolean) })}
                readOnly={readOnly}
                rows={3}
                placeholder={t("admin.structured.rubricLinesExample")}
              />
            </Field>
            <TagListField
              label="Tags"
              tags={p.tags ?? []}
              onChange={(t) => patchPrompt(i, { tags: t })}
              readOnly={readOnly}
            />
            <Field label="Word limit">
              <Input
                type="number"
                value={p.wordLimit ?? 500}
                onChange={(e) => patchPrompt(i, { wordLimit: Number(e.target.value) })}
                readOnly={readOnly}
                className="w-24"
              />
            </Field>
            <Field label={t("admin.structured.chapterRef")} hint="Matches a chapter id or title above">
              <Input
                value={p.chapter ?? p.chapterId ?? ""}
                onChange={(e) => {
                  const v = e.target.value || undefined;
                  patchPrompt(i, p.chapterId && !p.chapter ? { chapterId: v } : { chapter: v });
                }}
                readOnly={readOnly}
                placeholder="ch-001"
              />
            </Field>

            <SectionLabel>{t("admin.structured.childrenSubquestions")}</SectionLabel>
            <WrittenChildrenEditor
              items={p.children ?? []}
              onChange={(c) => patchPrompt(i, { children: c })}
              readOnly={readOnly}
              r2KeyBase={r2KeyBase}
              rawR2Key={rawR2Key}
            />
          </ItemRow>
            </div>
          ))}
          </div>
        )}
      </div>
    </CollapseContext.Provider>
  );
}

export function WrittenChildrenEditor({
  items,
  onChange,
  readOnly,
  r2KeyBase,
  rawR2Key,
}: {
  items: any[];
  onChange: (next: any[]) => void;
  readOnly?: boolean;
  r2KeyBase?: string;
  rawR2Key?: string;
}) {
  const { t } = useI18n();
  const dndScope = React.useId();
  const children = items;
  const collapseState = useCollapseState(children.map(rowKey));
  const { rowActions, pasteIntoList, canPaste, pasteBusy } = useListActions({
    kind: "item",
    idPrefix: "c",
    items: children,
    onChange,
    readOnly,
  });

  function add() {
    onChange([...children, { id: freshId("c"), label: "", question: "", modelAnswer: "" }]);
  }
  function patch(i: number, patch: any) {
    onChange(children.map((c, idx) => (idx === i ? { ...c, ...patch } : c)));
  }
  function remove(i: number) {
    onChange(children.filter((_, idx) => idx !== i));
  }
  return (
    <CollapseContext.Provider value={collapseState}>
    <div className="space-y-2">
      <ListToolbar
        onAdd={add}
        addLabel={t("admin.structured.addChild")}
        readOnly={readOnly}
        showCollapseControls
        onPaste={pasteIntoList}
        canPaste={canPaste}
      />
      {children.map((c, i) => (
        <ItemRow
          key={rowKey(c)}
          index={i}
          total={children.length}
          {...rowActions(i, c)}
          onMove={(d) => onChange(arrayMove(children, i, i + d))}
          onRemove={() => remove(i)}
          readOnly={readOnly}
          dragScope={dndScope}
          onDragReorder={(from, to) => onChange(arrayMove(children, from, to))}
          title={`${t("admin.structured.child", { n: i + 1 })}${itemSnippet(c, ["label", "question"])}`}
          collapsible
        >
          <div className="grid grid-cols-2 gap-2">
            <Field label="ID">
              <Input
                value={c.id ?? ""}
                onChange={(e) => patch(i, { id: e.target.value })}
                readOnly={readOnly}
                className="font-mono text-xs"
              />
            </Field>
            <Field label={t("admin.structured.label")}>
              <Input
                value={c.label ?? ""}
                onChange={(e) => patch(i, { label: e.target.value })}
                readOnly={readOnly}
                placeholder="Part A"
              />
            </Field>
          </div>
          <MilkdownEditor
  value={c.question ?? ""}
  onChange={(v) => patch(i, { question: v })}
  readOnly={readOnly}
  r2KeyBase={r2KeyBase}
  rawR2Key={rawR2Key}
  className="min-h-[120px]"
  placeholder={t("admin.structured.subquestionExample")}
/>
          <MilkdownEditor
  value={c.modelAnswer ?? ""}
  onChange={(v) => patch(i, { modelAnswer: v })}
  readOnly={readOnly}
  r2KeyBase={r2KeyBase}
  rawR2Key={rawR2Key}
  className="min-h-[120px]"
  placeholder={t("admin.structured.modelAnswerExample")}
/>
        </ItemRow>
      ))}
    </div>
    </CollapseContext.Provider>
  );
}

// ── Bank editor — supports passages + flat questions ──────────────────────
// Bank files may have:
//   { passages: [...], questions: [...] }  — passage-backed + standalone
//   { passages: [...] }                    — passage-backed only
//   { questions: [...] }                   — flat questions only (no passages)