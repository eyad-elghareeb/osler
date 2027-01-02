"use client";

import * as React from "react";
import { m as Motion, AnimatePresence } from "framer-motion";
import { ChevronRight, FileText } from "lucide-react";
import { FolderGlyph } from "@/components/osler/folder-glyph";
import type { ContentTreeNode } from "@/lib/osler/types";
import { routeForContentNode, ctxLinkAttrs } from "@/lib/osler/deep-link";
import { cn } from "@/lib/utils";
import { MOTION_TRANSITION } from "@/lib/osler/motion";
import { useI18n } from "@/components/osler/i18n-provider";

interface FolderTreeNavProps {
  /** The tree nodes to render */
  tree: ContentTreeNode[];
  /** Currently selected node uid (highlight) */
  selected?: string | null;
  /** Callback when a leaf node is clicked */
  onSelect?: (node: ContentTreeNode) => void;
  /** Initially expanded node uids */
  defaultExpanded?: string[];
  /** Extra rendering in each item slot */
  renderExtra?: (node: ContentTreeNode) => React.ReactNode;
  /**
   * When true, clicking a branch row also fires onSelect (aggregated view)
   * while the chevron stays expand/collapse-only.
   */
  selectBranches?: boolean;
  /** Additional class name */
  className?: string;
}

export function FolderTreeNav({
  tree,
  selected,
  onSelect,
  defaultExpanded,
  renderExtra,
  selectBranches,
  className,
}: FolderTreeNavProps) {
  return (
    <nav className={cn("space-y-px", className)}>
      {tree.map((node) => (
        <TreeNodeItem
          key={node.uid}
          node={node}
          depth={0}
          selected={selected}
          onSelect={onSelect}
          defaultExpanded={defaultExpanded}
          renderExtra={renderExtra}
          selectBranches={selectBranches}
        />
      ))}
    </nav>
  );
}

function TreeNodeItem({
  node,
  depth,
  selected,
  onSelect,
  defaultExpanded,
  renderExtra,
  selectBranches,
}: {
  node: ContentTreeNode;
  depth: number;
  selected?: string | null;
  onSelect?: (node: ContentTreeNode) => void;
  defaultExpanded?: string[];
  renderExtra?: (node: ContentTreeNode) => React.ReactNode;
  selectBranches?: boolean;
}) {
  const { rtl, t } = useI18n();
  const isBranch = node.items.length > 0;
  const [expanded, setExpanded] = React.useState(
    () => defaultExpanded?.includes(node.uid) ?? false
  );
  const regionId = `folder-tree-${React.useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;

  const toggle = React.useCallback(() => {
    if (isBranch) {
      if (selectBranches) onSelect?.(node);
      setExpanded((e) => !e);
    } else {
      onSelect?.(node);
    }
  }, [isBranch, node, onSelect, selectBranches]);

  const handleKeyDown = React.useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggle();
      }
    },
    [toggle]
  );

  return (
    <div>
      {/* The chevron and the row are sibling buttons, never nested: a
          button-role span inside the row button is invalid interactive
          nesting, screen readers announce a button inside a button, and its
          18px box was the whole target. The chevron button keeps the same
          18px visual box while its ::after stretches the hit area to 44px,
          the app's finger target. It overlays the row button, which owns
          the whole row box — padding, indent and the leaf icon included —
          so no part of the 32px row is a dead zone and the row target did
          not shrink to the 20px text line when the chevron was split out. */}
      <div
        className={cn(
          "relative w-full rounded-lg text-sm transition-colors",
          "hover:bg-muted/60 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-primary/30",
          node.uid === selected
            ? "bg-primary/10 text-foreground font-medium"
            : "text-foreground",
        )}
      >
        {isBranch && (
          <button
            type="button"
            aria-label={expanded ? t("common.collapse") : t("common.expand")}
            aria-expanded={expanded}
            aria-controls={expanded ? regionId : undefined}
            onClick={() => setExpanded((e) => !e)}
            style={{ insetInlineStart: `${10 + depth * 16}px` }}
            className="absolute top-1/2 z-10 -translate-y-1/2 rounded-xs p-0.5 hover:bg-muted focus:outline-none after:absolute after:-inset-[13px] after:content-['']"
          >
            <ChevronRight
              className={cn(
                "size-3.5 shrink-0 transition-transform",
                node.uid === selected ? "text-primary" : "text-muted-foreground",
                expanded && "rotate-90", rtl && "rtl-flip-x",
              )}
            />
          </button>
        )}
        <button
          type="button"
          onClick={toggle}
          onKeyDown={handleKeyDown}
          aria-expanded={isBranch ? expanded : undefined}
          aria-controls={isBranch && expanded ? regionId : undefined}
          // Leaf nodes carry their canonical deep link so the global context
          // menu can copy/share a URL that opens this exact content.
          {...ctxLinkAttrs(isBranch ? null : routeForContentNode(node), node.title)}
          style={{ paddingInlineStart: `${12 + depth * 16}px` }}
          className="flex min-h-8 w-full min-w-0 items-center gap-2 px-3 py-1.5 text-start focus:outline-none osler-touch-target"
        >
          {isBranch ? (
            <>
              {/* Spacer holding the chevron's slot in the row layout. */}
              <span aria-hidden className="size-3.5 shrink-0" />
              <FolderGlyph name={node.icon} className={cn("size-3.5 shrink-0", node.uid === selected ? "text-primary" : "text-muted-foreground/70")} />
            </>
          ) : (
            <FileText className={cn("size-3.5 shrink-0", node.uid === selected ? "text-primary" : "text-muted-foreground")} />
          )}
          <span className="truncate" title={node.title}>{node.title}</span>
          {renderExtra?.(node)}
          {isBranch && !expanded && node.items.length > 0 && (
            <span className="ms-auto text-2xs text-muted-foreground/50 tabular-nums">
              {node.items.length}
            </span>
          )}
        </button>
      </div>

      <AnimatePresence>
        {isBranch && expanded && (
          <Motion.div
            id={regionId}
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={MOTION_TRANSITION.fast}
            className="overflow-hidden"
          >
            {node.items.map((child) => (
              <TreeNodeItem
                key={child.uid}
                node={child}
                depth={depth + 1}
                selected={selected}
                onSelect={onSelect}
                defaultExpanded={defaultExpanded}
                renderExtra={renderExtra}
                selectBranches={selectBranches}
              />
            ))}
          </Motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
