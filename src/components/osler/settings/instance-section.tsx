"use client";

/**
 * What this instance is running, and whether its content has a second copy.
 *
 * Two questions an administrator should be able to answer without a terminal:
 * which version is this, and if the content bucket vanished tonight, what would
 * bring it back. The version comes from the instance's own record; the content
 * backup is a Worker job driven from here, because the bucket is Cloudflare to
 * Cloudflare and nothing else holds a copy of the packs, PDFs and images.
 *
 * Every value here is Latin-script data shown inside a page that may be Arabic:
 * version strings, migration names, run ids, commands. Each one is isolated
 * with dir="ltr" and unicode-bidi: isolate, because without it "1.1.0-rc.2"
 * renders as "rc.2-1.1.0" and a history row stops being two versions with an
 * arrow between them. Dates are formatted for one numeral system on purpose, so
 * an Arabic browser does not print ١٥/١٢/٢٠٢٦ beside Latin figures.
 */

import * as React from "react";
import { Loader2, ShieldCheck, Download, AlertTriangle, Check, Copy, RefreshCw } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/components/osler/i18n-provider";
import { instanceApi, type ContentBackupState, type InstanceVersionState } from "@/components/osler/admin/admin-api";

/** One date format and one numeral system, whatever the browser's locale is. */
function when(ms: number | null): string {
  if (!ms) return "—";
  return new Date(ms).toLocaleString("en-GB", {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function bytes(value: number): string {
  if (value >= 1024 * 1024 * 1024) return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${value} B`;
}

/** Latin-script data inside a possibly-Arabic paragraph. */
function Latin({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <span dir="ltr" className={className} style={{ unicodeBidi: "isolate" }}>
      {children}
    </span>
  );
}

/** The gutter the copy button sits in. Physical on purpose: the wrapper is
 *  dir="ltr", and with `end-1` the button landed on the left in Arabic, over the
 *  "npx" of the command it exists to help copy. */
const CODE_WRAPPER = "relative pr-10"; // rtl-physical-ok: dir="ltr" wrapper, physical gutter

function CodeBlock({ text }: { text: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = React.useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // A browser that refuses the clipboard leaves the text selectable, which
      // is the same command by hand.
    }
  };
  return (
    // The scroller ends where the button's gutter begins, so the button is not
    // over the code at all: no character can pass beneath it at any width, and
    // at full scroll the last character sits at the scroller's edge, clear of
    // it. Padding on the pre would not have done this — a single unbreakable
    // line paints across its own padding and under anything placed on top.
    //
    // The wrapper says LTR because its contents are, and the button is pinned
    // physically right: with `end-1` it landed on the left in Arabic, over the
    // "npx" of the command it exists to help copy.
    <div className={CODE_WRAPPER} dir="ltr" style={{ unicodeBidi: "isolate" }}>
      <div className="overflow-x-auto rounded-xs bg-background/60">
        <pre dir="ltr" className="p-2 text-[11px]">
          {text}
        </pre>
      </div>
      <Button
        size="icon"
        variant="outline"
        className="absolute right-1 top-1 size-6"
        onClick={() => void copy()}
        aria-label={copied ? t("admin.instance.backup.copied") : t("admin.instance.backup.copy")}
      >
        {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
      </Button>
    </div>
  );
}

export function InstanceSettingsSection() {
  const { t } = useI18n();
  const [version, setVersion] = React.useState<InstanceVersionState | null>(null);
  const [backup, setBackup] = React.useState<ContentBackupState | null>(null);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [note, setNote] = React.useState<string | null>(null);
  /** A failed read is not "no version recorded" and not "no copy taken yet". */
  const [versionFailed, setVersionFailed] = React.useState(false);
  const [backupFailed, setBackupFailed] = React.useState(false);
  const [reloadKey, setReloadKey] = React.useState(0);

  const refresh = React.useCallback(async () => {
    const [v, b] = await Promise.all([
      instanceApi.version().then((value) => ({ ok: true as const, value })).catch(() => ({ ok: false as const })),
      instanceApi.contentBackup().then((value) => ({ ok: true as const, value })).catch(() => ({ ok: false as const })),
    ]);
    setVersionFailed(!v.ok);
    setBackupFailed(!b.ok);
    if (v.ok) setVersion(v.value);
    if (b.ok) setBackup(b.value);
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
  }, [refresh, reloadKey]);

  /** One backup run: start, then keep chunking until the manifest is complete.
   *  A run is many requests because one request cannot walk a bucket. */
  const runBackup = async () => {
    setBusy("backup");
    setError(null);
    setNote(null);
    try {
      const started = (await instanceApi.contentBackupAction({ action: "start" })) as { runId?: string };
      const runId = started?.runId;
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
          setNote(
            t("admin.instance.backup.finished", {
              objects: String(chunk.objects ?? 0),
              bytes: bytes(chunk.totalBytes ?? 0),
            }),
          );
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
    if (!latest?.complete) return;
    setBusy("verify");
    setError(null);
    setNote(null);
    try {
      let cursor: string | null = null;
      let checked = 0, missing = 0, mismatched = 0, hashed = 0, sizeChecked = 0;
      for (let page = 0; page < 500; page++) {
        const result: { checked?: number; hashed?: number; sizeChecked?: number; missing?: string[]; mismatched?: string[]; complete?: boolean; done?: boolean; nextCursor?: string | null } =
          await instanceApi.contentBackupAction({ action: "verify", runId: latest.runId, cursor });
        if (result.complete !== true) break;
        checked += result.checked ?? 0;
        // Verification reads a sample back and hashes it, and size-checks the
        // rest. Saying only "N verified" hides which is which — and a green
        // result whose meaning depends on the reader knowing it was a size
        // check is exactly the ambiguity the server change removed.
        hashed += result.hashed ?? 0;
        sizeChecked += result.sizeChecked ?? 0;
        missing += result.missing?.length ?? 0;
        mismatched += result.mismatched?.length ?? 0;
        // Workers with the previous API return one full result and no `done`.
        if (result.done !== false) {
          setNote(
            missing === 0 && mismatched === 0
              ? t("admin.instance.backup.verified", {
                  checked: String(checked),
                  hashed: String(hashed),
                  sizeChecked: String(sizeChecked),
                })
              : t("admin.instance.backup.verifyFailed", { missing: String(missing), mismatched: String(mismatched) }),
          );
          return;
        }
        if (!result.nextCursor || result.nextCursor === cursor) break;
        cursor = result.nextCursor;
      }
      setError(t("admin.instance.backup.verifyIncomplete"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const drift = !!(
    version?.instanceVersion &&
    version.codeVersion &&
    version.instanceVersion !== version.codeVersion
  );

  return (
    <div className="space-y-4">
      <Card className="p-6 space-y-3">
        <h3 className="text-sm font-semibold">{t("admin.instance.version.title")}</h3>
        <p className="text-xs text-muted-foreground">{t("admin.instance.version.desc")}</p>
        {versionFailed ? (
          <div className="flex flex-wrap items-center gap-2 text-xs text-destructive">
            <span>{t("admin.instance.version.loadFailed")}</span>
            <Button variant="outline" size="sm" onClick={() => setReloadKey((k) => k + 1)} className="gap-1.5 text-xs">
              <RefreshCw className="size-3.5" />
              {t("common.retry")}
            </Button>
          </div>
        ) : null}
        <div className="grid gap-3 sm:grid-cols-3">
          <div>
            <div className="text-xs text-muted-foreground">{t("admin.instance.version.recorded")}</div>
            <div className={drift ? "font-semibold tabular-nums text-amber-600 dark:text-amber-400" : "font-semibold tabular-nums"}>
              {version?.instanceVersion ? (
                <Latin>{version.instanceVersion}</Latin>
              ) : (
                t("admin.instance.version.none")
              )}
            </div>
            <div className="text-[11px] text-muted-foreground"><Latin>{when(version?.recordedAt ?? null)}</Latin></div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">{t("admin.instance.version.code")}</div>
            <div className={drift ? "font-semibold tabular-nums text-amber-600 dark:text-amber-400" : "font-semibold tabular-nums"}>
              {version?.codeVersion ? <Latin>{version.codeVersion}</Latin> : "—"}
            </div>
            {drift ? (
              <div className="text-[11px] font-medium text-amber-600 dark:text-amber-400">
                <Latin>≠</Latin> {t("admin.instance.version.disagree")}
              </div>
            ) : null}
          </div>
          <div>
            <div className="text-xs text-muted-foreground">{t("admin.instance.version.schema")}</div>
            <div className="font-semibold tabular-nums">
              {version?.schemaVersion ? <Latin>{version.schemaVersion}</Latin> : "—"}
            </div>
            <div className="text-[11px] text-muted-foreground">
              {t("admin.instance.version.migrations", { count: String(version?.schemaMigrations ?? 0) })}
            </div>
          </div>
        </div>

        {drift ? (
          <div className="rounded-lg border border-amber-500/50 bg-amber-500/10 p-3">
            <p className="flex items-start gap-2 text-xs font-medium text-amber-700 dark:text-amber-300">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              {t("admin.instance.version.drift")}
            </p>
          </div>
        ) : null}

        {version?.upgrades?.length ? (
          <div className="space-y-1">
            <div className="text-xs font-medium">{t("admin.instance.version.history")}</div>
            {version.upgrades.slice(0, 5).map((row) => (
              <div key={row.id} className="flex flex-wrap gap-2 text-[11px] text-muted-foreground">
                {/* One run, isolated as a unit: an arrow between two versions
                    inside Arabic text otherwise lands between the wrong two. */}
                <Latin className="tabular-nums">
                  {(row.fromVersion ?? "—") + " → " + row.toVersion}
                </Latin>
                <Latin>{when(row.recordedAt)}</Latin>
                {row.actor ? <Latin>{row.actor}</Latin> : null}
              </div>
            ))}
          </div>
        ) : null}
      </Card>

      <Card className="p-6 space-y-3">
        <h3 className="text-sm font-semibold">{t("admin.instance.backup.title")}</h3>
        <p className="text-xs text-muted-foreground">{t("admin.instance.backup.desc")}</p>

        {backup && !backup.binding ? (
          <div className="rounded-lg border border-border bg-muted/40 p-3 text-xs">
            <p className="font-medium">{t("admin.instance.backup.noBinding")}</p>
            {backup.setup ? (
              <div className="mt-2 space-y-1">
                <CodeBlock text={backup.setup.command} />
                <CodeBlock text={backup.setup.config} />
              </div>
            ) : null}
            <p className="mt-2 text-muted-foreground">{t("admin.instance.backup.setupNote")}</p>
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
                disabled={busy !== null || !backup?.runs?.[0]?.complete}
              >
                {busy === "verify" ? <Loader2 className="size-4 animate-spin" /> : <ShieldCheck className="size-4" />}
                <span className="ms-1">{t("admin.instance.backup.verify")}</span>
              </Button>
            </div>
            {backup?.warnings?.length ? (
              <div className="rounded-lg border border-amber-500/50 bg-amber-500/10 p-3 space-y-1">
                {backup.warnings.map((warning) => (
                  <p key={`${warning.code}:${warning.cohort}:${warning.runId ?? ""}`} className="flex items-start gap-2 text-xs font-medium text-amber-700 dark:text-amber-300">
                    <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                    <span>
                      {warning.code === "unknown_cohort_run"
                        ? t("admin.instance.backup.warningUnknownRun", { cohort: warning.cohort })
                        : warning.cohort === "shared"
                          ? t("admin.instance.backup.warningSharedNoRun")
                          : t("admin.instance.backup.warningNoRun", { cohort: warning.cohort })}
                    </span>
                  </p>
                ))}
              </div>
            ) : null}
            {backup?.runs?.length ? (
              <div className="space-y-1">
                {backup.runs.slice(0, 5).map((run) => (
                  <div key={run.runId} className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                    {run.complete ? (
                      <Check className="size-3 text-emerald-600" />
                    ) : (
                      <AlertTriangle className="size-3 text-amber-600" />
                    )}
                    <Latin>{when(run.startedAt)}</Latin>
                    {run.cohort ? <span>{t("admin.instance.backup.runCohort", { cohort: run.cohort })}</span> : null}
                    <span>{t("admin.instance.backup.runLine", { objects: String(run.objects), bytes: bytes(run.bytes) })}</span>
                    {/* The tail, not the head: every run id starts the same way,
                        so the first eight characters identify nothing. */}
                    <Latin className="font-mono" >
                      {run.runId.length > 12 ? "…" + run.runId.slice(-10) : run.runId}
                    </Latin>
                  </div>
                ))}
              </div>
            ) : (
              backupFailed ? (
                <div className="flex flex-wrap items-center gap-2 text-xs text-destructive">
                  <span>{t("admin.instance.backup.loadFailed")}</span>
                  <Button variant="outline" size="sm" onClick={() => setReloadKey((k) => k + 1)} className="gap-1.5 text-xs">
                    <RefreshCw className="size-3.5" />
                    {t("common.retry")}
                  </Button>
                </div>
              ) : (
              <p className="text-xs text-muted-foreground">{t("admin.instance.backup.noRuns")}</p>
              )
            )}
          </>
        )}
        {note ? <p className="text-xs text-emerald-600">{note}</p> : null}
        {error ? <p className="text-xs text-destructive">{error}</p> : null}
      </Card>
    </div>
  );
}
