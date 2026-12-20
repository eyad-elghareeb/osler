"use client";

import * as React from "react";
import { m as Motion } from "framer-motion";
import {
  LayoutDashboard,
  ListChecks,
  GraduationCap,
  User as UserIcon,
  Cog,
} from "lucide-react";
import { type OslerView, LEARN_SUBVIEWS } from "./app-shell";
import { useI18n } from "./i18n-provider";
import { cn } from "@/lib/utils";
import { useImmersiveMode } from "./immersive-mode";
import { MOTION_SPRING } from "@/lib/osler/motion";

import { useCurrentView, useOslerRouter } from "@/lib/osler/navigation";

interface MobileTabBarProps {
  view?: OslerView;
  onViewChange?: (v: OslerView) => void;
}

interface TabItem {
  id: OslerView;
  labelKey:
    | "nav.dashboard"
    | "nav.qbank"
    | "nav.learn"
    | "nav.profile";
  icon: React.ComponentType<{ className?: string }>;
  isActive?: (view: OslerView) => boolean;
}

const TABS: TabItem[] = [
  { id: "dashboard", labelKey: "nav.dashboard", icon: LayoutDashboard },
  // The exams route lives inside the QBank hub (4th tab) — QBank stays
  // highlighted there so the grouping reads on mobile too.
  { id: "qbank", labelKey: "nav.qbank", icon: ListChecks, isActive: (v) => v === "qbank" },
  {
    id: "learn",
    labelKey: "nav.learn",
    icon: GraduationCap,
    isActive: (v) => LEARN_SUBVIEWS.has(v),
  },
  { id: "profile", labelKey: "nav.profile", icon: UserIcon },
];

function ProfileIcon({ className }: { className?: string }) {
  return (
    <span className="relative inline-flex items-center justify-center">
      <UserIcon className={className} />
      <Cog className={cn("absolute -bottom-0.5 size-2.5 text-muted-foreground", "-end-0.5")} />
    </span>
  );
}

export function MobileTabBar({ view: propView, onViewChange }: MobileTabBarProps) {
  const immersive = useImmersiveMode();
  const { t } = useI18n();
  const currentView = useCurrentView();
  const { navigate, prefetch } = useOslerRouter();

  const [pendingView, setPendingView] = React.useState<OslerView | null>(null);
  const activeView = pendingView ?? propView ?? currentView;
  // Tab taps are lateral hub switches — run the subtle tab crossfade, not
  // the directional push slide. onViewChange (AppShell) already does this;
  // the standalone navigate path passes it explicitly.
  const handleNav = React.useCallback(
    (v: OslerView) => {
      if (onViewChange) onViewChange(v);
      else navigate(v, undefined, { viaTab: true });
    },
    [onViewChange, navigate],
  );

  React.useEffect(() => {
    setPendingView(null);
  }, [currentView, propView]);

  // Contraction on scroll: the capsule shrinks while the user scrolls down and
  // expands at the top or when they scroll back up — Apple's current iOS bar
  // does the same, and it gives ~6px of content back exactly when the user is
  // reading. Hysteresis (6px) stops it flapping on jitter, and the transform is
  // compositor-only: no layout, no reflow of the list being scrolled. The
  // reserved bottom space does NOT shrink with it (globals.css .osler-page and
  // .osler-tabbar-pad), so the last row stays reachable in both states.
  const [collapsed, setCollapsed] = React.useState(false);
  React.useEffect(() => {
    let last = 0;
    const onScroll = (e: Event) => {
      const el = e.target;
      if (!(el instanceof Element) || !el.classList.contains("osler-page")) return;
      const top = (el as HTMLElement).scrollTop;
      const delta = top - last;
      last = top;
      if (top < 24) setCollapsed(false);
      else if (delta > 6) setCollapsed(true);
      else if (delta < -6) setCollapsed(false);
    };
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => document.removeEventListener("scroll", onScroll, true);
  }, []);

  return (
    <nav
      data-collapsed={collapsed ? "" : undefined}
      className={cn(
        "osler-vt-tabbar osler-tabbar osler-tap-none md:hidden fixed inset-x-0 bottom-0 z-50 flex",
        immersive && "hidden"
      )}
      // Navigation, not tabs: these change the route, there is no tabpanel,
      // no aria-controls and no arrow-key model, so tab semantics told screen
      // readers to press arrow keys that do nothing.
      aria-label={t("nav.primary")}
    >
      {TABS.map((tab) => {
        const Icon = tab.id === "profile" ? ProfileIcon : tab.icon;
        const active = tab.isActive ? tab.isActive(activeView) : tab.id === activeView;
        return (
          <button
            key={tab.id}
            type="button"
            aria-current={active ? "page" : undefined}
            aria-label={t(tab.labelKey)}
            onPointerEnter={() => prefetch(tab.id)}
            onTouchStart={() => prefetch(tab.id)}
            onFocus={() => prefetch(tab.id)}
            onPointerDown={(e) => {
              // Touch fast-path: `click` fires after finger lift (~50-150ms
              // of dead time per tap). Acting on touch pointer-down makes the
              // switch feel instant; the trailing `click` is ignored via the
              // pendingView/active guard below. Mouse + pen + keyboard keep
              // standard click activation. The bar is fixed (no scroll) and
              // non-selectable, so there is no scroll/selection gesture to
              // conflict with, and non-primary buttons are ignored.
              if (e.pointerType !== "touch" || e.button !== 0) return;
              if (active) return;
              setPendingView(tab.id);
              handleNav(tab.id);
            }}
            onClick={() => {
              if (active || pendingView !== null) return;
              setPendingView(tab.id);
              handleNav(tab.id);
            }}
            className={`osler-tabbar-item osler-no-select ${active ? "active" : ""}`}
          >
            {active && (
              <Motion.span
                layoutId="mobile-tab-indicator"
                className="osler-tabbar-indicator"
                transition={MOTION_SPRING.push}
              />
            )}
            <Icon className="size-5" />
            <span>{t(tab.labelKey)}</span>
          </button>
        );
      })}
    </nav>
  );
}
