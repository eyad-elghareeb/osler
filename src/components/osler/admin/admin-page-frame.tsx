"use client";

import * as React from "react";
import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { PageHeader } from "@/components/osler/ui-primitives";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import type { LucideIcon } from "lucide-react";
import { useCohortWorkspaceOptional } from "@/components/osler/admin/cohort-workspace";
import { withCohortParam } from "@/components/osler/admin/admin-api/cohort";

export interface AdminBreadcrumb {
  label: string;
  href?: string;
}

interface AdminPageFrameProps {
  title: string;
  subtitle?: string;
  inlineIcon?: LucideIcon;
  /** Breadcrumb trail above the header — last item is the current page. */
  breadcrumbs?: AdminBreadcrumb[];
  /** Right-aligned header actions (buttons, badges). */
  actions?: React.ReactNode;
  /** On phones the action row drops to its own line beneath the title, so
   *  a wide button set (Scores panel ships 7) never squeezes the heading.
   *  Defaults to true: an inline action row beside a 390px title squeezed
   *  or clipped the heading on every page that forgot to opt in. Pass
   *  false only for a single small badge that belongs beside the title. */
  stackActions?: boolean;
  eyebrow?: React.ReactNode;
  /** "instance" = a System surface outside the batch workspace: the
   *  breadcrumb root and eyebrow name the instance, never the batch. */
  scope?: "workspace" | "instance";
  children: React.ReactNode;
}

export function AdminPageFrame({
  title,
  subtitle,
  inlineIcon,
  breadcrumbs,
  actions,
  stackActions = true,
  eyebrow,
  scope = "workspace",
  children,
}: AdminPageFrameProps) {
  const { t } = useI18n();
  const workspace = useCohortWorkspaceOptional();
  // The batch is the breadcrumb root on every workspace page, so scope
  // is visible in the page itself — not only in the top bar switcher.
  // It is NOT also the eyebrow: chip + breadcrumb + eyebrow named the
  // same batch three times and pushed every admin h1 down a line, and
  // the eyebrow slot silently swallowed each page's own eyebrow.
  // Pages that pass their own trail keep it after the root.
  const batchLabel = scope === "workspace" && workspace?.status === "ready" ? workspace.label : null;
  const systemLabel = scope === "instance" ? t("admin.workspace.system") : null;
  const rootLabel = batchLabel ?? systemLabel;
  const trail: AdminBreadcrumb[] = rootLabel
    ? [
        batchLabel
          ? { label: batchLabel, href: withCohortParam("/admin/dashboard", workspace?.selected ?? null) }
          : { label: systemLabel as string },
        ...(breadcrumbs ?? [{ label: title }]),
      ]
    : breadcrumbs ?? [];
  return (
    <div className="osler-page">
      <div className="osler-page__inner--wide">
        {trail.length > 0 && (
          <nav aria-label={t("admin.shell.breadcrumb")} className="mb-1">
            <ol className="flex items-center gap-1 text-xs text-muted-foreground flex-wrap">
              {trail.map((crumb, i) => {
                const last = i === trail.length - 1;
                return (
                  <li key={i} className="flex min-h-9 items-center gap-1 min-w-0">
                    {i > 0 && <ChevronRight className="size-3 shrink-0 rtl-flip-x" />}
                    {crumb.href && !last ? (
                      <Link
                        href={crumb.href}
                        onClick={() => haptic("selection")}
                        className="osler-touch-halo inline-flex min-h-9 items-center px-1 -mx-1 rounded-md hover:text-foreground transition-colors truncate outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
                      >
                        {crumb.label}
                      </Link>
                    ) : (
                      <span dir="auto" className={cn("truncate", last && "text-foreground font-medium")} aria-current={last ? "page" : undefined}>
                        {crumb.label}
                      </span>
                    )}
                  </li>
                );
              })}
            </ol>
          </nav>
        )}
        <PageHeader
          eyebrow={eyebrow}
          inline={!!inlineIcon}
          inlineIcon={inlineIcon}
          title={title}
          subtitle={subtitle}
          actions={actions}
          stackActions={stackActions}
        />
        {children}
      </div>
    </div>
  );
}
