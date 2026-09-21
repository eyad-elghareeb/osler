"use client";

import * as React from "react";
import { Bug, Copy, Check, Trash2, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import {
  readGalleryTrace,
  clearGalleryTrace,
  subscribeGalleryTrace,
} from "@/lib/osler/gallery-debug";

/**
 * GalleryDebugOverlay — hidden diagnostic surface for the quiz swipe
 * physics. Rendered only when `?qbdebug=1` is present (see
 * isGalleryDebugEnabled). A floating action button opens a panel with the
 * gesture decision trail (one line per down/lock/settle/land/flush…);
 * Copy puts it on the clipboard so a failing repro can be pasted back for
 * diagnosis. Zero presence otherwise — no listeners, no polling.
 */
export function GalleryDebugOverlay() {
  const { t } = useI18n();
  const [open, setOpen] = React.useState(false);
  const [copied, setCopied] = React.useState(false);
  const [, setVersion] = React.useState(0);

  // Refresh while open as new trace lines arrive.
  React.useEffect(() => {
    if (!open) return;
    return subscribeGalleryTrace(() => setVersion((v) => v + 1));
  }, [open ]);

  const lines = open ? readGalleryTrace() : [];
  const baseT = lines.length > 0 ? lines[0].t : 0;

  const handleCopy = React.useCallback(async () => {
    const snap = readGalleryTrace();
    const t0 = snap.length > 0 ? snap[0].t : 0;
    const text = snap.map((l) => `+${l.t - t0}ms [${l.inst}] ${l.msg}`).join("\n");
    try {
      await navigator.clipboard.writeText(text || "(empty trace)");
    } catch {
      // Clipboard API unavailable (permissions) — nothing else to do.
    }
    haptic("success");
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }, []);

  const handleClear = React.useCallback(() => {
    clearGalleryTrace();
    haptic("light");
  }, []);

  return (
    <>
      <button
        onClick={() => {
          haptic("selection");
          setOpen((o) => !o);
        }}
        className={cn(
          "fixed bottom-24 start-3 z-[60] size-10 rounded-full",
          "bg-warning text-warning-foreground shadow-e2",
          "flex items-center justify-center osler-touch-target",
        )}
        title={t("qbank.debug.title")}
        aria-label={t("qbank.debug.title")}
        aria-expanded={open}
      >
        <Bug className="size-4" />
      </button>
      {open && (
        <div
          className="fixed inset-x-3 bottom-36 z-[60] max-h-[46dvh] flex flex-col rounded-xl border border-border bg-card shadow-e4"
          role="log"
          aria-label={t("qbank.debug.title")}
        >
          <div className="flex items-center gap-2 px-3 py-2 border-b border-border shrink-0">
            <span className="text-xs font-semibold flex-1 truncate">{t("qbank.debug.title")}</span>
            <Button variant="ghost" size="iconSm" onClick={handleCopy} title={t("qbank.debug.copy")}>
              {copied ? <Check className="size-4 text-success" /> : <Copy className="size-4" />}
            </Button>
            <Button variant="ghost" size="iconSm" onClick={handleClear} title={t("qbank.debug.clear")}>
              <Trash2 className="size-4" />
            </Button>
            <Button variant="ghost" size="iconSm" onClick={() => setOpen(false)} title={t("qbank.debug.close")}>
              <X className="size-4" />
            </Button>
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto osler-scroll px-3 py-2" dir="ltr">
            {lines.length === 0 ? (
              <p className="text-xs text-muted-foreground py-4 text-center">
                {copied ? t("qbank.debug.copied") : "—"}
              </p>
            ) : (
              <pre className="text-[11px] leading-relaxed font-[var(--font-code)] whitespace-pre-wrap break-words">
                {lines.map((l, i) => (
                  <div key={i}>
                    <span className="text-muted-foreground">+{l.t - baseT}ms </span>
                    <span className="text-primary font-semibold">[{l.inst}] </span>
                    <span className="text-foreground">{l.msg}</span>
                  </div>
                ))}
              </pre>
            )}
          </div>
        </div>
      )}
    </>
  );
}
