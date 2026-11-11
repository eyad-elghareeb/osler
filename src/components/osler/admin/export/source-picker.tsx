"use client";

/**
 * Advanced export — the source picker.
 *
 * The left half of the advanced export panel: a searchable, grouped list of
 * the packs an admin can print, each with its question count, its category
 * and its origin (live or a draft). Selection is a set of ids, so the
 * panel can hold it across format switches.
 */

import * as React from "react";
import { Check, FileText, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import type { StringKey } from "@/lib/osler/i18n";
import { CATEGORIES } from "@/components/osler/admin/content-studio/types";
import type { ExportSource } from "./use-export-sources";

/** i18n key per category folder — the category tiles carry their own. */
const CATEGORY_LABEL: Record<string, StringKey> = Object.fromEntries(
  CATEGORIES.map((c) => [c.folder, c.labelKey as StringKey]),
);

interface SourcePickerProps {
  sources: ExportSource[];
  selected: Set<string>;
  onChange: (next: Set<string>) => void;
  loading: boolean;
  disabled?: boolean;
}

export function SourcePicker({
  sources,
  selected,
  onChange,
  loading,
  disabled,
}: SourcePickerProps) {
  const { t } = useI18n();
  const [query, setQuery] = React.useState("");

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return sources;
    return sources.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        s.path.toLowerCase().includes(q) ||
        s.tags.some((tag) => tag.toLowerCase().includes(q)),
    );
  }, [sources, query]);

  const grouped = React.useMemo(() => {
    const map = new Map<string, ExportSource[]>();
    for (const s of filtered) {
      const list = map.get(s.category) ?? [];
      list.push(s);
      map.set(s.category, list);
    }
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [filtered]);

  const toggle = (id: string) => {
    haptic("selection");
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange(next);
  };

  const visibleIds = filtered.map((s) => s.id);
  const allSelected = visibleIds.length > 0 && visibleIds.every((id) => selected.has(id));

  const toggleAll = () => {
    haptic("selection");
    const next = new Set(selected);
    if (allSelected) visibleIds.forEach((id) => next.delete(id));
    else visibleIds.forEach((id) => next.add(id));
    onChange(next);
  };

  return (
    <section className="osler-card--default rounded-xl border border-border bg-card p-4">
      <header className="mb-3 flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">
          {t("admin.export.sources.title", { n: String(sources.length) })}
        </h3>
        {filtered.length > 0 && (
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
      ) : filtered.length === 0 ? (
        <p className="py-8 text-center text-sm text-muted-foreground">
          {query ? t("admin.export.sources.noMatch") : t("admin.export.sources.empty")}
        </p>
      ) : (
        <div className="max-h-[26rem] overflow-y-auto osler-scroll rounded-lg border border-border">
          {grouped.map(([category, list]) => (
            <div key={category}>
              <div className="sticky top-0 z-10 border-b border-border bg-muted/60 px-3 py-1.5 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                {t(CATEGORY_LABEL[category] ?? "admin.export.sources.other")}
              </div>
              {list.map((s) => (
                <label
                  key={s.id}
                  className={cn(
                    "flex cursor-pointer items-start gap-3 border-b border-border px-3 py-2.5 transition-colors last:border-b-0 hover:bg-muted/40",
                    selected.has(s.id) && "bg-primary/[0.04]",
                  )}
                >
                  <Checkbox
                    checked={selected.has(s.id)}
                    onCheckedChange={() => toggle(s.id)}
                    disabled={disabled}
                    className="mt-0.5"
                    aria-label={s.title}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-sm font-medium">{s.title}</span>
                      {s.origin === "draft" && (
                        <span className="shrink-0 rounded-full bg-warning-soft px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider text-warning">
                          {t("admin.export.sources.draft")}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground">
                      <span className="tabular-nums">
                        {t("admin.export.sources.questions", { n: String(s.questionCount) })}
                      </span>
                      {s.path && (
                        <span className="truncate font-[var(--font-code)] text-[11px] opacity-70">
                          {s.path}
                        </span>
                      )}
                    </div>
                  </div>
                  {selected.has(s.id) && (
                    <Check className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden />
                  )}
                </label>
              ))}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/** Icon used by the panel header. */
export const SourceIcon = FileText;
