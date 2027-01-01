"use client";

import * as React from "react";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Search, ChevronLeft, ChevronRight, ChevronDown, Check, CreditCard, Filter, KeyRound, Eye, MoreVertical, ShieldCheck, Trash2, UserRound, Loader2, X } from "lucide-react";
import { m as Motion } from "framer-motion";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import { MOTION_TRANSITION } from "@/lib/osler/motion";
import { adminApi, errText, type AdminUser, type AdminGuest, type AdminUsersFilter } from "@/components/osler/admin/admin-api";
import { Label } from "@/components/ui/label";
import { EmptyState, SectionHeading } from "@/components/osler/ui-primitives";
import { OptInBlock, useAutoPrime } from "@/components/osler/admin/opt-in-data";
import { useAdminSettings } from "@/components/osler/admin/admin-settings-context";
import { useToast } from "@/hooks/use-toast";
import { dateLocale } from "@/lib/osler/i18n";

import type { Role } from "@/lib/osler/roles";
import { isAdminRole, ROLES } from "@/lib/osler/roles";

const ROLE_COLOR: Record<Role, string> = {
  admin: "bg-primary-soft text-primary border-primary/30",
  content_admin: "bg-warning-soft text-warning border-warning/30",
  student: "bg-muted text-muted-foreground border-border",
};

const ROLE_AVATAR_RING: Record<Role, string> = {
  admin: "border-primary/40",
  content_admin: "border-warning/40",
  student: "border-border",
};

function RoleBadge({ role }: { role: string }) {
  const { t } = useI18n();
  const label = t(`admin.users.roles.${role}` as any) ?? role;
  return (
    <span className={cn("inline-flex items-center rounded-full border px-2 py-0.5 text-2xs font-medium", ROLE_COLOR[role as Role] ?? ROLE_COLOR.student)}>
      {label}
    </span>
  );
}

/** Small labeled select for the users filter bar — label sits above the
 *  trigger so the active choice stays readable at a glance. */
function FilterSelect({
  id,
  label,
  value,
  onChange,
  options,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: Array<{ value: string; label: string }>;
}) {
  return (
    <div className="flex min-w-[calc(50%-0.375rem)] flex-1 flex-col gap-1 sm:min-w-0 sm:flex-none">
      <Label htmlFor={id} className="text-2xs font-medium uppercase tracking-wider text-muted-foreground">
        {label}
      </Label>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger id={id} size="sm" className="h-11 w-full min-w-28 sm:h-8 sm:w-auto">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((o) => (
            <SelectItem key={o.value} value={o.value}>
              {o.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

/** Tri-state (all / yes / no) wrapper over FilterSelect for boolean filters. */
function TriFilterSelect({
  id,
  label,
  value,
  onChange,
  anyLabel,
  yesLabel,
  noLabel,
}: {
  id: string;
  label: string;
  value: boolean | undefined;
  onChange: (v: boolean | undefined) => void;
  anyLabel: string;
  yesLabel: string;
  noLabel: string;
}) {
  return (
    <FilterSelect
      id={id}
      label={label}
      value={value === undefined ? "all" : value ? "yes" : "no"}
      onChange={(v) => onChange(v === "all" ? undefined : v === "yes")}
      options={[
        { value: "all", label: anyLabel },
        { value: "yes", label: yesLabel },
        { value: "no", label: noLabel },
      ]}
    />
  );
}

function AvatarInitials({ name, role }: { name: string; role: string }) {
  return (
    <div
      className={cn(
        "size-9 rounded-full border bg-primary/10 text-primary flex items-center justify-center text-xs font-bold shrink-0",
        ROLE_AVATAR_RING[role as Role] ?? ROLE_AVATAR_RING.student,
      )}
      aria-hidden
    >
      {name.slice(0, 2).toUpperCase()}
    </div>
  );
}

export function UsersTable() {
  const { t, rtl, lang } = useI18n();
  const { toast } = useToast();
  const { settings } = useAdminSettings();
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [total, setTotal] = useState(0);
  const [guests, setGuests] = useState<AdminGuest[]>([]);
  const [guestTotal, setGuestTotal] = useState(0);
  const [guestPage, setGuestPage] = useState(1);
  const [guestLoading, setGuestLoading] = useState(false);
  const [page, setPage] = useState(1);
  const [q, setQ] = useState("");
  const [debouncedQ, setDebouncedQ] = useState("");
  const [filters, setFilters] = useState<AdminUsersFilter>({});
  // Mobile-only: the filter block collapses behind a toggle (see the filter
  // row). Desktop ignores this entirely via the `md:flex` classes.
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  // Deferred: no users/guest query fires until OptInBlock is clicked.
  const [primed, setPrimed] = useState(false);
  // A failed first load shows a retry prompt instead of an empty state that
  // would falsely imply nobody is registered.
  const [failed, setFailed] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<AdminUser | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [roleTarget, setRoleTarget] = useState<{ user: AdminUser; role: Role } | null>(null);
  const [resetTarget, setResetTarget] = useState<AdminUser | null>(null);
  const [newPassword, setNewPassword] = useState("");
  const [resetting, setResetting] = useState(false);
  // Page size is an admin preference; the Worker clamps it server-side too.
  // Changing it while on a later page would otherwise strand the view on an
  // empty page, so jump back to the first.
  const rawPageSize = settings.pageSize;
  // A hand-edited localStorage value (0, negative, NaN) would otherwise reach
  // the API as `limit` and break pagination math below.
  const pageSize = Number.isFinite(rawPageSize) && rawPageSize > 0 ? Math.min(100, Math.floor(rawPageSize)) : 25;
  React.useEffect(() => { setPage(1); setGuestPage(1); }, [pageSize]);
  // After deleting the last row on a page, totalPages shrinks — clamp the
  // page back into range so the view doesn't strand on an empty page.
  React.useEffect(() => {
    if (total > 0 && (page - 1) * pageSize >= total) setPage(Math.max(1, Math.ceil(total / pageSize)));
  }, [total, page, pageSize]);

  React.useEffect(() => {
    if (guestTotal > 0 && (guestPage - 1) * pageSize >= guestTotal) setGuestPage(Math.max(1, Math.ceil(guestTotal / pageSize)));
  }, [guestTotal, guestPage, pageSize]);

  // Debounce search
  useEffect(() => {
    const t = setTimeout(() => { setDebouncedQ(q); setPage(1); setGuestPage(1); }, 350);
    return () => clearTimeout(t);
  }, [q]);

  const updateFilters = useCallback((patch: Partial<AdminUsersFilter>) => {
    haptic("selection");
    setFilters((prev) => ({ ...prev, ...patch }));
    setPage(1);
  }, []);

  const clearFilters = useCallback(() => {
    haptic("selection");
    setFilters({});
    setPage(1);
  }, []);

  const activeFilterCount =
    (filters.role ? 1 : 0) +
    (filters.hasPassword !== undefined ? 1 : 0) +
    (filters.hasGoogle !== undefined ? 1 : 0) +
    (filters.hasEmail !== undefined ? 1 : 0) +
    (filters.hasKey !== undefined ? 1 : 0) +
    (filters.verified !== undefined ? 1 : 0);

  const guestPageRef = React.useRef(1);
  guestPageRef.current = guestPage;
  const load = useCallback(() => {
    setLoading(true);
    adminApi.users(page, debouncedQ, filters, pageSize, guestPageRef.current)
      .then((r) => { setUsers(r.users); setTotal(r.total); setGuests(r.guests ?? []); setGuestTotal(r.guestTotal ?? 0); setFailed(false); })
      .catch((err) => {
        setFailed(true);
        toast({ title: t("admin.toast.failedLoadUsers"), description: errText(err), variant: "destructive" });
      })
      .finally(() => setLoading(false));
  }, [page, debouncedQ, filters, pageSize]);

  useEffect(() => {
    if (!primed) return;
    load();
  }, [load, primed]);

  const loadGuests = useCallback((nextGuestPage: number) => {
    setGuestLoading(true);
    adminApi.users(page, debouncedQ, filters, pageSize, nextGuestPage, true)
      .then((r) => { setGuests(r.guests ?? []); setGuestTotal(r.guestTotal ?? 0); setGuestPage(r.guestPage ?? nextGuestPage); })
      .catch((err) => toast({ title: t("admin.toast.failedLoadUsers"), description: errText(err), variant: "destructive" }))
      .finally(() => setGuestLoading(false));
  }, [page, debouncedQ, filters, pageSize, t, toast]);

  useAutoPrime(() => setPrimed(true));
  if (!primed || failed) {
    return <OptInBlock icon={UserRound} title={t("admin.users.title")} busy={loading} failed={primed} onAction={() => (primed ? load() : setPrimed(true))} />;
  }

  async function changeRole(user: AdminUser, role: Role) {
    haptic("selection");
    try {
      const updated = await adminApi.updateUser(user.id, { role });
      setUsers((prev) => prev.map((u) => u.id === updated.id ? updated : u));
      toast({ title: t("admin.users.changeRole"), description: `${user.displayName} → ${t(`admin.users.roles.${role}` as any)}` });
    } catch (err) {
      toast({ title: t("admin.toast.failedUpdateRole"), description: errText(err), variant: "destructive" });
    } finally {
      setRoleTarget(null);
    }
  }

  async function confirmDelete() {
    // One delete per click: a second one hits a user that is already gone and
    // reports "failed to delete" over a delete that worked.
    if (!deleteTarget || deleting) return;
    haptic("warning");
    setDeleting(true);
    try {
      await adminApi.deleteUser(deleteTarget.id);
      setUsers((prev) => prev.filter((u) => u.id !== deleteTarget.id));
      setTotal((n) => n - 1);
      // The outcome, not the button label that was just pressed.
      toast({ title: t("admin.users.deleted") });
      setDeleteTarget(null);
    } catch (err) {
      toast({ title: t("admin.toast.failedDeleteUser"), description: errText(err), variant: "destructive" });
    } finally {
      setDeleting(false);
    }
  }

  async function confirmReset() {
    if (!resetTarget) return;
    haptic("light");
    setResetting(true);
    try {
      await adminApi.resetUserPassword(resetTarget.id, newPassword);
      toast({ title: t("admin.users.resetSuccess") });
      setResetTarget(null);
      setNewPassword("");
    } catch (err) {
      toast({ title: t("admin.toast.failedResetPassword"), description: errText(err), variant: "destructive" });
    } finally {
      setResetting(false);
    }
  }

  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const pageFrom = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const pageTo = Math.min(page * pageSize, total);

  return (
    <>
      {/* Search + count */}
      <div className="mb-4 flex items-center gap-3 flex-wrap">
        <div className="relative flex-1 min-w-0 w-full sm:w-auto sm:max-w-xs">
          <Search className="absolute start-3 top-1/2 -translate-y-1/2 size-4 text-muted-foreground pointer-events-none" />
          <Input
            id="admin-users-search"
            placeholder={t("admin.users.search")}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            className="ps-9"
            aria-label={t("admin.users.search")}
          />
        </div>
        <span className="text-sm text-muted-foreground tabular-nums flex items-center gap-1.5">
          {loading && users.length > 0 && (
            <Loader2 className="size-3.5 animate-spin" aria-hidden />
          )}
          {t("admin.users.total", { n: String(total) })}
          {guestTotal > 0 && (
            <span className="ms-2">· {t("admin.users.guestsCount", { n: String(guestTotal) })}</span>
          )}
        </span>
      </div>

      {/* Attribute filters + sort — server-side via GET /v1/admin/users params.
          Seven stacked selects pushed the list entirely below the fold on a
          phone, so on small screens they collapse behind a toggle that carries
          the active count. Desktop keeps them inline. */}
      <div className="mb-2 md:hidden">
        <Button
          variant="outline"
          size="sm"
          className="w-full justify-between"
          aria-expanded={filtersOpen}
          aria-controls="admin-users-filters"
          onClick={() => { haptic("selection"); setFiltersOpen((o) => !o); }}
        >
          <span className="flex items-center gap-2">
            <Filter className="size-3.5" />
            {t("admin.users.filters.title")}
            {activeFilterCount > 0 && (
              <span className="rounded-full bg-primary-soft px-1.5 py-0.5 text-2xs font-medium text-foreground">
                {activeFilterCount}
              </span>
            )}
          </span>
          <ChevronDown className={cn("size-3.5 transition-transform", filtersOpen && "rotate-180")} />
        </Button>
      </div>

      <div id="admin-users-filters" className={cn(
        "mb-4 flex flex-wrap items-end gap-x-3 gap-y-2",
        filtersOpen ? "flex" : "hidden md:flex",
      )}>
        <FilterSelect
          id="admin-users-filter-role"
          label={t("admin.users.filters.role")}
          value={filters.role ?? "all"}
          onChange={(v) => updateFilters({ role: (v === "all" ? undefined : v) as AdminUsersFilter["role"] })}
          options={[
            { value: "all", label: t("common.all") },
            { value: "student", label: t("admin.users.roles.student" as any) },
            { value: "content_admin", label: t("admin.users.roles.content_admin" as any) },
            { value: "admin", label: t("admin.users.roles.admin" as any) },
          ]}
        />
        <TriFilterSelect
          id="admin-users-filter-password"
          label={t("admin.users.filters.password")}
          value={filters.hasPassword}
          onChange={(v) => updateFilters({ hasPassword: v })}
          anyLabel={t("common.all")}
          yesLabel={t("admin.users.filters.passwordYes")}
          noLabel={t("admin.users.filters.passwordNo")}
        />
        <TriFilterSelect
          id="admin-users-filter-google"
          label={t("admin.users.filters.google")}
          value={filters.hasGoogle}
          onChange={(v) => updateFilters({ hasGoogle: v })}
          anyLabel={t("common.all")}
          yesLabel={t("admin.users.filters.googleYes")}
          noLabel={t("admin.users.filters.googleNo")}
        />
        <TriFilterSelect
          id="admin-users-filter-email"
          label={t("admin.users.filters.email")}
          value={filters.hasEmail}
          onChange={(v) => updateFilters({ hasEmail: v })}
          anyLabel={t("common.all")}
          yesLabel={t("admin.users.filters.emailYes")}
          noLabel={t("admin.users.filters.emailNo")}
        />
        <TriFilterSelect
          id="admin-users-filter-key"
          label={t("admin.users.filters.apiKey")}
          value={filters.hasKey}
          onChange={(v) => updateFilters({ hasKey: v })}
          anyLabel={t("common.all")}
          yesLabel={t("admin.users.filters.apiKeyYes")}
          noLabel={t("admin.users.filters.apiKeyNo")}
        />
        <TriFilterSelect
          id="admin-users-filter-verified"
          label={t("admin.users.filters.verified")}
          value={filters.verified}
          onChange={(v) => updateFilters({ verified: v })}
          anyLabel={t("common.all")}
          yesLabel={t("admin.users.filters.verifiedYes")}
          noLabel={t("admin.users.filters.verifiedNo")}
        />
        <FilterSelect
          id="admin-users-sort"
          label={t("admin.users.sort.label")}
          value={filters.sort ?? "newest"}
          onChange={(v) => updateFilters({ sort: v as NonNullable<AdminUsersFilter["sort"]> })}
          options={[
            { value: "newest", label: t("admin.users.sort.newest") },
            { value: "oldest", label: t("admin.users.sort.oldest") },
            { value: "username", label: t("admin.users.sort.username") },
            { value: "name", label: t("admin.users.sort.name") },
            { value: "updated", label: t("admin.users.sort.updated") },
          ]}
        />
        {activeFilterCount > 0 && (
          <Button variant="ghost" size="sm" onClick={clearFilters} className="mb-px h-8 text-xs">
            <X className="size-3.5 me-1" />
            {t("admin.users.filters.clear", { n: String(activeFilterCount) })}
          </Button>
        )}
      </div>

      {loading && users.length === 0 ? (
        <div className="space-y-2" aria-busy="true">
          {[0, 1, 2, 3, 4].map((i) => (
            <div key={i} className="rounded-xl border border-border bg-card p-3 flex items-center gap-3">
              <Skeleton className="size-9 rounded-full shrink-0" />
              <div className="flex-1 space-y-1.5">
                <Skeleton className="h-3.5 w-40" />
                <Skeleton className="h-3 w-56" />
              </div>
              <Skeleton className="h-5 w-16 rounded-full" />
              <Skeleton className="size-7 rounded-md" />
            </div>
          ))}
        </div>
      ) : users.length === 0 ? (
        <EmptyState
          icon={Search}
          title={t("admin.users.empty.title")}
          description={t("admin.users.empty.desc")}
        />
      ) : (
        <div className="space-y-2">
          {users.map((user, i) => {
            const detailHref = `/admin/users?id=${encodeURIComponent(user.id)}`;
            return (
              <Motion.div
                key={user.id}
                initial={{ opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ ...MOTION_TRANSITION.quick, delay: Math.min(i * 0.03, 0.3) }}
                className="group rounded-xl border border-border bg-card hover:border-primary/40 hover:shadow-e2 transition-[border-color,box-shadow,background-color,transform,width]"
              >
                <div className="flex items-center gap-3 p-3">
                  {/* Main hit target — opens the detail view */}
                  <Link
                    href={detailHref}
                    className="flex items-center gap-3 min-w-0 flex-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 rounded-xl"
                  >
                    <AvatarInitials name={user.displayName} role={user.role} />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-medium transition-colors group-hover:text-primary" title={user.displayName}>
                        {user.displayName}
                      </div>
                      <div className="truncate text-xs text-muted-foreground" title={`@${user.username}${user.email ? ` · ${user.email}` : ""}`}>
                        <bdi>@{user.username}</bdi>
                        {user.email && <span className="hidden sm:inline"> · <bdi>{user.email}</bdi></span>}
                        <span className="sm:hidden"> · </span>
                        <span className="sm:hidden"><bdi>{new Date(user.createdAt).toLocaleDateString(dateLocale(lang))}</bdi></span>
                      </div>
                    </div>
                    <RoleBadge role={user.role} />
                  </Link>

                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        variant="ghost"
                        size="iconSm"
                        className="size-11 sm:size-7"
                        aria-label={t("admin.users.moreActions")}
                        title={t("admin.users.moreActions")}
                      >
                        <MoreVertical className="size-4" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-48">
                      <DropdownMenuItem asChild>
                        <Link href={detailHref}>
                          <Eye className="me-2 size-3.5" />
                          {t("admin.users.view")}
                        </Link>
                      </DropdownMenuItem>
                      <DropdownMenuItem asChild>
                        <Link href={`${detailHref}#paid-access`}>
                          <CreditCard className="me-2 size-3.5" />
                          {t("admin.users.paidAccess")}
                        </Link>
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                      <DropdownMenuLabel>{t("admin.users.changeRole")}</DropdownMenuLabel>
                      {(ROLES as readonly Role[]).map((r) => (
                        <DropdownMenuItem
                          key={r}
                          disabled={user.role === r}
                          onClick={() => { haptic("selection"); setRoleTarget({ user, role: r }); }}
                        >
                          <ShieldCheck className="me-2 size-3.5" />
                          {t(`admin.users.roles.${r}` as any)}
                          {user.role === r && <Check className="ms-auto size-3.5 text-muted-foreground" aria-hidden />}
                        </DropdownMenuItem>
                      ))}
                      <DropdownMenuSeparator />
                      <DropdownMenuItem onClick={() => { setNewPassword(""); setResetTarget(user); }}>
                        <KeyRound className="me-2 size-3.5" />
                        {t("admin.users.resetPassword")}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        className="text-destructive focus:text-destructive data-[variant=destructive]:*:[svg]:!text-destructive [&_svg]:!text-destructive"
                        onClick={() => setDeleteTarget(user)}
                      >
                        <Trash2 className="me-2 size-3.5" />
                        {t("admin.users.deleteUser")}
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              </Motion.div>
            );
          })}
        </div>
      )}

      {/* Pagination */}
      {totalPages > 1 && (
        <div className="mt-4 flex items-center justify-center gap-2">
          <Button variant="outline" size="iconSm" className="size-11 sm:size-9" onClick={() => { haptic("selection"); setPage((p) => Math.max(1, p - 1)); }} disabled={page === 1} aria-label={t("common.previous")}>
            <ChevronLeft className={cn("size-4", rtl && "rtl-flip-x")} />
          </Button>
          <span className="text-sm text-muted-foreground tabular-nums">
            <span className="hidden sm:inline">
              {t("admin.users.showing", { from: String(pageFrom), to: String(pageTo), n: String(total) })}
            </span>
            <span className="sm:hidden">{page} / {totalPages}</span>
          </span>
          <Button variant="outline" size="iconSm" className="size-11 sm:size-9" onClick={() => { haptic("selection"); setPage((p) => Math.min(totalPages, p + 1)); }} disabled={page === totalPages} aria-label={t("common.next")}>
            <ChevronRight className={cn("size-4", rtl && "rtl-flip-x")} />
          </Button>
        </div>
      )}

      {/* Guests — local-only sessions reported by name (no account, no
          actions). Shown whenever any guest has reported presence. */}
      {guestTotal > 0 && (
        <div className="mt-6">
          <SectionHeading icon={UserRound}>
            {t("admin.users.guestsCount", { n: String(guestTotal) })}
          </SectionHeading>
          <div className="space-y-2">
            {guests.map((guest, i) => (
              <Motion.div
                key={guest.aid}
                initial={{ opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ ...MOTION_TRANSITION.quick, delay: Math.min(i * 0.03, 0.3) }}
                className="rounded-xl border border-border bg-card"
              >
                <div className="flex items-center gap-3 p-3">
                  <AvatarInitials name={guest.displayName} role="student" />
                  <div className="min-w-0 flex-1">
                    <div className="font-medium text-sm truncate">
                      {guest.displayName}
                    </div>
                    <div className="text-xs text-muted-foreground truncate">
                      {t("admin.users.lastSeen", { date: new Date(guest.lastSeenAt).toLocaleDateString(dateLocale(lang)) })}
                      {" · "}
                      {t("admin.users.answeredCount", { n: String(guest.answers) })}
                    </div>
                  </div>
                  <span className="inline-flex items-center rounded-full border px-2 py-0.5 text-2xs font-medium bg-info-soft text-info border-info/30 shrink-0">
                    {t("admin.users.guestBadge")}
                  </span>
                </div>
              </Motion.div>
            ))}
          </div>
          {guestTotal > pageSize && (
            <div className="mt-4 flex items-center justify-center gap-2">
              <Button variant="outline" size="iconSm" className="size-11 sm:size-9" onClick={() => { haptic("selection"); loadGuests(Math.max(1, guestPage - 1)); }} disabled={guestPage === 1 || guestLoading} aria-label={t("common.previous")}>
                <ChevronLeft className={cn("size-4", rtl && "rtl-flip-x")} />
              </Button>
              <span className="text-sm text-muted-foreground tabular-nums">
                <span className="hidden sm:inline">
                  {t("admin.users.showing", { from: String((guestPage - 1) * pageSize + 1), to: String(Math.min(guestTotal, guestPage * pageSize)), n: String(guestTotal) })}
                </span>
                <span className="sm:hidden">{guestPage} / {Math.ceil(guestTotal / pageSize)}</span>
              </span>
              <Button variant="outline" size="iconSm" className="size-11 sm:size-9" onClick={() => { haptic("selection"); loadGuests(Math.min(Math.ceil(guestTotal / pageSize), guestPage + 1)); }} disabled={guestPage >= Math.ceil(guestTotal / pageSize) || guestLoading} aria-label={t("common.next")}>
                <ChevronRight className={cn("size-4", rtl && "rtl-flip-x")} />
              </Button>
            </div>
          )}
        </div>
      )}

      {/* Reset password dialog */}
      <AlertDialog open={!!resetTarget} onOpenChange={(o) => { if (!o) { setResetTarget(null); setNewPassword(""); }}}>
        <AlertDialogContent className="p-4 sm:p-6">
          <AlertDialogHeader>
            <AlertDialogTitle>{t("admin.users.resetPassword")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("admin.users.resetSubtitle", { name: resetTarget?.displayName ?? "" })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="py-3">
            <Label htmlFor="reset-password" className="text-sm font-medium">{t("admin.users.newPassword")}</Label>
            <Input
              id="reset-password"
              type="password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              placeholder={t("admin.users.passwordPlaceholder")}
              className="mt-1.5"
              autoFocus
            />
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => { setNewPassword(""); }}>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              disabled={newPassword.length < 8 || resetting}
              onClick={confirmReset}
            >
              {resetting ? t("common.loading") : t("admin.users.resetPassword")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Delete confirmation dialog */}
      <AlertDialog open={!!deleteTarget} onOpenChange={(o) => !o && setDeleteTarget(null)}>
        <AlertDialogContent className="p-4 sm:p-6">
          <AlertDialogHeader>
            <AlertDialogTitle>{t("admin.users.deleteUser")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("admin.users.deleteConfirm", { name: deleteTarget?.displayName ?? "" })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={confirmDelete}
              disabled={deleting}
              className={buttonVariants({ variant: "destructive" })}
            >
              {t("admin.users.deleteUser")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Role change confirmation — privilege grants are one click away in
          the row menu, so they confirm like every other consequential act. */}
      <AlertDialog open={!!roleTarget} onOpenChange={(o) => !o && setRoleTarget(null)}>
        <AlertDialogContent className="p-4 sm:p-6">
          <AlertDialogHeader>
            <AlertDialogTitle>{t("admin.users.confirmRoleTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("admin.users.confirmRoleBody", {
                name: roleTarget?.user.displayName ?? "",
                role: roleTarget ? t(`admin.users.roles.${roleTarget.role}` as any) : "",
              })}
              {isAdminRole(roleTarget?.role) && ` ${t("admin.users.confirmRoleAdminWarn")}`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => roleTarget && void changeRole(roleTarget.user, roleTarget.role)}
              className={isAdminRole(roleTarget?.role) ? buttonVariants({ variant: "destructive" }) : undefined}
            >
              {t("admin.users.confirmRoleAction")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

