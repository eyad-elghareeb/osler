"use client";

import * as React from "react";
import { Eye, ImagePlus, Image as ImageIcon } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AdminAssetImage } from "@/components/osler/admin/use-asset-url";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { AnimatedDisclosure } from "@/components/osler/ui-primitives";
import { FlashcardCardPreview } from "@/components/osler/flashcard-card-preview";
import { ImageLightbox } from "@/components/osler/admin/image-lightbox";
import { resolveImageForPreview } from "@/components/osler/admin/editors/image-upload";
import { clozeIndices, splitCardReviewId } from "@/lib/osler/flashcard-card";
import { collectInlineImageSrcs, type CardAssetBase } from "@/lib/osler/flashcard-render";
import {
  StructuredEditorProps, Field, SectionLabel, CollapseContext, itemSnippet, useCollapseState, useFocusScroll,
  FOCUS_RING_CLASS, ListToolbar, ItemRow, TagListField, ImageListField, MilkdownEditor,
  rowKey, useListActions, useRowKeys, useListMutations,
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
  const { cardId: focusCardId, clozeIdx: focusCloze } = splitCardReviewId(focusId);
  const focusIndex = focusCardId ? cards.findIndex((c) => c?.id === focusCardId) : -1;

  // Every hook runs before the shape-based early returns below: the value
  // shape can flip between renders (adding the first subdeck adds `subdecks`),
  // and a conditional hook crashes React.
  const cardKeys = useRowKeys(cards);
  const subdeckKeys = useRowKeys(subdecks);
  const collapseState = useCollapseState(
    cardKeys,
    focusIndex >= 0 ? cardKeys[focusIndex] : undefined,
  );
  const subdeckCollapse = useCollapseState(subdeckKeys);
  // Stable list mutations ride refs (see useListMutations): row callbacks
  // keep identity while untouched cards keep item identity
  // (map-preserve) — memoized rows below then skip re-render.
  const {
    update: updateCards,
    patch: patchCardAt,
    move: moveCardAt,
    remove: removeCardAt,
    reorder: reorderCards,
    getItems: getCards,
  } = useListMutations(value, onChange, "cards");
  const {
    update: updateSubdecks,
    patch: patchSubdeckAt,
    move: moveSubdeckAt,
    remove: removeSubdeckAt,
    reorder: reorderSubdecks,
    getItems: getSubdecks,
  } = useListMutations(value, onChange, "subdecks");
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
  useFocusScroll(focusIndex >= 0 ? focusCardId : null);

  // Defined before the shape early-returns below: hooks must run on every
  // render (the value shape can flip between renders).
  const addCard = React.useCallback(() => {
    updateCards([
      ...getCards(),
      {
        id: freshId("fc"),
        front: "",
        back: "",
        tags: [],
      },
    ]);
  }, [updateCards, getCards]);
  const addSubdeck = React.useCallback(() => {
    updateSubdecks([...getSubdecks(), { id: freshId("sd"), title: "" }]);
  }, [updateSubdecks, getSubdecks]);

  if (Array.isArray(value?.decks)) {
    return <SubdecksEditor value={value} onChange={onChange} readOnly={readOnly} r2KeyBase={r2KeyBase} rawR2Key={rawR2Key} focusId={focusId} />;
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

  return (
    <div className="space-y-4">
      {/* Subdecks */}
      {subdecks.length > 0 && (
        <CollapseContext.Provider value={subdeckCollapse}>
          <div className="space-y-2">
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
              <SubdeckRow
                key={subdeckKeys[i] ?? rowKey(sd)}
                sd={sd}
                index={i}
                total={subdecks.length}
                rowId={subdeckKeys[i] ?? rowKey(sd)}
                rowActions={subdeckActions.rowActions}
                readOnly={readOnly}
                dragScope={subdeckScope}
                onMove={moveSubdeckAt}
                onRemove={removeSubdeckAt}
                onPatch={patchSubdeckAt}
                onDragReorder={reorderSubdecks}
              />
            ))}
          </div>
        </CollapseContext.Provider>
      )}

      {/* Cards */}
      <CollapseContext.Provider value={collapseState}>
        <div className="space-y-2">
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
          cards.map((c, i) => (
            <CardRow
              key={cardKeys[i] ?? rowKey(c)}
              c={c}
              index={i}
              total={cards.length}
              rowId={cardKeys[i] ?? rowKey(c)}
              rowActions={rowActions}
              focused={focusIndex === i}
              focusCloze={focusIndex === i ? focusCloze : null}
              readOnly={readOnly}
              dragScope={dndScope}
              onMove={moveCardAt}
              onRemove={removeCardAt}
              onPatch={patchCardAt}
              onDragReorder={reorderCards}
              r2KeyBase={r2KeyBase}
              rawR2Key={rawR2Key}
              subdecks={subdecks}
            />
          )))}
          </div>
        </CollapseContext.Provider>
    </div>
  );
}

/**
 * Memoized single card row. Receives the stable `c` object identity —
 * untouched rows skip re-render when another row is edited (parent patches
 * map-preserve refs). All callbacks are stable (index-arg form), so props
 * compare equal for every row except the edited one.
 */
export const CardRow = React.memo(function CardRow({
  c,
  index: i,
  total,
  rowId,
  rowActions,
  focused,
  focusCloze,
  readOnly,
  dragScope,
  onMove,
  onRemove,
  onPatch,
  onDragReorder,
  r2KeyBase,
  rawR2Key,
  subdecks,
}: {
  c: any;
  index: number;
  total: number;
  rowId: string;
  /** Stable factory from useListActions — called during this row's own
   *  render (each call builds a fresh object, so the parent must NOT
   *  pre-call it: that would break memo comparison for every row). */
  rowActions: (index: number, item: any) => Record<string, any>;
  focused: boolean;
  focusCloze?: number | null;
  readOnly?: boolean;
  dragScope: string;
  onMove: (i: number, delta: number) => void;
  onRemove: (i: number) => void;
  onPatch: (i: number, patch: any) => void;
  onDragReorder: (from: number, to: number) => void;
  r2KeyBase?: string;
  rawR2Key?: string;
  subdecks: any[];
}) {
  const { t } = useI18n();
  const isCloze = (c.type ?? "basic") === "cloze";
  const handleMove = React.useCallback((d: number) => onMove(i, d), [onMove, i]);
  const handleRemove = React.useCallback(() => onRemove(i), [onRemove, i]);
  const handleAssets = React.useCallback((patch: any) => onPatch(i, patch), [onPatch, i]);
  const handleTags = React.useCallback((v: string[]) => onPatch(i, { tags: v }), [onPatch, i]);
  const title = React.useMemo(
    () => `${t("admin.structured.card", { n: i + 1 })}${itemSnippet(c, ["front", "text", "back"])}`,
    [t, i, c],
  );
  const tagsValue = c.tags ?? [];
  return (
    <div data-focus-id={c?.id ?? undefined} className={cn(focused && `rounded-lg ${FOCUS_RING_CLASS}`)}>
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
      <Field label="ID">
        <Input
          value={c.id ?? ""}
          onChange={(e) => onPatch(i, { id: e.target.value })}
          readOnly={readOnly}
          className="font-mono text-xs"
          placeholder="fc-001"
        />
      </Field>
      <Field label={t("admin.structured.type")}>
        <Select
          value={c.type ?? "basic"}
          onValueChange={(v) => onPatch(i, { type: v === "basic" ? undefined : v })}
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
              onChange={(v) => onPatch(i, { text: v })}
              readOnly={readOnly}
              r2KeyBase={r2KeyBase}
              rawR2Key={rawR2Key}
              className="min-h-[120px]"
            />
          </Field>
          <Field label="Extra (shown under answer)">
            <MilkdownEditor
              value={c.extra ?? ""}
              onChange={(v) => onPatch(i, { extra: v })}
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
              onChange={(v) => onPatch(i, { front: v })}
              readOnly={readOnly}
              r2KeyBase={r2KeyBase}
              rawR2Key={rawR2Key}
              className="min-h-[120px]"
            />
          </Field>
          <Field label="Back">
            <MilkdownEditor
              value={c.back ?? ""}
              onChange={(v) => onPatch(i, { back: v })}
              readOnly={readOnly}
              r2KeyBase={r2KeyBase}
              rawR2Key={rawR2Key}
              className="min-h-[120px]"
            />
          </Field>
        </>
      )}
      <CardAssetFields
        card={c}
        onPatch={handleAssets}
        readOnly={readOnly}
        r2KeyBase={r2KeyBase}
        rawR2Key={rawR2Key}
      />
      <CardPreviewField
        card={c}
        r2KeyBase={r2KeyBase}
        rawR2Key={rawR2Key}
        clozeIdx={focusCloze}
      />
      {subdecks.length > 0 && (
        <Field label="Subdeck">
          <Select
            value={c.subdeckId ?? ""}
            onValueChange={(v) => onPatch(i, { subdeckId: v || undefined })}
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
        tags={tagsValue}
        onChange={handleTags}
        readOnly={readOnly}
      />
    </ItemRow>
    </div>
  );
});

/**
 * Memoized single subdeck row. Same contract as CardRow above: stable item
 * identity plus stable index-arg callbacks let untouched rows skip re-render.
 */
export const SubdeckRow = React.memo(function SubdeckRow({
  sd,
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
}: {
  sd: any;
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
}) {
  const { t } = useI18n();
  const handleMove = React.useCallback((d: number) => onMove(i, d), [onMove, i]);
  const handleRemove = React.useCallback(() => onRemove(i), [onRemove, i]);
  const title = React.useMemo(
    () => sd.title || sd.id || t("admin.structured.newDeck"),
    [sd, t],
  );
  return (
    <ItemRow
      index={i}
      total={total}
      {...rowActions(i, sd)}
      itemId={rowId}
      onMove={handleMove}
      onRemove={handleRemove}
      readOnly={readOnly}
      dragScope={dragScope}
      onDragReorder={onDragReorder}
      title={title}
      collapsible
    >
      <div className="grid gap-1.5 sm:grid-cols-2">
        <Field label="ID">
          <Input
            value={sd.id ?? ""}
            onChange={(e) => onPatch(i, { id: e.target.value })}
            readOnly={readOnly}
            className="font-mono text-xs"
          />
        </Field>
        <Field label={t("admin.structured.subdeckTitle")}>
          <Input
            value={sd.title ?? ""}
            onChange={(e) => onPatch(i, { title: e.target.value })}
            readOnly={readOnly}
            placeholder={t("admin.structured.newDeck")}
          />
        </Field>
      </div>
    </ItemRow>
  );
});

/** Asset base for previewing a card in the editor: the R2 key being edited, not
 *  the published URL — a draft has never been published, and the published key
 *  for a raw pack file is exactly the file the admin is looking at. */
function useCardAssetBase(r2KeyBase?: string, rawR2Key?: string): CardAssetBase {
  return React.useMemo(
    () => ({ resolveAsset: (src: string) => resolveImageForPreview(src, { r2KeyBase, rawR2Key }) }),
    [r2KeyBase, rawR2Key],
  );
}

/**
 * A card's images and audio.
 *
 * Two groups, because a card carries them two ways and only one was visible:
 *  · the STRUCTURED `image` / `backImage` fields, editable above; and
 *  · INLINE references embedded in the card body — `![alt](src)` or a raw
 *    `<img src="…">`. Every image in the live packs is inline (16-31 per pack),
 *    so the field-only view reported a 30-image card as having no images, and
 *    an author had no way to see or check one.
 *
 * The inline list is an INVENTORY, read-only by design: it reports what the
 * body already references. Rewriting authored markup behind the author's back
 * is not something an editor should do silently, so the tiles only open the
 * lightbox.
 */
function CardAssetFields({
  card,
  onPatch,
  readOnly,
  r2KeyBase,
  rawR2Key,
}: {
  card: any;
  onPatch: (patch: any) => void;
  readOnly?: boolean;
  r2KeyBase?: string;
  rawR2Key?: string;
}) {
  const { t } = useI18n();
  const [lightbox, setLightbox] = React.useState<string | null>(null);
  const inlineSrcs = React.useMemo(() => collectInlineImageSrcs(card ?? {}), [card]);
  const structuredCount = [card?.image, card?.backImage].filter((v) => v != null).length;

  return (
    <div className="space-y-2">
      <AnimatedDisclosure
        label={structuredCount > 0 ? `${t("admin.structured.images")} (${structuredCount})` : t("admin.structured.images")}
        icon={ImagePlus}
        defaultOpen={structuredCount > 0}
      >
        <div className="space-y-3">
          <ImageListField
            label="Image (front)"
            images={card.image}
            onChange={(v) => onPatch({ image: v })}
            readOnly={readOnly}
            r2KeyBase={r2KeyBase}
            rawR2Key={rawR2Key}
            hint="images/ecg.png"
          />
          <ImageListField
            label="Image (back)"
            images={card.backImage}
            onChange={(v) => onPatch({ backImage: v })}
            readOnly={readOnly}
            r2KeyBase={r2KeyBase}
            rawR2Key={rawR2Key}
            hint="images/ecg.png"
          />
          <Field label="Audio" hint="media/clip.mp3">
            <Input
              value={card.audio ?? ""}
              onChange={(e) => onPatch({ audio: e.target.value || undefined })}
              readOnly={readOnly}
              placeholder="media/clip.mp3"
            />
          </Field>
        </div>
      </AnimatedDisclosure>

      {inlineSrcs.length > 0 && (
        <Field
          label={`${t("admin.structured.inlineImages")} (${inlineSrcs.length})`}
          hint={t("admin.structured.inlineImagesHint")}
        >
          <div className="flex flex-wrap gap-1.5">
            {inlineSrcs.map((src, i) => (
              <button
                key={`${src}-${i}`}
                type="button"
                onClick={() => setLightbox(src)}
                title={src}
                aria-label={src}
                className="relative size-14 overflow-hidden rounded-lg border border-border bg-muted/40 transition-colors hover:border-primary/40"
              >
                {/* Placeholder behind the image: while the authenticated
                    asset is still resolving (or when it fails) the tile
                    shows an icon instead of a blank box. */}
                <ImageIcon className="absolute inset-0 m-auto size-5 text-muted-foreground/40" />
                <AdminAssetImage
                  url={resolveImageForPreview(src, { r2KeyBase, rawR2Key })}
                  alt=""
                  loading="lazy"
                  decoding="async"
                  className="relative size-full object-contain"
                  onError={(e) => {
                    // Keep the tile: an author must be able to SEE that an image
                    // is missing, not find it silently absent.
                    e.currentTarget.style.opacity = "0.3";
                  }}
                />
              </button>
            ))}
          </div>
        </Field>
      )}

      {lightbox && (
        <ImageLightbox
          open
          onOpenChange={(open) => { if (!open) setLightbox(null); }}
          src={resolveImageForPreview(lightbox, { r2KeyBase, rawR2Key })}
          fileName={lightbox.split("/").pop()}
        />
      )}
    </div>
  );
}

/**
 * "As the student sees it" for one card.
 *
 * Collapsed by default — it is a verification aid, not a field, and a pack of
 * cards would otherwise render everything twice. It opens by itself for the
 * card a report deep-linked to, and for a cloze deep link it lands on the
 * REPORTED deletion in its hidden state, which is what the report was about.
 */
function CardPreviewField({
  card,
  r2KeyBase,
  rawR2Key,
  clozeIdx,
}: {
  card: any;
  r2KeyBase?: string;
  rawR2Key?: string;
  clozeIdx?: number | null;
}) {
  const { t } = useI18n();
  const base = useCardAssetBase(r2KeyBase, rawR2Key);
  const isDeepLinked = clozeIdx != null;
  const [open, setOpen] = React.useState(isDeepLinked);
  const [flipped, setFlipped] = React.useState(false);
  const indices = clozeIndices(card?.text ?? "");
  // A reported cloze fixes the deletion under review; otherwise the first, which
  // is the one a student meets first.
  const activeIdx = isDeepLinked ? clozeIdx : indices.length > 0 ? indices[0] : null;

  // Follow the deep link when it lands on this row.
  React.useEffect(() => {
    if (isDeepLinked) {
      setOpen(true);
      setFlipped(false);
    }
  }, [isDeepLinked, clozeIdx]);

  return (
    <AnimatedDisclosure
      label={t("admin.structured.cardPreview")}
      icon={Eye}
      open={open}
      onOpenChange={setOpen}
    >
      <div className="rounded-xl border border-border bg-muted/30 p-3">
        <FlashcardCardPreview
          card={card}
          base={base}
          clozeIdx={activeIdx}
          reveal={!isDeepLinked || flipped}
        />
        {activeIdx !== null && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-border pt-2">
            {indices.length > 1 && (
              <>
                <span className="text-[11px] text-muted-foreground">
                  {t("admin.structured.clozeDeletions")}
                </span>
                {indices.map((idx) => (
                  <span
                    key={idx}
                    className={cn(
                      "rounded-md border px-1.5 py-0.5 font-mono text-[11px]",
                      idx === activeIdx
                        ? "border-primary/40 bg-primary-soft text-primary"
                        : "border-border text-muted-foreground",
                    )}
                  >
                    c{idx}
                  </span>
                ))}
              </>
            )}
            <Button
              size="xs"
              variant="ghost"
              className="ms-auto"
              onClick={() => setFlipped((f) => !f)}
              title={t("flash.session.flip")}
            >
              <Eye className="size-3 me-1" />
              {t("flash.session.flip")}
            </Button>
          </div>
        )}
      </div>
    </AnimatedDisclosure>
  );
}

export function SubdecksEditor({ value, onChange, readOnly, r2KeyBase, rawR2Key, focusId }: StructuredEditorProps) {
  const { t } = useI18n();
  const dndScope = React.useId();
  const decks: any[] = Array.isArray(value?.decks) ? value.decks : [];
  const deckKeys = useRowKeys(decks);
  const collapseState = useCollapseState(deckKeys);

  // Stable list mutations ride refs (see useListMutations): row callbacks
  // keep identity while untouched decks keep item identity
  // (map-preserve) — memoized rows below then skip re-render.
  const {
    update,
    patch: patchDeckAt,
    move: moveDeckAt,
    remove: removeDeckAt,
    reorder: reorderDecks,
    getItems: getDecks,
  } = useListMutations(value, onChange, "decks");
  const { rowActions, pasteIntoList, canPaste, pasteBusy } = useListActions({
    kind: "deck",
    idPrefix: "deck",
    items: decks,
    onChange: update,
    readOnly,
  });

  const addDeck = React.useCallback(() => {
    update([...getDecks(), { id: freshId("deck"), name: t("admin.structured.newDeck"), cards: [] }]);
  }, [update, getDecks, t]);
  return (
    <CollapseContext.Provider value={collapseState}>
    <div className="space-y-2">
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
        <DeckRow
          key={deckKeys[i] ?? rowKey(d)}
          d={d}
          index={i}
          total={decks.length}
          rowId={deckKeys[i] ?? rowKey(d)}
          rowActions={rowActions}
          readOnly={readOnly}
          dragScope={dndScope}
          onMove={moveDeckAt}
          onRemove={removeDeckAt}
          onPatch={patchDeckAt}
          onDragReorder={reorderDecks}
          r2KeyBase={r2KeyBase}
          rawR2Key={rawR2Key}
          focusId={focusId}
        />
      )))}
    </div>
    </CollapseContext.Provider>
  );
}

/**
 * Memoized single deck row (legacy `decks` shape). Same contract as CardRow
 * above: stable item identity plus stable index-arg callbacks let untouched
 * rows skip re-render. The nested FlashcardEditor only re-renders when this
 * deck's own object identity changes.
 */
export const DeckRow = React.memo(function DeckRow({
  d,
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
  focusId,
}: {
  d: any;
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
  focusId?: string | null;
}) {
  const { t } = useI18n();
  const handleMove = React.useCallback((delta: number) => onMove(i, delta), [onMove, i]);
  const handleRemove = React.useCallback(() => onRemove(i), [onRemove, i]);
  const handleCards = React.useCallback((v: any) => onPatch(i, { cards: v.cards }), [onPatch, i]);
  const cardsValue = React.useMemo(() => ({ cards: d.cards ?? [] }), [d.cards]);
  const title = React.useMemo(
    () => `${t("admin.structured.deck", { n: i + 1 })}${itemSnippet(d, ["name", "title"])}`,
    [t, i, d],
  );
  return (
    <ItemRow
      index={i}
      total={total}
      {...rowActions(i, d)}
      itemId={rowId}
      onMove={handleMove}
      onRemove={handleRemove}
      readOnly={readOnly}
      dragScope={dragScope}
      onDragReorder={onDragReorder}
      title={title}
      collapsible
    >
      <div className="grid gap-1.5 sm:grid-cols-2">
        <Field label="ID">
          <Input
            value={d.id ?? ""}
            onChange={(e) => onPatch(i, { id: e.target.value })}
            readOnly={readOnly}
            className="font-mono text-xs"
          />
        </Field>
        <Field label={t("admin.structured.deckName")}>
          <Input
            value={d.name ?? d.title ?? ""}
            onChange={(e) => onPatch(i, { name: e.target.value, title: e.target.value })}
            readOnly={readOnly}
            placeholder={t("admin.structured.newDeck")}
          />
        </Field>
      </div>
      <Field label={t("admin.structured.cards")}>
        <FlashcardEditor
          value={cardsValue}
          onChange={handleCards}
          readOnly={readOnly}
          r2KeyBase={r2KeyBase}
          rawR2Key={rawR2Key}
          focusId={focusId}
        />
      </Field>
    </ItemRow>
  );
});

// ── OSCE editor (full schema: patient, hiddenProfile, rubric, questions) ───