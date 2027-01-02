"use client";

import * as React from "react";
import { Plus, Trash2, ImagePlus, Eye, Loader2, X } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { ImageLightbox } from "@/components/osler/admin/image-lightbox";
import { AdminAssetImage } from "@/components/osler/admin/use-asset-url";
import { uploadImageForEditor, resolveImageForPreview, isImageFile, formatBytes } from "@/components/osler/admin/editors/image-upload";
import {
  StructuredEditorProps, Field, SectionLabel, CollapseContext, itemSnippet, useCollapseState, ListToolbar,
  ItemRow, TagListField, MilkdownEditor, rowKey, useListActions, useRowKeys, useListMutations,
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

export function OsceEditor({ value, onChange, readOnly, r2KeyBase, rawR2Key }: StructuredEditorProps) {
  const { t } = useI18n();
  const dndScope = React.useId();
  const stations: any[] = Array.isArray(value?.stations) ? value.stations : [];
  const stationKeys = useRowKeys(stations);
  const collapseState = useCollapseState(stationKeys);
  // Stable list mutations ride refs (see useListMutations): row callbacks
  // keep identity while untouched stations keep item identity
  // (map-preserve) — memoized rows below then skip re-render.
  const {
    update,
    patch: patchStationAt,
    move: moveStationAt,
    remove: removeStationAt,
    reorder: reorderStations,
    getItems: getStations,
  } = useListMutations(value, onChange, "stations");
  const { rowActions, pasteIntoList, canPaste, pasteBusy } = useListActions({
    kind: "station",
    idPrefix: "osce",
    items: stations,
    onChange: update,
    readOnly,
  });

  const addStation = React.useCallback(() => {
    update([
      ...getStations(),
      {
        id: freshId("osce"),
        title: "",
        type: "history",
        specialty: "",
        difficulty: "Medium",
        task: "",
        time: 10,
        examiner: { name: "", title: "" },
        patient: { name: "", age: 0, gender: "male", avatarSeed: "", opening: "" },
        hiddenProfile: { diagnosis: "", keySymptoms: [], redFlags: [], pastHistory: [], vitalSigns: "" },
        rubric: { mustAsk: [], bonus: [] },
        dataPresented: null,
        questions: [],
      },
    ]);
  }, [update, getStations]);

  return (
    <CollapseContext.Provider value={collapseState}>
    <div className="space-y-2">
      <ListToolbar
        onAdd={addStation}
        addLabel={t("admin.structured.addStation")}
        readOnly={readOnly}
        showCollapseControls
        onPaste={pasteIntoList} canPaste={canPaste} pasteBusy={pasteBusy}
      />
      {stations.length === 0 ? (
        <p className="text-sm text-muted-foreground text-center py-6">{t("admin.structured.noStations")}</p>
      ) : (
        stations.map((s, i) => (
          <StationRow
            key={stationKeys[i] ?? rowKey(s)}
            s={s}
            index={i}
            total={stations.length}
            rowId={stationKeys[i] ?? rowKey(s)}
            rowActions={rowActions}
            readOnly={readOnly}
            dragScope={dndScope}
            onMove={moveStationAt}
            onRemove={removeStationAt}
            onPatch={patchStationAt}
            onDragReorder={reorderStations}
            r2KeyBase={r2KeyBase}
            rawR2Key={rawR2Key}
          />
        ))
      )}
    </div>
    </CollapseContext.Provider>
  );
}

/**
 * Memoized single station row. Receives the stable `s` object identity —
 * untouched rows skip re-render when another row is edited (parent patches
 * map-preserve refs). All callbacks are stable (index-arg form), so props
 * compare equal for every row except the edited one.
 */
export const StationRow = React.memo(function StationRow({
  s,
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
  s: any;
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
  const dataPresented = s.dataPresented ?? {};
  const questionsValue = s.questions ?? [];
  const handleTables = React.useCallback(
    (v: any[]) => onPatch(i, { dataPresented: { ...(s.dataPresented ?? {}), tables: v } }),
    [onPatch, i, s.dataPresented],
  );
  const handleImages = React.useCallback(
    (v: any) => onPatch(i, { dataPresented: { ...(s.dataPresented ?? {}), images: v } }),
    [onPatch, i, s.dataPresented],
  );
  const handleQuestions = React.useCallback(
    (v: any[]) => onPatch(i, { questions: v }),
    [onPatch, i],
  );
  const title = React.useMemo(
    () => `${t("admin.structured.station", { n: i + 1 })}${itemSnippet(s, ["title", "task"])}`,
    [t, i, s],
  );
  return (
    <ItemRow
      index={i}
      total={total}
      {...rowActions(i, s)}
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
          value={s.id ?? ""}
          onChange={(e) => onPatch(i, { id: e.target.value })}
          readOnly={readOnly}
          className="font-mono text-xs"
          placeholder="osce-001"
        />
      </Field>
      <Field label="Title">
        <Input
          value={s.title ?? ""}
          onChange={(e) => onPatch(i, { title: e.target.value })}
          readOnly={readOnly}
        />
      </Field>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <Field label="Type">
          <Select
            value={s.type ?? "history"}
            onValueChange={(v) =>
              onPatch(i, {
                type: v,
                dataPresented:
                  v === "data-interp" ? s.dataPresented ?? {} : s.dataPresented,
              })
            }
            disabled={readOnly}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="history">{t("admin.structured.historyTaking")}</SelectItem>
              <SelectItem value="data-interp">{t("admin.structured.dataInterpretation")}</SelectItem>
            </SelectContent>
          </Select>
        </Field>
        <Field label="Specialty">
          <Input
            value={s.specialty ?? ""}
            onChange={(e) => onPatch(i, { specialty: e.target.value })}
            readOnly={readOnly}
            placeholder={t("admin.structured.specialtyExample")}
          />
        </Field>
        <Field label="Difficulty">
          <Select
            value={s.difficulty ?? "Medium"}
            onValueChange={(v) => onPatch(i, { difficulty: v })}
            disabled={readOnly}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="Easy">{t("admin.structured.easy")}</SelectItem>
              <SelectItem value="Medium">{t("admin.structured.medium")}</SelectItem>
              <SelectItem value="Hard">{t("admin.structured.hard")}</SelectItem>
            </SelectContent>
          </Select>
        </Field>
      </div>
      <Field label="Task">
        <MilkdownEditor
          value={s.task ?? ""}
          onChange={(v) => onPatch(i, { task: v })}
          readOnly={readOnly}
          r2KeyBase={r2KeyBase}
          rawR2Key={rawR2Key}
          className="min-h-[120px]"
        />
      </Field>
      <Field label="Time (minutes)">
        <Input
          type="number"
          value={s.time ?? 10}
          onChange={(e) => onPatch(i, { time: Number(e.target.value) })}
          readOnly={readOnly}
          className="w-24"
        />
      </Field>

      <SectionLabel>{t("admin.structured.examiner")}</SectionLabel>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Name">
          <Input
            value={s.examiner?.name ?? ""}
            onChange={(e) => onPatch(i, { examiner: { ...(s.examiner ?? { name: "", title: "" }), name: e.target.value } })}
            readOnly={readOnly}
          />
        </Field>
        <Field label="Title">
          <Input
            value={s.examiner?.title ?? ""}
            onChange={(e) => onPatch(i, { examiner: { ...(s.examiner ?? { name: "", title: "" }), title: e.target.value } })}
            readOnly={readOnly}
          />
        </Field>
      </div>

      <SectionLabel>{t("admin.structured.patient")}</SectionLabel>
      <div className="grid grid-cols-3 gap-3">
        <Field label="Name">
          <Input
            value={s.patient?.name ?? ""}
            onChange={(e) => onPatch(i, { patient: { ...(s.patient ?? {}), name: e.target.value } })}
            readOnly={readOnly}
          />
        </Field>
        <Field label="Age">
          <Input
            type="number"
            value={s.patient?.age ?? 0}
            onChange={(e) => onPatch(i, { patient: { ...(s.patient ?? {}), age: Number(e.target.value) } })}
            readOnly={readOnly}
          />
        </Field>
        <Field label="Gender">
          <Select
            value={s.patient?.gender ?? "male"}
            onValueChange={(v) => onPatch(i, { patient: { ...(s.patient ?? {}), gender: v } })}
            disabled={readOnly}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="male">{t("admin.structured.male")}</SelectItem>
              <SelectItem value="female">{t("admin.structured.female")}</SelectItem>
            </SelectContent>
          </Select>
        </Field>
      </div>
      <Field label="Avatar seed">
        <Input
          value={s.patient?.avatarSeed ?? ""}
          onChange={(e) => onPatch(i, { patient: { ...(s.patient ?? {}), avatarSeed: e.target.value } })}
          readOnly={readOnly}
        />
      </Field>
      <Field label="Opening">
        <MilkdownEditor
          value={s.patient?.opening ?? ""}
          onChange={(v) => onPatch(i, { patient: { ...(s.patient ?? {}), opening: v } })}
          readOnly={readOnly}
          r2KeyBase={r2KeyBase}
          rawR2Key={rawR2Key}
          className="min-h-[120px]"
          placeholder={t("admin.structured.patientFirstLine")}
        />
      </Field>

      {s.type === "data-interp" && (
        <>
          <SectionLabel>{t("admin.structured.dataPresented")}</SectionLabel>
          <Field label={t("admin.structured.dataScenario")}>
            <MilkdownEditor
              value={s.dataPresented?.scenario ?? ""}
              onChange={(v) =>
                onPatch(i, { dataPresented: { ...(s.dataPresented ?? {}), scenario: v } })
              }
              readOnly={readOnly}
              r2KeyBase={r2KeyBase}
              rawR2Key={rawR2Key}
              className="min-h-[120px]"
              placeholder={t("admin.structured.vignetteExample")}
            />
          </Field>
          <DataTablesField
            tables={dataPresented.tables ?? []}
            onChange={handleTables}
            readOnly={readOnly}
          />
          <DataImagesField
            images={dataPresented.images ?? []}
            onChange={handleImages}
            readOnly={readOnly}
            r2KeyBase={r2KeyBase}
            rawR2Key={rawR2Key}
          />
        </>
      )}

      <SectionLabel>{t("admin.structured.hiddenProfile")}</SectionLabel>
      <Field label="Diagnosis">
        <MilkdownEditor
          value={s.hiddenProfile?.diagnosis ?? ""}
          onChange={(v) => onPatch(i, { hiddenProfile: { ...(s.hiddenProfile ?? {}), diagnosis: v } })}
          readOnly={readOnly}
          r2KeyBase={r2KeyBase}
          rawR2Key={rawR2Key}
          className="min-h-[120px]"
        />
      </Field>
      <TagListField
        label="Key symptoms"
        tags={s.hiddenProfile?.keySymptoms ?? []}
        onChange={(v) => onPatch(i, { hiddenProfile: { ...(s.hiddenProfile ?? {}), keySymptoms: v } })}
        readOnly={readOnly}
      />
      <TagListField
        label="Red flags"
        tags={s.hiddenProfile?.redFlags ?? []}
        onChange={(v) => onPatch(i, { hiddenProfile: { ...(s.hiddenProfile ?? {}), redFlags: v } })}
        readOnly={readOnly}
      />
      <TagListField
        label="Past history"
        tags={s.hiddenProfile?.pastHistory ?? []}
        onChange={(v) => onPatch(i, { hiddenProfile: { ...(s.hiddenProfile ?? {}), pastHistory: v } })}
        readOnly={readOnly}
      />
      <Field label="Vital signs">
        <MilkdownEditor
          value={s.hiddenProfile?.vitalSigns ?? ""}
          onChange={(v) => onPatch(i, { hiddenProfile: { ...(s.hiddenProfile ?? {}), vitalSigns: v } })}
          readOnly={readOnly}
          r2KeyBase={r2KeyBase}
          rawR2Key={rawR2Key}
          className="min-h-[120px]"
          placeholder="BP, HR, RR, O2 sat, Temp"
        />
      </Field>

      <SectionLabel>{t("admin.structured.rubric")}</SectionLabel>
      <TagListField
        label="Must ask"
        tags={s.rubric?.mustAsk ?? []}
        onChange={(v) => onPatch(i, { rubric: { ...(s.rubric ?? { mustAsk: [], bonus: [] }), mustAsk: v } })}
        readOnly={readOnly}
      />
      <TagListField
        label="Bonus"
        tags={s.rubric?.bonus ?? []}
        onChange={(v) => onPatch(i, { rubric: { ...(s.rubric ?? { mustAsk: [], bonus: [] }), bonus: v } })}
        readOnly={readOnly}
      />

      <SectionLabel>{t("admin.structured.questions")}</SectionLabel>
      <OsceQuestionsEditor
        questions={questionsValue}
        onChange={handleQuestions}
        readOnly={readOnly}
        r2KeyBase={r2KeyBase}
        rawR2Key={rawR2Key}
      />
    </ItemRow>
  );
});

export function OsceQuestionsEditor({
  questions,
  onChange,
  readOnly,
  r2KeyBase,
  rawR2Key,
}: {
  questions: any[];
  onChange: (next: any[]) => void;
  readOnly?: boolean;
  r2KeyBase?: string;
  rawR2Key?: string;
}) {
  const { t } = useI18n();
  const dndScope = React.useId();
  const questionKeys = useRowKeys(questions);
  const collapseState = useCollapseState(questionKeys);
  // `questions` arrives as a bare array prop (a parent slice) — wrap it so
  // the ref-riding mutations below stay stable; onChange rides a ref too.
  const sliceValue = React.useMemo(() => ({ questions }), [questions]);
  const onChangeRef = React.useRef(onChange);
  onChangeRef.current = onChange;
  const stableOnChange = React.useCallback((v: any) => onChangeRef.current(v.questions), []);
  // Stable list mutations ride refs (see useListMutations): row callbacks
  // keep identity while untouched questions keep item identity
  // (map-preserve) — memoized rows below then skip re-render.
  const {
    update,
    patch: patchAt,
    move: moveAt,
    remove: removeAt,
    reorder,
    getItems,
  } = useListMutations(sliceValue, stableOnChange, "questions");
  const { rowActions, pasteIntoList, canPaste, pasteBusy } = useListActions({
    kind: "question",
    idPrefix: "oq",
    items: questions,
    onChange: update,
    readOnly,
  });

  const add = React.useCallback(() => {
    update([...getItems(), { id: freshId("oq"), question: "", answer: "", rubric: "" }]);
  }, [update, getItems]);
  return (
    <CollapseContext.Provider value={collapseState}>
    <div className="space-y-2">
      <ListToolbar
        onAdd={add}
        addLabel={t("admin.structured.addQuestion")}
        readOnly={readOnly}
        showCollapseControls
        onPaste={pasteIntoList} canPaste={canPaste} pasteBusy={pasteBusy}
      />
      {questions.length === 0 ? (
        <p className="text-xs text-muted-foreground text-center py-4">{t("admin.structured.noQuestions")}</p>
      ) : (
      questions.map((q, i) => (
        <OsceQuestionRow
          key={q?.id ? questionKeys[i] : `idx-${i}`}
          q={q}
          index={i}
          total={questions.length}
          rowId={q?.id ? questionKeys[i] : `idx-${i}`}
          rowActions={rowActions}
          readOnly={readOnly}
          dragScope={dndScope}
          onMove={moveAt}
          onRemove={removeAt}
          onPatch={patchAt}
          onDragReorder={reorder}
          r2KeyBase={r2KeyBase}
          rawR2Key={rawR2Key}
        />
      )))}
    </div>
    </CollapseContext.Provider>
  );
}

/**
 * Memoized single OSCE question row. Same contract as StationRow above:
 * stable item identity plus stable index-arg callbacks let untouched rows
 * skip re-render. Id-less legacy questions keep position keys (`idx-<i>`,
 * see rowActions) and index React keys — a content hash would re-hash on
 * every keystroke and snap an expanded row shut while typing in it.
 */
export const OsceQuestionRow = React.memo(function OsceQuestionRow({
  q,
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
  q: any;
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
  const title = React.useMemo(() => `Q${i + 1}${itemSnippet(q, ["question"])}`, [i, q]);
  return (
    <ItemRow
      index={i}
      total={total}
      {...rowActions(i, q)}
      itemId={rowId}
      onMove={handleMove}
      onRemove={handleRemove}
      readOnly={readOnly}
      dragScope={dragScope}
      onDragReorder={onDragReorder}
      title={title}
      collapsible
    >
      <MilkdownEditor
        value={q.question ?? ""}
        onChange={(v) => onPatch(i, { question: v })}
        readOnly={readOnly}
        r2KeyBase={r2KeyBase}
        rawR2Key={rawR2Key}
        className="min-h-[120px]"
        placeholder={t("admin.structured.questionExample")}
      />
      <MilkdownEditor
        value={q.answer ?? ""}
        onChange={(v) => onPatch(i, { answer: v })}
        readOnly={readOnly}
        r2KeyBase={r2KeyBase}
        rawR2Key={rawR2Key}
        className="min-h-[120px]"
        placeholder={t("admin.structured.answerExample")}
      />
      <Textarea aria-label={t("admin.structured.rubricExample")}
        value={q.rubric ?? ""}
        onChange={(e) => onPatch(i, { rubric: e.target.value })}
        readOnly={readOnly}
        rows={2}
        placeholder={t("admin.structured.rubricExample")}
      />
    </ItemRow>
  );
});

// ── Data-interpretation "Data presented" editors ──────────────────────────

export function DataTablesField({
  tables,
  onChange,
  readOnly,
}: {
  tables: any[];
  onChange: (next: any[]) => void;
  readOnly?: boolean;
}) {
  const { t } = useI18n();
  const list: any[] = Array.isArray(tables) ? tables : [];

  // Tables and rows carry no ids — position keys plus index React keys keep
  // them stable while typing (see rowActions doc). Callbacks ride refs so
  // memoized table blocks below skip re-render when a sibling is edited
  // (untouched tables/rows keep reference identity via map-preserve).
  const listRef = React.useRef(list);
  listRef.current = list;
  const onChangeRef = React.useRef(onChange);
  onChangeRef.current = onChange;
  const patchTable = React.useCallback((ti: number, p: any) => {
    const l = listRef.current;
    onChangeRef.current(l.map((tb, idx) => (idx === ti ? { ...tb, ...p } : tb)));
  }, []);
  const addTable = React.useCallback(() => {
    onChangeRef.current([...listRef.current, { title: "", headers: ["Result", "Value"], rows: [["", ""]] }]);
  }, []);
  const removeTable = React.useCallback((ti: number) => {
    onChangeRef.current(listRef.current.filter((_, idx) => idx !== ti));
  }, []);
  const patchHeaders = React.useCallback((ti: number, v: string[]) => {
    const l = listRef.current;
    onChangeRef.current(l.map((tb, idx) => (idx === ti ? { ...tb, headers: v } : tb)));
  }, []);
  const addTableRow = React.useCallback((ti: number) => {
    const l = listRef.current;
    const n = Math.max(1, (l[ti]?.headers || []).length);
    onChangeRef.current(
      l.map((tb, idx) =>
        (idx === ti ? { ...tb, rows: [...(tb?.rows || []), Array.from({ length: n }, () => "")] } : tb)),
    );
  }, []);
  const removeTableRow = React.useCallback((ti: number, ri: number) => {
    const l = listRef.current;
    onChangeRef.current(
      l.map((tb, idx) =>
        (idx === ti ? { ...tb, rows: (tb?.rows || []).filter((_: any, ridx: number) => ridx !== ri) } : tb)),
    );
  }, []);
  const patchCell = React.useCallback((ti: number, ri: number, ci: number, v: string) => {
    const l = listRef.current;
    onChangeRef.current(
      l.map((tb, idx) => {
        if (idx !== ti) return tb;
        return {
          ...tb,
          rows: (tb.rows || []).map((r: string[], ridx: number) =>
            (ridx === ri ? r.map((c, cidx) => (cidx === ci ? v : c)) : r)),
        };
      }),
    );
  }, []);

  return (
    <div className="space-y-2">
      {list.map((tb, i) => (
        <DataTableBlock
          key={i}
          tb={tb}
          index={i}
          readOnly={readOnly}
          onPatchTable={patchTable}
          onRemoveTable={removeTable}
          onPatchHeaders={patchHeaders}
          onAddRow={addTableRow}
          onRemoveRow={removeTableRow}
          onPatchCell={patchCell}
        />
      ))}
      {!readOnly && (
        <Button size="sm" variant="ghost" onClick={addTable} className="text-xs">
          <Plus className="size-3 me-1" /> {t("admin.structured.addTable")}
        </Button>
      )}
    </div>
  );
}

/**
 * Memoized single data table. Tables carry no ids, so the parent uses
 * position keys plus index React keys (see rowActions doc) — a content hash
 * would re-hash on every keystroke. Untouched tables keep reference identity
 * via map-preserve patches and skip re-render.
 */
export const DataTableBlock = React.memo(function DataTableBlock({
  tb,
  index: ti,
  readOnly,
  onPatchTable,
  onRemoveTable,
  onPatchHeaders,
  onAddRow,
  onRemoveRow,
  onPatchCell,
}: {
  tb: any;
  index: number;
  readOnly?: boolean;
  onPatchTable: (ti: number, p: any) => void;
  onRemoveTable: (ti: number) => void;
  onPatchHeaders: (ti: number, v: string[]) => void;
  onAddRow: (ti: number) => void;
  onRemoveRow: (ti: number, ri: number) => void;
  onPatchCell: (ti: number, ri: number, ci: number, v: string) => void;
}) {
  const { t } = useI18n();
  const handleRemove = React.useCallback(() => onRemoveTable(ti), [onRemoveTable, ti]);
  const handleAddRow = React.useCallback(() => onAddRow(ti), [onAddRow, ti]);
  const handleHeaders = React.useCallback((v: string[]) => onPatchHeaders(ti, v), [onPatchHeaders, ti]);
  const rows: string[][] = tb.rows || [];
  return (
    <div className="border border-border rounded-xl p-2 space-y-2 bg-card/60">
      <div className="flex items-center justify-between gap-2">
        <Input aria-label={t("admin.structured.dataTableTitle")}
          value={tb.title ?? ""}
          onChange={(e) => onPatchTable(ti, { title: e.target.value })}
          readOnly={readOnly}
          placeholder={t("admin.structured.dataTableTitle")}
          className="text-xs"
        />
        {!readOnly && (
          <Button
            size="iconSm"
            variant="ghost"
            className="text-destructive hover:text-destructive hover:bg-destructive/10 active:bg-destructive/20 shrink-0"
            onClick={handleRemove}
            aria-label={t("admin.structured.removeTable")}
          >
            <Trash2 className="size-3.5" />
          </Button>
        )}
      </div>
      <TagListField
        label={t("admin.structured.dataHeaders")}
        tags={tb.headers ?? []}
        onChange={handleHeaders}
        readOnly={readOnly}
      />
      {rows.map((row, ri) => (
        <DataTableDataRow
          key={ri}
          row={row}
          tableIndex={ti}
          rowIndex={ri}
          readOnly={readOnly}
          onPatchCell={onPatchCell}
          onRemoveRow={onRemoveRow}
        />
      ))}
      {!readOnly && (
        <div className="flex gap-1.5">
          <Button size="sm" variant="ghost" onClick={handleAddRow} className="text-xs">
            <Plus className="size-3 me-1" /> {t("admin.structured.addRow")}
          </Button>
        </div>
      )}
    </div>
  );
});

/** Memoized single data-table row (id-less micro-row: index React key). */
export const DataTableDataRow = React.memo(function DataTableDataRow({
  row,
  tableIndex: ti,
  rowIndex: ri,
  readOnly,
  onPatchCell,
  onRemoveRow,
}: {
  row: string[];
  tableIndex: number;
  rowIndex: number;
  readOnly?: boolean;
  onPatchCell: (ti: number, ri: number, ci: number, v: string) => void;
  onRemoveRow: (ti: number, ri: number) => void;
}) {
  const { t } = useI18n();
  const handleRemove = React.useCallback(() => onRemoveRow(ti, ri), [onRemoveRow, ti, ri]);
  return (
    <div className="flex items-center gap-1.5">
      {row.map((cell, ci) => (
        <Input aria-label={t("admin.structured.tableCell", { n: ci + 1 })}
          key={ci}
          value={cell ?? ""}
          onChange={(e) => onPatchCell(ti, ri, ci, e.target.value)}
          readOnly={readOnly}
          className="text-xs flex-1 min-w-0"
        />
      ))}
      {!readOnly && (
        <Button
          size="iconSm"
          variant="ghost"
          className="text-destructive hover:text-destructive hover:bg-destructive/10 active:bg-destructive/20 shrink-0"
          onClick={handleRemove}
          aria-label={t("admin.structured.removeRow")}
        >
          <X className="size-3.5" />
        </Button>
      )}
    </div>
  );
});

export function DataImagesField({
  images,
  onChange,
  readOnly,
  r2KeyBase,
  rawR2Key,
}: {
  images: any;
  onChange: (next: any) => void;
  readOnly?: boolean;
  r2KeyBase?: string;
  rawR2Key?: string;
}) {
  const { t } = useI18n();
  const { toast } = useToast();
  const arr: Array<{ title?: string; caption?: string; alt?: string; src?: string }> = React.useMemo(() => {
    if (!images) return [];
    if (Array.isArray(images)) return images.map((im: any) => ({ ...im }));
    if (typeof images === "object") return [{ ...images }];
    return [];
  }, [images]);

  // Images carry no ids — position keys plus index React keys keep them
  // stable while typing (see rowActions doc). Commit/patch/remove ride refs
  // so memoized image rows below skip re-render when a sibling is edited.
  const arrRef = React.useRef(arr);
  arrRef.current = arr;
  const onChangeRef = React.useRef(onChange);
  onChangeRef.current = onChange;
  const commit = React.useCallback((next: Array<{ title?: string; caption?: string; alt?: string; src?: string }>) => {
    if (next.length === 0) onChangeRef.current(undefined);
    else if (next.length === 1) onChangeRef.current(next[0]);
    else onChangeRef.current(next);
  }, []);
  const patchField = React.useCallback((i: number, field: string, v: string) => {
    const a = arrRef.current;
    commit(a.map((im, idx) => (idx === i ? { ...im, [field]: v } : im)));
  }, [commit]);
  const removeAt = React.useCallback((i: number) => {
    commit(arrRef.current.filter((_, idx) => idx !== i));
  }, [commit]);
  const addBlank = React.useCallback(() => {
    commit([...arrRef.current, { title: "", src: "" }]);
  }, [commit]);

  const [previewIdx, setPreviewIdx] = React.useState<number | null>(null);
  const fileRef = React.useRef<HTMLInputElement>(null);
  const [dragActive, setDragActive] = React.useState(false);
  const [uploading, setUploading] = React.useState(false);
  const canUpload = !!(r2KeyBase || rawR2Key);

  async function handleUpload(file: File): Promise<void> {
    if (!isImageFile(file)) {
      toast({ title: t("admin.markdown.notAnImage"), variant: "destructive" });
      return;
    }
    if (!canUpload) {
      toast({ title: t("admin.structured.cannotUpload"), variant: "destructive" });
      return;
    }
    setUploading(true);
    try {
      const result = await uploadImageForEditor(file, { r2KeyBase, rawR2Key });
      commit([...arrRef.current, { src: result.ref, title: file.name.replace(/\.[^.]+$/, ""), alt: file.name.replace(/\.[^.]+$/, "") }]);
      toast({
        title: result.converted
          ? t("admin.markdown.optimized", {
              before: formatBytes(result.originalBytes),
              after: formatBytes(result.optimizedBytes),
            })
          : t("admin.markdown.uploaded", { name: file.name }),
        description: result.key,
      });
    } catch (err: any) {
      toast({
        title: t("admin.markdown.uploadFailed"),
        description: err?.message ?? String(err),
        variant: "destructive",
      });
    } finally {
      setUploading(false);
    }
  }

  async function handleFiles(files: File[] | FileList): Promise<void> {
    const imgs = Array.from(files).filter(isImageFile);
    if (imgs.length === 0) {
      toast({ title: t("admin.markdown.notAnImage"), variant: "destructive" });
      return;
    }
    for (const f of imgs) await handleUpload(f);
  }

  return (
    <Field label={t("admin.structured.dataImages")} hint={canUpload ? t("admin.structured.dropOrPasteHint") : undefined}>
      <div
        className={cn(
          "space-y-1.5 relative rounded-xs transition-colors",
          dragActive && "ring-2 ring-inset ring-primary/60 bg-primary/5"
        )}
        onDrop={(e) => {
          if (readOnly || !e.dataTransfer?.files?.length) return;
          if (!Array.from(e.dataTransfer.files).some(isImageFile)) return;
          e.preventDefault();
          setDragActive(false);
          void handleFiles(e.dataTransfer.files);
        }}
        onDragOver={(e) => {
          if (readOnly || !e.dataTransfer) return;
          if (!Array.from(e.dataTransfer.types).includes("Files")) return;
          e.preventDefault();
          setDragActive(true);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget === e.target) setDragActive(false);
        }}
        onPaste={(e) => {
          if (readOnly) return;
          const items = e.clipboardData?.items;
          if (!items) return;
          const imgs: File[] = [];
          for (let i = 0; i < items.length; i++) {
            const it = items[i];
            if (it.kind === "file" && it.type.startsWith("image/")) {
              const f = it.getAsFile();
              if (f) imgs.push(f);
            }
          }
          if (imgs.length === 0) return;
          e.preventDefault();
          void handleFiles(imgs);
        }}
      >
        {arr.map((img, i) => (
          <DataImageRow
            key={i}
            img={img}
            index={i}
            readOnly={readOnly}
            r2KeyBase={r2KeyBase}
            rawR2Key={rawR2Key}
            onPatchField={patchField}
            onRemove={removeAt}
            onPreview={setPreviewIdx}
          />
        ))}
        {!readOnly && (
          <div className="flex gap-1.5 flex-wrap items-center">
            <Button size="sm" variant="ghost" onClick={addBlank} className="text-xs">
              <Plus className="size-3 me-1" /> {t("admin.structured.addImage")}
            </Button>
            {canUpload && (
              <>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => fileRef.current?.click()}
                  disabled={uploading}
                  className="text-xs"
                >
                  {uploading
                    ? <Loader2 className="size-3 me-1 animate-spin" />
                    : <ImagePlus className="size-3 me-1" />}
                  {t("admin.structured.uploadImage")}
                </Button>
                <input
                  ref={fileRef}
                  type="file"
                  accept="image/*"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    if (e.target.files && e.target.files.length > 0) {
                      void handleFiles(e.target.files);
                    }
                    e.target.value = "";
                  }}
                />
              </>
            )}
          </div>
        )}
        {dragActive && (
          <div className="absolute inset-0 z-10 flex items-center justify-center bg-primary/10 border-2 border-dashed border-primary/60 rounded-xs pointer-events-none">
            <div className="flex flex-col items-center gap-1 text-primary">
              <ImagePlus className="size-5" />
              <span className="text-2xs font-medium">{t("admin.markdown.dropToUpload")}</span>
            </div>
          </div>
        )}
      </div>

      {previewIdx != null && arr[previewIdx]?.src && (
        <ImageLightbox
          open={previewIdx != null}
          onOpenChange={(open) => { if (!open) setPreviewIdx(null); }}
          src={resolveImageForPreview(arr[previewIdx].src, { r2KeyBase, rawR2Key })}
          alt={arr[previewIdx].alt}
          fileName={arr[previewIdx].src.split("/").pop()}
        />
      )}
    </Field>
  );
}

/**
 * Memoized single data image (id-less micro-row: index React key). Untouched
 * images keep reference identity via map-preserve patches and skip re-render.
 */
export const DataImageRow = React.memo(function DataImageRow({
  img,
  index: i,
  readOnly,
  r2KeyBase,
  rawR2Key,
  onPatchField,
  onRemove,
  onPreview,
}: {
  img: { title?: string; caption?: string; alt?: string; src?: string };
  index: number;
  readOnly?: boolean;
  r2KeyBase?: string;
  rawR2Key?: string;
  onPatchField: (i: number, field: string, v: string) => void;
  onRemove: (i: number) => void;
  onPreview: (i: number) => void;
}) {
  const { t } = useI18n();
  const handleRemove = React.useCallback(() => onRemove(i), [onRemove, i]);
  const handlePreview = React.useCallback(() => onPreview(i), [onPreview, i]);
  return (
    <div className="grid grid-cols-[1fr_1fr_auto] gap-1.5 items-start">
      <Input aria-label={t("admin.structured.imageTitle")}
        value={img.title ?? ""}
        onChange={(e) => onPatchField(i, "title", e.target.value)}
        readOnly={readOnly}
        placeholder={t("admin.structured.imageTitle")}
        className="text-xs"
      />
      <Input aria-label={t("admin.structured.imageSrc")}
        value={img.src ?? ""}
        onChange={(e) => onPatchField(i, "src", e.target.value)}
        readOnly={readOnly}
        placeholder="ecg.png or images/ecg.png"
        className="text-xs font-mono"
      />
      {!readOnly && (
        <Button
          size="iconSm"
          variant="ghost"
          className="text-destructive hover:text-destructive hover:bg-destructive/10 active:bg-destructive/20"
          onClick={handleRemove}
          aria-label={t("admin.structured.removeImage")}
        >
          <Trash2 className="size-3.5" />
        </Button>
      )}
      <Input aria-label={t("admin.structured.imageCaption")}
        value={img.caption ?? ""}
        onChange={(e) => onPatchField(i, "caption", e.target.value)}
        readOnly={readOnly}
        placeholder={t("admin.structured.imageCaption")}
        className="text-xs"
      />
      <Input aria-label={t("admin.structured.imageAlt")}
        value={img.alt ?? ""}
        onChange={(e) => onPatchField(i, "alt", e.target.value)}
        readOnly={readOnly}
        placeholder={t("admin.structured.imageAlt")}
        className="text-xs"
      />
      <span />
      {img.src && (
        <div className="col-span-3 -mt-1 mb-1">
          <button
            type="button"
            onClick={handlePreview}
            disabled={readOnly}
            className="group relative block h-20 w-full overflow-hidden rounded-xl border border-border bg-muted/40"
            aria-label={t("admin.preview.previewImage")}
            title={t("admin.preview.previewImage")}
          >
            <AdminAssetImage
              url={resolveImageForPreview(img.src, { r2KeyBase, rawR2Key })}
              alt={img.alt ?? ""}
              className="h-full w-full object-contain transition-transform group-hover:scale-105"
              onError={(e) => {
                const el = e.currentTarget as HTMLImageElement;
                el.style.opacity = "0.3";
                el.style.background = "var(--muted)";
              }}
            />
            {/* hover-reveal-ok: decorative overlay on an always-visible control, not an action */}
            <span className="absolute inset-0 flex items-center justify-center bg-primary/0 text-primary opacity-0 transition-opacity group-hover:bg-primary/10 group-hover:opacity-100">
              <Eye className="size-5" />
            </span>
          </button>
        </div>
      )}
    </div>
  );
});

// ── Video editor (full schema: YouTube URL extraction, chapters, etc.) ─────
