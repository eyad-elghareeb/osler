"use client";

import { isAdminRole } from "@/lib/osler/roles";
import * as React from "react";
import { Bot, Copy, Check, KeyRound, Plus, Trash2, Loader2, ShieldCheck, Shield, AlertTriangle, Plug, MousePointer2, MonitorSmartphone } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { toast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import { OslerCard, EmptyState, AnimatedDisclosure } from "@/components/osler/ui-primitives";
import { LoadFailedState } from "@/components/osler/admin/load-failed-state";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Label } from "@/components/ui/label";
import { useOslerSession } from "@/lib/osler/session-context";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { adminApi, apiTokens, getMcpEndpoint, type AdminApiToken, type AdminCohort, type McpApproval } from "@/components/osler/admin/admin-api";
import { dateLocale, type UiLang } from "@/lib/osler/i18n";

const PERMISSION_GROUPS = ["read","content","exams","people","paid","announcements","push","flags","banks","social","cohorts","system"] as const;

const EXPIRY_OPTIONS = [
  { value: "0", labelKey: "admin.tokens.expiry.never" },
  { value: "30", labelKey: "admin.tokens.expiry.d30" },
  { value: "90", labelKey: "admin.tokens.expiry.d90" },
  { value: "365", labelKey: "admin.tokens.expiry.d365" },
];

/** Per-client setup lines for the one-click OAuth connect flow. */
const CLIENTS = [
  { icon: MonitorSmartphone, labelKey: "admin.tokens.connect.claude", stepsKey: "admin.tokens.connect.claudeSteps" },
  { icon: MousePointer2, labelKey: "admin.tokens.connect.cursor", stepsKey: "admin.tokens.connect.cursorSteps" },
  { icon: Plug, labelKey: "admin.tokens.connect.generic", stepsKey: "admin.tokens.connect.genericSteps" },
] as const;

/** Admin → Settings → "AI Agents" section: mint/revoke MCP API tokens. */
export function ApiTokensSection() {
  const { t, rtl, lang } = useI18n();
  const [tokens, setTokens] = React.useState<AdminApiToken[]>([]);
  // A failed list used to fall through to the empty state, which says the
  // account has no tokens - a claim the request never established.
  const [failed, setFailed] = React.useState(false);
  const [loading, setLoading] = React.useState(true);
  const [endpoint, setEndpoint] = React.useState("");
  const [name, setName] = React.useState("");
  const [expiry, setExpiry] = React.useState("90");
  const [scope, setScope] = React.useState<"admin" | "content_admin" | "student">("content_admin");
  const [creating, setCreating] = React.useState(false);
  const [revokingId, setRevokingId] = React.useState<string | null>(null);
  const [createdToken, setCreatedToken] = React.useState<string | null>(null);
  const [copied, setCopied] = React.useState<string | null>(null);
  // A clipboard write can be refused (no permission, an insecure origin, a
  // browser that requires a gesture). Showing the tick anyway tells an admin
  // the one-time token is on their clipboard when it is not - and it is shown
  // once.
  const [copyFailed, setCopyFailed] = React.useState<string | null>(null);
  const [registry, setRegistry] = React.useState<AdminCohort[]>([]);
  const [bindCohort, setBindCohort] = React.useState("all");
  const [bindSemester, setBindSemester] = React.useState("all");
  const [permissions, setPermissions] = React.useState<string[]>([]);
  const [approvals, setApprovals] = React.useState<McpApproval[]>([]);
  const [decidingId, setDecidingId] = React.useState<string | null>(null);

  const { cloudSession } = useOslerSession();
  const isAdminUser = isAdminRole(cloudSession?.user?.role);

  const refresh = React.useCallback(async () => {
    try {
      setTokens((await apiTokens.list()).items);
      setFailed(false);
    } catch (e: any) {
      setFailed(true);
      toast({ title: t("admin.tokens.loadError"), description: e?.message, variant: "destructive" });
    } finally {
      setLoading(false);
    }
  }, [t]);

  const refreshApprovals = React.useCallback(async () => {
    try { setApprovals((await apiTokens.approvals("pending")).approvals); } catch { /* approvals card stays empty */ }
  }, []);

  React.useEffect(() => {
    void refresh();
    void refreshApprovals();
    void getMcpEndpoint().then(setEndpoint).catch(() => {});
    void adminApi.cohorts().then((r) => setRegistry(r.registry ?? [])).catch(() => {});
  }, [refresh, refreshApprovals]);

  const decide = async (id: string, approve: boolean) => {
    if (decidingId) return;
    haptic(approve ? "success" : "warning");
    setDecidingId(id);
    try {
      await apiTokens.decideApproval(id, approve);
      toast({ title: t("admin.tokens.approvals.decided") });
      await refreshApprovals();
    } catch (e: any) {
      toast({ title: t("admin.tokens.approvals.error"), description: e?.message, variant: "destructive" });
    } finally { setDecidingId(null); }
  };

  const copy = async (value: string, tag: string) => {
    haptic("light");
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      setCopied(null);
      setCopyFailed(tag);
      setTimeout(() => setCopyFailed((c) => (c === tag ? null : c)), 5000);
      return;
    }
    setCopyFailed(null);
    setCopied(tag);
    setTimeout(() => setCopied((c) => (c === tag ? null : c)), 1500);
  };

  const create = async () => {
    if (!name.trim() || creating) return;
    haptic("medium");
    setCreating(true);
    try {
      const selectedScope = isAdminUser ? scope : "content_admin";
      const res = await apiTokens.create(name.trim(), Number(expiry) || null, selectedScope,
        selectedScope === "student" ? undefined : {
          cohortId: bindCohort === "all" ? null : bindCohort,
          semesterId: bindCohort === "all" || bindSemester === "all" ? null : bindSemester,
          permissions: permissions.length ? permissions : null,
        });
      setCreatedToken(res.token);
      setName("");
      haptic("success");
      await refresh();
    } catch (e: any) {
      haptic("error");
      toast({ title: t("admin.tokens.createError"), description: e?.message, variant: "destructive" });
    } finally {
      setCreating(false);
    }
  };

  const revoke = async (id: string) => {
    // One revoke per click: a second request hits a token that is already
    // revoked and reports a failure over a revoke that worked.
    if (revokingId === id) return;
    haptic("warning");
    setRevokingId(id);
    try {
      await apiTokens.revoke(id);
      toast({ title: t("admin.tokens.revoked") });
      await refresh();
    } catch (e: any) {
      toast({ title: t("admin.tokens.revokeError"), description: e?.message, variant: "destructive" });
    } finally {
      setRevokingId(null);
    }
  };

  return (
    <div className="space-y-3">
      <OslerCard padding="roomy">
        <div className="flex items-start gap-3 mb-4">
          <div className="size-9 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0">
            <Bot className="size-4" />
          </div>
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-semibold">{t("admin.tokens.title")}</h3>
            <p className="text-xs text-muted-foreground mt-0.5 leading-relaxed">{t("admin.tokens.desc")}</p>
          </div>
        </div>

        {/* Endpoint */}
        <div className="mb-4">
          <Label className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{t("admin.tokens.endpoint")}</Label>
          <div className="mt-1.5 flex items-center gap-2">
            <code className="flex-1 min-w-0 truncate rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs font-[var(--font-code)]">
              {endpoint || "…"}
            </code>
            <Button type="button" variant="outline" size="iconSm" onClick={() => endpoint && copy(endpoint, "endpoint")} aria-label={t("admin.tokens.copy")}>
              {copied === "endpoint" ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
            </Button>
          </div>
        </div>

        {/* One-click connect — OAuth flow, per-client setup lines */}
        <div className="rounded-xl border border-border overflow-hidden">
          {CLIENTS.map((c, idx) => (
            <div key={c.labelKey} className={cn("flex items-start gap-3 px-3.5 py-3 bg-card", idx > 0 && "border-t border-border")}>
              <span className="size-8 rounded-md bg-primary/10 text-primary flex items-center justify-center shrink-0">
                <c.icon className="size-4" />
              </span>
              <div className="min-w-0">
                <div className="text-sm font-medium">{t(c.labelKey as never)}</div>
                <p className="text-xs text-muted-foreground mt-0.5 leading-relaxed">{t(c.stepsKey as never)}</p>
              </div>
            </div>
          ))}
        </div>
        <p className="text-xs text-muted-foreground mt-3 flex items-start gap-1.5">
          <ShieldCheck className="size-3.5 text-success shrink-0 mt-0.5" />
          <span>{t("admin.tokens.connect.approveNote")}</span>
        </p>

        {/* Manual token minting — advanced escape hatch */}
        <AnimatedDisclosure label={t("admin.tokens.connect.manual")} icon={KeyRound} className="mt-4">
          <div>
            <Label htmlFor="admin-token-name" className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{t("admin.tokens.new")}</Label>
            <div className="mt-1.5 flex flex-col sm:flex-row flex-wrap items-stretch sm:items-center gap-2">
              <Input
                id="admin-token-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t("admin.tokens.namePlaceholder")}
                maxLength={80}
                onKeyDown={(e) => e.key === "Enter" && create()}
                className="flex-1 min-w-[180px]"
              />
              {isAdminUser && (
                <div className="w-full sm:w-auto sm:min-w-[160px]">
                  <Select value={scope} onValueChange={(v) => { haptic("selection"); setScope(v as any); }}>
                    <SelectTrigger aria-label={t("admin.tokens.scope.label")}><SelectValue placeholder={t("admin.tokens.scope.label")} /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="content_admin">{t("admin.tokens.scope.contentAdmin")}</SelectItem>
                      <SelectItem value="admin">{t("admin.tokens.scope.admin")}</SelectItem>
                      <SelectItem value="student">{t("admin.tokens.scope.student")}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              )}
              <div className="w-full sm:w-auto sm:min-w-[120px]">
                <Select value={expiry} onValueChange={(v) => { haptic("selection"); setExpiry(v); }}>
                  <SelectTrigger aria-label={t("admin.tokens.expiry.label")}><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {EXPIRY_OPTIONS.map((o) => (
                      <SelectItem key={o.value} value={o.value}>{t(o.labelKey as any)}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <Button type="button" onClick={create} disabled={!name.trim() || creating} className="shrink-0">
                {creating ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />}
                {t("admin.tokens.create")}
              </Button>
            </div>

            {/* Admin Scope Warning Alert */}
            {isAdminUser && scope === "admin" && (
              <div className="mt-2.5 rounded-xl border border-destructive/30 bg-destructive/10 p-3 flex items-start gap-2.5">
                <AlertTriangle className="size-4 text-destructive shrink-0 mt-0.5" />
                <div className="text-xs text-destructive leading-relaxed">
                  <span className="font-semibold">{t("admin.tokens.adminWarningTitle")}: </span>
                  {t("admin.tokens.adminWarning")}
                </div>
              </div>
            )}

            {/* Binding: confine the token to one batch/semester + areas */}
            {(!isAdminUser || scope !== "student") && registry.length > 0 && (
              <div className="mt-3 space-y-2">
                <div className="flex flex-col sm:flex-row gap-2">
                  <div className="flex-1">
                    <Label className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{t("admin.tokens.binding.label")}</Label>
                    <Select value={bindCohort} onValueChange={(v) => { haptic("selection"); setBindCohort(v); setBindSemester("all"); }}>
                      <SelectTrigger aria-label={t("admin.tokens.binding.label")}><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">{t("admin.tokens.binding.all")}</SelectItem>
                        {registry.filter((c) => c.status === "active").map((c) => (
                          <SelectItem key={c.id} value={c.id}>{c.label}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  {bindCohort !== "all" && (
                    <div className="flex-1">
                      <Label className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{t("admin.tokens.binding.semester")}</Label>
                      <Select value={bindSemester} onValueChange={(v) => { haptic("selection"); setBindSemester(v); }}>
                        <SelectTrigger aria-label={t("admin.tokens.binding.semester")}><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="all">{t("admin.tokens.binding.wholeBatch")}</SelectItem>
                          {(registry.find((c) => c.id === bindCohort)?.semesters ?? []).filter((sem) => sem.status === "active").map((sem) => (
                            <SelectItem key={sem.id} value={sem.id}>{sem.label}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  )}
                </div>
                <Label className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{t("admin.tokens.binding.permissions")}</Label>
                <div className="flex flex-wrap gap-1.5">
                  {PERMISSION_GROUPS.map((g) => {
                    const on = permissions.includes(g);
                    return (
                      <Button key={g} type="button" size="sm" variant={on ? "default" : "outline"}
                        aria-pressed={on}
                        onClick={() => { haptic("selection"); setPermissions(on ? permissions.filter((x) => x !== g) : [...permissions, g]); }}>
                        {t(`admin.tokens.perm.${g}` as never)}
                      </Button>
                    );
                  })}
                </div>
                <p className="text-xs text-muted-foreground">{t("admin.tokens.binding.note")}</p>
              </div>
            )}

            {/* Student Scope Note — hand-a-token tier */}
            {isAdminUser && scope === "student" && (
              <div className="mt-2.5 rounded-xl border border-info/30 bg-info-soft p-3 flex items-start gap-2.5">
                <Shield className="size-4 text-info shrink-0 mt-0.5" />
                <div className="text-xs text-foreground leading-relaxed">
                  <span className="font-semibold">{t("admin.tokens.studentTitle")}: </span>
                  {t("admin.tokens.studentNote")}
                </div>
              </div>
            )}
          </div>
        </AnimatedDisclosure>

        {/* One-time secret reveal */}
        {createdToken && (
          <div className="mt-3 rounded-xl border border-warning/30 bg-warning/10 p-3">
            <p className="text-xs font-medium text-warning mb-1.5">{t("admin.tokens.createdNotice")}</p>
            <div className="flex items-center gap-2">
              <code className="flex-1 min-w-0 truncate rounded-lg border border-border bg-background px-3 py-2 text-xs font-[var(--font-code)]" dir="ltr">
                {createdToken}
              </code>
              <Button type="button" variant="outline" size="iconSm" onClick={() => copy(createdToken, "token")} aria-label={t("admin.tokens.copy")}>
                {copied === "token" ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
              </Button>
            </div>
            {copyFailed === "token" && (
              <p className="mt-2 text-2xs font-medium text-destructive">{t("admin.tokens.copyFailed")}</p>
            )}
          </div>
        )}
      </OslerCard>

      {/* Pending human approvals for destructive/publish agent actions */}
      <OslerCard padding="default">
        <div className="flex items-center gap-2 mb-1">
          <ShieldCheck className="size-4 text-muted-foreground" />
          <h3 className="text-sm font-semibold">{t("admin.tokens.approvals.title")}</h3>
          {approvals.length > 0 && <Badge variant="outline" className="text-2xs border-warning/30 text-warning">{approvals.length}</Badge>}
        </div>
        <p className="text-xs text-muted-foreground mb-3">{t("admin.tokens.approvals.desc")}</p>
        {approvals.length === 0 ? (
          <p className="text-sm text-muted-foreground py-2">{t("admin.tokens.approvals.empty")}</p>
        ) : (
          <ul className="divide-y divide-border">
            {approvals.map((a) => (
              <li key={a.id} className="flex items-start justify-between gap-3 py-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="text-sm font-medium whitespace-pre-line break-words">{a.summary}</div>
                  <div className="text-xs text-muted-foreground">
                    <code dir="ltr">{a.tool}</code>
                    {a.cohortId ? ` · ${a.cohortId}${a.semesterId ? ` / ${a.semesterId}` : ""}` : ""}
                    {a.requestedBy ? ` · ${t("admin.tokens.approvals.by", { name: a.requestedBy })}` : ""}
                    {` · ${fmtDate(a.createdAt, lang)}`}
                  </div>
                </div>
                <div className="flex gap-2 shrink-0">
                  <Button type="button" size="sm" disabled={decidingId === a.id} onClick={() => decide(a.id, true)}>
                    {decidingId === a.id ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
                    {t("admin.tokens.approvals.approve")}
                  </Button>
                  <Button type="button" size="sm" variant="outline" disabled={decidingId === a.id} onClick={() => decide(a.id, false)}>
                    {t("admin.tokens.approvals.reject")}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </OslerCard>

      {/* Token list */}
      <OslerCard padding="default">
        <div className="flex items-center gap-2 mb-3">
          <KeyRound className="size-4 text-muted-foreground" />
          <h3 className="text-sm font-semibold">{t("admin.tokens.list")}</h3>
        </div>
        {loading ? (
          <div className="py-8 text-center text-sm text-muted-foreground">{t("common.loading")}</div>
        ) : failed ? (
          <LoadFailedState onRetry={() => void refresh()} backHref="/settings" />
        ) : tokens.length === 0 ? (
          <EmptyState icon={Bot} title={t("admin.tokens.empty")} description={t("admin.tokens.emptyDesc")} />
        ) : (
          <ul className="divide-y divide-border">
            {tokens.map((tok) => {
              const expired = tok.expiresAt != null && tok.expiresAt < Date.now();
              const status = tok.revokedAt != null ? "revoked" : expired ? "expired" : "active";
              const scopeBadge = tok.scope === "admin" ? "admin" : tok.scope === "student" ? "student" : "content_admin";
              return (
                <li key={tok.id} className="flex items-center justify-between gap-3 py-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-sm font-medium truncate max-w-[200px] sm:max-w-xs">{tok.name}</span>
                      <Badge
                        variant="outline"
                        className={cn(
                          "text-2xs shrink-0 font-medium",
                          scopeBadge === "admin" ? "border-destructive/40 bg-destructive/10 text-destructive" : scopeBadge === "student" ? "border-info/30 text-info" : "border-border bg-muted/40 text-muted-foreground"
                        )}
                      >
                        {scopeBadge === "admin" ? <ShieldCheck className="size-3 me-1" /> : <Shield className="size-3 me-1" />}
                        {t(scopeBadge === "admin" ? "admin.tokens.scope.badgeAdmin" : scopeBadge === "student" ? "admin.tokens.scope.badgeStudent" : "admin.tokens.scope.badgeContentAdmin")}
                      </Badge>
                      {tok.cohortId && (
                        <Badge variant="outline" className="text-2xs shrink-0 border-border bg-muted/40 text-muted-foreground">
                          {t("admin.tokens.binding.badge", { cohort: tok.semesterId ? `${tok.cohortId} / ${tok.semesterId}` : tok.cohortId })}
                          {tok.permissions?.length ? ` · ${tok.permissions.join(", ")}` : ""}
                        </Badge>
                      )}
                      <Badge
                        variant="outline"
                        className={cn(
                          "text-2xs shrink-0",
                          status === "active" && "border-success/30 text-success",
                          status === "revoked" && "border-destructive/30 text-destructive",
                          status === "expired" && "border-warning/30 text-warning",
                        )}
                      >
                        {t(`admin.tokens.status.${status}`)}
                      </Badge>
                    </div>
                    <div className="text-xs text-muted-foreground truncate" dir="ltr">
                      {tok.prefix}… · {t("admin.tokens.lastUsed")}: {tok.lastUsedAt ? fmtDate(tok.lastUsedAt, lang) : t("admin.tokens.neverUsed")}
                      {tok.expiresAt ? ` · ${t("admin.tokens.expires")}: ${fmtDate(tok.expiresAt, lang)}` : ""}
                    </div>
                  </div>
                  {status !== "revoked" && status !== "expired" && (
                    <AlertDialog>
                      <AlertDialogTrigger asChild>
                        <Button type="button" variant="ghost" size="iconSm" className="text-destructive hover:text-destructive hover:bg-destructive/10 shrink-0 ms-2" aria-label={t("admin.tokens.revoke")}>
                          <Trash2 className={cn("size-3.5", rtl && "rtl-flip-x")} />
                        </Button>
                      </AlertDialogTrigger>
                      <AlertDialogContent>
                        <AlertDialogHeader>
                          <AlertDialogTitle>{t("admin.tokens.revokeTitle", { name: tok.name })}</AlertDialogTitle>
                          <AlertDialogDescription>{t("admin.tokens.revokeDesc")}</AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                          <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
                          <AlertDialogAction
                            onClick={() => revoke(tok.id)}
                            disabled={revokingId === tok.id}
                            className={cn(buttonVariants({ variant: "destructive" }))}
                          >
                            {t("admin.tokens.revoke")}
                          </AlertDialogAction>
                        </AlertDialogFooter>
                      </AlertDialogContent>
                    </AlertDialog>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </OslerCard>
    </div>
  );
}

function fmtDate(ts: number, lang: UiLang): string {
  return new Date(ts).toLocaleDateString(dateLocale(lang), { year: "numeric", month: "short", day: "numeric" });
}
