"use client";

import * as React from "react";
import dynamic from "next/dynamic";
import { ChevronUp, ChevronDown, ChevronRight, ChevronsDown, ChevronsUp, Plus, Trash2, ImagePlus, Image as ImageIcon, GripVertical, Eye, Loader2, Copy, CopyPlus, ClipboardPaste, MoreHorizontal, X, Tags, FileText } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { choiceLetter } from "@/lib/osler/i18n";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useToast } from "@/hooks/use-toast";
import { ImageLightbox } from "@/components/osler/admin/image-lightbox";
import { AdminAssetImage } from "@/components/osler/admin/use-asset-url";
import { uploadImageForEditor, resolveImageForPreview, isImageFile, formatBytes } from "@/components/osler/admin/editors/image-upload";
import { BlocksPanel } from "@/components/osler/admin/editors/blocks-panel";
import { AnimatedDisclosure } from "@/components/osler/ui-primitives";
import { reidItem, useItemClipboard, freshId, type ItemKind } from "@/components/osler/admin/editors/item-clipboard";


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














// Milkdown is a heavyweight WYSIWYG framework that this module only needs
// for rich-text fields. Loading it lazily keeps the entire @milkdown/* stack
// out of the admin content route's initial bundle — it streams in on first
// use instead.
export const MilkdownEditor = dynamic(
  () => import("@/components/osler/milkdown-editor").then((m) => ({ default: m.MilkdownEditor })),
  {
    ssr: false,
    loading: () => <div className="h-24 rounded-lg bg-muted/40 animate-pulse" />,
  },
);






// ── Shared types ───────────────────────────────────────────────────────────

export interface StructuredEditorProps {
  /** Current parsed object. */
  value: any;
  /** Called whenever the user mutates the object. The parent is responsible
   *  for serializing back to JSON and persisting via the admin API. */
  onChange: (next: any) => void;
  /** Whether the editor is read-only (e.g. content is in "pending" state). */
  readOnly?: boolean;
  /** Optional R2 key base for the content_object — used to resolve image
   *  uploads. When provided, the ImageField component shows an "Upload" button
   *  that uploads to `<r2_key_base>/images/<name>` and inserts the reference. */
  r2KeyBase?: string;
  /** Optional raw R2 key for in-place editing of a content-files/.../file
   *  without a managed content_object. Used to resolve image uploads when
   *  `r2KeyBase` is not provided. */
  rawR2Key?: string;
  /** Library article sidecar metadata (`.meta.json` merged view). Only used
   *  by LibraryArticleEditor; edited through the Metadata panel and persisted
   *  by the parent alongside the body. */
  meta?: Record<string, unknown> | null;
  /** Hide the pack-level ChaptersEditor section. Used by MixedEditor, which
   *  renders one shared chapters section above its embedded sub-editors. */
  hideChapters?: boolean;
  /** Question/prompt id to expand, scroll to and highlight on mount.
   *  Set from `?focus=<qid>` deep links (e.g. support-ticket shortcuts). */
  focusId?: string | null;
  /** Two-column card grid on very wide screens. When false the list renders
   *  a single column. Defaults to true (current behaviour) when omitted. */
  twoColumn?: boolean;
}

// ── Helpers ────────────────────────────────────────────────────────────────

export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  // The visible label names the control: clone it onto a single child that
  // does not already carry a name, so a screen reader does not announce an
  // unnamed field whose label is plainly on screen. A Select forwards the
  // name to its trigger (see ui/select.tsx); a wrapper div just ignores it.
  const control =
    React.isValidElement(children) &&
    !(children.props as Record<string, unknown>)["aria-label"] &&
    !(children.props as Record<string, unknown>)["aria-labelledby"]
      ? React.cloneElement(children as React.ReactElement<Record<string, unknown>>, {
          "aria-label": label,
        })
      : children;
  return (
    <div className="space-y-1">
      <div className="flex items-baseline gap-2">
        <span className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
          {label}
        </span>
        {hint && <span className="text-2xs text-muted-foreground/70">{hint}</span>}
      </div>
      {control}
    </div>
  );
}

export function SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <div className="mt-1 mb-1 text-2xs font-bold uppercase tracking-wider text-primary/70 border-b border-primary/15 pb-1">
      {children}
    </div>
  );
}

// Shared collapse state context for structured editors.
// Allows "Collapse All" / "Expand All" to work across all items.
// Keyed by the item's stable id, never by its index — a list is reorderable
// and deletable, so index keys scramble every row's open/closed state the
// moment anything moves.
export const CollapseContext = React.createContext<{
  collapsed: Record<string, boolean>;
  toggle: (id: string) => void;
  collapseAll: () => void;
  expandAll: () => void;
  total: number;
}>({ collapsed: {}, toggle: () => {}, collapseAll: () => {}, expandAll: () => {}, total: 0 });

/** Lists longer than this mount their rows folded (kept for the existing
 *  "large bank" commentary + anyone importing the constant). All lists now
 *  seed collapsed regardless of size — the constant only documents the
 *  point at which every row would otherwise mount. */
export const LARGE_LIST = 30;

/** Collapsed-row title suffix: a short single-line preview of the question
 *  text, so a bank with hundreds of collapsed rows is still navigable. */
export function questionSnippet(q: any): string {
  const text = String(q?.question ?? q?.stem ?? "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  return `: ${text.length > 60 ? text.slice(0, 60) + "…" : text}`;
}

/** Single-line preview for non-question items (cards, stations, videos…). */
export function itemSnippet(item: any, keys: string[]): string {
  for (const key of keys) {
    const text = String(item?.[key] ?? "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    return `: ${text.length > 60 ? text.slice(0, 60) + "…" : text}`;
  }
  return "";
}

/**
 * Collapse state for one list, keyed by item id.
 *
 * Seeding happens once on mount (all rows start folded so a 600-question
 * bank doesn't mount a thousand editors), and afterwards only *newly seen*
 * ids are seeded — so adding question 601 to a fully-collapsed bank leaves
 * the other 600 alone instead of snapping them shut again.
 *
 * Perf: callers build `ids` fresh on every render (`items.map(rowKey)` —
 * prefer the memoized `useRowKeys` below). The sync below compares against
 * the known set directly instead of JSON-serializing the whole list per
 * render, and collapse/expand-all reuse the same known set instead of
 * re-parsing it.
 */
export function useCollapseState(ids: string[], focusId?: string | null) {
  const [collapsed, setCollapsed] = React.useState<Record<string, boolean>>(() => {
    // Compact navigation by default: every row starts folded, with
    // the deep-linked one open. "Expand all" is one click when the author
    // actually needs the long view.
    const next: Record<string, boolean> = {};
    for (const id of ids) if (id !== focusId) next[id] = true;
    return next;
  });
  const known = React.useRef<Set<string>>(new Set(ids));
  // Monotonic fingerprint for the effect below: length + first/last +
  // a cheap rolling hash. Recomputed per render but O(n) with no
  // allocation beyond numbers (no JSON.stringify/parse churn).
  let hash = 0;
  for (let i = 0; i < ids.length; i++) {
    const s = ids[i];
    for (let j = 0; j < s.length; j++) hash = ((hash << 5) + hash + s.charCodeAt(j)) | 0;
  }
  const idsFingerprint = ids.length === 0 ? "" : `${ids.length}:${ids[0]}:${ids[ids.length - 1]}:${hash}`;

  const idsRef = React.useRef(ids);
  idsRef.current = ids;
  // The deep-linked row, readable by the list-arrival effect below. The
  // editor mounts EMPTY (the pack body loads a beat later), so the focused
  // row never exists in the initial state — it arrives with the list, and
  // that path folded it like every other row. The admin then landed on a
  // COLLAPSED row: the scroll found it, but the question itself was folded
  // away. The focused row stays open.
  const focusRef = React.useRef(focusId);
  focusRef.current = focusId;
  React.useEffect(() => {
    const list = idsRef.current;
    if (!list.length) return;
    const seen = known.current;
    const focused = focusRef.current;
    setCollapsed((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const id of list) {
        if (seen.has(id)) continue;
        seen.add(id);
        if (id !== focused) next[id] = true;
        changed = true;
      }
      // Forget rows that were deleted so the map cannot grow without bound.
      if (next && Object.keys(next).length > list.length + 32) {
        const present = new Set(list);
        for (const id of Object.keys(next)) {
          if (!present.has(id)) {
            delete next[id];
            seen.delete(id);
            changed = true;
          }
        }
      }
      return changed ? next : prev;
    });
  }, [idsFingerprint]);

  // A focus id can change AFTER mount — the analytics dialog's Fix action
  // routes through the editor's focus state. The list-arrival effect above
  // only seeds NEW rows, so without this the focused row stays folded (and
  // nested rows never mount at all). Always open the row the author jumped to.
  React.useEffect(() => {
    if (!focusId) return;
    setCollapsed((prev) => (prev[focusId] === false ? prev : { ...prev, [focusId]: false }));
  }, [focusId]);

  const toggle = React.useCallback((id: string) => {
    setCollapsed((prev) => ({ ...prev, [id]: !prev[id] }));
  }, []);
  const collapseAll = React.useCallback(() => {
    const seen = known.current;
    setCollapsed((prev) => {
      const next = { ...prev };
      for (const id of seen) next[id] = true;
      return next;
    });
  }, []);
  const expandAll = React.useCallback(() => setCollapsed({}), []);
  // Memoized context value: ListToolbar and every ItemRow consume this
  // context, and a fresh object literal per render would re-render them all
  // on each keystroke despite the memo boundaries above them.
  return React.useMemo(
    () => ({ collapsed, toggle, collapseAll, expandAll, total: ids.length }),
    [collapsed, toggle, collapseAll, expandAll, ids.length],
  );
}

/** Memoized row keys for a list: recomputed only when item identity changes.
 *  Replaces the `items.map(rowKey)`-per-render pattern that re-hashed every
 *  row (including the JSON.stringify fallback) on each keystroke. */
export function useRowKeys<T>(items: T[]): string[] {
  return React.useMemo(() => items.map(rowKey), [items]);
}

/**
 * Stable list mutations for one editor list. `value`/`onChange` ride refs,
 * so `update`/`patch`/`move`/`remove`/`reorder` keep identity across renders
 * while always writing the latest items — the precondition memoized rows
 * need to skip re-render (untouched items keep reference identity via the
 * map-preserve patch below).
 */
export function useListMutations<T extends object>(value: any, onChange: (next: any) => void, listKey: string) {
  const valueRef = React.useRef(value);
  valueRef.current = value;
  const onChangeRef = React.useRef(onChange);
  onChangeRef.current = onChange;
  const getItems = React.useCallback((): T[] => {
    const v = valueRef.current;
    return Array.isArray(v?.[listKey]) ? (v[listKey] as T[]) : [];
  }, [listKey]);
  const update = React.useCallback((next: T[]) => {
    onChangeRef.current({ ...valueRef.current, [listKey]: next });
  }, [listKey]);
  const patch = React.useCallback((i: number, p: Partial<T>) => {
    const items = getItems();
    update(items.map((it, idx) => (idx === i ? { ...it, ...p } : it)));
  }, [getItems, update]);
  const remove = React.useCallback((i: number) => {
    update(getItems().filter((_, idx) => idx !== i));
  }, [getItems, update]);
  const move = React.useCallback((i: number, delta: number) => {
    const items = getItems();
    const j = i + delta;
    if (j < 0 || j >= items.length) return;
    update(arrayMove(items, i, j));
  }, [getItems, update]);
  const reorder = React.useCallback((from: number, to: number) => {
    update(arrayMove(getItems(), from, to));
  }, [getItems, update]);
  return { update, patch, move, remove, reorder, getItems };
}

/** Ring highlight for a deep-linked row (support-ticket `?focus=` shortcut). */
export const FOCUS_RING_CLASS = "border-primary/60 ring-2 ring-primary/20";

/** Scroll the row tagged `data-focus-id="<id>"` into view on mount. Runs
 *  after a short delay so lazy editors (Milkdown) have mounted and layout
 *  has settled. Respects prefers-reduced-motion.
 *
 *  The pack body loads ASYNCHRONOUSLY — the editor mounts empty and the rows
 *  appear a beat later. A single timer fired before the body landed scrolled
 *  nowhere, so the deep-link from a support ticket landed on the top of the
 *  pack instead of the reported question. The hook therefore waits for the
 *  row (bounded), scrolls it, and then keeps correcting while the rows above
 *  it grow — their editors mount lazily, so one scroll computed too early
 *  lands the target off-screen. */
/**
 * Scroll `el` to the vertical centre of its nearest scrollable ancestor.
 *
 * `scrollIntoView({ block: "center" })` is unreliable on iOS Safari for rows
 * inside nested overflow containers (it scrolls the wrong scroller, or none,
 * and smooth behaviour is frequently dropped). Computing the target from the
 * container's own rect + scrollTop lands deterministically on every engine.
 */
export function scrollRowIntoView(el: HTMLElement, smooth: boolean): void {
  let list: HTMLElement | null = el.parentElement;
  while (list && list !== document.body) {
    const overflowY = window.getComputedStyle(list).overflowY;
    if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") break;
    list = list.parentElement;
  }
  if (!list || list === document.body) {
    el.scrollIntoView({ block: "center", behavior: smooth ? "smooth" : "auto" });
    return;
  }
  const elRect = el.getBoundingClientRect();
  const listRect = list.getBoundingClientRect();
  const maxTop = Math.max(0, list.scrollHeight - list.clientHeight);
  const top = Math.min(
    maxTop,
    Math.max(0, list.scrollTop + (elRect.top - listRect.top) - (list.clientHeight - elRect.height) / 2),
  );
  list.scrollTo({ top, behavior: smooth ? "smooth" : "auto" });
}

export function useFocusScroll(focusId?: string | null) {
  React.useEffect(() => {
    if (!focusId) return;
    const reduced = typeof window !== "undefined"
      && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const escaped = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(focusId) : focusId;
    const find = (): HTMLElement | null => {
      try {
        const el = document.querySelector(`[data-focus-id="${escaped}"]`);
        // A hidden match (a collapsed section, another editor instance in
        // the DOM) is not the row the user needs.
        return el instanceof HTMLElement && el.getClientRects().length > 0 ? el : null;
      } catch {
        return null;
      }
    };
    let attempts = 0;
    let timer: number | null = null;
    let settleTimer: number | null = null;
    let observer: ResizeObserver | null = null;
    const scrollTo = (el: HTMLElement, smooth: boolean) => {
      scrollRowIntoView(el, smooth && !reduced);
    };
    // Keep the target in view while the rows ABOVE it settle: their editors
    // mount lazily and grow, which shifts the target down the list.
    const settle = (el: HTMLElement) => {
      const list = el.parentElement;
      if (!list || typeof ResizeObserver === "undefined") return;
      observer = new ResizeObserver(() => {
        if (settleTimer != null) window.clearTimeout(settleTimer);
        settleTimer = window.setTimeout(() => scrollTo(el, false), 120);
      });
      observer.observe(list);
      window.setTimeout(() => { observer?.disconnect(); observer = null; }, 2500);
    };
    const tick = () => {
      const el = find();
      if (el) {
        scrollTo(el, true);
        settle(el);
        return;
      }
      attempts += 1;
      // ~5s of patience — the body load is the only thing being waited on.
      if (attempts < 50) timer = window.setTimeout(tick, 100);
    };
    tick();
    return () => {
      if (timer != null) window.clearTimeout(timer);
      if (settleTimer != null) window.clearTimeout(settleTimer);
      observer?.disconnect();
    };
  }, [focusId]);
}

/** Compact read-only options preview shown in a collapsed question row —
 *  the stem is in the title badge, so the row only needs the choices and
 *  which one is keyed, keeping question review scannable without expanding.
 *  Memoized: the parent re-renders on every keystroke anywhere in the pack,
 *  and untouched rows keep their item identity (patch maps preserve refs). */
export const OptionsPreview = React.memo(function OptionsPreview({ item }: { item: any }) {
  const { lang } = useI18n();
  const options: unknown[] = Array.isArray(item?.options)
    ? item.options
    : Array.isArray(item?.choices)
      ? item.choices
      : [];
  if (options.length === 0) return null;
  const correct: number | undefined = typeof item?.correct === "number" ? item.correct : undefined;
  return (
    <ul dir="auto" className="px-2 pb-2 pt-0 space-y-0.5">
      {options.slice(0, 6).map((opt, i) => {
        const text = typeof opt === "string" ? opt : (opt as any)?.text ?? "";
        const isCorrect = correct === i || (typeof opt === "object" && (opt as any)?.correct === true);
        return (
          <li
            key={i}
            className={cn(
              "flex items-baseline gap-1.5 text-2xs leading-tight",
              isCorrect ? "font-medium text-success" : "text-muted-foreground",
            )}
          >
            <span className="shrink-0 font-mono opacity-60">
              {choiceLetter(i, lang)}.
            </span>
            <span className="truncate">{text}</span>
          </li>
        );
      })}
    </ul>
  );
});

export const ListToolbar = React.memo(function ListToolbar({
  onAdd,
  addLabel,
  readOnly,
  showCollapseControls,
  onPaste,
  canPaste,
  pasteBusy,
}: {
  onAdd: () => void;
  addLabel: string;
  readOnly?: boolean;
  showCollapseControls?: boolean;
  /** Append the clipboard's item(s) to the end of this list. */
  onPaste?: () => void;
  /** Whether a pasteable item is known to be on the clipboard. */
  canPaste?: boolean;
  /** A paste is in flight — disables the toolbar button so double activation
   *  cannot interleave two appends. */
  pasteBusy?: boolean;
}) {
  const { t } = useI18n();
  const ctx = React.useContext(CollapseContext);
  return (
    <div className="flex items-center justify-between mb-1.5 gap-2">
      {showCollapseControls && ctx.total > 1 && (
        <div className="flex items-center gap-1">
          <Button
            size="xs"
            variant="ghost"
            onClick={ctx.collapseAll}
            title={t("admin.structured.collapseAll")}
            aria-label={t("admin.structured.collapseAll")}
          >
            <ChevronsDown className="size-3 me-0.5" />
            <span className="text-2xs">{t("admin.structured.collapse")}</span>
          </Button>
          <Button
            size="xs"
            variant="ghost"
            onClick={ctx.expandAll}
            title={t("admin.structured.expandAll")}
            aria-label={t("admin.structured.expandAll")}
          >
            <ChevronsUp className="size-3 me-0.5" />
            <span className="text-2xs">{t("admin.structured.expand")}</span>
          </Button>
        </div>
      )}
      <div className="ms-auto flex items-center gap-1.5">
        {!readOnly && onPaste && (
          <Button
            size="xs"
            variant="ghost"
            onClick={onPaste}
            disabled={!canPaste || pasteBusy}
            title={canPaste ? t("admin.structured.pasteInto") : t("admin.structured.nothingToPasteHint")}
          >
            <ClipboardPaste className="size-3 me-1" />
            <span className="text-2xs">{t("admin.structured.paste")}</span>
          </Button>
        )}
        {!readOnly && (
          <Button size="xs" variant="outline" onClick={onAdd}>
            <Plus className="size-3 me-1" />
            {addLabel}
          </Button>
        )}
      </div>
    </div>
  );
});

/** In-flight HTML5 drag, shared module-level so sibling rows (and only
 *  rows in the same list — see `dragScope`) can coordinate without lifting
 *  state into every editor. Null when no drag is active. */
let itemDrag: { scope: string; index: number } | null = null;

/** Pure reorder: move arr[from] to insertion slot `to`. */
export function arrayMove<T>(arr: T[], from: number, to: number): T[] {
  const next = arr.slice();
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}

export interface ItemRowProps {
  index: number;
  total: number;
  /** Stable identity for collapse state. Must be unique within the list —
   *  collapse is keyed by it, so an index or a random value here would
   *  desynchronise every other row's open/closed state. */
  itemId: string;
  onMove: (delta: number) => void;
  onRemove: () => void;
  /** Copy this item to the system clipboard. */
  onCopy?: () => void;
  /** Insert an independent copy directly below this row. */
  onDuplicate?: () => void;
  /** Paste the clipboard's item(s) directly below this row. */
  onPasteAfter?: () => void;
  /** Whether a pasteable item is known to be on the clipboard. */
  canPaste?: boolean;
  /** A paste is in flight — disables the paste menu item so rapid double
   *  activation cannot interleave two appends. */
  pasteBusy?: boolean;
  readOnly?: boolean;
  children: React.ReactNode;
  title: string;
  /** The item's site-wide number, when it has one. Rendered as a labelled chip
   *  ("سؤال 1042") beside the row title and copied on click — the number is
   *  what an author quotes in a correction, so it has to be one gesture away. */
  qid?: string;
  /** If true, show a collapse/expand toggle. */
  collapsible?: boolean;
  /** Scope token identifying the list this row belongs to — drops are only
   *  accepted between rows of the same list (e.g. questions can't be dragged
   *  into a different passage's question list). */
  dragScope?: string;
  /** Drag-and-drop reorder callback (insertion index after removal). */
  onDragReorder?: (from: number, to: number) => void;
  /** Compact preview rendered when the row is collapsed — lets a navigation
   *  row show e.g. the question's options without expanding the full form. */
  collapsedPreview?: React.ReactNode;
}

/**
 * Compact reorderable row. Memoized: untouched rows keep item identity
 * (list patches map-preserve refs) and skip re-render on keystrokes
 * elsewhere — the win that makes 600-row banks editable.
 *
 * Chrome is deliberately light: one collapse button + grip + badge +
 * icon buttons with native `title` tooltips (no per-row TooltipProvider
 * tree, no framer-motion instances — those were ~7 mounted components per
 * row × N rows). Expand/collapse is instant (no height animation); the
 * chevron rotates via CSS.
 */
export const ItemRow = React.memo(function ItemRow({
  index,
  total,
  itemId,
  onMove,
  onRemove,
  onCopy,
  onDuplicate,
  onPasteAfter,
  canPaste,
  pasteBusy,
  readOnly,
  children,
  title,
  qid,
  collapsible,
  dragScope,
  onDragReorder,
  collapsedPreview,
}: ItemRowProps) {
  const { t } = useI18n();
  const { toast } = useToast();
  const ctx = React.useContext(CollapseContext);
  const isCollapsed = collapsible ? (ctx.collapsed[itemId] ?? false) : false;
  const toggleCollapse = React.useCallback(() => ctx.toggle(itemId), [ctx, itemId]);

  // The row is only draggable while the grip handle is held — otherwise
  // selecting text inside an expanded row's inputs would start a drag.
  const [gripHeld, setGripHeld] = React.useState(false);
  const [dropEdge, setDropEdge] = React.useState<"top" | "bottom" | null>(null);
  const canDrag = !!dragScope && !!onDragReorder && !readOnly;
  const hasOverflow = !!(onCopy || onDuplicate || onPasteAfter || onRemove);
  const moveUpLabel = t("admin.structured.moveUp");
  const moveDownLabel = t("admin.structured.moveDown");
  const removeLabel = t("common.remove");
  const moreLabel = t("admin.structured.duplicate");

  const handleDragStart = React.useCallback((e: React.DragEvent) => {
    if (!canDrag || !dragScope) { e.preventDefault(); return; }
    itemDrag = { scope: dragScope, index };
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.dropEffect = "move";
    // Firefox requires data for the drag to start.
    e.dataTransfer.setData("text/plain", String(index));
  }, [canDrag, dragScope, index]);
  const handleDragOver = React.useCallback((e: React.DragEvent) => {
    if (!canDrag || !itemDrag || itemDrag.scope !== dragScope || itemDrag.index === index) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const rect = e.currentTarget.getBoundingClientRect();
    const edge = e.clientY < rect.top + rect.height / 2 ? "top" : "bottom";
    setDropEdge((prev) => (prev === edge ? prev : edge));
  }, [canDrag, dragScope, index]);
  const handleDrop = React.useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setDropEdge((edge) => {
      if (!canDrag || !itemDrag || itemDrag.scope !== dragScope || edge == null) return null;
      const from = itemDrag.index;
      let to = edge === "bottom" ? index + 1 : index;
      if (from < to) to -= 1; // removing the source shifts later slots down
      itemDrag = null;
      if (from !== to) {
        haptic("selection");
        onDragReorder?.(from, to);
      }
      return null;
    });
  }, [canDrag, dragScope, index, onDragReorder]);
  const handleDragEnd = React.useCallback(() => {
    itemDrag = null;
    setGripHeld(false);
    setDropEdge(null);
  }, []);
  const handleDragLeave = React.useCallback((e: React.DragEvent) => {
    // Only clear when actually leaving the row — dragleave also fires
    // when the pointer crosses between the row's own children.
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropEdge(null);
  }, []);
  const handleMoveUp = React.useCallback(() => onMove(-1), [onMove]);
  const handleMoveDown = React.useCallback(() => onMove(1), [onMove]);

  return (
    <div
      draggable={canDrag && gripHeld}
      onDragStart={handleDragStart}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
      onDragLeave={handleDragLeave}
      onDragEnd={handleDragEnd}
      // Offscreen rows skip rendering (browser-level, no logic change):
      // a 600-row bank only paints the viewport. Focus/scroll-into-view
      // forces a render on demand, so deep links still land.
      style={{ contentVisibility: "auto", containIntrinsicSize: "auto 56px" }}
      className={cn(
        "group/row relative border border-border rounded-lg bg-card/60 transition-colors",
        // The row is the unit of interaction, so it gets a stronger edge
        // plus a leading accent on hover, and a keyboard focus ring. Drag
        // is pointer-only, so the focus ring and the up/down buttons are
        // what keep reordering reachable without a mouse.
        "hover:border-border-strong focus-within:border-border-strong",
        "focus-within:ring-2 focus-within:ring-primary/20",
        isCollapsed ? "" : "p-1.5 space-y-1.5 2xl:col-span-2",
        canDrag && gripHeld && "opacity-80",
      )}
    >
      {/* Leading accent: appears only on hover, so it never competes with the
          content but tells the pointer "this whole block is one thing you can
          pick up". Absolutely positioned so it can't shift the row. */}
      {canDrag && (
        <span
          aria-hidden
          className="pointer-events-none absolute inset-y-2 -start-px w-0.5 scale-y-0 rounded-full bg-primary transition-transform duration-150 group-hover/row:scale-y-100"
        />
      )}
      {/* Insertion marker: absolutely positioned so hovering the drop edge
          never reflows the row (a border swap would shift inputs mid-drag). */}
      {dropEdge && (
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute inset-x-1 h-0.5 rounded-full bg-primary shadow-e1",
            dropEdge === "top" ? "-top-px" : "-bottom-px",
          )}
        />
      )}
      <div className={cn("flex items-center gap-1", isCollapsed && "px-1.5 py-1")}>
        {collapsible && (
          <button
            type="button"
            onClick={toggleCollapse}
            aria-expanded={!isCollapsed}
            aria-label={isCollapsed ? t("admin.structured.expand") : t("admin.structured.collapse")}
            title={isCollapsed ? t("admin.structured.expand") : t("admin.structured.collapse")}
            className="size-6 rounded flex items-center justify-center text-muted-foreground hover:bg-muted hover:text-foreground active:bg-primary/15 active:text-primary shrink-0 transition-colors"
          >
            <span className={cn("flex items-center rtl-flip-x transition-transform duration-150", !isCollapsed && "rotate-90")}>
              <ChevronRight className="size-3.5" />
            </span>
          </button>
        )}
        {canDrag ? (
          <span
            // The drag source is armed while the grip is pressed (mousedown),
            // then disarmed on mouseup / drag end. Pointer-only by design —
            // the up/down buttons above are the keyboard/AT path.
            onMouseDown={() => setGripHeld(true)}
            onMouseUp={() => setGripHeld(false)}
            title={t("admin.structured.dragReorder")}
            className="shrink-0 cursor-grab active:cursor-grabbing flex items-center text-muted-foreground/50 transition-colors group-hover/row:text-muted-foreground"
          >
            <GripVertical className="size-3" />
          </span>
        ) : (
          <GripVertical className="size-3 shrink-0 text-muted-foreground/30" />
        )}
        <Badge
          variant="outline"
          className={cn(
            "max-w-full truncate font-mono text-2xs px-1.5 py-0",
            collapsible && "cursor-pointer hover:bg-primary/10 hover:text-primary-bright active:bg-primary/20",
          )}
          onClick={collapsible ? toggleCollapse : undefined}
          title={title}
        >
          {title}
        </Badge>
        {qid ? (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              void navigator.clipboard?.writeText(String(qid)).then(
                () => toast({ title: t("qid.copied") }),
                () => { /* clipboard refused: the number is still on screen */ },
              );
            }}
            title={t("qid.copy")}
            data-qid-copy={qid}
            className="shrink-0 rounded border border-border/70 bg-muted/40 px-1.5 py-0 font-mono text-2xs text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
          >
            {t("admin.content.qidLabel", { n: qid })}
          </button>
        ) : null}
        {!readOnly && (
          <div className="ms-auto flex items-center gap-0.5 shrink-0">
            {total > 1 && (
              <>
                <Button
                  size="iconXs"
                  variant="ghost"
                  onClick={handleMoveUp}
                  disabled={index === 0}
                  aria-label={moveUpLabel}
                  title={moveUpLabel}
                >
                  <ChevronUp className="size-3" />
                </Button>
                <Button
                  size="iconXs"
                  variant="ghost"
                  onClick={handleMoveDown}
                  disabled={index === total - 1}
                  aria-label={moveDownLabel}
                  title={moveDownLabel}
                >
                  <ChevronDown className="size-3" />
                </Button>
              </>
            )}
            {/* Overflow menu: keeps the row header calm at any list length.
                Copy/Duplicate/Paste belong together — they're all "make more
                of this" — and only Delete is promoted to the row itself. */}
            {hasOverflow && (onCopy || onDuplicate || onPasteAfter) && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    size="iconXs"
                    variant="ghost"
                    aria-label={moreLabel}
                    title={moreLabel}
                    className="data-[state=open]:bg-muted"
                  >
                    <MoreHorizontal className="size-3.5" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-48">
                  {onCopy && (
                    <DropdownMenuItem onSelect={onCopy}>
                      <Copy className="size-3.5" />
                      {t("admin.structured.copy")}
                    </DropdownMenuItem>
                  )}
                  {onDuplicate && (
                    <DropdownMenuItem onSelect={onDuplicate}>
                      <CopyPlus className="size-3.5" />
                      {t("admin.structured.duplicate")}
                    </DropdownMenuItem>
                  )}
                  {onPasteAfter && (
                    <DropdownMenuItem onSelect={onPasteAfter} disabled={!canPaste || pasteBusy}>
                      <ClipboardPaste className="size-3.5" />
                      {t("admin.structured.pasteBelow")}
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            <Button
              size="iconXs"
              variant="ghost"
              className="text-destructive hover:text-destructive hover:bg-destructive/10"
              onClick={onRemove}
              aria-label={removeLabel}
              title={removeLabel}
            >
              <Trash2 className="size-3" />
            </Button>
          </div>
        )}
      </div>
      {isCollapsed && collapsedPreview}
      {/* Collapsed rows unmount their editors (see callers); expanded content
          mounts instantly with no height animation — animating a row holding
          Milkdown instances forces layout per frame on large banks. */}
      {!isCollapsed && <div>{children}</div>}
    </div>
  );
});

// ── List actions: copy / duplicate / paste ─────────────────────────────────

/** Stable collapse key for a row. Prefers the item's own id; falls back to a
 *  content fingerprint so lists whose items carry no id (OSCE questions, data
 *  table rows) still keep their open/closed state across re-renders and edits
 *  to *other* rows. Byte-identical siblings share a key, which is harmless —
 *  they fold together rather than scrambling. */
export function rowKey(item: any): string {
  if (item?.id) return String(item.id);
  const json = typeof item === "string" ? item : JSON.stringify(item ?? null);
  let hash = 5381;
  for (let i = 0; i < json.length; i++) hash = ((hash << 5) + hash + json.charCodeAt(i)) | 0;
  return `k${(hash >>> 0).toString(36)}`;
}

/**
 * Clipboard actions for one editor list, plus the per-row props that wire them
 * into `ItemRow`. Every list editor composes this instead of re-deriving copy /
 * duplicate / paste, so the behaviour and the toasts are identical everywhere.
 */
export function useListActions<T extends object>({
  kind,
  idPrefix,
  items,
  onChange,
  readOnly,
}: {
  kind: ItemKind;
  /** Prefix for minted ids on duplicates and pastes (e.g. `"q"` → `q-…`). */
  idPrefix: string;
  items: T[];
  onChange: (next: T[]) => void;
  readOnly?: boolean;
}) {
  const { t } = useI18n();
  const { toast } = useToast();
  const { canPaste, copy, paste } = useItemClipboard(kind);
  const [busy, setBusy] = React.useState(false);
  // Latest items ride a ref: duplicate/paste-append always write the current
  // list, but the callbacks below keep identity across keystroke renders
  // (no `items` dep) — the precondition memoized rows need. `onChange`
  // itself is stable once callers use useListMutations.
  const itemsRef = React.useRef(items);
  itemsRef.current = items;
  const onChangeRef = React.useRef(onChange);
  onChangeRef.current = onChange;

  const announce = React.useCallback(
    (n: number) => {
      toast({
        title: n === 1 ? t("admin.structured.pastedCount", { count: n }) : t("admin.structured.pastedCountPlural", { count: n }),
      });
      haptic("success");
    },
    [t, toast],
  );

  const handleCopy = React.useCallback(
    async (item: T) => {
      const ok = await copy(item);
      toast(ok
        ? { title: t("admin.structured.copiedToClipboard"), description: t("admin.structured.copyHint") }
        : { title: t("admin.structured.copiedToClipboard"), variant: "default" });
      haptic("light");
    },
    [copy, t, toast],
  );

  const handleDuplicate = React.useCallback(
    (index: number) => {
      const items = itemsRef.current;
      const source = items[index];
      if (!source) return;
      onChangeRef.current([...items.slice(0, index + 1), reidItem(source, idPrefix), ...items.slice(index + 1)]);
      haptic("success");
      toast({ title: t("admin.structured.duplicated") });
    },
    [idPrefix, t, toast],
  );

  const handlePasteAfter = React.useCallback(
    async (index: number) => {
      setBusy(true);
      try {
        const { items: pasted } = await paste(idPrefix);
        if (!pasted.length) {
          toast({ title: t("admin.structured.nothingToPaste"), description: t("admin.structured.nothingToPasteHint") });
          return;
        }
        const clones = pasted as T[];
        const items = itemsRef.current;
        onChangeRef.current([...items.slice(0, index + 1), ...clones, ...items.slice(index + 1)]);
        announce(clones.length);
      } finally {
        setBusy(false);
      }
    },
    [paste, idPrefix, t, toast, announce],
  );

  const handlePasteIntoList = React.useCallback(async () => {
    setBusy(true);
    try {
      const { items: pasted } = await paste(idPrefix);
      if (!pasted.length) {
        toast({ title: t("admin.structured.nothingToPaste"), description: t("admin.structured.nothingToPasteHint") });
        return;
      }
      const clones = pasted as T[];
      onChangeRef.current([...itemsRef.current, ...clones]);
      announce(clones.length);
    } finally {
      setBusy(false);
    }
  }, [paste, idPrefix, t, toast, announce]);

  /** Spread onto an `ItemRow`. Always returns a complete object so the shape
   *  is stable for JSX spreading; in read-only mode the mutating handlers are
   *  simply absent and the row renders no overflow menu.
   *  The factory itself is stable across keystroke renders, but each CALL
   *  builds a fresh props object — so memoized rows must receive the factory
   *  (plus item + index) and call it during their own render, never the
   *  pre-called product from the parent's render.
   *  Id-less items (legacy OSCE questions, data-table rows) fall back to a
   *  position key: a content hash would re-hash on every keystroke and snap an
   *  expanded row shut while typing in it. Position scrambles on reorder, but
   *  those lists are short and the alternative is unusable. */
  const rowActions = React.useCallback(
    (index: number, item: T) =>
      readOnly
        ? { itemId: (item as any)?.id ? String((item as any).id) : `idx-${index}` }
        : {
            itemId: (item as any)?.id ? String((item as any).id) : `idx-${index}`,
            onCopy: () => void handleCopy(item),
            onDuplicate: () => handleDuplicate(index),
            onPasteAfter: () => void handlePasteAfter(index),
            canPaste,
            pasteBusy: busy,
          },
    [readOnly, handleCopy, handleDuplicate, handlePasteAfter, canPaste, busy],
  );

  return {
    canPaste,
    busy,
    rowActions,
    pasteIntoList: readOnly ? undefined : handlePasteIntoList,
    pasteBusy: busy,
    duplicateAt: handleDuplicate,
  };
}

// ── Compact reorderable row ────────────────────────────────────────────────

/**
 * Drag-reorderable row for dense two-or-three-field grids (video chapters,
 * data-table rows) where a full `ItemRow`'s header + collapse chrome would
 * outweigh the content. Same grip-armed HTML5 drag contract as `ItemRow`, so
 * the two can sit in the same list without fighting over the drag state.
 */
export const CompactRow = React.memo(function CompactRow({
  index,
  total,
  onReorder,
  onRemove,
  dragScope,
  readOnly,
  children,
}: {
  index: number;
  total: number;
  onReorder: (from: number, to: number) => void;
  onRemove: () => void;
  dragScope: string;
  readOnly?: boolean;
  children: React.ReactNode;
}) {
  const { t } = useI18n();
  const removeLabel = t("common.remove");
  const [gripHeld, setGripHeld] = React.useState(false);
  const [dropEdge, setDropEdge] = React.useState<"top" | "bottom" | null>(null);
  const canDrag = !readOnly;

  function handleDragStart(e: React.DragEvent) {
    if (!canDrag) { e.preventDefault(); return; }
    itemDrag = { scope: dragScope, index };
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.dropEffect = "move";
    e.dataTransfer.setData("text/plain", String(index));
  }
  function handleDragOver(e: React.DragEvent) {
    if (!canDrag || !itemDrag || itemDrag.scope !== dragScope || itemDrag.index === index) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const rect = e.currentTarget.getBoundingClientRect();
    setDropEdge(e.clientY < rect.top + rect.height / 2 ? "top" : "bottom");
  }
  function handleDrop(e: React.DragEvent) {
    e.preventDefault();
    const edge = dropEdge;
    setDropEdge(null);
    if (!canDrag || !itemDrag || itemDrag.scope !== dragScope || edge == null) return;
    const from = itemDrag.index;
    let to = edge === "bottom" ? index + 1 : index;
    if (from < to) to -= 1;
    itemDrag = null;
    if (from !== to) {
      haptic("selection");
      onReorder(from, to);
    }
  }
  function handleDragEnd() {
    itemDrag = null;
    setGripHeld(false);
    setDropEdge(null);
  }

  return (
    <div
      draggable={canDrag && gripHeld}
      onDragStart={handleDragStart}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropEdge(null);
      }}
      onDragEnd={handleDragEnd}
      style={{ gridTemplateColumns: "auto 1fr auto", contentVisibility: "auto", containIntrinsicSize: "auto 48px" }}
      className={cn(
        "relative grid items-center gap-2 rounded-lg border border-border bg-card/60 p-1.5",
        gripHeld && "opacity-80",
      )}
    >
      {/* Absolute drop indicator: the old border-swap shifted the row by 1px
          mid-drag (layout reflow on every crossing). */}
      {dropEdge && (
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute inset-x-1.5 h-0.5 rounded-full bg-primary",
            dropEdge === "top" ? "-top-px" : "-bottom-px",
          )}
        />
      )}
      {canDrag ? (
        <span
          onMouseDown={() => setGripHeld(true)}
          onMouseUp={() => setGripHeld(false)}
          title={t("admin.structured.dragReorder")}
          className="flex cursor-grab items-center text-muted-foreground/60 transition-colors hover:text-muted-foreground active:cursor-grabbing"
        >
          <GripVertical className="size-3.5" />
        </span>
      ) : (
        <span className="w-3.5" />
      )}
      {children}
      {!readOnly && (
        <Button
          size="iconSm"
          variant="ghost"
          className="text-destructive hover:text-destructive hover:bg-destructive/10"
          onClick={onRemove}
          aria-label={removeLabel}
          title={removeLabel}
        >
          <Trash2 className="size-3.5" />
        </Button>
      )}
      {/* Screen-reader only ordering hint — the visual grid is position-only. */}
      <span className="sr-only">{`${index + 1} / ${total}`}</span>
    </div>
  );
});

// ── Tag list (chips) ───────────────────────────────────────────────────────

export function TagListField({
  label,
  tags,
  onChange,
  readOnly,
  placeholder = "Add tag…",
}: {
  label: string;
  tags: string[];
  onChange: (next: string[]) => void;
  readOnly?: boolean;
  placeholder?: string;
}) {
  const [draft, setDraft] = React.useState("");
  function commit(v: string) {
    const t = v.trim();
    if (!t) return;
    if (tags.includes(t)) { setDraft(""); return; }
    onChange([...tags, t]);
    setDraft("");
  }
  return (
    <Field label={label}>
      <div className="flex flex-wrap gap-1.5 p-1.5 border border-border rounded-xl bg-card min-h-9">
        {tags.map((tag, i) => (
          <span
            key={`${tag}-${i}`}
            className="inline-flex items-center gap-1 rounded-full bg-primary/10 text-primary-bright border border-primary/30 px-2 py-0.5 text-xs"
          >
            {tag}
            {!readOnly && (
              <button
                type="button"
                onClick={() => onChange(tags.filter((_, idx) => idx !== i))}
                className="flex size-5 items-center justify-center rounded-full text-primary/70 transition-colors hover:bg-destructive/10 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                aria-label={`Remove ${tag}`}
                title={`Remove ${tag}`}
              >
                <X className="size-3" />
              </button>
            )}
          </span>
        ))}
        {!readOnly && (
          <input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === ",") {
                e.preventDefault();
                commit(draft);
              } else if (e.key === "Backspace" && !draft && tags.length) {
                onChange(tags.slice(0, -1));
              }
            }}
            onBlur={() => commit(draft)}
            placeholder={placeholder}
            className="flex-1 min-w-[100px] bg-transparent text-xs px-1 outline-none"
          />
        )}
      </div>
    </Field>
  );
}

// ── Article sidecar metadata ─────────────────────────────────────────────
// Library article metadata lives OUTSIDE the body — persisted as
// `<article>.meta.json` (raw / published) or the object's `assets/meta.json`
// draft asset (managed). Both the markdown editor and the binary artifact
// editor share this form; only the body surface differs.

export interface ArticleMetaDraft {
  title: string;
  specialty: string;
  system: string;
  readTimeMin: string;
  tags: string[];
  lang: "en" | "ar";
}

export const EMPTY_META_DRAFT: ArticleMetaDraft = {
  title: "",
  specialty: "",
  system: "",
  readTimeMin: "",
  tags: [],
  lang: "en",
};

export function metaDraftFrom(fields: Record<string, unknown>, sidecar: Record<string, unknown> | null | undefined): ArticleMetaDraft {
  const pick = (key: string) => String(sidecar?.[key] ?? fields[key] ?? "").trim();
  const rt = sidecar?.readTimeMin ?? fields.readTimeMin;
  return {
    title: pick("title"),
    specialty: pick("specialty"),
    system: pick("system"),
    readTimeMin: Number.isFinite(Number(rt)) && Number(rt) > 0 ? String(Number(rt)) : "",
    tags: Array.isArray(sidecar?.tags)
      ? (sidecar!.tags as unknown[]).map(String)
      : Array.isArray(fields.tags)
        ? (fields.tags as unknown[]).map(String)
        : [],
    lang: pick("lang") === "ar" ? "ar" : "en",
  };
}

/** Strip empty fields so the sidecar only carries what the admin set. */
export function cleanMetaDraft(m: ArticleMetaDraft): Record<string, unknown> {
  const out: Record<string, unknown> = { lang: m.lang };
  if (m.title.trim()) out.title = m.title.trim();
  if (m.specialty.trim()) out.specialty = m.specialty.trim();
  if (m.system.trim()) out.system = m.system.trim();
  const rt = Number(m.readTimeMin);
  if (Number.isFinite(rt) && rt > 0) out.readTimeMin = Math.round(rt);
  if (m.tags.length > 0) out.tags = m.tags;
  return out;
}

export function ArticleMetaForm({
  draft,
  onPatch,
  readOnly,
  defaultOpen,
}: {
  draft: ArticleMetaDraft;
  onPatch: (patch: Partial<ArticleMetaDraft>) => void;
  readOnly?: boolean;
  defaultOpen?: boolean;
}) {
  const { t } = useI18n();
  return (
    <AnimatedDisclosure icon={Tags} label={t("admin.content.editor.metaTitle")} defaultOpen={defaultOpen}>
      <p className="text-2xs text-muted-foreground leading-relaxed">
        {t("admin.content.editor.metaHint")}
      </p>
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-3 gap-y-2.5">
        <Field label={t("admin.content.editor.metaTitleField")}>
          <Input
            value={draft.title}
            onChange={(e) => onPatch({ title: e.target.value })}
            readOnly={readOnly}
            className="h-8 text-sm bg-background"
          />
        </Field>
        <Field label={t("admin.content.editor.metaSpecialty")}>
          <Input
            value={draft.specialty}
            onChange={(e) => onPatch({ specialty: e.target.value })}
            readOnly={readOnly}
            className="h-8 text-sm bg-background"
          />
        </Field>
        <Field label={t("admin.content.editor.metaSystem")}>
          <Input
            value={draft.system}
            onChange={(e) => onPatch({ system: e.target.value })}
            readOnly={readOnly}
            className="h-8 text-sm bg-background"
          />
        </Field>
        <Field label={t("admin.content.editor.metaReadTime")}>
          <Input
            type="number"
            min={1}
            value={draft.readTimeMin}
            onChange={(e) => onPatch({ readTimeMin: e.target.value })}
            readOnly={readOnly}
            className="h-8 text-sm bg-background tabular-nums"
          />
        </Field>
        <Field label={t("admin.content.language")}>
          <div className="flex items-center gap-1.5 h-8">
            {(["en", "ar"] as const).map((lg) => (
              <button
                key={lg}
                type="button"
                disabled={readOnly}
                onClick={() => {
                  haptic("selection");
                  onPatch({ lang: lg });
                }}
                className={cn(
                  "px-3 h-8 rounded-lg text-xs font-medium transition-colors border",
                  draft.lang === lg
                    ? "bg-primary/10 text-primary-bright border-primary/30"
                    : "text-muted-foreground border-border hover:text-foreground hover:bg-muted/60",
                  lg === "ar" && "font-[var(--font-cairo)]",
                )}
              >
                {lg === "en" ? "English" : "العربية"}
              </button>
            ))}
          </div>
        </Field>
        <TagListField
          label={t("admin.content.editor.metaTags")}
          tags={draft.tags}
          onChange={(tags) => onPatch({ tags })}
          readOnly={readOnly}
          placeholder={t("admin.content.editor.metaTagPlaceholder")}
        />
      </div>
    </AnimatedDisclosure>
  );
}

// ── Image list ─────────────────────────────────────────────────────────────

export function ImageListField({
  label,
  images,
  onChange,
  readOnly,
  r2KeyBase,
  rawR2Key,
  hint,
}: {
  label: string;
  images: any;
  onChange: (next: any) => void;
  readOnly?: boolean;
  r2KeyBase?: string;
  rawR2Key?: string;
  hint?: string;
}) {
  const { t } = useI18n();
  const { toast } = useToast();
  // Normalize: accept string | { src, alt, caption } | array of either
  const arr: Array<{ src: string; alt?: string; caption?: string }> = React.useMemo(() => {
    if (!images) return [];
    if (Array.isArray(images)) {
      return images.map((im: any) => (typeof im === "string" ? { src: im } : { ...im }));
    }
    if (typeof images === "string") return [{ src: images }];
    if (typeof images === "object") return [{ ...images }];
    return [];
  }, [images]);

  const [previewIdx, setPreviewIdx] = React.useState<number | null>(null);

  function commit(next: Array<{ src: string; alt?: string; caption?: string }>) {
    if (next.length === 0) onChange(undefined);
    else if (next.length === 1) onChange(next[0]);
    else onChange(next);
  }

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
      commit([...arr, { src: result.ref, alt: file.name.replace(/\.[^.]+$/, "") }]);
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
    const arr2 = Array.from(files);
    const imgs = arr2.filter(isImageFile);
    if (imgs.length === 0) {
      toast({ title: t("admin.markdown.notAnImage"), variant: "destructive" });
      return;
    }
    for (const f of imgs) await handleUpload(f);
  }

  function handleDrop(e: React.DragEvent) {
    if (readOnly) return;
    if (!e.dataTransfer?.files || e.dataTransfer.files.length === 0) return;
    const arr2 = Array.from(e.dataTransfer.files);
    if (!arr2.some(isImageFile)) return;
    e.preventDefault();
    setDragActive(false);
    void handleFiles(arr2);
  }

  function handleDragOver(e: React.DragEvent) {
    if (readOnly) return;
    if (!e.dataTransfer) return;
    if (!Array.from(e.dataTransfer.types).includes("Files")) return;
    e.preventDefault();
    setDragActive(true);
  }

  function handleDragLeave(e: React.DragEvent) {
    if (e.currentTarget === e.target) setDragActive(false);
  }

  function handlePaste(e: React.ClipboardEvent) {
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
  }

  return (
    <Field label={label} hint={hint}>
      <div
        className={cn(
          "space-y-1.5 relative rounded transition-colors",
          dragActive && "ring-2 ring-inset ring-primary/60 bg-primary/5",
        )}
        onDrop={handleDrop}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onPaste={handlePaste}
      >
        {arr.map((img, i) => (
          <div key={i} className="grid grid-cols-[1fr_1fr_1fr_auto] gap-1.5 items-start">
            <Input
              value={img.src ?? ""}
              onChange={(e) => commit(arr.map((a, idx) => (idx === i ? { ...a, src: e.target.value } : a)))}
              readOnly={readOnly}
              placeholder="images/ecg.png or https://cdn.com/..."
              className="text-xs"
            />
            <Input
              value={img.alt ?? ""}
              onChange={(e) => commit(arr.map((a, idx) => (idx === i ? { ...a, alt: e.target.value } : a)))}
              readOnly={readOnly}
              placeholder="alt"
              className="text-xs"
            />
            <Input
              value={img.caption ?? ""}
              onChange={(e) => commit(arr.map((a, idx) => (idx === i ? { ...a, caption: e.target.value } : a)))}
              readOnly={readOnly}
              placeholder="caption"
              className="text-xs"
            />
            {!readOnly && (
              <Button
                size="iconSm"
                variant="ghost"
                className="text-destructive hover:text-destructive hover:bg-destructive/10"
                onClick={() => commit(arr.filter((_, idx) => idx !== i))}
                aria-label={t("admin.structured.removeItem")}
              >
                <Trash2 className="size-3.5" />
              </Button>
            )}
            {img.src && (
              <div className="col-span-4 -mt-1 mb-1">
                <button
                  type="button"
                  onClick={() => setPreviewIdx(i)}
                  disabled={readOnly}
                  className="group relative block h-20 w-full overflow-hidden rounded-xl border border-border bg-muted/40"
                  aria-label={t("admin.preview.previewImage")}
                  title={t("admin.preview.previewImage")}
                >
                  {/* Placeholder behind the image so a still-resolving or
                      failed asset never renders as a blank band. */}
                  <ImageIcon className="absolute inset-0 m-auto size-5 text-muted-foreground/40" />
                  <AdminAssetImage
                    url={resolveImageForPreview(img.src, { r2KeyBase, rawR2Key })}
                    alt={img.alt ?? ""}
                    className="relative h-full w-full object-contain transition-transform group-hover:scale-105"
                    onError={(e) => {
                      // Don't hide the whole <img> — show a muted fallback
                      // rectangle so the user can still see something is there.
                      const el = e.currentTarget as HTMLImageElement;
                      el.style.opacity = "0.3";
                      el.style.background = "var(--muted)";
                    }}
                  />
                  <span className="absolute inset-0 flex items-center justify-center bg-primary/0 text-primary opacity-0 transition-opacity group-hover:bg-primary/10 group-hover:opacity-100">
                    <Eye className="size-5" />
                  </span>
                </button>
              </div>
            )}
          </div>
        ))}
        {!readOnly && (
          <div className="flex gap-1.5 flex-wrap items-center">
            <Button size="sm" variant="ghost" onClick={() => commit([...arr, { src: "" }])} className="text-xs">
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
                <span className="text-2xs text-muted-foreground">
                  {t("admin.structured.dropOrPasteHint")}
                </span>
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
          <div className="absolute inset-0 z-10 flex items-center justify-center bg-primary/10 border-2 border-dashed border-primary/60 rounded pointer-events-none">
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

// ── String list (one per line) ─────────────────────────────────────────────

export function StringListField({
  label,
  items,
  onChange,
  readOnly,
  placeholder,
  hint,
}: {
  label: string;
  items: string[];
  onChange: (next: string[]) => void;
  readOnly?: boolean;
  placeholder?: string;
  hint?: string;
}) {
  const { t } = useI18n();
  return (
    <Field label={label} hint={hint}>
      <div className="space-y-1.5">
        {items.map((item, i) => (
          <div key={i} className="flex items-center gap-2">
            <Input
              value={item}
              onChange={(e) => onChange(items.map((it, idx) => (idx === i ? e.target.value : it)))}
              readOnly={readOnly}
              placeholder={placeholder}
            />
            {!readOnly && (
              <Button
                size="iconSm"
                variant="ghost"
                className="text-destructive hover:text-destructive hover:bg-destructive/10"
                onClick={() => onChange(items.filter((_, idx) => idx !== i))}
                aria-label={t("admin.structured.removeItem")}
              >
                <Trash2 className="size-3.5" />
              </Button>
            )}
          </div>
        ))}
        {!readOnly && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => onChange([...items, ""])}
            className="text-xs"
          >
            <Plus className="size-3 me-1" />
            Add {label.toLowerCase()}
          </Button>
        )}
      </div>
    </Field>
  );
}

// ── Quiz editor (questions + passages) ─────────────────────────────────────
//
// Supports the rich shape from tauri-admin:
//   { questions: [{ id, question, options[], correct, explanation, images,
//                   choiceImages[], explanationImages, tags[], difficulty }] }
// Also handles bank-style passages: { passages: [{ id, content, questions: [...] }] }

// ── Chapters editor (chapterized qbank packs) ────────────────────────────
//
// Edits the top-level `chapters` array (ContentChapter): { id, title,
// description?, start/end, from/to, range?, questionIds?, passageIds? }.
// Mirrors the addressing modes resolved by resolveQuestionChapter in
// @/lib/osler/qbank-pool. Per-question chapter assignment lives on the
// question forms (chapter/chapterId input); this editor manages the
// pack-level chapter definitions.
export function ChaptersEditor({ value, onChange, readOnly }: StructuredEditorProps) {
  const { t } = useI18n();
  const dndScope = React.useId();
  const chapters: any[] = Array.isArray(value?.chapters) ? value.chapters : [];
  const keys = useRowKeys(chapters);
  const collapseState = useCollapseState(keys);
  const { update, patch: patchChapter, move: moveChapter, remove: removeChapter, reorder, getItems } = useListMutations(value, onChange, "chapters");
  const { rowActions, pasteIntoList, canPaste, pasteBusy } = useListActions({
    kind: "chapter",
    idPrefix: "ch",
    items: chapters,
    onChange: update,
    readOnly,
  });

  const addChapter = React.useCallback(() => {
    update([...getItems(), { id: freshId("ch"), title: "" }]);
  }, [update, getItems]);
  const [clearArmed, setClearArmed] = React.useState(false);
  React.useEffect(() => {
    if (!clearArmed) return;
    const id = setTimeout(() => setClearArmed(false), 5000);
    return () => clearTimeout(id);
  }, [clearArmed]);
  function clearAllChapters() {
    if (readOnly) return;
    if (!clearArmed) {
      setClearArmed(true);
      return;
    }
    setClearArmed(false);
    haptic("warning");
    // Copy before stripping: questions/prompts/passages are live editor
    // state and strip() deletes keys, so mutating the originals in place
    // would corrupt the form before onChange replaces it.
    const stripCopy = (item: any) => {
      if (!item || typeof item !== "object") return item;
      const next = { ...item };
      delete next.chapter;
      delete next.chapterId;
      return next;
    };
    const next: any = { ...value, chapters: [] };
    if (Array.isArray(next.questions)) next.questions = next.questions.map(stripCopy);
    if (Array.isArray(next.prompts)) next.prompts = next.prompts.map(stripCopy);
    if (Array.isArray(next.passages)) {
      next.passages = next.passages.map((p: any) => ({
        ...stripCopy({ ...p }),
        questions: Array.isArray(p?.questions) ? p.questions.map(stripCopy) : p?.questions,
      }));
    }
    if (Array.isArray(next.emqs)) {
      next.emqs = next.emqs.map((s: any) => ({
        ...stripCopy({ ...s }),
        stems: Array.isArray(s?.stems) ? s.stems.map(stripCopy) : s?.stems,
      }));
    }
    onChange(next);
  }
  return (
    <CollapseContext.Provider value={collapseState}>
      <div className="space-y-3">
        <SectionLabel>{t("admin.structured.chaptersOptional")}</SectionLabel>
        <BlocksPanel pack={value} onChange={onChange} readOnly={readOnly} />
        <ListToolbar onAdd={addChapter} addLabel={t("admin.structured.addChapter")} readOnly={readOnly} showCollapseControls onPaste={pasteIntoList} canPaste={canPaste} pasteBusy={pasteBusy} />
        {chapters.length > 0 && !readOnly && (
          <div className="flex justify-end">
            <Button
              size="xs"
              variant={clearArmed ? "destructive" : "ghost"}
              onClick={clearAllChapters}
              title={t("admin.structured.clearChapters")}
              aria-label={t("admin.structured.clearChapters")}
              className="text-muted-foreground"
            >
              <Trash2 className="size-3 me-1" />
              <span className="text-2xs">
                {clearArmed ? t("admin.structured.clearChaptersConfirm") : t("admin.structured.clearChapters")}
              </span>
            </Button>
          </div>
        )}
        {chapters.length === 0 ? (
          <p className="text-sm text-muted-foreground text-center py-4">{t("admin.structured.noChapters")}</p>
        ) : (
          chapters.map((c, i) => (
            <PackChapterRow
              key={keys[i] ?? rowKey(c)}
              c={c}
              index={i}
              total={chapters.length}
              rowId={keys[i] ?? rowKey(c)}
              rowActions={rowActions}
              readOnly={readOnly}
              dragScope={dndScope}
              onMove={moveChapter}
              onRemove={removeChapter}
              onPatch={patchChapter}
              onDragReorder={reorder}
            />
          ))
        )}
      </div>
    </CollapseContext.Provider>
  );
}

/** Memoized pack-chapter row (small list, but keeps the pattern uniform so a
 *  30-block chapter list doesn't re-render every row per keystroke). */
const PackChapterRow = React.memo(function PackChapterRow({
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
}: {
  c: any;
  index: number;
  total: number;
  rowId: string;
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
  const title = c.title ? `${i + 1}. ${c.title}` : t("admin.structured.chapterFallback", { n: String(i + 1) });
  const csv = (v: unknown): string => (Array.isArray(v) ? v.join(", ") : "");
  const parseCsv = (s: string): string[] =>
    s.split(",").map((x) => x.trim()).filter(Boolean);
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
              <Field label="ID">
                <Input
                  value={c.id ?? ""}
                  onChange={(e) => onPatch(i, { id: e.target.value })}
                  readOnly={readOnly}
                  className="font-mono text-xs h-8"
                  placeholder="ch-001"
                />
              </Field>
              <Field label={t("admin.structured.chapterTitle")}>
                <Input
                  value={c.title ?? ""}
                  onChange={(e) => onPatch(i, { title: e.target.value })}
                  readOnly={readOnly}
                  placeholder={t("admin.structured.chapterTitleExample")}
                  className="h-8"
                />
              </Field>
              <Field label={t("admin.structured.chapterDescription")}>
                <Input
                  value={c.description ?? ""}
                  onChange={(e) => onPatch(i, { description: e.target.value })}
                  readOnly={readOnly}
                  className="h-8"
                />
              </Field>
              <div className="grid grid-cols-3 gap-2">
                <Field label={t("admin.structured.chapterStart")}>
                  <Input
                    type="number"
                    min={1}
                    value={c.start ?? c.from ?? ""}
                    onChange={(e) => {
                      const v = e.target.value === "" ? undefined : Number(e.target.value);
                      onPatch(i, { start: v, from: undefined });
                    }}
                    readOnly={readOnly}
                    className="tabular-nums h-8"
                    placeholder="1"
                  />
                </Field>
                <Field label={t("admin.structured.chapterEnd")}>
                  <Input
                    type="number"
                    min={1}
                    value={c.end ?? c.to ?? ""}
                    onChange={(e) => {
                      const v = e.target.value === "" ? undefined : Number(e.target.value);
                      onPatch(i, { end: v, to: undefined });
                    }}
                    readOnly={readOnly}
                    className="tabular-nums h-8"
                    placeholder="40"
                  />
                </Field>
                <Field label={t("admin.structured.chapterRange")} hint="1-40">
                  <Input
                    value={c.range ?? ""}
                    onChange={(e) => onPatch(i, { range: e.target.value || undefined })}
                    readOnly={readOnly}
                    placeholder="1-40"
                    className="h-8"
                  />
                </Field>
              </div>
              <Field label={t("admin.structured.chapterQuestionIds")} hint="a, b, c">
                <Input
                  value={csv(c.questionIds)}
                  onChange={(e) => onPatch(i, { questionIds: parseCsv(e.target.value) })}
                  readOnly={readOnly}
                  className="font-mono text-xs h-8"
                  placeholder="q-001, q-002"
                />
              </Field>
              <Field label={t("admin.structured.chapterPassageIds")} hint="a, b, c">
                <Input
                  value={csv(c.passageIds)}
                  onChange={(e) => onPatch(i, { passageIds: parseCsv(e.target.value) })}
                  readOnly={readOnly}
                  className="font-mono text-xs h-8"
                  placeholder="p-001"
                />
              </Field>
            </ItemRow>
  );
});

/** Compact editor for UWorld-style exhibits attached to a question. */
export function ExhibitsEditor({
  value,
  onChange,
  readOnly,
}: {
  value: any[];
  onChange: (next: any[]) => void;
  readOnly?: boolean;
}) {
  const { t } = useI18n();
  const items = Array.isArray(value) ? value : [];
  const types = ["image", "html", "table", "document", "audio", "video", "iframe"] as const;
  const patch = (i: number, next: Record<string, unknown>) =>
    onChange(items.map((item, idx) => (idx === i ? { ...item, ...next } : item)));

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between">
        <span className="flex items-center gap-2 text-sm font-semibold">
          <FileText className="size-4 text-muted-foreground" />
          {t("admin.structured.exhibits")}
        </span>
        {!readOnly && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => { haptic("light"); onChange([...items, { id: freshId("ex"), type: "document", title: "", content: "", src: "" }]); }}
          >
            <Plus className="size-3.5" /> {t("admin.structured.exhibitAdd")}
          </Button>
        )}
      </div>
      {items.map((ex, i) => (
        <div key={ex.id ?? i} className="flex flex-col gap-2 rounded-lg border border-border p-2.5">
          <div className="flex items-center gap-2">
            <Input aria-label={t("admin.structured.exhibitTitle")}
              value={ex.title ?? ""}
              readOnly={readOnly}
              placeholder={t("admin.structured.exhibitTitle")}
              className="h-8 flex-1"
              onChange={(e) => patch(i, { title: e.target.value })}
            />
            <Select aria-label={t("admin.structured.type")} value={ex.type ?? "document"} disabled={readOnly} onValueChange={(v) => patch(i, { type: v })}>
              <SelectTrigger className="h-8 w-32"><SelectValue /></SelectTrigger>
              <SelectContent>
                {types.map((type) => <SelectItem key={type} value={type}>{type}</SelectItem>)}
              </SelectContent>
            </Select>
            {!readOnly && (
              <Button type="button" size="iconSm" variant="ghost" onClick={() => onChange(items.filter((_, idx) => idx !== i))} aria-label={t("admin.structured.removeItem")}>
                <Trash2 className="size-3.5" />
              </Button>
            )}
          </div>
          <Textarea aria-label={t("admin.structured.exhibitContent")}
            value={ex.content ?? ""}
            readOnly={readOnly}
            placeholder={t("admin.structured.exhibitContent")}
            className="min-h-16 text-xs"
            onChange={(e) => patch(i, { content: e.target.value })}
          />
          <Input aria-label={t("admin.structured.exhibitSrc")}
            value={ex.src ?? ""}
            readOnly={readOnly}
            placeholder={t("admin.structured.exhibitSrc")}
            className="h-8 font-mono text-xs"
            onChange={(e) => patch(i, { src: e.target.value })}
          />
        </div>
      ))}
    </div>
  );
}
