"use client";

/**
 * Student self-service MCP token section (Settings → AI Connected Agents).
 *
 * The mirror of the admin panel's AI Agents section for non-admin sign-ins:
 * a student mints a "student" scope token on themselves — authenticated by
 * the web UI session, bound to their own data only — and connects an MCP
 * client (Claude Code, Cursor …) to the same /v1/mcp endpoint. There is no
 * scope picker: the server hard-forces `student` on this route regardless
 * of who calls it, so this surface stays safe for every role.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Bot, Check, Copy, KeyRound, Loader2, Plus, ShieldCheck, Smartphone, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { getMcpEndpoint, selfApiTokens, type AdminApiToken } from "@/components/osler/admin/admin-api";
import { cloudEnabled, readCloudSession } from "@/lib/osler/cloud";
import { AnimatedDisclosure } from "@/components/osler/ui-primitives";
import { useI18n } from "@/components/osler/i18n-provider";
import { cn } from "@/lib/utils";

type ToastTone = "success" | "error";
interface Toast { title: string; description?: string; tone: ToastTone }

const BADGE_TONES: Record<string, string> = {
  admin: "bg-destructive-soft text-destructive",
  content_admin: "bg-warning-soft text-warning",
  student: "bg-success-soft text-success",
};

/** Same reveal card the admin section uses: the plaintext is shown once. */
function TokenReveal({ token }: { token: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(token); setCopied(true); setTimeout(() => setCopied(false), 2500); } catch {}
  };
  return (
    <div className="rounded-xl border border-success/40 bg-success-soft p-3">
      <p className="text-xs font-medium text-success flex items-center gap-1.5">
        <ShieldCheck className="size-3.5" />
        {t("settings.selfTokens.createdNotice")}
      </p>
      <code className="mt-2 block bg-card break-all p-2 rounded-lg font-mono text-foreground text-xs">{token}</code>
      <Button size="sm" onClick={copy} className="mt-2">
        {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
        {copied ? t("settings.selfTokens.copied") : t("settings.selfTokens.copy")}
      </Button>
    </div>
  );
}

export interface SelfApiTokensSectionProps {
  /** Session display name — pre-fills the token name. */
  username?: string | null;
  showToast?: (toast: Toast) => void;
}

export function SelfApiTokensSection({ username, showToast }: SelfApiTokensSectionProps) {
  const { t } = useI18n();
  // Toast identity is kept in a ref: an inline arrow from the parent would
  // otherwise re-run the load effect on every parent render.
  const toastRef = useRef(showToast);
  useEffect(() => { toastRef.current = showToast; });
  // Session name pre-fills the token name even when the mount site passes no
  // username (the component is also embedded outside the settings page).
  const [usernameFallback] = useState(() => readCloudSession()?.user?.displayName ?? null);
  const [cloudActive, setCloudActive] = useState<boolean | null>(null);
  const [items, setItems] = useState<AdminApiToken[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState("");
  const [expiry, setExpiry] = useState("90");
  const [mcpEndpoint, setMcpEndpoint] = useState<string | null>(null);
  const [minted, setMinted] = useState<string | null>(null);
  const [copiedEndpoint, setCopiedEndpoint] = useState(false);

  useEffect(() => {
    let alive = true;
    (async () => {
      const enabled = await cloudEnabled();
      if (!alive) return;
      setCloudActive(enabled);
      if (!enabled) { setLoading(false); return; }
      try {
        const [tokens, endpoint] = await Promise.all([selfApiTokens.list(), getMcpEndpoint()]);
        if (!alive) return;
        setItems(tokens.items);
        setMcpEndpoint(endpoint);
      } catch (e) {
        if (alive) toastRef.current?.({ title: e instanceof Error ? e.message : t("settings.selfTokens.error"), tone: "error" });
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => { alive = false; };
  }, [t]);

  const mintedName = username ?? usernameFallback;

  useEffect(() => {
    if (mintedName) setName(t("settings.selfTokens.nameDefault", { name: mintedName }));
  }, [mintedName, t]);

  const mint = useCallback(async () => {
    if (!name.trim()) { toastRef.current?.({ title: t("settings.selfTokens.nameRequired"), tone: "error" }); return; }
    setBusy(true);
    try {
      const days = Number(expiry);
      const { token, ...view } = await selfApiTokens.create(name.trim(), Number.isFinite(days) && days > 0 ? days : null);
      setMinted(token);
      setItems((prev) => [view, ...(prev ?? [])]);
      toastRef.current?.({ title: t("settings.selfTokens.createdToast"), tone: "success" });
    } catch (e) {
      toastRef.current?.({ title: e instanceof Error ? e.message : t("settings.selfTokens.error"), tone: "error" });
    } finally {
      setBusy(false);
    }
  }, [name, expiry, t]);

  const revoke = useCallback(async (id: string) => {
    setBusy(true);
    try {
      await selfApiTokens.revoke(id);
      setItems((prev) => (prev ?? []).filter((x) => x.id !== id));
      toastRef.current?.({ title: t("settings.selfTokens.revokedToast"), tone: "success" });
    } catch (e) {
      toastRef.current?.({ title: e instanceof Error ? e.message : t("settings.selfTokens.error"), tone: "error" });
    } finally {
      setBusy(false);
    }
  }, [t]);

  const connectKey = "settings.selfTokens.connect";

  // Local-guest sessions have no cloud account to bind tokens to — mirror the
  // account section's message instead of surfacing API errors.
  if (cloudActive === false) {
    return (
      <div className="rounded-xl border border-dashed p-4 text-center">
        <Smartphone className="mx-auto size-6 text-muted-foreground" />
        <h3 className="mt-2 text-base font-semibold">{t("settings.account.localGuest")}</h3>
        <p className="mt-1 text-sm text-muted-foreground">{t("settings.account.localGuestDesc")}</p>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">{t("settings.selfTokens.subtitle")}</p>

      {/* Endpoint + one-time-copy instructions */}
      <div className="rounded-xl border border-border bg-muted/20 p-3">
        <div className="flex items-center justify-between gap-2">
          <code className="font-mono text-xs text-foreground truncate">{mcpEndpoint ?? "…"}</code>
          <Button
            variant="outline"
            size="sm"
            onClick={async () => {
              if (!mcpEndpoint) return;
              try { await navigator.clipboard.writeText(mcpEndpoint); setCopiedEndpoint(true); setTimeout(() => setCopiedEndpoint(false), 2500); } catch {}
            }}
          >
            {copiedEndpoint ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
            {copiedEndpoint ? t("settings.selfTokens.copied") : t("settings.selfTokens.copy")}
          </Button>
        </div>
        <div className="mt-2">
          <AnimatedDisclosure label={t(`${connectKey}.label`)} icon={Bot}>
            <ul className="space-y-1 pl-5 list-disc text-xs text-muted-foreground marker:text-muted-foreground">
              <li>{t(`${connectKey}.claude`)}</li>
              <li>{t(`${connectKey}.cursor`)}</li>
              <li>{t(`${connectKey}.generic`)}</li>
            </ul>
            <p className="mt-1.5 text-xs text-muted-foreground">{t(`${connectKey}.approveNote`)}</p>
          </AnimatedDisclosure>
        </div>
      </div>

      {/* Mint row — no scope picker by design */}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
        <div className="flex-1">
          <label className="text-xs font-medium text-muted-foreground mb-1 block" htmlFor="self-token-name">{t("settings.selfTokens.accessName")}</label>
          <Input id="self-token-name" value={name} onChange={(e) => setName(e.target.value)} placeholder={t("settings.selfTokens.namePlaceholder")} maxLength={80} />
        </div>
        <div className="w-28">
          <label className="text-xs font-medium text-muted-foreground mb-1 block" htmlFor="self-token-expiry">{t("settings.selfTokens.expiry")}</label>
          <Input id="self-token-expiry" type="number" min={1} max={3650} value={expiry} onChange={(e) => setExpiry(e.target.value)} />
        </div>
        <Button onClick={mint} disabled={busy || loading} className="sm:self-end">
          {busy ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />}
          {t("settings.selfTokens.create")}
        </Button>
      </div>

      {minted && <TokenReveal token={minted} />}

      {/* Existing tokens */}
      <div className="space-y-1.5">
        {items?.map((tok) => {
          const revoked = !!tok.revokedAt;
          const expired = !revoked && tok.expiresAt != null && tok.expiresAt <= Date.now();
          const inactive = revoked || expired;
          return (
            <div key={tok.id} className={cn("flex items-center gap-2 rounded-xl border border-border bg-card px-3 py-2", inactive && "opacity-60")}>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 min-w-0">
                  <p className="text-sm font-medium truncate">{tok.name}</p>
                  <Badge variant="outline" className={cn("shrink-0", BADGE_TONES[tok.scope ?? "student"])}>
                    {t("settings.selfTokens.scopeStudent")}
                  </Badge>
                  {inactive && (
                    <Badge variant="outline" className="shrink-0 bg-muted text-muted-foreground">
                      {t(revoked ? "settings.selfTokens.status.revoked" : "settings.selfTokens.status.expired")}
                    </Badge>
                  )}
                </div>
                <p className="text-xs text-muted-foreground truncate font-mono">{tok.prefix}…</p>
              </div>
              {!revoked && (
                <Button variant="ghost" size="iconSm" onClick={() => revoke(tok.id)} disabled={busy} aria-label={t("settings.selfTokens.revoke")}>
                  <Trash2 className="size-4 text-destructive" />
                </Button>
              )}
            </div>
          );
        })}
        {!loading && items?.length === 0 && (
          <div className="rounded-xl border border-dashed p-4 text-center">
            <KeyRound className="mx-auto size-5 text-muted-foreground" />
            <p className="mt-1.5 text-sm text-muted-foreground">{t("settings.selfTokens.empty")}</p>
          </div>
        )}
        {loading && (
          <div className="flex justify-center py-3"><Loader2 className="size-5 animate-spin text-muted-foreground" /></div>
        )}
      </div>
    </div>
  );
}
