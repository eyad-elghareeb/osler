"use client";

/**
 * Admin settings context — persists admin-specific UI/UX preferences.
 *
 * Theme and language changes are delegated to the main app providers
 * (OslerThemeProvider / OslerI18nProvider) so the admin and main app
 * always share a single source of truth for <html> class/attr state.
 *
 * Settings exposed:
 *  - reducedMotion: boolean — disables framer-motion transitions
 *  - defaultLanding: which admin page to land on after sign-in
 *  - pageSize: how many rows to show in tables (10/25/50)
 *  - autoSaveDrafts: boolean — auto-save content drafts every N seconds
 *  - autoLoadSections: optional boolean — deferred admin data gates
 *    (OptInBlock) auto-open and fetch on arrival when true; absent means
 *    "not chosen yet" (a paid instance then auto-loads by default, a free
 *    one waits for a click — see opt-in-policy.ts) and false restores the
 *    per-page click-to-load bar on any plan.
 *    A one-off "Load data" click never writes this — it opens the route
 *    for the current browser session via sessionStorage (opt-in-data.ts)
 *  - showAdvancedFields: boolean — show "advanced" metadata in editors
 *  - sidebarCollapsed: boolean — collapse the desktop sidebar
 *  - recentItems / pinnedItems: editor shortcuts for the studio rail
 */

import * as React from "react";
import { readLocal, writeLocal } from "@/lib/osler/local";
import { useOslerTheme } from "@/components/osler/theme-provider";
import { useI18n } from "@/components/osler/i18n-provider";
import { setAnimationsEnabled } from "@/lib/osler/motion";
import { haptic } from "@/lib/osler/native";
import { toast } from "@/hooks/use-toast";

export type AdminLanding = "dashboard" | "content" | "review" | "audit";

/** One entry in the studio's Recent / Pinned lists. `rawKey` is set for
 *  raw R2 edits (no backing content_object); otherwise `id` opens `?id=`.
 *  `folder` is the studio folder holding the file ("qbank/cardio/acs") —
 *  the rail's "show in folder" button navigates there. Older entries lack it
 *  and gain it on their next open. */
export interface AdminRecentItem {
  id: string;
  title: string;
  type: string;
  at: number;
  rawKey?: string | null;
  folder?: string | null;
}

export interface AdminSettings {
  reducedMotion: boolean;
  defaultLanding: AdminLanding;
  pageSize: number;
  autoSaveDrafts: boolean;
  /** Tri-state by omission: undefined = never chosen, true = deferred
   *  sections fetch on open, false = the admin deliberately restored the
   *  click-to-load bar. A one-off "Load data" click never promotes it —
   *  that path is session-scoped per route (see opt-in-data.tsx). */
  autoLoadSections?: boolean;
  showAdvancedFields: boolean;
  sidebarCollapsed: boolean;
  /** Last-opened editor items (most recent first, capped). */
  recentItems: AdminRecentItem[];
  /** User-pinned editor items for one-click reopen. */
  pinnedItems: AdminRecentItem[];
  /** User-pinned studio folders (e.g. "qbank/cardiology") for quick access. */
  pinnedFolders: string[];
  /** Two-column question grid on very wide screens (structured editors). */
  twoColumnEditor: boolean;
}

const DEFAULT_SETTINGS: AdminSettings = {
  reducedMotion: false,
  defaultLanding: "dashboard",
  pageSize: 25,
  autoSaveDrafts: true,
  showAdvancedFields: false,
  sidebarCollapsed: false,
  recentItems: [],
  pinnedItems: [],
  pinnedFolders: [],
  twoColumnEditor: true,
};

const STORAGE_KEY = "osler-admin-settings-v1";
// One-time migration flag: the old default landing was "content", and any
// persisted copy (e.g. saved implicitly by a sidebar toggle) would otherwise
// pin old devices to content forever. Run the migration once per browser so
// a deliberate future "content" pick is never disturbed.
const LANDING_MIGRATION_KEY = "osler-admin-landing-migrated-v2";

function loadSettings(): AdminSettings {
  if (typeof window === "undefined") return DEFAULT_SETTINGS;
  const raw = readLocal(STORAGE_KEY);
  if (!raw) return DEFAULT_SETTINGS;
  try {
    const parsed = JSON.parse(raw);
    // Migrate: remove deprecated language/theme keys from old persisted data
    const { language: _, theme: __, ...rest } = parsed;
    void _;
    void __;
    if (
      rest.defaultLanding === "content" &&
      readLocal(LANDING_MIGRATION_KEY) !== "1"
    ) {
      delete rest.defaultLanding;
      writeLocal(LANDING_MIGRATION_KEY, "1");
    }
    return { ...DEFAULT_SETTINGS, ...rest };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function saveSettings(s: AdminSettings) {
  writeLocal(STORAGE_KEY, JSON.stringify(s));
}

interface AdminSettingsContextValue {
  settings: AdminSettings;
  /** False until the persisted settings have been read from storage; the
   *  boot value is the built-in default, so a decision that depends on a
   *  stored choice (the paid-instance auto-load default) must wait for it. */
  hydrated: boolean;
  /** Read-only: current UI language (delegated to main i18n provider). */
  language: "en" | "ar";
  /** Read-only: current theme (delegated to main theme provider). */
  theme: "dark" | "light";
  /** Switch the admin UI language — delegates to OslerI18nProvider. */
  setLanguage: (lang: "en" | "ar") => void;
  /** Toggle dark/light — delegates to OslerThemeProvider. */
  toggleTheme: () => void;
  /** Persist one preference. Pass `label` to confirm the change with a toast.
   *  Pass `silent` for background bookkeeping (recent-items tracking) that
   *  must neither buzz nor toast on every editor open. */
  update: <K extends keyof AdminSettings>(key: K, value: AdminSettings[K], label?: string, opts?: { silent?: boolean }) => void;
  reset: () => void;
}

const AdminSettingsContext = React.createContext<AdminSettingsContextValue | null>(null);

export function AdminSettingsProvider({ children }: { children: React.ReactNode }) {
  const [settings, setSettings] = React.useState<AdminSettings>(DEFAULT_SETTINGS);
  const [hydrated, setHydrated] = React.useState(false);
  const { isDark, toggleTheme: mainToggleTheme } = useOslerTheme();
  const { lang, setLang, t } = useI18n();

  // Hydrate from localStorage on mount.
  React.useEffect(() => {
    setSettings(loadSettings());
    setHydrated(true);
  }, []);

  // Apply reduced motion through the shared flag. Framer-motion reads
  // `data-animations="off"` through <MotionConfig>, and globals.css flattens
  // CSS transitions under the same attribute — so one setting reaches both.
  React.useEffect(() => {
    if (!hydrated) return;
    setAnimationsEnabled(!settings.reducedMotion);
  }, [settings.reducedMotion, hydrated]);

  // Behavior toggles used to persist with no feedback at all, so a change
  // that looked inert (or a mistap) left no trace. Callers that have a
  // human label for the field pass one and the change is confirmed; the
  // sidebar-collapse caller passes none because it is self-evident.
  const update = React.useCallback(
    <K extends keyof AdminSettings>(key: K, value: AdminSettings[K], label?: string, opts?: { silent?: boolean }) => {
      setSettings((prev) => {
        const next = { ...prev, [key]: value };
        saveSettings(next);
        return next;
      });
      if (opts?.silent) return;
      haptic("light");
      if (label) toast({ title: t("admin.settings.savedToast", { name: label }) });
    },
    [t],
  );

  const setLanguage = React.useCallback(
    (next: "en" | "ar") => {
      setLang(next);
    },
    [setLang],
  );

  const reset = React.useCallback(() => {
    setSettings(DEFAULT_SETTINGS);
    saveSettings(DEFAULT_SETTINGS);
  }, []);

  const value = React.useMemo(
    () => ({
      settings,
      hydrated,
      language: lang,
      theme: (isDark ? "dark" : "light") as "dark" | "light",
      setLanguage,
      toggleTheme: mainToggleTheme,
      update,
      reset,
    }),
    [settings, hydrated, lang, isDark, setLanguage, mainToggleTheme, update, reset],
  );

  return (
    <AdminSettingsContext.Provider value={value}>
      {children}
    </AdminSettingsContext.Provider>
  );
}

export function useAdminSettings() {
  const ctx = React.useContext(AdminSettingsContext);
  if (!ctx) {
    // Fallback for components rendered outside the provider.
    return {
      settings: DEFAULT_SETTINGS,
      hydrated: true,
      language: "en" as const,
      theme: "dark" as const,
      setLanguage: () => {},
      toggleTheme: () => {},
      update: () => {},
      reset: () => {},
    };
  }
  return ctx;
}
