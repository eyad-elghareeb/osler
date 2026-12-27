"use client";

/**
 * Combobox: searchable single-select.
 *
 * Lived in `ui-primitives.tsx` until now. That file is imported by the app
 * shell, so its static `Command` (cmdk) import put cmdk in the eager graph of
 * every route (measured at 62 KB minified / 21 KB gzip) even though the only
 * consumer of this component is the lazily loaded AI assistant panel. Keep it
 * in its own module and do not import it from the shell.
 *
 * Pattern reference: Coss UI's `Combobox` (`docs/design-library-roadmap.md`
 * § "Next-wave candidate additions"). Coss UI's own version is built on Base
 * UI; per the roadmap's guardrail to port the pattern rather than the
 * dependency, this composes Osler's *existing* Radix-based `Popover` +
 * `Command` (cmdk) primitives instead, with no new dependency and the same
 * interaction shape (type-to-filter, keyboard nav, empty state).
 *
 * Use this over a plain `<select>` once a list is long enough, or its option
 * labels long enough, that scanning beats native `<select>` UX, e.g. the
 * AI-assistant model picker. For a handful of short, stable options (2-4
 * items), a `<SegmentedControl>` or plain popover list is still the right,
 * lighter-weight choice.
 */

import * as React from "react";
import { Check, ChevronsUpDown } from "lucide-react";
import { cn } from "@/lib/utils";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import {
  Command,
  CommandInput,
  CommandList,
  CommandEmpty,
  CommandGroup,
  CommandItem,
} from "@/components/ui/command";

export interface ComboboxOption {
  value: string;
  label: string;
  /** Optional secondary line shown under the label, e.g. a model description. */
  description?: string;
}

interface ComboboxProps {
  options: ComboboxOption[];
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  searchPlaceholder?: string;
  emptyText?: string;
  /** Accessible label for the trigger button. */
  "aria-label"?: string;
  className?: string;
  disabled?: boolean;
}

export function Combobox({
  options,
  value,
  onChange,
  placeholder = "Select…",
  searchPlaceholder = "Search…",
  emptyText = "No results found.",
  className,
  disabled,
  ...rest
}: ComboboxProps) {
  const [open, setOpen] = React.useState(false);
  const selected = options.find((o) => o.value === value);
  const listId = React.useId();

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          role="combobox"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-label={rest["aria-label"]}
          disabled={disabled}
          className={cn(
            "w-full h-9 rounded-lg border border-border bg-card px-3 text-sm",
            "flex items-center justify-between gap-2 transition-colors",
            "hover:border-primary/40 focus:outline-none focus-visible:border-primary",
            "disabled:opacity-50 disabled:pointer-events-none",
            className,
          )}
        >
          <span className={cn("truncate text-start", !selected && "text-muted-foreground")}>
            {selected ? selected.label : placeholder}
          </span>
          <ChevronsUpDown className="size-3.5 text-muted-foreground shrink-0" />
        </button>
      </PopoverTrigger>
      <PopoverContent className="p-0 w-[--radix-popover-trigger-width]" align="start">
        <Command>
          <CommandInput placeholder={searchPlaceholder} className="text-sm" />
          <CommandList id={listId}>
            <CommandEmpty className="py-4 text-center text-xs text-muted-foreground">
              {emptyText}
            </CommandEmpty>
            <CommandGroup>
              {options.map((opt) => (
                <CommandItem
                  key={opt.value}
                  value={`${opt.label} ${opt.description ?? ""}`}
                  onSelect={() => {
                    onChange(opt.value);
                    setOpen(false);
                  }}
                  className="flex items-start gap-2"
                >
                  <Check
                    className={cn(
                      "size-3.5 mt-0.5 shrink-0",
                      opt.value === value ? "opacity-100 text-primary" : "opacity-0",
                    )}
                  />
                  <span className="min-w-0">
                    <span className="block truncate">{opt.label}</span>
                    {opt.description && (
                      <span className="block truncate text-xs text-muted-foreground">
                        {opt.description}
                      </span>
                    )}
                  </span>
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
