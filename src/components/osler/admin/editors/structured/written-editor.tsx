"use client";

import * as React from "react";
import { useI18n } from "@/components/osler/i18n-provider";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  StructuredEditorProps, Field, SectionLabel, CollapseContext, itemSnippet, useCollapseState, useFocusScroll,
  FOCUS_RING_CLASS, ListToolbar, ItemRow, TagListField, MilkdownEditor, ChaptersEditor,
  rowKey, useListActions, useRowKeys, useListMutations,
} from "./shared";
import { freshId } from "@/components/osler/admin/editors/item-clipboard";
import { rubricText } from "@/lib/osler/qbank-pool";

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
  const keys = useRowKeys(prompts);
  const focusIndex = focusId ? prompts.findIndex((p) => p?.id === focusId) : -1;
  const collapseState = useCollapseState(
    keys,
    focusIndex >= 0 ? keys[focusIndex] : undefined,
  );
  useFocusScroll(focusIndex >= 0 ? focusId : null);

  // Stable list mutations ride refs (see useListMutations): row callbacks
  // keep identity while untouched prompts keep item identity
  // (map-preserve) — memoized rows below then skip re-render.
  const { update, patch: patchPrompt, move: movePrompt, remove: removePrompt, reorder: handleDragReorder, getItems } = useListMutations(value, onChange, "prompts");
  const addPrompt = React.useCallback(() => {
    update([
      ...getItems(),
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
  }, [update, getItems]);
  const { rowActions, pasteIntoList, canPaste, pasteBusy } = useListActions({
    kind: "prompt",
    idPrefix: "w",
    items: prompts,
    onChange: update,
    readOnly,
  });

  return (
    <CollapseContext.Provider value={collapseState}>
      <div className="space-y-2">
        {!hideChapters && <ChaptersEditor value={value} onChange={onChange} readOnly={readOnly} />}
        <ListToolbar onAdd={addPrompt} addLabel={t("admin.structured.addPrompt")} readOnly={readOnly} showCollapseControls onPaste={pasteIntoList} canPaste={canPaste} pasteBusy={pasteBusy} />
        {prompts.length === 0 ? (
          <p className="text-sm text-muted-foreground text-center py-6">{t("admin.structured.noPrompts")}</p>
        ) : (
          <div className={twoColumn ? "grid grid-cols-1 gap-1.5 2xl:grid-cols-2 items-start" : "grid grid-cols-1 gap-1.5 items-start"}>
          {prompts.map((p, i) => (
            <PromptRow
              key={keys[i] ?? rowKey(p)}
              p={p}
              index={i}
              total={prompts.length}
              rowId={keys[i] ?? rowKey(p)}
              rowActions={rowActions}
              focused={focusIndex === i}
              readOnly={readOnly}
              dragScope={dndScope}
              onMove={movePrompt}
              onRemove={removePrompt}
              onPatch={patchPrompt}
              onDragReorder={handleDragReorder}
              r2KeyBase={r2KeyBase}
              rawR2Key={rawR2Key}
            />
          ))}
          </div>
        )}
      </div>
    </CollapseContext.Provider>
  );
}

/**
 * Memoized single prompt row. Receives the stable `p` object identity —
 * untouched rows skip re-render when another row is edited (parent patches
 * map-preserve refs). All callbacks are stable (index-arg form), so props
 * compare equal for every row except the edited one.
 */
export const PromptRow = React.memo(function PromptRow({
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
}) {
  const { t } = useI18n();
  const handleMove = React.useCallback((d: number) => onMove(i, d), [onMove, i]);
  const handleRemove = React.useCallback(() => onRemove(i), [onRemove, i]);
  const handleChildren = React.useCallback((c: any[]) => onPatch(i, { children: c }), [onPatch, i]);
  const title = React.useMemo(
    () => `${t("admin.structured.prompt", { n: i + 1 })}${itemSnippet(p, ["prompt"])}`,
    [t, i, p],
  );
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
            placeholder="w-001"
          />
        </Field>
        <Field label="Prompt">
          <MilkdownEditor
            value={p.prompt ?? ""}
            onChange={(v) => onPatch(i, { prompt: v })}
            readOnly={readOnly}
            r2KeyBase={r2KeyBase}
            rawR2Key={rawR2Key}
            className="min-h-[120px]"
          />
        </Field>
        <Field label="Model Answer" hint="Markdown supported">
          <MilkdownEditor
            value={p.modelAnswer ?? ""}
            onChange={(v) => onPatch(i, { modelAnswer: v })}
            readOnly={readOnly}
            r2KeyBase={r2KeyBase}
            rawR2Key={rawR2Key}
            className="min-h-[120px]"
          />
        </Field>
        <Field label="Explanation" hint="Markdown supported">
          <MilkdownEditor
            value={p.explanation ?? ""}
            onChange={(v) => onPatch(i, { explanation: v })}
            readOnly={readOnly}
            r2KeyBase={r2KeyBase}
            rawR2Key={rawR2Key}
            className="min-h-[120px]"
          />
        </Field>
        <Field label="Rubric" hint="One item per line">
          <Textarea
            value={rubricText(p.rubric)?.join("\n") ?? ""}
            onChange={(e) => onPatch(i, { rubric: e.target.value.split("\n").filter(Boolean) })}
            readOnly={readOnly}
            rows={3}
            placeholder={t("admin.structured.rubricLinesExample")}
          />
        </Field>
        <TagListField
          label="Tags"
          tags={p.tags ?? []}
          onChange={(t) => onPatch(i, { tags: t })}
          readOnly={readOnly}
        />
        <Field label="Word limit">
          <Input
            type="number"
            value={p.wordLimit ?? 500}
            onChange={(e) => onPatch(i, { wordLimit: Number(e.target.value) })}
            readOnly={readOnly}
            className="w-24"
          />
        </Field>
        <Field label={t("admin.structured.chapterRef")} hint="Matches a chapter id or title above">
          <Input
            value={p.chapter ?? p.chapterId ?? ""}
            onChange={(e) => {
              const v = e.target.value || undefined;
              onPatch(i, useChapterId ? { chapterId: v } : { chapter: v });
            }}
            readOnly={readOnly}
            placeholder="ch-001"
          />
        </Field>

        <SectionLabel>{t("admin.structured.childrenSubquestions")}</SectionLabel>
        <WrittenChildrenEditor
          items={p.children ?? []}
          onChange={handleChildren}
          readOnly={readOnly}
          r2KeyBase={r2KeyBase}
          rawR2Key={rawR2Key}
        />
      </ItemRow>
    </div>
  );
});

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
  const children: any[] = Array.isArray(items) ? items : [];
  const keys = useRowKeys(children);
  // The "value" here is the parent slice — wrap it so useListMutations can
  // ride refs while always writing the latest children.
  const itemsValue = React.useMemo(() => ({ items: children }), [children]);
  const handleItemsChange = React.useCallback((v: any) => onChange(v.items), [onChange]);
  const { update, patch, move, remove, reorder: handleDragReorder, getItems } = useListMutations(itemsValue, handleItemsChange, "items");
  const collapseState = useCollapseState(keys);
  const { rowActions, pasteIntoList, canPaste } = useListActions({
    kind: "item",
    idPrefix: "c",
    items: children,
    onChange: update,
    readOnly,
  });

  const add = React.useCallback(() => {
    update([...getItems(), { id: freshId("c"), label: "", question: "", modelAnswer: "" }]);
  }, [update, getItems]);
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
        <ChildRow
          key={keys[i] ?? rowKey(c)}
          c={c}
          index={i}
          total={children.length}
          rowId={keys[i] ?? rowKey(c)}
          rowActions={rowActions}
          readOnly={readOnly}
          dragScope={dndScope}
          onMove={move}
          onRemove={remove}
          onPatch={patch}
          onDragReorder={handleDragReorder}
          r2KeyBase={r2KeyBase}
          rawR2Key={rawR2Key}
        />
      ))}
    </div>
    </CollapseContext.Provider>
  );
}

/**
 * Memoized single child (sub-question) row — same map-preserve contract as
 * PromptRow above.
 */
export const ChildRow = React.memo(function ChildRow({
  c,
  index: i,
  total,
  rowId,
  rowActions,
  readOnly,
  dragScope,
  onMove,
  onRemove,
  onPatch,
  onDragReorder,
  r2KeyBase,
  rawR2Key,
}: {
  c: any;
  index: number;
  total: number;
  rowId: string;
  /** Stable factory from useListActions — called during this row's own
   *  render (each call builds a fresh object, so the parent must NOT
   *  pre-call it: that would break memo comparison for every row). */
  rowActions: (index: number, item: any) => Record<string, any>;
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
  const title = React.useMemo(
    () => `${t("admin.structured.child", { n: i + 1 })}${itemSnippet(c, ["label", "question"])}`,
    [t, i, c],
  );
  return (
    <ItemRow
      index={i}
      total={total}
      {...rowActions(i, c)}
      itemId={rowId}
      onMove={handleMove}
      onRemove={handleRemove}
      readOnly={readOnly}
      dragScope={dragScope}
      onDragReorder={onDragReorder}
      title={title}
      collapsible
    >
      <div className="grid grid-cols-2 gap-1.5">
        <Field label="ID">
          <Input
            value={c.id ?? ""}
            onChange={(e) => onPatch(i, { id: e.target.value })}
            readOnly={readOnly}
            className="font-mono text-xs"
          />
        </Field>
        <Field label={t("admin.structured.label")}>
          <Input
            value={c.label ?? ""}
            onChange={(e) => onPatch(i, { label: e.target.value })}
            readOnly={readOnly}
            placeholder="Part A"
          />
        </Field>
      </div>
      <MilkdownEditor
        value={c.question ?? ""}
        onChange={(v) => onPatch(i, { question: v })}
        readOnly={readOnly}
        r2KeyBase={r2KeyBase}
        rawR2Key={rawR2Key}
        className="min-h-[120px]"
        placeholder={t("admin.structured.subquestionExample")}
      />
      <MilkdownEditor
        value={c.modelAnswer ?? ""}
        onChange={(v) => onPatch(i, { modelAnswer: v })}
        readOnly={readOnly}
        r2KeyBase={r2KeyBase}
        rawR2Key={rawR2Key}
        className="min-h-[120px]"
        placeholder={t("admin.structured.modelAnswerExample")}
      />
    </ItemRow>
  );
});

// ── Bank editor — supports passages + flat questions ──────────────────────
// Bank files may have:
//   { passages: [...], questions: [...] }  — passage-backed + standalone
//   { passages: [...] }                    — passage-backed only
//   { questions: [...] }                   — flat questions only (no passages)
