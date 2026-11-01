"use client";

import * as React from "react";
import { Loader2 } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { useAdminSettings } from "@/components/osler/admin/admin-settings-context";
import { EmptyState } from "@/components/osler/ui-primitives";
import { Button } from "@/components/ui/button";
import { haptic } from "@/lib/osler/native";

/**
 * OptInBlock — the "click to load" prompt used by every deferred admin
 * section. Admin pages fetch nothing on open; each section renders one of
 * these until an admin asks for its data, at which point the section's own
 * (unchanged) fetch + skeleton/error states take over. A failed first load
 * comes back as a retry prompt instead of an empty list, because an empty
 * table would claim a falsehood.
 */
export interface OptInBlockProps {
  icon: LucideIcon;
  /** What will load — usually the page's own title. */
  title: string;
  /** Optional per-surface line; defaults to the generic on-demand hint. */
  description?: string;
  busy?: boolean;
  failed?: boolean;
  onAction: () => void;
}

export function OptInBlock({ icon, title, description, busy = false, failed = false, onAction }: OptInBlockProps) {
  const { t } = useI18n();
  const { settings, update } = useAdminSettings();
  return (
    <EmptyState
      icon={icon}
      title={title}
      description={failed ? t("admin.onDemand.failed") : description ?? t("admin.onDemand.hint")}
      actions={
        <Button
          variant="outline"
          size="lg"
          disabled={busy}
          onClick={() => {
            if (busy) return;
            haptic("light");
            // The first "Load data" click anywhere records the admin's
            // choice: every deferred surface then fetches on arrival
            // instead of asking again. A deliberate off (the toggle in
            // Admin → Settings → Behavior) is never re-promoted here.
            if (settings.autoLoadSections === undefined) update("autoLoadSections", true, undefined, { silent: true });
            onAction();
          }}
        >
          {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}
          {failed ? t("admin.onDemand.retry") : t("admin.onDemand.load")}
        </Button>
      }
    />
  );
}

/**
 * Auto-open hook for deferred gates. Each gated surface calls
 * `useAutoPrime(() => setPrimed(true))` right before its gate render; when
 * Admin → Settings → Behavior has auto-load on, the gate opens on arrival
 * and the surface's own load effect fetches as if the button had been
 * pressed. The effect is idempotent (it re-fires on no-op re-renders), and
 * the provider boots at the built-in default before hydrating, so a
 * persisted "on" reaches the gate as exactly one off→on flip.
 */
export function useAutoPrime(prime: () => void) {
  const { settings } = useAdminSettings();
  React.useEffect(() => {
    if (settings.autoLoadSections) prime();
  }, [settings.autoLoadSections, prime]);
}
