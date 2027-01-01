"use client";

import { useEscapeLayer } from "@/lib/osler/escape-stack";
import { useModalFocus } from "@/lib/osler/use-modal-focus";
import * as React from "react";
import { m as Motion, AnimatePresence } from "framer-motion";
import { FlaskConical, X, Search } from "lucide-react";
import { usePlatform } from "@/hooks/use-platform";
import {
  useResizableSidebar,
  SidebarResizeHandle,
} from "@/hooks/use-resizable-sidebar";
import { useSwipeBackDismiss } from "@/hooks/use-swipe-back-dismiss";
import { useI18n } from "./i18n-provider";
import { haptic } from "@/lib/osler/native";
import { MOTION_SPRING } from "@/lib/osler/motion";
import { readLocal, writeLocal } from "@/lib/osler/local";
import { cn } from "@/lib/utils";
import type { StringKey } from "@/lib/osler/i18n";
import {
  DEFAULT_LABS,
  loadLabsOverride,
  type EffectiveLabs,
  type LabItem,
  type LabCategory,
} from "@/lib/osler/labs";

const LAB_TAB_KEYS: { id: LabCategory; key: StringKey }[] = [
  { id: "chem", key: "lab.cat.chem" as StringKey },
  { id: "hem", key: "lab.cat.hem" as StringKey },
  { id: "abg", key: "lab.cat.abg" as StringKey },
  { id: "coag", key: "lab.cat.coag" as StringKey },
  { id: "other", key: "lab.cat.other" as StringKey },
];


export function LabValuesSidebar({ open, onClose }: { open?: boolean; onClose: () => void }) {
  const platform = usePlatform();
  const { t, rtl } = useI18n();
  // Instance-level labs.json overlay (see src/lib/osler/labs.ts) — resolves
  // right after mounts; null until then keeps the built-in data on screen.
  const [override, setOverride] = React.useState<EffectiveLabs | null>(null);
  React.useEffect(() => {
    let alive = true;
    loadLabsOverride().then((merged) => {
      if (alive) setOverride(merged);
    });
    return () => {
      alive = false;
    };
  }, []);
  const resizable = useResizableSidebar({
    storageKey: "osler-lab-values-width",
    defaultWidth: 384,
    minWidth: 320,
    maxWidth: 600,
    disabled: platform.isPhone,
  });
  const [tab, setTab] = React.useState<LabCategory>("chem");
  const [query, setQuery] = React.useState("");
  // An instance config can disable the tab the user was reading: realign
  // to the first surviving one (the strip below hides removed tabs).
  const overrideCats = override?.categories;
  React.useEffect(() => {
    if (overrideCats && !overrideCats.includes(tab)) setTab(overrideCats[0] ?? "chem");
  }, [overrideCats, tab]);
  // Unit system: "conv" shows units[0], "si" shows units[1] where available.
  // Per-lab overrides win over the global switch; both persist locally.
  const [unitSystem, setUnitSystem] = React.useState<"conv" | "si">(() =>
    readLocal("osler-lab-unit-system") === "si" ? "si" : "conv",
  );
  const [unitSel, setUnitSel] = React.useState<Record<string, number>>(() => {
    const raw = readLocal("osler-lab-unit-sel");
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      return typeof parsed === "object" && parsed !== null ? parsed : {};
    } catch {
      return {};
    }
  });
  const effUnitIdx = React.useCallback((lab: LabItem) => {
    const n = lab.units?.length ?? 0;
    if (n <= 1) return 0;
    const sel = unitSel[lab.name];
    if (typeof sel === "number" && sel >= 0 && sel < n) return sel;
    return unitSystem === "si" ? 1 : 0;
  }, [unitSel, unitSystem]);
  const setSystem = React.useCallback((s: "conv" | "si") => {
    setUnitSystem(s);
    // The choice applies for this session even when the browser refuses it.
    writeLocal("osler-lab-unit-system", s);
  }, []);
  const setLabUnit = React.useCallback((labName: string, idx: number) => {
    setUnitSel((prev) => {
      const next = { ...prev, [labName]: idx };
      writeLocal("osler-lab-unit-sel", JSON.stringify(next));
      return next;
    });
  }, []);
  const q = query.trim().toLowerCase();
  const tabs = override ? LAB_TAB_KEYS.filter((tb) => override.categories.includes(tb.id)) : LAB_TAB_KEYS;
  // An override may hide the tab that was open when the merge lands.
  const activeTab = tabs.find((tb) => tb.id === tab)?.id ?? tabs[0].id;
  const allLabs = override ? override.labs[activeTab] : DEFAULT_LABS[activeTab];
  const labs = q
    ? allLabs.filter((lab) => {
        const hay = [lab.name, lab.range, lab.note, ...(lab.units ?? []).flatMap((u) => [u.label, u.range])].join(" ").toLowerCase();
        return q.split(/\s+/).every((tok) => hay.includes(tok));
      })
    : allLabs;

  // ── Swipe-to-dismiss (mirrors Settings NavigationStack pattern) ──────
  // Only meaningful in overlay mode (when `open` is provided). The hook
  // returns {} when disabled, so the embedded-mode render path is
  // unaffected.
  const isOverlay = open !== undefined;
  const isPhone = platform.isPhone;
  const modalRef = useModalFocus<HTMLDivElement>(isOverlay && !!open && isPhone, {
    initialFocus: "container",
    restoreFocus: !open,
  });
  useEscapeLayer(isOverlay && !!open, () => { onClose(); return true; }, modalRef);
  const dismissProps = useSwipeBackDismiss({
    onDismiss: () => onClose(),
    direction: isPhone ? "vertical" : "horizontal",
    rtl,
    disabled: !isOverlay,
  });

  const content = (
    <div className="h-full flex flex-col">
      {/* Only the phone full-screen overlay owns the top inset (height
          grows with the notch, content row stays 48px). The docked panel
          starts below the session header and the embedded surface below
          the shell header — folding the inset there too left a dead
          notch-sized strip above the title on inset tablets. */}
      <div className={cn("px-4 flex items-center justify-between border-b border-border bg-card/60 backdrop-blur-md shrink-0", isOverlay && isPhone ? "h-[calc(3rem+var(--osler-top-inset,0px))] safe-pt" : "h-12")}>
        <div className="flex items-center gap-2">
          <FlaskConical className="size-4 text-primary" />
          <h3 className="text-sm font-semibold text-foreground">{t("lab.title")}</h3>
        </div>
        <button
          onClick={onClose}
          className="osler-icon-btn-sm"
          aria-label={t("common.close")}
        >
          <X className="size-4" />
        </button>
      </div>

      <div className="px-3 pt-2 shrink-0 space-y-2">
        <div className="flex items-center gap-2 rounded-lg border border-border bg-background px-2.5 h-9 transition-[border-color,box-shadow] focus-within:border-primary/40 focus-within:ring-2 focus-within:ring-primary/20">
          <Search className="size-3.5 text-muted-foreground shrink-0" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("lab.searchPlaceholder")}
            aria-label={t("lab.searchPlaceholder")}
            className="flex-1 bg-transparent outline-none focus-visible:outline-none text-sm placeholder:text-muted-foreground min-w-0"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              className="flex size-5 items-center justify-center rounded-full bg-muted osler-touch-target text-muted-foreground hover:text-foreground shrink-0 transition-colors"
              aria-label={t("common.close")}
            >
              <X className="size-3" />
            </button>
          )}
        </div>
        <div className="flex items-center gap-2">
          <span className="text-2xs font-medium text-muted-foreground">{t("lab.system")}</span>
          <div className="flex rounded-lg border border-border overflow-hidden" role="group" aria-label={t("lab.system")}>
            {(["conv", "si"] as const).map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => { haptic("selection"); setSystem(s); }}
                aria-pressed={unitSystem === s}
                className={cn(
                  "px-2.5 py-1 text-2xs font-semibold transition-colors",
                  unitSystem === s
                    ? "bg-primary text-primary-foreground"
                    : "bg-card text-muted-foreground hover:text-foreground",
                )}
              >
                {s === "conv" ? t("lab.conv") : t("lab.si")}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="flex border-b border-border bg-muted/30 shrink-0 overflow-x-auto mt-2">
        {tabs.map((tb) => (
          <button
            key={tb.id}
            type="button"
            onClick={() => { haptic("selection"); setTab(tb.id); }}
            aria-pressed={activeTab === tb.id}
            className={cn(
              "px-3 py-2 text-2xs font-semibold uppercase tracking-wider transition-colors border-b-2 whitespace-nowrap",
              activeTab === tb.id
                ? "border-primary text-primary bg-card"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {override?.labels[tb.id] ?? t(tb.key)}
          </button>
        ))}
      </div>

      <div className="flex-1 overflow-y-auto osler-scroll p-3">
        {labs.length === 0 ? (
          <p className="text-xs text-muted-foreground text-center py-8 px-4">
            {t("lab.noResults", { query })}
          </p>
        ) : (
        <div className="space-y-1.5">
          {labs.map((lab) => {
            const uIdx = effUnitIdx(lab);
            const shown = lab.units?.[uIdx]?.range ?? lab.range;
            return (
            <div
              key={lab.name}
              className="rounded-xl border border-border bg-card px-3 py-2 hover:border-primary/30 transition-colors"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-foreground">
                  {lab.name}
                </span>
                <span className="text-2xs font-semibold text-primary-bright tabular-nums shrink-0" dir="ltr">
                  {shown}
                </span>
              </div>
              {(lab.units?.length ?? 0) > 1 && (
                <div className="flex items-center gap-1 mt-1.5 flex-wrap" role="group" aria-label={lab.name}>
                  {lab.units!.map((u, i) => (
                    <button
                      key={u.label}
                      type="button"
                      onClick={() => { haptic("selection"); setLabUnit(lab.name, i); }}
                      aria-pressed={uIdx === i}
                      className={cn(
                        "px-1.5 py-0.5 rounded-md text-2xs font-semibold tabular-nums border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
                        uIdx === i
                          ? "border-primary bg-primary/10 text-primary-bright"
                          : "border-border text-muted-foreground hover:text-foreground hover:border-primary/40 active:bg-muted/60",
                      )}
                    >
                      {u.label}
                    </button>
                  ))}
                </div>
              )}
              <p className="text-2xs text-muted-foreground mt-0.5 leading-relaxed">
                {lab.note}
              </p>
            </div>
            );
          })}
        </div>
        )}
      </div>
    </div>
  );

  if (open !== undefined) {
    const isPhone = platform.isPhone;
    return (
      <AnimatePresence>
        {open && (
          <Motion.div
            ref={modalRef}
            role="dialog"
            aria-modal={isPhone ? true : false}
            aria-label={t("lab.title")}
            tabIndex={-1}
            initial={isPhone ? { y: "100%", opacity: 0 } : { x: rtl ? -360 : 360, opacity: 0 }}
            animate={isPhone ? { y: 0, opacity: 1 } : { x: 0, opacity: 1 }}
            exit={isPhone ? { y: "100%", opacity: 0 } : { x: rtl ? -360 : 360, opacity: 0 }}
            transition={isPhone ? MOTION_SPRING.snappy : MOTION_SPRING.soft}
            {...dismissProps}
            className={isPhone
              // Phone overlay owns side + bottom insets (the header above
              // owns the top inset itself).
              ? "fixed inset-0 z-50 bg-card flex flex-col safe-pb safe-px"
              // Docked root starts below the grown session header (which is
              // 3rem + top inset) so the two never overlap on inset devices.
              : "fixed end-0 top-[calc(3rem+var(--osler-top-inset,0px))] bottom-0 z-50 border-s border-border bg-card shadow-e4 flex flex-col safe-pb"
            }
            style={
              isPhone
                ? undefined
                : { width: resizable.width ? `${resizable.width}px` : "24rem" }
            }
          >
            {!isPhone && (
              <SidebarResizeHandle
                onPointerDown={resizable.onHandlePointerDown}
                active={resizable.isResizing}
                ariaLabel={t("lab.resize")}
              />
            )}
            {content}
          </Motion.div>
        )}
      </AnimatePresence>
    );
  }

  return content;
}
