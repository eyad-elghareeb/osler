"use client";

import { isAdminRole, isStaffRole } from "@/lib/osler/roles";
import * as React from "react";
import Link from "next/link";
import { OslerMark } from "@/components/osler/osler-mark";
import { usePathname, useRouter } from "next/navigation";
import { m as Motion } from "framer-motion";
import { Activity, BarChart3, ChevronDown, ChevronRight, ClipboardList, CreditCard, FileBadge, FileDown, FileText, GitBranch, GraduationCap, Home, KeyRound, LayoutDashboard, LifeBuoy, LogOut, Mail, Megaphone, Moon, ScrollText, Search, Settings as SettingsIcon, Share2, Sun, Users } from "lucide-react";
import { AdminAccessDenied } from "./admin-route-guard";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useI18n } from "@/components/osler/i18n-provider";
import { readCloudSession, clearCloudSession } from "@/lib/osler/cloud";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import { LoadingState } from "@/components/osler/ui-primitives";
import { LoginScreen } from "@/components/osler/login-screen";
import { AdminProvider } from "@/components/osler/admin/admin-context";
import { LightboxProvider } from "@/components/osler/lightbox-provider";
import { MOTION_DURATION, MOTION_EASE, MOTION_SPRING } from "@/lib/osler/motion";
import {
  AdminSettingsProvider,
  useAdminSettings,
} from "@/components/osler/admin/admin-settings-context";
import { adminApi, type AdminIdentity } from "@/components/osler/admin/admin-api";
import { isEngineEnabled } from "@/lib/osler/config";
import { AdminCommandPalette } from "@/components/osler/admin/admin-command-palette";
import { describeBinding } from "@/lib/osler/shortcuts";
import { useShortcutBindings } from "@/hooks/use-shortcuts";
import { useWindowControlsOverlay } from "@/hooks/use-native";

interface AdminShellProps {
  children: React.ReactNode;
}

// ── Nav item definition ────────────────────────────────────────────────────

interface NavItemDef {
  href: string;
  icon: React.ElementType;
  labelKey: string;
  superAdminOnly?: boolean;
  badge?: number;
  /**
   * Semantic weight of the badge. Two nav items can both show a count, so
   * they must not read the same: review-pending is work blocked on a human
   * (warning), open tickets is inbound support load (info).
   */
  badgeTone?: "warning" | "info";
}

// ── Main shell ─────────────────────────────────────────────────────────────

/** What a nav entry needs. `instance` is the full-admin group; `content` is
 *  every staff role. The two names match the capabilities the Worker returns. */
type NavGate = "content" | "instance";
type NavGroup = "work" | "system";

interface AdminNavEntry {
  href: string;
  icon: typeof LayoutDashboard;
  labelKey: string;
  gate: NavGate;
  group: NavGroup;
  /** Hidden entirely when this engine is off in the instance config. */
  engine?: "exam";
}

/** Every admin surface, in the order the sidebar draws them. Adding a section
 *  is one entry here, not another conditional spread in the component. */
const ADMIN_NAV: AdminNavEntry[] = [
  { href: "/admin/dashboard", icon: LayoutDashboard, labelKey: "admin.nav.dashboard", gate: "instance", group: "work" },
  { href: "/admin/content", icon: FileText, labelKey: "admin.nav.content", gate: "content", group: "work" },
  // Export and the card studio read the content library and write a file into
  // the admin's own browser, so they need no publishing rights.
  { href: "/admin/export", icon: FileDown, labelKey: "admin.nav.export", gate: "content", group: "work" },
  { href: "/admin/cards", icon: Share2, labelKey: "admin.nav.cards", gate: "content", group: "work" },
  { href: "/admin/review", icon: ClipboardList, labelKey: "admin.nav.review", gate: "instance", group: "work" },
  // Exams are admin-only in the worker, and a plugin: engines.exam hides it.
  { href: "/admin/exams", icon: FileBadge, labelKey: "admin.nav.exams", gate: "instance", group: "work", engine: "exam" },
  { href: "/admin/tickets", icon: LifeBuoy, labelKey: "admin.nav.tickets", gate: "instance", group: "work" },
  { href: "/admin/pipeline", icon: GitBranch, labelKey: "admin.nav.pipeline", gate: "instance", group: "work" },
  { href: "/admin/access", icon: KeyRound, labelKey: "admin.nav.access", gate: "instance", group: "work" },
  // A grant is a money path; the Worker refuses it to a content_admin.
  { href: "/admin/billing", icon: CreditCard, labelKey: "admin.nav.billing", gate: "instance", group: "work" },
  { href: "/admin/notifications", icon: Megaphone, labelKey: "admin.nav.notifications", gate: "instance", group: "work" },
  { href: "/admin/health", icon: Activity, labelKey: "admin.nav.health", gate: "instance", group: "work" },
  { href: "/admin/users", icon: Users, labelKey: "admin.nav.users", gate: "instance", group: "system" },
  { href: "/admin/curriculum", icon: GraduationCap, labelKey: "admin.curriculum.title", gate: "instance", group: "system" },
  { href: "/admin/analytics", icon: BarChart3, labelKey: "admin.nav.analytics", gate: "instance", group: "system" },
  { href: "/admin/audit", icon: ScrollText, labelKey: "admin.nav.audit", gate: "instance", group: "system" },
  { href: "/admin/email", icon: Mail, labelKey: "admin.nav.email", gate: "instance", group: "system" },
  { href: "/admin/settings", icon: SettingsIcon, labelKey: "admin.settings.title", gate: "content", group: "system" },
];

export function AdminShell({ children }: AdminShellProps) {
  // The shell wraps everything in the AdminSettingsProvider so that all
  // descendants (sidebar, header, pages) can read & update admin settings.
  return (
    <AdminSettingsProvider>
      <AdminShellInner>{children}</AdminShellInner>
    </AdminSettingsProvider>
  );
}

function AdminShellInner({ children }: AdminShellProps) {
  const { t, rtl } = useI18n();
  const bindings = useShortcutBindings();
  const router = useRouter();
  const pathname = usePathname();
  const { settings, update, theme, toggleTheme } = useAdminSettings();
  // Publishes html[data-wco] + the overlay geometry for the top bar's WCO
  // CSS below — the main AppShell runs the same subscriber for /app routes.
  useWindowControlsOverlay();

  const [identity, setIdentity] = React.useState<AdminIdentity | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [pendingCount, setPendingCount] = React.useState(0);
  const [openTicketCount, setOpenTicketCount] = React.useState(0);
  const [mobileNavOpen, setMobileNavOpen] = React.useState(false);
  const [paletteOpen, setPaletteOpen] = React.useState(false);

  // Load (or reload) the admin identity from the saved cloud session. Sets
  // the identity whenever /v1/admin/me succeeds — even for roles without
  // access, so those users reach the access-denied screen (with sign-out)
  // instead of looping on the login form.
  const refreshIdentity = React.useCallback(async () => {
    const session = readCloudSession();
    if (!session) {
      setIdentity(null);
      return;
    }
    try {
      setIdentity(await adminApi.me());
    } catch (err) {
      // Dev preview fallback when the cloud API is completely unreachable
      // (network error, server not started, etc.) — not for auth failures.
      if (process.env.NODE_ENV !== "production" && err instanceof TypeError) {
        setIdentity({
          user: {
            id: "dev-admin",
            username: "admin",
            displayName: "Admin",
            role: "admin",
            email: "admin@local.test",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
          capabilities: {
            manageUsers: true,
            manageContent: true,
            approveContent: true,
            publishDirect: true,
            viewStats: true,
            viewAudit: true,
            manageSessions: true,
          },
        });
      } else {
        setIdentity(null);
      }
    }
  }, []);

  // Try to restore session on mount.
  // In dev mode (NODE_ENV !== production), if no cloud session and no cloud
  // backend is configured, we fall back to a mock admin identity so the
  // revamped admin UI can be previewed without a Cloudflare Workers backend.
  React.useEffect(() => {
    let cancelled = false;
    void refreshIdentity().finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [refreshIdentity]);

  // The full site login page (password + Turnstile + Google + forgot/reset)
  // with guest entry hidden — guests have no role to check. Google
  // round-trips through /login?next=<this admin page> and lands back here.
  const handleAdminLogin = React.useCallback(() => {
    void refreshIdentity();
  }, [refreshIdentity]);

  const googleReturnTo =
    typeof window === "undefined"
      ? undefined
      : `${window.location.origin}/login?next=${encodeURIComponent(pathname ?? "/admin")}`;

  // Fetch pending count for the Review nav badge. Gated on the super-admin
  // role rather than the approveContent capability: the nav item that renders
  // this badge is admin-only, so a content admin was paying for a request
  // whose result was never displayed.
  // Badge counts. Re-fetched on navigation as well as on identity, because
  // the counts only ever came from [identity]: approve three items in the
  // Review queue and the badge still read 3 until a full page reload. The
  // routes that can change a count are the ones the user is already on, so
  // keying on the pathname keeps the badge honest without polling.
  //
  // Skipped on the OAuth consent route, which renders bare (no nav chrome, so
  // no badges) and returns after these hooks have run - the two requests
  // there were issued and their results never displayed.
  const isConsentRoute = pathname.includes("/mcp-authorize");
  React.useEffect(() => {
    if (!isAdminRole(identity?.user.role) || isConsentRoute) return;
    let cancelled = false;
    adminApi
      .pendingQueue()
      .then((r) => { if (!cancelled) setPendingCount(r.items.length); })
      .catch(() => {});
    adminApi
      .tickets(1, "open")
      .then((r) => { if (!cancelled) setOpenTicketCount(r.openCount); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [identity, pathname, isConsentRoute]);

  const signOut = React.useCallback(() => {
    haptic("light");
    clearCloudSession();
    setIdentity(null);
  }, []);

  const handleThemeToggle = React.useCallback(() => {
    haptic("selection");
    toggleTheme();
  }, [toggleTheme]);

  const toggleSidebar = React.useCallback(() => {
    update("sidebarCollapsed", !settings.sidebarCollapsed);
  }, [settings.sidebarCollapsed, update]);

  const isAdmin = isAdminRole(identity?.user.role);
  const canAccess = isStaffRole(identity?.user.role);
  // Content admin is the staff role that is not the full admin. Derived, so a
  // third staff tier would join it without editing this line.
  const isCAdmin = canAccess && !isAdmin;

  // Global admin search — Ctrl/⌘K jumps to any section or user. The
  // studio's own Ctrl+K (ContentSearchModal) keeps working inside Content;
  // this one is shell-level so Tickets/Users/Audit are reachable from
  // anywhere. Skipped on the bare OAuth consent route.
  const isAuthorizeRoute = (pathname ?? "").replace(/\/$/, "") === "/admin/mcp-authorize";
  React.useEffect(() => {
    if (isAuthorizeRoute) return;
    const cb = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && (e.key === "k" || e.key === "K")) {
        const target = e.target as HTMLElement | null;
        if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
        e.preventDefault();
        haptic("selection");
        setPaletteOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", cb);
    return () => window.removeEventListener("keydown", cb);
  }, [isAuthorizeRoute]);

  // ── Render: loading
  if (loading) {
    return (
      <div className="flex h-screen supports-[height:100dvh]:h-[100dvh] items-center justify-center bg-background">
        <LoadingState />
      </div>
    );
  }

  // ── Render: not logged in — the full site login page (password +
  // Turnstile + Google + forgot/reset), so admin sign-in never drifts from
  // the main auth flow again.
  if (!identity) {
    return (
      <LoginScreen hideGuest googleReturnTo={googleReturnTo} onLogin={handleAdminLogin} />
    );
  }

  // ── Render: logged in but wrong role
  if (!canAccess) {
    return <AdminAccessDenied onSignOut={signOut} />;
  }

  // ── Render: OAuth consent goes bare (no nav chrome)
  if (canAccess && isAuthorizeRoute) {
    return (
      <AdminProvider identity={identity}>
        <div className="min-h-dvh bg-background safe-pt safe-pb">{children}</div>
      </AdminProvider>
    );
  }

  // ── Nav items
  //
  // One table, one gate per item, and no role comparison: `instance` means a
  // surface the Worker reserves for the full admin (users, audit, billing,
  // exams...), `content` means the staff-wide content surfaces. The capability
  // comes from /v1/admin/me, so the nav cannot disagree with what the routes
  // will actually allow.
  const caps = identity.capabilities;
  const instanceAdmin = caps.manageInstance ?? caps.manageUsers;
  const gateOpen = (gate: NavGate) => (gate === "instance" ? instanceAdmin : caps.manageContent);

  // The two entries that carry a count. Kept out of the table because the
  // counts are state, and the table is constant.
  const BADGES: Record<string, { count: number; tone: "warning" | "info" }> = {
    "/admin/review": { count: pendingCount, tone: "warning" },
    "/admin/tickets": { count: openTicketCount, tone: "info" },
  };

  const navFrom = (group: NavGroup): NavItemDef[] =>
    ADMIN_NAV.filter((item) => item.group === group && gateOpen(item.gate) && (!item.engine || isEngineEnabled(item.engine)))
      .map(({ href, icon, labelKey }) => {
        const badge = BADGES[href];
        return badge ? { href, icon, labelKey, badge: badge.count, badgeTone: badge.tone } : { href, icon, labelKey };
      });

  const workItems: NavItemDef[] = navFrom("work");
  const systemItems: NavItemDef[] = navFrom("system");

  const sidebarCollapsed = settings.sidebarCollapsed;
  // Wayfinding in the top bar: the section you are in, derived from the same
  // nav definitions that drive the sidebar — no duplicate label table, no new
  // i18n keys. Longest href wins so nested routes keep the right parent.
  const currentSection = [...workItems, ...systemItems]
    .filter((item) => pathname === item.href || pathname.startsWith(`${item.href}/`))
    .sort((a, b) => b.href.length - a.href.length)[0];

  // ── Render: full shell
  return (
    <div
      className={cn(
        "admin-shell osler-shell-height h-screen supports-[height:100dvh]:h-[100dvh] flex flex-col bg-background overflow-hidden",
        rtl && "rtl",
      )}
    >
      {/* Top bar — opaque like the main AppShell header. The previous
          translucent + backdrop-blur recipe forced a full-screen blur pass
          on every scroll frame (the dominant GPU cost on budget hardware),
          which read as scroll jank across admin pages. Under the Window
          Controls Overlay the top inset collapses to 0: Chromium ALIASES
          the overlay strip into env(safe-area-inset-top), and absorbing it
          here again would double-count. The caption strip overlays the
          bar's top-right corner, so .osler-wco-bar makes the strip
          draggable and .osler-titlebar-safe-x reserves the controls
          column (JS-measured, env fallback). */}
      <header className="osler-wco-bar z-40 shrink-0 h-[calc(3.5rem+var(--osler-top-inset,0px))] border-b border-border bg-background osler-titlebar-pt">
        {/* Single carrier of .osler-titlebar-safe-x: its !important
            padding-inline-end REPLACES this row's own inline-end padding
            (ps/pe split below), reserving the controls column exactly
            once — on the header it would stack with the row's own padding. */}
        <div className="osler-titlebar-safe-x h-full w-full ps-3 sm:ps-4 pe-3 sm:pe-4 flex items-center gap-2 sm:gap-3">
          {/* Logo doubles as the sidebar toggle — desktop: collapse/expand;
              mobile: open slide-in sheet. The Dashboard nav item remains the
              route home, so no separate menu button is needed. */}
          <button
            type="button"
            onClick={() => {
              haptic("selection");
              if (window.innerWidth >= 768) {
                toggleSidebar();
              } else {
                setMobileNavOpen(true);
              }
            }}
            aria-label={t("admin.shell.menu")}
            title={t("admin.shell.menu")}
            className="flex items-center gap-2.5 me-1 sm:me-3 shrink-0 rounded-lg px-1 py-1 text-start transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            <OslerMark variant="line" className="size-6 text-primary shrink-0" />
            <div className="hidden sm:block leading-tight text-start">
              <div className="text-sm font-semibold">
                {t("app.name")} · {t("admin.shell.brandAdmin")}
              </div>
              <div className="text-xs text-muted-foreground">
                {t("admin.shell.tagline")}
              </div>
            </div>
          </button>

          {/* Current section — where you are, always visible on wide screens.
              Page-local breadcrumbs remain inside AdminPageFrame. */}
          {currentSection && (
            <div className="hidden min-w-0 items-center gap-2 lg:flex">
              <ChevronRight className="size-3.5 shrink-0 text-muted-foreground/50 rtl-flip-x" aria-hidden="true" />
              <span className="truncate text-sm font-medium text-foreground/80" aria-current="location">
                {t(currentSection.labelKey as never)}
              </span>
            </div>
          )}

          {/* Spacer */}
          <div className="flex-1" />

          {/* One toolbar cluster — tools grouped, account separated by a
              hairline so the destructive-ish menu reads as a different plane. */}
          <div className="flex shrink-0 items-center gap-1">
          {/* Global admin search. The label names the shortcut so the
              keybinding is discoverable from the only control that opens it. */}
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={() => {
              haptic("selection");
              setPaletteOpen(true);
            }}
            aria-label={t("admin.search.shortcut", { key: describeBinding(bindings["admin.palette"] ?? "") })}
            title={t("admin.search.shortcut", { key: describeBinding(bindings["admin.palette"] ?? "") })}
            className="shrink-0 hover:bg-muted/60 hover:text-foreground"
          >
            <Search className="size-4" />
          </Button>

          {/* Back to the student app. The only such control — the sidebar and
              the mobile nav sheet duplicate of it are gone, so this stays
              visible at every width rather than `hidden sm:flex`. */}
          <Button
            asChild
            variant="ghost"
            size="icon"
            className="shrink-0 hover:bg-muted/60 hover:text-foreground"
          >
            <Link
            href="/"
            aria-label={t("admin.shell.backToApp")}
            title={t("admin.shell.backToApp")}
            >
              <Home className="size-4 rtl-flip-x" />
            </Link>
          </Button>

          {/* Theme toggle */}
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={handleThemeToggle}
            aria-label={t("admin.shell.toggleTheme")}
            title={t("admin.shell.toggleTheme")}
            className="shrink-0 hover:bg-muted/60 hover:text-foreground"
          >
            {theme === "dark" ? (
              <Sun className="size-4" />
            ) : (
              <Moon className="size-4" />
            )}
          </Button>

          <span className="mx-1 hidden h-5 w-px bg-border sm:block" aria-hidden="true" />

          {/* User menu — same recipe as main AppShell */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                className="h-9 shrink-0 px-2 hover:bg-muted/60 hover:text-foreground"
                aria-label={t("admin.shell.accountMenu", { name: identity.user.displayName })}
              >
                <div className="size-7 rounded-full bg-gradient-to-br from-primary/80 to-primary/40 flex items-center justify-center text-xs font-semibold text-primary-foreground">
                  {identity.user.displayName.slice(0, 2).toUpperCase()}
                </div>
                <span className="hidden sm:block text-sm font-medium max-w-[8rem] truncate">
                  {identity.user.displayName}
                </span>
                <ChevronDown className="hidden size-3.5 text-muted-foreground sm:block" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
              <DropdownMenuLabel className="flex flex-col gap-0.5">
                <span className="text-sm font-medium">{identity.user.displayName}</span>
                <span className="text-xs text-muted-foreground font-normal">
                  {identity.user.email || `@${identity.user.username}`} ·{" "}
                  {t(`admin.users.roles.${identity.user.role}` as never)}
                </span>
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                className="cursor-pointer"
                onClick={() => router.push("/admin/settings")}
              >
                <SettingsIcon className="size-4 me-2" />
                {t("admin.settings.title")}
              </DropdownMenuItem>
              <DropdownMenuItem
                className="cursor-pointer text-destructive focus:text-destructive"
                onClick={signOut}
              >
                <LogOut className="size-4 me-2" />
                {t("admin.nav.signOut")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          </div>
        </div>
      </header>

      <div className="flex flex-1 min-h-0 overflow-hidden">
        {/* Desktop sidebar. Reads as a distinct plane from the content well
            rather than a translucent card floating over the page: `bg-muted`
            gives a real surface difference in every theme, where `bg-card/60`
            only tinted whatever happened to be behind it. */}
        <aside
          style={{
            transitionDuration: `${MOTION_DURATION.quick * 1000}ms`,
            transitionTimingFunction: `cubic-bezier(${MOTION_EASE.standard.join(", ")})`,
          }}
          className={cn(
            "hidden md:flex shrink-0 flex-col border-e border-border bg-muted/40 transition-[width]",
            sidebarCollapsed ? "w-[56px]" : "w-60",
          )}
        >
          <SidebarNav
            workItems={workItems}
            systemItems={systemItems}
            pathname={pathname}
            collapsed={sidebarCollapsed}
            sectionWorkLabel={t("admin.shell.navSection.work")}
            sectionSystemLabel={t("admin.shell.navSection.system")}
          />
        </aside>

        {/* Mobile nav sheet — the side follows the reading direction so the
            drawer opens from the inline-start edge like every other overlay. */}
        <Sheet open={mobileNavOpen} onOpenChange={setMobileNavOpen}>
          <SheetContent side={rtl ? "right" : "left"} className="w-72 max-w-[calc(100vw-2rem)] p-0">
            <SheetHeader className="sr-only">
              <SheetTitle>{t("admin.shell.brandAdmin")}</SheetTitle>
            </SheetHeader>
            <div className="flex h-full flex-col">
              <div className="h-[calc(3.5rem+var(--osler-top-inset,0px))] shrink-0 border-b border-border flex items-center px-4 osler-titlebar-pt">
                <div className="flex items-center gap-2.5">
                  <OslerMark variant="line" className="size-5 text-primary shrink-0" />
                  <div className="leading-tight">
                    <div className="text-sm font-semibold">
                      {t("admin.shell.brandAdmin")}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {t("admin.shell.tagline")}
                    </div>
                  </div>
                </div>
              </div>
              <div className="flex-1 overflow-y-auto p-3 safe-pb">
                <SidebarNav
                  workItems={workItems}
                  systemItems={systemItems}
                  pathname={pathname}
                  collapsed={false}
                  sectionWorkLabel={t("admin.shell.navSection.work")}
                  sectionSystemLabel={t("admin.shell.navSection.system")}
                  onNavigate={() => setMobileNavOpen(false)}
                  // Must differ from the desktop aside: that one stays mounted
                  // behind `hidden md:flex`, so a shared layoutId put two
                  // motion spans under one id and the tint animated from a
                  // zero-rect element on phones.
                  tintScope="mobile"
                />
              </div>
            </div>
          </SheetContent>
        </Sheet>

        {/* Main content — a static container with NO key and NO enter fade.
            The previous key={pathname} Motion.div remounted the whole subtree
            (including AdminProvider) on every sidebar navigation and started
            it at opacity 0, blanking the viewport between pages where VT was
            unavailable. Each admin page already renders its own skeleton /
            loading state while its data fetches, so the swap is instant and
            the identity provider stays mounted across navigations. */}
        <main className="min-w-0 flex-1 min-h-0 overflow-y-auto overflow-x-hidden osler-scroll-y">
          <AdminProvider identity={identity}>
            {/* EpubReader (studio/detail + review previews) calls
                useLightbox for its image viewer — the student app-shell owns
                the provider there, the admin shell owns it here. */}
            <LightboxProvider>
              <div className="h-full">{children}</div>
            </LightboxProvider>
          </AdminProvider>
        </main>
      </div>

      <AdminCommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} isAdmin={isAdmin} />
    </div>
  );
}

// ── Sidebar nav ────────────────────────────────────────────────────────────

interface SidebarNavProps {
  workItems: NavItemDef[];
  systemItems: NavItemDef[];
  pathname: string;
  collapsed: boolean;
  sectionWorkLabel: string;
  sectionSystemLabel: string;
  onNavigate?: () => void;
  /**
   * Namespaces the sliding active-tint layoutId. The desktop aside stays
   * mounted behind `hidden md:flex` while the mobile sheet renders a second
   * SidebarNav, so a shared id put two motion spans under one layoutId and
   * the tint animated from a zero-rect element on phones.
   */
  tintScope?: "desktop" | "mobile";
}

function SidebarNav({
  workItems,
  systemItems,
  pathname,
  collapsed,
  sectionWorkLabel,
  sectionSystemLabel,
  onNavigate,
  tintScope = "desktop",
}: SidebarNavProps) {
  return (
    <div className="flex h-full flex-col gap-1 p-2 overflow-y-auto osler-scroll-y">
      <SidebarSectionLabel collapsed={collapsed}>{sectionWorkLabel}</SidebarSectionLabel>
      {workItems.map((item) => (
        <SidebarLink
          key={item.href}
          item={item}
          active={
            pathname === item.href || pathname.startsWith(item.href + "/")
          }
          collapsed={collapsed}
          onNavigate={onNavigate}
          tintScope={tintScope}
        />
      ))}

      <div className="my-2 border-t border-border" />

      <SidebarSectionLabel collapsed={collapsed}>{sectionSystemLabel}</SidebarSectionLabel>
      {systemItems.map((item) => (
        <SidebarLink
          key={item.href}
          item={item}
          active={
            pathname === item.href || pathname.startsWith(item.href + "/")
          }
          collapsed={collapsed}
          tintScope={tintScope}
          onNavigate={onNavigate}
        />
      ))}
    </div>
  );
}

function SidebarSectionLabel({
  children,
  collapsed,
}: {
  children: React.ReactNode;
  collapsed: boolean;
}) {
  if (collapsed) {
    return <div className="mx-auto my-1 h-px w-6 bg-border/60" aria-hidden />;
  }
  return (
    <p className="px-3 pt-1 pb-0.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
      {children}
    </p>
  );
}

function SidebarLink({
  item,
  active,
  collapsed,
  onNavigate,
  tintScope,
}: {
  item: NavItemDef;
  active: boolean;
  collapsed: boolean;
  onNavigate?: () => void;
  tintScope: "desktop" | "mobile";
}) {
  const { t } = useI18n();
  const router = useRouter();
  const Icon = item.icon;
  const label = t(item.labelKey as any);
  return (
    <Link
      href={item.href}
      onClick={(e) => {
        // Let modified clicks / middle clicks / non-left clicks keep native
        // link behavior (new tab, etc.).
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
        e.preventDefault();
        haptic("selection");
        onNavigate?.();
        // Plain push (no View Transition fade): each admin page renders its
        // own skeleton while its Worker data fetches, and crossfading two
        // different layouts ghosted visibly. The sidebar's shared-layout
        // active tint still slides, so the navigation reads as responsive
        // without a full-page snapshot roundtrip on every click.
        router.push(item.href);
      }}
      title={collapsed ? label : undefined}
      className={cn(
        "group relative flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium transition-colors",
        collapsed && "justify-center px-0",
        // Apple §12 (materials): hover is a subtle structural lift via the
        // dedicated sidebar-accent material — never the saturated generic
        // accent fill, which painted a heavy blue block over the sidebar.
        // Active keeps the label at foreground weight (§15: emphasize with
        // weight) and confines the hue to the 16px icon + sliding tint.
        active
          ? "text-foreground"
          : "text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
      )}
    >
      {/* Active indicator — tinted background behind icon + label.
       * Uses `layoutId` so the tint slides between nav items as the user
       * navigates (Motion Primitives shared-layout pattern). The tint reads
       * from the `*-soft` token family rather than a raw `/10` alpha: the
       * soft tokens are calibrated per theme and against the sidebar
       * material, so the active row stays legible in all twelve themes
       * instead of washing out wherever primary is already dark. */}
      {active && (
        <Motion.span
          layoutId={`admin-nav-active-tint-${tintScope}-${collapsed ? "collapsed" : "expanded"}`}
          className="absolute inset-0 rounded-lg border border-primary/30 bg-primary-soft"
          transition={MOTION_SPRING.snappy}
        />
      )}
      <Icon className={cn("size-4 shrink-0 relative", active && "text-primary")} />
      {!collapsed && <span className="flex-1 truncate relative">{label}</span>}
      {!collapsed && item.badge != null && item.badge > 0 && (
        <Badge
          variant="outline"
          className={cn(
            "relative h-5 min-w-5 px-1.5 text-xs font-medium tabular-nums",
            item.badgeTone === "warning"
              ? "border-warning/30 bg-warning-soft text-warning"
              : "border-info/30 bg-info-soft text-info",
          )}
        >
          {item.badge > 99 ? "99+" : item.badge}
        </Badge>
      )}
      {collapsed && item.badge != null && item.badge > 0 && (
        <span
          className={cn(
            "absolute top-1 end-1 size-1.5 rounded-full",
            item.badgeTone === "warning" ? "bg-warning" : "bg-info",
          )}
        />
      )}
    </Link>
  );
}

