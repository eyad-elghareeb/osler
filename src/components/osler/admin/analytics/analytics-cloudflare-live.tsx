"use client";

import * as React from "react";
import { AlertTriangle, Cloud, CloudUpload, ShieldCheck } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { dateLocale } from "@/lib/osler/i18n";
import { formatNumber } from "@/lib/number-format";
import { cn } from "@/lib/utils";
import type {
  CloudflareDeployments,
  CloudflareLiveSections,
  CloudflareSectionState,
  CloudflareTurnstile,
  CloudflareWorkerErrors,
} from "@/components/osler/admin/admin-api";

/**
 * The three questions the quota numbers cannot answer: is it broken right now,
 * are visitors being turned away, and did the deploy I just published actually
 * land. They are not gauges, so they are not cards in the quota grid - adding
 * three more cards there would bury the numbers that page exists for.
 *
 * Every row carries its own verdict. "No token", "the token lacks this
 * permission", "this account's schema has no such dataset" and "this Worker is
 * older than the field" are four different problems with four different fixes,
 * and the row says which one it is looking at instead of going grey.
 */

interface Props {
  sections?: CloudflareLiveSections;
}

type RowState = CloudflareSectionState | "stale_worker";

const STATE_TONE: Record<RowState, string> = {
  live: "bg-success-soft text-success border-success/30",
  empty: "bg-muted/60 text-muted-foreground border-border",
  missing_token: "bg-warning-soft text-warning border-warning/30",
  bad_account: "bg-warning-soft text-warning border-warning/30",
  unauthorized: "bg-warning-soft text-warning border-warning/30",
  forbidden: "bg-warning-soft text-warning border-warning/30",
  timeout: "bg-destructive-soft text-destructive border-destructive/30",
  http_error: "bg-destructive-soft text-destructive border-destructive/30",
  schema: "bg-muted/60 text-muted-foreground border-border",
  not_configured: "bg-muted/60 text-muted-foreground border-border",
  stale_worker: "bg-muted/60 text-muted-foreground border-border",
};

function percent(part: number, whole: number): string {
  if (!whole) return "0";
  return (Math.round((part / whole) * 1000) / 10).toLocaleString("en-US", { maximumFractionDigits: 1 });
}

/**
 * One row of the card. Module scope on purpose: a component declared inside
 * another component is a new type on every render, which React sees as a
 * remount (and the lint rule for it fails the build). Everything it shows
 * arrives as a prop, including the already-translated state label, so the row
 * itself needs no hook.
 */
function LiveRow({
  icon: Icon,
  title,
  state,
  stateLabel,
  value,
  hintText,
  extra,
}: {
  icon: React.ElementType;
  title: string;
  state: RowState;
  stateLabel: string;
  value: React.ReactNode;
  hintText: string | null;
  extra?: React.ReactNode;
}) {
  return (
    <div className="flex items-start gap-3 py-3">
      <Icon
        className={cn(
          "size-4 shrink-0 mt-0.5",
          state === "live"
            ? "text-success"
            : state === "timeout" || state === "http_error"
              ? "text-destructive"
              : "text-muted-foreground",
        )}
      />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium text-foreground">{title}</span>
          <span className={cn("rounded-md border px-1.5 py-0.5 text-2xs font-medium tabular-nums", STATE_TONE[state])}>
            {stateLabel}
          </span>
        </div>
        <div className="text-xs text-muted-foreground mt-0.5 tabular-nums">{value}</div>
        {hintText ? <p className="text-2xs text-warning mt-1 leading-relaxed">{hintText}</p> : null}
        {extra}
      </div>
    </div>
  );
}

export function CloudflareLiveActivity({ sections }: Props) {
  const { t, lang } = useI18n();

  // A Worker that predates these fields sends no `sections` at all. That is
  // NOT the same as a missing token, and telling an admin to redeploy is the
  // only fix that works.
  const stale = !sections;

  function label(state: RowState): string {
    return t(`admin.analytics.cf.live.state.${state}` as never);
  }

  function hint(
    state: RowState,
    opts: { permission?: string; variable?: string; status?: number | null },
  ): string | null {
    switch (state) {
      case "live":
      case "empty":
        return null;
      case "forbidden":
        return t("admin.analytics.cf.live.fix.forbidden", { permission: opts.permission ?? "" });
      case "not_configured":
        return t("admin.analytics.cf.live.fix.not_configured", { variable: opts.variable ?? "" });
      case "http_error":
        return t("admin.analytics.cf.live.fix.http_error", { status: String(opts.status ?? "") });
      default:
        return t(`admin.analytics.cf.live.fix.${state}` as never);
    }
  }

  function formatWhen(iso: string | null): string {
    if (!iso) return "—";
    const at = new Date(iso);
    if (Number.isNaN(at.getTime())) return "—";
    return at.toLocaleString(dateLocale(lang), { dateStyle: "medium", timeStyle: "short" });
  }

  function shortCommit(hash: string | null): string {
    return hash ? hash.slice(0, 7) : t("admin.analytics.cf.live.deploy.noCommit");
  }

  const errors: CloudflareWorkerErrors | undefined = sections?.workerErrors;
  const turnstile: CloudflareTurnstile | undefined = sections?.turnstile;
  const deploy: CloudflareDeployments | undefined = sections?.deployments;

  const errorsState: RowState = stale ? "stale_worker" : (errors?.state ?? "stale_worker");
  const turnstileState: RowState = stale ? "stale_worker" : (turnstile?.state ?? "stale_worker");
  const deployState: RowState = stale ? "stale_worker" : (deploy?.state ?? "stale_worker");

  const errorsLive = errorsState === "live" && errors;
  const turnstileLive = turnstileState === "live" && turnstile;

  const deployPermission =
    deploy?.pagesState === "forbidden"
      ? t("admin.analytics.cf.live.perm.pages")
      : t("admin.analytics.cf.live.perm.worker");
  const deployVariable =
    deploy?.pagesState === "not_configured"
      ? t("admin.analytics.cf.live.var.pages")
      : t("admin.analytics.cf.live.var.worker");

  return (
    <section className="rounded-xl border border-border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
        <h3 className="text-sm font-semibold text-foreground flex items-center gap-2 min-w-0">
          <Cloud className="size-4 text-primary shrink-0" />
          <span className="truncate">{t("admin.analytics.cf.live.title")}</span>
        </h3>
      </div>
      <p className="text-2xs text-muted-foreground mb-1">{t("admin.analytics.cf.live.desc")}</p>

      <div className="divide-y divide-border">
        {/* Worker errors: the quota cards say how busy the Worker is, never
            whether it is answering with failures. */}
        <LiveRow
          icon={AlertTriangle}
          title={t("admin.analytics.cf.live.errors.title")}
          state={errorsState}
          stateLabel={label(errorsState)}
          hintText={hint(errorsState, {
            permission: t("admin.analytics.cf.live.perm.analytics"),
            status: errors?.status,
          })}
          value={
            errorsLive
              ? errors.errors === 0
                ? t("admin.analytics.cf.live.errors.none")
                : t("admin.analytics.cf.live.errors.value", {
                    errors: formatNumber(errors.errors ?? 0),
                    rate: percent(errors.errors ?? 0, errors.requests ?? 0),
                    requests: formatNumber(errors.requests ?? 0),
                  })
              : "—"
          }
          extra={
            errorsLive && (errors.byStatus ?? []).some((s) => s.errors > 0) ? (
              <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
                <span className="text-2xs text-muted-foreground me-1">
                  {t("admin.analytics.cf.live.errors.statuses")}
                </span>
                {(errors.byStatus ?? [])
                  .filter((s) => s.errors > 0)
                  .slice(0, 4)
                  .map((s) => (
                    <span
                      key={s.status}
                      className="rounded-xs border border-border bg-muted/50 px-1.5 py-0.5 font-mono text-2xs tabular-nums text-foreground"
                    >
                      {s.status} · {formatNumber(s.errors)}
                    </span>
                  ))}
              </div>
            ) : null
          }
        />

        {/* Turnstile: a solve-rate drop is what a guest lockout looks like
            before anyone files a ticket. */}
        <LiveRow
          icon={ShieldCheck}
          title={t("admin.analytics.cf.live.turnstile.title")}
          state={turnstileState}
          stateLabel={label(turnstileState)}
          hintText={hint(turnstileState, {
            permission: t("admin.analytics.cf.live.perm.analytics"),
            status: turnstile?.status,
          })}
          value={
            turnstileLive
              ? (turnstile.issued ?? 0) === 0
                ? t("admin.analytics.cf.live.turnstile.none")
                : t("admin.analytics.cf.live.turnstile.value", {
                    solved: formatNumber(turnstile.solved ?? 0),
                    issued: formatNumber(turnstile.issued ?? 0),
                    rate: percent(turnstile.solved ?? 0, turnstile.issued ?? 0),
                  })
              : "—"
          }
        />

        {/* Deployments: the pipeline panel says a publish was accepted here;
            only Cloudflare can say what is actually serving. */}
        <LiveRow
          icon={CloudUpload}
          title={t("admin.analytics.cf.live.deploy.title")}
          state={deployState}
          stateLabel={label(deployState)}
          hintText={hint(deployState, { permission: deployPermission, variable: deployVariable, status: deploy?.status })}
          value={
            deploy ? (
              <>
                {deploy.pages ? (
                  <div>
                    {t("admin.analytics.cf.live.deploy.pages", {
                      stage: deploy.pages.stage ?? "—",
                      commit: shortCommit(deploy.pages.commitHash),
                      when: formatWhen(deploy.pages.createdOn),
                    })}
                  </div>
                ) : null}
                {deploy.worker ? (
                  <div>
                    {t("admin.analytics.cf.live.deploy.worker", {
                      stage: deploy.worker.stage ?? "—",
                      when: formatWhen(deploy.worker.createdOn),
                    })}
                  </div>
                ) : null}
                {!deploy.pages && !deploy.worker && deployState !== "stale_worker" ? (
                  <div>{t("admin.analytics.cf.live.deploy.none")}</div>
                ) : null}
              </>
            ) : (
              "—"
            )
          }
        />
      </div>
    </section>
  );
}
