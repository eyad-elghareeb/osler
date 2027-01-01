"use client";

/**
 * The graphing-calculator body — host surface of `osler.upsilon`,
 * rendered by the navigation page and the floating widget. The
 * student-supplied simulator package runs in an opaque-origin
 * sandboxed frame (allow-scripts only: no same-origin, no forms, no
 * navigation, and a CSP with no connections), so its code can never
 * reach the Osler account, storage or network. Osler chrome is just
 * the close pill and the loading / no-package states around it.
 */

import * as React from "react";
import { Loader2, X } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import { useOslerRouter } from "@/lib/osler/navigation";
import { ACCOUNT_SCOPE_EVENT } from "@plugins/_host/api";
import {
  buildSimulatorDocument, loadSimulatorPackage,
  type SimulatorPackage, type UpsilonSettings,
} from "@plugins/upsilon/src/upsilon";

type SurfaceState = "loading" | "none" | "starting" | "ready" | "error";

export function UpsilonSurface({
  settings,
  autoFocus = false,
  onClose,
}: {
  settings: UpsilonSettings;
  autoFocus?: boolean;
  onClose?: () => void;
}) {
  const { t } = useI18n();
  const { navigate } = useOslerRouter();
  const [pkg, setPkg] = React.useState<SimulatorPackage | null>(null);
  const [state, setState] = React.useState<SurfaceState>("loading");
  const [retrySeq, setRetrySeq] = React.useState(0);
  const frameRef = React.useRef<HTMLIFrameElement>(null);
  const loadsRef = React.useRef(0);
  const settingsRef = React.useRef(settings);
  settingsRef.current = settings;

  // Account switch: drop the previous student's package and re-read
  // (the stored copy is account-bound, so another account gets none).
  React.useEffect(() => {
    const onAccountScope = () => {
      setPkg(null);
      setRetrySeq((n) => n + 1);
    };
    window.addEventListener(ACCOUNT_SCOPE_EVENT, onAccountScope);
    return () => window.removeEventListener(ACCOUNT_SCOPE_EVENT, onAccountScope);
  }, []);

  React.useEffect(() => {
    let alive = true;
    setState("loading");
    void loadSimulatorPackage().then((loaded) => {
      if (!alive) return;
      setPkg(loaded);
      setState(loaded ? "starting" : "none");
    });
    return () => {
      alive = false;
    };
  }, [retrySeq]);

  // srcDoc, not a blob: URL — Safari on iPad never runs a sandboxed
  // blob: frame (it sat on "Starting…" forever), while srcDoc with
  // the same sandbox attribute runs and stays opaque-origin.
  const documentHtml = React.useMemo(
    () => (pkg ? buildSimulatorDocument(pkg, settings.language) : null),
    [pkg, settings.language],
  );
  React.useEffect(() => {
    if (!documentHtml) return;
    setState("starting");
    loadsRef.current = 0;
  }, [documentHtml]);

  React.useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      // Only this exact frame may report ready / key presses.
      if (!frameRef.current || event.source !== frameRef.current.contentWindow) return;
      const type = (event.data as { type?: unknown } | null)?.type;
      if (type === "osler-upsilon-ready" || type === "osler-upsilon-started") {
        // "started" means the simulator script is running; the canvas
        // paints before idle, so never keep the spinner over a live
        // calculator if the idle callback is missed (Safari).
        if (type === "osler-upsilon-started") {
          window.setTimeout(
            () => setState((cur) => (cur === "starting" ? "ready" : cur)),
            4000,
          );
        } else {
          setState((cur) => (cur === "starting" ? "ready" : cur));
        }
      } else if (type === "osler-upsilon-key") {
        if (settingsRef.current.haptic) haptic("light");
      } else if (type === "osler-upsilon-error") {
        setState((cur) => (cur === "starting" ? "error" : cur));
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  // A package that never reports ready is an error, not a spinner
  // forever; the student can retry or replace it in settings.
  React.useEffect(() => {
    if (state !== "starting") return;
    const timer = window.setTimeout(() => {
      setState((cur) => (cur === "starting" ? "error" : cur));
    }, 30_000);
    return () => window.clearTimeout(timer);
  }, [state, documentHtml]);

  return (
    <div
      role="application"
      aria-label={t("graphCalc.title")}
      className="relative aspect-[1160/2221] w-full overflow-hidden rounded-[6%/3%] bg-card shadow-e2"
    >
      {documentHtml ? (
        <>
        {/* frame-sandbox-exempt: student-supplied simulator runs stricter than authored frames - allow-scripts only, opaque origin, no popups/forms/modals */}
        <iframe
          ref={frameRef}
          key={pkg?.storedAt}
          srcDoc={documentHtml}
          title={t("graphCalc.title")}
          sandbox="allow-scripts"
          allow=""
          referrerPolicy="no-referrer"
          onLoad={() => {
            // Sandbox/CSP cannot stop the frame navigating itself;
            // a second load is not our document — tear it down.
            loadsRef.current += 1;
            if (loadsRef.current > 1) {
              setPkg(null);
              setState("error");
            }
          }}
          autoFocus={autoFocus}
          className="absolute inset-0 h-full w-full border-0"
        />
        </>
      ) : null}
      {state === "loading" || state === "starting" ? (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-card/80 text-sm text-muted-foreground">
          <Loader2 className="size-6 animate-spin" />
          {t("graphCalc.loading")}
        </div>
      ) : null}
      {state === "none" || state === "error" ? (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-card p-6 text-center">
          <p className="text-base font-semibold">
            {t(state === "error" ? "graphCalc.loadFailedTitle" : "graphCalc.noPackageTitle")}
          </p>
          <p className="max-w-xs text-sm leading-relaxed text-muted-foreground">
            {t(state === "error" ? "graphCalc.loadFailedBody" : "graphCalc.noPackageBody")}
          </p>
          <div className="flex flex-wrap justify-center gap-2">
            <Button
              size="sm"
              onClick={() => {
                haptic("light");
                navigate("settings", { section: "plugins" });
              }}
            >
              {t("graphCalc.openSettings")}
            </Button>
            {state === "error" ? (
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  haptic("light");
                  setRetrySeq((n) => n + 1);
                }}
              >
                {t("graphCalc.retry")}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
      {onClose ? (
        <button
          type="button"
          aria-label={t("graphCalc.close")}
          title={t("graphCalc.close")}
          onClick={() => {
            if (settings.haptic) haptic("light");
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
