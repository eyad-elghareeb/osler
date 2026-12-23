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
      <button
        onClick={toggle}
        onKeyDown={handleKeyDown}
        aria-expanded={isBranch ? expanded : undefined}
        // Leaf nodes carry their canonical deep link so the global context
        // menu can copy/share a URL that opens this exact content.
        {...ctxLinkAttrs(isBranch ? null : routeForContentNode(node), node.title)}
        className={cn(
          "w-full flex items-center gap-2 px-3 py-1.5 rounded-lg text-sm transition-colors text-start",
          "hover:bg-muted/60 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/30",
          node.uid === selected
            ? "bg-primary/10 text-foreground font-medium"
            : "text-foreground",
        )}
        style={{ paddingInlineStart: `${12 + depth * 16}px` }}
      >
        {isBranch ? (
          <span
            role="button"
            tabIndex={-1}
            aria-label={expanded ? t("common.collapse") : t("common.expand")}
            aria-expanded={expanded}
            onClick={(e) => {
              e.stopPropagation();
              setExpanded((e2) => !e2);
            }}
            className="shrink-0 rounded p-0.5 -m-0.5 hover:bg-muted"
          >
            <ChevronRight
              className={cn(
                "size-3.5 shrink-0 transition-transform",
                node.uid === selected ? "text-primary" : "text-muted-foreground",
                expanded && "rotate-90", rtl && "rtl-flip-x",
              )}
            />
          </span>
        ) : (
          <FileText className={cn("size-3.5 shrink-0", node.uid === selected ? "text-primary" : "text-muted-foreground")} />
        )}
        {isBranch && (
          <FolderGlyph name={node.icon} className={cn("size-3.5 shrink-0", node.uid === selected ? "text-primary" : "text-muted-foreground/70")} />
        )}
        <span className="truncate" title={node.title}>{node.title}</span>
        {renderExtra?.(node)}
        {isBranch && !expanded && node.items.length > 0 && (
          <span className="ms-auto text-2xs text-muted-foreground/50 tabular-nums">
            {node.items.length}
          </span>
        )}
      </button>

      <AnimatePresence>
        {isBranch && expanded && (
          <Motion.div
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
