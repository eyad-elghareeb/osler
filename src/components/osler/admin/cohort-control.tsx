"use client";

/**
 * The batch workspace control in the top bar — always visible, phones
 * included. The super admin gets a real listbox (all batches, the current
 * one checked, search when there are many, full keyboard pattern); a
 * cohort-bound admin gets a locked identity chip in the same place: they
 * cannot switch, but they can always see which batch they are in. A
 * single-batch instance shows the chip too — identity is not noise, only
 * a one-option menu would be.
 *
 * State and switching live in cohort-workspace.tsx; this is the control.
 */
import * as React from "react";
import { Check, ChevronDown, GraduationCap, Loader2, Lock, Search } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import { useCohortWorkspaceOptional } from "@/components/osler/admin/cohort-workspace";

export function CohortControl({ variant = "bar" }: { variant?: "bar" | "sheet" }) {
  const sheet = variant === "sheet";
  const { t } = useI18n();
  const workspace = useCohortWorkspaceOptional();
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const [activeIdx, setActiveIdx] = React.useState(0);
  const rootRef = React.useRef<HTMLDivElement | null>(null);
  const triggerRef = React.useRef<HTMLButtonElement | null>(null);
  const optionRefs = React.useRef<Array<HTMLButtonElement | null>>([]);
  const searchRef = React.useRef<HTMLInputElement | null>(null);
  const typeahead = React.useRef<{ text: string; at: number }>({ text: "", at: 0 });
  const listId = React.useId().replace(/[^a-zA-Z0-9_-]/g, "");

  const cohorts = workspace?.cohorts ?? [];
  const selected = workspace?.selected ?? null;
  const label = workspace?.label ?? null;
  const canSwitch = !!workspace && !workspace.locked && cohorts.length > 1 && workspace.status === "ready";
  const showSearch = cohorts.length > 8;
  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return cohorts;
    return cohorts.filter((c) => c.label.toLowerCase().includes(q) || c.id.toLowerCase().includes(q));
  }, [cohorts, query]);

  const close = React.useCallback((refocus: boolean) => {
    setOpen(false);
    setQuery("");
    if (refocus) triggerRef.current?.focus();
  }, []);

  const openList = React.useCallback(() => {
    if (!canSwitch) return;
    haptic("selection");
    const idx = Math.max(0, cohorts.findIndex((c) => c.id === selected));
    setActiveIdx(idx);
    setOpen(true);
  }, [canSwitch, cohorts, selected]);

  // Focus the search box (many batches) or the current option on open.
  React.useEffect(() => {
    if (!open) return;
    const id = window.setTimeout(() => {
      if (showSearch) searchRef.current?.focus();
      else optionRefs.current[activeIdx]?.focus();
    }, 0);
    return () => window.clearTimeout(id);
    // activeIdx is the opening position only.
  }, [open, showSearch]);

  // Outside tap/click closes without stealing focus back.
  React.useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) close(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [close, open]);

  if (!workspace || workspace.status === "idle") return null;

  const chipText =
    workspace.status === "loading"
      ? t("admin.workspace.loading")
      : label ?? t("admin.workspace.label");

  if (!canSwitch) {
    return (
      <div
        data-cohort-control
        data-cohort-locked={workspace.locked || undefined}
        title={label ? t("admin.workspace.locked", { cohort: label }) : undefined}
        className={cn(
          "flex h-9 min-w-9 items-center gap-1.5 rounded-full border border-border bg-muted/40 px-3 text-xs font-medium text-foreground",
          sheet && "w-full rounded-xl text-sm",
        )}
      >
        {workspace.status === "loading" ? (
          <Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none" aria-hidden="true" />
        ) : workspace.locked ? (
          <Lock className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        ) : (
          <GraduationCap className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        )}
        <span dir="auto" className="min-w-0 truncate">
          {chipText}
        </span>
      </div>
    );
  }

  const choose = (id: string) => {
    close(true);
    if (id !== selected) workspace.switchTo(id);
  };

  const moveActive = (next: number) => {
    const clamped = Math.max(0, Math.min(next, filtered.length - 1));
    setActiveIdx(clamped);
    optionRefs.current[clamped]?.focus();
  };

  const onListKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      close(true);
    } else if (e.key === "Tab") {
      close(false);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      moveActive(activeIdx + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      moveActive(activeIdx - 1);
    } else if (e.key === "Home") {
      e.preventDefault();
      moveActive(0);
    } else if (e.key === "End") {
      e.preventDefault();
      moveActive(filtered.length - 1);
    } else if (!showSearch && e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const now = Date.now();
      const text = now - typeahead.current.at < 700 ? typeahead.current.text + e.key : e.key;
      typeahead.current = { text, at: now };
      const idx = filtered.findIndex((c) => c.label.toLowerCase().startsWith(text.toLowerCase()));
      if (idx >= 0) moveActive(idx);
    }
  };

  // While a switch probes, the trigger keeps naming the batch whose
  // data is still on screen (spinner beside it) — the target's name
  // only appears once the probe succeeds and the label actually moves.

  return (
    <div ref={rootRef} className={cn("relative min-w-0", sheet && "w-full")} data-cohort-control>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? `${listId}-listbox` : undefined}
        aria-busy={workspace.switchingTo ? true : undefined}
        aria-label={label ? t("admin.workspace.switch", { cohort: label }) : t("admin.workspace.label")}
        title={label ? t("admin.workspace.switch", { cohort: label }) : undefined}
        onClick={() => (open ? close(false) : openList())}
        onKeyDown={(e) => {
          if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
            e.preventDefault();
            openList();
          }
        }}
        className={cn(
          "flex h-9 min-w-9 max-w-[11rem] items-center gap-1.5 rounded-full border border-border bg-muted/40 px-3 text-xs font-medium text-foreground outline-none transition-colors hover:bg-muted/70 focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:max-w-[14rem]",
          sheet && "w-full max-w-none rounded-xl text-sm",
        )}
      >
        {workspace.switchingTo ? (
          <Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none" aria-hidden="true" />
        ) : (
          <GraduationCap className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        )}
        <span dir="auto" className="min-w-0 flex-1 truncate text-start">
          {chipText}
        </span>
        <ChevronDown
          className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none", open && "rotate-180")}
          aria-hidden="true"
        />
      </button>

      {open && (
        <div
          className={cn(
            "z-50 overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-e3",
            sheet
              ? "absolute start-0 top-[calc(100%+0.375rem)] w-full"
              : // Phones: the trigger is not at the bar's inline-end edge —
                // search and the account button sit after it (96px of
                // chrome), so a 288px menu anchored to the trigger's end
                // edge starts off-screen below a 390px viewport (24px
                // clipped at 360px, mirrored in RTL). Anchor the menu to
                // the viewport under the top bar instead; from sm up
                // there is room to hang it from the trigger as before.
                "fixed inset-x-3 top-[calc(3rem+var(--osler-top-inset,0px)+0.375rem)] sm:absolute sm:inset-x-auto sm:end-0 sm:top-[calc(100%+0.375rem)] sm:w-72 sm:max-w-[calc(100vw-1.5rem)]",
          )}
        >
          {showSearch && (
            <div className="flex items-center gap-2 border-b border-border px-3">
              <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <input
                ref={searchRef}
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setActiveIdx(0);
                }}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    moveActive(0);
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    close(true);
                  } else if (e.key === "Enter" && filtered[activeIdx]) {
                    e.preventDefault();
                    choose(filtered[activeIdx].id);
                  }
                }}
                placeholder={t("admin.workspace.search")}
                aria-label={t("admin.workspace.search")}
                className="h-11 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
              />
            </div>
          )}
          <div
            id={`${listId}-listbox`}
            role="listbox"
            aria-label={t("admin.workspace.label")}
            onKeyDown={onListKeyDown}
            className="max-h-[min(20rem,60dvh)] overflow-y-auto p-1.5 osler-scroll-y"
          >
            {filtered.length === 0 && (
              <p className="px-3 py-3 text-sm text-muted-foreground">{t("admin.workspace.noResults")}</p>
            )}
            {filtered.map((cohort, idx) => {
              const current = cohort.id === selected;
              const meta = [
                cohort.semesters[0]?.label,
                cohort.memberCount != null ? t("admin.cohorts.members", { n: cohort.memberCount }) : null,
                current ? t("admin.workspace.current") : null,
              ]
                .filter(Boolean)
                .join(" · ");
              return (
                <button
                  key={cohort.id}
                  id={`${listId}-option-${cohort.id}`}
                  ref={(el) => {
                    optionRefs.current[idx] = el;
                  }}
                  type="button"
                  role="option"
                  aria-selected={current}
                  tabIndex={idx === activeIdx ? 0 : -1}
                  onFocus={() => setActiveIdx(idx)}
                  onClick={() => choose(cohort.id)}
                  className={cn(
                    "flex min-h-11 w-full items-center gap-2 rounded-lg px-3 py-2 text-start outline-none transition-colors hover:bg-muted/60 focus-visible:ring-[3px] focus-visible:ring-ring/50",
                    current && "bg-primary-soft",
                  )}
                >
                  <span className="flex size-5 shrink-0 items-center justify-center">
                    {current && <Check className="size-4 text-primary" aria-hidden="true" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span dir="auto" className="block truncate text-sm font-medium">
                      {cohort.label}
                    </span>
                    {meta && <span className="block truncate text-xs text-muted-foreground">{meta}</span>}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
