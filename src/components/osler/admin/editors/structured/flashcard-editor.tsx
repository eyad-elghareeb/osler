"use client";

import * as React from "react";
import { useI18n } from "@/components/osler/i18n-provider";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  StructuredEditorProps, Field, SectionLabel, CollapseContext, itemSnippet, useCollapseState, useFocusScroll,
  FOCUS_RING_CLASS, ListToolbar, arrayMove, ItemRow, TagListField, ImageListField, MilkdownEditor,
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

export function FlashcardEditor({ value, onChange, readOnly, r2KeyBase, rawR2Key, focusId }: StructuredEditorProps) {
  const { t } = useI18n();
  const dndScope = React.useId();
  const subdeckScope = React.useId();
  const cards: any[] = Array.isArray(value?.cards) ? value.cards : [];
  const subdecks: any[] = Array.isArray(value?.subdecks) ? value.subdecks : [];
  const focusIndex = focusId ? cards.findIndex((c) => c?.id === focusId) : -1;

  // Every hook runs before the shape-based early returns below: the value
  // shape can flip between renders (adding the first subdeck adds `subdecks`),
  // and a conditional hook crashes React.
  const collapseState = useCollapseState(
    cards.map(rowKey),
    focusIndex >= 0 ? rowKey(cards[focusIndex]) : undefined,
  );
  const subdeckCollapse = useCollapseState(subdecks.map(rowKey));
  const { rowActions, pasteIntoList, canPaste, pasteBusy } = useListActions({
    kind: "card",
    idPrefix: "fc",
    items: cards,
    onChange: updateCards,
    readOnly,
  });
  const subdeckActions = useListActions({
    kind: "deck",
    idPrefix: "sd",
    items: subdecks,
    onChange: updateSubdecks,
    readOnly,
  });
  useFocusScroll(focusIndex >= 0 ? focusId : null);

  function updateCards(next: any[]) {
    onChange({ ...value, cards: next });
  }
  function updateSubdecks(next: any[]) {
    onChange({ ...value, subdecks: next });
  }

  if (Array.isArray(value?.decks)) {
    return <SubdecksEditor value={value} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} />;
  }

  if (value?.front != null || value?.back != null) {
    return (
      <div className="space-y-3">
        <Field label={t("admin.structured.front")}>
          <MilkdownEditor
  value={value.front ?? ""}
  onChange={(v) => onChange({ ...value, front: v })}
  readOnly={readOnly}
  r2KeyBase={r2KeyBase}
  rawR2Key={rawR2Key}
  className="min-h-[120px]"
/>
        </Field>
        <Field label={t("admin.structured.back")}>
          <MilkdownEditor
  value={value.back ?? ""}
  onChange={(v) => onChange({ ...value, back: v })}
  readOnly={readOnly}
  r2KeyBase={r2KeyBase}
  rawR2Key={rawR2Key}
  className="min-h-[120px]"
/>
        </Field>
      </div>
    );
  }

  function addCard() {
    updateCards([
      ...cards,
      {
        id: freshId("fc"),
        front: "",
        back: "",
        tags: [],
      },
    ]);
  }
  function moveCard(i: number, delta: number) {
    const j = i + delta;
    if (j < 0 || j >= cards.length) return;
    updateCards(arrayMove(cards, i, j));
  }
  function removeCard(i: number) {
    updateCards(cards.filter((_, idx) => idx !== i));
  }
  function patchCard(i: number, patch: any) {
    updateCards(cards.map((c, idx) => (idx === i ? { ...c, ...patch } : c)));
  }
  function addSubdeck() {
    updateSubdecks([...subdecks, { id: freshId("sd"), title: "" }]);
  }
  function moveSubdeck(i: number, delta: number) {
    const j = i + delta;
    if (j < 0 || j >= subdecks.length) return;
    updateSubdecks(arrayMove(subdecks, i, j));
  }

  return (
    <div className="space-y-4">
      {/* Subdecks */}
      {subdecks.length > 0 && (
        <CollapseContext.Provider value={subdeckCollapse}>
          <div className="space-y-3">
            <SectionLabel>{`${t("admin.structured.subdecks")} (${subdecks.length})`}</SectionLabel>
            <ListToolbar
              onAdd={addSubdeck}
              addLabel={t("admin.structured.addSubdeck")}
              readOnly={readOnly}
              showCollapseControls
              onPaste={subdeckActions.pasteIntoList}
              canPaste={subdeckActions.canPaste}
              pasteBusy={subdeckActions.pasteBusy}
            />
            {subdecks.map((sd, i) => (
              <ItemRow
                key={rowKey(sd)}
                index={i}
                total={subdecks.length}
                {...subdeckActions.rowActions(i, sd)}
                onMove={(d) => moveSubdeck(i, d)}
                onRemove={() => updateSubdecks(subdecks.filter((_, idx) => idx !== i))}
                readOnly={readOnly}
                dragScope={subdeckScope}
                onDragReorder={(from, to) => updateSubdecks(arrayMove(subdecks, from, to))}
                title={sd.title || sd.id || t("admin.structured.newDeck")}
                collapsible
              >
                <div className="grid gap-2 sm:grid-cols-2">
                  <Field label="ID">
                    <Input
                      value={sd.id ?? ""}
                      onChange={(e) => updateSubdecks(subdecks.map((s, idx) => (idx === i ? { ...s, id: e.target.value } : s)))}
                      readOnly={readOnly}
                      className="font-mono text-xs"
                    />
                  </Field>
                  <Field label={t("admin.structured.subdeckTitle")}>
                    <Input
                      value={sd.title ?? ""}
                      onChange={(e) => updateSubdecks(subdecks.map((s, idx) => (idx === i ? { ...s, title: e.target.value } : s)))}
                      readOnly={readOnly}
                      placeholder={t("admin.structured.newDeck")}
                    />
                  </Field>
                </div>
              </ItemRow>
            ))}
          </div>
        </CollapseContext.Provider>
      )}

      {/* Cards */}
      <CollapseContext.Provider value={collapseState}>
        <div className="space-y-3">
          <SectionLabel>{`${t("admin.structured.cards")} (${cards.length})`}</SectionLabel>
          <ListToolbar
            onAdd={addCard}
            addLabel={t("admin.structured.addCard")}
            readOnly={readOnly}
            showCollapseControls
            onPaste={pasteIntoList} canPaste={canPaste} pasteBusy={pasteBusy}
          />
          {cards.length === 0 ? (
            <p className="text-sm text-muted-foreground text-center py-6">{t("admin.structured.noCards")}</p>
          ) : (
          cards.map((c, i) => {
          const isCloze = (c.type ?? "basic") === "cloze";
          return (
            <div key={rowKey(c)} data-focus-id={c?.id ?? undefined} className={cn(focusIndex === i && `rounded-lg ${FOCUS_RING_CLASS}`)}>
            <ItemRow
              index={i}
              total={cards.length}
              {...rowActions(i, c)}
              onMove={(d) => moveCard(i, d)}
              onRemove={() => removeCard(i)}
              readOnly={readOnly}
              dragScope={dndScope}
              onDragReorder={(from, to) => updateCards(arrayMove(cards, from, to))}
              title={`${t("admin.structured.card", { n: i + 1 })}${itemSnippet(c, ["front", "text", "back"])}`}
              collapsible
            >
              <Field label="ID">
                <Input
                  value={c.id ?? ""}
                  onChange={(e) => patchCard(i, { id: e.target.value })}
                  readOnly={readOnly}
                  className="font-mono text-xs"
                  placeholder="fc-001"
                />
              </Field>
              <Field label={t("admin.structured.type")}>
                <Select
                  value={c.type ?? "basic"}
                  onValueChange={(v) => patchCard(i, { type: v === "basic" ? undefined : v })}
                  disabled={readOnly}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="basic">{t("admin.structured.basicFrontBack")}</SelectItem>
                    <SelectItem value="cloze">{t("admin.structured.clozeType")}</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
              {isCloze ? (
                <>
                  <Field label="Text" hint="Use {{c1::answer::hint}} for cloze deletions">
                    <MilkdownEditor
  value={c.text ?? ""}
  onChange={(v) => patchCard(i, { text: v })}
  readOnly={readOnly}
  r2KeyBase={r2KeyBase}
  rawR2Key={rawR2Key}
  className="min-h-[120px]"
/>
                  </Field>
                  <Field label="Extra (shown under answer)">
                    <MilkdownEditor
  value={c.extra ?? ""}
  onChange={(v) => patchCard(i, { extra: v })}
  readOnly={readOnly}
  r2KeyBase={r2KeyBase}
  rawR2Key={rawR2Key}
  className="min-h-[120px]"
/>
                  </Field>
                </>
              ) : (
                <>
                  <Field label="Front">
                    <MilkdownEditor
  value={c.front ?? ""}
  onChange={(v) => patchCard(i, { front: v })}
  readOnly={readOnly}
  r2KeyBase={r2KeyBase}
  rawR2Key={rawR2Key}
  className="min-h-[120px]"
/>
                  </Field>
                  <Field label="Back">
                    <MilkdownEditor
  value={c.back ?? ""}
  onChange={(v) => patchCard(i, { back: v })}
  readOnly={readOnly}
  r2KeyBase={r2KeyBase}
  rawR2Key={rawR2Key}
  className="min-h-[120px]"
/>
                  </Field>
                </>
              )}
              <ImageListField
                label="Image (front)"
                images={c.image}
                onChange={(v) => patchCard(i, { image: v })}
                readOnly={readOnly}
                r2KeyBase={r2KeyBase}
                rawR2Key={rawR2Key}
              />
              <ImageListField
                label="Image (back)"
                images={c.backImage}
                onChange={(v) => patchCard(i, { backImage: v })}
                readOnly={readOnly}
                r2KeyBase={r2KeyBase}
                rawR2Key={rawR2Key}
              />
              <Field label="Audio">
                <Input
                  value={c.audio ?? ""}
                  onChange={(e) => patchCard(i, { audio: e.target.value || undefined })}
                  readOnly={readOnly}
                  placeholder="clip.mp3"
                />
              </Field>
              {subdecks.length > 0 && (
                <Field label="Subdeck">
                  <Select
                    value={c.subdeckId ?? ""}
                    onValueChange={(v) => patchCard(i, { subdeckId: v || undefined })}
                    disabled={readOnly}
                  >
                    <SelectTrigger>
                      <SelectValue placeholder={t("common.none")} />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="">{t("common.none")}</SelectItem>
                      {subdecks.map((sd) => (
                        <SelectItem key={sd.id} value={sd.id}>{sd.title || sd.id}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
              )}
              <TagListField
                label="Tags"
                tags={c.tags ?? []}
                onChange={(v) => patchCard(i, { tags: v })}
                readOnly={readOnly}
              />
            </ItemRow>
            </div>
          );
        }))}
          </div>
        </CollapseContext.Provider>
    </div>
  );
}

export function SubdecksEditor({ value, onChange, readOnly, r2KeyBase, rawR2Key }: StructuredEditorProps) {
  const { t } = useI18n();
  const dndScope = React.useId();
  const decks: any[] = Array.isArray(value?.decks) ? value.decks : [];
  const collapseState = useCollapseState(decks.map(rowKey));

  function update(next: any[]) {
    onChange({ ...value, decks: next });
  }
  const { rowActions, pasteIntoList, canPaste, pasteBusy } = useListActions({
    kind: "deck",
    idPrefix: "deck",
    items: decks,
    onChange: update,
    readOnly,
  });

  function addDeck() {
    update([...decks, { id: freshId("deck"), name: t("admin.structured.newDeck"), cards: [] }]);
  }
  function patchDeck(i: number, patch: any) {
    update(decks.map((d, idx) => (idx === i ? { ...d, ...patch } : d)));
  }
  function removeDeck(i: number) {
    update(decks.filter((_, idx) => idx !== i));
  }
  return (
    <CollapseContext.Provider value={collapseState}>
    <div className="space-y-3">
      <ListToolbar
        onAdd={addDeck}
        addLabel={t("admin.structured.addDeck")}
        readOnly={readOnly}
        showCollapseControls
        onPaste={pasteIntoList} canPaste={canPaste} pasteBusy={pasteBusy}
      />
      {decks.length === 0 ? (
        <p className="text-sm text-muted-foreground text-center py-6">{t("admin.structured.noDecks")}</p>
      ) : (
      decks.map((d, i) => (
        <ItemRow
          key={rowKey(d)}
          index={i}
          total={decks.length}
          {...rowActions(i, d)}
          onMove={(delta) => update(arrayMove(decks, i, i + delta))}
          onRemove={() => removeDeck(i)}
          readOnly={readOnly}
          dragScope={dndScope}
          onDragReorder={(from, to) => update(arrayMove(decks, from, to))}
          title={`${t("admin.structured.deck", { n: i + 1 })}${itemSnippet(d, ["name", "title"])}`}
          collapsible
        >
          <div className="grid gap-2 sm:grid-cols-2">
            <Field label="ID">
              <Input
                value={d.id ?? ""}
                onChange={(e) => patchDeck(i, { id: e.target.value })}
                readOnly={readOnly}
                className="font-mono text-xs"
              />
            </Field>
            <Field label={t("admin.structured.deckName")}>
              <Input
                value={d.name ?? d.title ?? ""}
                onChange={(e) => patchDeck(i, { name: e.target.value, title: e.target.value })}
                readOnly={readOnly}
                placeholder={t("admin.structured.newDeck")}
              />
            </Field>
          </div>
          <Field label={t("admin.structured.cards")}>
            <FlashcardEditor
              value={{ cards: d.cards ?? [] }}
              onChange={(v) => patchDeck(i, { cards: v.cards })}
              readOnly={readOnly}
              r2KeyBase={r2KeyBase}
              rawR2Key={rawR2Key}
            />
          </Field>
        </ItemRow>
      )))}
    </div>
    </CollapseContext.Provider>
  );
}

// ── OSCE editor (full schema: patient, hiddenProfile, rubric, questions) ───