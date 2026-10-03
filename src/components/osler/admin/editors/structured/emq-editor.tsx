"use client";

import * as React from "react";
import { CheckCircle2, ChevronDown, ChevronUp, ImagePlus, Plus, Trash2 } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { cn } from "@/lib/utils";
import { AnimatedDisclosure } from "@/components/osler/ui-primitives";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { StructuredEditorProps, Field, SectionLabel, CollapseContext, questionSnippet, itemSnippet, useCollapseState, useFocusScroll, FOCUS_RING_CLASS, ListToolbar, arrayMove, ItemRow, TagListField, ImageListField, MilkdownEditor, rowKey, useListActions } from "./shared";
import { freshId } from "@/components/osler/admin/editors/item-clipboard";

/**
 * EMQ set editor (extended matching questions).
 *
 * One set holds a shared option list plus 2+ stems that each answer from it.
 * Stems render as their own MCQs in the student session (like passage
 * sub-questions) but stay linked via the set id, so the editor keeps the
 * shared list and the stems in one card instead of repeating the options
 * per stem.
 */

function choiceLetter(i: number): string {
  return String.fromCharCode(65 + i);
}

export function EmqsEditor({ value, onChange, readOnly, r2KeyBase, rawR2Key, focusId }: StructuredEditorProps) {
  const { t } = useI18n();
  const dndScope = React.useId();
  const sets: any[] = Array.isArray(value?.emqs) ? value.emqs : [];
  // A deep link may target a set id or a nested stem id.
  const focusIndex = focusId
    ? sets.findIndex((s) => s?.id === focusId || (Array.isArray(s?.stems) && s.stems.some((st: any) => st?.id === focusId)))
    : -1;
  const collapseState = useCollapseState(
    sets.map(rowKey),
    focusIndex >= 0 ? rowKey(sets[focusIndex]) : undefined,
  );
  // Only scroll at this level when the set itself is the target — nested
  // stem targets are scrolled by the inner stems editor once mounted.
  const setItselfFocused = focusId != null && sets[focusIndex]?.id === focusId;
  useFocusScroll(setItselfFocused ? focusId : null);

  function update(next: any[]) {
    onChange({ ...value, emqs: next });
  }
  const { rowActions, pasteIntoList, canPaste, pasteBusy } = useListActions({
    kind: "emq",
    idPrefix: "emq",
    items: sets,
    onChange: update,
    readOnly,
  });

  function addSet() {
    update([
      ...sets,
      {
        id: freshId("emq"),
        theme: "",
        instruction: "",
        options: ["", "", "", ""],
        stems: [],
      },
    ]);
  }
  function moveSet(i: number, delta: number) {
    const j = i + delta;
    if (j < 0 || j >= sets.length) return;
    const next = [...sets];
    [next[i], next[j]] = [next[j], next[i]];
    update(next);
  }
  function removeSet(i: number) {
    update(sets.filter((_, idx) => idx !== i));
  }
  function patchSet(i: number, patch: any) {
    update(sets.map((s, idx) => (idx === i ? { ...s, ...patch } : s)));
  }

  return (
    <CollapseContext.Provider value={collapseState}>
      <div className="space-y-3">
        <SectionLabel>{t("admin.structured.emqSets")}</SectionLabel>
        <ListToolbar onAdd={addSet} addLabel={t("admin.structured.addEmqSet")} readOnly={readOnly} showCollapseControls onPaste={pasteIntoList} canPaste={canPaste} pasteBusy={pasteBusy} />
        {sets.length === 0 ? (
          <p className="text-sm text-muted-foreground text-center py-6">{t("admin.structured.noEmqSets")}</p>
        ) : (
          sets.map((s, i) => (
            <div
              key={rowKey(s)}
              data-focus-id={s?.id ?? undefined}
              className={cn(focusIndex === i && setItselfFocused && `rounded-lg ${FOCUS_RING_CLASS}`)}
            >
              <ItemRow
                index={i}
                total={sets.length}
                {...rowActions(i, s)}
                onMove={(d) => moveSet(i, d)}
                onRemove={() => removeSet(i)}
                readOnly={readOnly}
                dragScope={dndScope}
                onDragReorder={(from, to) => update(arrayMove(sets, from, to))}
                title={`${t("admin.structured.emqSet", { n: i + 1 })}${itemSnippet(s, ["theme"])}`}
                collapsible
              >
                <Field label="ID">
                  <Input
                    value={s.id ?? ""}
                    onChange={(e) => patchSet(i, { id: e.target.value })}
                    readOnly={readOnly}
                    className="font-mono text-xs"
                    placeholder="emq-001"
                  />
                </Field>
                <Field label={t("admin.structured.emqTheme")} hint={t("admin.structured.emqThemeHint")}>
                  <Input
                    value={s.theme ?? ""}
                    onChange={(e) => patchSet(i, { theme: e.target.value })}
                    readOnly={readOnly}
                    placeholder={t("admin.structured.emqThemeHint")}
                  />
                </Field>
                <Field label={t("admin.structured.emqInstruction")} hint={t("admin.structured.emqInstructionHint")}>
                  <Input
                    value={s.instruction ?? ""}
                    onChange={(e) => patchSet(i, { instruction: e.target.value })}
                    readOnly={readOnly}
                    placeholder={t("admin.structured.emqInstructionHint")}
                  />
                </Field>
                <EmqOptionsEditor
                  options={Array.isArray(s.options) ? s.options : []}
                  onChange={(options, remap) =>
                    patchSet(i, {
                      options,
                      stems: (Array.isArray(s.stems) ? s.stems : []).map((st: any) =>
                        typeof st?.correct === "number" ? { ...st, correct: remap(st.correct) } : st,
                      ),
                    })
                  }
                  readOnly={readOnly}
                />
                <Field label={t("admin.structured.emqStems")}>
                  <EmqStemsEditor
                    set={s}
                    onChange={(stems) => patchSet(i, { stems })}
                    readOnly={readOnly}
                    r2KeyBase={r2KeyBase}
                    rawR2Key={rawR2Key}
                    focusId={focusId}
                  />
                </Field>
                <AnimatedDisclosure
                  label={t("admin.structured.images")}
                  icon={ImagePlus}
                  defaultOpen={!!s.images}
                >
                  <ImageListField
                    label={t("admin.structured.emqThemeImage")}
                    images={s.images}
                    onChange={(v) => patchSet(i, { images: v })}
                    readOnly={readOnly}
                    r2KeyBase={r2KeyBase}
                    rawR2Key={rawR2Key}
                    hint="ecg.png, images/ecg.png, or an https:// CDN URL"
                  />
                </AnimatedDisclosure>
                <TagListField
                  label="Tags"
                  tags={s.tags ?? []}
                  onChange={(v) => patchSet(i, { tags: v })}
                  readOnly={readOnly}
                />
                <Field label="Difficulty (1-5)">
                  <Input
                    type="number"
                    min={1}
                    max={5}
                    value={s.difficulty ?? 2}
                    onChange={(e) => patchSet(i, { difficulty: Number(e.target.value) })}
                    readOnly={readOnly}
                    className="w-24"
                  />
                </Field>
                <Field label={t("admin.structured.chapterRef")} hint="Matches a chapter id or title above">
                  <Input
                    value={s.chapter ?? s.chapterId ?? ""}
                    onChange={(e) => {
                      const v = e.target.value || undefined;
                      patchSet(i, s.chapterId && !s.chapter ? { chapterId: v } : { chapter: v });
                    }}
                    readOnly={readOnly}
                    placeholder="ch-001"
                  />
                </Field>
              </ItemRow>
            </div>
          ))
        )}
      </div>
    </CollapseContext.Provider>
  );
}

/** The shared option list — plain strings, order is the letter order. */
function EmqOptionsEditor({
  options,
  onChange,
  readOnly,
}: {
  options: string[];
  /**
   * Reports the new option list plus an index remap for stem `correct`
   * pointers: deleting or reordering options renumbers the letters, so
   * every stem's answer must follow (mirrors ChoicesEditor's correct
   * adjustment on delete a single question performs).
   */
  onChange: (next: string[], remap: (oldIdx: number) => number) => void;
  readOnly?: boolean;
}) {
  const { t } = useI18n();
  const identity = (c: number) => c;

  function addOption() {
    onChange([...options, ""], identity);
  }
  function patchOption(i: number, v: string) {
    onChange(options.map((o, idx) => (idx === i ? v : o)), identity);
  }
  function removeOption(i: number) {
    onChange(
      options.filter((_, idx) => idx !== i),
      (c) => (c === i ? 0 : c > i ? c - 1 : c),
    );
  }
  function moveOption(i: number, delta: number) {
    const j = i + delta;
    if (j < 0 || j >= options.length) return;
    onChange(
      arrayMove(options, i, j),
      (c) => (c === i ? j : c === j ? i : c),
    );
  }

  return (
    <Field label={t("admin.structured.emqOptions")} hint={t("admin.structured.emqOptionsHint")}>
      <div className="space-y-1.5">
        {options.map((o, i) => (
          <div key={i} className="flex items-center gap-2">
            <span className="size-7 rounded-md border border-border bg-muted/40 flex items-center justify-center shrink-0 text-xs font-bold text-muted-foreground">
              {choiceLetter(i)}
            </span>
            <Input
              value={o}
              onChange={(e) => patchOption(i, e.target.value)}
              readOnly={readOnly}
              className="flex-1"
              placeholder={`${t("admin.structured.emqOptionPlaceholder")} ${choiceLetter(i)}`}
            />
            {!readOnly && (
              <>
                <Button size="iconSm" variant="ghost" onClick={() => moveOption(i, -1)} disabled={i === 0} aria-label={t("admin.structured.moveUp")}>
                  <ChevronUp className="size-3.5" />
                </Button>
                <Button size="iconSm" variant="ghost" onClick={() => moveOption(i, 1)} disabled={i === options.length - 1} aria-label={t("admin.structured.moveDown")}>
                  <ChevronDown className="size-3.5" />
                </Button>
                <Button
                  size="iconSm"
                  variant="ghost"
                  className="text-destructive hover:text-destructive hover:bg-destructive/10"
                  onClick={() => removeOption(i)}
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </>
            )}
          </div>
        ))}
        {!readOnly && (
          <Button size="sm" variant="ghost" onClick={addOption} className="text-xs">
            <Plus className="size-3 me-1" />
            {t("admin.structured.emqAddOption")}
          </Button>
        )}
      </div>
    </Field>
  );
}

/** Stems answering from the parent set's option list. */
function EmqStemsEditor({
  set,
  onChange,
  readOnly,
  r2KeyBase,
  rawR2Key,
  focusId,
}: {
  set: any;
  onChange: (next: any[]) => void;
  readOnly?: boolean;
  r2KeyBase?: string;
  rawR2Key?: string;
  focusId?: string | null;
}) {
  const { t } = useI18n();
  const dndScope = React.useId();
  const stems: any[] = Array.isArray(set?.stems) ? set.stems : [];
  const options: string[] = Array.isArray(set?.options) ? set.options : [];
  const focusIndex = focusId ? stems.findIndex((st) => st?.id === focusId) : -1;
  const collapseState = useCollapseState(
    stems.map(rowKey),
    focusIndex >= 0 ? rowKey(stems[focusIndex]) : undefined,
  );
  useFocusScroll(focusIndex >= 0 ? focusId : null);
  const { rowActions, pasteIntoList, canPaste, pasteBusy } = useListActions({
    kind: "emq-stem",
    idPrefix: "s",
    items: stems,
    onChange,
    readOnly,
  });

  function addStem() {
    onChange([
      ...stems,
      {
        id: freshId("s"),
        question: "",
        correct: 0,
        explanation: "",
        tags: [],
      },
    ]);
  }
  function moveStem(i: number, delta: number) {
    const j = i + delta;
    if (j < 0 || j >= stems.length) return;
    const next = [...stems];
    [next[i], next[j]] = [next[j], next[i]];
    onChange(next);
  }
  function removeStem(i: number) {
    onChange(stems.filter((_, idx) => idx !== i));
  }
  function patchStem(i: number, patch: any) {
    onChange(stems.map((st, idx) => (idx === i ? { ...st, ...patch } : st)));
  }

  return (
    <CollapseContext.Provider value={collapseState}>
      <div className="space-y-3">
        <ListToolbar onAdd={addStem} addLabel={t("admin.structured.addEmqStem")} readOnly={readOnly} showCollapseControls onPaste={pasteIntoList} canPaste={canPaste} pasteBusy={pasteBusy} />
        {stems.length === 0 ? (
          <p className="text-sm text-muted-foreground text-center py-6">{t("admin.structured.noEmqStems")}</p>
        ) : (
          stems.map((st, i) => (
            <div
              key={rowKey(st)}
              data-focus-id={st?.id ?? undefined}
              className={cn(focusIndex === i && `rounded-lg ${FOCUS_RING_CLASS}`)}
            >
              <ItemRow
                index={i}
                total={stems.length}
                {...rowActions(i, st)}
                onMove={(d) => moveStem(i, d)}
                onRemove={() => removeStem(i)}
                readOnly={readOnly}
                dragScope={dndScope}
                onDragReorder={(from, to) => onChange(arrayMove(stems, from, to))}
                title={`${t("admin.structured.emqStem", { n: i + 1 })}${questionSnippet(st)}`}
                collapsible
              >
                <Field label="ID">
                  <Input
                    value={st.id ?? ""}
                    onChange={(e) => patchStem(i, { id: e.target.value })}
                    readOnly={readOnly}
                    className="font-mono text-xs"
                    placeholder="s-001"
                  />
                </Field>
                <Field label={t("admin.content.editor.stem")} hint="Markdown supported">
                  <MilkdownEditor
                    value={st.question ?? st.stem ?? ""}
                    onChange={(v) => patchStem(i, { question: v })}
                    readOnly={readOnly}
                    r2KeyBase={r2KeyBase}
                    rawR2Key={rawR2Key}
                    className="min-h-[120px]"
                    placeholder={t("admin.structured.questionTextHint")}
                  />
                </Field>
                <Field label={t("admin.structured.emqCorrect")} hint={t("admin.structured.emqCorrectHint")}>
                  {options.length === 0 ? (
                    <p className="text-sm text-muted-foreground py-2">{t("admin.structured.emqNeedOptions")}</p>
                  ) : (
                    <div className="space-y-1.5">
                      {options.map((o, oi) => (
                        <button
                          key={oi}
                          type="button"
                          onClick={() => !readOnly && patchStem(i, { correct: oi })}
                          disabled={readOnly}
                          className={cn(
                            "w-full flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-start text-sm transition-colors",
                            st.correct === oi
                              ? "border-success bg-success-soft"
                              : "border-border bg-card hover:border-success/50",
                          )}
                          aria-label={`${choiceLetter(oi)}${o ? `: ${o}` : ""}`}
                        >
                          <span
                            className={cn(
                              "size-6 rounded-full border flex items-center justify-center shrink-0 text-[11px] font-bold",
                              st.correct === oi
                                ? "bg-success border-success text-success-foreground"
                                : "border-border text-muted-foreground",
                            )}
                          >
                            {st.correct === oi ? <CheckCircle2 className="size-3.5" /> : choiceLetter(oi)}
                          </span>
                          <span className={cn("truncate", o ? "text-foreground" : "text-muted-foreground italic")}>
                            {o || t("admin.structured.emqEmptyOption", { letter: choiceLetter(oi) })}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </Field>
                <Field label={t("admin.content.editor.explanation")} hint="Markdown supported">
                  <MilkdownEditor
                    value={st.explanation ?? ""}
                    onChange={(v) => patchStem(i, { explanation: v })}
                    readOnly={readOnly}
                    r2KeyBase={r2KeyBase}
                    rawR2Key={rawR2Key}
                    className="min-h-[120px]"
                  />
                </Field>
                <AnimatedDisclosure
                  label={t("admin.structured.images")}
                  icon={ImagePlus}
                  defaultOpen={!!(st.images || st.explanationImages)}
                >
                  <div className="space-y-3">
                    <ImageListField
                      label="Stem image(s)"
                      images={st.images}
                      onChange={(v) => patchStem(i, { images: v })}
                      readOnly={readOnly}
                      r2KeyBase={r2KeyBase}
                      rawR2Key={rawR2Key}
                      hint="ecg.png, images/ecg.png, or an https:// CDN URL"
                    />
                    <ImageListField
                      label="Explanation image(s)"
                      images={st.explanationImages}
                      onChange={(v) => patchStem(i, { explanationImages: v })}
                      readOnly={readOnly}
                      r2KeyBase={r2KeyBase}
                      rawR2Key={rawR2Key}
                      hint="ecg.png, images/ecg.png, or an https:// CDN URL"
                    />
                  </div>
                </AnimatedDisclosure>
                <TagListField
                  label="Tags"
                  tags={st.tags ?? []}
                  onChange={(v) => patchStem(i, { tags: v })}
                  readOnly={readOnly}
                />
                <Field label="Difficulty (1-5)">
                  <Input
                    type="number"
                    min={1}
                    max={5}
                    value={st.difficulty ?? 2}
                    onChange={(e) => patchStem(i, { difficulty: Number(e.target.value) })}
                    readOnly={readOnly}
                    className="w-24"
                  />
                </Field>
                <Field label={t("admin.structured.chapterRef")} hint="Matches a chapter id or title above">
                  <Input
                    value={st.chapter ?? st.chapterId ?? ""}
                    onChange={(e) => {
                      const v = e.target.value || undefined;
                      patchStem(i, st.chapterId && !st.chapter ? { chapterId: v } : { chapter: v });
                    }}
                    readOnly={readOnly}
                    placeholder="ch-001"
                  />
                </Field>
              </ItemRow>
            </div>
          ))
        )}
      </div>
    </CollapseContext.Provider>
  );
}
