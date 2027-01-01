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
import { ToastAction } from "@/components/ui/toast";
import { useToast } from "@/hooks/use-toast";
import { useI18n } from "@/components/osler/i18n-provider";
import { useDashboardLayout } from "@/components/osler/use-dashboard-layout";
import { DASH_SIZES, isDashExtraSection, isPluginDashSection, pluginDashSectionId, type DashSection } from "@/lib/osler/dashboard-layout";
import { localizedText, usePluginSurfaces } from "@plugins/_host/surfaces";
import { useOslerRouter } from "@/lib/osler/navigation";
import { cn } from "@/lib/utils";
import { rovingKeyDown } from "@/lib/osler/roving-focus";

export function DashboardSettingsSection() {
  const { t, lang } = useI18n();
  const pluginSurfaces = usePluginSurfaces();
  const { navigate } = useOslerRouter();
  const { toast } = useToast();
  const { order, hidden, sizes, moveSection, toggleSection, setSectionSize, resetLayout, restoreLayout } = useDashboardLayout();

  const onReset = () => {
    const previous = resetLayout();
    toast({
      title: t("dash.layoutReset"),
      action: (
        <ToastAction altText={t("dash.undoLayoutReset")} onClick={() => restoreLayout(previous)}>
          {t("dash.undoLayoutReset")}
        </ToastAction>
      ),
    });
  };

  const pluginCardFor = (id: DashSection) => isPluginDashSection(id)
    ? pluginSurfaces.dashboardCards.find(
        (c) => c.pluginId && pluginDashSectionId(c.pluginId, c.id) === id)
    : undefined;
  const sectionName = (id: DashSection) => {
    const card = pluginCardFor(id);
    return card ? localizedText(card.title, lang) : t(`dash.section.${id}` as never);
  };
  // Plugin cards are opt-in extras: listed here (hidden) even when the
  // stored layout never named them, never auto-added to the dashboard.
  const pluginIds = pluginSurfaces.dashboardCards
    .filter((c) => c.pluginId)
    .map((c) => pluginDashSectionId(c.pluginId!, c.id));
  const rows: DashSection[] = [
    ...order.filter((id) => !isPluginDashSection(id) || pluginIds.includes(id)),
    ...pluginIds.filter((id) => !order.includes(id)),
  ];
  // Screen readers get the new position, not just a silently swapped row:
  // the focused button keeps its label after a move, so without this the
  // student hears nothing change.
  const [announcement, setAnnouncement] = React.useState("");
  const onMove = (id: DashSection, idx: number, dir: -1 | 1) => {
    const next = idx + dir;
    if (next < 0 || next >= rows.length) return;
    moveSection(id, dir);
    const message = t("dash.movedSection", { name: sectionName(id), position: next + 1, total: rows.length });
    // Alternate a trailing nbsp so moving a row back to a position it just
    // announced still re-announces instead of diffing to no change.
    setAnnouncement((prev) => (prev.endsWith("\u00a0") ? message : `${message}\u00a0`));
  };

  return (
    <div className="space-y-4">
      <Card className="p-4 sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-base font-semibold">{t("settings.dashboard.title")}</h2>
            <p className="mt-1 text-sm text-muted-foreground">{t("dash.customizeHint")}</p>
          </div>
          <Button size="sm" variant="outline" className="h-10" onClick={() => navigate("dashboard")}>
            <LayoutDashboard className="size-3.5 me-1.5" />
            {t("settings.dashboard.open")}
          </Button>
        </div>

        <p className="sr-only" role="status" aria-live="polite">{announcement}</p>
        <ul className="mt-4 space-y-1">
          {rows.map((id, idx) => {
            const isHidden = hidden.has(id) || !order.includes(id);
            const extra = isDashExtraSection(id);
            return (
              <li
                key={id}
                className={cn(
                  // gap-2 keeps the 44px coarse-pointer hit halos of the
                  // neighbouring controls from overlapping each other.
                  "flex items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-muted/50",
                  isHidden && "opacity-60",
                )}
              >
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="truncate text-sm font-medium">{sectionName(id)}</span>
                    {extra && (
                      <span className="shrink-0 rounded-full bg-primary-soft px-1.5 py-0.5 text-2xs font-medium text-foreground">
                        {isPluginDashSection(id) ? t("plugins.dashboardBadge") : t("settings.dashboard.extraBadge")}
                      </span>
                    )}
                  </span>
                  {extra && (
                    // Wrap, never truncate: on a phone the controls leave
                    // ~140px for the label column, and a one-line ellipsis
                    // cut every extra card's description mid-word.
                    <span className="block text-xs leading-snug text-muted-foreground">
                      {pluginCardFor(id)
                        ? localizedText(pluginCardFor(id)!.pluginName, lang)
                        : t(`dash.section.${id}.desc` as never)}
                    </span>
                  )}
                  <span
                    role="radiogroup"
                    aria-label={t("dash.editSize", { name: sectionName(id) })}
                    onKeyDown={rovingKeyDown('[role="radio"]')}
                    className="mt-1.5 inline-flex items-center gap-0.5 rounded-full border border-border p-0.5"
                  >
                    {DASH_SIZES.map((size) => {
                      const active = (sizes[id] ?? "l") === size;
                      return (
                        <button
                          key={size}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          tabIndex={active ? 0 : -1}
                          onClick={() => setSectionSize(id, size)}
                          className={cn(
                            "flex h-7 w-8 items-center justify-center rounded-full text-[11px] font-semibold uppercase",
                            active ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted",
                          )}
                        >
                          {size}
                        </button>
                      );
                    })}
                  </span>
                </span>
                {/* aria-disabled, never disabled: disabling the focused
                    button when its row reaches the end drops keyboard
                    focus to <body>, and the student loses their place. */}
                <Button
                  size="icon"
                  variant="ghost"
                  aria-disabled={idx === 0 || undefined}
                  onClick={() => onMove(id, idx, -1)}
                  aria-label={t("dash.moveUp", { name: sectionName(id) })}
                  className={idx === 0 ? "opacity-40" : undefined}
                >
                  <ArrowUp className="size-3.5" />
                </Button>
                <Button
                  size="icon"
                  variant="ghost"
                  aria-disabled={idx === rows.length - 1 || undefined}
                  onClick={() => onMove(id, idx, 1)}
                  aria-label={t("dash.moveDown", { name: sectionName(id) })}
                  className={idx === rows.length - 1 ? "opacity-40" : undefined}
                >
                  <ArrowDown className="size-3.5" />
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  data-dash-shown={!isHidden}
                  onClick={() => toggleSection(id)}
                  aria-label={t(isHidden ? "dash.showSection" : "dash.hideSection", { name: sectionName(id) })}
                  className="h-10 min-w-20 justify-start"
                >
                  {isHidden ? <EyeOff className="size-3.5 me-1.5" /> : <Eye className="size-3.5 me-1.5" />}
                  {t(isHidden ? "settings.dashboard.hidden" : "settings.dashboard.shown")}
                </Button>
              </li>
            );
          })}
        </ul>

        <div className="mt-3 flex justify-end border-t border-border pt-3">
          <Button size="sm" variant="ghost" className="h-10" onClick={onReset}>
            <RotateCcw className="size-3.5 me-1.5" />
            {t("dash.resetLayout")}
          </Button>
        </div>
      </Card>
    </div>
  );
}
