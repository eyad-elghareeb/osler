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
import { Search, X } from "lucide-react";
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
  selected: Set<string>;
  onChange: (next: Set<string>) => void;
  loading: boolean;
  disabled?: boolean;
  /** Sources whose body could not be read — they export nothing. */
  failed?: Set<string>;
}

export function SourcePicker({
  sources,
  tree,
  selected,
  onChange,
  loading,
  disabled,
  failed,
}: SourcePickerProps) {
  const { t } = useI18n();
  const [query, setQuery] = React.useState("");

  const byUid = React.useMemo(() => new Map(sources.map((s) => [s.id, s])), [sources]);

  /** The tree with the search applied — a folder survives if it or any of
   *  its descendants matches. */
  const filtered = React.useMemo(() => prune(tree, query), [tree, query]);

  const toggle = (id: string) => {
    haptic("selection");
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange(next);
  };

  const selectedSources = React.useMemo(
    () => [...selected].map((id) => byUid.get(id)).filter((s): s is ExportSource => !!s),
    [selected, byUid],
  );

  const visibleIds = React.useMemo(() => collectLeafIds(filtered), [filtered]);
  const allSelected = visibleIds.length > 0 && visibleIds.every((id) => selected.has(id));

  const toggleAll = () => {
    haptic("selection");
    const next = new Set(selected);
    if (allSelected) visibleIds.forEach((id) => next.delete(id));
    else visibleIds.forEach((id) => next.add(id));
    onChange(next);
  };

  return (
    <section className="osler-card--default">
      <header className="mb-3 flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">
          {t("admin.export.sources.title", { n: String(sources.length) })}
        </h3>
        {visibleIds.length > 0 && (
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
          {t("admin.export.sources.empty")}
        </p>
      ) : (
        <ContentFolderBrowser
          tree={filtered}
          selected={selected}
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

      {/* The selected packs — visible even when the search hides them. */}
      {selectedSources.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {selectedSources.map((source) => (
            <span
              key={source.id}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full px-2 py-1 text-xs font-medium",
                failed?.has(source.id) ? "bg-destructive-soft text-destructive" : "bg-primary/10 text-primary",
              )}
            >
              <span className="max-w-[12rem] truncate">{source.title}</span>
              <button
                type="button"
                onClick={() => { haptic("selection"); toggle(source.id); }}
                disabled={disabled}
                className="rounded-full size-4 flex items-center justify-center hover:bg-primary/20"
                aria-label={t("common.remove")}
              >
                <X className="size-3" />
              </button>
            </span>
          ))}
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
