"use client";

import * as React from "react";
import { m as Motion, AnimatePresence } from "framer-motion";
import { RefreshCw, Settings2, X, Wifi } from "lucide-react";
import { Button } from "@/components/ui/button";
import { NetworkSyncPanel } from "./network-sync-panel";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { useSwipeBackDismiss } from "@/hooks/use-swipe-back-dismiss";
import { MOTION_TRANSITION, modalMaterialise, settleMaterialise } from "@/lib/osler/motion";

export function SyncModal({
  open,
  onClose,
  onOpenSettings,
}: {
  open: boolean;
  onClose: () => void;
  onOpenSettings: () => void;
}) {
  const { t } = useI18n();
  const panelRef = React.useRef<HTMLDivElement | null>(null);
  const restoreFocusRef = React.useRef<HTMLElement | null>(null);
  // Parent re-renders pass a fresh inline onClose — keep the latest in a ref so
  // the focus-trap effect only runs when `open` actually changes. Re-running it
  // on every render would steal focus back from inputs being typed into.
  const closeRef = React.useRef(onClose);
  closeRef.current = onClose;

  const dismissProps = useSwipeBackDismiss({
    onDismiss: onClose,
    direction: "vertical",
    disabled: !open,
  });

  const handleClose = () => {
    haptic("light");
    closeRef.current();
  };

  // Bespoke overlay (not shadcn Dialog), so Esc doesn't come for free —
  // match the calculator modal's keydown contract.
  React.useEffect(() => {
    if (!open) return;
    restoreFocusRef.current = document.activeElement as HTMLElement | null;
    // Focus the panel so screen readers announce the dialog and Tab starts
    // inside it rather than at the top of the background page.
    panelRef.current?.focus();
    const cb = (e: KeyboardEvent) => {
      if (e.key === "Escape") { handleClose(); return; }
      if (e.key !== "Tab" || !panelRef.current) return;
      // Minimal focus trap: keep Tab cycling within the dialog.
      const focusables = Array.from(
        panelRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        ),
      ).filter((el) => el.offsetParent !== null);
      if (focusables.length === 0) { e.preventDefault(); return; }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || active === panelRef.current)) {
        e.preventDefault(); last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault(); first.focus();
      }
    };
    window.addEventListener("keydown", cb);
    return () => {
      window.removeEventListener("keydown", cb);
      restoreFocusRef.current?.focus?.();
    };
  }, [open]);

  const handleOpenSettings = () => {
    haptic("selection");
    onOpenSettings();
  };

  return (
    <AnimatePresence>
      {open && (
        <Motion.div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onClick={handleClose}
        >
          <Motion.div
            ref={panelRef}
            role="dialog"
            aria-modal="true"
            aria-label={t("sync.title")}
            tabIndex={-1}
            className="w-full max-w-lg max-h-[85dvh] flex flex-col rounded-xl border border-border bg-card shadow-e4 overflow-hidden outline-none"
            data-frost-panel=""
            initial={{ ...modalMaterialise().enter, y: 12 }}
            animate={{ ...modalMaterialise().rest, y: 0 }}
            exit={{ ...modalMaterialise().enter, y: 12 }}
            onAnimationComplete={() => settleMaterialise(panelRef.current)}
            transition={MOTION_TRANSITION.quick}
            onClick={(e) => e.stopPropagation()}
            {...dismissProps}
          >
            {/* Header */}
            <div className="flex items-center gap-3 px-4 py-3 border-b border-border shrink-0">
              <div className="size-8 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0">
                <Wifi className="size-4" />
              </div>
              <div className="flex-1 min-w-0">
                <h2 className="text-sm font-semibold">{t("sync.title")}</h2>
                <p className="text-2xs text-muted-foreground truncate">{t("sync.subtitle")}</p>
              </div>
              <button
                onClick={handleClose}
                className="size-7 rounded-lg hover:bg-muted active:bg-muted/80 flex items-center justify-center text-muted-foreground hover:text-foreground transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 active:scale-95"
                aria-label={t("common.dismiss")}
              >
                <X className="size-4" />
              </button>
            </div>

            {/* Body — quick network sync */}
            <div className="flex-1 overflow-y-auto osler-scroll p-4">
              <NetworkSyncPanel />
            </div>

            {/* Footer */}
            <div className="flex items-center justify-between gap-2 px-4 py-3 border-t border-border shrink-0">
              <Button size="sm" variant="outline" className="h-8 text-xs" onClick={handleOpenSettings}>
                <Settings2 className="size-3.5 me-1.5" />
                {t("settings.section.sync.open")}
              </Button>
              <Button size="sm" variant="ghost" className="h-8 text-xs" onClick={handleClose}>
                <RefreshCw className="size-3.5 me-1.5 rtl-flip-x" />
                {t("common.cancel")}
              </Button>
            </div>
          </Motion.div>
        </Motion.div>
      )}
    </AnimatePresence>
  );
}
