"use client";

import * as React from "react";
import { Check, Copy, GraduationCap, KeyRound, Loader2, Mail, ShieldAlert, ShieldCheck, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useI18n } from "@/components/osler/i18n-provider";
import { dateLocale } from "@/lib/osler/i18n";
import { EmptyState, LoadingState, SectionHeading } from "@/components/osler/ui-primitives";
import { useToast } from "@/hooks/use-toast";
import { haptic } from "@/lib/osler/native";
import {
  adminApi,
  errText,
  type AdminAccessPreview,
  type AdminAccessRequest,
  type AdminCohort,
  type AdminInvite,
  type AdminSemesterRequest,
} from "@/components/osler/admin/admin-api";

/**
 * Invite-only mode, the admin surface.
 *
 * Three lists and one form: the students asking for another semester's
 * content to be opened (approve, reject — approval opens content only, it
 * never moves the student), the keys that exist (mint, revoke), and the
 * people asking for one (approve, deny). The mode itself is a config value, not a
 * switch here — turning it on changes who can join the instance, so it stays
 * with the rest of the instance config and this panel only reports what the
 * dry run says about it.
 *
 * A minted code is shown exactly once, because the server keeps only its hash.
 * That is the one thing this panel must not get wrong: the code card stays on
 * screen with a copy button until the admin dismisses it, and the copy path
 * falls back to selecting the text when the clipboard API is unavailable (a
 * plain-http origin, which is exactly where a self-hosted instance starts).
 */

/** Dates follow the UI language, not the device: an Arabic UI on an English
 *  phone was printing English dates (see docs/numerals.md and dateLocale). */
/** Mirrors DEFAULT_GUEST_RENEWAL_DAYS in the Worker: the horizon a guest gets
 *  when the instance config leaves worker.access.guestRenewalDays unset. */
const GUEST_RENEWAL_DEFAULT_DAYS = 180;

function formatDate(ts: number | null, lang: Parameters<typeof dateLocale>[0]): string {
  if (!ts) return "—";
  return new Date(ts).toLocaleString(dateLocale(lang), { dateStyle: "medium", timeStyle: "short" });
}

function inviteStatus(invite: AdminInvite, nowMs: number): "active" | "revoked" | "expired" | "used" {
  if (invite.revoked_at) return "revoked";
  if (invite.expires_at && invite.expires_at <= nowMs) return "expired";
  if (invite.uses >= invite.max_uses) return "used";
  return "active";
}

const STATUS_TONE: Record<ReturnType<typeof inviteStatus>, string> = {
  active: "bg-success-soft text-success border-success/30",
  used: "bg-muted text-muted-foreground border-border",
  expired: "bg-warning-soft text-warning border-warning/30",
  revoked: "bg-destructive/10 text-destructive border-destructive/30",
};

/** The code card: shown once after a mint or an approval. */
function CodeCard({ code, onDismiss }: { code: string; onDismiss: () => void }) {
  const { t } = useI18n();
  const { toast } = useToast();
  const [copied, setCopied] = React.useState(false);
  const inputRef = React.useRef<HTMLInputElement>(null);

  const copy = React.useCallback(async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
    } catch {
    }
    toast({ title: t("admin.access.copied") });
  }, [code, t, toast]);

  return (
    <div className="rounded-xl border border-primary/30 bg-primary-soft p-4">
      <div className="flex items-start gap-3">
        <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium">{t("admin.access.codeOnce")}</p>
          <div className="mt-2 flex items-center gap-2">
            <Input
              ref={inputRef}
              readOnly
              value={code}
              onFocus={(e) => e.currentTarget.select()}
              // The code is Latin script in every language: isolate it so an
              // Arabic page does not reorder the groups or the dashes.
              dir="ltr"
              style={{ unicodeBidi: "isolate" }}
              className="font-mono tracking-wider"
              aria-label={t("admin.access.codeOnce")}
            />
            <Button type="button" variant="outline" size="sm" onClick={() => void copy()} className="h-11 shrink-0 gap-1.5 sm:h-8">
              {copied ? <Check className="h-3.5 w-3.5" aria-hidden /> : <Copy className="h-3.5 w-3.5" aria-hidden />}
              {copied ? t("admin.access.copied") : t("admin.access.copy")}
            </Button>
          </div>
        </div>
        <Button type="button" variant="ghost" size="icon" className="size-11 shrink-0 sm:size-9" onClick={onDismiss} aria-label={t("admin.access.dismiss")}>
          <X className="h-4 w-4" aria-hidden />
        </Button>
      </div>
    </div>
  );
}

export function AccessPanel() {
  const { t, lang } = useI18n();
  const { toast } = useToast();
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [preview, setPreview] = React.useState<AdminAccessPreview | null>(null);
  const [invites, setInvites] = React.useState<AdminInvite[]>([]);
  const [requests, setRequests] = React.useState<AdminAccessRequest[]>([]);
  const [semesterRequests, setSemesterRequests] = React.useState<AdminSemesterRequest[]>([]);
  const [semesterError, setSemesterError] = React.useState<string | null>(null);
  const [mintedCode, setMintedCode] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [showHistory, setShowHistory] = React.useState(false);

  // Mint form
  const [cohortId, setCohortId] = React.useState("default");
  const [semesterId, setSemesterId] = React.useState("");
  const [registry, setRegistry] = React.useState<AdminCohort[]>([]);
  const [maxUses, setMaxUses] = React.useState("1");
  const [expiresInDays, setExpiresInDays] = React.useState("");
  const [note, setNote] = React.useState("");

  // The semester queue loads on its own: a Worker that predates the route
  // (or a scoped read that fails) must not take the whole access panel down
  // with it — the section reports its own error with a retry instead. The
  // Worker scopes the list to the caller's batches; render what it returns.
  // `silent` is the post-decision refresh, where the optimistic list is
  // already right and a failed re-read should not replace it with an error.
  const loadSemesterRequests = React.useCallback(async (silent = false): Promise<boolean> => {
    try {
      const result = await adminApi.listSemesterRequests();
      setSemesterRequests(result.requests.filter((request) => request.status === "pending"));
      setSemesterError(null);
      return true;
    } catch (e) {
      console.error("admin action failed", e);
      if (!silent) setSemesterError(errText(e));
      return false;
    }
  }, []);

  const load = React.useCallback(async () => {
    setError(null);
    try {
      const [p, i, r, c] = await Promise.all([
        adminApi.accessPreview(),
        adminApi.listInvites(),
        adminApi.listAccessRequests(),
        // The registry drives the batch/semester pickers; an older worker
        // without it leaves the free-text cohort field as the fallback.
        adminApi.cohorts().catch(() => null),
        loadSemesterRequests(),
      ]);
      setPreview(p);
      setInvites(i.invites ?? []);
      setRequests(r.requests ?? []);
      setRegistry((c?.registry ?? []).filter((row) => row.kind !== "instance" && row.status === "active"));
    } catch (e) {
      // Swallowing this left the panel claiming "No invites yet" and "No one
      // is waiting" whenever the load failed - the opposite of what an admin
      // needs to know on an access screen. The error state below renders this
      // with a Retry button.
      setError(errText(e));
    } finally {
      setLoading(false);
    }
  }, [loadSemesterRequests]);

  React.useEffect(() => {
    void load();
  }, [load]);

  const mint = React.useCallback(async () => {
    setBusy("mint");
    try {
      const uses = Number.parseInt(maxUses, 10);
      const days = Number.parseInt(expiresInDays, 10);
      const created = await adminApi.createInvite({
        cohortId: cohortId.trim() || "default",
        semesterId: semesterId || null,
        note: note.trim() || null,
        maxUses: Number.isFinite(uses) && uses > 0 ? uses : 1,
        ...(Number.isFinite(days) && days > 0 ? { expiresInDays: days } : {}),
      });
      setMintedCode(created.code);
      setNote("");
      await load();
    } catch (e) {
      // Keep the reason after the toast has gone, and feed the js_error series.
      console.error("admin action failed", e);
      toast({ title: errText(e), variant: "destructive" });
    } finally {
      setBusy(null);
    }
  }, [cohortId, semesterId, maxUses, expiresInDays, note, load, toast]);

  const revoke = React.useCallback(async (id: string) => {
    // The row's own button disables while its revoke runs; this covers a second
    // click that slipped in before React re-rendered.
    if (busy === id) return;
    setBusy(id);
    try {
      await adminApi.revokeInvite(id);
      await load();
    } catch (e) {
      // Keep the reason after the toast has gone, and feed the js_error series.
      console.error("admin action failed", e);
      toast({ title: errText(e), variant: "destructive" });
    } finally {
      setBusy(null);
    }
  }, [busy, load, toast]);

  const decide = React.useCallback(async (id: string, decision: "approve" | "deny") => {
    setBusy(id);
    try {
      const result = await adminApi.decideAccessRequest(id, decision);
      if (result.code) setMintedCode(result.code);
      await load();
    } catch (e) {
      // Keep the reason after the toast has gone, and feed the js_error series.
      console.error("admin action failed", e);
      toast({ title: errText(e), variant: "destructive" });
    } finally {
      setBusy(null);
    }
  }, [load, toast]);

  // Same direct approve/deny the access queue uses — no confirm step. The
  // row leaves optimistically and comes back in place if the Worker refuses,
  // so a double-click or a stale row cannot silently lose a request.
  const decideSemesterRequest = React.useCallback(async (request: AdminSemesterRequest, decision: "approve" | "reject") => {
    if (busy?.startsWith(`semester:${request.id}:`)) return;
    const index = semesterRequests.findIndex((row) => row.id === request.id);
    setBusy(`semester:${request.id}:${decision}`);
    setSemesterRequests((prev) => prev.filter((row) => row.id !== request.id));
    try {
      if (decision === "approve") await adminApi.approveSemesterRequest(request.id);
      else await adminApi.rejectSemesterRequest(request.id);
      haptic("success");
      toast({
        title: t(decision === "approve"
          ? "admin.access.semesterRequests.approvedToast"
          : "admin.access.semesterRequests.rejectedToast"),
      });
      void loadSemesterRequests(true);
    } catch (e) {
      console.error("admin action failed", e);
      setSemesterRequests((prev) => {
        if (prev.some((row) => row.id === request.id)) return prev;
        const at = Math.min(Math.max(index, 0), prev.length);
        return [...prev.slice(0, at), request, ...prev.slice(at)];
      });
      haptic("error");
      toast({
        title: t("admin.access.semesterRequests.errorToast"),
        description: errText(e),
        variant: "destructive",
      });
    } finally {
      setBusy(null);
    }
  }, [busy, semesterRequests, loadSemesterRequests, t, toast]);

  const nowMs = Date.now();
  const visibleRequests = showHistory ? requests : requests.filter((r) => r.status === "pending");

  if (loading) return <LoadingState label={t("admin.access.loading")} />;
  if (error) {
    return (
      <EmptyState
        icon={ShieldAlert}
        title={t("admin.access.errorTitle")}
        description={error}
        actions={<Button variant="outline" className="min-h-11 sm:min-h-9" onClick={() => void load()}>{t("admin.access.retry")}</Button>}
      />
    );
  }

  const inviteMode = preview?.mode === "invite";

  return (
    <div className="space-y-5">
      {/* Mode + dry run */}
      <section className="osler-card--default">
        <div className="flex flex-wrap items-center gap-2">
          {inviteMode ? <ShieldCheck className="h-4 w-4 text-success" aria-hidden /> : <ShieldAlert className="h-4 w-4 text-warning" aria-hidden />}
          <Badge variant="outline" className={inviteMode ? "border-success/30 text-success" : "border-warning/30 text-warning"}>
            {inviteMode ? t("admin.access.mode.invite") : t("admin.access.mode.open")}
          </Badge>
          {preview?.settings.emailRequired ? (
            <Badge variant="outline">{t("admin.access.emailRequired")}</Badge>
          ) : null}
          <span className="text-sm text-muted-foreground">{t("admin.access.modeHint")}</span>
        </div>
        {preview ? (
          <p className="mt-2 text-sm">
            {preview.mode === "invite"
              ? t("admin.access.summary.invite", {
                  invites: preview.counts.activeInvites,
                  requests: preview.counts.pendingRequests,
                  users: preview.counts.registeredUsers,
                })
              : t("admin.access.summary.open", { users: preview.counts.registeredUsers })}
          </p>
        ) : null}
        {preview?.settings.guestRenewalDays !== undefined ? (
          <div className="mt-3 rounded-xl bg-muted/40 p-3.5">
            <p className="text-sm font-medium">
              {t("admin.access.guestRenewal.label", {
                n: preview.settings.guestRenewalDays ?? GUEST_RENEWAL_DEFAULT_DAYS,
              })}
            </p>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              {t("admin.access.guestRenewal.hint")}
            </p>
          </div>
        ) : null}
        {preview?.warnings?.length ? (
          <ul className="mt-2 space-y-1">
            {preview.warnings.map((code) => (
              <li key={code} className="flex items-start gap-2 text-sm text-warning">
                <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
                <span>{t(`admin.access.warn.${code}` as "admin.access.warn.no_usable_invites")}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </section>

      {mintedCode ? <CodeCard code={mintedCode} onDismiss={() => setMintedCode(null)} /> : null}

      {/* Semester-open requests: approving opens that semester's content for
          the student only — it does not move them. The list is whatever the
          Worker scoped to this admin; no client-side filtering by cohort. */}
      <section className="space-y-3">
        <SectionHeading
          className="mb-0"
          icon={GraduationCap}
          actions={semesterRequests.length > 0 ? (
            <Badge
              variant="outline"
              className="border-warning/30 bg-warning-soft text-warning tabular-nums"
              aria-label={t("admin.access.semesterRequests.pendingCount", { n: semesterRequests.length })}
            >
              {semesterRequests.length}
            </Badge>
          ) : undefined}
        >
          {t("admin.access.semesterRequests.title")}
        </SectionHeading>
        <p className="text-sm text-muted-foreground">{t("admin.access.semesterRequests.hint")}</p>
        {semesterError ? (
          <EmptyState
            icon={ShieldAlert}
            title={t("admin.access.semesterRequests.loadError")}
            description={semesterError}
            actions={(
              <Button
                variant="outline"
                className="h-11 sm:h-10"
                onClick={() => void loadSemesterRequests().then((ok) => {
                  if (!ok) {
                    haptic("error");
                    toast({ title: t("admin.access.semesterRequests.loadError"), variant: "destructive" });
                  }
                })}
              >
                {t("admin.access.retry")}
              </Button>
            )}
          />
        ) : semesterRequests.length === 0 ? (
          <EmptyState
            icon={GraduationCap}
            title={t("admin.access.semesterRequests.empty")}
            description={t("admin.access.semesterRequests.emptyHint")}
          />
        ) : (
          <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
            {semesterRequests.map((request) => {
              const student = request.displayName ?? request.username ?? request.email ?? request.userId ?? "—";
              const secondary = [request.username, request.email]
                .filter((value): value is string => Boolean(value) && value !== student)
                .join(" · ");
              const cohort = request.cohortLabel
                ?? registry.find((row) => row.id === request.cohortId)?.label
                ?? request.cohortId;
              const semester = request.semesterLabel
                ?? registry.flatMap((row) => row.semesters).find((row) => row.id === request.semesterId)?.label
                ?? request.semesterSlug
                ?? request.semesterId;
              const target = [cohort, semester].filter(Boolean).join(" · ");
              const rowBusy = busy?.startsWith(`semester:${request.id}:`) ?? false;
              return (
                <li key={request.id} className="px-3.5 py-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-sm font-medium">{student}</p>
                      {secondary ? (
                        <p className="text-xs text-muted-foreground" dir="ltr" style={{ unicodeBidi: "isolate" }}>{secondary}</p>
                      ) : null}
                      {target ? <p className="mt-1 text-sm">{target}</p> : null}
                      {request.createdAt ? (
                        <p className="mt-1 text-xs text-muted-foreground">
                          {t("admin.access.semesterRequests.requested", { date: formatDate(request.createdAt, lang) })}
                        </p>
                      ) : null}
                    </div>
                    <div className="flex w-full gap-2 sm:w-auto">
                      <Button
                        size="sm"
                        className="h-11 flex-1 gap-1.5 sm:h-8 sm:flex-none"
                        onClick={() => void decideSemesterRequest(request, "approve")}
                        disabled={rowBusy}
                      >
                        {busy === `semester:${request.id}:approve`
                          ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                          : <Check className="h-3.5 w-3.5" aria-hidden />}
                        {t("admin.access.approve")}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-11 flex-1 gap-1.5 sm:h-8 sm:flex-none"
                        onClick={() => void decideSemesterRequest(request, "reject")}
                        disabled={rowBusy}
                      >
                        {busy === `semester:${request.id}:reject`
                          ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                          : null}
                        {t("admin.access.semesterRequests.reject")}
                      </Button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* Mint */}
      <section className="space-y-3">
        <SectionHeading icon={KeyRound}>{t("admin.access.mint.title")}</SectionHeading>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <div className="space-y-1.5">
            <Label htmlFor="invite-cohort">{t("admin.access.mint.cohort")}</Label>
            {registry.length > 0 ? (
              <select
                id="invite-cohort"
                value={cohortId}
                onChange={(e) => { setCohortId(e.target.value); setSemesterId(""); }}
                className="flex h-11 w-full rounded-md border border-input bg-background px-3 text-sm sm:h-10"
              >
                {registry.map((row) => (
                  <option key={row.id} value={row.id}>{row.label} ({row.id})</option>
                ))}
              </select>
            ) : (
              <Input id="invite-cohort" value={cohortId} onChange={(e) => setCohortId(e.target.value)} placeholder="default" dir="ltr" style={{ unicodeBidi: "isolate" }} />
            )}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="invite-semester">{t("admin.access.mint.semester")}</Label>
            <select
              id="invite-semester"
              value={semesterId}
              onChange={(e) => setSemesterId(e.target.value)}
              className="flex h-11 w-full rounded-md border border-input bg-background px-3 text-sm sm:h-10"
            >
              <option value="">{t("admin.access.mint.semesterNone")}</option>
              {(registry.find((row) => row.id === cohortId)?.semesters ?? [])
                .filter((semester) => semester.status === "active")
                .map((semester) => (
                  <option key={semester.id} value={semester.id}>{semester.label} ({semester.slug})</option>
                ))}
            </select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="invite-uses">{t("admin.access.mint.uses")}</Label>
            <Input id="invite-uses" type="number" min={1} max={500} value={maxUses} onChange={(e) => setMaxUses(e.target.value)} inputMode="numeric" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="invite-days">{t("admin.access.mint.days")}</Label>
            <Input id="invite-days" type="number" min={1} max={365} value={expiresInDays} onChange={(e) => setExpiresInDays(e.target.value)} placeholder={t("admin.access.never")} inputMode="numeric" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="invite-note">{t("admin.access.mint.note")}</Label>
            <Input id="invite-note" value={note} onChange={(e) => setNote(e.target.value)} placeholder={t("admin.access.mint.notePlaceholder")} />
          </div>
        </div>
        <Button onClick={() => void mint()} disabled={busy === "mint"} className="min-h-11 gap-2 sm:min-h-9">
          {busy === "mint" ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <KeyRound className="h-4 w-4" aria-hidden />}
          {t("admin.access.mint.submit")}
        </Button>
      </section>

      {/* Invites */}
      <section className="space-y-3">
        <SectionHeading icon={KeyRound}>{t("admin.access.invites.title")}</SectionHeading>
        {invites.length === 0 ? (
          <EmptyState icon={KeyRound} title={t("admin.access.invites.empty")} description={t("admin.access.invites.emptyHint")} />
        ) : (
          <div className="osler-card overflow-x-auto osler-scroll-x">
            <table className="w-full min-w-[34rem] text-sm">
              <thead className="bg-muted/40 text-start">
                <tr className="text-xs uppercase tracking-wider text-muted-foreground">
                  <th scope="col" className="px-3 py-2.5 text-start font-medium">{t("admin.access.col.code")}</th>
                  <th scope="col" className="px-3 py-2.5 text-start font-medium">{t("admin.access.col.cohort")}</th>
                  <th scope="col" className="px-3 py-2.5 text-start font-medium">{t("admin.access.col.semester")}</th>
                  <th scope="col" className="px-3 py-2.5 text-start font-medium">{t("admin.access.col.uses")}</th>
                  <th scope="col" className="px-3 py-2.5 text-start font-medium">{t("admin.access.col.expires")}</th>
                  <th scope="col" className="px-3 py-2.5 text-start font-medium">{t("admin.access.col.status")}</th>
                  <th scope="col" className="px-3 py-2.5"><span className="sr-only">{t("admin.access.revoke")}</span></th>
                </tr>
              </thead>
              <tbody>
                {invites.map((invite) => {
                  const status = inviteStatus(invite, nowMs);
                  return (
                    <tr key={invite.id} className="border-t border-border">
                      <td className="px-3 py-2.5 font-mono text-xs" dir="ltr" style={{ unicodeBidi: "isolate" }}>
                        ••••-{invite.code_hint}
                      </td>
                      <td className="px-3 py-2.5" dir="ltr" style={{ unicodeBidi: "isolate" }}>{invite.cohort_id}</td>
                      <td className="px-3 py-2.5" dir="ltr" style={{ unicodeBidi: "isolate" }}>{invite.semester_id ?? "—"}</td>
                      <td className="px-3 py-2.5 tabular-nums">{invite.uses}/{invite.max_uses}</td>
                      <td className="px-3 py-2.5 text-muted-foreground">{invite.expires_at ? formatDate(invite.expires_at, lang) : t("admin.access.never")}</td>
                      <td className="px-3 py-2.5">
                        <Badge variant="outline" className={STATUS_TONE[status]}>{t(`admin.access.status.${status}` as "admin.access.status.active")}</Badge>
                      </td>
                      <td className="px-3 py-2.5 text-end">
                        {status === "active" ? (
                          <Button variant="ghost" size="sm" className="h-11 sm:h-8" onClick={() => void revoke(invite.id)} disabled={busy === invite.id}>
                            {t("admin.access.revoke")}
                          </Button>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Requests */}
      <section className="space-y-3">
        <SectionHeading
          className="mb-0"
          icon={Mail}
          actions={(
            <Button variant="ghost" size="sm" className="min-h-11 sm:min-h-9" aria-pressed={showHistory} onClick={() => setShowHistory((v) => !v)}>
              {showHistory ? t("admin.access.requests.pendingOnly") : t("admin.access.requests.showHistory")}
            </Button>
          )}
        >
          {t("admin.access.requests.title")}
        </SectionHeading>
        {visibleRequests.length === 0 ? (
          <EmptyState icon={Mail} title={t("admin.access.requests.empty")} description={t("admin.access.requests.emptyHint")} />
        ) : (
          <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
            {visibleRequests.map((req) => (
              <li key={req.id} className="px-3.5 py-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-sm font-medium">{req.name}</p>
                    <p className="text-xs text-muted-foreground" dir="ltr" style={{ unicodeBidi: "isolate" }}>{req.email}</p>
                    {req.note ? <p className="mt-1 text-sm text-muted-foreground">{req.note}</p> : null}
                    <p className="mt-1 text-xs text-muted-foreground">{formatDate(req.created_at, lang)}</p>
                  </div>
                  {req.status === "pending" ? (
                    <div className="flex w-full gap-2 sm:w-auto">
                      <Button size="sm" className="h-11 flex-1 gap-1.5 sm:h-8 sm:flex-none" onClick={() => void decide(req.id, "approve")} disabled={busy === req.id}>
                        {busy === req.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : <Check className="h-3.5 w-3.5" aria-hidden />}
                        {t("admin.access.approve")}
                      </Button>
                      <Button size="sm" variant="outline" className="h-11 flex-1 sm:h-8 sm:flex-none" onClick={() => void decide(req.id, "deny")} disabled={busy === req.id}>
                        {t("admin.access.deny")}
                      </Button>
                    </div>
                  ) : (
                    <Badge variant="outline">{t(`admin.access.requestStatus.${req.status}` as "admin.access.requestStatus.approved")}</Badge>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
