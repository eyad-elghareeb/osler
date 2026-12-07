"use client";

/**
 * Advanced export — the tag filter.
 *
 * Question tags are the export's most surgical lever: the admin picks the
 * clinical topics they want printed and everything else is left out. Each
 * tag carries the number of questions it would bring in, computed across
 * the SELECTED sources, so the admin can see the shape of the booklet
 * before exporting it.
 *
 * The counts are computed against the unfiltered pools. A count that
 * changed as the admin ticked tags would make the list a moving target —
 * the numbers have to stay stable to be readable.
 */

import * as React from "react";
import { Filter, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import type { TagFacet } from "@/lib/osler/pdf/advanced-sources";

interface TagFilterProps {
  facets: TagFacet[];
  selected: string[];
  onChange: (next: string[]) => void;
  /** How many questions the current selection yields. */
  matched: number;
  /** How many questions the selected sources hold in total. */
  total: number;
  disabled?: boolean;
}

export function TagFilter({
  facets,
  selected,
  onChange,
  matched,
  total,
  disabled,
}: TagFilterProps) {
  const { t } = useI18n();
  const [showAll, setShowAll] = React.useState(false);

  const VISIBLE = 12;
  const shown = showAll ? facets : facets.slice(0, VISIBLE);

  const toggle = (tag: string) => {
    haptic("selection");
    onChange(selected.includes(tag) ? selected.filter((x) => x !== tag) : [...selected, tag]);
  };

  if (facets.length === 0) {
    return (
      <section className="osler-card--default rounded-xl border border-border bg-card p-4">
        <h3 className="mb-2 flex items-center gap-1.5 text-sm font-semibold">
          <Filter className="size-4" />
          {t("admin.export.tags.title")}
        </h3>
        <p className="text-xs text-muted-foreground">{t("admin.export.tags.none")}</p>
      </section>
    );
  }

  return (
    <section className="osler-card--default rounded-xl border border-border bg-card p-4">
      <header className="mb-3 flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-sm font-semibold">
          <Filter className="size-4" />
          {t("admin.export.tags.title")}
        </h3>
        {selected.length > 0 && (
          <Button variant="link" size="sm" onClick={() => { haptic("selection"); onChange([]); }} disabled={disabled}>
            {t("admin.export.tags.clear")}
          </Button>
        )}
      </header>

      <p className="mb-3 text-xs text-muted-foreground">
        {selected.length === 0
          ? t("admin.export.tags.all", { n: String(total) })
          : t("admin.export.tags.matched", { n: String(matched), total: String(total) })}
      </p>

      <div className="flex flex-wrap gap-1.5">
        {shown.map((facet) => {
          const active = selected.includes(facet.tag);
          return (
            <button
              key={facet.tag}
              type="button"
              aria-pressed={active}
              disabled={disabled}
              onClick={() => toggle(facet.tag)}
              className={cn(
                "inline-flex min-h-9 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors sm:min-h-0",
                active
                  ? "border-primary bg-primary/10 text-primary-bright"
                  : "border-border bg-card text-muted-foreground hover:border-primary/40 hover:text-foreground",
              )}
            >
              {active && <X className="size-3" aria-hidden />}
              <span className="max-w-full truncate" title={facet.tag}>{facet.tag}</span>
              <span className="tabular-nums opacity-70">{facet.count}</span>
            </button>
          );
        })}
      </div>

      {facets.length > VISIBLE && (
        <button
          type="button"
          onClick={() => { haptic("selection"); setShowAll((v) => !v); }}
          className="mt-3 inline-flex min-h-9 items-center text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
        >
          {showAll
            ? t("admin.export.tags.showLess")
            : t("admin.export.tags.showMore", { n: String(facets.length - VISIBLE) })}
        </button>
      )}
    </section>
  );
}
