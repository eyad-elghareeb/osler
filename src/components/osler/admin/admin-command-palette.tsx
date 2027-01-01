"use client";

/**
 * Admin command palette — the one search surface for the admin panel.
 *
 * The studio owns a content-only Ctrl+K (ContentSearchModal); Users,
 * Tickets, Audit, Analytics, and Email were unreachable from it. This
 * palette jumps to any admin section and live-searches users, so an admin
 * never has to remember which section holds what.
 */

import * as React from "react";
import { useRouter } from "next/navigation";
import {
  LayoutDashboard,
  FileText,
  ClipboardList,
  GraduationCap,
  LifeBuoy,
  Megaphone,
  Users,
  BarChart3,
  ScrollText,
  Mail,
  Settings as SettingsIcon,
  CornerDownLeft,
  Search as SearchIcon,
  FileDown,
  Share2,
  Activity,
  GitBranch,
  type LucideIcon,
} from "lucide-react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import { adminApi, type AdminUser } from "@/components/osler/admin/admin-api";
import { isEngineEnabled } from "@/lib/osler/config";
import { useCohortWorkspaceOptional } from "@/components/osler/admin/cohort-workspace";
import { withCohortParam } from "@/components/osler/admin/admin-api/cohort";

interface AdminPage {
  href: string;
  icon: LucideIcon;
  labelKey: string;
  adminOnly: boolean;
  /** System (instance-wide) surface: super admin only, outside the
   *  batch workspace — a cohort admin never sees it in the palette. */
  systemOnly?: boolean;
}

const ADMIN_PAGES: AdminPage[] = [
  { href: "/admin/dashboard", icon: LayoutDashboard, labelKey: "admin.nav.dashboard", adminOnly: true },
  { href: "/admin/content", icon: FileText, labelKey: "admin.nav.content", adminOnly: false },
  { href: "/admin/export", icon: FileDown, labelKey: "admin.nav.export", adminOnly: false },
  { href: "/admin/cards", icon: Share2, labelKey: "admin.nav.cards", adminOnly: false },
  { href: "/admin/review", icon: ClipboardList, labelKey: "admin.nav.review", adminOnly: true },
  { href: "/admin/exams", icon: GraduationCap, labelKey: "admin.nav.exams", adminOnly: true },
  { href: "/admin/tickets", icon: LifeBuoy, labelKey: "admin.nav.tickets", adminOnly: true },
  { href: "/admin/pipeline", icon: GitBranch, labelKey: "admin.nav.pipeline", adminOnly: true },
  // Health is a System analytics section; the hash primes and scrolls to it.
  { href: "/admin/analytics#health", icon: Activity, labelKey: "admin.nav.health", adminOnly: true, systemOnly: true },
  { href: "/admin/notifications", icon: Megaphone, labelKey: "admin.nav.notifications", adminOnly: true },
  { href: "/admin/users", icon: Users, labelKey: "admin.nav.users", adminOnly: true },
  { href: "/admin/analytics", icon: BarChart3, labelKey: "admin.nav.analytics", adminOnly: true, systemOnly: true },
  { href: "/admin/audit", icon: ScrollText, labelKey: "admin.nav.audit", adminOnly: true, systemOnly: true },
  { href: "/admin/email", icon: Mail, labelKey: "admin.nav.email", adminOnly: true, systemOnly: true },
  { href: "/admin/settings", icon: SettingsIcon, labelKey: "admin.settings.title", adminOnly: false },
];

export function AdminCommandPalette({
  open,
  onOpenChange,
  isAdmin,
  isSuper = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  isAdmin: boolean;
  isSuper?: boolean;
}) {
  const { t, rtl } = useI18n();
  const router = useRouter();
  const workspace = useCohortWorkspaceOptional();
  const [query, setQuery] = React.useState("");
  const [activeIdx, setActiveIdx] = React.useState(0);
  const [users, setUsers] = React.useState<AdminUser[]>([]);
  // A failed user search must not read as "no user with that name" - an admin
  // looking for an account has to know the search did not run.
  const [usersFailed, setUsersFailed] = React.useState(false);
  const [usersLoading, setUsersLoading] = React.useState(false);
  const inputRef = React.useRef<HTMLInputElement | null>(null);
  const listRef = React.useRef<HTMLDivElement | null>(null);
  const keyNavRef = React.useRef(false);

  // Reset on open.
  React.useEffect(() => {
    if (open) {
      setQuery("");
      setUsers([]);
      setActiveIdx(0);
      const id = window.setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 30);
      return () => window.clearTimeout(id);
    }
  }, [open ]);

  const q = query.trim().toLowerCase();
  const pages = React.useMemo(
    () =>
      ADMIN_PAGES
        // Exam console hidden when the exam plugin is off (engines.exam).
        .filter((p) => p.href !== "/admin/exams" || isEngineEnabled("exam"))
        .filter((p) => (isAdmin || !p.adminOnly) && (isSuper || !p.systemOnly))
        .filter(
          (p) => q.length === 0 || t(p.labelKey as never).toLowerCase().includes(q) || p.href.includes(q),
        ),
    [isAdmin, isSuper, q, t],
  );

  // Live user search (admin-only endpoint) — debounced, 5 rows max.
  React.useEffect(() => {
    if (!open || !isAdmin || q.length < 2) {
      setUsers([]);
      setUsersFailed(false);
      setUsersLoading(false);
      return;
    }
    setUsersLoading(true);
    setUsersFailed(false);
    const id = window.setTimeout(() => {
      adminApi
        .users(1, query.trim(), {}, 5)
        .then((r) => {
          setUsers(r.users ?? []);
          setUsersFailed(false);
        })
        .catch(() => {
          setUsers([]);
          setUsersFailed(true);
        })
        .finally(() => setUsersLoading(false));
    }, 300);
    return () => window.clearTimeout(id);
  }, [open, isAdmin, q, query]);

  type Row = { key: string; kind: "page" | "user"; href: string; title: string; sub?: string; Icon: LucideIcon };
  const rows: Row[] = React.useMemo(
    () => [
      ...pages.map((p) => ({
        key: p.href,
        kind: "page" as const,
        href: p.href,
        title: t(p.labelKey as never),
        Icon: p.icon,
      })),
      ...users.map((u) => ({
        key: `user:${u.id}`,
        kind: "user" as const,
        href: `/admin/users?id=${encodeURIComponent(u.id)}`,
        title: u.displayName || `@${u.username}`,
        sub: `@${u.username}`,
        Icon: Users,
      })),
    ],
    [pages, users, t],
  );

  React.useEffect(() => {
    setActiveIdx(0);
  }, [query]);

  const go = React.useCallback(
    (href: string) => {
      haptic("selection");
      onOpenChange(false);
      router.push(withCohortParam(href, workspace?.selected ?? null));
    },
    [onOpenChange, router, workspace?.selected],
  );

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      keyNavRef.current = true;
      setActiveIdx((i) => Math.min(i + 1, Math.max(rows.length - 1, 0)));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      keyNavRef.current = true;
      setActiveIdx((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const r = rows[activeIdx];
      if (r) go(r.href);
    }
  };

  React.useEffect(() => {
    if (!keyNavRef.current) return;
    keyNavRef.current = false;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-idx="${activeIdx}"]`);
    if (el) el.scrollIntoView({ block: "nearest" });
  }, [activeIdx]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="top-[15%] translate-y-0 p-0 gap-0 overflow-hidden sm:max-w-lg"
        aria-label={t("admin.search.title")}
        // A click on the header search button is captured as the opener by
        // the dialog primitive, but a Ctrl+K open has no opener — focus
        // dropped to <body> on Escape. Name the destination either way.
        onCloseAutoFocus={(event) => {
          const button = document.querySelector<HTMLElement>(
            "[data-osler-admin-search]",
          );
          if (button && button.getClientRects().length > 0) {
            event.preventDefault();
            button.focus();
          }
        }}
      >
        <DialogTitle className="sr-only">{t("admin.search.title")}</DialogTitle>
        <div className="flex items-center gap-2 border-b border-border px-3 transition-colors focus-within:border-primary">
          <SearchIcon className="size-4 text-muted-foreground shrink-0" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={t("admin.search.placeholder")}
            aria-label={t("admin.search.placeholder")}
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            className="flex-1 bg-transparent outline-none focus-visible:outline-none placeholder:text-muted-foreground text-sm h-11 min-w-0"
          />
          <kbd className="text-2xs px-1.5 py-0.5 rounded-xs border border-border text-muted-foreground shrink-0 hidden sm:inline-block">
            ESC
          </kbd>
        </div>
        <div ref={listRef} className="max-h-[50vh] min-h-[120px] overflow-y-auto osler-scroll p-2">
          {rows.length === 0 && !usersLoading ? (
            <div className="px-3 py-8 text-center text-sm text-muted-foreground">
              {q ? t("admin.search.noResults") : t("admin.search.hint")}
            </div>
          ) : (
            <div className="space-y-3">
              {pages.length > 0 && (
                <div>
                  <div className="text-2xs uppercase tracking-wider text-muted-foreground px-2 py-1.5">
                    {t("admin.search.pages")}
                  </div>
                  <div className="space-y-0.5">
                    {pages.map((p) => {
                      const idx = rows.findIndex((r) => r.key === p.href);
                      const Icon = p.icon;
                      const isActive = idx === activeIdx;
                      return (
                        <button
                          key={p.href}
                          data-idx={idx}
                          onClick={() => go(p.href)}
                          onMouseEnter={() => {
                            keyNavRef.current = false;
                            setActiveIdx(idx);
                          }}
                          className={cn(
                            "w-full text-start px-2 py-2 rounded-lg transition-colors flex items-center gap-3",
                            isActive ? "bg-primary/10 text-foreground" : "hover:bg-muted/60",
                          )}
                        >
                          <span className="size-7 rounded-lg bg-muted/60 flex items-center justify-center shrink-0">
                            <Icon className="size-3.5 text-muted-foreground" />
                          </span>
                          <span className="flex-1 min-w-0 text-sm font-medium truncate">{t(p.labelKey as never)}</span>
                          {isActive && <CornerDownLeft className={cn("size-3.5 text-muted-foreground shrink-0", rtl && "rtl-flip-x")} />}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
              {isAdmin && (users.length > 0 || usersLoading || q.length >= 2) && (
                <div>
                  <div className="text-2xs uppercase tracking-wider text-muted-foreground px-2 py-1.5">
                    {t("admin.search.users")}
                  </div>
                  {usersLoading && users.length === 0 ? (
                    <div className="space-y-2 p-1">
                      {[0, 1].map((i) => (
                        <div key={i} className="flex items-center gap-3 rounded-md px-2 py-2">
                          <Skeleton className="size-7 rounded-lg shrink-0" />
                          <Skeleton className="h-3.5 w-1/2" />
                        </div>
                      ))}
                    </div>
                  ) : usersFailed ? (
                    <div className="px-3 py-3 text-xs text-destructive">{t("admin.search.usersFailed")}</div>
                  ) : users.length === 0 ? (
                    <div className="px-3 py-3 text-xs text-muted-foreground">{t("admin.search.noUsers")}</div>
                  ) : (
                    <div className="space-y-0.5">
                      {users.map((u) => {
                        const idx = rows.findIndex((r) => r.key === `user:${u.id}`);
                        const isActive = idx === activeIdx;
                        return (
                          <button
                            key={u.id}
                            data-idx={idx}
                            onClick={() => go(`/admin/users?id=${encodeURIComponent(u.id)}`)}
                            onMouseEnter={() => {
                              keyNavRef.current = false;
                              setActiveIdx(idx);
                            }}
                            className={cn(
                              "w-full text-start px-2 py-2 rounded-lg transition-colors flex items-center gap-3",
                              isActive ? "bg-primary/10 text-foreground" : "hover:bg-muted/60",
                            )}
                          >
                            <span className="size-7 rounded-full bg-gradient-to-br from-primary/80 to-primary/40 flex items-center justify-center text-xs font-semibold text-primary-foreground shrink-0">
                              {(u.displayName || u.username).slice(0, 2).toUpperCase()}
                            </span>
                            <span className="flex-1 min-w-0">
                              <span className="block text-sm font-medium truncate">{u.displayName || `@${u.username}`}</span>
                              <span className="block text-xs text-muted-foreground truncate"><bdi>@{u.username}</bdi></span>
                            </span>
                            {isActive && <CornerDownLeft className={cn("size-3.5 text-muted-foreground shrink-0", rtl && "rtl-flip-x")} />}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
