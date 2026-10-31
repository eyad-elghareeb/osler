"use client";

import * as React from "react";
import { Loader2 } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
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
  return (
    <EmptyState
      icon={icon}
      title={title}
      description={failed ? t("admin.onDemand.failed") : description ?? t("admin.onDemand.hint")}
      actions={
        <Button variant="outline" size="lg" disabled={busy} onClick={() => { if (!busy) { haptic("light"); onAction(); } }}>
          {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}
          {failed ? t("admin.onDemand.retry") : t("admin.onDemand.load")}
        </Button>
      }
    />
  );
}
