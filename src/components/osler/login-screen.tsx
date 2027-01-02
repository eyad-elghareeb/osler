"use client";

import { readSession, removeSession } from "@/lib/osler/local";
import * as React from "react";
import { m as Motion } from "framer-motion";
import {
  ArrowRight,
  Check,
  Loader2,
  ShieldCheck,
  ShieldAlert,
  Eye,
  EyeOff,
  X,
  RotateCcw,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { OslerMark } from "@/components/osler/osler-mark";
import { FormNotice } from "@/components/osler/ui-primitives";
import { useI18n } from "./i18n-provider";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import { MOTION_SPRING, MOTION_TRANSITION } from "@/lib/osler/motion";
import { getConfig } from "@/lib/osler/config";
import {
  CloudApiError,
  SESSION_EXPIRED_FLAG,
  cloudEnabled,
  cloudGoogleEnabled,
  cloudUsernameAvailable,
  confirmEmailVerify,
  confirmPasswordReset,
  cloudEmailCodeEnabled,
  loginCloudAccount,
  registerCloudAccount,
  requestLoginCode,
  verifyLoginCode,
  requestEmailVerify,
  requestInstanceAccess,
  requestPasswordReset,
  startGoogleLogin,
  verifyGuestTurnstile,
  fetchGuestCohorts,
  fetchSignupCohorts,
  mintGuestCredential,
  type GuestCohortOption,
} from "@/lib/osler/cloud";
import { useTurnstile } from "@/hooks/use-turnstile";

declare global {
  interface Window {
    turnstile?: {
      render: (
        container: HTMLElement,
        options: {
          sitekey: string;
          callback: (token: string) => void;
          "expired-callback": () => void;
          theme?: "light" | "dark" | "auto";
          size?: "normal" | "compact" | "flexible";
        },
      ) => string;
      remove: (widgetId: string) => void;
      /** Re-issue the challenge in-place and produce a fresh single-use token. */
      reset: (widgetId: string) => void;
      /** Raised when the challenge cannot be delivered (blocked, offline). */
      "error-callback"?: () => void;
    };
  }
}

interface LoginScreenProps {
  onLogin: (username: string) => void;
  /** When set, show the corresponding error banner (e.g. Google OAuth failure). */
  cloudAuthError?: "google" | "email_claimed" | "invite" | "cohort";
  /** Hide the guest entry (used by the admin panel — guests have no role). */
  hideGuest?: boolean;
  /** Same-origin absolute URL Google returns to (lets /admin round-trip). */
  googleReturnTo?: string;
}

/** Per-mode form heading — the screen re-describes itself as it switches. */
const MODE_COPY = {
  login: { title: "login.modeLoginTitle", desc: "login.modeLoginDesc" },
  code: { title: "login.modeCodeTitle", desc: "login.modeCodeDesc" },
  register: { title: "login.modeRegisterTitle", desc: "login.modeRegisterDesc" },
  reset: { title: "login.modeResetTitle", desc: "login.modeResetDesc" },
  verify: { title: "login.modeVerifyTitle", desc: "login.modeVerifyDesc" },
} as const;

/** FormNotice is the canonical status line — see ui-primitives. */

export function LoginScreen({ onLogin, cloudAuthError, hideGuest, googleReturnTo }: LoginScreenProps) {
  const { t, rtl } = useI18n();
  const [username, setUsername] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [passwordConfirm, setPasswordConfirm] = React.useState("");
  const [showPassword, setShowPassword] = React.useState(false);
  const [showPasswordConfirm, setShowPasswordConfirm] = React.useState(false);
  const [cloudMode, setCloudMode] = React.useState<"login" | "register" | "reset" | "verify" | "code">("login");
  const [cloudActive, setCloudActive] = React.useState(false);
  // Whether the instance check has come back yet. A submit that lands before
  // it resolves must wait for it: the alternative is a credential form that
  // quietly creates a local profile because the answer had not arrived.
  const [cloudResolved, setCloudResolved] = React.useState(false);
  const [cloudGoogleActive, setCloudGoogleActive] = React.useState(false);
  // Whether this instance can actually mail a code. An older Worker does not
  // report it, and the option hides rather than offering a form that cannot
  // deliver anything.
  const [cloudEmailCodeActive, setCloudEmailCodeActive] = React.useState(false);
  // Whether a code has been requested in this session — the form asks for the
  // address first and the code second, so the two never compete for attention.
  const [codeSent, setCodeSent] = React.useState(false);
  const [code, setCode] = React.useState("");
  // Shared iPad: checked means the 30-day refresh token is NOT left on the
  // device. Unchecked (the default) keeps today's behaviour.
  const [sharedDevice, setSharedDevice] = React.useState(false);
  const [email, setEmail] = React.useState("");
  const [displayName, setDisplayName] = React.useState("");
  const [cloudBusy, setCloudBusy] = React.useState(false);
  const [cloudError, setCloudError] = React.useState("");
  const [unverified, setUnverified] = React.useState(false);
  // Resend cooldown: after a reset/verification mail goes out, the submit
  // button shows a 60s countdown instead of firing again. The server reuses
  // outstanding tokens anyway — this stops accidental double-taps.
  const [cooldownUntil, setCooldownUntil] = React.useState(0);
  const [nowTick, setNowTick] = React.useState(0);
  const [resetSent, setResetSent] = React.useState(false);
  const [resetToken, setResetToken] = React.useState("");
  const [verifyState, setVerifyState] = React.useState<"idle" | "verifying" | "password" | "success" | "error">("idle");
  // While the address is unverified and the account holds a password,
  // the link alone does not confirm it — the server asks for that
  // password too, so a mailbox click cannot activate a password set
  // before mailbox proof. The token stays in state (never back in
  // the URL) until the prompt is answered.
  const [verifyToken, setVerifyToken] = React.useState("");
  const [verifyPassword, setVerifyPassword] = React.useState("");
  const [verifyPasswordWrong, setVerifyPasswordWrong] = React.useState(false);
  const [verifyBusy, setVerifyBusy] = React.useState(false);
  const [verifySent, setVerifySent] = React.useState(false);
  const [usernameStatus, setUsernameStatus] = React.useState<"idle" | "checking" | "available" | "taken">("idle");
  const [turnstileToken, setTurnstileToken] = React.useState("");
  // Invite-only instances: the field appears when the server says a code is
  // needed (a 403 with code invite_required), so an open instance never shows
  // a box nobody has to fill.
  const [inviteNeeded, setInviteNeeded] = React.useState(false);
  const [inviteCode, setInviteCode] = React.useState("");
  // The batch a new account enrols in, picked on the register form.
  // Loaded when the form first opens; empty (no listed batches, or an
  // older Worker) hides the picker and registration lands in the
  // default batch as it always did. One batch arrives pre-picked;
  // several start unpicked so the student actually chooses.
  const [signupCohorts, setSignupCohorts] = React.useState<GuestCohortOption[]>([]);
  const [signupCohortsLoaded, setSignupCohortsLoaded] = React.useState(false);
  const [signupCohort, setSignupCohort] = React.useState("");
  const [signupSemester, setSignupSemester] = React.useState("");
  const [accessOpen, setAccessOpen] = React.useState(false);
  const [accessEmail, setAccessEmail] = React.useState("");
  const [accessNote, setAccessNote] = React.useState("");
  const [accessBusy, setAccessBusy] = React.useState(false);
  const [accessSent, setAccessSent] = React.useState(false);
  const [accessError, setAccessError] = React.useState("");
  // True while a #cloudAuth ticket is being consumed (set from the initial
  // hash — the provider clears it via navigation on success or the error
  // event on failure). Covers the form so a half-signed-in user can't
  // double-submit the password form mid-consume.
  const [googleBusy, setGoogleBusy] = React.useState(
    () => typeof window !== "undefined" && window.location.hash.startsWith("#cloudAuth"),
  );

  // Guest dialog — display-name picker with its own Turnstile gate.
  const [guestDialogOpen, setGuestDialogOpen] = React.useState(false);
  const [guestName, setGuestName] = React.useState("");
  const [guestTurnstileToken, setGuestTurnstileToken] = React.useState("");
  const [guestVerifying, setGuestVerifying] = React.useState(false);
  const [guestError, setGuestError] = React.useState("");
  const [guestCohorts, setGuestCohorts] = React.useState<GuestCohortOption[]>([]);
  const [guestCohort, setGuestCohort] = React.useState("");
  const [guestSemester, setGuestSemester] = React.useState("");

  /** The main form's security check gates submit. Self-hosters without a site
   *  key are never blocked — the worker does not demand a token in that case
   *  either, so gating here would lock them out of their own instance. */
  const turnstileRequired = cloudActive && !!getConfig().cloud.turnstileSiteKey;
  const turnstilePending = turnstileRequired && !turnstileToken;
  const emailEnabled = getConfig().email?.enabled !== false;

  const turnstile = useTurnstile({
    sitekey: cloudActive ? getConfig().cloud.turnstileSiteKey : undefined,
    active: cloudActive,
    onToken: setTurnstileToken,
    onExpired: () => setTurnstileToken(""),
    action: "osler-auth",
  });
  const turnstileRef = turnstile.containerRef;

  // Turnstile tokens are single-use: once a submit fires (success OR failure)
  // the presented token is spent. Reset the widget so the next attempt carries
  // a fresh token instead of re-sending a dead one and bouncing off the
  // server's fail-closed check.
  const resetTurnstile = React.useCallback(() => {
    setTurnstileToken("");
    turnstile.reset();
  }, [turnstile.reset]);

  // Guests have no account to submit the main form, so their Turnstile
  // challenge lives in the guest dialog. Same hook, scoped to the dialog's
  // container (mounted only while it is open).
  const guestTurnstileEnabled = cloudActive && !!getConfig().cloud.turnstileSiteKey;

  const guestTurnstile = useTurnstile({
    sitekey: getConfig().cloud.turnstileSiteKey,
    active: guestDialogOpen && guestTurnstileEnabled,
    onToken: (token) => {
      setGuestTurnstileToken(token);
      setGuestError("");
    },
    onExpired: () => setGuestTurnstileToken(""),
    action: "osler-guest",
  });
  const guestTurnstileRef = guestTurnstile.containerRef;
  const resetGuestTurnstile = React.useCallback(() => {
    setGuestTurnstileToken("");
    guestTurnstile.reset();
  }, [guestTurnstile.reset]);

  React.useEffect(() => {
    if (!guestDialogOpen || !cloudActive) return;
    let cancelled = false;
    void fetchGuestCohorts().then((rows) => {
      if (cancelled) return;
      setGuestCohorts(rows);
      setGuestCohort((prev) => prev || rows[0]?.id || "");
    });
    return () => { cancelled = true; };
  }, [guestDialogOpen, cloudActive]);

  const loadSignupCohorts = React.useCallback(async () => {
    const rows = await fetchSignupCohorts();
    setSignupCohorts(rows);
    setSignupCohortsLoaded(true);
    // A pick the fresh list no longer offers is dropped, and a single
    // batch on offer arrives pre-picked — there is no choice to make.
    setSignupCohort((prev) =>
      rows.some((row) => row.id === prev) ? prev : rows.length === 1 ? rows[0].id : "",
    );
    setSignupSemester((prev) =>
      rows.some((row) => row.semesters.some((semester) => semester.id === prev)) ? prev : "",
    );
  }, []);

  React.useEffect(() => {
    if (!cloudActive || cloudMode !== "register" || signupCohortsLoaded) return;
    void loadSignupCohorts();
  }, [cloudActive, cloudMode, signupCohortsLoaded, loadSignupCohorts]);

  const handleVerifyPassword = async () => {
    if (!verifyToken || !verifyPassword || verifyBusy) return;
    setVerifyBusy(true);
    setVerifyPasswordWrong(false);
    try {
      const res = await confirmEmailVerify(verifyToken, verifyPassword);
      setVerifyPassword("");
      setVerifyState(res.verified ? "success" : "error");
    } catch (error) {
      if (error instanceof CloudApiError && error.code === "verify_password_required") {
        setVerifyPasswordWrong(true);
      } else {
        setVerifyState("error");
      }
    } finally {
      setVerifyBusy(false);
    }
  };

  const handleGuestContinue = async () => {
    const name = guestName.trim();
    if (!name || guestVerifying) return;
    if (guestTurnstileEnabled) {
      if (!guestTurnstileToken) {
        setGuestError(t("login.guestTurnstileRequired"));
        haptic("error");
        return;
      }
      setGuestVerifying(true);
      setGuestError("");
      try {
        const ok = await verifyGuestTurnstile(guestTurnstileToken, { cohort: guestCohort || undefined, semester: guestSemester || undefined });
        if (!ok) {
          setGuestError(t("login.guestTurnstileFailed"));
          resetGuestTurnstile();
          haptic("error");
          return;
        }
      } catch {
        setGuestError(t("login.guestVerifyError"));
        resetGuestTurnstile();
        haptic("error");
        return;
      } finally {
        setGuestVerifying(false);
      }
    }
    if (!guestTurnstileEnabled && guestCohort) {
      // No bot check on this instance: still mint the credential for the
      // picked batch/semester, or content reads land in the default scope.
      await mintGuestCredential({ cohort: guestCohort, semester: guestSemester || undefined });
    }
    haptic("success");
    setGuestDialogOpen(false);
    setGuestName("");
    onLogin(name);
  };

  React.useEffect(() => {
    let cancelled = false;
    void cloudEnabled().then((enabled) => {
      if (cancelled) return;
      setCloudActive(enabled);
      setCloudResolved(true);
      if (enabled) {
        // An explicit `false` from /v1/health means "not configured" and is
        // trusted immediately; a network throw is transient and retried twice
        // so a blip doesn't hide the Google button for the whole visit.
        let attempts = 0;
        const check = () => {
          void cloudGoogleEnabled().then((gEnabled) => {
            if (!cancelled) setCloudGoogleActive(gEnabled);
          }).catch(() => {
            if (cancelled) return;
            if (++attempts < 3) window.setTimeout(check, 1000);
            else setCloudGoogleActive(false);
          });
        };
        check();
        // The email-code option is offered only where the mail can actually go
        // out. One attempt is enough: a throw here means the health call is
        // unreachable, and hiding the option is the safe reading.
        void cloudEmailCodeEnabled().then((enabled) => {
          if (!cancelled) setCloudEmailCodeActive(enabled);
        }).catch(() => {
          if (!cancelled) setCloudEmailCodeActive(false);
        });
      }
    });
    const params = new URLSearchParams(window.location.search);
    // A password-reset or email-verify link carries a bearer token: either
    // surfaced at the top level (/?reset=TOKEN, /?verify=TOKEN, or their
    // /login?… forms once RouteGuard has normalized them) or, defensively,
    // still buried inside `next` from an old guest redirect. Recover from both.
    let reset = params.get("reset");
    if (!reset) {
      const nextRaw = params.get("next");
      if (nextRaw) reset = new URLSearchParams(nextRaw.replace(/^\//, "")).get("reset");
    }
    if (reset) {
      setResetToken(reset);
      setCloudMode("reset");
      params.delete("reset");
    }
    let verify = params.get("verify");
    if (!verify) {
      const nextRaw = params.get("next");
      if (nextRaw) verify = new URLSearchParams(nextRaw.replace(/^\//, "")).get("verify");
    }
    if (verify) {
      params.delete("verify");
      setVerifyToken(verify);
      setVerifyState("verifying");
      void confirmEmailVerify(verify)
        .then((res) => setVerifyState(res.verified ? "success" : "error"))
        .catch((error) => {
          if (error instanceof CloudApiError && error.code === "verify_password_required") {
            setVerifyState("password");
          } else {
            setVerifyState("error");
          }
        });
    }
    // Reset and verify tokens are bearer credentials — drop them from the URL
    // so they can't linger in browser history, bookmarks, or be leaked as a
    // Referer.
    if (reset || verify) {
      const cleanQuery = params.toString();
      history.replaceState(null, "", `${window.location.pathname}${cleanQuery ? `?${cleanQuery}` : ""}${window.location.hash}`);
    }
    // Surface the Google OAuth error from either the prop (passed by the
    // login page, which read it from searchParams) or a stray URL param.
    if (cloudAuthError === "google" || params.get("cloudAuthError") === "google") {
      setCloudError(t("login.googleError"));
    }
    if (cloudAuthError === "invite" || params.get("cloudAuthError") === "invite") {
      setInviteNeeded(true);
      setCloudError(t("login.inviteNeeded"));
    }
    if (cloudAuthError === "email_claimed" || params.get("cloudAuthError") === "email_claimed") {
      setCloudError(t("login.googleEmailClaimed"));
    }
    if (cloudAuthError === "cohort" || params.get("cloudAuthError") === "cohort") {
      // Google creation refused for want of a batch: land on the
      // register form, where the picker is, not the sign-in form.
      setCloudMode("register");
      setCloudError(t("login.googleBatchNeeded"));
    }
    // If a stored cloud session died (revoked / expired beyond the refresh
    // grace), tell the user why they're back on the login screen instead of
    // silently dropping them to a local-only account.
    if (readSession(SESSION_EXPIRED_FLAG)) {
      removeSession(SESSION_EXPIRED_FLAG);
      setCloudError(t("login.sessionExpired"));
    }
    return () => { cancelled = true; };
  }, [t, cloudAuthError]);

  // Late Google-ticket failures: the session provider consumes #cloudAuth
  // AFTER this screen mounted, so its query-param write can't reach the
  // effect above — this event carries the failure to the live form instead.
  React.useEffect(() => {
    const onAuthError = (e: Event) => {
      const kind = (e as CustomEvent).detail;
      setGoogleBusy(false);
      setCloudError(
        kind === "email_claimed" ? t("login.googleEmailClaimed")
        : kind === "expired" ? t("login.googleExpired")
        : kind === "offline" ? t("login.errOffline")
        : t("login.googleError"),
      );
      haptic("error");
    };
    window.addEventListener("osler-cloud-auth-error", onAuthError);
    return () => window.removeEventListener("osler-cloud-auth-error", onAuthError);
  }, [t]);

  // Safety: never trap the user behind the signing-in overlay — if neither
  // success (navigation unmounts us) nor the error event arrives, drop it.
  React.useEffect(() => {
    if (!googleBusy) return;
    const id = window.setTimeout(() => setGoogleBusy(false), 30_000);
    return () => window.clearTimeout(id);
  }, [googleBusy]);

  // Cooldown ticker — alive only while a cooldown runs. nowTick is
  // intentionally out of the dep array: the interval drives re-renders, and
  // listing it would recreate the timer every second.
  React.useEffect(() => {
    if (Date.now() >= cooldownUntil) return;
    const id = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [cooldownUntil]);

  const startCooldown = () => {
    setCooldownUntil(Date.now() + 60_000);
    setNowTick(Date.now());
  };
  const cooldownLeft = Math.max(0, Math.ceil((cooldownUntil - nowTick) / 1000));
  // Link-sending modes only — typing a new password with a token in hand is
  // never throttled.
  const coolingLink = cooldownLeft > 0 && ((cloudMode === "reset" && !resetToken) || cloudMode === "verify");

  // Map failures to guidance. Unknown-account and wrong-password stay one
  // message on purpose (telling them apart would let anyone probe which
  // usernames and emails have accounts).
  const friendlyError = (error: unknown): string => {
    if (error instanceof TypeError) return t("login.errOffline");
    if (!(error instanceof CloudApiError)) return t("login.cloud.error");
    if (error.status === 401) {
      // A refused code says so; the generic "no match" line is about a
      // username and password and would send the student to the wrong fix.
      if (error.code === "code_invalid") return t("login.codeRefused");
      if (error.code === "address_code_required") return t("login.addressCodeRequired");
      return t("login.errNoMatch");
    }
    if (error.status === 409) return t("login.errTaken");
    if (error.status === 429) return t("login.errRateLimited");
    if (error.status === 400) return /verif/i.test(error.message) ? t("login.errChallenge") : t("login.errInvalid");
    if (error.status >= 500) return t("login.errServer");
    return error.message || t("login.cloud.error");
  };

  // Live password rules (mirrors the server: 8+ chars, 2 of 4 classes).
  const pwClasses = [
    { met: password.length >= 8, label: t("login.passwordSecurePlaceholder") },
    { met: /[a-z]/.test(password), label: t("login.pwLower") },
    { met: /[A-Z]/.test(password), label: t("login.pwUpper") },
    { met: /[0-9]/.test(password), label: t("login.pwDigit") },
    { met: /[^A-Za-z0-9]/.test(password), label: t("login.pwSymbol") },
  ];
  const pwClassCount = pwClasses.slice(1).filter((r) => r.met).length;
  const pwAllMet = pwClasses[0].met && pwClassCount >= 2;

  // The form is `noValidate`, so these are the checks the browser used to run
  // and report in its own chrome language. Each one reports under its field.
  const [fieldErrors, setFieldErrors] = React.useState<Record<string, string | undefined>>({});
  React.useEffect(() => {
    setFieldErrors({});
  }, [cloudMode, resetToken]);

  /** Field-level messages for the current mode, plus the id of the first
   *  offending control so focus can follow the message. */
  const validateFields = (): { errors: Record<string, string | undefined>; firstId: string | null } => {
    const errors: Record<string, string | undefined> = {};
    const emailShown = (cloudMode === "reset" || cloudMode === "verify" || (cloudMode === "code" && !codeSent)) && !resetToken;
    const passwordShown = cloudMode !== "verify" && cloudMode !== "code" && (cloudMode !== "reset" || !!resetToken);
    if (emailShown) {
      if (!email.trim()) errors.email = t("login.fieldRequired");
      else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) errors.email = t("login.emailInvalid");
    }
    if (cloudMode === "login" || cloudMode === "register") {
      if (!username.trim()) errors.username = t("login.fieldRequired");
    }
    if (passwordShown) {
      if (!password) errors.password = t("login.fieldRequired");
      else if ((cloudMode === "register" || (cloudMode === "reset" && !!resetToken)) && (!pwAllMet || password.length > 200)) {
        errors.password = t("login.passwordWeak");
      }
    }
    if (cloudMode === "register") {
      if (!passwordConfirm) errors.passwordConfirm = t("login.fieldRequired");
      else if (passwordConfirm !== password) errors.passwordConfirm = t("login.passwordMismatch");
      // Several batches on offer and no invite code deciding: the
      // student chooses, here, instead of the server guessing.
      if (signupCohorts.length > 1 && !inviteCode.trim() && !signupCohort) {
        errors.cohort = t("login.signupBatchRequired");
      }
    }
    if (cloudMode === "code" && codeSent && !/^\d{6}$/.test(code)) errors.code = t("login.codeInvalid");
    // Field key -> the control's id, in the order the fields appear.
    const order: Array<[string, string]> = [
      ["cohort", "signup-cohort"],
      ["email", "email"],
      ["username", "username"],
      ["password", "password"],
      ["passwordConfirm", "password-confirm"],
      ["code", "signin-code"],
    ];
    const first = order.find(([key]) => errors[key])?.[1] ?? null;
    return { errors, firstId: first };
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (coolingLink) return;
    // An instance that has accounts is the only thing this form may sign into.
    // If the check has not come back yet, wait for it rather than falling
    // through to the name-only path below: that path makes a local profile,
    // and a student who typed their instance password would land on a
    // dashboard that says "welcome back" without ever reaching the instance.
    const instanceActive = cloudResolved ? cloudActive : await cloudEnabled().catch(() => false);
    if (instanceActive) {
      const { errors, firstId } = validateFields();
      if (firstId) {
        setFieldErrors(errors);
        haptic("error");
        document.getElementById(firstId)?.focus();
        return;
      }
      setFieldErrors({});
      setCloudBusy(true);
      setCloudError("");
      setUnverified(false);
      try {
        if (cloudMode === "register") {
          const res = await registerCloudAccount({
            username: username.trim(),
            email: email.trim() || undefined,
            displayName: displayName.trim() || username.trim(),
            password,
            turnstileToken: turnstileToken || undefined,
            inviteCode: inviteCode.trim() || undefined,
            // The code decides when one is supplied; the pick travels
            // only on the open path it was made for.
            cohortId: !inviteCode.trim() && signupCohort ? signupCohort : undefined,
            semesterId: !inviteCode.trim() && signupSemester ? signupSemester : undefined,
          });
          if (!("token" in res) || !res.token) {
            // Email signup verifies before its first session: land on the
            // verification form with the address prefilled and the link
            // already on its way.
            if (email.trim()) setEmail(email.trim());
            if ("verifySent" in res && !res.verifySent) setCloudError(t("login.verifySendFailed"));
            setVerifySent("verifySent" in res && res.verifySent);
            setCloudMode("verify");
            if ("verifySent" in res && res.verifySent) startCooldown();
            haptic("verifySent" in res && res.verifySent ? "success" : "error");
            return;
          }
          haptic("success");
          onLogin(res.user.displayName);
          return;
        }
        if (cloudMode === "reset") {
          if (resetToken) {
            await confirmPasswordReset(resetToken, password, turnstileToken || undefined);
            setResetToken("");
            setCloudMode("login");
            setCloudError("");
            haptic("success");
          } else {
            await requestPasswordReset(email, turnstileToken || undefined);
            setResetSent(true);
            startCooldown();
            haptic("success");
          }
          return;
        }
        if (cloudMode === "code") {
          if (!codeSent) {
            await requestLoginCode(email.trim(), turnstileToken || undefined);
            setCodeSent(true);
            setCode("");
            setResetSent(false);
            setVerifySent(false);
            // The resend link counts down from the same window the server
            // enforces, so pressing it early reads as "wait", not as an error.
            startCooldown();
            haptic("success");
            return;
          }
          const session = await verifyLoginCode({ email: email.trim(), code, keepSignedIn: !sharedDevice });
          haptic("success");
          onLogin(session.user.displayName);
          return;
        }
        if (cloudMode === "verify") {
          const result = await requestEmailVerify(email, turnstileToken || undefined);
          if (!result.verifySent) {
            setVerifySent(false);
            setCloudError(t("login.verifySendFailed"));
            haptic("error");
            return;
          }
          setVerifySent(true);
          startCooldown();
          haptic("success");
          return;
        }
        const session = await loginCloudAccount({ identifier: username.trim(), password, turnstileToken: turnstileToken || undefined, keepSignedIn: !sharedDevice });
        haptic("success");
        onLogin(session.user.displayName);
        return;
      } catch (error) {
        if (error instanceof CloudApiError && error.code === "invite_required") {
          // Not a failed password: the instance is invite-only and this attempt
          // had no usable code. Ask for one instead of repeating the error.
          setInviteNeeded(true);
          setCloudError(inviteCode.trim() ? t("login.inviteInvalid") : t("login.inviteNeeded"));
          haptic("warning");
        } else if (
          error instanceof CloudApiError &&
          (error.code === "cohort_required" || error.code === "cohort_invalid" ||
            error.code === "cohort_conflict" || error.code === "semester_invalid" ||
            error.code === "semester_conflict")
        ) {
          // The registry moved under the form (a batch archived, the
          // list never loaded): refresh the picker and say which fix
          // applies instead of a generic invalid-details line.
          setCloudError(
            error.code === "cohort_required" ? t("login.signupBatchRequired")
            : error.code === "cohort_conflict" || error.code === "semester_conflict" ? t("login.signupBatchConflict")
            : t("login.signupBatchInvalid"),
          );
          void loadSignupCohorts();
          haptic("warning");
        } else if (error instanceof CloudApiError && error.code === "email_unverified") {
          // Correct password, unverified address: the server already sent a
          // fresh link — point at the inbox and the manual resend form.
          setCloudError("");
          setUnverified(true);
          haptic("warning");
        } else {
          setCloudError(friendlyError(error));
          haptic("error");
        }
      } finally {
        setCloudBusy(false);
        // The Turnstile token for this attempt was consumed by the request
        // (success or failure) — re-issue so a retry never sends a dead token.
        resetTurnstile();
      }
      return;
    }
    const name = username.trim() || "Guest";
    haptic("success");
    onLogin(name);
  };

  const checkUsername = async () => {
    if (!cloudActive || cloudMode !== "register" || !username.trim()) return;
    setUsernameStatus("checking");
    try {
      setUsernameStatus(await cloudUsernameAvailable(username.trim()) ? "available" : "taken");
    } catch {
      setUsernameStatus("idle");
    }
  };

  return (
    <main className="h-dvh flex items-center justify-center p-4 bg-background safe-py relative overflow-y-auto">
      {/* Ticket-consume cover: z-40 sits below the shadcn dialog overlay
          (z-50) so the account-conflict prompt still renders above it. */}
      {googleBusy && (
        <div role="status" aria-live="polite" className="fixed inset-0 z-40 flex flex-col items-center justify-center gap-3 bg-background/80 backdrop-blur-sm safe-py">
          <Loader2 className="size-6 animate-spin text-muted-foreground" />
          <p className="text-sm text-muted-foreground">{t("login.googleSigningIn")}</p>
        </div>
      )}
      {/* Ambient primary glow — one focal element per viewport per the
       * design-library-roadmap. Sits behind the card, never competes with
       * the form's text contrast. */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 opacity-60"
        style={{
          background:
            "radial-gradient(60% 50% at 50% 35%, color-mix(in oklch, var(--primary) 14%, transparent), transparent 70%)",
        }}
      />
      <Motion.div
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={MOTION_TRANSITION.slow}
        className="w-full max-w-md relative my-auto"
      >
        {/* Brand header — Motion Primitives staggered entrance */}
        <Motion.div
          className="text-center mb-8"
          initial="hidden"
          animate="visible"
          variants={{
            hidden: {},
            visible: { transition: { staggerChildren: 0.08, delayChildren: 0.05 } },
          }}
        >
          <Motion.div
            variants={{
              hidden: { scale: 0.9, opacity: 0, y: 6 },
              visible: {
                scale: 1,
                opacity: 1,
                y: 0,
                transition: MOTION_SPRING.pop,
              },
            }}
            className="w-16 h-16 mx-auto mb-4"
          >
            <OslerMark className="w-16 h-16 rounded-xl shadow-e2" />
          </Motion.div>
          <Motion.h1
            variants={{
              hidden: { opacity: 0, y: 6 },
              visible: { opacity: 1, y: 0, transition: MOTION_TRANSITION.normal },
            }}
            className="osler-display text-2xl md:text-3xl font-bold"
          >
            {t("login.title")}
          </Motion.h1>
          <Motion.p
            variants={{
              hidden: { opacity: 0, y: 6 },
              visible: { opacity: 1, y: 0, transition: MOTION_TRANSITION.normal },
            }}
            className="text-sm text-muted-foreground mt-1 max-w-md mx-auto"
          >
            {t("login.subtitle")}
          </Motion.p>
        </Motion.div>

        <form
          noValidate
          onSubmit={submit}
          className="bg-card border border-border rounded-xl p-6 space-y-4 shadow-e1"
        >
          {/* Mode heading — re-announces itself on every mode switch. */}
          <Motion.div
            key={cloudMode + (resetToken ? "-token" : "")}
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={MOTION_TRANSITION.quick}
          >
            <h2 className="text-base font-semibold">{t(MODE_COPY[cloudMode].title)}</h2>
            <p className="text-xs text-muted-foreground mt-0.5">
              {cloudMode === "reset" && resetToken ? t("login.modeResetTokenDesc") : t(MODE_COPY[cloudMode].desc)}
            </p>
          </Motion.div>
          {cloudMode === "register" && (
            <div>
              <label htmlFor="invite-code" className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                {inviteNeeded ? t("login.inviteCode") : t("login.inviteCodeOptional")}
              </label>
              <input
                id="invite-code"
                type="text"
                value={inviteCode}
                onChange={(e) => setInviteCode(e.target.value.toUpperCase())}
                placeholder={t("login.inviteCodePlaceholder")}
                autoComplete="off"
                spellCheck={false}
                // The code is Latin script and dash-grouped in every language:
                // isolate it so an Arabic page does not reorder the groups.
                dir="ltr"
                style={{ unicodeBidi: "isolate" }}
                className="w-full h-10 px-3 bg-background border border-border-strong rounded-md font-mono text-sm tracking-wider outline-none transition-[color,background-color,border-color,box-shadow] focus:border-primary focus:ring-2 focus:ring-primary/20"
              />
              {!inviteNeeded && <p className="mt-1 text-xs text-muted-foreground">{t("login.inviteCodeHint")}</p>}
            </div>
          )}

          {/* The batch this account enrols in. Hidden when a code is in
              hand — the code already names its batch and semester —
              and when the instance lists no batches at all. */}
          {cloudMode === "register" && cloudActive && signupCohorts.length > 0 && !inviteCode.trim() && (
            <div>
              <div className="grid grid-cols-2 gap-3">
                <div className={signupCohorts.find((row) => row.id === signupCohort)?.semesters.length ? undefined : "col-span-2"}>
                  <label htmlFor="signup-cohort" className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                    {t("login.signupBatch")}
                  </label>
                  <select
                    id="signup-cohort"
                    value={signupCohort}
                    onChange={(e) => { haptic("selection"); setSignupCohort(e.target.value); setSignupSemester(""); }}
                    aria-invalid={fieldErrors.cohort ? true : undefined}
                    aria-describedby={fieldErrors.cohort ? "signup-cohort-error" : "signup-cohort-hint"}
                    className={cn("mt-1.5 w-full h-11 px-3 bg-background border border-border-strong rounded-md text-sm outline-none focus:border-primary focus:ring-2 focus:ring-primary/20", fieldErrors.cohort && "border-destructive")}
                  >
                    {signupCohorts.length > 1 && (
                      <option value="">{t("login.signupBatchPlaceholder")}</option>
                    )}
                    {signupCohorts.map((row) => (
                      <option key={row.id} value={row.id}>{row.label}</option>
                    ))}
                  </select>
                </div>
                {signupCohorts.find((row) => row.id === signupCohort)?.semesters.length ? (
                  <div>
                    <label htmlFor="signup-semester" className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                      {t("login.guestSemester")}
                    </label>
                    <select
                      id="signup-semester"
                      value={signupSemester}
                      onChange={(e) => { haptic("selection"); setSignupSemester(e.target.value); }}
                      className="mt-1.5 w-full h-11 px-3 bg-background border border-border-strong rounded-md text-sm outline-none focus:border-primary focus:ring-2 focus:ring-primary/20"
                    >
                      <option value="">{t("login.guestSemesterNone")}</option>
                      {(signupCohorts.find((row) => row.id === signupCohort)?.semesters ?? []).map((semester) => (
                        <option key={semester.id} value={semester.id}>{semester.label}</option>
                      ))}
                    </select>
                  </div>
                ) : null}
              </div>
              {fieldErrors.cohort ? (
                <p id="signup-cohort-error" role="alert" className="text-xs text-destructive mt-1">{fieldErrors.cohort}</p>
              ) : (
                <p id="signup-cohort-hint" className="mt-1 text-xs text-muted-foreground">{t("login.signupBatchHint")}</p>
              )}
            </div>
          )}

          {cloudMode === "register" && (
            <div>
              <label htmlFor="display-name" className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                {t("login.displayName")}
              </label>
              <input
                id="display-name"
                type="text"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder={t("login.displayNamePlaceholder")}
                autoComplete="name"
                maxLength={80}
                className="w-full h-10 px-3 bg-background border border-border-strong rounded-md text-sm outline-none transition-[color,background-color,border-color,box-shadow] focus:border-primary focus:ring-2 focus:ring-primary/20"
              />
            </div>
          )}

          {/* Sign-in and signup only — reset/verify take an email address. */}
          {(cloudMode === "login" || cloudMode === "register") && (
          <div>
            <label htmlFor="username" className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
              {cloudActive && cloudMode !== "register" ? t("login.identifier") : t("login.username")}
            </label>
            <input
              id="username"
              type="text"
              value={username}
              onChange={(e) => { setUsername(e.target.value); setUsernameStatus("idle"); }}
              onBlur={checkUsername}
              placeholder={cloudActive && cloudMode !== "register" ? t("login.identifierPlaceholder") : t("login.usernamePlaceholder")}
              autoComplete="username"
              // Usernames are single lowercase tokens: stop iOS from
              // capitalizing / autocorrecting them.
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              // One autoFocus per view: in register / reset / verify the email
              // field below is the first field, so it owns the focus there.
              autoFocus={!cloudActive || cloudMode === "login"}
              required
              aria-invalid={fieldErrors.username ? true : undefined}
              aria-describedby={fieldErrors.username ? "username-error" : undefined}
              className={cn("w-full h-10 px-3 bg-background border border-border-strong rounded-md text-sm outline-none transition-[color,background-color,border-color,box-shadow] focus:border-primary focus:ring-2 focus:ring-primary/20", fieldErrors.username && "border-destructive")}
            />
            {fieldErrors.username && (
              <p id="username-error" role="alert" className="text-xs text-destructive mt-1">{fieldErrors.username}</p>
            )}
            {cloudActive && cloudMode === "register" && usernameStatus !== "idle" && (
              <p className={cn("text-xs mt-1", usernameStatus === "available" ? "text-success" : usernameStatus === "taken" ? "text-destructive" : "text-muted-foreground")}>
                {usernameStatus === "checking" ? t("login.usernameChecking") : usernameStatus === "available" ? t("login.usernameAvailable") : t("login.usernameTaken")}
              </p>
            )}
          </div>
          )}

          {cloudActive && (cloudMode === "register" || cloudMode === "reset" || cloudMode === "verify" || (cloudMode === "code" && !codeSent)) && !resetToken && (
            <div>
              <label htmlFor="email" className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                {t("login.email")}
              </label>
              <input
                id="email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder={t("login.emailPlaceholder")}
                autoComplete="email"
                autoFocus
                required={cloudMode === "reset" || cloudMode === "verify"}
                aria-invalid={fieldErrors.email ? true : undefined}
                aria-describedby={fieldErrors.email ? "email-error" : undefined}
                className={cn("w-full h-10 px-3 bg-background border border-border-strong rounded-md text-sm outline-none transition-[color,background-color,border-color,box-shadow] focus:border-primary focus:ring-2 focus:ring-primary/20", fieldErrors.email && "border-destructive")}
              />
              {fieldErrors.email && (
                <p id="email-error" role="alert" className="text-xs text-destructive mt-1">{fieldErrors.email}</p>
              )}
              {cloudMode === "register" && (
                <p className="text-xs text-muted-foreground mt-1">
                  {email.trim() ? t("login.emailOptional") : t("login.noEmailWarning")}
                </p>
              )}
            </div>
          )}

          {cloudMode !== "verify" && cloudMode !== "code" && (cloudMode !== "reset" || !!resetToken) ? (
            <div>
              <label htmlFor="password" className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                {t("login.password")}
              </label>
              <div className="relative mt-1.5">
                <input
                  id="password"
                  type={showPassword ? "text" : "password"}
                  maxLength={200}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={cloudActive ? t("login.passwordSecurePlaceholder") : t("login.passwordPlaceholder")}
                  autoComplete={cloudMode === "login" ? "current-password" : "new-password"}
                  minLength={cloudActive ? 8 : undefined}
                  required={cloudActive}
                  // The show-password toggle flips this to type=text, where
                  // iOS would otherwise autocorrect the visible password.
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  aria-invalid={fieldErrors.password ? true : undefined}
                  aria-describedby={fieldErrors.password ? "password-error" : undefined}
                  className={cn("w-full h-10 ps-3 pe-10 bg-background border border-border-strong rounded-md text-sm outline-none transition-[color,background-color,border-color,box-shadow] focus:border-primary focus:ring-2 focus:ring-primary/20", fieldErrors.password && "border-destructive")}
                />
                <button
                  type="button"
                  onClick={() => {
                    haptic("light");
                    setShowPassword((v) => !v);
                  }}
                  className="absolute inset-y-0 end-0 pe-3 flex items-center text-muted-foreground hover:text-foreground transition-colors"
                  aria-label={showPassword ? t("login.hidePassword") : t("login.showPassword")}
                >
                  {showPassword ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                </button>
              </div>
              {fieldErrors.password && (
                <p id="password-error" role="alert" className="text-xs text-destructive mt-1">{fieldErrors.password}</p>
              )}
              {!cloudActive && <p className="text-2xs text-muted-foreground mt-1">{t("login.demoNote")}</p>}
            </div>
          ) : null}

          {cloudActive && cloudMode === "register" && password.length > 0 && !pwAllMet && (
            <ul className="space-y-1" aria-live="polite">
              {pwClasses.map((rule) => (
                <li key={rule.label} className={cn("flex items-center gap-1.5 text-xs", rule.met ? "text-success" : "text-muted-foreground")}>
                  {rule.met ? <Check className="size-3.5 shrink-0" /> : <X className="size-3.5 shrink-0" />}
                  {rule.label}
                </li>
              ))}
              <li className={cn("flex items-center gap-1.5 text-xs", pwClassCount >= 2 ? "text-success" : "text-muted-foreground")}>
                {pwClassCount >= 2 ? <Check className="size-3.5 shrink-0" /> : <X className="size-3.5 shrink-0" />}
                {t("login.pwTwoOfFour")}
              </li>
            </ul>
          )}
          {cloudActive && cloudMode === "register" && password.length > 0 && pwAllMet && (
            <p className="flex items-center gap-1.5 text-xs text-success">
              <Check className="size-3.5 shrink-0" />
              {t("login.pwStrong")}
            </p>
          )}

          {cloudActive && cloudMode === "register" && (
            <div>
              <label htmlFor="password-confirm" className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                {t("login.confirmPassword")}
              </label>
              <div className="relative mt-1.5">
                <input
                  id="password-confirm"
                  type={showPasswordConfirm ? "text" : "password"}
                  maxLength={200}
                  value={passwordConfirm}
                  onChange={(e) => setPasswordConfirm(e.target.value)}
                  placeholder={t("login.passwordSecurePlaceholder")}
                  autoComplete="new-password"
                  minLength={8}
                  required
                  aria-invalid={fieldErrors.passwordConfirm ? true : undefined}
                  aria-describedby={fieldErrors.passwordConfirm ? "password-confirm-error" : undefined}
                  className={cn("w-full h-10 ps-3 pe-10 bg-background border border-border-strong rounded-md text-sm outline-none transition-[color,background-color,border-color,box-shadow] focus:border-primary focus:ring-2 focus:ring-primary/20", fieldErrors.passwordConfirm && "border-destructive")}
                />
                <button
                  type="button"
                  onClick={() => {
                    haptic("light");
                    setShowPasswordConfirm((v) => !v);
                  }}
                  className="absolute inset-y-0 end-0 pe-3 flex items-center text-muted-foreground hover:text-foreground transition-colors"
                  aria-label={showPasswordConfirm ? t("login.hidePassword") : t("login.showPassword")}
                >
                  {showPasswordConfirm ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                </button>
              </div>
              {fieldErrors.passwordConfirm && (
                <p id="password-confirm-error" role="alert" className="text-xs text-destructive mt-1">{fieldErrors.passwordConfirm}</p>
              )}
            </div>
          )}


          {cloudActive && cloudMode === "code" && codeSent && (
            <div>
              <label htmlFor="signin-code" className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                {t("login.codeLabel")}
              </label>
              <input
                id="signin-code"
                type="text"
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/[^0-9]/g, "").slice(0, 6))}
                placeholder="000000"
                autoComplete="one-time-code"
                inputMode="numeric"
                autoFocus
                maxLength={6}
                dir="ltr"
                aria-invalid={fieldErrors.code ? true : undefined}
                aria-describedby={fieldErrors.code ? "signin-code-error" : undefined}
                className={cn("mt-1.5 w-full h-12 px-3 bg-background border border-border-strong rounded-md text-center text-2xl tracking-[0.4em] font-mono tabular-nums outline-none transition-[color,background-color,border-color,box-shadow] focus:border-primary focus:ring-2 focus:ring-primary/20", fieldErrors.code && "border-destructive")}
              />
              {fieldErrors.code && (
                <p id="signin-code-error" role="alert" className="text-xs text-destructive mt-1">{fieldErrors.code}</p>
              )}
              <p className="text-xs text-muted-foreground mt-1.5">
                {t("login.codeSentTo", { email: email.trim() })}
              </p>
            </div>
          )}

          {/* Shared iPad: the sign-in still works, but the 30-day refresh token
              is not left behind for the next person to pick up. */}
          {cloudActive && (cloudMode === "login" || cloudMode === "code") && (
            <label htmlFor="shared-device" className="flex min-h-11 items-center gap-2 cursor-pointer select-none">
              <input
                id="shared-device"
                type="checkbox"
                checked={sharedDevice}
                onChange={(e) => setSharedDevice(e.target.checked)}
                className="size-4 shrink-0 accent-primary"
              />
              <span className="text-xs text-muted-foreground leading-snug">{t("login.sharedDevice")}</span>
            </label>
          )}

          {cloudError && <FormNotice tone="error" message={cloudError} />}
          {unverified && cloudMode === "login" && (
            <FormNotice tone="warning" message={`${t("login.unverified")} ${t("login.checkSpam")}`} />
          )}
          {resetSent && <FormNotice tone="success" message={t("login.resetSent")} />}
          {verifySent && <FormNotice tone="success" message={t("login.verifySent")} />}
          {(resetSent || verifySent) && <p className="text-xs text-muted-foreground">{t("login.checkSpam")}</p>}
          {verifyState === "password" ? (
            <div className="space-y-2">
              <p className="text-xs text-muted-foreground">{t("login.verifyPasswordPrompt")}</p>
              <div className="flex gap-2">
                <input
                  type="password"
                  maxLength={200}
                  value={verifyPassword}
                  onChange={(e) => setVerifyPassword(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void handleVerifyPassword();
                    }
                  }}
                  placeholder={t("login.password")}
                  autoComplete="current-password"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  aria-label={t("login.password")}
                  aria-invalid={verifyPasswordWrong ? true : undefined}
                  className={cn("flex-1 min-w-0 h-10 px-3 bg-background border border-border-strong rounded-md text-sm outline-none transition-[color,background-color,border-color,box-shadow] focus:border-primary focus:ring-2 focus:ring-primary/20", verifyPasswordWrong && "border-destructive")}
                />
                <Button type="button" disabled={!verifyPassword || verifyBusy} onClick={() => void handleVerifyPassword()}>
                  {verifyBusy ? <Loader2 className="size-4 animate-spin" /> : t("login.verifyPasswordButton")}
                </Button>
              </div>
              {verifyPasswordWrong && (
                <p role="alert" className="text-xs text-destructive">{t("login.verifyPasswordWrong")}</p>
              )}
            </div>
          ) : verifyState !== "idle" && (
            <div className={cn("flex items-start gap-1.5 text-xs", verifyState === "success" ? "text-success" : "text-destructive")}>
              {verifyState === "verifying" ? (
                <Loader2 className="size-3.5 animate-spin shrink-0 mt-0.5" />
              ) : verifyState === "success" ? (
                <ShieldCheck className="size-3.5 shrink-0 mt-0.5" />
              ) : (
                <ShieldAlert className="size-3.5 shrink-0 mt-0.5" />
              )}
              <span>
                {verifyState === "verifying" ? t("login.verifyChecking") : verifyState === "success" ? t("login.verifyConfirmed") : t("login.verifyFailed")}
              </span>
            </div>
          )}
          {/* min-h reserves the widget's height so the form doesn't jump when
              the challenge iframe loads a beat after the form paints. */}
          {turnstileRequired && (
            <>
              <div ref={turnstileRef} className="flex justify-center min-h-[65px]" />
              {/* The challenge could not be delivered (blocked third-party
                  script, offline, stale cached bundle). Without this the form
                  is a dead end: a permanently disabled button and a hint that
                  blames the user for a network failure. */}
              {turnstile.failed && (
                <div className="flex flex-col items-center gap-2">
                  <p className="text-center text-xs text-muted-foreground">{t("login.turnstileFailed")}</p>
                  <Button type="button" variant="outline" size="sm" onClick={turnstile.retry}>
                    <RotateCcw className="size-3.5 rtl-flip-x" />
                    {t("login.turnstileRetry")}
                  </Button>
                </div>
              )}
              {/* Why the button is disabled. An unexplained disabled control is a
                  dead end; the widget alone does not say "I am the thing you are
                  waiting for". */}
              {turnstilePending && !turnstile.failed && (
                <p className="text-center text-xs text-muted-foreground">{t("login.turnstilePending")}</p>
              )}
            </>
          )}

          {/* Verifying a code needs no challenge — only asking for one does — so
              the widget must not hold the sign-in button disabled once a code
              is in hand. */}
          <Button type="submit" size="lg" disabled={cloudBusy || coolingLink || (turnstilePending && !(cloudMode === "code" && codeSent))} className="w-full gap-2">
            {cloudBusy ? <Loader2 className="size-4 animate-spin" /> : null}
            {coolingLink
              ? t("login.resendIn", { s: cooldownLeft })
              : cloudMode === "code" ? (codeSent ? t("login.signIn") : t("login.sendCode"))
              : cloudMode === "register" ? t("login.createAccount") : cloudMode === "reset" ? (resetToken ? t("login.resetPassword") : t("login.sendReset")) : cloudMode === "verify" ? t("login.sendVerify") : t("login.signIn")}
            {!cloudBusy && <ArrowRight className={cn("size-4", rtl && "rtl-flip-x")} />}
          </Button>

          {cloudActive && cloudGoogleActive && (
            <Button
              type="button"
              variant="outline"
              size="lg"
              onClick={() => {
                haptic("selection");
                // Creating an account through Google owes the same batch
                // pick as the form; signing in to an existing one does not.
                if (cloudMode === "register" && signupCohorts.length > 1 && !inviteCode.trim() && !signupCohort) {
                  setFieldErrors({ cohort: t("login.signupBatchRequired") });
                  setCloudError(t("login.googleBatchNeeded"));
                  document.getElementById("signup-cohort")?.focus();
                  return;
                }
                startGoogleLogin(
                  googleReturnTo,
                  inviteCode.trim() || undefined,
                  cloudMode === "register" && !inviteCode.trim()
                    ? { cohortId: signupCohort || undefined, semesterId: signupSemester || undefined }
                    : undefined,
                );
              }}
              className="w-full gap-2 text-[13px] font-medium"
            >
              <svg className="size-4 shrink-0" viewBox="0 0 24 24">
                <path
                  fill="#4285F4"
                  d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
                />
                <path
                  fill="#34A853"
                  d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
                />
                <path
                  fill="#FBBC05"
                  d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"
                />
                <path
                  fill="#EA4335"
                  d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"
                />
              </svg>
              {t("login.google")}
            </Button>
          )}

          {cloudActive && (
            <div className="flex flex-wrap justify-center gap-x-3 gap-y-1 text-xs">
              <Button type="button" variant="link" size="sm" className="osler-touch-target" onClick={() => { setCloudMode(cloudMode === "register" ? "login" : "register"); setCloudError(""); setUnverified(false); }}>
                {cloudMode === "register" ? t("login.haveAccount") : t("login.createAccount")}
              </Button>
              {cloudMode === "login" && emailEnabled && (
                <>
                  <Button type="button" variant="link" size="sm" className="osler-touch-target" onClick={() => { setCloudMode("reset"); setCloudError(""); setUnverified(false); setVerifyState("idle"); setVerifySent(false); }}>
                    {t("login.forgotPassword")}
                  </Button>
                  <Button type="button" variant="link" size="sm" className="osler-touch-target" onClick={() => { setCloudMode("verify"); setCloudError(""); setUnverified(false); setVerifyState("idle"); setVerifySent(false); }}>
                    {t("login.resendVerification")}
                  </Button>
                </>
              )}
              {cloudMode === "login" && cloudEmailCodeActive && (
                <Button type="button" variant="link" size="sm" className="osler-touch-target" onClick={() => { setCloudMode("code"); setCloudError(""); setUnverified(false); setCodeSent(false); setCode(""); }}>
                  {t("login.useCode")}
                </Button>
              )}
              {cloudMode === "code" && codeSent && (
                <Button type="button" variant="link" size="sm" className="osler-touch-target" disabled={cooldownLeft > 0} onClick={async () => {
                  // A second code invalidates the first, so this is a real
                  // resend and not a no-op — the cooldown keeps it from being
                  // pressed five times while the first mail is still in flight.
                  haptic("selection");
                  setCloudError("");
                  try {
                    await requestLoginCode(email.trim(), turnstileToken || undefined);
                    startCooldown();
                    resetTurnstile();
                  } catch (error) {
                    setCloudError(friendlyError(error));
                  }
                }}>
                  {cooldownLeft > 0 ? t("login.resendIn", { s: cooldownLeft }) : t("login.resendCode")}
                </Button>
              )}
              {(cloudMode === "reset" || cloudMode === "verify" || cloudMode === "code") && <Button type="button" variant="link" size="sm" className="osler-touch-target" onClick={() => { setCloudMode("login"); setResetToken(""); setUnverified(false); setVerifyState("idle"); setCodeSent(false); setCode(""); setCloudError(""); }}>
                {t("login.backToSignIn")}
              </Button>}
            </div>
          )}

          {cloudActive && inviteNeeded && (
            <div className="rounded-md border border-border-strong p-3">
              {accessSent ? (
                <p className="text-xs text-muted-foreground">{t("login.requestAccessSent")}</p>
              ) : accessOpen ? (
                <div className="space-y-2">
                  <p className="text-xs font-medium">{t("login.requestAccessTitle")}</p>
                  <p className="text-2xs text-muted-foreground">{t("login.requestAccessDesc")}</p>
                  <input aria-label={t("login.requestAccessEmail")}
                    type="email"
                    value={accessEmail}
                    onChange={(e) => setAccessEmail(e.target.value)}
                    placeholder={t("login.requestAccessEmail")}
                    autoComplete="email"
                    dir="ltr"
                    style={{ unicodeBidi: "isolate" }}
                    className="w-full h-9 px-3 bg-background border border-border-strong rounded-md text-sm outline-none focus:border-primary focus:ring-2 focus:ring-primary/20"
                  />
                  <textarea aria-label={t("login.requestAccessNote")}
                    value={accessNote}
                    onChange={(e) => setAccessNote(e.target.value)}
                    placeholder={t("login.requestAccessNote")}
                    rows={2}
                    maxLength={500}
                    className="w-full px-3 py-2 bg-background border border-border-strong rounded-md text-sm outline-none focus:border-primary focus:ring-2 focus:ring-primary/20"
                  />
                  {accessError && <FormNotice tone="error" message={accessError} />}
                  <div className="flex gap-2">
                    <Button
                      type="button"
                      size="sm"
                      disabled={accessBusy || !accessEmail.trim()}
                      onClick={async () => {
                        setAccessBusy(true);
                        setAccessError("");
                        try {
                          await requestInstanceAccess({
                            name: (displayName.trim() || username.trim() || accessEmail.trim().split("@")[0]),
                            email: accessEmail.trim(),
                            note: accessNote.trim() || undefined,
                          });
                          setAccessSent(true);
                          haptic("success");
                        } catch (error) {
                          // A 404 is the instance saying it does not take
                          // requests; anything else is worth retrying.
                          setAccessError(error instanceof CloudApiError && error.status === 404 ? t("login.requestAccessClosed") : friendlyError(error));
                          haptic("error");
                        } finally {
                          setAccessBusy(false);
                        }
                      }}
                    >
                      {accessBusy ? <Loader2 className="size-3.5 animate-spin" /> : null}
                      {t("login.requestAccessSend")}
                    </Button>
                    <Button type="button" size="sm" variant="ghost" onClick={() => setAccessOpen(false)}>
                      {t("login.requestAccessCancel")}
                    </Button>
                  </div>
                </div>
              ) : (
                <Button type="button" variant="link" size="sm" className="osler-touch-target px-0" onClick={() => { setAccessOpen(true); setAccessEmail(email.trim()); }}>
                  {t("login.requestAccess")}
                </Button>
              )}
            </div>
          )}

          {!hideGuest && (
          <Button
            type="button"
            variant="link"
            size="sm"
            onClick={() => {
              haptic("selection");
              setGuestError("");
              setGuestDialogOpen(true);
            }}
            className="w-full text-xs text-muted-foreground hover:text-foreground"
          >
            {t("login.guest")}
          </Button>
          )}
        </form>

        {/* Guest display-name dialog */}
        {!hideGuest && (
        <Dialog open={guestDialogOpen} onOpenChange={setGuestDialogOpen}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>{t("login.guestDialogTitle")}</DialogTitle>
              <DialogDescription>{t("login.guestDialogDescription")}</DialogDescription>
            </DialogHeader>
            <div className="space-y-4">
              <div>
                <label
                  htmlFor="guest-name"
                  className="text-2xs font-medium uppercase tracking-wider text-muted-foreground"
                >
                  {t("login.displayName")}
                </label>
                <input
                  id="guest-name"
                  type="text"
                  value={guestName}
                  onChange={(e) => setGuestName(e.target.value)}
                  placeholder={t("login.displayNamePlaceholder")}
                  autoComplete="nickname"
                  autoFocus
                  maxLength={48}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void handleGuestContinue();
                    }
                  }}
                  className="mt-1.5 w-full h-10 px-3 bg-background border border-border-strong rounded-md text-sm outline-none transition-[color,background-color,border-color,box-shadow] focus:border-primary focus:ring-2 focus:ring-primary/20"
                />
              </div>
              {guestCohorts.length > 0 && (
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="guest-cohort" className="text-2xs font-medium uppercase tracking-wider text-muted-foreground">
                      {t("login.guestBatch")}
                    </label>
                    <select
                      id="guest-cohort"
                      value={guestCohort}
                      onChange={(e) => { setGuestCohort(e.target.value); setGuestSemester(""); }}
                      className="mt-1.5 w-full h-11 px-3 bg-background border border-border-strong rounded-md text-sm outline-none focus:border-primary focus:ring-2 focus:ring-primary/20"
                    >
                      {guestCohorts.map((row) => (
                        <option key={row.id} value={row.id}>{row.label}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label htmlFor="guest-semester" className="text-2xs font-medium uppercase tracking-wider text-muted-foreground">
                      {t("login.guestSemester")}
                    </label>
                    <select
                      id="guest-semester"
                      value={guestSemester}
                      onChange={(e) => setGuestSemester(e.target.value)}
                      className="mt-1.5 w-full h-11 px-3 bg-background border border-border-strong rounded-md text-sm outline-none focus:border-primary focus:ring-2 focus:ring-primary/20"
                    >
                      <option value="">{t("login.guestSemesterNone")}</option>
                      {(guestCohorts.find((row) => row.id === guestCohort)?.semesters ?? []).map((semester) => (
                        <option key={semester.id} value={semester.id}>{semester.label}</option>
                      ))}
                    </select>
                  </div>
                </div>
              )}
              {guestTurnstileEnabled && (
                <>
                  <div ref={guestTurnstileRef} className="flex justify-center min-h-[65px]" />
                  {guestTurnstile.failed && (
                    <div className="flex flex-col items-center gap-2">
                      <p className="text-center text-xs text-muted-foreground">{t("login.turnstileFailed")}</p>
                      <Button type="button" variant="outline" size="sm" onClick={guestTurnstile.retry}>
                        <RotateCcw className="size-3.5 rtl-flip-x" />
                        {t("login.turnstileRetry")}
                      </Button>
                    </div>
                  )}
                  {!guestTurnstileToken && !guestTurnstile.failed && (
                    <p className="text-center text-xs text-muted-foreground">{t("login.turnstilePending")}</p>
                  )}
                </>
              )}
              {guestError && <FormNotice tone="error" message={guestError} />}
            </div>
            <DialogFooter>
              <Button
                type="button"
                size="lg"
                onClick={handleGuestContinue}
                disabled={guestVerifying || !guestName.trim() || (guestTurnstileEnabled && !guestTurnstileToken)}
                className="w-full gap-2"
              >
                {guestVerifying && <Loader2 className="size-4 animate-spin" />}
                {t("login.guestContinue")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        )}

        <p className="text-center text-2xs text-muted-foreground mt-6">
          {t("login.footer")}
        </p>
      </Motion.div>
    </main>
  );
}
