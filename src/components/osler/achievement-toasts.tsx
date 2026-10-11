"use client";

import * as React from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  Award,
  BookOpen,
  Calendar,
  CheckCircle2,
  Flame,
  Medal,
  NotebookPen,
  ShieldCheck,
  Star,
  Target,
  TrendingUp,
  Trophy,
  X,
  Zap,
} from "lucide-react";
import {
  achievements as achievementsStore,
  flashcardReview,
  notes as notesStore,
  sessions,
  storage,
  streak,
} from "@/lib/osler/storage";
import {
  evaluateAchievements,
  getAchievement,
  type AchievementDef,
  type AchievementIconKey,
  type AchievementStats,
} from "@/lib/osler/achievements";
import { useI18n } from "./i18n-provider";
import { useOslerRouter } from "@/lib/osler/navigation";
import { haptic } from "@/lib/osler/native";
import { MOTION_SPRING } from "@/lib/osler/motion";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const TOAST_ICONS: Record<
  AchievementIconKey,
  React.ComponentType<{ className?: string }>
> = {
  target: Target,
  award: Award,
  zap: Zap,
  calendar: Calendar,
  trending: TrendingUp,
  flame: Flame,
  star: Star,
  shield: ShieldCheck,
  medal: Medal,
  session: CheckCircle2,
  flashcard: BookOpen,
  notes: NotebookPen,
};

/** Visible lifetime of one celebration before the queue advances. */
const TOAST_LIFETIME_MS = 4500;

/** Same derivation the profile view uses, so unlocks fire wherever study happens. */
function collectStats(): AchievementStats {
  const progress = storage.allProgress();
  const attempted = progress.reduce((a, b) => a + b.attempted, 0);
  const correct = progress.reduce((a, b) => a + b.correct, 0);
  return {
    attempted,
    correct,
    accuracy: attempted ? Math.round((correct / attempted) * 100) : 0,
    packsStarted: progress.length,
    sessionsCompleted: sessions.list().filter((s) => !!s.completedAt).length,
    flashcardsReviewed: Object.values(flashcardReview.getAll()).reduce(
      (sum, r) => sum + (r.reviewCount ?? 0),
      0,
    ),
    notesCount: notesStore.countLive(),
    currentStreak: streak.compute().current,
  };
}

/**
 * Global achievement watcher + celebration toasts. Mounted once in the app
 * shell so an unlock earned in any hub (quiz, flashcards, streak restore…)
 * celebrates immediately instead of waiting for a profile visit.
 *
 * Detection is store-driven: every storage event re-evaluates the registry
 * and persists new unlocks (idempotent), then diffs the persisted set
 * against the ids already announced this mount. The seed is taken at render
 * time — before child-view effects can unlock — and the mount effect
 * reconciles again, so a cold load straight onto /profile still toasts.
 */
export function AchievementToasts() {
  const { t } = useI18n();
  const { navigate } = useOslerRouter();
  const [queue, setQueue] = React.useState<AchievementDef[]>([]);
  const [paused, setPaused] = React.useState(false);
  const knownRef = React.useRef<Set<string> | null>(null);
  if (knownRef.current === null) {
    try {
      knownRef.current = new Set(Object.keys(achievementsStore.getAll()));
    } catch {
      knownRef.current = new Set();
    }
  }

  const reconcile = React.useCallback(() => {
    try {
      for (const id of evaluateAchievements(collectStats())) {
        achievementsStore.unlock(id);
      }
    } catch {
      // Stores may be unavailable (private mode) — unlocking retries on the next event.
    }
    let all: Record<string, { id: string }>;
    try {
      all = achievementsStore.getAll();
    } catch {
      return;
    }
    const known = knownRef.current ?? new Set<string>();
    knownRef.current = known;
    const fresh = Object.keys(all).filter((id) => !known.has(id));
    if (fresh.length === 0) return;
    const defs = fresh
      .map((id) => {
        known.add(id);
        return getAchievement(id);
      })
      .filter((d): d is AchievementDef => !!d);
    if (defs.length > 0) setQueue((q) => [...q, ...defs]);
  }, []);

  React.useEffect(() => {
    reconcile();
    const unsubscribers = [
      storage.subscribe(reconcile),
      achievementsStore.subscribe(reconcile),
      sessions.subscribe(reconcile),
      flashcardReview.subscribe(reconcile),
      notesStore.subscribe(reconcile),
      storage.onHydrated(reconcile),
    ];
    const onFocus = () => reconcile();
    const onVisible = () => {
      if (document.visibilityState === "visible") reconcile();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      for (const unsub of unsubscribers) unsub();
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [reconcile]);

  const current = queue[0] ?? null;
  const remaining = queue.length - 1;

  // One success haptic per celebration, fired when it takes the stage.
  React.useEffect(() => {
    if (current) haptic("success");
  }, [current]);

  // Auto-advance, paused while the pointer rests on the toast.
  React.useEffect(() => {
    if (!current || paused) return;
    const timer = window.setTimeout(() => {
      setQueue((q) => q.slice(1));
    }, TOAST_LIFETIME_MS);
    return () => window.clearTimeout(timer);
  }, [current, paused]);

  const dismissCurrent = React.useCallback(() => {
    haptic("light");
    setQueue((q) => q.slice(1));
  }, []);

  const viewAchievements = React.useCallback(() => {
    haptic("light");
    setQueue((q) => q.slice(1));
    navigate("profile");
  }, [navigate]);

  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed inset-x-0 bottom-24 z-50 flex justify-center px-4 sm:bottom-8"
    >
      <AnimatePresence>
        {current && (
          <motion.div
            key={current.id}
            role="status"
            initial={{ opacity: 0, y: 24, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 12, scale: 0.98 }}
            transition={MOTION_SPRING.snappy}
            drag="y"
            dragConstraints={{ top: 0, bottom: 0 }}
            dragElastic={0.5}
            onDragEnd={(_, info) => {
              if (info.offset.y > 60 || info.velocity.y > 500) dismissCurrent();
            }}
            onHoverStart={() => setPaused(true)}
            onHoverEnd={() => setPaused(false)}
            onFocus={() => setPaused(true)}
            onBlur={() => setPaused(false)}
            className={cn(
              "pointer-events-auto w-[min(380px,100%)]",
              "rounded-xl border border-border bg-card/80 backdrop-blur-md",
              "shadow-e3 p-4 safe-pb",
            )}
          >
            <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              <Trophy className="size-3.5 text-warning" />
              <span className="flex-1">{t("profile.ach.toastTitle")}</span>
              {remaining > 0 && (
                <span className="tabular-nums normal-case tracking-normal">
                  {t("profile.ach.toastMore", { n: remaining })}
                </span>
              )}
              <Button
                variant="ghost"
                size="iconSm"
                onClick={dismissCurrent}
                aria-label={t("notif.dismiss")}
                title={t("notif.dismiss")}
                className="text-muted-foreground"
              >
                <X className="size-3.5" />
              </Button>
            </div>
            <div className="mt-2 flex items-center gap-3">
              <motion.span
                initial={{ scale: 0.6 }}
                animate={{ scale: 1 }}
                transition={MOTION_SPRING.pop}
                className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-primary-soft text-primary"
              >
                {React.createElement(TOAST_ICONS[current.icon], { className: "size-5" })}
              </motion.span>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold">{t(current.titleKey)}</p>
                <p className="truncate text-xs text-muted-foreground">{t(current.descKey)}</p>
              </div>
              <Button size="sm" onClick={viewAchievements}>
                {t("profile.ach.toastView")}
              </Button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
