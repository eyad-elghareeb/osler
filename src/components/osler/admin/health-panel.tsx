"use client";

import * as React from "react";
import { Activity, AlertTriangle, CheckCircle2, RefreshCw } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { dateLocale, type UiLang } from "@/lib/osler/i18n";
import { haptic } from "@/lib/osler/native";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { SectionHeading } from "@/components/osler/ui-primitives";
import { OptInBlock, useAutoPrime } from "@/components/osler/admin/opt-in-data";
import { adminApi, type AdminInstanceHealth } from "./admin-api";

/**
 * Instance health: what a running instance can say about itself in one call.
 *
 * A section of the admin Dashboard, not a tab of its own — four rows never
 * justified a sidebar entry, and the Dashboard is where an admin already
 * looks for "is anything wrong". `/admin/health` redirects to
 * `/admin/analytics#health`, and arriving with that hash primes the section
 * at once: the admin asked for health by name, so the click-to-load gate
 * would only ask them to ask again. Without the hash the section follows
 * the Dashboard's deferred-data rule (OptInBlock): the probe costs D1
 * counts, an R2 list and the exams-schema read, so an idle Dashboard visit
 * on a free instance must not pay for it.
 *
 * Read-only on purpose. Every row is a fact the worker measured, and a red
 * row names the dependency that is down rather than saying "unhealthy",
 * because the next thing an operator does is go and look at that dependency.
 * A row that is merely unknown (no build id, an unbound exams database, one
 * count of two unreadable) is a warning, not a failure: painting it red
 * taught admins to ignore the red that matters.
 */

type Tone = "ok" | "warn" | "bad";

/** A clock skew in its largest whole unit: "+723860s" told an operator
 * nothing at a glance, "+8 days" is the fact they act on. */
function formatSkew(skewSec: number, lang: UiLang): string {
  const abs = Math.abs(skewSec);
  const [value, unit] =
    abs >= 86_400 ? [Math.round(skewSec / 86_400), "day"] as const
    : abs >= 3_600 ? [Math.round(skewSec / 3_600), "hour"] as const
    : abs >= 60 ? [Math.round(skewSec / 60), "minute"] as const
    : [skewSec, "second"] as const;
  const formatted = new Intl.NumberFormat(dateLocale(lang), {
    style: "unit",
    unit,
    unitDisplay: "short",
    signDisplay: "exceptZero",
  }).format(value);
  return formatted;
}

export function HealthPanel() {
  const { t, lang } = useI18n();
  const [health, setHealth] = React.useState<AdminInstanceHealth | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [checkedAt, setCheckedAt] = React.useState<number | null>(null);
  const [primed, setPrimed] = React.useState(false);
  const sectionRef = React.useRef<HTMLElement | null>(null);

  const load = React.useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const next = await adminApi.instanceHealth();
      setHealth(next);
      setCheckedAt(Date.now());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, []);

  useAutoPrime(() => setPrimed(true));

  // The old /admin/health route lands here as #health. Prime and scroll:
  // the anchor alone fires before the deferred sections above have their
  // final height, so the browser's own jump lands short.
  React.useEffect(() => {
    const arrive = () => {
      if (window.location.hash !== "#health") return;
      setPrimed(true);
      sectionRef.current?.scrollIntoView({ block: "start" });
    };
    arrive();
    // The command palette can send an admin who is already on the
    // Dashboard here; that is a hash change, not a remount.
    window.addEventListener("hashchange", arrive);
    return () => window.removeEventListener("hashchange", arrive);
  }, []);

  React.useEffect(() => {
    if (primed) void load();
  }, [primed, load]);

  // The server stamps its own clock; a client whose clock is minutes off shows
  // up here before it shows up as "why is my streak wrong".
  const skewSec = health && checkedAt ? Math.round((checkedAt - health.now) / 1000) : null;

  const row = (label: string, tone: Tone, detail: React.ReactNode, extra?: React.ReactNode) => (
    <div className="border-b border-border py-2.5 last:border-0">
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
        <span className="text-sm text-muted-foreground">{label}</span>
        <span className="flex items-center gap-2 text-sm font-medium">
          {detail}
          {tone === "ok" ? (
            <CheckCircle2 className="size-4 shrink-0 text-success" aria-hidden />
          ) : (
            <AlertTriangle
              className={tone === "bad" ? "size-4 shrink-0 text-destructive" : "size-4 shrink-0 text-warning"}
              aria-hidden
            />
          )}
        </span>
      </div>
      {extra}
    </div>
  );

  const exams = health?.examsSchema;
  const examsTone: Tone = !exams || !exams.checked ? "warn" : exams.ok ? "ok" : "bad";
  const examsDetail = !exams ? (
    // A Worker that predates the exams-schema probe: unknown, not unbound.
    <Badge variant="outline">{t("admin.health.unavailable")}</Badge>
  ) : !exams.checked ? (
    <Badge variant="outline">{t("admin.health.examsNotChecked")}</Badge>
  ) : exams.error ? (
    <Badge variant="outline" className="border-destructive/30 text-destructive">
      {t("admin.health.examsCheckFailed")}
    </Badge>
  ) : exams.ok ? (
    <Badge variant="outline">{t("admin.health.examsOk")}</Badge>
  ) : (
    <Badge variant="outline" className="border-destructive/30 text-destructive">
      {t("admin.health.examsBehind", { n: exams.divergences.length })}
    </Badge>
  );
  const examsExtra =
    exams && exams.checked && !exams.ok ? (
      <div className="mt-1.5 space-y-1">
        {exams.error ? (
          <p className="text-xs text-destructive" dir="auto">
            {exams.error}
          </p>
        ) : null}
        {exams.divergences.length ? (
          <ul className="space-y-0.5">
            {exams.divergences.map((d) => (
              <li key={`${d.kind}:${d.table}.${d.column ?? ""}`} className="text-xs text-destructive">
                <span dir="ltr" className="font-mono" style={{ unicodeBidi: "isolate" }}>
                  {d.kind === "table"
                    ? t("admin.health.examsMissingTable", { table: d.table, migration: d.migration })
                    : t("admin.health.examsMissingColumn", {
                        table: d.table,
                        column: d.column ?? "",
                        migration: d.migration,
                      })}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    ) : null;

  const databaseTone: Tone = !health
    ? "warn"
    : !health.database.ok
      ? "bad"
      : health.database.invites === null
        ? "warn"
        : "ok";

  return (
    <section id="health" ref={sectionRef} className="scroll-mt-24">
      <SectionHeading
        icon={Activity}
        description={t("admin.health.subtitle")}
        actions={
          primed ? (
            <Button
              variant="outline"
              size="sm"
              className="min-h-11 sm:min-h-9"
              onClick={() => {
                haptic("light");
                void load();
              }}
              disabled={busy}
            >
              <RefreshCw className={busy ? "size-4 animate-spin" : "size-4"} aria-hidden />
              {t("admin.health.refresh")}
            </Button>
          ) : undefined
        }
      >
        {t("admin.nav.health")}
      </SectionHeading>

      {!primed ? (
        <OptInBlock
          icon={Activity}
          title={t("admin.nav.health")}
          description={t("admin.health.subtitle")}
          onAction={() => setPrimed(true)}
        />
      ) : (
        <div className="space-y-3">
          {error ? (
            <div role="alert" className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive-soft px-3.5 py-3 text-sm text-foreground">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden />
              <div className="min-w-0">
                <p dir="auto">{error}</p>
                {health ? <p className="mt-1 text-xs text-muted-foreground">{t("admin.health.stale")}</p> : null}
              </div>
            </div>
          ) : null}

          {health ? (
            <div className="rounded-xl border border-border bg-card px-4 py-1">
              {row(
                t("admin.health.build"),
                health.version ? "ok" : "warn",
                <span dir="ltr" className="font-mono text-xs">
                  {health.version ?? t("admin.health.buildUnknown")}
                </span>,
              )}
              {row(
                t("admin.health.database"),
                databaseTone,
                <span className="tabular-nums">
                  {health.database.users === null ? t("admin.health.unavailable") : health.database.users}
                  {" / "}
                  {health.database.invites === null ? t("admin.health.unavailable") : health.database.invites}
                </span>,
              )}
              {row(
                t("admin.health.storage"),
                health.storage.ok ? "ok" : "bad",
                <Badge variant="outline">
                  {health.storage.bound
                    ? health.storage.ok
                      ? t("admin.health.storageOk")
                      : t("admin.health.storageRefused")
                    : t("admin.health.storageUnbound")}
                </Badge>,
              )}
              {row(t("admin.health.examsDb"), examsTone, examsDetail, examsExtra)}
              {row(
                t("admin.health.clock"),
                skewSec !== null && Math.abs(skewSec) < 60 ? "ok" : "bad",
                <span className="tabular-nums">
                  {skewSec === null ? t("admin.health.unavailable") : formatSkew(skewSec, lang)}
                </span>,
              )}
            </div>
          ) : busy ? (
            <div className="space-y-2 rounded-xl border border-border bg-card p-4" aria-busy="true">
              {Array.from({ length: 5 }).map((_, i) => (
                <Skeleton key={i} className="h-5 w-full" />
              ))}
            </div>
          ) : null}

          <p className="text-xs text-muted-foreground">
            {t("admin.health.readOnly")}
            {checkedAt
              ? ` ${t("admin.health.checkedAt", {
                  time: new Date(checkedAt).toLocaleTimeString(dateLocale(lang), {
                    hour: "numeric",
                    minute: "2-digit",
                  }),
                })}`
              : ""}
          </p>
        </div>
      )}
    </section>
  );
}
