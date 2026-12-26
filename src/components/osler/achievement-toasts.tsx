"use client";

import * as React from "react";
import { Trophy } from "lucide-react";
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
  type AchievementRecord,
  type AchievementStats,
} from "@/lib/osler/achievements";
import { useI18n } from "./i18n-provider";
import { useOslerRouter } from "@/lib/osler/navigation";
import { haptic } from "@/lib/osler/native";
import { toast } from "@/hooks/use-toast";
import { ToastAction } from "@/components/ui/toast";

/**
 * Matches the Radix provider default behind `<Toaster />` (no explicit
 * duration is set there). The queue advances on the same cadence the toast
 * auto-dismisses with, so celebrations play back to back with standard
 * swipe / close-button / timeout behaviour.
 */
const TOAST_ADVANCE_MS = 5000;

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
 * Headless global achievement watcher. Mounted once in the app shell so an
 * unlock earned in any hub (quiz, flashcards, streak restore…) celebrates
 * immediately instead of waiting for a profile visit.
 *
 * Celebrations go through the standard toast system — same viewport, timing,
 * swipe-to-dismiss and close button as every other toast. Unlocks queue up
 * behind the single toast slot and play in order; clicking anywhere on an
 * achievement toast clears the whole queue (one click dismisses all).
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
  const knownRef = React.useRef<Set<string> | null>(null);
  if (knownRef.current === null) {
    try {
      knownRef.current = new Set(Object.keys(achievementsStore.getAll()));
    } catch {
      knownRef.current = new Set();
    }
  }
  // Mutable pump state lives in refs: `toast()` is imperative, so no render
  // needs to track the queue — and late subscribers never miss an unlock.
  const pendingRef = React.useRef<AchievementDef[]>([]);
  const showingRef = React.useRef(false);
  // Unlock records carry their unlock time, but the store hydrates from
  // IndexedDB asynchronously — at first render it reads empty, so the seed
  // above cannot tell old unlocks from new ones. Only ids stamped at or
  // after this page load count as celebrations; anything older was already
  // announced in a previous session (or is visible in the profile).
  const sessionStartRef = React.useRef<number>(0);
  if (sessionStartRef.current === 0) sessionStartRef.current = Date.now();
  const helpersRef = React.useRef({ t, navigate });
  helpersRef.current = { t, navigate };

  const showNext = React.useCallback(() => {
    const next = pendingRef.current.shift();
    if (!next) {
      showingRef.current = false;
      return;
    }
    showingRef.current = true;
    const { t: tt, navigate: go } = helpersRef.current;
    haptic("success");
    const remaining = pendingRef.current.length;
    const { dismiss } = toast({
      title: (
        <span className="flex items-center gap-1.5">
          <Trophy className="size-3.5 text-warning" />
          {tt("profile.ach.toastTitle")}
        </span>
      ),
      description: (
        <span>
          <span className="font-semibold text-foreground">{tt(next.titleKey)}</span>
          {" — "}
          {tt(next.descKey)}
          {remaining > 0 && ` · ${tt("profile.ach.toastMore", { n: remaining })}`}
        </span>
      ),
      action: (
        <ToastAction
          altText={tt("profile.ach.toastView")}
          onClick={() => {
            haptic("light");
            go("profile");
          }}
        >
          {tt("profile.ach.toastView")}
        </ToastAction>
      ),
      // One click anywhere dismisses every queued celebration, not just this one.
      onClick: () => {
        haptic("light");
        pendingRef.current = [];
        dismiss();
      },
    });
    window.setTimeout(showNext, TOAST_ADVANCE_MS);
  }, []);

  const reconcile = React.useCallback(() => {
    try {
      for (const id of evaluateAchievements(collectStats())) {
        achievementsStore.unlock(id);
      }
    } catch {
      // Stores may be unavailable (private mode) — unlocking retries on the next event.
    }
    let all: Record<string, AchievementRecord>;
    try {
      all = achievementsStore.getAll();
    } catch {
      return;
    }
    const known = knownRef.current ?? new Set<string>();
    knownRef.current = known;
    const fresh = Object.keys(all).filter((id) => !known.has(id));
    if (fresh.length === 0) return;
    for (const id of fresh) {
      known.add(id);
      const def = getAchievement(id);
      // Post-hydration the full persisted history diffs as "fresh" — adopt
      // it silently and celebrate only what this session actually unlocked.
      if (def && (all[id]?.unlockedAt ?? 0) >= sessionStartRef.current) {
        pendingRef.current.push(def);
      }
    }
    if (pendingRef.current.length > 0 && !showingRef.current) showNext();
  }, [showNext]);

  React.useEffect(() => {
    reconcile();
    let coalesceTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleReconcile = () => {
      if (coalesceTimer) return;
      coalesceTimer = setTimeout(() => { coalesceTimer = null; reconcile(); }, 400);
    };
    const unsubscribers = [
      storage.subscribe(scheduleReconcile),
      achievementsStore.subscribe(scheduleReconcile),
      sessions.subscribe(scheduleReconcile),
      flashcardReview.subscribe(scheduleReconcile),
      notesStore.subscribe(scheduleReconcile),
      storage.onHydrated(reconcile),
    ];
    const onFocus = () => scheduleReconcile();
    const onVisible = () => {
      if (document.visibilityState === "visible") scheduleReconcile();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      if (coalesceTimer) clearTimeout(coalesceTimer);
      for (const unsub of unsubscribers) unsub();
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [reconcile]);

  return null;
}
