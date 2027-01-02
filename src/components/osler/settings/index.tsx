"use client";

import * as React from "react";
import { m as Motion } from "framer-motion";
import { Settings as SettingsIcon, Sparkles, AlertTriangle, Keyboard, Languages, Download, Smartphone, FileArchive, Vibrate, ArrowLeft, ChevronRight, Info, Palette, User, Loader2, LifeBuoy, MonitorSmartphone, Layers, ShieldCheck, Bell, LayoutDashboard, Blocks } from "lucide-react";

import { useI18n } from "@/components/osler/i18n-provider";
import { type StringKey } from "@/lib/osler/i18n";
import { cn } from "@/lib/utils";
import { useIsMobile } from "@/hooks/use-mobile";
import { NavigationStack } from "@/components/osler/navigation-stack";
import { haptic } from "@/lib/osler/native";
import { MOTION_TRANSITION } from "@/lib/osler/motion";
import { resilientImport } from "@/lib/osler/dynamic-import";
import { withChunkBoundary } from "@/components/osler/lazy-tools";
import dynamic from "next/dynamic";
import { usePathname, useRouter } from "next/navigation";
import { type AiSettingsTab } from "@/components/osler/settings/ai-hub-section";


/* ─── Section catalog ─────────────────────────────────────────────── */

export type SettingsSection = "plugins" | "account" | "sessions" | "appearance" | "dashboard" | "language" | "ai" | "flashcards" | "shortcuts" | "downloads" | "sync" | "backup" | "native" | "notifications" | "privacy" | "support" | "about" | "danger";

interface SectionMeta {
  id: SettingsSection;
  labelKey: StringKey;
  /** One-line description shown on the mobile section list. */
  descriptionKey: StringKey;
  icon: React.ComponentType<{ className?: string }>;
  /** English keywords for settings search. */
  keywords: string;
}

const SECTIONS: SectionMeta[] = [
  { id: "account",    labelKey: "settings.section.account",   descriptionKey: "settings.section.account.desc",   icon: User,         keywords: "account profile email password auth google sync status export delete logout cloud" },
  { id: "sessions",   labelKey: "settings.section.sessions",  descriptionKey: "settings.section.sessions.desc",  icon: MonitorSmartphone, keywords: "sessions devices sign out logout security active login revoke" },
  { id: "appearance", labelKey: "settings.theme.title", descriptionKey: "settings.section.appearance.desc", icon: Palette, keywords: "theme appearance dark light color palette custom" },
  { id: "dashboard", labelKey: "settings.section.dashboard", descriptionKey: "settings.section.dashboard.desc", icon: LayoutDashboard, keywords: "dashboard cards customize reorder hide show sections home widgets extra due weak exams notes weekly الداشبورد تخصيص كروت ترتيب إخفاء إظهار" },
  { id: "language",  labelKey: "settings.section.language",  descriptionKey: "settings.section.language.desc",   icon: Languages,    keywords: "language arabic english rtl ui direction locale" },
  { id: "ai",        labelKey: "settings.section.ai",        descriptionKey: "settings.section.ai.desc",         icon: Sparkles,     keywords: "ai assistant gemini api key model osce voice google direct tts live provider deepseek openai usage tokens allowance agents mcp connect claude cursor" },
  { id: "plugins",    labelKey: "settings.section.plugins", descriptionKey: "settings.section.plugins.desc", icon: Blocks,       keywords: "plugins anki export addons sources webhooks deck apkg ankiconnect إضافات انكي تصدير" },
  { id: "flashcards", labelKey: "flash.settings.title",       descriptionKey: "flash.settings.subtitle",           icon: Layers,       keywords: "flashcard card typography font size spacing algorithm sm2 scheduler interval align width study" },
  { id: "shortcuts", labelKey: "settings.section.shortcuts", descriptionKey: "settings.section.shortcuts.desc",  icon: Keyboard,     keywords: "keyboard shortcuts hotkeys bindings" },
  { id: "downloads", labelKey: "settings.section.downloads", descriptionKey: "settings.section.downloads.desc",  icon: Download,     keywords: "downloads offline cache storage service worker" },
  { id: "sync",      labelKey: "settings.section.sync",      descriptionKey: "settings.section.sync.desc",       icon: Smartphone,   keywords: "sync peer webrtc devices" },
  { id: "native",    labelKey: "settings.section.native",    descriptionKey: "settings.section.native.desc",     icon: Vibrate,  keywords: "native haptics view transitions wake lock network animations blur frosted" },
  { id: "notifications", labelKey: "settings.section.notifications", descriptionKey: "settings.section.notifications.desc", icon: Bell, keywords: "notifications push alerts reminder review new content exam bell" },
  { id: "privacy",   labelKey: "settings.section.privacy",   descriptionKey: "settings.section.privacy.desc",   icon: ShieldCheck, keywords: "privacy analytics opt out telemetry tracking do not track dnt data collection" },
  { id: "support",   labelKey: "settings.section.support",   descriptionKey: "settings.section.support.desc",    icon: LifeBuoy,     keywords: "support help report problem bug ticket feedback contact admin issue" },
  { id: "backup",    labelKey: "settings.section.backup",    descriptionKey: "settings.section.backup.desc",     icon: FileArchive,  keywords: "backup restore export import file" },
  { id: "about",     labelKey: "settings.section.about",     descriptionKey: "settings.section.about.desc",      icon: Info,         keywords: "about github repo version site name theme plugins config" },
  { id: "danger",    labelKey: "settings.section.danger",    descriptionKey: "settings.section.danger.desc",     icon: AlertTriangle, keywords: "danger reset clear data delete wipe progress" },
];

/** Every section id, derived from the catalog above. The settings route's
 *  deep-link allowlist reads this instead of keeping its own copy, which had
 *  drifted: `?section=sessions` (and flashcards) bounced the user back to
 *  Account. */
export const SETTINGS_SECTION_IDS: readonly SettingsSection[] = SECTIONS.map((s) => s.id);

/** True when `value` names a settings section that actually exists. */
export function isSettingsSection(value: string): value is SettingsSection {
  return (SETTINGS_SECTION_IDS as readonly string[]).includes(value);
}

/**
 * Section ids that used to be their own rail entries and are now tabs
 * inside the AI section. Links, bookmarks, global-search picks and the MCP
 * consent exit still name them, so they resolve to the AI section with the
 * matching tab open instead of bouncing to Account.
 */
export const SETTINGS_SECTION_ALIASES: Record<string, { section: SettingsSection; aiTab: AiSettingsTab }> = {
  aiKeys: { section: "ai", aiTab: "providers" },
  agents: { section: "ai", aiTab: "agents" },
};

/** Resolve a `?section=` value to a section (and AI tab, for the aliases
 *  above), or null when it names nothing that exists. */
export function resolveSettingsSection(
  value: string,
): { section: SettingsSection; aiTab?: AiSettingsTab } | null {
  if (isSettingsSection(value)) return { section: value };
  return SETTINGS_SECTION_ALIASES[value] ?? null;
}


/* Sections are code-split: each settings pane loads its own chunk when the
 * user opens it, keeping the app shell lean. Fallback matches LoadingState. */
const SectionFallback = (
  <div className="py-16 flex items-center justify-center">
    <Loader2 className="size-6 animate-spin text-muted-foreground" />
  </div>
);
const mkSection = (
  loader: () => Promise<{ default: React.ComponentType<Record<string, unknown>> }>,
) => {
  const Component = withChunkBoundary(dynamic(() => resilientImport(loader), { ssr: false, loading: () => SectionFallback }));
  // Expose the chunk loader so hover/focus can warm it before the section
  // opens — opening a warmed section never flashes the loading fallback.
  return Object.assign(Component, {
    preloadSection: () => { void loader().catch(() => {}); },
  });
};

const ThemeSettingsSection = mkSection(() => import("@/components/osler/settings/theme-section").then((m) => ({ default: m.ThemeSettingsSection })));
const DashboardSettingsSection = mkSection(() => import("@/components/osler/settings/dashboard-section").then((m) => ({ default: m.DashboardSettingsSection })));
const LanguageSettingsSection = mkSection(() => import("@/components/osler/settings/language-section").then((m) => ({ default: m.LanguageSettingsSection })));
const AiHubSettingsSection = mkSection(() => import("@/components/osler/settings/ai-hub-section").then((m) => ({ default: m.AiHubSettingsSection })));
const FlashcardsSettingsSection = mkSection(() => import("@/components/osler/settings/flashcards-section").then((m) => ({ default: m.FlashcardsSettingsSection })));
const ShortcutsSettingsSection = mkSection(() => import("@/components/osler/settings/shortcuts-section").then((m) => ({ default: m.ShortcutsSettingsSection })));
const DownloadsSettingsSection = mkSection(() => import("@/components/osler/settings/downloads-section").then((m) => ({ default: m.DownloadsSettingsSection })));
const NativeSettingsSection = mkSection(() => import("@/components/osler/settings/backup-native-section").then((m) => ({ default: m.NativeSettingsSection })));
const NotificationsSettingsSection = mkSection(() => import("@/components/osler/settings/notifications-section").then((m) => ({ default: m.NotificationsSettingsSection })));
const PrivacySettingsSection = mkSection(() => import("@/components/osler/settings/privacy-section").then((m) => ({ default: m.PrivacySettingsSection })));
const BackupSettingsSection = mkSection(() => import("@/components/osler/settings/backup-native-section").then((m) => ({ default: m.BackupSettingsSection })));
const SupportSettingsSection = mkSection(() => import("@/components/osler/settings/support-section").then((m) => ({ default: m.SupportSettingsSection })));
const AboutSettingsSection = mkSection(() => import("@/components/osler/settings/about-section").then((m) => ({ default: m.AboutSettingsSection })));
const DangerZoneSection = mkSection(() => import("@/components/osler/settings/danger-section").then((m) => ({ default: m.DangerZoneSection })));
const AccountSettingsSection = mkSection(() => import("@/components/osler/settings/account-section").then((m) => ({ default: m.AccountSettingsSection })));
const SyncSettingsSection = mkSection(() => import("@/components/osler/sync/sync-settings-section").then((m) => ({ default: m.SyncSettingsSection })));
const SessionsSettingsSection = mkSection(() => import("@/components/osler/settings/sessions-section").then((m) => ({ default: m.SessionsSettingsSection })));
const PluginsSettingsSection = mkSection(() => import("@/components/osler/settings/plugins-section").then((m) => ({ default: m.PluginsSettingsSection })));

/** Warm a section's chunk (no-op for statically bundled sections). */
const SECTION_PRELOAD: Record<SettingsSection, () => void> = {
  account: () => AccountSettingsSection.preloadSection(),
  sessions: () => SessionsSettingsSection.preloadSection(),
  appearance: () => ThemeSettingsSection.preloadSection(),
  dashboard: () => DashboardSettingsSection.preloadSection(),
  language: () => LanguageSettingsSection.preloadSection(),
  ai: () => AiHubSettingsSection.preloadSection(),
  plugins: () => PluginsSettingsSection.preloadSection(),
  flashcards: () => FlashcardsSettingsSection.preloadSection(),
  shortcuts: () => ShortcutsSettingsSection.preloadSection(),
  downloads: () => DownloadsSettingsSection.preloadSection(),
  sync: () => SyncSettingsSection.preloadSection(),
  native: () => NativeSettingsSection.preloadSection(),
  notifications: () => NotificationsSettingsSection.preloadSection(),
  privacy: () => PrivacySettingsSection.preloadSection(),
  support: () => SupportSettingsSection.preloadSection(),
  backup: () => BackupSettingsSection.preloadSection(),
  about: () => AboutSettingsSection.preloadSection(),
  danger: () => DangerZoneSection.preloadSection(),
};

function renderSection(id: SettingsSection, aiTab: AiSettingsTab) {
  switch (id) {
    case "account":   return <AccountSettingsSection />;
    case "sessions":  return <SessionsSettingsSection />;
    case "appearance": return <ThemeSettingsSection />;
    case "dashboard": return <DashboardSettingsSection />;
    case "language":  return <LanguageSettingsSection />;
    case "ai":        return <AiHubSettingsSection initialTab={aiTab} />;
    case "plugins":   return <PluginsSettingsSection />;
    case "flashcards": return <FlashcardsSettingsSection />;
    case "shortcuts": return <ShortcutsSettingsSection />;
    case "downloads": return <DownloadsSettingsSection />;
    case "sync":      return <SyncSettingsSection />;
    case "native":    return <NativeSettingsSection />;
    case "notifications": return <NotificationsSettingsSection />;
    case "privacy":   return <PrivacySettingsSection />;
    case "support":   return <SupportSettingsSection />;
    case "backup":    return <BackupSettingsSection />;
    case "about":     return <AboutSettingsSection />;
    case "danger":    return <DangerZoneSection />;
  }
}

/**
 * Settings — sidebar layout on desktop (md+), stacked pages on mobile.
 *
 * Desktop: a sticky left sidebar lists every section; the right pane shows
 * the active section. A search input at the top filters the sidebar list
 * by label/keywords and jumps to the first match on Enter.
 *
 * Mobile: the home page lists every section as a tappable row (iOS-style).
 * Tapping a row pushes a sub-page with a back button. AnimatePresence
 * slides the sub-page in from the inline-end side for a native push feel.
 */
export function Settings({
  initialSection = null,
  initialAiTab = "voice",
}: {
  initialSection?: SettingsSection | null;
  /** Which AI tab a deep link named; only read when the section is "ai". */
  initialAiTab?: AiSettingsTab;
}) {
  const { t, rtl } = useI18n();
  const router = useRouter();
  const pathname = usePathname();
  const isMobile = useIsMobile();
  // On desktop `section` always holds the visible section. On mobile we
  // also track whether we're on the home list (`mobileHome`) — when true
  // the home list is shown and `section` is the *next* section to open.
  const [section, setSection] = React.useState<SettingsSection>(initialSection ?? "account");
  const [aiTab, setAiTab] = React.useState<AiSettingsTab>(initialAiTab);
  // +1 = new section is below the previous one in SECTIONS order (content
  // slides up-in from below), -1 = above (slides down-in from above).
  const [sectionDirection, setSectionDirection] = React.useState<1 | -1>(1);
  // On mobile, the home list is the landing page (the "main settings page").
  // We always start there unless the caller explicitly requests a non-default
  // section via initialSection.
  //
  // The lazy initializer reads window.innerWidth synchronously (mirroring
  // what useIsMobile() itself now does on first render). Since Settings only
  // mounts when the user navigates to it (view === "settings"), window is
  // always available — no SSR concern. The prevIsMobileRef effect handles
  // form-factor changes (desktop ↔ mobile resize) without touching
  // mobileHome on the initial mount.
  const [mobileHome, setMobileHome] = React.useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    return window.innerWidth < 768 && initialSection === null;
  });

  // Handle form-factor transitions (desktop ↔ mobile resize). We skip the
  // initial mount to avoid clobbering the lazy initializer's value — the
  // stale isMobile=false on the first render would otherwise set
  // mobileHome=false before the real isMobile value arrives.
  const prevIsMobileRef = React.useRef(isMobile);
  React.useEffect(() => {
    if (prevIsMobileRef.current === isMobile) return;
    prevIsMobileRef.current = isMobile;
    if (isMobile) {
      // Transitioned to mobile — show home list unless a specific section
      // was explicitly requested.
      setMobileHome(initialSection === null);
    } else {
      // Transitioned to desktop — reset (desktop doesn't use mobileHome).
      setMobileHome(false);
    }
  }, [isMobile, initialSection]);

  // Sync external `initialSection` changes (e.g. user picked a section from
  // the global search). On mobile this also pushes onto the page stack.
  // Skip the initial mount — useState already handles the correct initial state.
  const prevInitialRef = React.useRef(initialSection);
  const prevInitialAiTabRef = React.useRef(initialAiTab);
  React.useEffect(() => {
    if (prevInitialRef.current === initialSection && prevInitialAiTabRef.current === initialAiTab) return;
    prevInitialRef.current = initialSection;
    prevInitialAiTabRef.current = initialAiTab;
    if (initialSection === null) {
      setSection("account");
      setMobileHome(typeof window !== "undefined" && window.innerWidth < 768);
    } else {
      setSection(initialSection);
      setMobileHome(false);
    }
    setAiTab(initialAiTab);
  }, [initialSection, initialAiTab]);

  const pickSection = (id: SettingsSection) => {
    haptic("selection");
    // Direction-aware transition (Cult UI "Direction Aware Tabs" pattern —
    // see design-library-roadmap.md § "Next-wave candidate additions").
    // Settings' section switcher is a vertical sidebar, not a horizontal
    // tab strip, so "direction" here means down/up through SECTIONS'
    // order rather than left/right — the content pane slides toward
    // wherever the newly picked section sits relative to the current one,
    // which reads as spatial continuity instead of a generic fade.
    const fromIdx = SECTIONS.findIndex((s) => s.id === section);
    const toIdx = SECTIONS.findIndex((s) => s.id === id);
    if (fromIdx !== -1 && toIdx !== -1 && toIdx !== fromIdx) {
      setSectionDirection(toIdx > fromIdx ? 1 : -1);
    }
    setSection(id);
    setMobileHome(false);
    const params = new URLSearchParams(window.location.search);
    params.set("section", id);
    if (id !== "support") { params.delete("thread"); params.delete("ticket"); }
    router.replace(`${pathname}?${params.toString()}`, { scroll: false });
  };

  const goHome = () => {
    haptic("selection");
    setMobileHome(true);
    const params = new URLSearchParams(window.location.search);
    params.delete("section");
    params.delete("thread");
    params.delete("ticket");
    const qs = params.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  };

  // The iOS NavigationController-style back swipe, parallax, and stacked
  // page animations are handled by the reusable NavigationStack component.

  // ── Mobile: iOS NavigationController-style stacked pages ──────────
  // The home list is always rendered underneath. Subpages slide in from
  // the inline-end side and can be dragged back to reveal the home list
  // with a parallax effect — exactly like iOS Settings / Mail / Messages.
  // The animation logic lives in the reusable NavigationStack component.
  if (isMobile) {
    const activeMeta = SECTIONS.find((s) => s.id === section);
    return (
      // WEBKIT-FLEX-HEIGHT FIX: flex sizing (not `h-full`) — same pattern as
      // the other NavigationStack surfaces.
      <div className="flex-1 min-h-0 w-full flex flex-col">
        {/* Page stack — NavigationStack handles the home-underneath +
            subpage-overlay layout, drag-to-go-back, and parallax. */}
        <NavigationStack
          className="flex-1 min-h-0"
          homeClassName="osler-page osler-settings-scroll"
          subpageClassName="osler-page osler-settings-scroll"
          rtl={rtl}
          home={
            <div className="max-w-2xl mx-auto px-4 pt-3 pb-[calc(min(env(safe-area-inset-bottom,0px),2.5rem)+4.75rem)]">
              {/* Visible title, like every other student surface on the
                  phone: the mobile top bar carries only logo + search, so
                  an sr-only h1 left Settings as the one screen with no
                  name on it and a 10px uppercase line as its loudest text. */}
              <h1 className="px-1 text-xl font-bold tracking-tight">{t("settings.title")}</h1>
              <p className="px-1 pb-3 pt-0.5 text-sm text-muted-foreground">
                {t("settings.mobileHomeSubtitle")}
              </p>
              <div className="rounded-xl border border-border overflow-hidden bg-card">
                {SECTIONS.map((s, idx) => {
                  const I = s.icon;
                  return (
                    <button
                      key={s.id}
                      onClick={() => pickSection(s.id)}
                      onTouchStart={() => SECTION_PRELOAD[s.id]()}
                      onFocus={() => SECTION_PRELOAD[s.id]()}
                      className={cn(
                        "w-full text-start px-4 py-3 flex items-center gap-3 hover:bg-muted/60 transition-colors",
                        idx > 0 && "border-t border-border",
                      )}
                    >
                      <span className="size-8 rounded-md bg-primary/10 text-primary flex items-center justify-center shrink-0">
                        <I className="size-4" />
                      </span>
                      <span className="flex-1 min-w-0">
                        <span className="block text-sm font-medium truncate">{t(s.labelKey)}</span>
                        <span className="block text-2xs leading-snug text-muted-foreground line-clamp-2">{t(s.descriptionKey)}</span>
                      </span>
                      <ChevronRight className={cn("size-4 text-muted-foreground shrink-0", rtl && "rtl-flip-x")} />
                    </button>
                  );
                })}
              </div>
            </div>
          }
          subpage={
            mobileHome ? null : (
              <div className="px-4 pt-4 pb-[calc(min(env(safe-area-inset-bottom,0px),2.5rem)+4.75rem)]">
                {/* Section header with back button */}
                <div className="flex items-center gap-2 mb-4">
                  <button
                    onClick={goHome}
                    className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground transition-colors osler-touch-target -ms-1 ps-1"
                    aria-label={t("settings.backToList")}
                  >
                    <ArrowLeft className={cn("size-4", rtl && "rtl-flip-x")} />
                    <span>{t("settings.backToList")}</span>
                  </button>
                </div>
                <h1 className="text-xl md:text-2xl font-bold tracking-tight flex items-center gap-2 mb-4">
                  {(() => {
                    const I = activeMeta?.icon ?? SettingsIcon;
                    return <I className="size-5 text-primary" />;
                  })()}
                  {activeMeta ? t(activeMeta.labelKey) : t("settings.title")}
                </h1>
                {renderSection(section, aiTab)}
              </div>
            )
          }
          onBack={goHome}
        />
      </div>
    );
  }

  // ── Desktop: sidebar + content pane ────────────────────────────────
  return (
    // WEBKIT-FLEX-HEIGHT FIX: `flex-1 min-h-0` instead of `h-full` — this root
    // is a direct child of the `overflow: visible` `.osler-vt-content`, which
    // is INDEFINITE for resolving a child's percentage height per CSS Flexbox
    // 9.9.4, so `h-full` collapses to 0 on Safari <= 17.x. `flex-basis: 0%`
    // beats `height: 100%` for a flex item, so the two cannot disagree.
    <div className="flex-1 min-h-0 overflow-y-auto osler-scroll">
      <div className="max-w-5xl mx-auto px-4 md:px-5 lg:px-6 py-4 md:py-5 lg:py-6">
        <Motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={MOTION_TRANSITION.slow}
        >
          <div className="osler-page-header--inline">
            <div className="size-10 rounded-xl bg-primary/15 border border-primary/30 flex items-center justify-center shrink-0">
              <SettingsIcon className="size-5 text-primary" />
            </div>
            <div>
              <h1 className="osler-page-header__title">{t("settings.title")}</h1>
              <p className="osler-page-header__subtitle">{t("settings.subtitle")}</p>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-[220px_1fr] lg:grid-cols-[260px_1fr] gap-6">
            {/* Sidebar */}
            <aside className="md:sticky md:top-6 md:self-start">
              <div className="text-2xs uppercase tracking-wider text-muted-foreground px-2 mb-1.5">
                {t("settings.sidebarTitle")}
              </div>
              <nav className="space-y-0.5">
                {SECTIONS.map((s) => {
                    const I = s.icon;
                    const active = section === s.id;
                    return (
                      <button
                        key={s.id}
                        onClick={() => pickSection(s.id)}
                        onMouseEnter={() => SECTION_PRELOAD[s.id]()}
                        onFocus={() => SECTION_PRELOAD[s.id]()}
                        aria-current={active ? "true" : undefined}
                        title={t(s.labelKey)}
                        className={cn(
                          "relative w-full text-start min-h-9 py-1.5 px-3 rounded-md text-sm font-medium flex items-center gap-2 transition-colors osler-touch-target",
                          active
                            ? "text-primary-bright bg-primary/10"
                            : "text-muted-foreground hover:text-foreground hover:bg-muted/60",
                        )}
                      >
                        <I className="size-4 shrink-0" />
                        {/* Wrap, never truncate: at the 220px md sidebar the
                            voice label clipped mid-word, and in Arabic the
                            ellipsis landed inside the Latin "Google". */}
                        <span className="min-w-0 leading-snug">{t(s.labelKey)}</span>
                        </button>
                      );
                    })}
              </nav>
            </aside>

            {/* Content pane — keyed Motion.div with a direction-aware
                enter slide only; no exit animation (mode="wait" blanked the
                pane between section switches). */}
            <div className="min-w-0">
              <Motion.div
                key={section}
                custom={sectionDirection}
                variants={{
                  enter: (dir: 1 | -1) => ({ opacity: 0, y: 10 * dir }),
                  center: { opacity: 1, y: 0 },
                }}
                initial="enter"
                animate="center"
                transition={MOTION_TRANSITION.quick}
              >
                {renderSection(section, aiTab)}
              </Motion.div>
            </div>
          </div>
        </Motion.div>
      </div>
    </div>
  );
}

