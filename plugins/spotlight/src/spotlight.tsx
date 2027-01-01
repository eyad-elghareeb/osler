"use client";

/**
 * Spotlight search bar — host surface of the official `osler.spotlight`
 * plugin (off by default). A floating bar centred above everything,
 * reading the same global index + quick actions as standard search
 * (GlobalSearchPanel variant="spotlight"). Lazy: this chunk loads only
 * when a student who enabled the plugin opens search.
 */

import * as React from "react";
import { m as Motion } from "framer-motion";
import { useI18n } from "@/components/osler/i18n-provider";
import { GlobalSearchPanel } from "@/components/osler/global-search-panel";
import type { SearchResult } from "@/lib/osler/search";
import { MOTION_TRANSITION } from "@/lib/osler/motion";
import { useRestrictedSession } from "@/lib/osler/restricted-session";

export function SpotlightBar({
  view, seedQuery, onSelect, onClose,
}: {
  view?: string;
  seedQuery?: string;
  onSelect: (result: SearchResult) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  // Never stay open over a running timed/exam attempt: the bar has
  // no focus trap, so it can be left open while keyboard focus
  // starts the attempt behind it, exposing the full search index.
  const restricted = useRestrictedSession();
  React.useEffect(() => {
    if (restricted) onClose();
  }, [restricted, onClose]);
  if (restricted) return null;
  return (
    <div
      className="fixed inset-0 z-[110] flex items-start justify-center bg-background/40 px-3 pt-[max(8dvh,var(--osler-top-inset,0px))] backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label={t("spotlight.title")}
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <Motion.div
        initial={{ opacity: 0, y: -10, scale: 0.985 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={MOTION_TRANSITION.fast}
        className="w-full max-w-2xl overflow-hidden rounded-2xl border border-border bg-popover text-popover-foreground shadow-e4"
      >
        <GlobalSearchPanel
          variant="spotlight"
          view={view}
          seedQuery={seedQuery}
          onSelect={onSelect}
        />
        <p className="border-t border-border px-4 py-2 text-2xs text-muted-foreground">
          {t("spotlight.hint")}
        </p>
      </Motion.div>
    </div>
  );
}
