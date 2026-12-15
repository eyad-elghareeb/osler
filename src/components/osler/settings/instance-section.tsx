"use client";

/**
 * What this instance is running, and whether its content has a second copy.
 *
 * Two questions an administrator should be able to answer without a terminal:
 * which version is this, and if the content bucket vanished tonight, what would
 * bring it back. The version comes from the instance's own record; the content
 * backup is a Worker job driven from here, because the bucket is Cloudflare to
 * Cloudflare and nothing else holds a copy of the packs, PDFs and images.
 */

import * as React from "react";
import { Loader2, ShieldCheck, Download, AlertTriangle, Check } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/components/osler/i18n-provider";
import { instanceApi, type ContentBackupState, type InstanceVersionState } from "@/components/osler/admin/admin-api";

function when(ms: number | null): string {
  if (!ms) return "—";
  return new Date(ms).toLocaleString();
}

function bytes(value: number): string {
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${value} B`;
}

export function InstanceSettingsSection() {
  const { t } = useI18n();
  const [version, setVersion] = React.useState<InstanceVersionState | null>(null);
  const [backup, setBackup] = React.useState<ContentBackupState | null>(null);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [note, setNote] = React.useState<string | null>(null);

  const refresh = React.useCallback(async () => {
    const [v, b] = await Promise.all([
      instanceApi.version().catch(() => null),
      instanceApi.contentBackup().catch(() => null),
    ]);
    if (v) setVersion(v);
    if (b) setBackup(b);
  }, []);

  React.useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await refresh();
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [refresh]);

  /** One backup run: start, then keep chunking until the manifest is complete.
   *  A run is many requests because one request cannot walk a bucket. */
  const runBackup = async () => {
    setBusy("backup");
    setError(null);
    setNote(null);
    try {
      const started = (await instanceApi.contentBackupAction({ action: "start" })) as { runId?: string };
      let runId = started?.runId;
      if (!runId) throw new Error(t("admin.instance.backup.noRun"));
      let cursor: string | null = null;
      for (let guard = 0; guard < 200; guard += 1) {
        const chunk = (await instanceApi.contentBackupAction({ action: "chunk", runId, cursor })) as {
          done?: boolean;
          cursor?: string | null;
          objects?: number;
          totalBytes?: number;
        };
        if (chunk.done) {
          setNote(t("admin.instance.backup.finished", { objects: String(chunk.objects ?? 0), bytes: bytes(chunk.totalBytes ?? 0) }));
          break;
        }
        cursor = chunk.cursor ?? null;
      }
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const verifyLatest = async () => {
    const latest = backup?.runs?.[0];
    if (!latest) return;
    setBusy("verify");
    setError(null);
    setNote(null);
    try {
      const result = (await instanceApi.contentBackupAction({ action: "verify", runId: latest.runId })) as {
        checked?: number;
        missing?: string[];
        mismatched?: string[];
      };
      const missing = result.missing?.length ?? 0;
      const mismatched = result.mismatched?.length ?? 0;
      setNote(
        missing === 0 && mismatched === 0
          ? t("admin.instance.backup.verified", { checked: String(result.checked ?? 0) })
          : t("admin.instance.backup.verifyFailed", { missing: String(missing), mismatched: String(mismatched) }),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-4">
      <Card className="p-6 space-y-3">
        <h3 className="text-sm font-semibold">{t("admin.instance.version.title")}</h3>
        <p className="text-xs text-muted-foreground">{t("admin.instance.version.desc")}</p>
        <div className="grid gap-3 sm:grid-cols-3">
          <div>
            <div className="text-xs text-muted-foreground">{t("admin.instance.version.recorded")}</div>
            <div className="font-semibold tabular-nums">{version?.instanceVersion ?? t("admin.instance.version.none")}</div>
            <div className="text-[11px] text-muted-foreground">{when(version?.recordedAt ?? null)}</div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">{t("admin.instance.version.code")}</div>
            <div className="font-semibold tabular-nums">{version?.codeVersion ?? "—"}</div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">{t("admin.instance.version.schema")}</div>
            <div className="font-semibold tabular-nums">{version?.schemaVersion ?? "—"}</div>
            <div className="text-[11px] text-muted-foreground">
              {t("admin.instance.version.migrations", { count: String(version?.schemaMigrations ?? 0) })}
            </div>
          </div>
        </div>
        {version?.instanceVersion && version.codeVersion && version.instanceVersion !== version.codeVersion ? (
          <p className="flex items-start gap-2 text-[11px] text-amber-600 dark:text-amber-400">
            <AlertTriangle className="mt-0.5 size-3 shrink-0" />
            {t("admin.instance.version.drift")}
          </p>
        ) : null}
        {version?.upgrades?.length ? (
          <div className="space-y-1">
            <div className="text-xs font-medium">{t("admin.instance.version.history")}</div>
            {version.upgrades.slice(0, 5).map((row) => (
              <div key={row.id} className="flex flex-wrap gap-2 text-[11px] text-muted-foreground">
                <span className="tabular-nums">
                  {(row.fromVersion ?? "—") + " → " + row.toVersion}
                </span>
                <span>{when(row.recordedAt)}</span>
                {row.actor ? <span>{row.actor}</span> : null}
              </div>
            ))}
          </div>
        ) : null}
      </Card>

      <Card className="p-6 space-y-3">
        <h3 className="text-sm font-semibold">{t("admin.instance.backup.title")}</h3>
        <p className="text-xs text-muted-foreground">{t("admin.instance.backup.desc")}</p>

        {backup && !backup.binding ? (
          <div className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-xs">
            <p className="font-medium">{t("admin.instance.backup.noBinding")}</p>
            <pre dir="ltr" className="mt-2 overflow-x-auto rounded bg-background/60 p-2 text-[11px]">{backup.setup?.command}</pre>
            <pre dir="ltr" className="mt-1 overflow-x-auto rounded bg-background/60 p-2 text-[11px]">{backup.setup?.config}</pre>
            <p className="mt-2 text-muted-foreground">{backup.setup?.note}</p>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" onClick={() => void runBackup()} disabled={busy !== null}>
                {busy === "backup" ? <Loader2 className="size-4 animate-spin" /> : <Download className="size-4" />}
                <span className="ms-1">{t("admin.instance.backup.start")}</span>
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => void verifyLatest()}
                disabled={busy !== null || !backup?.runs?.length}
              >
                {busy === "verify" ? <Loader2 className="size-4 animate-spin" /> : <ShieldCheck className="size-4" />}
                <span className="ms-1">{t("admin.instance.backup.verify")}</span>
              </Button>
            </div>
            {backup?.runs?.length ? (
              <div className="space-y-1">
                {backup.runs.slice(0, 5).map((run) => (
                  <div key={run.runId} className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                    {run.complete ? <Check className="size-3 text-emerald-600" /> : <AlertTriangle className="size-3 text-amber-600" />}
                    <span className="tabular-nums">{when(run.startedAt)}</span>
                    <span>{t("admin.instance.backup.runLine", { objects: String(run.objects), bytes: bytes(run.bytes) })}</span>
                    <span className="font-mono">{run.runId.slice(0, 8)}</span>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">{t("admin.instance.backup.noRuns")}</p>
            )}
          </>
        )}
        {note ? <p className="text-xs text-emerald-600">{note}</p> : null}
        {error ? <p className="text-xs text-destructive">{error}</p> : null}
      </Card>
    </div>
  );
}
