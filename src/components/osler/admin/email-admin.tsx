"use client";

import { useCallback, useEffect, useState } from "react";
import { Mail, Send, RefreshCw, CheckCircle2, XCircle, AlertTriangle, ChevronLeft, ChevronRight, Clock } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { LoadingState, EmptyState, StatTile, SectionHeading } from "@/components/osler/ui-primitives";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import { emailApi, type EmailOverview } from "@/components/osler/admin/admin-api";
import { OptInBlock, useAutoPrime } from "@/components/osler/admin/opt-in-data";
import { dateLocale, type UiLang } from "@/lib/osler/i18n";

function fmtTime(ts: number | null | undefined, lang: UiLang): string {
  if (!ts) return "—";
  return new Date(ts).toLocaleString(dateLocale(lang), { dateStyle: "medium", timeStyle: "short" });
}

/** Admin → Email: provider status, relay health, delivery stats, and the
 *  recent delivery log (outgoing mail + provider response outcomes). */
export function EmailAdmin() {
  const { t, lang } = useI18n();
  const [data, setData] = useState<EmailOverview | null>(null);
  const [loading, setLoading] = useState(false);
  // Deferred: the overview (relay health probe included) waits for a click.
  const [primed, setPrimed] = useState(false);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; msg: string } | null>(null);
  // Explicit test recipient (e.g. a mail-tester.com diagnostic address).
  // Blank falls back to the acting admin's own address server-side.
  const [testTo, setTestTo] = useState("");
  // Delivery-log pagination (client-side — the overview payload is one call).
  const [logPageIdx, setLogPageIdx] = useState(0);
  const LOG_PAGE_SIZE = 25;

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await emailApi.overview());
      setFailed(false);
    } catch (e) {
      setError(String(e).replace(/^AdminApiError:\s*/, ""));
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  // A fresh payload can shrink the log out from under the current page.
  useEffect(() => { setLogPageIdx(0); }, [data]);

  useEffect(() => {
    if (!primed) return;
    void load();
  }, [load, primed]);

  const sendTest = useCallback(async () => {
    const to = testTo.trim();
    if (to !== "" && !/^[^\s@<>,;:"']+@[^\s@<>,;:"']+\.[^\s@<>,;:"']+$/.test(to)) {
      haptic("error");
      setTestResult({ ok: false, msg: t("admin.email.invalidAddress") });
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const res = await emailApi.sendTest(to === "" ? undefined : to);
      haptic("success");
      setTestResult({ ok: true, msg: t("admin.email.testQueued", { status: res.providerStatus }) });
      await load();
    } catch (e) {
      haptic("error");
      setTestResult({ ok: false, msg: String(e).replace(/^AdminApiError:\s*/, "") });
    } finally {
      setTesting(false);
    }
  }, [load, t, testTo]);

  // Deferred gate — after every hook so hook order never changes between
  // the prompt and the panel renders.
  useAutoPrime(() => setPrimed(true));
  if (!primed || failed) {
    return (
      <OptInBlock
        icon={Mail}
        title={t("admin.nav.email")}
        busy={loading}
        failed={primed}
        onAction={() => (primed ? void load() : setPrimed(true))}
      />
    );
  }

  if (loading && !data) {
    return <LoadingState label={t("common.loading")} />;
  }

  if (error || !data) {
    return (
      <EmptyState
        icon={AlertTriangle}
        title={t("admin.email.loadFailed")}
        description={error ?? t("admin.email.loadFailed")}
        actions={
          <Button size="sm" variant="outline" className="min-h-11 sm:min-h-9" onClick={() => { haptic("selection"); void load(); }}>
            <RefreshCw className="me-1.5 size-3.5" />
            {t("common.refresh")}
          </Button>
        }
      />
    );
  }

  const logTotalPages = Math.max(1, Math.ceil(data.log.length / LOG_PAGE_SIZE));
  const logPage = data.log.slice(logPageIdx * LOG_PAGE_SIZE, (logPageIdx + 1) * LOG_PAGE_SIZE);

  const modeLabel =
    data.provider.mode === "cloudflare"
      ? t("admin.email.modeCloudflare")
      : data.provider.mode === "binding"
        ? t("admin.email.modeBinding")
        : data.provider.mode === "relay"
          ? t("admin.email.modeRelay")
          : data.provider.mode === "none"
            ? t("admin.email.modeNone")
            : t("admin.email.modeResend");

  return (
    <div className="space-y-5">
      {/* Provider status */}
      <div className="rounded-xl border border-border bg-card p-4">
        <SectionHeading
          icon={Mail}
          actions={data.provider.ready ? (
            <span className="inline-flex items-center gap-1 text-xs text-success">
              <CheckCircle2 className="size-3.5" />
              {t("admin.email.configured")}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 text-xs text-warning">
              <AlertTriangle className="size-3.5" />
              {t("admin.email.notConfigured")}
            </span>
          )}
        >
          {t("admin.email.providerTitle")}
        </SectionHeading>
        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-2 text-xs">
          <div className="flex justify-between sm:block">
            <dt className="text-muted-foreground">{t("admin.email.mode")}</dt>
            <dd className="font-mono text-foreground">{modeLabel}</dd>
          </div>
          <div className="flex justify-between sm:block">
            <dt className="text-muted-foreground">{t("admin.email.relayHealth")}</dt>
            <dd className="flex items-center gap-1.5">
              {data.relayHealth ? (
                data.relayHealth.ok ? (
                  <span className="inline-flex items-center gap-1 text-success">
                    <CheckCircle2 className="size-3.5" /> {t("admin.email.healthy")}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 text-destructive">
                    <XCircle className="size-3.5" /> {t("admin.email.unreachable", { status: data.relayHealth.status })}
                  </span>
                )
              ) : (
                <span className="text-muted-foreground">—</span>
              )}
            </dd>
          </div>
          {data.provider.relayUrl ? (
            <div className="flex justify-between sm:col-span-2 sm:block">
              <dt className="text-muted-foreground">{t("admin.email.relayUrl")}</dt>
              <dd className="font-mono text-foreground break-all">{data.provider.relayUrl}</dd>
            </div>
          ) : null}
        </dl>
        <div className="mt-3 pt-3 border-t border-border">
          <div className="flex flex-wrap items-center gap-2">
            <Input
              type="email"
              dir="ltr"
              value={testTo}
              onChange={(e) => setTestTo(e.target.value)}
              placeholder={t("admin.email.testToPlaceholder")}
              aria-label={t("admin.email.testTo")}
              className="h-11 min-w-[12rem] flex-1 basis-56 font-mono text-xs sm:h-9 sm:max-w-64"
              disabled={!data.provider.ready || testing}
            />
            <Button onClick={sendTest} loading={testing} disabled={!data.provider.ready} className="h-11 flex-1 sm:h-9 sm:flex-none">
              <Send className="size-3.5" />
              {testing ? t("admin.email.sending") : t("admin.email.sendTest")}
            </Button>
          </div>
          {testResult ? (
            <p role="status" className={cn("mt-2 text-xs", testResult.ok ? "text-success" : "text-destructive")}>{testResult.msg}</p>
          ) : (
            <p className="mt-2 text-xs text-muted-foreground">{t("admin.email.sendTestHint")}</p>
          )}
        </div>
      </div>

      {/* Delivery stats */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatTile label={t("admin.email.stat.total")} value={data.stats.total} icon={Mail} color="primary" />
        <StatTile label={t("admin.email.stat.today")} value={data.stats.today} icon={Send} color="info" />
        <StatTile label={t("admin.email.stat.failed")} value={data.stats.failed} icon={AlertTriangle} color={data.stats.failed > 0 ? "warning" : "success"} />
        <StatTile label={t("admin.email.stat.lastSent")} value={<span className="text-sm font-semibold text-foreground">{fmtTime(data.stats.lastSentAt, lang)}</span>} icon={Clock} color="primary" />
      </div>

      {/* Delivery log */}
      {/* The log table sits flush in its card — no bordered box nested
          inside a bordered card. Heading, table and privacy note are
          divided rows of one surface. */}
      <div className="overflow-hidden rounded-xl border border-border bg-card">
        <div className="px-4 pt-4">
          <SectionHeading
            actions={(
              <Button variant="ghost" size="sm" className="min-h-11 sm:min-h-9" onClick={() => { haptic("light"); void load(); }}>
                <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
                {t("common.refresh")}
              </Button>
            )}
          >
            {t("admin.email.logTitle")}
          </SectionHeading>
        </div>
        {data.log.length === 0 ? (
          <EmptyState icon={Mail} title={t("admin.email.logEmpty")} className="py-8" />
        ) : (
          <>
            {/* The log is the one unbounded list in admin — a year of sends
                rendered every row at once. Page it client-side; the newest
                entries are the ones an admin opens this page for. */}
            <div className="overflow-x-auto osler-scroll-x border-t border-border">
              <table className="osler-table w-full min-w-[36rem] text-xs">
                <thead>
                  <tr>
                    <th scope="col" className="font-medium">{t("admin.email.col.when")}</th>
                    <th scope="col" className="font-medium">{t("admin.email.col.to")}</th>
                    <th scope="col" className="font-medium">{t("admin.email.col.subject")}</th>
                    <th scope="col" className="font-medium">{t("admin.email.col.provider")}</th>
                    <th scope="col" className="font-medium">{t("admin.email.col.status")}</th>
                  </tr>
                </thead>
                <tbody>
                  {logPage.map((entry, i) => (
                    <tr key={`${entry.createdAt}-${i}`} className="hover:bg-muted/30">
                      <td className="text-muted-foreground whitespace-nowrap">{fmtTime(entry.createdAt, lang)}</td>
                      <td className="max-w-[220px] truncate font-mono text-2xs" title={entry.to}>{entry.to}</td>
                      <td className="max-w-[240px] truncate" title={entry.subject}>{entry.subject}</td>
                      <td className="font-mono text-2xs text-muted-foreground">{entry.provider}</td>
                      <td>
                        {entry.status === "sent" ? (
                          <span className="inline-flex items-center gap-1 text-success">
                            <CheckCircle2 className="size-3.5" /> {t("admin.email.status.sent")}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-destructive" title={entry.error ?? undefined}>
                            <XCircle className="size-3.5" /> {t("admin.email.status.failed")}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {logTotalPages > 1 && (
              <div className="flex items-center justify-between gap-2 px-4 py-3">
                <span className="text-xs text-muted-foreground">
                  {t("admin.email.logPage", { page: String(logPageIdx + 1), total: String(logTotalPages) })}
                </span>
                <div className="flex items-center gap-1.5">
                  <Button
                    variant="outline"
                    size="iconSm"
                    className="size-11 sm:size-9"
                    disabled={logPageIdx === 0}
                    aria-label={t("common.previous")}
                    onClick={() => { haptic("selection"); setLogPageIdx((p) => Math.max(0, p - 1)); }}
                  >
                    <ChevronLeft className="size-4 rtl-flip-x" />
                  </Button>
                  <Button
                    variant="outline"
                    size="iconSm"
                    className="size-11 sm:size-9"
                    disabled={logPageIdx >= logTotalPages - 1}
                    aria-label={t("common.next")}
                    onClick={() => { haptic("selection"); setLogPageIdx((p) => Math.min(logTotalPages - 1, p + 1)); }}
                  >
                    <ChevronRight className="size-4 rtl-flip-x" />
                  </Button>
                </div>
              </div>
            )}
          </>
        )}
        <p className="border-t border-border px-4 py-3 text-2xs text-muted-foreground">{t("admin.email.privacyNote")}</p>
      </div>
    </div>
  );
}
