"use client";

import * as React from "react";
import { m as Motion, AnimatePresence } from "framer-motion";
import { Download, Share, X, MoreVertical } from "lucide-react";
import { cn } from "@/lib/utils";
import { Checkbox } from "@/components/ui/checkbox";
import { settings } from "@/lib/osler/storage";
import { useI18n } from "@/components/osler/i18n-provider";
import { MOTION_TRANSITION } from "@/lib/osler/motion";
import { splitOnPlaceholder } from "@/lib/osler/i18n/placeholder-split";

type BeforeInstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
};

function isIos() {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;
  const iosDevice =
    /iP(hone|ad|od)/.test(ua) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  return iosDevice && !("MSStream" in window);
}

/**
 * Render a hint with the icon dropped into its `{icon}` slot.
 *
 * The slot is part of the translation: Arabic places the icon-bearing phrase
 * where its own grammar wants it. The previous code stripped the token with
 * `.replace("{icon}", "")` and then appended the icon plus the phrase again at
 * the end of the sentence, which rendered the tail twice in both languages
 * ("... then Add to Home Screen." followed by another "Add to Home Screen.").
 * If a translation ever loses the token, the plain text still renders instead
 * of a literal "{icon}" or a dropped sentence.
 */
function HintWithIcon({ text, icon }: { text: string; icon: React.ReactNode }) {
  const parts = splitOnPlaceholder(text, "{icon}");
  if (!parts) return <>{text}</>;
  return (
    <>
      {parts.before}
      {icon}
      {parts.after}
    </>
  );
}

/**
 * Module-level dismiss-flag cache. The button remounts with its host bar on
 * every view change — without this each remount re-read the IndexedDB flag
 * and replayed the placeholder→button pop. First paint ever still reads
 * async; every mount after that renders the final state immediately.
 */
let cachedDismiss: boolean | null = null;

export function PwaInstallButton({ className }: { className?: string }) {
  const [deferred, setDeferred] = React.useState<BeforeInstallPromptEvent | null>(null);
  const [installed, setInstalled] = React.useState(false);
  const [hint, setHint] = React.useState(false);

  React.useEffect(() => {
    const onPrompt = (e: Event) => {
      e.preventDefault();
      setDeferred(e as BeforeInstallPromptEvent);
    };
    const onInstalled = () => {
      setInstalled(true);
      setDeferred(null);
    };
    window.addEventListener("beforeinstallprompt", onPrompt);
    window.addEventListener("appinstalled", onInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", onPrompt);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);

  const { t } = useI18n();
  const [dismissed, setDismissed] = React.useState(() => cachedDismiss ?? false);
  const [checkingDismiss, setCheckingDismiss] = React.useState(() => cachedDismiss === null);

  React.useEffect(() => {
    if (cachedDismiss !== null) return;
    settings.getBool("dismiss-pwa-hint").then((val) => {
      cachedDismiss = val;
      setDismissed(val);
      setCheckingDismiss(false);
    });
  }, []);

  const setDismissedCached = React.useCallback((next: boolean) => {
    cachedDismiss = next;
    setDismissed(next);
  }, []);

  if (installed) return null;
  if (
    typeof window !== "undefined" &&
    window.matchMedia("(display-mode: standalone)").matches
  ) {
    return null;
  }

  // PWA install requires a secure context (HTTPS or localhost). Over a plain
  // LAN IP the browser will never offer install — tell the user clearly.
  const isSecure =
    typeof window === "undefined" ||
    window.isSecureContext ||
    window.location.hostname === "localhost" ||
    window.location.hostname === "127.0.0.1";

  const canPrompt = Boolean(deferred);
  const showIos = isIos() && !canPrompt;

  const handleInstall = async () => {
    if (!deferred) return;
    await deferred.prompt();
    const choice = await deferred.userChoice;
    if (choice.outcome === "accepted") setInstalled(true);
    setDeferred(null);
  };

  const iconBtn = (label: string, onClick?: () => void, icon?: React.ReactNode) => (
    <button
      onClick={onClick}
      aria-label={label}
      title={t("pwa.installOsler")}
      className="size-9 rounded-md hover:bg-muted/60 transition-colors flex items-center justify-center shrink-0"
    >
      {icon ?? <Download className="size-4" />}
    </button>
  );

  // Hold layout space while the IndexedDB dismiss-flag check resolves so
  // the header doesn't shift a frame after paint.
  if (checkingDismiss) return <span className="size-9 shrink-0" aria-hidden />;

  if (dismissed) return null;

  if (canPrompt) {
    return (
      <button
        onClick={handleInstall}
        aria-label={t("pwa.installApp")}
        title={t("pwa.installOsler")}
        className={cn(
          "size-9 rounded-md hover:bg-muted/60 transition-colors flex items-center justify-center shrink-0",
          className
        )}
      >
        <Download className="size-4" />
      </button>
    );
  }

  // No native prompt captured (Android without active SW, or iOS). Show a
  // discoverable button that guides the user to install from the browser.
  return (
    <div className={cn("relative shrink-0", className)}>
      {iconBtn(t("pwa.installApp"), () => setHint((s) => !s), <Download className="size-4" />)}
      <AnimatePresence>
        {hint && (
          <Motion.div
            initial={{ opacity: 0, y: 6, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 6, scale: 0.96 }}
            transition={MOTION_TRANSITION.quick}
            className="absolute end-0 top-11 z-50 w-64 rounded-lg border border-border bg-popover p-3 text-xs shadow-e3"
          >
            <div className="mb-2 flex items-center justify-between">
              <span className="font-medium">{t("pwa.installOsler")}</span>
              <button
                onClick={() => setHint(false)}
                className="text-muted-foreground hover:text-foreground"
                aria-label={t("common.close")}
              >
                <X className="size-3.5" />
              </button>
            </div>
            {showIos ? (
              <p className="text-muted-foreground leading-relaxed">
                <HintWithIcon
                  text={t("pwa.iosHint")}
                  icon={<Share className="size-3.5 inline-block align-text-bottom mx-0.5" />}
                />
              </p>
            ) : !isSecure ? (
              <p className="text-muted-foreground leading-relaxed">
                {t("pwa.notSecure", {
                  url: typeof window !== "undefined" ? `http://${window.location.host}` : "",
                })}
              </p>
            ) : (
              <p className="text-muted-foreground leading-relaxed">
                <HintWithIcon
                  text={t("pwa.browserHint")}
                  icon={<MoreVertical className="size-3.5 inline-block align-text-bottom mx-0.5" />}
                />
              </p>
            )}
            <label className="mt-3 flex items-center gap-1.5 cursor-pointer border-t border-border pt-2">
              <Checkbox aria-label={t("pwa.dontShowAgain")}
                className="size-4"
                checked={dismissed}
                onCheckedChange={(next) => {
                  const nextBool = next === true;
                  setDismissedCached(nextBool);
                  setHint(false);
                  if (nextBool) settings.set("dismiss-pwa-hint", "true");
                  else settings.set("dismiss-pwa-hint", "false");
                }}
              />
              <span className="text-muted-foreground">{t("pwa.dontShowAgain")}</span>
            </label>
          </Motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
