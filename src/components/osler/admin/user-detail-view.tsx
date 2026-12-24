"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import {
  User,
  Shield,
  Calendar,
  AtSign,
  Mail,
  ShieldCheck,
  BookOpen,
  BrainCircuit,
  Monitor,
  ScrollText,
  KeyRound,
  Trash2,
  Check,
  RefreshCw,
  ChevronDown,
  MailCheck,
  Loader2,
  Activity,
  Layers,
  History,
  StickyNote,
  Highlighter,
  Bookmark,
  MonitorPlay,
  Trophy,
  GraduationCap,
  Settings2,
  type LucideIcon,
} from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import {
  adminApi,
  errText,
  type AdminUserDetail,
  type UserProgressSummary,
  type AdminSession,
} from "@/components/osler/admin/admin-api";
import { SectionHeading, LoadingState, EmptyState, StatTile, AnimatedDisclosure } from "@/components/osler/ui-primitives";
import { useToast } from "@/hooks/use-toast";
import { dateLocale } from "@/lib/osler/i18n";
import { formatPercent } from "@/lib/number-format";

interface UserDetailViewProps {
  userId: string;
}

/** Sync-kind metadata for the activity grid — one entry per SYNC_KIND the
 *  progress endpoint can report. Icons/colors are display-only. */
const KIND_META: Array<{
  kind: string;
  icon: LucideIcon;
  color: "primary" | "success" | "warning" | "destructive" | "info";
}> = [
  { kind: "qbank", icon: BookOpen, color: "primary" },
  { kind: "flashcards", icon: Layers, color: "info" },
  { kind: "sessions", icon: History, color: "success" },
  { kind: "notes", icon: StickyNote, color: "warning" },
  { kind: "articleHighlights", icon: Highlighter, color: "primary" },
  { kind: "bookmarks", icon: Bookmark, color: "info" },
  { kind: "videos", icon: MonitorPlay, color: "success" },
  { kind: "videoProgress", icon: Monitor, color: "info" },
  { kind: "achievements", icon: Trophy, color: "warning" },
  { kind: "settings", icon: Settings2, color: "primary" },
];

export function UserDetailView({ userId }: UserDetailViewProps) {
  const { t, lang } = useI18n();
  const router = useRouter();
  const { toast } = useToast();

  const [user, setUser] = React.useState<AdminUserDetail | null>(null);
  // Heavy sections lazy-load on first expand — the mount fetch only pulls
  // the account record (content list rides along). Progress reads every
  // sync doc; sessions hits a second table. Neither runs until opened.
  const [progress, setProgress] = React.useState<UserProgressSummary | null>(null);
  const [progressLoading, setProgressLoading] = React.useState(false);
  const [progressOpen, setProgressOpen] = React.useState(false);
  const [sessions, setSessions] = React.useState<AdminSession[]>([]);
  const [sessionsLoading, setSessionsLoading] = React.useState(false);
  const [sessionsLoaded, setSessionsLoaded] = React.useState(false);
  const [sessionsOpen, setSessionsOpen] = React.useState(false);
  const [contentOpen, setContentOpen] = React.useState(false);
  const [examsOpen, setExamsOpen] = React.useState(false);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [clearKeyOpen, setClearKeyOpen] = React.useState(false);
  const [clearing, setClearing] = React.useState(false);
  const [resetOpen, setResetOpen] = React.useState(false);
  const [newPassword, setNewPassword] = React.useState("");
  const [resetting, setResetting] = React.useState(false);
  const [deleteOpen, setDeleteOpen] = React.useState(false);
  const [deleting, setDeleting] = React.useState(false);
  const [roleConfirm, setRoleConfirm] = React.useState<string | null>(null);
  const [moveOpen, setMoveOpen] = React.useState(false);
  const [moveTarget, setMoveTarget] = React.useState("");
  const [moveReason, setMoveReason] = React.useState("");
  const [moving, setMoving] = React.useState(false);
  const [reloadSeq, setReloadSeq] = React.useState(0);
  // Lazy-section fetch failures, kept apart from "empty" so the panels can
  // say so and offer a retry.
  const [progressError, setProgressError] = React.useState(false);
  const [sessionsError, setSessionsError] = React.useState(false);
  const [verifying, setVerifying] = React.useState(false);

  async function toggleEmailVerification() {
    if (!user || !user.email) return;
    haptic("light");
    setVerifying(true);
    const next = !user.emailVerified;
    try {
      await adminApi.setUserEmailVerified(user.id, next);
      setUser((prev) => (prev ? { ...prev, emailVerified: next } : prev));
      toast({ title: next ? t("admin.userDetail.field.emailVerifiedToast") : t("admin.userDetail.field.emailUnverifiedToast") });
    } catch (err) {
      toast({ title: t("admin.userDetail.field.emailVerifyFailed"), description: errText(err), variant: "destructive" });
    } finally {
      setVerifying(false);
    }
  }

  async function changeRole(role: string) {
    if (!user || role === user.role) return;
    haptic("selection");
    try {
      const updated = await adminApi.updateUser(user.id, { role });
      setUser((prev) => (prev ? { ...prev, role: updated.role } : prev));
      toast({ title: t("admin.users.changeRole"), description: `${updated.displayName} → ${t(`admin.users.roles.${role}` as any)}` });
    } catch (err) {
      toast({ title: t("admin.toast.failedUpdateRole"), description: errText(err), variant: "destructive" });
    } finally {
      setRoleConfirm(null);
    }
  }

  /** Move the student to another cohort. The Worker refuses the move while an
   *  attempt is open on an exam in the current cohort, and its message names
   *  the exam and what clears it, so the refusal is shown as written rather
   *  than flattened into "failed". */
  async function moveCohort() {
    if (!user || moving) return;
    const target = moveTarget.trim();
    if (!target || target === (user.cohortId ?? "default")) { setMoveOpen(false); return; }
    haptic("warning");
    setMoving(true);
    try {
      const updated = await adminApi.updateUser(user.id, {
        cohortId: target,
        reason: moveReason.trim() || undefined,
      });
      setUser((prev) => (prev ? { ...prev, cohortId: updated.cohortId ?? target } : prev));
      const delta = updated.cohortMove;
      const parts: string[] = [];
      if (delta) {
        const free = t("admin.userDetail.cohort.free");
        if (delta.planFrom !== delta.planTo) {
          parts.push(t("admin.userDetail.cohort.planChanged", { from: delta.planFrom ?? free, to: delta.planTo ?? free }));
        }
        if (delta.packsLost.length > 0) parts.push(t("admin.userDetail.cohort.packsLost", { packs: delta.packsLost.join(", ") }));
        if (delta.packsGained.length > 0) parts.push(t("admin.userDetail.cohort.packsGained", { packs: delta.packsGained.join(", ") }));
      }
      toast({
        title: t("admin.userDetail.cohort.moved", { cohort: target }),
        description: parts.length > 0 ? parts.join(" · ") : t("admin.userDetail.cohort.noChange"),
      });
      setMoveOpen(false);
      setMoveReason("");
    } catch (err) {
      toast({
        title: t("admin.userDetail.cohort.moveRefused"),
        description: errText(err),
        variant: "destructive",
      });
    } finally {
      setMoving(false);
    }
  }

  async function confirmReset() {
    if (!user) return;
    haptic("light");
    setResetting(true);
    try {
      await adminApi.resetUserPassword(user.id, newPassword);
      toast({ title: t("admin.users.resetSuccess") });
      setResetOpen(false);
      setNewPassword("");
    } catch (err) {
      toast({ title: t("admin.toast.failedResetPassword"), description: errText(err), variant: "destructive" });
    } finally {
      setResetting(false);
    }
  }

  async function confirmDelete() {
    if (!user || deleting) return;
    haptic("warning");
    setDeleting(true);
    try {
      await adminApi.deleteUser(user.id);
      // The action label says "Delete user"; after it succeeded the toast has
      // to report the outcome, not repeat the button.
      toast({ title: t("admin.users.deleted") });
      router.push("/admin/users");
    } catch (err) {
      toast({ title: t("admin.toast.failedDeleteUser"), description: errText(err), variant: "destructive" });
      setDeleting(false);
    }
  }

  React.useEffect(() => {
    setLoading(true);
    setError(null);
    // Reset lazy sections when switching users so a new account never
    // flashes the previous one's progress/sessions.
    setProgress(null);
    setProgressOpen(false);
    setSessions([]);
    setSessionsLoaded(false);
    setSessionsOpen(false);
    setContentOpen(false);
    setProgressError(false);
    setSessionsError(false);
    adminApi.getUser(userId)
      .then(setUser)
      .catch(() => setError(t("admin.userDetail.loadFailed")))
      .finally(() => setLoading(false));
  }, [userId, t, reloadSeq]);

  function handleProgressOpenChange(open: boolean) {
    haptic("selection");
    setProgressOpen(open);
    if (open && !progress && !progressLoading) {
      setProgressLoading(true);
      adminApi.getUserProgress(userId)
        .then(setProgress)
        // A failed fetch used to resolve to `null`, which renders as "no
        // progress recorded" — indistinguishable from a real zero. Track the
        // failure so the panel can offer a retry.
        .catch(() => setProgressError(true))
        .finally(() => setProgressLoading(false));
    }
  }

  function handleSessionsOpenChange(open: boolean) {
    haptic("selection");
    setSessionsOpen(open);
    if (open && !sessionsLoaded && !sessionsLoading) {
      setSessionsLoading(true);
      adminApi.userSessions(userId)
        .then((r) => {
          setSessions(r.sessions);
          setSessionsLoaded(true);
        })
        .catch(() => setSessionsError(true))
        .finally(() => setSessionsLoading(false));
    }
  }

  async function handleClearKey() {
    if (!user) return;
    haptic("warning");
    setClearing(true);
    try {
      await adminApi.clearUserGeminiKey(user.id);
      setUser((prev) => (prev ? { ...prev, hasGeminiKey: false, geminiModel: null, geminiMaxWait: null } : prev));
      toast({ title: t("admin.userDetail.gemini.cleared") });
      setClearKeyOpen(false);
    } catch (err) {
      toast({ title: t("admin.userDetail.gemini.clearFailed"), description: errText(err), variant: "destructive" });
    } finally {
      setClearing(false);
    }
  }

  // Activity overview derived from the per-kind progress summary. It sits
  // above the early returns (hooks rule) and tolerates a null user — the
  // section only renders once `user` exists. Every kind is optional (older
  // Workers only return qbank/flashcards): a missing kind counts as zero
  // records / never synced.
  const activity = React.useMemo(() => {
    const kinds = KIND_META.map((m) => {
      const stats = progress?.[m.kind];
      return { ...m, count: stats?.recordCount ?? 0, updatedAt: stats?.updatedAt ?? 0 };
    });
    const totalRecords = kinds.reduce((n, k) => n + k.count, 0);
    const mostActive = kinds.reduce<(typeof kinds)[number] | null>(
      (best, k) => (k.count > 0 && (!best || k.count > best.count) ? k : best),
      null,
    );
    const lastActiveAt = kinds.reduce((latest, k) => Math.max(latest, k.updatedAt), 0);
    const accountAgeDays = user
      ? Math.max(0, Math.floor((Date.now() - user.createdAt) / 86_400_000))
      : 0;
    return { kinds, totalRecords, mostActive, lastActiveAt, accountAgeDays };
  }, [progress, user]);

  if (loading) return <LoadingState label={t("admin.table.loading")} />;
  if (!user && error) {
    return (
      <EmptyState
        icon={User}
        title={t("admin.userDetail.loadFailed")}
        description={error}
        actions={
          <div className="flex items-center gap-2">
            <Button variant="default" size="sm" onClick={() => { haptic("selection"); setReloadSeq((n) => n + 1); }}>
              <RefreshCw className="me-1.5 size-3.5" />
              {t("common.refresh")}
            </Button>
            <Button variant="outline" size="sm" onClick={() => router.push("/admin/users")}>
              {t("admin.userDetail.actions.viewInList")}
            </Button>
          </div>
        }
      />
    );
  }

  if (!user) {
    return (
      <EmptyState
        icon={User}
        title={t("admin.userDetail.notFound")}
        actions={
          <Button variant="outline" onClick={() => router.push("/admin/users")}>
            {t("admin.userDetail.actions.viewInList")}
          </Button>
        }
      />
    );
  }

  const roles: Record<string, string> = {
    student: "bg-muted text-muted-foreground border-border",
    content_admin: "bg-warning-soft text-warning border-warning/30",
    admin: "bg-primary-soft text-primary border-primary/30",
  };

  return (
    <div className="space-y-6">
      {/* Identity row. The back link lives in the page frame's breadcrumb
          trail now, so a second arrow here was two controls for one action. */}
      <div className="flex items-center gap-3">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold truncate">{user.displayName}</h2>
          <p className="text-sm text-muted-foreground truncate"><bdi>@{user.username}</bdi></p>
        </div>
        <Badge className={cn("ms-auto shrink-0", roles[user.role] ?? roles.student)}>
          {t(`admin.users.roles.${user.role}` as any)}
        </Badge>
      </div>

      {/* Profile card */}
      <div className="rounded-xl border border-border bg-card p-5 md:p-6 space-y-5">
        <SectionHeading icon={User}>{t("admin.userDetail.tabs.profile")}</SectionHeading>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
          <div className="space-y-4">
            <Field icon={User} label={t("admin.userDetail.field.username")} value={`@${user.username}`} />
            <Field icon={Mail} label={t("admin.userDetail.field.email")} value={user.email ?? "—"} />
            <Field icon={Calendar} label={t("admin.userDetail.field.joined")} value={new Date(user.createdAt).toLocaleDateString(dateLocale(lang))} />
          </div>
          <div className="space-y-4">
            <Field icon={AtSign} label={t("admin.userDetail.field.displayName")} value={user.displayName} />
            <Field icon={Shield} label={t("admin.userDetail.field.role")} value={t(`admin.users.roles.${user.role}` as any)} />
            <Field icon={Calendar} label={t("admin.userDetail.field.updated")} value={new Date(user.updatedAt).toLocaleDateString(dateLocale(lang))} />
          </div>
        </div>

        <div className="flex flex-wrap gap-4 pt-2 border-t border-border">
          <div className="flex items-center gap-2 text-sm">
            <ShieldCheck className="size-4 text-success" />
            <span className="text-muted-foreground">{t("admin.userDetail.field.hasPassword")}:</span>
            <span className="font-medium">
              {user.hasPassword
                ? t("admin.userDetail.field.hasPasswordYes")
                : t("admin.userDetail.field.hasPasswordNo")}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-sm min-w-0">
            <MailCheck className={cn("size-4 shrink-0", user.emailVerified ? "text-success" : "text-muted-foreground")} />
            <span className="text-muted-foreground shrink-0">{t("admin.userDetail.field.emailVerified")}:</span>
            <Badge
              variant="outline"
              className={cn(
                "text-xs max-w-full whitespace-normal break-words text-center",
                user.emailVerified
                  ? "border-success/30 text-success"
                  : "border-warning/30 text-warning",
              )}
            >
              {user.emailVerified ? t("admin.userDetail.field.emailVerifiedYes") : t("admin.userDetail.field.emailVerifiedNo")}
            </Badge>
            {user.email && (
              <Button
                variant="outline"
                size="sm"
                className="h-7 text-xs shrink-0"
                disabled={verifying}
                onClick={() => {
                  haptic("light");
                  void toggleEmailVerification();
                }}
              >
                {verifying ? (
                  <Loader2 className="size-3 me-1.5 animate-spin" />
                ) : null}
                {user.emailVerified ? t("admin.userDetail.field.unverifyEmail") : t("admin.userDetail.field.verifyEmail")}
              </Button>
            )}
          </div>
          <div className="flex items-center gap-2 text-sm">
            <BrainCircuit className="size-4 text-info" />
            <span className="text-muted-foreground">{t("admin.userDetail.field.hasGeminiKey")}:</span>
            <span className="font-medium">
              {user.hasGeminiKey
                ? t("admin.userDetail.field.hasGeminiKeyYes")
                : t("admin.userDetail.field.hasGeminiKeyNo")}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-sm min-w-0">
            <GraduationCap className="size-4 text-muted-foreground" />
            <span className="text-muted-foreground shrink-0">{t("admin.userDetail.cohort.label")}:</span>
            <Badge variant="outline" className="text-xs font-mono max-w-full truncate" dir="ltr">
              {user.cohortId ?? t("admin.userDetail.cohort.default")}
            </Badge>
            <Button
              variant="outline"
              size="sm"
              className="h-7 text-xs shrink-0"
              onClick={() => {
                haptic("light");
                setMoveTarget(user.cohortId ?? "default");
                setMoveReason("");
                setMoveOpen(true);
              }}
            >
              {t("admin.userDetail.cohort.move")}
            </Button>
          </div>
        </div>
      </div>

      {/* Gemini key — stored-key status plus the non-sensitive preferences
          (model + max wait) so admins can see how the user's AI calls run
          without ever seeing the key value itself. */}
      <div className="rounded-xl border border-border bg-card p-5 md:p-6 space-y-4">
        <SectionHeading icon={KeyRound}>{t("admin.userDetail.gemini.title")}</SectionHeading>
        {user.hasGeminiKey ? (
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 min-w-0 flex-1">
              <div className="space-y-1">
                <p className="text-xs text-muted-foreground">{t("admin.userDetail.gemini.status")}</p>
                <Badge variant="outline" className="border-success/30 text-success text-xs">
                  {t("admin.userDetail.gemini.stored")}
                </Badge>
              </div>
              <div className="space-y-1 min-w-0">
                <p className="text-xs text-muted-foreground">{t("admin.userDetail.gemini.model")}</p>
                <p className="text-sm font-medium font-mono truncate">{user.geminiModel ?? t("admin.userDetail.gemini.notSet")}</p>
              </div>
              <div className="space-y-1">
                <p className="text-xs text-muted-foreground">{t("admin.userDetail.gemini.maxWait")}</p>
                <p className="text-sm font-medium tabular-nums">
                  {user.geminiMaxWait != null
                    ? t("admin.userDetail.gemini.maxWaitSec", { n: String(Math.round(user.geminiMaxWait / 1000)) })
                    : t("admin.userDetail.gemini.notSet")}
                </p>
              </div>
            </div>
            <Button
              variant="destructive"
              size="sm"
              className="shrink-0"
              onClick={() => { haptic("light"); setClearKeyOpen(true); }}
            >
              {t("admin.userDetail.gemini.clearKey")}
            </Button>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">{t("admin.userDetail.gemini.noKey")}</p>
        )}
      </div>

      {/* Activity & progress — collapsed until opened; the progress fetch
          reads every sync doc so it only runs on first expand. Every kind
          is optional (older Workers only return qbank/flashcards), so
          missing kinds render as zero/never rather than crashing. */}
      <AnimatedDisclosure
        icon={Activity}
        label={t("admin.userDetail.progress.title")}
        open={progressOpen}
        onOpenChange={handleProgressOpenChange}
      >
        {progressLoading ? (
          <LoadingState label={t("admin.table.loading")} />
        ) : progressError ? (
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-sm text-destructive flex-1 min-w-0">{t("admin.userDetail.progress.loadFailed")}</p>
            <Button
              variant="outline"
              size="sm"
              onClick={() => { haptic("selection"); setProgress(null); setProgressError(false); handleProgressOpenChange(true); }}
            >
              <RefreshCw className="me-1.5 size-3.5" />
              {t("common.retry")}
            </Button>
          </div>
        ) : progress ? (
          <>
            {/* Compact summary — the per-area grid below already carries the
                counts, so the insights stay a single line, not four
                half-empty tiles. */}
            <dl className="flex flex-wrap gap-x-5 gap-y-1.5 text-xs">
              <div className="flex items-center gap-1.5">
                <dt className="text-muted-foreground">{t("admin.userDetail.activity.totalRecords")}</dt>
                <dd className="font-semibold tabular-nums">{activity.totalRecords}</dd>
              </div>
              <div className="flex items-center gap-1.5">
                <dt className="text-muted-foreground">{t("admin.userDetail.activity.mostActive")}</dt>
                <dd className="font-semibold">
                  {activity.mostActive
                    ? `${t(`admin.userDetail.activity.kind.${activity.mostActive.kind}` as any)} · ${t("admin.userDetail.progress.records", { n: String(activity.mostActive.count) })}`
                    : "—"}
                </dd>
              </div>
              <div className="flex items-center gap-1.5">
                <dt className="text-muted-foreground">{t("admin.userDetail.activity.lastActive")}</dt>
                <dd className="font-semibold">
                  {activity.lastActiveAt > 0 ? new Date(activity.lastActiveAt).toLocaleDateString(dateLocale(lang)) : t("admin.userDetail.progress.never")}
                </dd>
              </div>
              <div className="flex items-center gap-1.5">
                <dt className="text-muted-foreground">{t("admin.userDetail.activity.accountAge")}</dt>
                <dd className="font-semibold">
                  {t("admin.userDetail.activity.days", { n: String(activity.accountAgeDays) })}
                  <span className="font-normal text-muted-foreground">
                    {" "}· {t("admin.userDetail.activity.joinedOn", { date: new Date(user.createdAt).toLocaleDateString(dateLocale(lang)) })}
                  </span>
                </dd>
              </div>
            </dl>
            <div className="grid grid-cols-2 lg:grid-cols-3 gap-3 mt-4">
              {activity.kinds.map((k) => (
                <StatTile
                  key={k.kind}
                  compact
                  label={t(`admin.userDetail.activity.kind.${k.kind}` as any)}
                  value={t("admin.userDetail.progress.records", { n: String(k.count) })}
                  icon={k.icon}
                  color={k.color}
                  footer={
                    <span className="text-xs text-muted-foreground">
                      {k.updatedAt > 0
                        ? `${t("admin.userDetail.progress.lastSync")} ${new Date(k.updatedAt).toLocaleDateString(dateLocale(lang))}`
                        : t("admin.userDetail.progress.never")}
                    </span>
                  }
                />
              ))}
            </div>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">{t("admin.userDetail.progress.loadFailed")}</p>
        )}
      </AnimatedDisclosure>

      {/* Sessions — collapsed until opened; fetched lazily on first expand.
          The header count falls back to the detail record's active-session
          count until the list loads. */}
      <AnimatedDisclosure
        icon={Monitor}
        label={t("admin.userDetail.sessions.title", { count: String(sessionsLoaded ? sessions.length : user.activeSessionCount) })}
        open={sessionsOpen}
        onOpenChange={handleSessionsOpenChange}
      >
        {sessionsLoading ? (
          <LoadingState label={t("admin.table.loading")} />
        ) : sessionsError ? (
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-sm text-destructive flex-1 min-w-0">{t("admin.userDetail.sessions.loadFailed")}</p>
            <Button
              variant="outline"
              size="sm"
              onClick={() => { haptic("selection"); setSessionsError(false); handleSessionsOpenChange(true); }}
            >
              <RefreshCw className="me-1.5 size-3.5" />
              {t("common.retry")}
            </Button>
          </div>
        ) : sessions.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("admin.userDetail.sessions.empty")}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border">
                  <th className="px-3 py-2 text-start text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    {t("admin.userDetail.sessions.col.id")}
                  </th>
                  <th className="px-3 py-2 text-start text-xs font-semibold uppercase tracking-wider text-muted-foreground hidden sm:table-cell">
                    {t("admin.userDetail.sessions.col.created")}
                  </th>
                  <th className="px-3 py-2 text-start text-xs font-semibold uppercase tracking-wider text-muted-foreground hidden sm:table-cell">
                    {t("admin.userDetail.sessions.col.expires")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {sessions.slice(0, 10).map((s) => (
                  <tr key={s.id} className="border-b border-border last:border-0">
                    <td className="px-3 py-2.5 font-mono text-xs text-muted-foreground truncate max-w-[8rem]">
                      {s.id?.slice(0, 16) ?? "—"}…
                    </td>
                    <td className="px-3 py-2.5 text-muted-foreground hidden sm:table-cell">
                      {new Date(s.created_at).toLocaleDateString(dateLocale(lang))}
                    </td>
                    <td className="px-3 py-2.5 text-muted-foreground hidden sm:table-cell">
                      {new Date(s.expires_at).toLocaleDateString(dateLocale(lang))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </AnimatedDisclosure>

      {/* Content — already on the account record, but long lists stay
          collapsed until opened. */}
      {user.content.length > 0 && (
        <AnimatedDisclosure
          icon={ScrollText}
          label={t("admin.userDetail.content.title", { count: String(user.content.length) })}
          open={contentOpen}
          onOpenChange={(open) => {
            haptic("selection");
            setContentOpen(open);
          }}
        >
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border">
                  <th className="px-3 py-2 text-start text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    {t("admin.userDetail.content.col.title")}
                  </th>
                  <th className="px-3 py-2 text-start text-xs font-semibold uppercase tracking-wider text-muted-foreground hidden sm:table-cell">
                    {t("admin.userDetail.content.col.type")}
                  </th>
                  <th className="px-3 py-2 text-start text-xs font-semibold uppercase tracking-wider text-muted-foreground hidden sm:table-cell">
                    {t("admin.userDetail.content.col.status")}
                  </th>
                  <th className="px-3 py-2 text-start text-xs font-semibold uppercase tracking-wider text-muted-foreground hidden sm:table-cell">
                    {t("admin.userDetail.content.col.updated")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {user.content.slice(0, 20).map((item) => (
                  <tr key={item.id} className="border-b border-border last:border-0">
                    <td className="px-3 py-2.5 font-medium max-w-[16rem] truncate" title={item.title ?? undefined}>{item.title ?? "—"}</td>
                    <td className="px-3 py-2.5 text-muted-foreground hidden sm:table-cell">{item.contentType}</td>
                    <td className="px-3 py-2.5 hidden sm:table-cell">
                      <StatusBadge status={item.status} />
                    </td>
                    <td className="px-3 py-2.5 text-muted-foreground hidden sm:table-cell">
                      {new Date(item.updatedAt).toLocaleDateString(dateLocale(lang))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </AnimatedDisclosure>
      )}

      {/* Exams — latest attempts across every scheduled exam (exams DB;
          absent entirely on older Workers, so the section simply hides). */}
      {(user.examAttempts?.length ?? 0) > 0 && (
        <AnimatedDisclosure
          icon={GraduationCap}
          label={t("admin.userDetail.exams.title", { count: String(user.examAttempts!.length) })}
          open={examsOpen}
          onOpenChange={(open) => {
            haptic("selection");
            setExamsOpen(open);
          }}
        >
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border">
                  <th className="px-3 py-2 text-start text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    {t("admin.userDetail.exams.col.exam")}
                  </th>
                  <th className="px-3 py-2 text-start text-xs font-semibold uppercase tracking-wider text-muted-foreground hidden sm:table-cell">
                    {t("admin.userDetail.exams.col.attempt")}
                  </th>
                  <th className="px-3 py-2 text-start text-xs font-semibold uppercase tracking-wider text-muted-foreground hidden sm:table-cell">
                    {t("admin.userDetail.exams.col.status")}
                  </th>
                  <th className="px-3 py-2 text-start text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    {t("admin.userDetail.exams.col.score")}
                  </th>
                  <th className="px-3 py-2 text-start text-xs font-semibold uppercase tracking-wider text-muted-foreground hidden sm:table-cell">
                    {t("admin.userDetail.exams.col.submitted")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {user.examAttempts!.map((a) => (
                  <tr key={a.attemptId} className="border-b border-border last:border-0">
                    <td className="px-3 py-2.5 font-medium max-w-[14rem] truncate" title={a.title}>{a.title}</td>
                    <td className="px-3 py-2.5 text-muted-foreground hidden sm:table-cell">#{a.attemptNumber}</td>
                    <td className="px-3 py-2.5 hidden sm:table-cell">
                      <div className="flex flex-wrap items-center gap-1">
                        <Badge variant="outline" className="capitalize">{t(`admin.exams.attemptStatus.${a.status}` as never)}</Badge>
                        {a.gradingStatus === "pending" && <Badge variant="outline" className="text-warning">{t("admin.exams.gradingNeeded")}</Badge>}
                        {a.released && a.status !== "in_progress" && <Badge variant="outline" className="text-success">{t("admin.exams.released")}</Badge>}
                      </div>
                    </td>
                    <td className="px-3 py-2.5 tabular-nums">
                      {a.status === "in_progress" || a.scorePercent == null
                        ? "—"
                        : formatPercent(lang, Math.round(a.scorePercent * 10) / 10)}
                    </td>
                    <td className="px-3 py-2.5 text-muted-foreground hidden sm:table-cell">
                      {a.submittedAt == null ? "—" : new Date(a.submittedAt).toLocaleDateString(dateLocale(lang))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </AnimatedDisclosure>
      )}

      {/* Actions */}
      <div className="rounded-xl border border-border bg-card p-5 md:p-6 space-y-4">
        <SectionHeading icon={ScrollText}>{t("admin.userDetail.actions")}</SectionHeading>
        <div className="flex flex-wrap gap-3">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="sm">
                <ShieldCheck className="size-3.5 me-1.5" />
                {t("admin.users.changeRole")}
                <ChevronDown className="size-3.5 ms-1 opacity-60" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuLabel>{t("admin.users.col.role")}</DropdownMenuLabel>
              <DropdownMenuSeparator />
              {(["student", "content_admin", "admin"] as const).map((r) => (
                <DropdownMenuItem
                  key={r}
                  disabled={user.role === r}
                  onClick={() => { haptic("selection"); setRoleConfirm(r); }}
                >
                  {t(`admin.users.roles.${r}` as any)}
                  {user.role === r && <Check className="ms-auto size-3.5 text-muted-foreground" aria-hidden />}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>

          <Button variant="outline" size="sm" onClick={() => { setNewPassword(""); setResetOpen(true); }}>
            <KeyRound className="size-3.5 me-1.5" />
            {t("admin.users.resetPassword")}
          </Button>
          <Button variant="destructive" size="sm" onClick={() => setDeleteOpen(true)}>
            <Trash2 className="size-3.5 me-1.5" />
            {t("admin.users.deleteUser")}
          </Button>
        </div>
      </div>

      {/* Cohort move dialog. The reason is optional on purpose: the Worker
          records it beside the previous cohort, and a move made without one is
          still a recorded move. */}
      <AlertDialog open={moveOpen} onOpenChange={(o) => !o && !moving && setMoveOpen(false)}>
        <AlertDialogContent className="p-4 sm:p-6">
          <AlertDialogHeader>
            <AlertDialogTitle>{t("admin.userDetail.cohort.title")}</AlertDialogTitle>
            <AlertDialogDescription>{t("admin.userDetail.cohort.explain")}</AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="move-cohort">{t("admin.userDetail.cohort.target")}</Label>
              <Input
                id="move-cohort"
                value={moveTarget}
                onChange={(e) => setMoveTarget(e.target.value)}
                placeholder="default"
                dir="ltr"
                style={{ unicodeBidi: "isolate" }}
                autoComplete="off"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="move-reason">{t("admin.userDetail.cohort.reason")}</Label>
              <Input
                id="move-reason"
                value={moveReason}
                onChange={(e) => setMoveReason(e.target.value)}
                placeholder={t("admin.userDetail.cohort.reasonPlaceholder")}
                maxLength={200}
                autoComplete="off"
              />
            </div>
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={moving}>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => { e.preventDefault(); void moveCohort(); }}
              disabled={moving || !moveTarget.trim()}
            >
              {moving ? <Loader2 className="size-3.5 me-1.5 animate-spin" /> : null}
              {t("admin.userDetail.cohort.confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Clear key dialog */}
      <AlertDialog open={clearKeyOpen} onOpenChange={(o) => !o && setClearKeyOpen(false)}>
        <AlertDialogContent className="p-4 sm:p-6">
          <AlertDialogHeader>
            <AlertDialogTitle>{t("admin.userDetail.gemini.clearKey")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("admin.userDetail.gemini.clearConfirm")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleClearKey}
              disabled={clearing}
              className={buttonVariants({ variant: "destructive" })}
            >
              {clearing ? t("common.loading") : t("admin.userDetail.gemini.clearKey")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Reset password dialog */}
      <AlertDialog open={resetOpen} onOpenChange={(o) => { if (!o) { setResetOpen(false); setNewPassword(""); } }}>
        <AlertDialogContent className="p-4 sm:p-6">
          <AlertDialogHeader>
            <AlertDialogTitle>{t("admin.users.resetPassword")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("admin.users.resetSubtitle", { name: user.displayName })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="py-3">
            <Label htmlFor="detail-reset-password" className="text-sm font-medium">
              {t("admin.users.newPassword")}
            </Label>
            <Input
              id="detail-reset-password"
              type="text"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              placeholder={t("admin.users.passwordPlaceholder")}
              className="mt-1.5"
              autoFocus
            />
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => setNewPassword("")}>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction disabled={newPassword.length < 8 || resetting} onClick={confirmReset}>
              {resetting ? t("common.loading") : t("admin.users.resetPassword")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Delete confirmation dialog */}
      <AlertDialog open={deleteOpen} onOpenChange={(o) => !o && setDeleteOpen(false)}>
        <AlertDialogContent className="p-4 sm:p-6">
          <AlertDialogHeader>
            <AlertDialogTitle>{t("admin.users.deleteUser")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("admin.users.deleteConfirm", { name: user.displayName })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={confirmDelete}
              disabled={deleting}
              className={buttonVariants({ variant: "destructive" })}
            >
              {deleting ? t("common.loading") : t("admin.users.deleteUser")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Role change confirmation */}
      <AlertDialog open={roleConfirm !== null} onOpenChange={(o) => !o && setRoleConfirm(null)}>
        <AlertDialogContent className="p-4 sm:p-6">
          <AlertDialogHeader>
            <AlertDialogTitle>{t("admin.users.confirmRoleTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("admin.users.confirmRoleBody", {
                name: user.displayName,
                role: roleConfirm ? t(`admin.users.roles.${roleConfirm}` as any) : "",
              })}
              {roleConfirm === "admin" && ` ${t("admin.users.confirmRoleAdminWarn")}`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => roleConfirm && void changeRole(roleConfirm)}
              className={roleConfirm === "admin" ? buttonVariants({ variant: "destructive" }) : undefined}
            >
              {t("admin.users.confirmRoleAction")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function Field({
  icon: Icon,
  label,
  value,
}: {
  icon: LucideIcon;
  label: string;
  value: string;
}) {
  return (
    <div className="flex items-start gap-2.5">
      <Icon className="size-4 mt-0.5 shrink-0 text-muted-foreground" />
      <div className="min-w-0">
        <p className="text-xs text-muted-foreground">{label}</p>
        <p className="text-sm font-medium truncate">{value}</p>
      </div>
    </div>
  );
}

function StatusBadge({ status }: { status: string }) {
  const colorMap: Record<string, string> = {
    published: "bg-success/15 text-success border-success/30",
    draft: "bg-muted text-muted-foreground border-border",
    pending: "bg-warning/15 text-warning border-warning/30",
    rejected: "bg-destructive/15 text-destructive border-destructive/30",
  };

  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full border px-2 py-0.5 text-2xs font-medium capitalize",
        colorMap[status] ?? colorMap.draft,
      )}
    >
      {status}
    </span>
  );
}
