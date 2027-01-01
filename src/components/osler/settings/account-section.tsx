"use client";

import { isAdminRole, roleLabelKey } from "@/lib/osler/roles";
import * as React from "react";
import { m as Motion, AnimatePresence } from "framer-motion";
import { Trash2, AlertTriangle, Save, Download, User, LogOut, KeyRound, Database, ShieldCheck, Loader2, Target, CheckCircle2 } from "lucide-react";
import { Card } from "@/components/ui/card";
import { PlanCard } from "@/components/osler/settings/plan-card";
import { Button } from "@/components/ui/button";
import { CloudSyncStatusCard } from "@/components/osler/sync/cloud-sync-status";
import { useI18n } from "@/components/osler/i18n-provider";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import { readCloudSession, getCloudAccount, updateCloudAccount, changeCloudPassword, requestAccountPasswordReset, requestAddressCode, cloudEmailCodeEnabled, exportCloudAccount, deleteCloudAccount, logoutCloudAccount, cloudEnabled, CloudApiError, type CloudSession, type CloudAccount } from "@/lib/osler/cloud";
import { getConfig } from "@/lib/osler/config";
import { dailyGoal, DAILY_GOAL_MIN, DAILY_GOAL_MAX } from "@/lib/osler/storage";
import { downloadBlob } from "@/lib/osler/download";
import { FormField, FormNotice } from "@/components/osler/ui-primitives";
import { toast } from "@/hooks/use-toast";

export function AccountSettingsSection() {
  const { t } = useI18n();
  const [session, setSession] = React.useState<CloudSession | null>(() => readCloudSession());
  const [account, setAccount] = React.useState<CloudAccount | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [cloudActive, setCloudActive] = React.useState(false);

  // Daily Goal state
  const [goalTarget, setGoalTarget] = React.useState(() => dailyGoal.getSync().target);
  const [goalSavedMsg, setGoalSavedMsg] = React.useState(false);
  // Set when the write was refused. The preset and the custom field both show
  // the target the user picked, so a silent failure would read as "set".
  const [goalSaveFailed, setGoalSaveFailed] = React.useState(false);
  // The custom field edits a draft string, committed on blur/Enter. Bound
  // straight to the saved number it could not be cleared to type a new
  // value: every invalid keystroke snapped back to the old target.
  const [goalDraft, setGoalDraft] = React.useState<string | null>(null);
  const [goalInvalid, setGoalInvalid] = React.useState(false);
  const goalDirtyRef = React.useRef(false);

  const commitGoalDraft = async () => {
    if (goalDraft === null) return;
    const val = parseInt(goalDraft, 10);
    setGoalDraft(null);
    if (Number.isNaN(val) || val < DAILY_GOAL_MIN || val > DAILY_GOAL_MAX) {
      // Revert to the saved target and say why; never silently keep or
      // substitute a different goal.
      setGoalInvalid(true);
      return;
    }
    setGoalInvalid(false);
    if (val === goalTarget) return;
    goalDirtyRef.current = true;
    const previous = goalTarget;
    setGoalTarget(val);
    try {
      await dailyGoal.save({ target: val });
    } catch {
      setGoalTarget(previous);
      setGoalSaveFailed(true);
      return;
    }
    setGoalSaveFailed(false);
    setGoalSavedMsg(true);
    setTimeout(() => setGoalSavedMsg(false), 2000);
  };

  React.useEffect(() => {
    const unsub = dailyGoal.subscribe(() => {
      setGoalTarget(dailyGoal.getSync().target);
    });
    return unsub;
  }, []);

  // Profile Form state
  const [displayName, setDisplayName] = React.useState("");
  const [email, setEmail] = React.useState("");
  const [profileSaving, setProfileSaving] = React.useState(false);
  const [profileMsg, setProfileMsg] = React.useState<{ text: string; error?: boolean } | null>(null);
  // The Worker requires the current password when the email address changes
  // (AUTH-03). This field exists only while that is true, and an account with
  // no password never sees it — see `passwordRequired` below.
  const [profilePassword, setProfilePassword] = React.useState("");
  const [profilePasswordError, setProfilePasswordError] = React.useState<string | null>(null);
  const profilePasswordRef = React.useRef<HTMLInputElement>(null);
  // Proof of the address already on the account. An account created by Google
  // has no password, so it has nothing to offer when the Worker asks "is this
  // still you?" before an address change or a first password. The answer is a
  // code mailed to the address it already holds.
  const [addressCode, setAddressCode] = React.useState("");
  const [addressCodeSent, setAddressCodeSent] = React.useState(false);
  const [addressCodeBusy, setAddressCodeBusy] = React.useState(false);
  const [addressCodeError, setAddressCodeError] = React.useState<string | null>(null);
  // Whether the instance can send the code at all. `null` until the Worker
  // answers: an unknown answer must not promise a message that may never
  // arrive, and must not hide a working button either.
  const [emailCodeAvailable, setEmailCodeAvailable] = React.useState<boolean | null>(null);

  // Password Form state
  const [currentPassword, setCurrentPassword] = React.useState("");
  const [newPassword, setNewPassword] = React.useState("");
  const [passwordSaving, setPasswordSaving] = React.useState(false);
  const [passwordMsg, setPasswordMsg] = React.useState<{ text: string; error?: boolean } | null>(null);

  // Reset-by-email state
  const [resetSending, setResetSending] = React.useState(false);
  const [resetMsg, setResetMsg] = React.useState<{ text: string; error?: boolean } | null>(null);
  const emailEnabled = getConfig().email?.enabled !== false;

  // Delete Account Modal state
  const [deleteOpen, setDeleteOpen] = React.useState(false);
  const [deleteConfirmText, setDeleteConfirmText] = React.useState("");
  const [deletePassword, setDeletePassword] = React.useState("");
  const [deleteBusy, setDeleteBusy] = React.useState(false);
  const [deleteError, setDeleteError] = React.useState("");

  // Export state
  const [exporting, setExporting] = React.useState(false);

  // A session exists but the Worker could not confirm it - the request failed,
  // or answered with no user. The card then shows its signed-out fallback, and
  // this flag is what stops that fallback from reading as "you were signed
  // out" when the truth is "we could not ask".
  const [accountUnconfirmed, setAccountUnconfirmed] = React.useState(false);

  React.useEffect(() => {
    let cancelled = false;
    void cloudEnabled().then((enabled) => {
      if (!cancelled) setCloudActive(enabled);
      if (enabled) {
        void cloudEmailCodeEnabled().then((available) => {
          if (!cancelled) setEmailCodeAvailable(available);
        }).catch(() => {
          if (!cancelled) setEmailCodeAvailable(null);
        });
      }
    });
    if (session) {
      getCloudAccount(session)
        .then((acc) => {
          if (cancelled) return;
          // A Worker answer with no user (an older instance, a proxy error page
          // served as JSON, a half-migrated deployment) used to throw on
          // acc.user.email and take the whole settings page down with it. Leave
          // the account unset so the card shows its sign-in fallback instead.
          if (!acc?.user) {
            setAccountUnconfirmed(true);
            return;
          }
          setAccount(acc);
          setDisplayName(acc.user.displayName);
          setEmail(acc.user.email || "");
        })
        .catch(() => {
          if (!cancelled) setAccountUnconfirmed(true);
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    } else {
      setLoading(false);
    }

    return () => {
      cancelled = true;
    };
  }, [session]);

  // Compare the way the Worker does: trimmed, lowercased, and "" meaning "no
  // address". `hasPassword` is the same flag the Worker reads (`users.has_password`),
  // so an OTP or Google-only account is never asked for a password it does not
  // have.
  const nextEmail = email.trim().toLowerCase();
  const emailChanged = !!account && nextEmail !== (account.user.email || "").toLowerCase();
  const passwordRequired = emailChanged && !!account?.user.hasPassword;
  // The same rule the Worker applies, mirrored so the form can ask for the code
  // before the save is refused.
  const profileNeedsAddressCode = !!account && emailChanged && !account.user.hasPassword;
  const passwordNeedsAddressCode = !!account && !account.user.hasPassword;
  // The proof cannot be asked for on an instance with no email provider. The
  // rule still stands — what changes is who can carry it out, and the screen
  // says so instead of offering a send that would fail.
  const proofUnavailable = emailCodeAvailable === false;

  React.useEffect(() => {
    if (passwordRequired) return;
    setProfilePassword("");
    setProfilePasswordError(null);
  }, [passwordRequired]);

  const handleUpdateProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!session) return;
    setProfileSaving(true);
    setProfileMsg(null);
    setProfilePasswordError(null);
    // Snapshot before the await: the payload and the follow-up message must
    // describe the same edit the Worker saw.
    const changingEmail = emailChanged;
    const needsPassword = passwordRequired;
    try {
      const updated = await updateCloudAccount(session, {
        displayName: displayName.trim(),
        email: email.trim() || null,
        // Only an email change carries a password, and only for an account
        // that has one. A display-name-only save keeps the exact payload it
        // always had, so it cannot start failing.
        ...(needsPassword ? { currentPassword: profilePassword } : profileNeedsAddressCode ? { addressCode } : {}),
      });
      // A refused address change no longer takes the name down with it: the
      // rest of the edit was saved and the refusal arrives in the body. Both
      // halves are reported, and the typed address stays in the field so the
      // proof can be finished without retyping it.
      const { addressChange, ...savedAccount } = updated;
      setAccount(savedAccount as CloudAccount);
      if (addressChange) {
        setProfileMsg({ text: t("settings.account.nameSavedAddressNot") });
        setAddressCodeError(
          addressChange.code === "address_change_needs_admin"
            ? t("settings.account.noEmailProviderAddress")
            : t("settings.account.addressCodeNeeded"),
        );
        haptic("warning");
        return;
      }
      setProfilePassword("");
      setAddressCode("");
      setAddressCodeSent(false);
      setAddressCodeError(null);
      // A new address must be verified before the next sign-in — say so now
      // so the user isn't locked out without understanding why.
      setProfileMsg({
        text: changingEmail && nextEmail ? t("settings.account.verifyEmailSent") : t("settings.account.profileUpdated"),
      });
      haptic("success");
    } catch (err) {
      // A wrong or missing current password comes back as 401 with
      // { error: "Current password is incorrect" }. Show it on the field and
      // leave everything else alone: the name, the address and what was typed
      // stay put, so a second attempt is one keystroke away. A 401 that is not
      // about the password (an expired session) keeps the old message path.
      if (needsPassword && err instanceof CloudApiError && err.status === 401 && /password/i.test(err.message)) {
        setProfilePasswordError(t("settings.account.currentPasswordIncorrect"));
        profilePasswordRef.current?.focus();
        haptic("error");
        return;
      }
      // A refused or missing confirmation code belongs under the code field,
      // not in a toast: it is one field away from fixed.
      if (err instanceof CloudApiError && err.code === "address_code_required") {
        setAddressCodeError(err.message);
        haptic("error");
        return;
      }
      if (err instanceof CloudApiError && err.code === "address_change_needs_admin") {
        setProfileMsg({ text: t("settings.account.noEmailProviderAddress"), error: true });
        haptic("error");
        return;
      }
      // Everything else is a session-level failure (expired session, server
      // down, offline): nothing the user can fix on a field, so it goes to a
      // toast instead of growing a red paragraph under the form.
      toast({
        title: t("login.cloud.error"),
        description: err instanceof CloudApiError ? err.message : undefined,
        variant: "destructive",
      });
      haptic("error");
    } finally {
      setProfileSaving(false);
    }
  };

  /** Mail a confirmation code to the address already on the account. */
  const sendAddressCode = async () => {
    if (!session || addressCodeBusy) return;
    setAddressCodeBusy(true);
    setAddressCodeError(null);
    haptic("light");
    try {
      await requestAddressCode(session);
      setAddressCodeSent(true);
      haptic("success");
    } catch (err) {
      setAddressCodeError(err instanceof CloudApiError ? err.message : t("login.cloud.error"));
      haptic("error");
    } finally {
      setAddressCodeBusy(false);
    }
  };

  /** The code field and its send button, rendered by whichever form needs proof
   *  of the current address. */
  const addressCodeField = (id: string) => (
    <FormField
      htmlFor={id}
      label={t("settings.account.addressCode")}
      error={addressCodeError}
      hint={t("settings.account.addressCodeHint")}
    >
      <div className="flex items-center gap-2">
        <input
          id={id}
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
          dir="ltr"
          value={addressCode}
          onChange={(e) => {
            setAddressCode(e.target.value.replace(/[^0-9]/g, "").slice(0, 6));
            if (addressCodeError) setAddressCodeError(null);
          }}
          placeholder="000000"
          className={cn(
            "w-full h-9 px-3 bg-background border rounded-md text-sm font-mono tracking-[0.3em] outline-none focus:border-primary",
            addressCodeError ? "border-destructive" : "border-border",
          )}
        />
        <Button type="button" variant="outline" size="sm" onClick={sendAddressCode} disabled={addressCodeBusy}>
          {addressCodeBusy ? <Loader2 className="size-3.5 animate-spin" /> : null}
          {addressCodeSent ? t("settings.account.resendCode") : t("settings.account.sendCode")}
        </Button>
      </div>
    </FormField>
  );

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!session) return;
    setPasswordSaving(true);
    setPasswordMsg(null);
    try {
      const updatedSession = await changeCloudPassword(session, {
        currentPassword: account?.user.hasPassword ? currentPassword : undefined,
        password: newPassword,
        ...(account?.user.hasPassword ? {} : { addressCode }),
      });
      setSession(updatedSession);
      setCurrentPassword("");
      setNewPassword("");
      setAddressCode("");
      setAddressCodeSent(false);
      setAddressCodeError(null);
      setPasswordMsg({ text: t("settings.account.passwordChanged") });
      haptic("success");
    } catch (err) {
      // A rejected password is a field-level problem the form can point at;
      // a dead session or an unreachable Worker is not, so it goes to a toast.
      const fieldLevel = err instanceof CloudApiError && err.status >= 400 && err.status < 500;
      if (err instanceof CloudApiError && err.code === "password_needs_admin") {
        setPasswordMsg({ text: t("settings.account.noEmailProviderPassword"), error: true });
      } else if (err instanceof CloudApiError && err.code === "address_code_required") {
        // The code is the field to fix, so the message goes there rather than
        // under the password box the user just filled in correctly.
        setAddressCodeError(err.message);
      } else if (fieldLevel) {
        setPasswordMsg({ text: (err as CloudApiError).message, error: true });
      } else {
        toast({
          title: t("login.cloud.error"),
          description: err instanceof CloudApiError ? err.message : undefined,
          variant: "destructive",
        });
      }
      haptic("error");
    } finally {
      setPasswordSaving(false);
    }
  };

  const handleSendResetLink = async () => {
    if (!session || resetSending) return;
    setResetSending(true);
    setResetMsg(null);
    haptic("light");
    try {
      await requestAccountPasswordReset(session);
      setResetMsg({ text: t("settings.account.resetLinkSent") });
      haptic("success");
    } catch (err) {
      setResetMsg({ text: err instanceof CloudApiError ? err.message : t("login.cloud.error"), error: true });
      haptic("error");
    } finally {
      setResetSending(false);
    }
  };

  const handleExport = async () => {
    if (!session) return;
    setExporting(true);
    haptic("light");
    try {
      const data = await exportCloudAccount(session);
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      downloadBlob(blob, `osler-account-export-${new Date().toISOString().slice(0, 10)}.json`);
      haptic("success");
    } catch {
      haptic("error");
    } finally {
      setExporting(false);
    }
  };

  const handleSignOut = async () => {
    haptic("warning");
    await logoutCloudAccount(session);
    window.location.reload();
  };

  const handleDelete = async () => {
    if (!session) return;
    setDeleteBusy(true);
    setDeleteError("");
    try {
      await deleteCloudAccount(session, {
        password: account?.user.hasPassword ? deletePassword : undefined,
        ...(account?.user.hasPassword ? {} : { addressCode }),
      });
      haptic("success");
      window.location.reload();
    } catch (err) {
      setDeleteError(err instanceof CloudApiError && err.code === "deletion_needs_admin"
        ? t("settings.account.noEmailProviderDelete")
        : err instanceof CloudApiError ? err.message : t("login.cloud.error"));
      haptic("error");
    } finally {
      setDeleteBusy(false);
    }
  };

  if (!cloudActive) {
    return (
      <Card className="p-5">
        <h2 className="text-base font-semibold flex items-center gap-2 mb-2">
          <User className="size-4 text-primary" />
          {t("settings.account.title")}
        </h2>
        <p className="text-xs text-muted-foreground mb-4">
          {t("settings.account.localGuestDesc")}
        </p>
        <div className="p-4 rounded-lg bg-muted/30 border border-border text-xs text-muted-foreground space-y-1">
          <div className="font-semibold text-foreground">{t("settings.account.localGuest")}</div>
          <p>{t("login.demoNote")}</p>
        </div>
      </Card>
    );
  }

  if (loading) {
    return (
      <Card className="flex flex-row items-center justify-center p-8 text-muted-foreground">
        <Loader2 className="size-6 animate-spin me-2" />
        <span>{t("common.loading")}</span>
      </Card>
    );
  }

  if (!session || !account) {
    return (
      <Card className="p-5">
        <h2 className="text-base font-semibold flex items-center gap-2 mb-2">
          <User className="size-4 text-primary" />
          {t("settings.account.title")}
        </h2>
        <p className="text-xs text-muted-foreground mb-4">
          {t("settings.account.localGuestDesc")}
        </p>
        {session && accountUnconfirmed && (
          <p className="text-xs text-warning mb-4" role="status">
            {t("settings.account.unconfirmed")}
          </p>
        )}
        <Button onClick={() => window.location.reload()} size="default" className="gap-2">
          <User className="size-4" />
          {t("login.signIn")}
        </Button>
      </Card>
    );
  }

  return (
    <div className="space-y-5">
      {/* The plan, when this instance sells one. The component renders nothing
          at all when it does not, so most students never see it. */}
      <PlanCard />
      {/* Account Overview Header */}
      <Card className="p-5">
        <div className="flex items-center gap-3 sm:gap-4">
          <div className="size-12 sm:size-14 rounded-full bg-gradient-to-br from-primary to-primary/60 flex items-center justify-center text-xl font-bold text-primary-foreground shrink-0 shadow-e1">
            {account.user.displayName.slice(0, 2).toUpperCase()}
          </div>
          <div className="flex-1 min-w-0">
            {/* Wrap, don't squeeze: at 320px the sign-out button left the
                name no room at all beside the role badge - the badge was
                the only thing on the line. It drops below the name now. */}
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <h2 className="text-lg font-bold truncate">{account.user.displayName}</h2>
              <span className={cn(
                "text-2xs uppercase font-semibold px-2 py-0.5 rounded-full border shrink-0",
                isAdminRole(account.user.role)
                  ? "bg-primary/10 text-primary-bright border-primary/30"
                  : "bg-muted text-muted-foreground border-border"
              )}>
                {t(roleLabelKey(account.user.role) as any)}
              </span>
            </div>
            <p className="text-xs text-muted-foreground mt-0.5 truncate">
              <bdi>@{account.user.username}</bdi>{account.user.email ? <> · <bdi>{account.user.email}</bdi></> : null}
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={handleSignOut}
            className="gap-1.5 shrink-0 text-xs"
            aria-label={t("settings.account.signOut")}
          >
            <LogOut className="size-3.5" />
            {/* Icon-only under 400px: the labelled button was what squeezed
                the name/email column to ~65px at 320px. */}
            <span className="hidden min-[400px]:inline">{t("settings.account.signOut")}</span>
          </Button>
        </div>
      </Card>

      {/* Cloud Sync Status */}
      <CloudSyncStatusCard />

      {/* Daily Goal Settings */}
      <Card className="p-5">
        <div className="flex items-start justify-between gap-3 mb-2">
          <div className="flex items-center gap-2">
            <Target className="size-4 text-primary" />
            <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              {t("dash.goal.title")}
            </h3>
          </div>
          {goalSavedMsg && (
            <span className="inline-flex items-center gap-1 text-2xs text-success font-medium animate-in fade-in duration-150">
              <CheckCircle2 className="size-3.5" />
              {t("dash.goal.saved")}
            </span>
          )}
          {goalSaveFailed && (
            <span className="text-2xs font-medium text-warning">
              {t("dash.goal.saveFailed")}
            </span>
          )}
        </div>

        <p className="text-xs text-muted-foreground mb-4">
          {t("dash.goal.dialogSubtitle")}
        </p>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-3">
          {[25, 50, 100, 150].map((presetVal) => {
            const isSelected = goalTarget === presetVal;
            return (
              <button
                key={presetVal}
                type="button"
                aria-pressed={isSelected}
                aria-label={t("dash.goal.questionsLabel", { n: presetVal })}
                onClick={async () => {
                  const previous = goalTarget;
                  setGoalDraft(null);
                  setGoalInvalid(false);
                  setGoalTarget(presetVal);
                  try {
                    await dailyGoal.save({ target: presetVal });
                  } catch {
                    setGoalTarget(previous);
                    setGoalSaveFailed(true);
                    return;
                  }
                  setGoalSaveFailed(false);
                  setGoalSavedMsg(true);
                  haptic("selection");
                  setTimeout(() => setGoalSavedMsg(false), 2000);
                }}
                className={cn(
                  "p-2.5 rounded-lg border text-start transition-[color,background-color,border-color,box-shadow,transform] flex flex-col justify-between h-16",
                  isSelected
                    ? "border-primary bg-primary/10 text-primary-bright font-bold shadow-e1"
                    : "border-border bg-card hover:border-border/80 text-foreground"
                )}
              >
                <div className="flex items-center justify-between w-full">
                  <span className="text-base font-bold tabular-nums">{presetVal}</span>
                  {isSelected && <CheckCircle2 className="size-3 text-primary shrink-0" />}
                </div>
                <span className="text-2xs font-medium text-muted-foreground">
                  {t("dash.goal.questionsUnit")}
                </span>
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-3 pt-1">
          <label htmlFor="custom-daily-goal" className="text-xs text-muted-foreground whitespace-nowrap">
            {t("dash.goal.customTarget")}:
          </label>
          <input
            id="custom-daily-goal"
            type="number"
            inputMode="numeric"
            min={DAILY_GOAL_MIN}
            max={DAILY_GOAL_MAX}
            value={goalDraft ?? goalTarget}
            onChange={(e) => {
              setGoalDraft(e.target.value);
              setGoalInvalid(false);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void commitGoalDraft();
              }
            }}
            onBlur={() => {
              void commitGoalDraft();
              if (goalDirtyRef.current) haptic("success");
              goalDirtyRef.current = false;
            }}
            aria-invalid={goalInvalid || undefined}
            aria-describedby={goalInvalid ? "custom-daily-goal-invalid" : undefined}
            className="w-24 h-8 px-2.5 bg-background border border-border rounded-md text-xs font-semibold outline-none focus:border-primary tabular-nums"
          />
          {goalInvalid && (
            <span id="custom-daily-goal-invalid" role="alert" className="text-2xs font-medium text-destructive">
              {t("dash.goal.invalidRange", { min: DAILY_GOAL_MIN, max: DAILY_GOAL_MAX })}
            </span>
          )}
        </div>
      </Card>

      {/* Profile Details Form */}
      <Card className="p-5">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-3">
          {t("login.displayName")} & {t("login.email")}
        </h3>
        <form onSubmit={handleUpdateProfile} className="space-y-4">
          <FormField htmlFor="account-display-name" label={t("settings.account.displayName")} required>
            <input
              id="account-display-name"
              type="text"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              required
              maxLength={80}
              className="w-full h-9 px-3 bg-background border border-border rounded-md text-sm outline-none focus:border-primary"
            />
          </FormField>
          <FormField
            htmlFor="account-email"
            label={t("settings.account.email")}
            description={t("login.emailOptional")}
          >
            <input
              id="account-email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder={t("login.emailPlaceholder")}
              className="w-full h-9 px-3 bg-background border border-border rounded-md text-sm outline-none focus:border-primary"
            />
          </FormField>
          {passwordRequired && (
            <FormField
              htmlFor="account-email-password"
              label={t("settings.account.emailChangePassword")}
              required
              error={profilePasswordError}
              hint={t("settings.account.emailChangePasswordHint")}
            >
              <input
                id="account-email-password"
                ref={profilePasswordRef}
                type="password"
                value={profilePassword}
                onChange={(e) => {
                  setProfilePassword(e.target.value);
                  if (profilePasswordError) setProfilePasswordError(null);
                }}
                required
                autoComplete="current-password"
                aria-invalid={profilePasswordError ? true : undefined}
                aria-describedby={
                  profilePasswordError ? "account-email-password-error" : "account-email-password-hint"
                }
                className={cn(
                  "w-full h-9 px-3 bg-background border rounded-md text-sm outline-none focus:border-primary",
                  profilePasswordError ? "border-destructive" : "border-border",
                )}
              />
            </FormField>
          )}
          {profileNeedsAddressCode && proofUnavailable && (
            <FormNotice tone="warning" message={t("settings.account.noEmailProviderAddress")} />
          )}
          {profileNeedsAddressCode && emailCodeAvailable === true && addressCodeField("account-address-code")}
          {profileMsg && (
            <p className={cn("text-xs", profileMsg.error ? "text-destructive" : "text-success")}>
              {profileMsg.text}
            </p>
          )}
          <Button type="submit" size="sm" disabled={profileSaving} className="gap-1.5">
            {profileSaving ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
            {t("settings.account.updateProfile")}
          </Button>
        </form>
      </Card>

      {/* Password & Security */}
      <Card className="p-5">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-3 flex items-center gap-2">
          <KeyRound className="size-4 text-primary" />
          {t("settings.account.security")}
        </h3>
        <div className="space-y-4">
          <div className="p-3 rounded-lg bg-muted/40 border border-border flex items-center justify-between text-xs">
            <div>
              <div className="font-semibold text-foreground mb-0.5">{t("settings.account.providers")}</div>
              <div className="text-muted-foreground flex items-center gap-2">
                {account.providers.includes("google") && (
                  <span className="flex items-center gap-1 text-primary font-medium">
                    <ShieldCheck className="size-3 text-success" />
                    {t("settings.account.providerGoogle")}
                  </span>
                )}
                {account.user.hasPassword && (
                  <span className="flex items-center gap-1 text-foreground font-medium">
                    <ShieldCheck className="size-3 text-success" />
                    {t("settings.account.providerPassword")}
                  </span>
                )}
              </div>
            </div>
          </div>

          <form onSubmit={handleChangePassword} className="space-y-3 pt-2">
            {account.user.hasPassword && (
              <FormField htmlFor="current-password" label={t("settings.account.currentPassword")} required>
                <input
                  id="current-password"
                  name="current-password"
                  autoComplete="current-password"
                  type="password"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  required
                  className="w-full h-9 px-3 bg-background border border-border rounded-md text-sm outline-none focus:border-primary"
                />
              </FormField>
            )}
            <FormField
              htmlFor="new-password"
              label={account.user.hasPassword ? t("settings.account.newPassword") : t("settings.account.setPassword")}
              required
            >
              <input
                id="new-password"
                name="new-password"
                autoComplete="new-password"
                type="password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                minLength={8}
                required
                placeholder={t("login.passwordSecurePlaceholder")}
                className="w-full h-9 px-3 bg-background border border-border rounded-md text-sm outline-none focus:border-primary"
              />
            </FormField>
            {passwordNeedsAddressCode && proofUnavailable && (
              <FormNotice tone="warning" message={t("settings.account.noEmailProviderPassword")} />
            )}
            {passwordNeedsAddressCode && emailCodeAvailable === true && addressCodeField("password-address-code")}
            {passwordMsg && (
              <p className={cn("text-xs", passwordMsg.error ? "text-destructive" : "text-success")}>
                {passwordMsg.text}
              </p>
            )}
            <Button type="submit" size="sm" variant="outline" disabled={passwordSaving || (passwordNeedsAddressCode && proofUnavailable)} className="gap-1.5">
              {passwordSaving ? <Loader2 className="size-3.5 animate-spin" /> : <KeyRound className="size-3.5" />}
              {account.user.hasPassword ? t("settings.account.changePassword") : t("settings.account.setPassword")}
            </Button>
          </form>

          {emailEnabled && (
            <div className="pt-2 mt-2 border-t border-border">
              <div className="text-xs font-semibold text-foreground mb-1 pt-2">
                {t("settings.account.resetViaEmail")}
              </div>
              {account.user.email ? (
                <>
                  <p className="text-xs text-muted-foreground mb-3">
                    {t("settings.account.resetViaEmailDesc", { email: account.user.email })}
                  </p>
                  {resetMsg && (
                    <p className={cn("text-xs mb-2", resetMsg.error ? "text-destructive" : "text-success")}>
                      {resetMsg.text}
                    </p>
                  )}
                  <Button type="button" size="sm" variant="outline" disabled={resetSending} onClick={handleSendResetLink} className="gap-1.5">
                    {resetSending ? <Loader2 className="size-3.5 animate-spin" /> : <KeyRound className="size-3.5" />}
                    {t("settings.account.sendResetLink")}
                  </Button>
                </>
              ) : (
                <p className="text-xs text-muted-foreground pt-1">
                  {t("settings.account.resetNoEmail")}
                </p>
              )}
            </div>
          )}
        </div>
      </Card>

      {/* Export & Danger Zone */}
      <Card className="p-5">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-3 flex items-center gap-2">
          <Database className="size-4 text-primary" />
          {t("settings.section.backup")} & {t("settings.account.deleteAccount")}
        </h3>
        <div className="space-y-4">
          <div className="flex items-center justify-between gap-4 p-3.5 rounded-lg border border-border">
            <div>
              <div className="text-sm font-semibold">{t("settings.account.exportData")}</div>
              <div className="text-xs text-muted-foreground">{t("settings.account.exportDesc")}</div>
            </div>
            <Button variant="outline" size="sm" onClick={handleExport} disabled={exporting} className="gap-1.5 shrink-0 text-xs">
              {exporting ? <Loader2 className="size-3.5 animate-spin" /> : <Download className="size-3.5" />}
              {t("settings.account.exportButton")}
            </Button>
          </div>

          <div className="flex items-center justify-between gap-4 p-3.5 rounded-lg border border-destructive/30 bg-destructive/5">
            <div>
              <div className="text-sm font-semibold text-destructive">{t("settings.account.deleteAccount")}</div>
              <div className="text-xs text-muted-foreground">{t("settings.account.deleteDesc")}</div>
            </div>
            <Button variant="destructive" size="sm" onClick={() => setDeleteOpen(true)} className="gap-1.5 shrink-0 text-xs">
              <Trash2 className="size-3.5" />
              {t("settings.account.deleteAccount")}
            </Button>
          </div>
        </div>
      </Card>

      {/* Delete Account Dialog */}
      <AnimatePresence>
        {deleteOpen && (
          <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
            <Motion.div
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.95 }}
              className="bg-card border border-border rounded-xl p-6 max-w-md w-full space-y-4 shadow-e4"
            >
              <div className="flex items-center gap-3 text-destructive">
                <AlertTriangle className="size-6 shrink-0" />
                <h3 className="text-lg font-bold">{t("settings.account.deleteConfirmTitle")}</h3>
              </div>
              <p className="text-xs text-muted-foreground leading-relaxed">
                {t(account.user.hasPassword ? "settings.account.deleteConfirmPrompt" : "settings.account.deleteConfirmPromptCode")}
              </p>

              <div>
                <label htmlFor="account-delete-confirm" className="text-2xs font-semibold text-muted-foreground uppercase tracking-wider">
                  {t("settings.account.typeDelete")}
                </label>
                <input
                  id="account-delete-confirm"
                  type="text"
                  value={deleteConfirmText}
                  onChange={(e) => setDeleteConfirmText(e.target.value)}
                  placeholder="DELETE"
                  className="mt-1 w-full h-9 px-3 bg-background border border-border rounded-md text-sm outline-none focus:border-destructive"
                />
              </div>

              {account.user.hasPassword && (
                <div>
                  <label htmlFor="account-delete-password" className="text-2xs font-semibold text-muted-foreground uppercase tracking-wider">
                    {t("settings.account.currentPassword")}
                  </label>
                  <input
                    id="account-delete-password"
                    type="password"
                    value={deletePassword}
                    onChange={(e) => setDeletePassword(e.target.value)}
                    required
                    className="mt-1 w-full h-9 px-3 bg-background border border-border rounded-md text-sm outline-none focus:border-destructive"
                  />
                </div>
              )}

              {!account.user.hasPassword && proofUnavailable && (
                <FormNotice tone="warning" message={t("settings.account.noEmailProviderDelete")} />
              )}
              {!account.user.hasPassword && emailCodeAvailable === true && addressCodeField("account-delete-address-code")}

              {deleteError && <FormNotice tone="error" message={deleteError} />}

              <div className="flex items-center justify-end gap-2 pt-2">
                <Button variant="ghost" size="sm" onClick={() => { setDeleteOpen(false); setDeleteConfirmText(""); setDeletePassword(""); setDeleteError(""); }}>
                  {t("common.cancel")}
                </Button>
                <Button
                  variant="destructive"
                  size="sm"
                  disabled={deleteConfirmText !== "DELETE" || (account.user.hasPassword ? !deletePassword : proofUnavailable || addressCode.length !== 6) || deleteBusy}
                  onClick={handleDelete}
                  className="gap-1.5"
                >
                  {deleteBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
                  {t("settings.account.deleteConfirmButton")}
                </Button>
              </div>
            </Motion.div>
          </div>
        )}
      </AnimatePresence>
    </div>
  );
}
