"use client";

import * as React from "react";
import { m as Motion } from "framer-motion";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { OslerMark } from "@/components/osler/osler-mark";

import { Button } from "@/components/ui/button";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import { MOTION_TRANSITION } from "@/lib/osler/motion";
import { readLocal, writeLocal } from "@/lib/osler/local";
import { startBackgroundPrecaching } from "@/lib/osler/precache";
import { WelcomeStep } from "./welcome-step";
import { TourStep } from "./tour-step";
import { GoalStep } from "./goal-step";
import { LanguageStep } from "./language-step";
import { ThemeStep } from "./theme-step";
import { AiStep } from "./ai-step";
import { SyncStep } from "./sync-step";
import { InstallStep } from "./install-step";
import { PermissionsStep } from "./permissions-step";
import { ConsentStep } from "./consent-step";

// localStorage (not the IndexedDB store) is deliberate: like the cookie-consent
// flag, this is a device-level one-time boolean that the login page must read
// synchronously on first paint so it never flashes the wrong surface. It must
// NOT be account-scoped — logging out and back in must not retrigger onboarding.
const ONBOARDING_KEY = "osler-onboarding-complete";

export function isOnboardingComplete(): boolean {
  // Storage blocked (private mode) reads as complete: never trap the user in
  // the wizard because the flag cannot be written.
  return readLocal(ONBOARDING_KEY) !== null;
}

function markOnboardingComplete(withConsent: boolean) {
  writeLocal(ONBOARDING_KEY, "1");
  if (withConsent) writeLocal("osler_cookie_consent", "1");
}

const STEPS = [WelcomeStep, TourStep, GoalStep, LanguageStep, ThemeStep, AiStep, SyncStep, InstallStep, PermissionsStep, ConsentStep];

export function OnboardingWizard({ onComplete }: { onComplete: () => void }) {
  const { t, rtl } = useI18n();
  const [index, setIndex] = React.useState(0);
  const [dir, setDir] = React.useState(1);
  const total = STEPS.length;
  const isLast = index === total - 1;
  const Step = STEPS[index];
  const stepRef = React.useRef<HTMLDivElement>(null);
  const mountedRef = React.useRef(false);

  // Move focus to the new step on every step change (never on first mount):
  // the Continue/Back/Skip button otherwise keeps focus while the card
  // swaps underneath it, so a screen reader announces nothing new and the
  // next Tab leaves the wizard instead of reaching the step's own controls.
  // The group label carries "Step X of 10"; Tab then walks the step in
  // reading order and lands on Back/Continue last.
  React.useEffect(() => {
    if (!mountedRef.current) {
      mountedRef.current = true;
      return;
    }
    stepRef.current?.focus();
  }, [index]);

  // Precache full site in background while the user steps through onboarding
  React.useEffect(() => {
    void startBackgroundPrecaching();
  }, []);

  // Signal that the first-run wizard is active (consent is handled here,
  // so no separate cookie banner is needed — see the removal in layout.tsx).
  React.useEffect(() => {
    document.documentElement.setAttribute("data-osler-onboarding", "");
    return () => document.documentElement.removeAttribute("data-osler-onboarding");
  }, []);

  const go = React.useCallback(
    (next: number) => {
      if (next === index) return;
      setDir(next > index ? 1 : -1);
      setIndex(next);
      haptic("selection");
    },
    [index],
  );

  const finish = React.useCallback(
    (withConsent: boolean) => {
      markOnboardingComplete(withConsent);
      haptic("success");
      onComplete();
    },
    [onComplete],
  );

  // Directional slide tuned for a form wizard (24px, not the 80px card
  // carousel) — enter-only, composed from the shared motion tokens. An exit
  // animation (AnimatePresence mode="wait") blanked the card between steps.
  const slide = React.useMemo(() => {
    const x = dir * (rtl ? -24 : 24);
    return {
      initial: { opacity: 0, x },
      animate: { opacity: 1, x: 0, transition: MOTION_TRANSITION.normal },
    };
  }, [dir, rtl]);

  return (
    <main className="h-dvh relative overflow-hidden bg-background">
      {/* Ambient primary glow — mirrors the login screen's focal element */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 opacity-60"
        style={{
          background:
            "radial-gradient(60% 50% at 50% 35%, color-mix(in oklch, var(--primary) 14%, transparent), transparent 70%)",
        }}
      />
      {/* min-h-full inside a scrollable h-full frame: centers when short,
          scrolls instead of clipping when a step is taller than the viewport */}
      <div className="h-full overflow-y-auto relative">
        <div className="min-h-full flex items-center justify-center px-4 py-6 sm:p-4 safe-py pt-[max(1.5rem,var(--osler-top-inset,0px))] sm:pt-4">
          <Motion.div
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            transition={MOTION_TRANSITION.slow}
            className="w-full max-w-lg relative"
          >
            <div className="flex items-center justify-between mb-6">
              <div className="flex items-center gap-2.5">
                <OslerMark variant="line" className="size-6 text-primary shrink-0" />
                <span className="text-sm font-semibold">{t("app.name")}</span>
              </div>
              {!isLast && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => go(total - 1)}
                  className="text-muted-foreground hover:text-foreground text-xs"
                >
                  {t("onboarding.skip")}
                </Button>
              )}
            </div>

            <div className="flex items-center gap-3 mb-4">
              <span className="text-2xs text-muted-foreground tabular-nums shrink-0" aria-hidden="true">
                {t("onboarding.progress", { current: index + 1, total })}
              </span>
              {/* One progressbar, not a second group repeating the step
                  group's label: a screen reader met "Step X of 10" twice
                  in a row and never heard it as progress. */}
              <div
                className="flex-1 flex items-center gap-1.5 justify-end"
                role="progressbar"
                aria-label={t("onboarding.progress", { current: index + 1, total })}
                aria-valuemin={1}
                aria-valuemax={total}
                aria-valuenow={index + 1}
              >
                {STEPS.map((_, i) => (
                  <Motion.span
                    key={i}
                    aria-hidden="true"
                    className={cn("h-1.5 rounded-full", i <= index ? "bg-primary" : "bg-muted")}
                    initial={false}
                    animate={{ width: i === index ? 24 : 12 }}
                    transition={MOTION_TRANSITION.quick}
                  />
                ))}
              </div>
            </div>

            <div className="bg-card border border-border rounded-xl p-6 shadow-e1">
              <Motion.div
                key={index}
                ref={stepRef}
                tabIndex={-1}
                role="group"
                aria-label={t("onboarding.progress", { current: index + 1, total })}
                className="outline-none"
                {...slide}
              >
                <Step />
              </Motion.div>
            </div>

            <div className="flex items-center gap-2 mt-4">
              {index > 0 && (
                <Button
                  variant="ghost"
                  size="lg"
                  onClick={() => go(index - 1)}
                  className="gap-1.5 text-muted-foreground hover:text-foreground"
                >
                  <ArrowLeft className={cn("size-4", rtl && "rtl-flip-x")} />
                  {t("onboarding.back")}
                </Button>
              )}
              <Button size="lg" onClick={() => (isLast ? finish(true) : go(index + 1))} className="flex-1 gap-2">
                {isLast ? t("onboarding.consent.agree") : t("onboarding.continue")}
                {!isLast && <ArrowRight className={cn("size-4", rtl && "rtl-flip-x")} />}
              </Button>
            </div>
          </Motion.div>
        </div>
      </div>
    </main>
  );
}
