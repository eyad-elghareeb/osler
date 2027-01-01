"use client";

/**
 * Floating Pomodoro widget — the host-rendered surface of the official
 * `osler.pomodoro` plugin (Eyad, 2026-12-30). Separate and opt-in: it
 * renders only when the student installed and enabled the plugin in
 * Settings → Plugins, and uninstalling/disabling removes it. No plugin
 * code runs here; this is Osler UI reading the install's settings.
 *
 * The timer is timestamp-based (see plugins/pomodoro/src/pomodoro.ts) and
 * persisted on this device, so it survives refresh and navigation and
 * a sleeping tab cannot stretch a phase. Drag the pill anywhere;
 * minimise collapses it back to the pill.
 */

import * as React from "react";
import { Pause, Play, RotateCcw, SkipForward, Timer, X } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import { readLocal, removeLocal, writeLocal } from "@/lib/osler/local";
import { ACCOUNT_SCOPE_EVENT, getPluginsState, HOST_WIDGET_OPEN_EVENT, PLUGINS_CHANGED_EVENT } from "@plugins/_host/api";
import { currentCloudUserId } from "@/lib/osler/cloud/session-store";
import { useEscapeLayer } from "@/lib/osler/escape-stack";
import {
  advance, formatClock, idleState, isDragDistance, pause, phaseDurationMs,
  pomodoroSettings, reconcileSettings, remainingAt, sanitizeState, settle, start,
  type PomodoroSettings, type PomodoroState,
} from "@plugins/pomodoro/src/pomodoro";

const PLUGIN_ID = "osler.pomodoro";
// Account-scoped: on a shared device the next student must not inherit
// (or continue) the previous student's timer or widget position. The
// legacy unscoped keys are removed on sight, never read.
const LEGACY_STATE_KEY = "osler-pomodoro-state-v1";
const LEGACY_POS_KEY = "osler-pomodoro-pos-v1";

function stateKey(): string | null {
  const userId = currentCloudUserId();
  return userId ? `${LEGACY_STATE_KEY}:${userId}` : null;
}

function posKey(): string | null {
  const userId = currentCloudUserId();
  return userId ? `${LEGACY_POS_KEY}:${userId}` : null;
}

function loadPos(): { x: number; y: number } | null {
  try {
    const key = posKey();
    const parsed = JSON.parse((key ? readLocal(key) : null) ?? "null") as { x?: number; y?: number } | null;
    return parsed && typeof parsed.x === "number" && Number.isFinite(parsed.x)
      && typeof parsed.y === "number" && Number.isFinite(parsed.y)
      ? { x: parsed.x, y: parsed.y }
      : null;
  } catch {
    return null;
  }
}

function writeState(next: PomodoroState): void {
  const key = stateKey();
  if (key) writeLocal(key, JSON.stringify(next));
}

function loadState(settings: PomodoroSettings): PomodoroState {
  try {
    removeLocal(LEGACY_STATE_KEY);
    removeLocal(LEGACY_POS_KEY);
    const key = stateKey();
    const raw = key ? readLocal(key) : null;
    if (!raw) return idleState(settings);
    return sanitizeState(JSON.parse(raw) as Partial<PomodoroState>, settings, Date.now());
  } catch {
    return idleState(settings);
  }
}

export function PomodoroWidget() {
  const { t } = useI18n();
  const { toast } = useToast();
  const [settings, setSettings] = React.useState<PomodoroSettings | null>(null);
  const [state, setState] = React.useState<PomodoroState | null>(null);
  const [expanded, setExpanded] = React.useState(false);
  const [now, setNow] = React.useState(() => Date.now());
  const [pos, setPos] = React.useState<{ x: number; y: number } | null>(loadPos);
  const settingsRef = React.useRef<PomodoroSettings | null>(null);
  const dragRef = React.useRef<{ dx: number; dy: number; startX: number; startY: number; moved: boolean; last: { x: number; y: number } | null } | null>(null);
  const suppressClickUntilRef = React.useRef(0);

  // The student's choice gates everything: no install, no widget.
  // Re-read on every plugin mutation in this session, so installing in
  // Settings shows the widget at once and disabling/uninstalling (or
  // changing its settings) takes effect without a reload.
  React.useEffect(() => {
    let cancelled = false;
    const refresh = () => {
      const accountId = currentCloudUserId();
      getPluginsState()
        .then((plugins) => {
          if (cancelled || currentCloudUserId() !== accountId) return;
          const install = plugins.installs.find((i) => i.pluginId === PLUGIN_ID && i.effectiveEnabled);
          if (!install) {
            const key = stateKey();
            if (key) removeLocal(key);
            const pKey = posKey();
            if (pKey) removeLocal(pKey);
            settingsRef.current = null;
            setSettings(null);
            setState(null);
            setExpanded(false);
            return;
          }
          const resolved = pomodoroSettings(install.settings);
          const prev = settingsRef.current;
          settingsRef.current = resolved;
          if (prev && JSON.stringify(prev) !== JSON.stringify(resolved)) {
            // Settings apply to the live timer too, keeping its
            // elapsed fraction (see reconcileSettings). Done here,
            // not inside a setSettings updater: updaters must be
            // pure and may run twice.
            setState((cur) => {
              if (!cur) return cur;
              const next = reconcileSettings(cur, prev, resolved, Date.now());
              writeState(next);
              return next;
            });
          }
          setSettings(resolved);
          setState((cur) => cur ?? loadState(resolved));
        })
        .catch(() => { /* signed out / plugins off: no widget */ });
    };
    const onAccountScope = () => {
      // The previous student's timer, settings and position go now;
      // the new account's own state loads from its scoped keys.
      settingsRef.current = null;
      setSettings(null);
      setState(null);
      setExpanded(false);
      setPos(loadPos());
      refresh();
    };
    refresh();
    window.addEventListener(PLUGINS_CHANGED_EVENT, refresh);
    window.addEventListener(ACCOUNT_SCOPE_EVENT, onAccountScope);
    return () => {
      cancelled = true;
      window.removeEventListener(PLUGINS_CHANGED_EVENT, refresh);
      window.removeEventListener(ACCOUNT_SCOPE_EVENT, onAccountScope);
    };
  }, []);

  // A position saved on a larger screen (or before rotation) must not
  // strand the widget off-screen; the expanded panel is wider/taller
  // than the pill, so clamp against the surface actually shown.
  const clampPos = React.useCallback((p: { x: number; y: number }, wide: boolean) => ({
    x: Math.max(8, Math.min(p.x, window.innerWidth - (wide ? 272 : 150))),
    y: Math.max(8, Math.min(p.y, window.innerHeight - (wide ? 230 : 64))),
  }), []);

  useEscapeLayer(expanded, () => { setExpanded(false); return true; });

  // The Settings card's widget action opens the panel in place.
  React.useEffect(() => {
    const onOpen = (e: Event) => {
      if ((e as CustomEvent).detail !== "pomodoro") return;
      setPos((cur) => (cur ? clampPos(cur, true) : cur));
      setExpanded(true);
    };
    window.addEventListener(HOST_WIDGET_OPEN_EVENT, onOpen);
    return () => window.removeEventListener(HOST_WIDGET_OPEN_EVENT, onOpen);
  }, [clampPos]);

  React.useEffect(() => {
    const onResize = () => setPos((cur) => (cur ? clampPos(cur, expanded) : cur));
    window.addEventListener("resize", onResize);
    onResize();
    return () => window.removeEventListener("resize", onResize);
  }, [clampPos, expanded]);

  const persist = React.useCallback((next: PomodoroState) => {
    setState(next);
    writeState(next);
  }, []);

  // Tick while running; settle against the clock so phase ends are
  // exact even after the tab slept.
  React.useEffect(() => {
    if (!state?.running || !settings) return;
    const id = window.setInterval(() => {
      const at = Date.now();
      setNow(at);
      const { state: settled, completed } = settle(state, settings, at);
      if (completed > 0) {
        persist(settled);
        haptic("success");
        const doneFocus = settled.phase !== "focus";
        toast({ title: t(doneFocus ? "pomodoro.phaseDoneFocus" : "pomodoro.phaseDoneBreak") });
        if (settings.notify && "Notification" in window && Notification.permission === "granted") {
          try {
            new Notification(t("pomodoro.title"), {
              body: t(doneFocus ? "pomodoro.phaseDoneFocus" : "pomodoro.phaseDoneBreak"),
            });
          } catch { /* notification is a bonus, never a blocker */ }
        }
      }
    }, 500);
    return () => window.clearInterval(id);
  }, [state, settings, persist, t, toast]);

  if (!settings || !state) return null;

  const remaining = remainingAt(state, now);
  const duration = phaseDurationMs(state.phase, settings);
  const progress = duration > 0 ? Math.min(1, Math.max(0, 1 - remaining / duration)) : 0;
  const phaseLabel = t(
    state.phase === "focus" ? "pomodoro.focus"
      : state.phase === "break" ? "pomodoro.break"
      : "pomodoro.longBreak",
  );

  const onPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    dragRef.current = { dx: e.clientX - rect.left, dy: e.clientY - rect.top, startX: e.clientX, startY: e.clientY, moved: false, last: null };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    if (isDragDistance(drag.startX, drag.startY, e.clientX, e.clientY)) drag.moved = true;
    // A tap must not move the pill: position changes only once the
    // drag threshold passes, or every open nudged it and pinned it
    // to left/top coordinates.
    if (!drag.moved) return;
    const x = Math.max(8, Math.min(e.clientX - drag.dx, window.innerWidth - 120));
    const y = Math.max(8, Math.min(e.clientY - drag.dy, window.innerHeight - 64));
    drag.last = { x, y };
    setPos({ x, y });
  };
  const onPointerUp = () => {
    if (dragRef.current?.moved) {
      // Save the drag's last position, not `pos` from the render
      // before the final pointermove landed.
      const key = posKey();
      if (dragRef.current.last && key) writeLocal(key, JSON.stringify(dragRef.current.last));
      // pointerup fires before click, and the drag record is gone by
      // then: without this, letting go after a drag opened the panel.
      suppressClickUntilRef.current = Date.now() + 400;
    }
    dragRef.current = null;
  };

  const toggleRun = () => {
    haptic(state.running ? "light" : "selection");
    if (!state.running && settings.notify && "Notification" in window && Notification.permission === "default") {
      void Notification.requestPermission().catch(() => undefined);
    }
    persist(state.running ? pause(state, Date.now()) : start(state, Date.now()));
    setNow(Date.now());
  };

  return (
    <div
      className="fixed z-[90]"
      style={pos
        ? { left: pos.x, top: pos.y }
        : { insetInlineEnd: "1rem", bottom: "calc(var(--osler-float-bottom, 0px) + 0.75rem)" }}
    >
      {expanded ? (
        <div
          role="dialog"
          aria-modal="false"
          aria-label={t("pomodoro.title")}
          className="w-64 max-w-[calc(100vw-1rem)] rounded-2xl border border-border bg-popover p-4 text-popover-foreground shadow-e4"
        >
          <div className="mb-1 flex items-center gap-2">
            <Timer className="size-4 text-muted-foreground" />
            <span className="flex-1 text-sm font-medium">{phaseLabel}</span>
            <button
              type="button"
              aria-label={t("pomodoro.minimise")}
              onClick={() => setExpanded(false)}
              className="flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 osler-touch-target"
            >
              <X className="size-4" />
            </button>
          </div>
          <div className="text-center text-4xl font-semibold tabular-nums" dir="ltr">
            {formatClock(remaining)}
          </div>
          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden>
            <div
              className={cn("h-full rounded-full transition-[width] duration-500", state.phase === "focus" ? "bg-primary" : "bg-success")}
              style={{ width: `${Math.round(progress * 100)}%` }}
            />
          </div>
          <p className="mt-2 text-center text-xs text-muted-foreground">
            {t("pomodoro.cycle", {
              n: Math.min(state.cycle + (state.phase === "focus" ? 1 : 0), settings.cyclesBeforeLong),
              total: settings.cyclesBeforeLong,
            })}
          </p>
          <div className="mt-3 flex items-center justify-center gap-2">
            <button
              type="button"
              aria-label={t("pomodoro.reset")}
              title={t("pomodoro.reset")}
              onClick={() => { haptic("light"); persist(idleState(settings)); setNow(Date.now()); }}
              className="flex size-10 items-center justify-center rounded-full border border-border text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 osler-touch-target"
            >
              <RotateCcw className="size-4" />
            </button>
            <button
              type="button"
              onClick={toggleRun}
              className="flex h-11 items-center gap-2 rounded-full bg-primary px-5 text-sm font-medium text-primary-foreground transition-transform active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            >
              {state.running ? <Pause className="size-4" /> : <Play className="size-4" />}
              {t(state.running ? "pomodoro.pause" : "pomodoro.start")}
            </button>
            <button
              type="button"
              aria-label={t("pomodoro.skip")}
              title={t("pomodoro.skip")}
              onClick={() => { haptic("light"); persist(advance(state, settings, Date.now(), state.running)); setNow(Date.now()); }}
              className="flex size-10 items-center justify-center rounded-full border border-border text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 osler-touch-target"
            >
              <SkipForward className="size-4 rtl:-scale-x-100" />
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          aria-label={`${t("pomodoro.title")} — ${phaseLabel} ${formatClock(remaining)}`}
          onClick={() => {
            if (Date.now() < suppressClickUntilRef.current) return;
            setPos((cur) => (cur ? clampPos(cur, true) : cur));
            setExpanded(true);
          }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          className={cn(
            "flex h-11 touch-none items-center gap-2 rounded-full border border-border bg-popover px-4 text-sm font-medium text-popover-foreground shadow-e3",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
            state.running && "border-primary/40",
          )}
        >
          <Timer className={cn("size-4", state.running ? "text-primary" : "text-muted-foreground")} />
          <span className="tabular-nums" dir="ltr">{formatClock(remaining)}</span>
          <span className="text-xs text-muted-foreground">{phaseLabel}</span>
        </button>
      )}
    </div>
  );
}
