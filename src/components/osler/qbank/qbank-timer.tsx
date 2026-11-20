"use client";

import * as React from "react";
import { Clock } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { quizSettings as quizSettingsStore } from "@/lib/osler/storage";
import { cn } from "@/lib/utils";
import { formatTime, type SessionData } from "./shared";

/**
 * Isolated, self-ticking timer. Owns its own interval so the rest of QuizView
 * (notably the highlighter's DOM/selection) never re-renders per tick.
 * Render with a `key` tied to the session start so a fresh session resets it.
 *
 * Pause-aware: while paused the clock is pinned to the pause instant, so a
 * paused exam never loses time and can never expire behind the pause overlay.
 */
export function QBankTimer({ session, onExpire }: { session: SessionData; onExpire: () => void }) {
  const { t } = useI18n();
  const timed = session.mode === "timed" && session.timeEndsAt != null;
  const paused = !!session.examPaused;
  const [now, setNow] = React.useState(() => Date.now());
  const onExpireRef = React.useRef(onExpire);
  onExpireRef.current = onExpire;
  const firedRef = React.useRef(false);

  React.useLayoutEffect(() => {
    if (paused) {
      setNow(session.pauseStartedAt ?? Date.now());
      return;
    }
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    const resync = () => { if (!document.hidden) setNow(Date.now()); };
    document.addEventListener("visibilitychange", resync);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", resync);
    };
  }, [paused, session.pauseStartedAt]);

  const remaining = session.timeEndsAt != null
    ? Math.max(0, Math.ceil((session.timeEndsAt - now) / 1000))
    : 0;

  React.useEffect(() => {
    if (paused || !timed || remaining > 0 || firedRef.current) return;
    firedRef.current = true;
    onExpireRef.current();
  }, [paused, timed, remaining]);

  const display = timed
    ? remaining
    : Math.floor((now - session.startedAt - (session.pausedMs ?? 0)) / 1000);
  const danger = timed && remaining < (quizSettingsStore.getSync().timerWarnSec ?? 300);
  const label = timed ? t("qbank.session.timeRemaining") : t("qbank.session.elapsed");

  return (
    <div
      role="timer"
      aria-label={`${label}: ${formatTime(display)}`}
      className={cn(
        "flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-sm font-mono tabular-nums",
        danger ? "bg-destructive text-destructive-foreground" : "bg-primary-foreground/15",
        paused && "opacity-60",
      )}
    >
      <Clock className="size-3.5" />
      <span className="font-mono tabular-nums">{formatTime(display)}</span>
    </div>
  );
}
