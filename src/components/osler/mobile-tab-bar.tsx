"use client";

import * as React from "react";
import { m as Motion, useReducedMotion } from "framer-motion";
import {
  House,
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
import { useViewAvailable } from "./engine-gate";
import { usePinnedBottomBar } from "@/hooks/use-pinned-bottom-bar";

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
  /* `strokeWidth` is part of the contract because the selected state is
   * weight as well as tint: a tint alone fails for anyone who cannot separate
   * the two hues. An icon component that accepts the prop and drops it would
   * compile and render the old weight, so ProfileIcon passes it through. */
  icon: React.ComponentType<{ className?: string; strokeWidth?: number }>;
  isActive?: (view: OslerView) => boolean;
}

const TABS: TabItem[] = [
  { id: "dashboard", labelKey: "nav.dashboard", icon: House },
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

function ProfileIcon({ className, strokeWidth }: { className?: string; strokeWidth?: number }) {
  return (
    <span className="relative inline-flex items-center justify-center">
      <UserIcon className={className} strokeWidth={strokeWidth} />
      <Cog className={cn("absolute -bottom-0.5 size-2.5 text-muted-foreground", "-end-0.5")} />
    </span>
  );
}

export function MobileTabBar({ view: propView, onViewChange }: MobileTabBarProps) {
  const immersive = useImmersiveMode();
  const { t } = useI18n();
  const currentView = useCurrentView();
  const { navigate, prefetch } = useOslerRouter();
  // The QBank hub is a product surface an instance can switch off (quiz, bank,
  // written and exams all disabled). A tab that opens a closed hub is worse
  // than no tab.
  const qbankAvailable = useViewAvailable("qbank");
  // This bar owns the bottom edge while it is showing, so floating surfaces
  // (toasts, the shortcut hint, pills) rest above it instead of on it. The ref
  // rides the animated element, so the hook measures its layout height, not the
  // collapsed scale.
  const barRef = React.useRef<HTMLElement | null>(null);
  usePinnedBottomBar(barRef);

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
  // Springs, not a CSS transition: apple-design §3 says anything that can be
  // reversed mid-flight must animate from its current on-screen value, and a
  // CSS transition restarts from the target. A scroll reversal during the
  // contraction is exactly that case. §4's default: critically damped, no
  // overshoot (a scroll has no throw momentum to justify bounce).
  const reduceMotion = useReducedMotion();
  React.useEffect(() => {
    let last = 0;
    // The scroller also owns the scroll-edge fade: content is masked out as it
    // passes under the capsule, and only while there IS content under it — at
    // the bottom of the page the mask comes off so the last row is never dimmed
    // for nothing. A mask on the scroller, not a gradient element on top of it:
    // an overlay would sit above the content and eat taps (apple-design §12,
    // "scroll edge effects, not hard dividers").
    const syncFade = (el: HTMLElement) => {
      const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 12;
      el.classList.toggle("osler-page--fade-bottom", !atBottom);
      // The phone header floats over the page, so content passing beneath it
      // fades at the top edge too — but only once something is under it.
      el.classList.toggle("osler-page--fade-top", el.scrollTop > 4);
    };
    const onScroll = (e: Event) => {
      const el = e.target;
      if (!(el instanceof Element) || !el.classList.contains("osler-page")) return;
      const scroller = el as HTMLElement;
      const top = scroller.scrollTop;
      const delta = top - last;
      last = top;
      if (top < 24) setCollapsed(false);
      else if (delta > 6) setCollapsed(true);
      else if (delta < -6) setCollapsed(false);
      syncFade(scroller);
    };
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    // Apply the fade once on mount for a page that is already scrolled.
    const initial = document.querySelector<HTMLElement>(".osler-page");
    if (initial) syncFade(initial);
    return () => {
      document.removeEventListener("scroll", onScroll, true);
      const page = document.querySelector(".osler-page");
      page?.classList.remove("osler-page--fade-bottom");
      page?.classList.remove("osler-page--fade-top");
    };
  }, []);

  return (
    <Motion.nav
      ref={barRef}
      animate={reduceMotion ? { scale: 1, y: 0 } : { scale: collapsed ? 0.94 : 1, y: collapsed ? 2 : 0 }}
      transition={{ type: "spring", bounce: 0, duration: 0.35 }}
      style={{ transformOrigin: "50% 100%" }}
      className={cn(
        "osler-vt-tabbar osler-tabbar osler-tap-none md:hidden fixed inset-x-0 bottom-0 z-50 flex",
        immersive && "hidden"
      )}
      // Navigation, not tabs: these change the route, there is no tabpanel,
      // no aria-controls and no arrow-key model, so tab semantics told screen
      // readers to press arrow keys that do nothing.
      aria-label={t("nav.primary")}
    >
      {TABS.filter((tab) => (tab.id === "qbank" ? qbankAvailable : true)).map((tab) => {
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
            {/* Selection lives INSIDE the capsule: a rounded rect behind the
             * item's content, not a mark on the bar's top edge. `layoutId`
             * keeps it a single element that slides between tabs, and a spring
             * means a mid-flight tap redirects it rather than restarting. The
             * content sits on its own layer above it. */}
            {active && (
              <Motion.span
                layoutId="mobile-tab-indicator"
                className="osler-tabbar-pill"
                transition={MOTION_SPRING.push}
                aria-hidden="true"
              />
            )}
            <span className="osler-tabbar-item-content">
              <Icon className="size-5" strokeWidth={active ? 2.4 : 1.8} />
              {/* Icon-only on phones, but the name stays in the accessibility
               * tree: `aria-label` on the button carries it, and this span is
               * the fallback for anything that reads text content instead.
               * Hiding the label is a visual decision; removing the name would
               * make the bar unusable with a screen reader. */}
              <span className="sr-only">{t(tab.labelKey)}</span>
            </span>
          </button>
        );
      })}
    </Motion.nav>
  );
}
