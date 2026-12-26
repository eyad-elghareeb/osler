"use client";

import * as React from "react";
import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { PageHeader } from "@/components/osler/ui-primitives";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import type { LucideIcon } from "lucide-react";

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
  /** Content column width, same choices as the main site. Default wide. */
  width?: "narrow" | "default" | "wide";
  eyebrow?: React.ReactNode;
  children: React.ReactNode;
}

export function AdminPageFrame({
  title,
  subtitle,
  inlineIcon,
  breadcrumbs,
  actions,
  stackActions = true,
  width = "wide",
  eyebrow,
  children,
}: AdminPageFrameProps) {
  const { t } = useI18n();
  return (
    <div className="osler-page">
      <div className={width === "wide" ? "osler-page__inner--wide" : width === "narrow" ? "osler-page__inner--narrow" : "osler-page__inner"}>
        {breadcrumbs && breadcrumbs.length > 0 && (
          <nav aria-label={t("admin.shell.breadcrumb")} className="mb-2">
            <ol className="flex items-center gap-1 text-xs text-muted-foreground flex-wrap">
              {breadcrumbs.map((crumb, i) => {
                const last = i === breadcrumbs.length - 1;
                return (
                  <li key={i} className="flex min-h-9 items-center gap-1 min-w-0">
                    {i > 0 && <ChevronRight className="size-3 shrink-0 rtl-flip-x" />}
                    {crumb.href && !last ? (
                      <Link
                        href={crumb.href}
                        onClick={() => haptic("selection")}
                        className="inline-flex min-h-9 items-center px-1 -mx-1 hover:text-foreground transition-colors truncate"
                      >
                        {crumb.label}
                      </Link>
                    ) : (
                      <span className={cn("truncate", last && "text-foreground font-medium")} aria-current={last ? "page" : undefined}>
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
