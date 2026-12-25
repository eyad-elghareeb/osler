"use client";

import * as React from "react";
import { Check, ChevronDown, Loader2, Plus, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import type { PackOption } from "@/lib/osler/pack-options";

/**
 * The pack picker: a dropdown menu of every pack this instance actually
 * publishes, so a paid pack is picked, never typed from memory.
 *
 * A pack id is a content path prefix — `<category>/<pack>`, the first two
 * segments of a published key — and the Worker compares it exactly, so one
 * mistyped character sells a pack that gates nothing. The menu therefore
 * lists the published catalog grouped by category, with search; a pack that
 * is not content (a D1 bank's paid id, say) can still be added by typing it
 * into the search box, which keeps the old free-text door open without
 * making it the only door.
 */

export function PackPicker({
  id,
  options,
  value,
  onChange,
  multiple = true,
  loading = false,
  failed = false,
  ariaLabel,
}: {
  id?: string;
  options: PackOption[];
  value: string[];
  onChange: (next: string[]) => void;
  multiple?: boolean;
  loading?: boolean;
  failed?: boolean;
  ariaLabel?: string;
}) {
  const { t } = useI18n();
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const selected = React.useMemo(() => new Set(value), [value]);

  const needle = query.trim().toLowerCase();
  const visible = needle
    ? options.filter(
        (option) =>
          option.id.toLowerCase().includes(needle) || option.label.toLowerCase().includes(needle),
      )
    : options;
  const groups = React.useMemo(() => {
    const map = new Map<string, PackOption[]>();
    for (const option of visible) {
      const list = map.get(option.category) ?? [];
      list.push(option);
      map.set(option.category, list);
    }
    return [...map.entries()];
  }, [visible]);

  const customId = query.trim().replace(/^\/+/, "").replace(/\/+$/, "");
  const canAddCustom =
    customId.includes("/") && !customId.includes("..") && !options.some((option) => option.id === customId);

  const toggle = (packId: string) => {
    haptic("selection");
    if (!multiple) {
      onChange(selected.has(packId) ? [] : [packId]);
      setOpen(false);
      return;
    }
    onChange(selected.has(packId) ? value.filter((entry) => entry !== packId) : [...value, packId]);
  };

  const triggerLabel =
    value.length === 0
      ? t(multiple ? "admin.billing.picker.placeholder" : "admin.billing.picker.placeholderOne")
      : multiple
        ? t("admin.billing.picker.selected", { count: String(value.length) })
        : (options.find((option) => option.id === value[0])?.label ?? value[0]);

  return (
    <div className="space-y-2">
      <DropdownMenu
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setQuery("");
        }}
      >
        <DropdownMenuTrigger asChild>
          <Button
            id={id}
            type="button"
            variant="outline"
            aria-label={ariaLabel}
            className="h-11 w-full justify-between font-normal sm:h-9"
          >
            <span className={cn("truncate", value.length === 0 && "text-muted-foreground")}>{triggerLabel}</span>
            {loading ? (
              <Loader2 className="ms-2 h-4 w-4 shrink-0 animate-spin" />
            ) : (
              <ChevronDown className="ms-2 h-4 w-4 shrink-0 opacity-60" />
            )}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-[min(24rem,calc(100vw-2rem))] p-0">
          <div className="border-b p-2">
            <div className="relative">
              <Search className="pointer-events-none absolute start-2 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={query}
                autoFocus
                aria-label={t("admin.billing.picker.search")}
                placeholder={t("admin.billing.picker.search")}
                className="h-9 ps-8"
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  // Typing belongs to the search box, not the menu's
                  // typeahead; Escape still closes.
                  if (event.key !== "Escape") event.stopPropagation();
                }}
              />
            </div>
          </div>
          <div className="max-h-72 overflow-y-auto p-1">
            {loading ? (
              <p className="px-2 py-3 text-sm text-muted-foreground">{t("admin.billing.picker.loading")}</p>
            ) : failed && options.length === 0 ? (
              <p className="px-2 py-3 text-sm text-destructive">{t("admin.billing.picker.failed")}</p>
            ) : groups.length === 0 && !canAddCustom ? (
              <p className="px-2 py-3 text-sm text-muted-foreground">{t("admin.billing.picker.empty")}</p>
            ) : (
              groups.map(([category, list]) => (
                <React.Fragment key={category}>
                  <DropdownMenuLabel className="text-xs uppercase tracking-wide text-muted-foreground" dir="ltr">
                    {category}
                  </DropdownMenuLabel>
                  {list.map((option) => (
                    <DropdownMenuCheckboxItem
                      key={option.id}
                      checked={selected.has(option.id)}
                      onCheckedChange={() => toggle(option.id)}
                      onSelect={(event) => {
                        if (multiple) event.preventDefault();
                      }}
                      className="min-h-11 sm:min-h-9"
                    >
                      <span className="min-w-0">
                        <span className="block truncate">{option.label}</span>
                        <span className="block truncate text-xs text-muted-foreground" dir="ltr">
                          {option.id}
                        </span>
                      </span>
                    </DropdownMenuCheckboxItem>
                  ))}
                </React.Fragment>
              ))
            )}
            {canAddCustom ? (
              <>
                {groups.length > 0 ? <DropdownMenuSeparator /> : null}
                <DropdownMenuItem
                  className="min-h-11 sm:min-h-9"
                  onSelect={(event) => {
                    if (multiple) event.preventDefault();
                    toggle(customId);
                    setQuery("");
                  }}
                >
                  <Plus className="h-4 w-4" />
                  <span className="truncate">{t("admin.billing.picker.addCustom", { id: customId })}</span>
                </DropdownMenuItem>
              </>
            ) : null}
          </div>
          {multiple && value.length > 0 ? (
            <div className="flex items-center justify-between border-t px-3 py-2">
              <span className="text-xs text-muted-foreground">
                {t("admin.billing.picker.selected", { count: String(value.length) })}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-8"
                onClick={() => {
                  haptic("light");
                  onChange([]);
                }}
              >
                {t("admin.billing.picker.clear")}
              </Button>
            </div>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>

      {multiple && value.length > 0 ? (
        <ul className="flex flex-wrap gap-1.5">
          {value.map((packId) => (
            <li
              key={packId}
              className="inline-flex max-w-full items-center gap-1 rounded-full border bg-muted/50 py-1 pe-1 ps-2.5 text-xs"
            >
              <Check className="h-3 w-3 shrink-0 text-primary" />
              <span className="truncate" dir="ltr">
                {packId}
              </span>
              <button
                type="button"
                aria-label={t("admin.billing.picker.remove", { id: packId })}
                className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
                onClick={() => toggle(packId)}
              >
                <X className="h-3 w-3" />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
