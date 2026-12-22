"use client";

/**
 * ContentFolderBrowser — the app's one folder-navigation picker.
 *
 * A drill-down browser over the content tree: the root shows the top-level
 * folders and the packs sitting directly in it, and opening a folder shows
 * its children with a way back. Folders carry their child count; packs
 * carry a question count and a checkbox.
 *
 * It exists because two surfaces need exactly this shape and neither
 * should own its own copy:
 *   - the QBank's Custom tab, which picks the packs a session draws from;
 *   - the admin export, which picks the packs a booklet prints.
 *
 * The browser owns the drill-down stack and nothing else — the selection
 * lives with the caller, which is what lets the two surfaces differ (the
 * QBank selects by uid; the export selects by pack id and reads a tree
 * that also carries drafts).
 *
 * When a caller supplies `onToggleAll`, the browser also renders a Select
 * all / Clear control. Because the drill-down stack lives here, that control
 * is scoped to the folder currently on screen: at the root it covers every
 * selectable pack, inside a folder it covers only that folder's descendants.
 * A caller cannot get this right on its own — it does not know which folder
 * the user is looking at.
 */

import * as React from "react";
import { AnimatePresence, m as Motion, useReducedMotion } from "framer-motion";
import { ArrowLeft, ChevronRight, Folder, ListChecks, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { haptic } from "@/lib/osler/native";
import { MOTION_TRANSITION } from "@/lib/osler/motion";
import { cn } from "@/lib/utils";
import { ENGINE_META } from "@/lib/osler/content";
import { folderIconComponent } from "@/lib/osler/folder-icons";
import type { ContentTreeNode, EngineType } from "@/lib/osler/types";

/** The engine's own icon — the same mapping the QBank uses. */
const ENGINE_ICONS: Partial<Record<EngineType, LucideIcon>> = {
  quiz: ListChecks,
  bank: ListChecks,
  written: ListChecks,
  mixed: ListChecks,
};

export interface ContentFolderBrowserLabels {
  /** The control that goes back up one level. */
  back: string;
  /** Shown when the folder holds nothing. */
  empty: string;
  /** The count line under a folder — e.g. "3 packs". */
  folderCount: (n: number) => string;
  /** The count line under a pack — e.g. "12 questions". */
  questionCount: (n: number) => string;
  /** Label for the folder-scoped select-all control. */
  selectAll?: string;
  /** Label for the folder-scoped clear-selection control. */
  clearAll?: string;
}

export interface ContentFolderBrowserProps {
  /** The tree to browse. */
  tree: ContentTreeNode[];
  /** The uids of the selected packs. */
  selected: string[] | ReadonlySet<string>;
  /** Toggle a pack's selection. */
  onToggle: (uid: string) => void;
  /** The engine types that count as selectable packs; others are skipped. */
  leafTypes?: readonly string[];
  /** The count shown under a pack — the tree's own count by default. */
  questionCount?: (node: ContentTreeNode) => number;
  /** An extra line under a pack's title (a warning, a draft marker). */
  leafNote?: (node: ContentTreeNode) => React.ReactNode;
  /** An extra line under a folder's title. */
  folderNote?: (node: ContentTreeNode) => React.ReactNode;
  /** A pack to open and scroll into view. */
  revealUid?: string | null;
  /** Called once the revealed pack has been handled. */
  onRevealHandled?: () => void;
  /**
   * Select or clear every selectable pack in the folder currently on screen.
   * Omit to hide the control. `select` is true when they should all be
   * selected and false when the current selection should be cleared.
   */
  onToggleAll?: (uids: string[], select: boolean) => void;
  /** Disable the select-all control (e.g. while a save is in flight). */
  disabled?: boolean;
  labels: ContentFolderBrowserLabels;
  className?: string;
}

/** Every ancestor folder of `uid`, outermost first. */
function pathToUid(nodes: ContentTreeNode[], uid: string, trail: ContentTreeNode[] = []): ContentTreeNode[] | null {
  for (const node of nodes) {
    if (node.uid === uid) return trail;
    if (node.items.length > 0) {
      const found = pathToUid(node.items, uid, [...trail, node]);
      if (found) return found;
    }
  }
  return null;
}

export function ContentFolderBrowser({
  tree,
  selected,
  onToggle,
  leafTypes,
  questionCount,
  leafNote,
  folderNote,
  revealUid,
  onRevealHandled,
  onToggleAll,
  disabled,
  labels,
  className,
}: ContentFolderBrowserProps) {
  const reduceMotion = useReducedMotion() ?? false;
  // Folder swaps are simple fades/lifts, not navigation push springs — use
  // the app's shared quick transition and a 4px lift (motion-primitives'
  // listItemEnter vocabulary). Reduced motion cross-fades in place.
  const transition = reduceMotion ? MOTION_TRANSITION.fast : MOTION_TRANSITION.quick;
  const offset = reduceMotion ? 0 : 4;

  /** The folders currently open, outermost first. */
  const [stack, setStack] = React.useState<ContentTreeNode[]>([]);
  const revealRef = React.useRef<HTMLDivElement | null>(null);

  const selectedSet = React.useMemo(
    () => (selected instanceof Set ? selected : new Set(selected)),
    [selected],
  );

  // Reveal a pack: open the folders that hold it, then scroll it into view.
  // Without this the pack stays buried inside a collapsed folder and the
  // scroll has nothing to scroll to.
  React.useEffect(() => {
    if (!revealUid) return;
    const path = pathToUid(tree, revealUid);
    if (!path) return; // the tree has not loaded it yet — try again later
    setStack(path);
    requestAnimationFrame(() => {
      revealRef.current?.scrollIntoView({
        behavior: reduceMotion ? "auto" : "smooth",
        block: "center",
      });
    });
    onRevealHandled?.();
  }, [revealUid, onRevealHandled, tree, reduceMotion]);

  const current = stack.length > 0 ? stack[stack.length - 1] : null;
  const children = current ? current.items : tree;

  // Every selectable pack under the folder currently on screen (the whole
  // tree at the root). The browser owns the drill-down stack, so this is the
  // only place that can define what "Select all" means for the user's scope.
  const scopeUids = React.useMemo(() => {
    // A uid can legitimately appear under two nodes (same pack visible via a
    // branch and a leaf). A Set keeps "Select all" from adding it twice — the
    // caller's ordered selection would otherwise get duplicate chips and a
    // broken move() (indexOf only sees the first copy).
    const out = new Set<string>();
    const walk = (nodes: ContentTreeNode[]) => {
      for (const node of nodes) {
        if (node.items.length === 0) {
          if (!leafTypes || leafTypes.includes(node.type)) out.add(node.uid);
        } else {
          walk(node.items);
        }
      }
    };
    walk(children);
    return [...out];
  }, [children, leafTypes]);

  const allScopeSelected = scopeUids.length > 0 && scopeUids.every((uid) => selectedSet.has(uid));

  const toggleAllScope = () => {
    haptic("selection");
    onToggleAll?.(scopeUids, !allScopeSelected);
  };

  const openFolder = (node: ContentTreeNode) => {
    haptic("selection");
    setStack((s) => [...s, node]);
  };

  const goBack = () => {
    if (disabled) return;
    haptic("selection");
    setStack((s) => s.slice(0, -1));
  };

  const toggle = (uid: string) => {
    haptic("selection");
    onToggle(uid);
  };

  const countFor = (node: ContentTreeNode) =>
    questionCount ? questionCount(node) : node.questionCount ?? 0;

  const scopeLabel = current ? current.title : labels.back;
  const scopeAction = allScopeSelected ? (labels.clearAll ?? labels.selectAll) : labels.selectAll;

  return (
    <div
      className={cn(
        "rounded-xl border border-border bg-card max-h-[min(60dvh,24rem)] overflow-y-auto osler-scroll md:max-h-80",
        className,
      )}
    >
      <AnimatePresence initial={false}>
        {onToggleAll && scopeUids.length > 0 && (
          <Motion.div
            key="scope-bar"
            initial={{ opacity: 0, y: -offset }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -offset }}
            transition={transition}
            className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b border-border bg-card px-3 py-1.5"
          >
            <span className="min-w-0 truncate text-2xs font-medium uppercase tracking-wider text-muted-foreground">
              {scopeLabel}
            </span>
            <Button
              variant="link"
              size="sm"
              className="shrink-0"
              onClick={toggleAllScope}
              disabled={disabled}
              aria-label={scopeAction ? `${scopeAction} · ${scopeLabel}` : undefined}
            >
              {scopeAction}
            </Button>
          </Motion.div>
        )}
      </AnimatePresence>
      {/* mode="wait" keeps the outgoing and incoming views from both
          occupying the scroll container at once (a brief double-height
          flicker). The views have no exit animation before this wrapper —
          drilling in/out was a hard cut. */}
      <AnimatePresence mode="wait" initial={false}>
      {current ? (
        /* Subfolder view — the children of the folder that is open. */
        <Motion.div
          key={`folder-${stack.map((f) => f.uid).join("/")}`}
          initial={{ opacity: 0, y: offset }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -offset }}
          transition={transition}
          className="p-3"
        >
          <button
            onClick={goBack}
            disabled={disabled}
            className="-my-2 flex min-h-10 items-center gap-1.5 py-2 text-xs text-muted-foreground transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 mb-3"
          >
            <ArrowLeft className="size-3.5 rtl-flip-x" />
            {labels.back}
          </button>
          <div className="grid grid-cols-1 gap-2">
            {children.map((child) => (
              <BrowserRow
                key={`${child.uid}-${child.path ?? ""}`}
                node={child}
                isFolder={child.items.length > 0}
                checked={selectedSet.has(child.uid)}
                countLabel={labels.questionCount(countFor(child))}
                folderCountLabel={labels.folderCount(child.items.length)}
                leafNote={leafNote?.(child)}
                folderNote={folderNote?.(child)}
                onOpen={openFolder}
                onToggle={toggle}
                rowRef={child.uid === revealUid ? revealRef : undefined}
                isRevealTarget={child.uid === revealUid}
                leafTypes={leafTypes}
                disabled={disabled}
              />
            ))}
          </div>
        </Motion.div>
      ) : (
        /* Root view — the top-level folders and the packs in them. */
        <Motion.div
          key="source-root"
          initial={{ opacity: 0, y: offset }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -offset }}
          transition={transition}
          className="p-3 grid grid-cols-1 gap-2"
        >
          {children.length === 0 ? (
            <p className="text-xs text-muted-foreground text-center py-6">{labels.empty}</p>
          ) : (
            children.map((node) => (
              <BrowserRow
                key={`${node.uid}-${node.path ?? ""}`}
                node={node}
                isFolder={node.items.length > 0}
                checked={selectedSet.has(node.uid)}
                countLabel={labels.questionCount(countFor(node))}
                folderCountLabel={labels.folderCount(node.items.length)}
                leafNote={leafNote?.(node)}
                folderNote={folderNote?.(node)}
                onOpen={openFolder}
                onToggle={toggle}
                rowRef={node.uid === revealUid ? revealRef : undefined}
                isRevealTarget={node.uid === revealUid}
                leafTypes={leafTypes}
                disabled={disabled}
              />
            ))
          )}
        </Motion.div>
      )}
      </AnimatePresence>
    </div>
  );
}

/** One row: a folder you can open, or a pack you can select. */
function BrowserRow({
  node,
  isFolder,
  checked,
  countLabel,
  folderCountLabel,
  leafNote,
  folderNote,
  onOpen,
  onToggle,
  rowRef,
  isRevealTarget,
  leafTypes,
  disabled,
}: {
  node: ContentTreeNode;
  isFolder: boolean;
  checked: boolean;
  countLabel: string;
  folderCountLabel: string;
  leafNote?: React.ReactNode;
  folderNote?: React.ReactNode;
  onOpen: (node: ContentTreeNode) => void;
  onToggle: (uid: string) => void;
  rowRef?: React.Ref<HTMLDivElement>;
  isRevealTarget?: boolean;
  leafTypes?: readonly string[];
  disabled?: boolean;
}) {
  const meta = ENGINE_META[node.type];
  const NodeIcon = ENGINE_ICONS[node.type as EngineType] ?? ListChecks;
  // A folder shows the admin's icon when one is assigned; the plain folder
  // shape is the fallback, never the only option (folders and packs shared the
  // same row layout, which is what made them hard to tell apart).
  const FolderGlyph = folderIconComponent(node.icon) ?? Folder;

  // A leaf whose engine this browser does not own is not selectable.
  const selectable = !leafTypes || leafTypes.includes(node.type);

  if (isFolder) {
    return (
      <button
        onClick={() => onOpen(node)}
        disabled={disabled}
        className={cn(
          "flex items-center gap-3 p-3 rounded-xl border border-border hover:border-primary/30 hover:bg-primary/[0.02] transition-colors text-start group",
          disabled && "opacity-50 cursor-not-allowed",
        )}
      >
        <div
          className="size-9 rounded-lg flex items-center justify-center shrink-0"
          style={{ backgroundColor: `color-mix(in oklch, ${meta.color} 12%, transparent)`, color: meta.color }}
        >
          <FolderGlyph className="size-4" />
        </div>
        <div className="min-w-0 flex-1">
          <h4 className="break-words text-sm font-medium" title={node.title}>{node.title}</h4>
          <p className="text-2xs text-muted-foreground">{folderCountLabel}</p>
          {folderNote}
        </div>
        <ChevronRight className="size-4 shrink-0 text-muted-foreground/40 transition-colors group-hover:text-muted-foreground rtl-flip-x" />
      </button>
    );
  }

  // role=button div, not <button>: Radix's Checkbox renders its own
  // <button role=checkbox>, and a button nested in a button is invalid HTML
  // — the hydration pass re-parents it (React #7419).
  return (
    <div
      ref={rowRef}
      role="button"
      tabIndex={0}
      aria-pressed={selectable ? checked : undefined}
      aria-disabled={!selectable || disabled}
      onClick={() => !disabled && selectable && onToggle(node.uid)}
      onKeyDown={(e) => {
        // The Radix Checkbox owns Space/Enter when it has focus. Without this
        // guard, keyboard activation bubbles here and toggles the same pack
        // twice (onCheckedChange + this handler).
        if (!selectable || disabled || e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onToggle(node.uid);
        }
      }}
      className={cn(
        "flex items-center gap-3 p-3 rounded-xl border transition-colors text-start",
        (!selectable || disabled) && "opacity-50 cursor-not-allowed",
        selectable && !disabled && "cursor-pointer active:bg-muted/60 active:border-primary/40",
        checked ? "border-primary bg-primary/5" : "border-border hover:border-primary/30",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        isRevealTarget && "ring-2 ring-primary/40",
      )}
    >
      <div
        className="size-9 rounded-lg flex items-center justify-center shrink-0"
        style={{ backgroundColor: `color-mix(in oklch, ${meta.color} 12%, transparent)`, color: meta.color }}
      >
        <NodeIcon className="size-4" />
      </div>
      <div className="min-w-0 flex-1">
        <h4 className="break-words text-sm font-medium" title={node.title}>{node.title}</h4>
        <p className="text-2xs text-muted-foreground">{countLabel}</p>
        {leafNote}
      </div>
      {selectable && (
        <Checkbox
          checked={checked}
          disabled={disabled}
          onCheckedChange={() => onToggle(node.uid)}
          onClick={(e) => e.stopPropagation()}
          className="size-4 shrink-0"
          aria-label={node.title}
        />
      )}
    </div>
  );
}
