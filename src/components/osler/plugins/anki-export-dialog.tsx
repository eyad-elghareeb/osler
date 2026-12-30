"use client";

import * as React from "react";
import { Download, Loader2, MonitorSmartphone, RefreshCw } from "lucide-react";

import { useI18n } from "@/components/osler/i18n-provider";
import { dateLocale } from "@/lib/osler/i18n";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import {
  completeAnkiExport,
  downloadAnkiApkg,
  exportNotesToAnkiConnect,
  fetchAnkiMedia,
  findExistingNotes,
  installPlugin,
  previewAnkiExport,
  previewPlugin,
  readAnkiLink,
  reserveAnkiExport,
  testAnkiConnect,
  writeAnkiLink,
  type AnkiPreview,
  type AnkiRef,
} from "@/lib/osler/plugins";

export function AnkiExportDialog({
  open,
  onOpenChange,
  refs,
  verifyTracker = false,
  resolution,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  refs: AnkiRef[];
  verifyTracker?: boolean;
  resolution?: "override" | "accumulate";
}) {
  const { t, lang } = useI18n();
  const { toast } = useToast();
  const [preview, setPreview] = React.useState<AnkiPreview | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [errorCode, setErrorCode] = React.useState<string | null>(null);
  const [installing, setInstalling] = React.useState(false);
  const [doneMessage, setDoneMessage] = React.useState<string | null>(null);
  const [desktopDecks, setDesktopDecks] = React.useState<string[] | null>(null);
  const [existingIdentities, setExistingIdentities] = React.useState<string[]>([]);
  const [deckMode, setDeckMode] = React.useState<"structure" | "single">("structure");
  const [deckName, setDeckName] = React.useState("");
  const [policy, setPolicy] = React.useState<"update" | "copy" | "skip">("update");
  const [progress, setProgress] = React.useState<{ done: number; total: number } | null>(null);
  const [failedCount, setFailedCount] = React.useState(0);

  // Callers may build the refs array inline (the quiz does), so its identity
  // changes on every parent render — a session timer alone would restart
  // the preview forever and detach the install/download buttons mid-click.
  // Key the load on the refs' contents, not the array object.
  const refsKey = JSON.stringify(refs);
  const load = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    setErrorCode(null);
    setDoneMessage(null);
    setFailedCount(0);
    let next: AnkiPreview | null = null;
    try {
      next = await previewAnkiExport({ refs: JSON.parse(refsKey) as AnkiRef[], verifyTracker, resolution });
      setPreview(next);
      const link = readAnkiLink();
      setDeckName(link.lastDeck || next.decks[0] || "Osler");
    } catch (err: any) {
      setPreview(null);
      setErrorCode(typeof err?.code === "string" ? err.code : null);
      setError(err?.code === "anki_not_enabled" ? t("anki.notEnabled") : (err?.message || t("plugins.failed")));
    } finally {
      // The .apkg button is usable as soon as the preview lands. Probing
      // AnkiConnect is optional desktop decoration (deck names / existing
      // count) and must never hold the dialog in its loading state while
      // a closed Anki Desktop times out.
      setLoading(false);
    }
    if (next && readAnkiLink().desktopVerifiedAt) {
      try {
        const tested = await testAnkiConnect();
        setDesktopDecks(tested.decks);
        const existing = await findExistingNotes(next.notesMeta);
        setExistingIdentities(
          [...existing.entries()].filter(([, notes]) => notes.length > 0).map(([identity]) => identity),
        );
      } catch {
        setDesktopDecks(null);
        setExistingIdentities([]);
      }
    } else {
      setDesktopDecks(null);
      setExistingIdentities([]);
    }
  }, [refsKey, verifyTracker, resolution, t]);

  const installAndEnable = async () => {
    if (installing) return;
    haptic("light");
    setInstalling(true);
    setError(null);
    setErrorCode(null);
    try {
      const entry = await previewPlugin("official", "osler.anki");
      await installPlugin("official", entry);
      writeAnkiLink({ ...readAnkiLink(), enabled: true, mobileEnabled: true });
      await load();
    } catch (err: any) {
      setError(err?.message || t("plugins.failed"));
      haptic("error");
    } finally {
      setInstalling(false);
    }
  };

  React.useEffect(() => {
    if (open) void load();
  }, [open, load]);

  const rememberDeck = () => {
    if (deckMode === "single" && deckName.trim()) {
      writeAnkiLink({ ...readAnkiLink(), lastDeck: deckName.trim() });
    }
  };

  const runDesktop = async () => {
    if (!preview || busy) return;
    haptic("light");
    setBusy(true);
    setError(null);
    setErrorCode(null);
    setDoneMessage(null);
    setFailedCount(0);
    rememberDeck();
    let failed = 0;
    let done = 0;
    try {
      // Preflight before reserving: quota is claimed at reserve, so a
      // closed Anki Desktop must fail here, not after delivery counting.
      const tested = await testAnkiConnect().catch(() => {
        throw new Error(t("anki.connectionFailed"));
      });
      setDesktopDecks(tested.decks);
      writeAnkiLink({ ...readAnkiLink(), enabled: true, desktopVerifiedAt: Date.now() });
      for (const batch of preview.batches) {
        const reservation = await reserveAnkiExport({
          refs: batch.refs,
          verifyTracker,
          resolution,
          existingPolicy: policy,
          existingIdentities: policy === "copy" ? [] : existingIdentities,
        });
        const outcomes = await exportNotesToAnkiConnect({
          notes: reservation.notes,
          models: reservation.models,
          deckForNote: (note) => (deckMode === "single" ? deckName.trim() : note.defaultDeck),
          policy,
          fetchMedia: (filename) => fetchAnkiMedia(reservation.reservationId, filename),
          onProgress: (batchDone) => setProgress({ done: done + batchDone, total: preview.count }),
        });
        const batchFailed = outcomes.filter((o) => o.outcome === "failed").length;
        failed += batchFailed;
        done += reservation.notes.length;
        await completeAnkiExport(reservation.reservationId, outcomes, batchFailed === 0);
      }
      setFailedCount(failed);
      if (failed > 0) {
        setError(t("anki.partial"));
        haptic("warning");
      } else {
        setDoneMessage(t("anki.doneDesktop"));
        haptic("success");
        toast({ title: t("anki.doneDesktop") });
      }
    } catch (err: any) {
      setError(err?.message || t("anki.connectionFailed"));
      haptic("error");
    } finally {
      setBusy(false);
      setProgress(null);
    }
  };

  const runApkg = async () => {
    if (!preview || busy) return;
    haptic("light");
    setBusy(true);
    setError(null);
    setErrorCode(null);
    setDoneMessage(null);
    rememberDeck();
    try {
      let index = 0;
      for (const batch of preview.batches) {
        index += 1;
        const reservation = await reserveAnkiExport({
          refs: batch.refs,
          verifyTracker,
          resolution,
          existingPolicy: policy,
        });
        const blob = await downloadAnkiApkg(
          reservation.reservationId,
          deckMode,
          deckMode === "single" ? deckName.trim() : undefined,
        );
        if (!blob.size) throw new Error(t("plugins.failed"));
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = preview.batches.length > 1 ? `osler-anki-${index}.apkg` : "osler-anki.apkg";
        anchor.rel = "noopener";
        // Append before clicking: a detached anchor is ignored by some
        // mobile browsers, which read as "no download happened".
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
        setProgress({ done: index, total: preview.batches.length });
      }
      setDoneMessage(t("anki.doneApkg"));
      haptic("success");
      toast({ title: t("anki.doneApkg") });
    } catch (err: any) {
      setError(err?.message || t("plugins.failed"));
      haptic("error");
    } finally {
      setBusy(false);
      setProgress(null);
    }
  };

  const choiceButton = (active: boolean) => cn(
    "min-h-11 rounded-lg border px-3 py-2 text-sm text-start transition-colors",
    active ? "border-primary bg-primary-soft text-foreground" : "border-border bg-card text-muted-foreground hover:border-primary/40",
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("anki.exportTitle")}</DialogTitle>
          <DialogDescription>{t("anki.apkgNoConnect")} {t("anki.syncReminder")}</DialogDescription>
        </DialogHeader>

        {loading ? (
          <div className="flex items-center justify-center py-10">
            <Loader2 className="size-6 animate-spin text-muted-foreground" />
          </div>
        ) : (
          <div className="space-y-4">
            {preview ? (
              <div className="rounded-xl border border-border bg-card p-4 text-sm">
                <div className="font-semibold">
                  {t("anki.previewCount", { count: preview.count, free: preview.freeCount, paid: preview.paidCount })}
                </div>
                <div className="mt-1 text-muted-foreground">
                  {t("anki.limits", {
                    free: preview.usage.freeRemaining,
                    paid: preview.usage.paidRemaining,
                    reset: new Date(preview.usage.resetAt).toLocaleString(dateLocale(lang)),
                  })}
                </div>
                {preview.excluded.length > 0 ? (
                  <div className="mt-1 text-warning">{t("anki.excluded", { count: preview.excluded.length })}</div>
                ) : null}
                {preview.batches.length > 1 ? (
                  <div className="mt-1 text-muted-foreground">{t("anki.batches", { count: preview.batches.length })}</div>
                ) : null}
                {existingIdentities.length > 0 ? (
                  <div className="mt-1 text-muted-foreground">{t("anki.existingFound", { count: existingIdentities.length })}</div>
                ) : null}
                {preview.refusal ? <div className="mt-2 text-destructive">{preview.refusal}</div> : null}
              </div>
            ) : null}

            <div className="space-y-2">
              <div className="text-sm font-semibold">{t("anki.chooseDeck")}</div>
              <div className="grid grid-cols-2 gap-2">
                <button type="button" className={choiceButton(deckMode === "structure")} onClick={() => { haptic("selection"); setDeckMode("structure"); }}>
                  {t("anki.deckStructure")}
                </button>
                <button type="button" className={choiceButton(deckMode === "single")} onClick={() => { haptic("selection"); setDeckMode("single"); }}>
                  {t("anki.deckSingle")}
                </button>
              </div>
              {deckMode === "structure" && preview?.decks.length ? (
                <div className="text-xs text-muted-foreground">{preview.decks.slice(0, 3).join(" · ")}</div>
              ) : null}
              {deckMode === "single" ? (
                <>
                  <Input
                    value={deckName}
                    onChange={(event) => setDeckName(event.target.value)}
                    placeholder={t("anki.deckName")}
                    aria-label={t("anki.deckName")}
                    list="osler-anki-decks"
                  />
                  <datalist id="osler-anki-decks">
                    {(desktopDecks ?? []).map((deck) => <option key={deck} value={deck} />)}
                  </datalist>
                </>
              ) : null}
            </div>

            <div className="space-y-2">
              <div className="text-sm font-semibold">{t("anki.existing")}</div>
              <div className="grid grid-cols-3 gap-2">
                {(["update", "copy", "skip"] as const).map((value) => (
                  <button
                    key={value}
                    type="button"
                    className={choiceButton(policy === value)}
                    onClick={() => { haptic("selection"); setPolicy(value); }}
                  >
                    {t(value === "update" ? "anki.existingUpdate" : value === "copy" ? "anki.existingCopy" : "anki.existingSkip")}
                  </button>
                ))}
              </div>
            </div>

            {progress ? (
              <div className="text-sm text-muted-foreground">
                {t("anki.exporting", { done: progress.done, total: progress.total })}
              </div>
            ) : null}
            {error ? <div className="rounded-lg bg-destructive-soft p-3 text-sm text-destructive">{error}</div> : null}
            {doneMessage ? <div className="rounded-lg bg-success-soft p-3 text-sm text-success">{doneMessage}</div> : null}
          </div>
        )}

        <DialogFooter className="flex-col gap-2 sm:flex-col sm:items-stretch">
          {errorCode === "anki_not_enabled" ? (
            <Button onClick={() => void installAndEnable()} disabled={installing || loading} loading={installing}>
              <Download className="size-4" />
              {t("anki.installEnable")}
            </Button>
          ) : null}
          {/* .apkg first and always present: it needs no AnkiConnect, no
              Anki Desktop and no prior connection test. */}
          <Button
            onClick={() => void runApkg()}
            disabled={busy || installing || loading || !preview?.count || !!preview.refusal || (deckMode === "single" && !deckName.trim())}
            loading={busy}
          >
            <Download className="size-4" />
            {t("anki.downloadApkg")}
          </Button>
          <Button
            variant="outline"
            onClick={() => void runDesktop()}
            disabled={busy || installing || loading || !preview?.count || !!preview.refusal || (deckMode === "single" && !deckName.trim())}
          >
            <MonitorSmartphone className="size-4" />
            {failedCount > 0 ? t("anki.retryFailed") : t("anki.sendDesktop")}
          </Button>
          {error && errorCode !== "anki_not_enabled" ? (
            <Button variant="ghost" onClick={() => void load()} disabled={busy || loading}>
              <RefreshCw className="size-4" />
              {t("anki.tryAgain")}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
