"use client";

/**
 * The graphing-calculator surface — host surface of `osler.upsilon`,
 * rendered by the navigation page and the floating widget. It frames
 * NumWorks' official simulator embed in a sandboxed cross-origin
 * iframe. `allow-same-origin` here means the frame keeps ITS OWN
 * (numworks.com) origin — the simulator needs its storage/cookies to
 * run — it can never reach the Osler origin, account or storage
 * (same-origin policy), and no Osler data is sent to it. NumWorks'
 * companion embed.js is deliberately not loaded in the Osler page.
 */

import * as React from "react";
import { Loader2, X } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import { useRestrictedSession } from "@/lib/osler/restricted-session";
import { NUMWORKS_EMBED_URL } from "@plugins/upsilon/src/upsilon";

export function UpsilonSurface({
  autoFocus = false,
  onClose,
}: {
  autoFocus?: boolean;
  onClose?: () => void;
}) {
  const { t } = useI18n();
  const restricted = useRestrictedSession();
  const [state, setState] = React.useState<"loading" | "ready" | "error">("loading");
  const [retrySeq, setRetrySeq] = React.useState(0);

  // A frame that never loads (offline, blocked) is an honest error
  // with a retry, not a spinner forever. Cross-origin load events
  // fire for error pages too, so this is a floor, not proof.
  React.useEffect(() => {
    if (state !== "loading") return;
    const timer = window.setTimeout(
      () => setState((cur) => (cur === "loading" ? "error" : cur)),
      30_000,
    );
    return () => window.clearTimeout(timer);
  }, [state, retrySeq]);

  // Not available in a running timed/exam attempt (it includes
  // Python): the frame never mounts there, page or widget alike.
  if (restricted) return null;

  return (
    <div
      role="application"
      aria-label={t("graphCalc.title")}
      // A calculator is a control surface, not page text: without
      // select-none a mouse/touch drag across the frame paints the
      // whole embed as a text selection (and iOS pops its callout).
      // touch-manipulation keeps taps instant without double-tap zoom.
      className="relative aspect-[368/720] w-full touch-manipulation overflow-hidden rounded-[6%/3%] bg-card shadow-e2 select-none [-webkit-touch-callout:none] [-webkit-user-drag:none]"
    >
      {/* frame-sandbox-exempt: cross-origin official NumWorks embed; allow-same-origin keeps it on numworks.com, CSP frame-src pins that host, SOP bars the Osler origin */}
      <iframe
        key={retrySeq}
        src={NUMWORKS_EMBED_URL}
        title={t("graphCalc.title")}
        width={368}
        height={720}
        sandbox="allow-scripts allow-same-origin allow-popups allow-forms"
        allow=""
        referrerPolicy="strict-origin-when-cross-origin"
        loading="lazy"
        onLoad={() => setState((cur) => (cur === "loading" ? "ready" : cur))}
        autoFocus={autoFocus}
        draggable={false}
        className="absolute inset-0 h-full w-full border-0 select-none [-webkit-touch-callout:none] [-webkit-user-drag:none]"
      />
      {state === "loading" ? (
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 bg-card/80 text-sm text-muted-foreground">
          <Loader2 className="size-6 animate-spin" />
          {t("graphCalc.loading")}
        </div>
      ) : null}
      {state === "error" ? (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-card p-6 text-center">
          <p className="text-base font-semibold">{t("graphCalc.loadFailedTitle")}</p>
          <p className="max-w-xs text-sm leading-relaxed text-muted-foreground">
            {t("graphCalc.loadFailedBody")}
          </p>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              haptic("light");
              setState("loading");
              setRetrySeq((n) => n + 1);
            }}
          >
            {t("graphCalc.retry")}
          </Button>
        </div>
      ) : null}
      {onClose ? (
        <button
          type="button"
          aria-label={t("graphCalc.close")}
          title={t("graphCalc.close")}
          onClick={() => {
            haptic("light");
            onClose();
          }}
          className={cn(
            "osler-touch-halo absolute end-2 top-2 z-10 flex size-9 items-center justify-center",
            "rounded-full border border-border bg-popover/90 text-popover-foreground shadow-e2",
            "backdrop-blur-md transition-colors hover:bg-popover",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60",
          )}
        >
          <X className="size-4" />
        </button>
      ) : null}
    </div>
  );
}
