"use client";

/**
 * Settings → Dashboard: reorder, hide, and add dashboard cards.
 *
 * This is where dashboard customization lives now — the dashboard itself
 * carries no Customize button. The arrangement is saved on the account
 * (see useDashboardLayout), and the opt-in cards at the bottom of the
 * default order start hidden until the student shows them here.
 */

import * as React from "react";
import { ArrowDown, ArrowUp, Eye, EyeOff, LayoutDashboard, RotateCcw } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/components/osler/i18n-provider";
import { useDashboardLayout } from "@/components/osler/use-dashboard-layout";
import { isDashExtraSection, type DashSection } from "@/lib/osler/dashboard-layout";
import { useOslerRouter } from "@/lib/osler/navigation";
import { cn } from "@/lib/utils";

export function DashboardSettingsSection() {
  const { t } = useI18n();
  const { navigate } = useOslerRouter();
  const { order, hidden, moveSection, toggleSection, resetLayout } = useDashboardLayout();

  const sectionName = (id: DashSection) => t(`dash.section.${id}` as never);

  return (
    <div className="space-y-4">
      <Card className="p-4 sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-base font-semibold">{t("settings.dashboard.title")}</h2>
            <p className="mt-1 text-sm text-muted-foreground">{t("dash.customizeHint")}</p>
          </div>
          <Button size="sm" variant="outline" onClick={() => navigate("dashboard")}>
            <LayoutDashboard className="size-3.5 me-1.5" />
            {t("settings.dashboard.open")}
          </Button>
        </div>

        <ul className="mt-4 space-y-1">
          {order.map((id, idx) => {
            const isHidden = hidden.has(id);
            const extra = isDashExtraSection(id);
            return (
              <li
                key={id}
                className={cn(
                  "flex items-center gap-1 rounded-lg px-2 py-1.5 hover:bg-muted/50 sm:gap-2",
                  isHidden && "opacity-60",
                )}
              >
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="truncate text-sm font-medium">{sectionName(id)}</span>
                    {extra && (
                      <span className="rounded-full bg-primary-soft px-1.5 py-0.5 text-2xs font-medium text-foreground">
                        {t("settings.dashboard.extraBadge")}
                      </span>
                    )}
                  </span>
                  {extra && (
                    <span className="block truncate text-xs text-muted-foreground">
                      {t(`dash.section.${id}.desc` as never)}
                    </span>
                  )}
                </span>
                <Button
                  size="iconSm"
                  variant="ghost"
                  disabled={idx === 0}
                  onClick={() => moveSection(id, -1)}
                  aria-label={t("dash.moveUp", { name: sectionName(id) })}
                >
                  <ArrowUp className="size-3.5" />
                </Button>
                <Button
                  size="iconSm"
                  variant="ghost"
                  disabled={idx === order.length - 1}
                  onClick={() => moveSection(id, 1)}
                  aria-label={t("dash.moveDown", { name: sectionName(id) })}
                >
                  <ArrowDown className="size-3.5" />
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-pressed={!isHidden}
                  onClick={() => toggleSection(id)}
                  aria-label={t(isHidden ? "dash.showSection" : "dash.hideSection", { name: sectionName(id) })}
                  className="min-w-20 justify-start"
                >
                  {isHidden ? <EyeOff className="size-3.5 me-1.5" /> : <Eye className="size-3.5 me-1.5" />}
                  {t(isHidden ? "settings.dashboard.hidden" : "settings.dashboard.shown")}
                </Button>
              </li>
            );
          })}
        </ul>

        <div className="mt-3 flex justify-end border-t border-border pt-3">
          <Button size="sm" variant="ghost" onClick={resetLayout}>
            <RotateCcw className="size-3.5 me-1.5" />
            {t("dash.resetLayout")}
          </Button>
        </div>
      </Card>
    </div>
  );
}
