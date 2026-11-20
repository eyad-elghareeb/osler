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
  /** Small label above the title — same recipe as the student dashboard. */
  eyebrow?: string;
  eyebrowIcon?: LucideIcon;
  inlineIconColor?: string;
  /** Content width: wide (default) or fluid for full-bleed management views. */
  width?: "wide" | "fluid";
  /** Breadcrumb trail above the header — last item is the current page. */
  breadcrumbs?: AdminBreadcrumb[];
  /** Right-aligned header actions (buttons, badges). */
  actions?: React.ReactNode;
  /** On phones the action row drops to its own line beneath the title, so
   *  a wide button set (Scores panel ships 7) never squeezes the heading. */
  stackActions?: boolean;
  children: React.ReactNode;
}

export function AdminPageFrame({
  title,
  subtitle,
  inlineIcon,
  eyebrow,
  eyebrowIcon,
  inlineIconColor,
  width = "wide",
  breadcrumbs,
  actions,
  stackActions,
  children,
}: AdminPageFrameProps) {
  const { t } = useI18n();
  return (
    <div className="osler-page">
      <div className={width === "fluid" ? "osler-page__inner--fluid" : "osler-page__inner--wide"}>
        {breadcrumbs && breadcrumbs.length > 0 && (
          <nav aria-label={t("admin.shell.breadcrumb")} className="mb-2">
            <ol className="flex items-center gap-1 text-xs text-muted-foreground flex-wrap">
              {breadcrumbs.map((crumb, i) => {
                const last = i === breadcrumbs.length - 1;
                return (
                  <li key={i} className="flex items-center gap-1 min-w-0">
                    {i > 0 && <ChevronRight className="size-3 shrink-0 rtl-flip-x" />}
                    {crumb.href && !last ? (
                      <Link
                        href={crumb.href}
                        onClick={() => haptic("selection")}
                        className="hover:text-foreground transition-colors truncate"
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
          inline={!!inlineIcon}
          inlineIcon={inlineIcon}
          inlineIconColor={inlineIconColor}
          eyebrow={eyebrow}
          eyebrowIcon={eyebrowIcon}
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
