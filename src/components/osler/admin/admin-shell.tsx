"use client";

import { isAdminRole, isStaffRole } from "@/lib/osler/roles";
import * as React from "react";
import Link from "next/link";
import { OslerMark } from "@/components/osler/osler-mark";
import { usePathname, useRouter } from "next/navigation";
import { CohortControl } from "@/components/osler/admin/cohort-control";
import { CohortWorkspaceProvider, useCohortWorkspaceState } from "@/components/osler/admin/cohort-workspace";
import { withCohortParam } from "@/components/osler/admin/admin-api/cohort";
import { m as Motion } from "framer-motion";
import { Activity, AlertTriangle, BarChart3, ChevronDown, ChevronRight, ClipboardList, CreditCard, FileBadge, FileDown, FileText, GitBranch, GraduationCap, Home, KeyRound, LayoutDashboard, LifeBuoy, LogOut, Mail, Megaphone, Menu, Moon, ScrollText, RotateCcw, Search, Settings as SettingsIcon, Share2, Sun, Users, X } from "lucide-react";
import { AdminAccessDenied } from "./admin-route-guard";
import { ADMIN_NAV, buildAdminNav, splitWorkspaceNav } from "./admin-nav";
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
import { ADMIN_BADGES_STALE_EVENT, adminApi, type AdminIdentity } from "@/components/osler/admin/admin-api";
import { isEngineEnabled } from "@/lib/osler/config";
import { AdminCommandPalette } from "@/components/osler/admin/admin-command-palette";
import { AdminAssistantProvider } from "@/components/osler/admin/admin-assistant-provider";
import { AdminAssistantLauncher, AdminAssistantWindow } from "@/components/osler/admin/admin-assistant-window";
import { describeBinding } from "@/lib/osler/shortcuts";
import { useShortcutBindings } from "@/hooks/use-shortcuts";
import { useWindowControlsOverlay } from "@/hooks/use-native";
import { useIsMobile } from "@/hooks/use-mobile";
import { usePinnedBottomBar } from "@/hooks/use-pinned-bottom-bar";
import { useDocumentTitle } from "@/hooks/use-document-title";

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

// The nav table and its capability gate live in ./admin-nav, so the gating can
// be tested without a DOM; this component renders the result.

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
  const paletteBinding = bindings["admin.palette"] ?? "";
  const paletteKeyLabel = describeBinding(paletteBinding, {
    then: t("settings.shortcuts.then"),
    disabled: t("settings.shortcuts.disabled"),
  });
  const searchLabel = paletteBinding.trim()
    ? t("admin.search.shortcut", { key: paletteKeyLabel })
    : t("admin.search.title");
  const router = useRouter();
  const pathname = usePathname();
  const { settings, update, theme, toggleTheme } = useAdminSettings();
  // Publishes html[data-wco] + the overlay geometry for the top bar's WCO
  // CSS below — the main AppShell runs the same subscriber for /app routes.
  useWindowControlsOverlay();

  const [identity, setIdentity] = React.useState<AdminIdentity | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [pendingCount, setPendingCount] = React.useState(0);
  const [mobileNavOpen, setMobileNavOpen] = React.useState(false);
  const isMobile = useIsMobile();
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
  // Badge counts: one counts query behind a 45s cache (admin-api), asked
  // for on navigation and force-refreshed when a mutation that moves a
  // count invalidates it. Previously every navigation fetched the whole
  // pending queue plus a ticket-list page just to read two lengths.
  //
  // Skipped on the OAuth consent route, which renders bare (no nav chrome, so
  // no badges) and returns after these hooks have run - the two requests
  // there were issued and their results never displayed.
  const isAdmin = identity?.capabilities.manageInstance ?? isAdminRole(identity?.user.role);
  // A cohort-bound grant holder may carry the plain student role; the
  // capability the Worker computed from live grants is the access truth.
  const canAccess = isStaffRole(identity?.user.role) || identity?.capabilities.manageContent === true;
  const isAuthorizeRouteEarly = (pathname ?? "").replace(/\/$/, "") === "/admin/mcp-authorize";
  // مساحة الدفعة: the active batch workspace. Resolved before any page
  // data loads; the main region stays gated until it is ready, so no
  // admin request fires pathless under an unnamed scope.
  const workspace = useCohortWorkspaceState(identity, !!identity && canAccess && !isAuthorizeRouteEarly);
  const isConsentRoute = pathname.includes("/mcp-authorize");
  const isAdminForBadges = identity?.capabilities.approveContent === true || isAdminRole(identity?.user.role);
  React.useEffect(() => {
    // Badges belong to the workspace: clear the old batch's counts the
    // moment the batch changes, refetch scoped to the new one, and never
    // paint batch A's badge inside batch B.
    setPendingCount(0);
    if (!isAdminForBadges || isConsentRoute || workspace.status !== "ready") return;
    let cancelled = false;
    const load = (force: boolean) => {
      adminApi
        .badges(force)
        .then((r) => {
          if (cancelled) return;
          setPendingCount(r.pendingCount);
        })
        .catch(() => {});
    };
    // Navigation asks, the 45s cache in admin-api answers; a mutation that
    // moves a count fires the stale event and forces one refetch.
    load(false);
    const onStale = () => load(true);
    window.addEventListener(ADMIN_BADGES_STALE_EVENT, onStale);
    return () => {
      cancelled = true;
      window.removeEventListener(ADMIN_BADGES_STALE_EVENT, onStale);
    };
  }, [isAdminForBadges, pathname, isConsentRoute, workspace.selected, workspace.status]);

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

  // Name the section in the tab/history: every admin route shipped the
  // generic site title, so twenty open sections were twenty identical
  // tabs. Longest href wins, the same rule the top bar's wayfinding uses,
  // but read from the ungated table so the title lands before identity.
  const titleSection = ADMIN_NAV
    .filter((item) => pathname === item.href || (pathname ?? "").startsWith(`${item.href}/`))
    .sort((a, b) => b.href.length - a.href.length)[0];
  useDocumentTitle(
    titleSection
      ? `${t(titleSection.labelKey as never)}${workspace.label ? ` · ${workspace.label}` : ""} · ${t("nav.adminPanel")} · ${t("app.name")}`
      : `${workspace.label ? `${workspace.label} · ` : ""}${t("nav.adminPanel")} · ${t("app.name")}`,
  );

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

  // ── Render: OAuth consent goes bare (no nav chrome). Bare still owes
  // the page its one <main> landmark — the student face gets it from the
  // app shell, this face had none.
  if (canAccess && isAuthorizeRoute) {
    return (
      <CohortWorkspaceProvider value={workspace}>
        <AdminProvider identity={identity}>
          <main className="min-h-dvh bg-background safe-pt safe-pb">{children}</main>
        </AdminProvider>
      </CohortWorkspaceProvider>
    );
  }

  // ── Nav items
  //
  // One table, one gate per item, and no role comparison: `instance` means a
  // surface the Worker reserves for the full admin (users, audit, billing,
  // exams...), `content` means the staff-wide content surfaces. The capability
  // comes from /v1/admin/me, so the nav cannot disagree with what the routes
  // will actually allow.
  // The entries that carry a count. Kept out of the table because the
  // counts are state, and the table is constant.
  const nav = buildAdminNav(identity.capabilities, {
    engineEnabled: isEngineEnabled,
    // Only the pending-review badge is batch-scoped server-side. The
    // ticket and semester-request counts aggregate across batches for a
    // super admin, so badging them inside a workspace would mislabel
    // other batches' work as this batch's — they stay unbadged until the
    // Worker scopes them (counts are still cleared/refetched on switch).
    badges: {
      "/admin/review": { count: pendingCount, tone: "warning" },
    },
  });
  const instanceAdmin = workspace.isSuper && !workspace.locked;
  const { doors: doorItems, more: moreItems, system: systemDoorItems } =
    splitWorkspaceNav(nav, { instanceAdmin });
  const workItems: NavItemDef[] = doorItems;
  const moreToolItems: NavItemDef[] = moreItems;
  const systemItems: NavItemDef[] = systemDoorItems;

  const sidebarCollapsed = settings.sidebarCollapsed;
  // Wayfinding in the top bar: the section you are in, derived from the same
  // nav definitions that drive the sidebar — no duplicate label table, no new
  // i18n keys. Longest href wins so nested routes keep the right parent.
  const currentSection = [...workItems, ...moreToolItems, ...systemItems]
    .filter((item) => pathname === item.href || pathname.startsWith(`${item.href}/`))
    .sort((a, b) => b.href.length - a.href.length)[0];

  // ── Render: full shell
  // The assistant lives in the shell, beside the pages rather than inside
  // one: a route change swaps `children` and leaves the provider, its
  // top-bar launcher and its window mounted, so the conversation survives
  // navigation. It resets in place on a batch switch (workspaceKey), so
  // nothing from the old batch can render or act inside the new one.
  // AdminProvider wraps the whole shell (not just <main>)
  // because the launcher in the header reads the same identity.
  return (
    <CohortWorkspaceProvider value={workspace}>
    <AdminProvider identity={identity}>
    <AdminAssistantProvider workspaceKey={workspace.selected ?? "none"}>
    <div
      className={cn(
        "admin-shell osler-shell-height h-screen supports-[height:100dvh]:h-[100dvh] flex flex-col bg-background overflow-hidden",
        rtl && "rtl",
      )}
      // Bottom-pinned page bars (export) offset past the sidebar by this.
      style={{ "--admin-sidebar-w": sidebarCollapsed ? "56px" : "240px" } as React.CSSProperties}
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
      <header className="osler-wco-bar z-40 shrink-0 h-[calc(3rem+var(--osler-top-inset,0px))] border-b border-border bg-background osler-titlebar-pt">
        {/* Single carrier of .osler-titlebar-safe-x: its !important
            padding-inline-end REPLACES this row's own inline-end padding
            (ps/pe split below), reserving the controls column exactly
            once — on the header it would stack with the row's own padding. */}
        <div className="osler-titlebar-safe-x flex h-full w-full items-center gap-1 ps-3 pe-3 sm:gap-2 sm:ps-4 sm:pe-4">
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
            // The same button is two controls: on a phone it opens the nav
            // drawer (a dialog), on desktop it collapses the sidebar. Say
            // which, and whether the thing it controls is open — the tab
            // bar's More button already did; this one said neither.
            aria-haspopup={isMobile ? "dialog" : undefined}
            aria-expanded={isMobile ? mobileNavOpen : !sidebarCollapsed}
            aria-controls={isMobile ? (mobileNavOpen ? "admin-mobile-nav" : undefined) : "admin-sidebar"}
            className="flex h-9 min-w-9 shrink-0 items-center justify-center gap-2.5 rounded-xl px-2 text-start outline-none transition-[background-color,transform] duration-150 hover:bg-muted/60 active:bg-muted motion-safe:active:scale-[0.98] focus-visible:ring-[3px] focus-visible:ring-ring/50 md:justify-start"
          >
            {/* On a phone this button is the only way into the nav, so it
                carries a menu glyph — the bare logo read as branding, not
                as a control. Desktop keeps the logo-only collapse toggle. */}
            <Menu className="size-5 shrink-0 text-foreground md:hidden" aria-hidden="true" />
            <OslerMark variant="line" className="size-6 text-primary shrink-0" />
            <div className="hidden min-w-0 max-w-48 text-start lg:block xl:max-w-64">
              <div className="truncate text-sm font-semibold leading-5 tracking-tight">
                {t("app.name")} · {t("admin.shell.brandAdmin")}
              </div>
            </div>
          </button>

          {/* Current section — where you are, always visible on wide screens.
              Page-local breadcrumbs remain inside AdminPageFrame. */}
          {/* Wayfinding at every width: on a phone the sidebar is behind
              the menu, so the top bar is the only place that says which
              section you are in. It truncates before the toolbar does, and
              its flex-1 is the spacer that pins the toolbar to the
              inline-end — dropping it on desktop (lg:flex-none) clustered
              every control at the start with the rest of the bar empty. */}
          {currentSection ? (
            <div className="flex min-w-0 flex-1 items-center gap-1.5 ps-1 sm:gap-2">
              <ChevronRight className="hidden size-3.5 shrink-0 text-muted-foreground/50 rtl-flip-x sm:block" aria-hidden="true" />
              <span className="truncate text-sm font-semibold text-foreground/90 lg:font-medium lg:text-foreground/80" aria-current="location" title={t(currentSection.labelKey as never)}>
                {t(currentSection.labelKey as never)}
              </span>
            </div>
          ) : (
            <div className="flex-1" />
          )}

          {/* One toolbar cluster — tools grouped, account separated by a
              hairline so the destructive-ish menu reads as a different plane. */}
          <div className="ms-auto flex shrink-0 items-center gap-0.5 sm:gap-1">
          {/* مساحة الدفعة: always visible in the top bar, phones included.
              Super admin switches from here; a cohort admin sees their
              locked batch identity in the same place. */}
          <CohortControl />
          {/* The assistant's launcher: a top-bar tool beside search, not a
              pill floating over the page. Renders nothing for non-admins. */}
          <AdminAssistantLauncher />
          {/* Global admin search. The label names the shortcut so the
              keybinding is discoverable from the only control that opens it. */}
          <button
            type="button"
            data-osler-admin-search=""
            onClick={() => {
              haptic("selection");
              setPaletteOpen(true);
            }}
            aria-label={searchLabel}
            title={searchLabel}
            className="flex size-9 shrink-0 items-center justify-center gap-2 rounded-md text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground active:bg-muted lg:h-8 lg:w-56 lg:justify-start lg:border lg:border-border lg:bg-muted/40 lg:px-3 xl:w-64"
          >
            <Search className="size-[1.125rem] shrink-0" />
            <span className="hidden min-w-0 flex-1 truncate text-start text-sm lg:block">{t("common.search")}</span>
            <kbd className="hidden shrink-0 rounded-xs border border-border bg-background px-1.5 py-0.5 text-2xs font-medium text-muted-foreground xl:block">
              {paletteKeyLabel}
            </kbd>
          </button>

          {/* Back to the student app. The only such control — the sidebar and
              the mobile nav sheet duplicate of it are gone, so this stays
              visible at every width rather than `hidden sm:flex`. */}
          <Button
            asChild
            variant="ghost"
            size="icon"
            className="hidden size-9 shrink-0 rounded-md text-muted-foreground hover:bg-muted/60 hover:text-foreground active:bg-muted sm:flex"
          >
            <Link
            href="/"
            aria-label={t("admin.shell.backToApp")}
            title={t("admin.shell.backToApp")}
            >
              <Home className="size-[1.125rem] rtl-flip-x" />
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
            className="hidden size-9 shrink-0 rounded-md text-muted-foreground hover:bg-muted/60 hover:text-foreground active:bg-muted sm:flex"
          >
            {theme === "dark" ? (
              <Sun className="size-[1.125rem]" />
            ) : (
              <Moon className="size-[1.125rem]" />
            )}
          </Button>

          <span className="mx-1.5 hidden h-6 w-px bg-border sm:block" aria-hidden="true" />

          {/* User menu — same recipe as main AppShell */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                className="h-9 shrink-0 gap-2 rounded-md ps-1.5 pe-2.5 hover:bg-muted/60 hover:text-foreground active:bg-muted"
                aria-label={t("admin.shell.accountMenu", { name: identity.user.displayName })}
              >
                <div className="flex size-7 shrink-0 items-center justify-center rounded-full bg-primary text-xs font-semibold text-primary-foreground">
                  {identity.user.displayName.slice(0, 2).toUpperCase()}
                </div>
                <span className="hidden max-w-28 truncate text-sm font-medium sm:block xl:max-w-36">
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
                className="min-h-11 cursor-pointer"
                onClick={() => router.push(withCohortParam("/admin/settings", workspace.selected))}
              >
                <SettingsIcon className="size-4 me-2" />
                {t("admin.settings.title")}
              </DropdownMenuItem>
              <DropdownMenuItem
                className="min-h-11 cursor-pointer text-destructive focus:text-destructive"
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

      {/* Screen-reader announcement for workspace switches. */}
      <div aria-live="polite" role="status" className="sr-only">
        {workspace.announcement
          ? t(workspace.announcement.key as never, {
              cohort: workspace.announcement.cohort,
              target: workspace.announcement.target ?? "",
            } as never)
          : ""}
      </div>
      {workspace.switchError && (
        <div
          role="alert"
          className="flex shrink-0 flex-wrap items-center gap-2 border-b border-destructive/30 bg-destructive-soft px-4 py-2 text-sm text-foreground"
        >
          <AlertTriangle className="size-4 shrink-0 text-destructive" aria-hidden="true" />
          <span className="min-w-0 flex-1">
            {t("admin.workspace.switchFailed", {
              target: workspace.switchError.target,
              cohort: workspace.label ?? "",
            })}
          </span>
          {workspace.switchError.retryable && !workspace.locked && (
          <button
            type="button"
            onClick={() => { haptic("selection"); workspace.retrySwitch(); }}
            className="flex min-h-9 items-center gap-1.5 rounded-md px-3 font-medium outline-none hover:bg-muted/60 focus-visible:ring-[3px] focus-visible:ring-ring/50"
          >
            <RotateCcw className="size-4" aria-hidden="true" />
            {t("admin.workspace.retry")}
          </button>
          )}
          <button
            type="button"
            aria-label={t("admin.workspace.dismiss")}
            onClick={() => workspace.dismissSwitchError()}
            className="flex size-9 items-center justify-center rounded-md outline-none hover:bg-muted/60 focus-visible:ring-[3px] focus-visible:ring-ring/50"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>
      )}

      <div className="flex flex-1 min-h-0 overflow-hidden">
        {/* Desktop sidebar, flush with the content plane like the main
            site: same background, separated by the hairline border only. */}
        <aside
          id="admin-sidebar"
          style={{
            transitionDuration: `${MOTION_DURATION.quick * 1000}ms`,
            transitionTimingFunction: `cubic-bezier(${MOTION_EASE.standard.join(", ")})`,
          }}
          className={cn(
            "hidden md:flex shrink-0 flex-col border-e border-border bg-background transition-[width]",
            sidebarCollapsed ? "w-[56px]" : "w-60",
          )}
        >
          <SidebarNav
            workItems={workItems}
            moreItems={moreToolItems}
            systemItems={systemItems}
            pathname={pathname}
            collapsed={sidebarCollapsed}
            sectionWorkLabel={workspace.label ?? t("admin.workspace.label")}
            sectionMoreLabel={t("admin.workspace.more")}
            sectionSystemLabel={t("admin.workspace.system")}
            cohort={workspace.selected}
          />
        </aside>

        {/* Mobile nav sheet — the side follows the reading direction so the
            drawer opens from the inline-start edge like every other overlay. */}
        <Sheet open={mobileNavOpen} onOpenChange={setMobileNavOpen}>
          <SheetContent id="admin-mobile-nav" side={rtl ? "right" : "left"} className="w-72 max-w-[calc(100vw-2rem)] p-0">
            <SheetHeader className="sr-only">
              {/* The drawer's accessible name is what it is — the menu —
                  not the brand word painted inside it. */}
              <SheetTitle>{t("admin.shell.menu")}</SheetTitle>
            </SheetHeader>
            <div className="flex h-full flex-col">
              <div className="h-[calc(3rem+var(--osler-top-inset,0px))] shrink-0 border-b border-border flex items-center px-4 osler-titlebar-pt">
                <div className="flex items-center gap-2.5">
                  <OslerMark variant="line" className="size-5 text-primary shrink-0" />
                  <div className="leading-tight">
                    <div className="text-sm font-semibold">
                      {t("admin.shell.brandAdmin")}
                    </div>
                  </div>
                </div>
              </div>
              {/* The batch switcher/identity lives in the top bar at every
                  width now; the drawer does not duplicate it. */}
              <div className="flex-1 overflow-y-auto p-3 safe-pb">
                <SidebarNav
                  workItems={workItems}
                  moreItems={moreToolItems}
                  systemItems={systemItems}
                  pathname={pathname}
                  collapsed={false}
                  sectionWorkLabel={workspace.label ?? t("admin.workspace.label")}
                  sectionMoreLabel={t("admin.workspace.more")}
            sectionSystemLabel={t("admin.workspace.system")}
                  cohort={workspace.selected}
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
        <main
          className="min-w-0 flex-1 min-h-0 overflow-y-auto overflow-x-hidden osler-scroll-y"
          aria-busy={workspace.switchingTo ? true : undefined}
        >
            <LightboxProvider>
              {workspace.scopeMismatch ? (
                <div className="flex h-full items-center justify-center p-6">
                  <div className="max-w-md text-center" role="alert">
                    <AlertTriangle className="mx-auto size-8 text-destructive" aria-hidden="true" />
                    <p className="mt-3 text-sm text-muted-foreground">{t("admin.workspace.scopeMismatch")}</p>
                    <button
                      type="button"
                      onClick={() => window.location.reload()}
                      className="mt-4 inline-flex min-h-11 items-center rounded-md border border-border px-4 text-sm font-medium outline-none hover:bg-muted/60 focus-visible:ring-[3px] focus-visible:ring-ring/50"
                    >
                      {t("admin.workspace.reload")}
                    </button>
                  </div>
                </div>
              ) : workspace.status === "loading" || workspace.status === "idle" ? (
                <div className="flex h-full items-center justify-center">
                  <LoadingState />
                </div>
              ) : workspace.status === "error" ? (
                <div className="flex h-full items-center justify-center p-6">
                  <div className="max-w-md text-center" role="alert">
                    <p className="text-sm text-muted-foreground">{t("admin.workspace.loadFailed")}</p>
                    <button
                      type="button"
                      onClick={() => workspace.reload()}
                      className="mt-4 inline-flex min-h-11 items-center gap-1.5 rounded-md border border-border px-4 text-sm font-medium outline-none hover:bg-muted/60 focus-visible:ring-[3px] focus-visible:ring-ring/50"
                    >
                      <RotateCcw className="size-4" aria-hidden="true" />
                      {t("admin.workspace.retry")}
                    </button>
                  </div>
                </div>
              ) : workspace.status === "empty" && pathname !== "/admin/cohorts" ? (
                <div className="flex h-full items-center justify-center p-6">
                  <div className="max-w-md text-center">
                    <GraduationCap className="mx-auto size-8 text-muted-foreground" aria-hidden="true" />
                    <h1 className="mt-3 text-lg font-semibold">{t("admin.workspace.emptyTitle")}</h1>
                    <p className="mt-2 text-sm text-muted-foreground">
                      {workspace.isSuper ? t("admin.workspace.emptySuper") : t("admin.workspace.emptyLocked")}
                    </p>
                    {workspace.isSuper && (
                      <button
                        type="button"
                        onClick={() => router.push("/admin/cohorts")}
                        className="mt-4 inline-flex min-h-11 items-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
                      >
                        {t("admin.cohorts.createTitle")}
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                // Keyed by batch: switching remounts the whole page subtree
                // (selection, drawers, filters, assistant) so nothing from
                // the old batch can render or act inside the new one. While
                // a switch probes, the old page is dimmed and inert.
                <div
                  key={workspace.selected ?? "none"}
                  // Real inert while the probe runs: pointer-events-none
                  // alone leaves every button keyboard-reachable, so Tab
                  // + Enter could still act in the old batch under a
                  // switching label.
                  inert={workspace.switchingTo ? true : undefined}
                  className={cn("h-full", workspace.switchingTo && "pointer-events-none opacity-60 motion-reduce:opacity-100")}
                >
                  {children}
                </div>
              )}
            </LightboxProvider>
        </main>
      </div>

      {!pathname.startsWith("/admin/content") && (
        <AdminMobileBar
          items={[...workItems, ...moreToolItems, ...systemItems]}
          cohort={workspace.selected}
          pathname={pathname}
          moreOpen={mobileNavOpen}
          onMore={() => setMobileNavOpen(true)}
        />
      )}
      <AdminCommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} isAdmin={isAdmin} isSuper={instanceAdmin} />
      <AdminAssistantWindow />
    </div>
    </AdminAssistantProvider>
    </AdminProvider>
    </CohortWorkspaceProvider>
  );
}

// ── Sidebar nav ────────────────────────────────────────────────────────────

interface SidebarNavProps {
  workItems: NavItemDef[];
  moreItems: NavItemDef[];
  /** Instance-wide System doors, super admin only; empty = no section. */
  systemItems: NavItemDef[];
  pathname: string;
  collapsed: boolean;
  sectionWorkLabel: string;
  sectionMoreLabel: string;
  sectionSystemLabel: string;
  cohort?: string | null;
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
  moreItems,
  systemItems,
  pathname,
  collapsed,
  sectionWorkLabel,
  sectionMoreLabel,
  sectionSystemLabel,
  cohort,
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
          cohort={cohort}
          onNavigate={onNavigate}
          tintScope={tintScope}
        />
      ))}

      {moreItems.length > 0 && (
        <>
          <div className="my-2 border-t border-border" />
          <SidebarSectionLabel collapsed={collapsed}>{sectionMoreLabel}</SidebarSectionLabel>
          {moreItems.map((item) => (
            <SidebarLink
              key={item.href}
              item={item}
              active={pathname === item.href || pathname.startsWith(item.href + "/")}
              collapsed={collapsed}
              cohort={cohort}
              tintScope={tintScope}
              onNavigate={onNavigate}
            />
          ))}
        </>
      )}

      {systemItems.length > 0 && (
        <>
          <div className="my-2 border-t border-border" />
          {/* System lives outside the batch workspace: its links carry
              no ?cohort= and its label says instance-wide, so nothing
              here can be read as this batch's. */}
          <div data-system-nav>
            <SidebarSectionLabel collapsed={collapsed}>{sectionSystemLabel}</SidebarSectionLabel>
            {systemItems.map((item) => (
              <SidebarLink
                key={item.href}
                item={item}
                active={pathname === item.href || pathname.startsWith(item.href + "/")}
                collapsed={collapsed}
                cohort={null}
                tintScope={tintScope}
                onNavigate={onNavigate}
              />
            ))}
          </div>
        </>
      )}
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
    <p dir="auto" className="truncate px-3 pt-1 pb-0.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
      {children}
    </p>
  );
}

function SidebarLink({
  item,
  active,
  collapsed,
  cohort,
  onNavigate,
  tintScope,
}: {
  item: NavItemDef;
  active: boolean;
  collapsed: boolean;
  cohort?: string | null;
  onNavigate?: () => void;
  tintScope: "desktop" | "mobile";
}) {
  const { t } = useI18n();
  const router = useRouter();
  const Icon = item.icon;
  const label = t(item.labelKey as any);
  const href = withCohortParam(item.href, cohort ?? null);
  return (
    <Link
      href={href}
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
        router.push(href);
      }}
      title={collapsed ? label : undefined}
      className={cn(
        "group osler-touch-halo relative flex min-h-9 items-center gap-2.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50",
        collapsed && "justify-center px-0",
        // Apple §12 (materials): hover is a subtle structural lift via the
        // dedicated sidebar-accent material — never the saturated generic
        // accent fill, which painted a heavy blue block over the sidebar.
        // Active keeps the label at foreground weight (§15: emphasize with
        // weight) and confines the hue to the 16px icon + sliding tint.
        active
          ? "text-foreground"
          : "text-muted-foreground hover:bg-muted/60 hover:text-foreground active:bg-muted",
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
          className="absolute inset-0 rounded-md bg-primary/10"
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


/** Phone navigation in the main site's floating-capsule language: the four
 *  destinations an admin reaches for most, one tap each, with the full
 *  drawer behind More. Same .osler-tabbar recipe as the student bar. */
function AdminMobileBar({
  items,
  cohort,
  pathname,
  moreOpen,
  onMore,
}: {
  items: NavItemDef[];
  cohort?: string | null;
  pathname: string;
  moreOpen: boolean;
  onMore: () => void;
}) {
  const { t } = useI18n();
  const router = useRouter();
  const barRef = React.useRef<HTMLElement | null>(null);
  usePinnedBottomBar(barRef);
  const wanted = ["/admin/dashboard", "/admin/content", "/admin/users"];
  const tabs = wanted
    .map((href) => items.find((item) => item.href === href))
    .filter((item): item is NavItemDef => !!item);
  // More is a drawer opener, not a location: tinting it on every non-tab
  // route made it read as "you are here" on pages it does not name. The
  // top bar now names the current section on phones instead.
  const moreActive = moreOpen;
  return (
    <nav
      ref={barRef}
      className="osler-tabbar osler-tap-none fixed inset-x-0 bottom-0 z-50 flex md:hidden"
      aria-label={t("admin.shell.menu")}
    >
      {tabs.map((item) => {
        const Icon = item.icon;
        const active = pathname === item.href || pathname.startsWith(`${item.href}/`);
        return (
          <button
            key={item.href}
            type="button"
            aria-current={active ? "page" : undefined}
            aria-label={t(item.labelKey as never)}
            onClick={() => {
              haptic("selection");
              router.push(withCohortParam(item.href, cohort ?? null));
            }}
            className={cn("osler-tabbar-item osler-no-select relative", active && "active")}
          >
            {active && (
              <Motion.span
                layoutId="admin-mobile-tab-indicator"
                className="osler-tabbar-pill"
                transition={MOTION_SPRING.push}
                aria-hidden="true"
              />
            )}
            <span className="osler-tabbar-item-content relative">
              <Icon className="size-5" strokeWidth={active ? 2.4 : 1.8} />
              <span className="sr-only">{t(item.labelKey as never)}</span>
            </span>
            {item.badge != null && item.badge > 0 && (
              <span className="absolute top-0.5 end-2 flex h-4 min-w-4 items-center justify-center rounded-full bg-warning px-1 text-2xs leading-none font-semibold text-warning-foreground">
                {item.badge > 99 ? "99+" : item.badge}
              </span>
            )}
          </button>
        );
      })}
      <button
        type="button"
        aria-label={t("admin.shell.menu")}
        aria-haspopup="dialog"
        aria-expanded={moreOpen}
        aria-controls={moreOpen ? "admin-mobile-nav" : undefined}
        onClick={() => {
          haptic("selection");
          onMore();
        }}
        className={cn("osler-tabbar-item osler-no-select relative", moreActive && "active")}
      >
        {moreActive && (
          <Motion.span
            layoutId="admin-mobile-tab-indicator"
            className="osler-tabbar-pill"
            transition={MOTION_SPRING.push}
            aria-hidden="true"
          />
        )}
        <span className="osler-tabbar-item-content relative">
          <Menu className="size-5" strokeWidth={moreActive ? 2.4 : 1.8} />
          <span className="sr-only">{t("admin.shell.menu")}</span>
        </span>
      </button>
    </nav>
  );
}
