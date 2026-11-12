"use client";

/**
 * Advanced export — the source picker.
 *
 * The packs an admin can print, browsed by FOLDER: the same drill-down
 * structure the content index publishes, and the same browser the QBank's
 * Custom tab uses — one navigation pattern across the app.
 *
 * A search box prunes the tree (a folder survives if anything inside it
 * matches), and the selected packs are listed as removable chips below, so
 * a selection hidden by the search is never lost.
 */

import * as React from "react";
import { ArrowDown, ArrowUp, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useI18n } from "@/components/osler/i18n-provider";
import { ContentFolderBrowser } from "@/components/osler/content-folder-browser";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import type { ContentTreeNode } from "@/lib/osler/types";
import type { ExportSource } from "./use-export-sources";

/** The engine families a booklet can print. */
const EXPORT_LEAF_TYPES = ["quiz", "bank", "written", "mixed"] as const;

interface SourcePickerProps {
  sources: ExportSource[];
  /** The folder tree the sources live in. */
  tree: ContentTreeNode[];
  /** The selected packs, IN ORDER - the booklet prints them in this order. */
  selected: string[];
  onChange: (next: string[]) => void;
  loading: boolean;
  disabled?: boolean;
  /** Sources whose body could not be read - they export nothing. */
  failed?: Set<string>;
  /**
   * "multi" picks a set of packs (the booklet); "single" picks exactly one
   * (the card studio announces a single pack, so the order and the
   * select-all affordance would be noise).
   */
  mode?: "multi" | "single";
  /** The heading. The card studio passes its own. */
  title?: React.ReactNode;
  /** Shown when the tree is empty. The card studio passes its own. */
  emptyText?: string;
}

export function SourcePicker({
  sources,
  tree,
  selected,
  onChange,
  loading,
  disabled,
  failed,
  mode = "multi",
  title,
  emptyText,
}: SourcePickerProps) {
  const { t } = useI18n();
  const [query, setQuery] = React.useState("");
  const single = mode === "single";

  const byUid = React.useMemo(() => new Map(sources.map((s) => [s.id, s])), [sources]);
  const selectedSet = React.useMemo(() => new Set(selected), [selected]);

  /** The tree with the search applied - a folder survives if it or any of
   *  its descendants matches. */
  const filtered = React.useMemo(() => prune(tree, query), [tree, query]);

  const toggle = (id: string) => {
    haptic("selection");
    if (single) {
      onChange(selected.includes(id) ? [] : [id]);
      return;
    }
    onChange(selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id]);
  };

  /** Move a selected pack up or down the booklet's order. */
  const move = (id: string, delta: number) => {
    haptic("selection");
    const index = selected.indexOf(id);
    const next = index + delta;
    if (index < 0 || next < 0 || next >= selected.length) return;
    const reordered = [...selected];
    [reordered[index], reordered[next]] = [reordered[next], reordered[index]];
    onChange(reordered);
  };

  const selectedSources = React.useMemo(
    () => selected.map((id) => byUid.get(id)).filter((s): s is ExportSource => !!s),
    [selected, byUid],
  );

  const visibleIds = React.useMemo(() => collectLeafIds(filtered), [filtered]);
  const allSelected = visibleIds.length > 0 && visibleIds.every((id) => selectedSet.has(id));

  const toggleAll = () => {
    haptic("selection");
    const next = allSelected
      ? selected.filter((id) => !visibleIds.includes(id))
      : [...selected, ...visibleIds.filter((id) => !selectedSet.has(id))];
    onChange(next);
  };

  return (
    <section className="osler-card--default">
      <header className="mb-3 flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">
          {title ?? t("admin.export.sources.title", { n: String(sources.length) })}
        </h3>
        {!single && visibleIds.length > 0 && (
          <Button variant="link" size="sm" onClick={toggleAll} disabled={disabled}>
            {allSelected ? t("admin.export.sources.clear") : t("admin.export.sources.selectAll")}
          </Button>
        )}
      </header>

      <div className="relative mb-3">
        <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("admin.export.sources.search")}
          className="ps-9"
          disabled={disabled}
          aria-label={t("admin.export.sources.search")}
        />
      </div>

      {loading ? (
        <p className="py-8 text-center text-sm text-muted-foreground">{t("common.loading")}</p>
      ) : tree.length === 0 ? (
        <p className="py-8 text-center text-sm text-muted-foreground">
          {emptyText ?? t("admin.export.sources.empty")}
        </p>
      ) : (
        <ContentFolderBrowser
          tree={filtered}
          selected={selectedSet}
          onToggle={toggle}
          leafTypes={EXPORT_LEAF_TYPES}
          questionCount={(node) => byUid.get(node.uid)?.questionCount ?? node.questionCount ?? 0}
          leafNote={(node) => {
            const source = byUid.get(node.uid);
            if (!source) return null;
            if (source.origin === "draft") {
              return (
                <p className="mt-0.5 text-[10px] font-medium uppercase tracking-wider text-warning">
                  {t("admin.export.sources.draft")}
                  {source.path ? ` · ${source.path.replace(/\/$/, "")}` : ""}
                </p>
              );
            }
            if (failed?.has(node.uid)) {
              return (
                <p className="mt-0.5 text-[10px] font-medium uppercase tracking-wider text-destructive">
                  {t("admin.export.sources.unavailable")}
                </p>
              );
            }
            return null;
          }}
          labels={{
            back: t("admin.export.sources.allPacks"),
            empty: query ? t("admin.export.sources.noMatch") : t("admin.export.sources.empty"),
            folderCount: (n) =>
              n === 1
                ? t("admin.export.sources.pack", { n })
                : t("admin.export.sources.packs", { n }),
            questionCount: (n) => t("admin.export.sources.questions", { n }),
          }}
        />
      )}

      {/* The selected packs - in booklet order, and visible even when the
          search hides them. The arrows reorder the booklet. In single mode
          there is one pack and nothing to reorder. */}
      {selectedSources.length > 0 && (
        <div className="mt-3 space-y-1.5">
          {!single && (
            <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
              {t("admin.export.sources.bookletOrder", { n: String(selectedSources.length) })}
            </p>
          )}
          <ol className="space-y-1">
            {selectedSources.map((source, index) => (
              <li
                key={source.id}
                className={cn(
                  "flex items-center gap-2 rounded-lg border px-2 py-1.5",
                  failed?.has(source.id)
                    ? "border-destructive/30 bg-destructive-soft"
                    : "border-border bg-muted/30",
                )}
              >
                {!single && (
                  <span className="w-5 shrink-0 text-center text-[11px] font-medium tabular-nums text-muted-foreground">
                    {index + 1}
                  </span>
                )}
                <span
                  className={cn(
                    "min-w-0 flex-1 truncate text-xs font-medium",
                    failed?.has(source.id) && "text-destructive",
                  )}
                >
                  {source.title}
                </span>
                {!single && (
                  <>
                    <Button
                      variant="ghost"
                      size="iconSm"
                      onClick={() => move(source.id, -1)}
                      disabled={disabled || index === 0}
                      aria-label={t("admin.export.sources.moveUp")}
                      title={t("admin.export.sources.moveUp")}
                    >
                      <ArrowUp className="size-3.5" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="iconSm"
                      onClick={() => move(source.id, 1)}
                      disabled={disabled || index === selectedSources.length - 1}
                      aria-label={t("admin.export.sources.moveDown")}
                      title={t("admin.export.sources.moveDown")}
                    >
                      <ArrowDown className="size-3.5" />
                    </Button>
                  </>
                )}
                <Button
                  variant="ghost"
                  size="iconSm"
                  onClick={() => toggle(source.id)}
                  disabled={disabled}
                  aria-label={t("common.remove")}
                  title={t("common.remove")}
                >
                  <X className="size-3.5" />
                </Button>
              </li>
            ))}
          </ol>
        </div>
      )}
    </section>
  );
}

/** Prune the tree by the search text — a folder survives if it or anything
 *  inside it matches. */
function prune(nodes: ContentTreeNode[], query: string): ContentTreeNode[] {
  const q = query.trim().toLowerCase();
  if (!q) return nodes;
  const out: ContentTreeNode[] = [];
  for (const node of nodes) {
    const children = prune(node.items, q);
    const matches =
      node.title.toLowerCase().includes(q) ||
      node.path?.toLowerCase().includes(q) ||
      (node.tags ?? []).some((tag) => tag.toLowerCase().includes(q));
    if (matches || children.length > 0) out.push({ ...node, items: children });
  }
  return out;
}

/** Every leaf uid in the tree. */
function collectLeafIds(nodes: ContentTreeNode[]): string[] {
  const out: string[] = [];
  const walk = (list: ContentTreeNode[]) => {
    for (const node of list) {
      if (node.items.length === 0) out.push(node.uid);
      else walk(node.items);
    }
  };
  walk(nodes);
  return out;
}
