"use client";

import { isAdminRole, isStaffRole } from "@/lib/osler/roles";
import { consentOwnOrigin, consentRedirectHost, consentRedirectLabel, needsTypedHostConfirmation, type McpGrantScope } from "@/lib/osler/mcp-consent";
import * as React from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Bot, GraduationCap, PenLine, ShieldCheck, TriangleAlert } from "lucide-react";

import { useI18n } from "@/components/osler/i18n-provider";
import { mcpOAuth } from "@/components/osler/admin/admin-api";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { OslerCard, LoadingState, FormField, SegmentedControl } from "@/components/osler/ui-primitives";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";

/**
 * MCP OAuth consent — the web-UI authorization step of the MCP connect flow.
 *
 * An MCP client (Claude, Cursor, …) opens GET /v1/mcp/oauth/authorize on the
 * worker, which validates the request and redirects to the consent page. Any
 * signed-in user approves there — staff (/admin/mcp-authorize) or students
 * (/(app)/mcp-authorize) —: the page POSTs the params back to the worker's
 * authorize endpoint and follows the returned callback URL (with the
 * single-use code + state) back to the client.
 *
 * Role-conditional grants: staff pick between content_admin and (for admins)
 * the unrestricted admin tier; plain student accounts grant student access
 * only — their connected agent sees their own study data, nothing else.
 */

type AuthzError = "invalid_client" | "invalid_request" | "invalid_scope" | "invalid_target" | "unsupported_response_type" | "server_error";

function isSafeRedirectUri(raw: string): boolean {
  try {
    const uri = new URL(raw);
    if (uri.hash) return false;
    if (uri.protocol === "https:") return !!uri.hostname;
    if (uri.protocol === "http:") return ["localhost", "127.0.0.1", "[::1]"].includes(uri.hostname) || uri.hostname.endsWith(".localhost");
    const scheme = uri.protocol.slice(0, -1).toLowerCase();
    return /^[a-z][a-z0-9+.-]{1,31}$/.test(scheme)
      && !["javascript", "data", "vbscript", "file", "blob", "about", "mailto", "tel", "sms", "intent"].includes(scheme);
  } catch {
    return false;
  }
}

const ERROR_KEYS: Record<AuthzError, string> = {
  invalid_client: "mcp.auth.error.client",
  invalid_request: "mcp.auth.error.invalid",
  invalid_scope: "mcp.auth.error.invalid",
  invalid_target: "mcp.auth.error.invalid",
  unsupported_response_type: "mcp.auth.error.invalid",
  server_error: "mcp.auth.error.generic",
};

export function McpAuthorizeView({ role, userName }: { role: string | null | undefined; userName: string | null }) {
  const { t } = useI18n();
  const router = useRouter();
  const params = useSearchParams();

  const clientId = params.get("client_id") ?? "";
  const redirectUri = params.get("redirect_uri") ?? "";
  const codeChallenge = params.get("code_challenge") ?? "";
  const requestedScope = params.get("scope") ?? "";

  const isFullAdmin = isAdminRole(role);
  const isStaff = isStaffRole(role);

  const [busy, setBusy] = React.useState(false);
  const [failed, setFailed] = React.useState<string | null>(null);
  // Typed host confirmation (see needsTypedHost below) — declared with the
  // other hooks so the early returns below cannot reorder them.
  const [typedHost, setTypedHost] = React.useState("");
  // Authoritative consent display from the worker (registered client
  // name, first-time for this client_id). Never the client_name /
  // first_time query params: a hand-built link straight to this page
  // could set first_time=0 and a familiar name over an
  // attacker-registered client. No consent renders until this lands;
  // a failed fetch fails closed into the error card.
  const [consentInfo, setConsentInfo] = React.useState<{ clientName: string; firstTime: boolean } | null>(null);
  const [consentError, setConsentError] = React.useState<AuthzError | null>(null);
  const signedIn = role !== undefined && role !== null;
  React.useEffect(() => {
    if (!signedIn || !clientId || !redirectUri || !codeChallenge) return;
    let cancelled = false;
    mcpOAuth.consentInfo({
      clientId,
      redirectUri,
      codeChallenge,
      codeChallengeMethod: params.get("code_challenge_method") ?? "S256",
      scope: requestedScope,
    }).then((info) => {
      if (!cancelled) setConsentInfo({ clientName: info.client_name, firstTime: info.first_time });
    }).catch((e: unknown) => {
      if (!cancelled) setConsentError((e as { status?: number })?.status === 400 ? "invalid_request" : "server_error");
    });
    return () => { cancelled = true; };
    // params identity changes per render; the request fields above are
    // the inputs that matter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signedIn, clientId, redirectUri, codeChallenge, requestedScope]);

  // Only `admin` approvers may grant the unrestricted tier — content_admin
  // approvers are capped at content authoring; student accounts at student
  // access (enforced server-side too).
  // The unrestricted tier is never preselected from the request: the
  // scope param is client-chosen, and a consent link that opens with
  // "admin" already picked is one click from the worst grant. The
  // approver picks it deliberately in the selector below.
  const [grantScope, setGrantScope] = React.useState<McpGrantScope>(
    isStaff ? (requestedScope === "student" ? "student" : "content_admin") : "student",
  );

  // undefined = identity still loading; null = signed out.
  if (role === undefined) {
    return (
      <CenteredCard icon={Bot}>
        <LoadingState />
      </CenteredCard>
    );
  }
  if (role === null) {
    return (
      <CenteredCard icon={Bot}>
        <h1 className="text-lg font-bold tracking-tight">{t("mcp.auth.title")}</h1>
        <p className="text-sm text-muted-foreground mt-1.5 leading-relaxed">{t("mcp.auth.needSignIn")}</p>
        <Button variant="outline" onClick={() => router.replace("/login")} className="mt-5">
          {t("mcp.auth.goSignIn")}
        </Button>
      </CenteredCard>
    );
  }

  const state = params.get("state") ?? "";
  const codeChallengeMethod = params.get("code_challenge_method") ?? "S256";
  const clientName = consentInfo?.clientName ?? clientId;
  const oauthError = consentError;
  // The host the token will be delivered to, derived from the
  // redirect URI itself — never the redirect_host/own_host params,
  // which a direct link to this page can spoof ("claude.ai, this
  // site" over a callback to somewhere else, typed confirmation
  // suppressed). Own-host compares against this page's own host.
  const redirectHost = consentRedirectHost(redirectUri);
  // Origin, not host: a custom scheme can spell our hostname
  // (`evilapp://app.example/cb`) and still deliver the code to that
  // app, so only a same-origin redirect reads as this site.
  const ownHost = consentOwnOrigin(redirectUri, typeof window !== "undefined" ? window.location.origin : "");
  const redirectLabel = consentRedirectLabel(redirectUri);
  // From the worker's consent-info answer only (see above); until it
  // lands the loading card below stands in for the consent form.
  const firstTime = consentInfo?.firstTime ?? true;
  const needsTypedHost = needsTypedHostConfirmation(grantScope, ownHost);
  const typedHostOk = !needsTypedHost || typedHost.trim().toLowerCase() === redirectHost.toLowerCase();

  // Deny: per RFC 6749 §4.1.2.1 the user-agent is redirected back to the
  // client with error=access_denied — no server call needed.
  const deny = () => {
    haptic("warning");
    if (!isSafeRedirectUri(redirectUri)) {
      exitToSettings();
      return;
    }
    const sep = redirectUri.includes("?") ? "&" : "?";
    // OAuth callbacks land on the client's registered origin (claude.ai,
    // localhost, a custom app scheme) — a full browser navigation is
    // required, not router.push.
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    window.location.href = `${redirectUri}${sep}error=access_denied&state=${encodeURIComponent(state)}`;
  };

  // Students authenticate only through the app shell; staff exit back to the
  // admin settings where their token list lives.
  const exitToSettings = () => router.replace(isStaff ? "/admin/settings" : "/settings/?section=agents");

  const allow = async () => {
    if (busy || !typedHostOk) return;
    haptic("light");
    setBusy(true);
    setFailed(null);
    try {
      const { redirect_to } = await mcpOAuth.authorize({ clientId, redirectUri, state, codeChallenge, codeChallengeMethod, scope: isStaff ? grantScope : "student", confirmHost: needsTypedHost ? typedHost.trim() : undefined });
      haptic("success");
      if (!isSafeRedirectUri(redirect_to)) {
        setFailed(t("mcp.auth.error.invalid"));
        setBusy(false);
        return;
      }
      window.location.href = redirect_to;
    } catch (e: unknown) {
      haptic("error");
      setFailed(e instanceof Error ? e.message : t("mcp.auth.error.generic"));
      setBusy(false);
    }
  };

  // ── Error state (redirected back by the worker after failed validation) ──
  if (oauthError) {
    return (
      <CenteredCard icon={TriangleAlert} tone="destructive">
        <h1 className="text-lg font-bold tracking-tight">{t("mcp.auth.errorTitle")}</h1>
        <p className="text-sm text-muted-foreground mt-1.5 leading-relaxed">
          {t((ERROR_KEYS[oauthError] ?? "mcp.auth.error.generic") as never)}
        </p>
        <Button variant="outline" onClick={exitToSettings} className="mt-5">
          {t(isStaff ? "mcp.auth.backToAdmin" : "mcp.auth.backToApp")}
        </Button>
      </CenteredCard>
    );
  }

  // ── Missing/invalid params (page opened directly) ─────────────────────────
  if (!clientId || !redirectUri || !codeChallenge) {
    return (
      <CenteredCard icon={Bot}>
        <h1 className="text-lg font-bold tracking-tight">{t("mcp.auth.title")}</h1>
        <p className="text-sm text-muted-foreground mt-1.5 leading-relaxed">{t("mcp.auth.noRequest")}</p>
        <p className="text-xs text-muted-foreground mt-3 leading-relaxed">{t("mcp.auth.connectHint")}</p>
        <Button variant="outline" onClick={exitToSettings} className="mt-5">
          {t(isStaff ? "mcp.auth.openSettings" : "mcp.auth.openAgentSettings")}
        </Button>
      </CenteredCard>
    );
  }

  // ── Authoritative display still loading ───────────────────────────────────
  if (!consentInfo) {
    return (
      <CenteredCard icon={Bot}>
        <LoadingState />
      </CenteredCard>
    );
  }

  // ── Consent ────────────────────────────────────────────────────────────────
  return (
    <CenteredCard icon={Bot}>
      <h1 className="text-lg font-bold tracking-tight">{t("mcp.auth.title")}</h1>
      <p className="text-sm text-muted-foreground mt-1.5 leading-relaxed">{t("mcp.auth.subtitle")}</p>

      {/* The host leads: it is the one field an attacker picks freely. */}
      <div className={cn("mt-5 rounded-xl border p-4", ownHost ? "border-border bg-muted/30" : "border-warning/40 bg-warning-soft")}>
        <p className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">{t("mcp.auth.whereTitle")}</p>
        <p className={cn("mt-1 font-mono text-base font-bold break-all", ownHost ? "text-foreground" : "text-warning")} dir="ltr">
          {redirectLabel || t("mcp.auth.error.invalid")}
        </p>
        <p className={cn("text-xs mt-1 font-medium", ownHost ? "text-muted-foreground" : "text-warning")}>
          {ownHost ? t("mcp.auth.whereOwn") : t("mcp.auth.whereOther")}
        </p>
        <p className="text-xs text-muted-foreground mt-2 leading-relaxed">{t("mcp.auth.whereDesc")}</p>
        {firstTime && (
          <p className="text-xs text-warning mt-2 flex items-start gap-1.5">
            <TriangleAlert className="size-3.5 shrink-0 mt-0.5" />
            <span>{t("mcp.auth.firstTime")}</span>
          </p>
        )}
      </div>

      <div className="mt-4 rounded-xl border border-border bg-muted/30 p-4">
        <div className="flex items-center gap-2.5">
          <span className="size-8 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0">
            <Bot className="size-4" />
          </span>
          <span className="text-sm font-semibold truncate">{clientName}</span>
          <Badge variant="outline" className={cn("ms-auto shrink-0 border-primary/30 bg-primary/10 text-primary-bright", grantScope === "admin" && "border-warning/30 bg-warning-soft text-warning")}>
            <ShieldCheck className="size-3 me-1" />
            {grantScope === "admin" ? t("mcp.auth.scopeAdmin") : grantScope === "student" ? t("mcp.auth.scopeStudent") : t("mcp.auth.scopeBadge")}
          </Badge>
        </div>
        <p className="text-xs text-muted-foreground mt-3 leading-relaxed">
          {grantScope === "student" ? t("mcp.auth.scopeStudentDesc") : t("mcp.auth.scopeDesc")}
        </p>
      </div>

      {isStaff && (
        <FormField
          label={t("mcp.auth.scopeLabel")}
          hint={grantScope === "admin" ? t("mcp.auth.scopeAdminDesc") : grantScope === "student" ? t("mcp.auth.scopeStudentDesc") : t("mcp.auth.scopeDesc")}
          className="mt-4"
        >
          <SegmentedControl
            label={t("mcp.auth.scopeLabel")}
            fullWidth
            value={grantScope}
            onChange={(v) => {
              haptic("selection");
              setGrantScope(v as McpGrantScope);
            }}
            options={[
              { value: "student", label: t("mcp.auth.scopeStudent"), icon: GraduationCap },
              { value: "content_admin", label: t("mcp.auth.scopeBadge"), icon: PenLine },
              ...(isFullAdmin ? [{ value: "admin", label: t("mcp.auth.scopeAdmin"), icon: ShieldCheck }] : []),
            ]}
          />
        </FormField>
      )}

      {!isStaff && (
        <p className="text-xs text-muted-foreground mt-4 leading-relaxed">{t("mcp.auth.studentOnly")}</p>
      )}

      {needsTypedHost && (
        <FormField
          htmlFor="mcp-confirm-host"
          label={t("mcp.auth.confirmHostLabel")}
          hint={t("mcp.auth.confirmHostHint", { host: redirectHost })}
          error={typedHost && !typedHostOk ? t("mcp.auth.confirmHostMismatch") : undefined}
          className="mt-4"
        >
          <input
            id="mcp-confirm-host"
            value={typedHost}
            onChange={(e) => setTypedHost(e.target.value)}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            dir="ltr"
            placeholder={redirectHost}
            className="w-full rounded-lg border border-border bg-background px-3 py-2 font-mono text-sm"
          />
        </FormField>
      )}

      {userName && (
        <p className="text-xs text-muted-foreground mt-3">
          {t("mcp.auth.signedInAs")}{" "}
          <span className="font-medium text-foreground">{userName}</span>
        </p>
      )}

      {failed && (
        <p role="alert" className="text-xs text-destructive mt-3 flex items-start gap-1.5">
          <TriangleAlert className="size-3.5 shrink-0 mt-0.5" />
          <span>{failed}</span>
        </p>
      )}

      <div className="flex items-center gap-2 mt-5">
        <Button variant="outline" onClick={deny} disabled={busy} className="flex-1">
          {t("mcp.auth.deny")}
        </Button>
        <Button onClick={allow} loading={busy} disabled={busy || !typedHostOk} className="flex-1">
          {t("mcp.auth.allow")}
        </Button>
      </div>

      <p className="text-2xs text-muted-foreground mt-4 leading-relaxed">{t("mcp.auth.revokeNote")}</p>
    </CenteredCard>
  );
}


/** Centered modal-style card — this page is a decision point, not a hub. */
function CenteredCard({ icon: Icon, tone = "default", children }: {
  icon: React.ElementType;
  tone?: "default" | "destructive";
  children: React.ReactNode;
}) {
  return (
    <div className="min-h-[70vh] flex items-center justify-center px-4 py-10">
      <OslerCard padding="roomy" className={cn("w-full max-w-md", tone === "destructive" && "border-destructive/30")}>
        <div
          className={cn(
            "size-11 rounded-xl flex items-center justify-center mb-4",
            tone === "destructive" ? "bg-destructive-soft text-destructive" : "bg-primary-soft text-primary",
          )}
        >
          <Icon className="size-5" />
        </div>
        {children}
      </OslerCard>
    </div>
  );
}
