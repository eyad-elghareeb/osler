"use client";

/**
 * Floating scientific calculator — host surface of the official
 * `osler.calculator` plugin. Mounted in the app shell like Pomodoro and
 * self-gating on the install, but with no permanent pill: it opens only
 * from the QBank/Notes calculator buttons, the context menu, search
 * page, or its settings card (HOST_WIDGET_OPEN_EVENT). Draggable by its
 * top edge, resizable from the corner, position/size remembered on this
 * device. Closing it keeps the session engine alive, so reopening
 * finds the calculation as left; exam mode keeps it available, like
 * the built-in calculator.
 */

import * as React from "react";
import { Calculator as CalculatorIcon } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { Button } from "@/components/ui/button";
import { haptic } from "@/lib/osler/native";
import { readLocal, removeLocal, writeLocal } from "@/lib/osler/local";
import { HOST_WIDGET_OPEN_EVENT } from "@/lib/osler/plugins/api";
import { useEscapeLayer } from "@/lib/osler/escape-stack";
import { CalculatorSurface } from "@/components/osler/plugins/calculator-surface";
import { useCalculatorInstall } from "@/components/osler/plugins/calculator-install";

const GEOMETRY_KEY = "osler-calculator-geometry-v1";
export const CALCULATOR_RESET_POSITION_EVENT = "osler-calculator-reset-position";
const ASPECT = 1041 / 548;
const MIN_WIDTH = 220;

interface Geometry {
  x: number;
  y: number;
  width: number;
}

function loadGeometry(): Geometry | null {
  try {
    const parsed = JSON.parse(readLocal(GEOMETRY_KEY) ?? "null") as Partial<Geometry> | null;
    if (!parsed) return null;
    const { x, y, width } = parsed;
    if ([x, y, width].every((n) => typeof n === "number" && Number.isFinite(n))) {
      return { x: x as number, y: y as number, width: width as number };
    }
    return null;
  } catch {
    return null;
  }
}

function cssPxVar(name: string, fallback: number): number {
  const value = Number.parseFloat(
    getComputedStyle(document.documentElement).getPropertyValue(name),
  );
  return Number.isFinite(value) ? value : fallback;
}

/**
 * A safe-area inset in px. The vars carry env() (e.g. --osler-top-inset
 * is env(safe-area-inset-top) off the Window Controls Overlay), which
 * parseFloat cannot read, so measure a probe element instead. Cached:
 * clampGeometry runs on every drag move, and insets only change with
 * the viewport, which clears the cache.
 */
const insetCache = new Map<string, number>();
let insetCacheArmed = false;
function measuredInset(cssValue: string): number {
  const cached = insetCache.get(cssValue);
  if (cached !== undefined) return cached;
  if (!insetCacheArmed) {
    insetCacheArmed = true;
    const clear = () => insetCache.clear();
    window.addEventListener("resize", clear);
    window.addEventListener("orientationchange", clear);
  }
  const probe = document.createElement("div");
  probe.style.cssText =
    `position:fixed;visibility:hidden;pointer-events:none;height:${cssValue}`;
  document.body.appendChild(probe);
  const value = probe.offsetHeight;
  probe.remove();
  insetCache.set(cssValue, value);
  return value;
}

/**
 * Keep the whole body on screen and clear of the floating chrome: on
 * phones the two-row header floats over the top, starting below the
 * top inset (its bottom edge is inset + --osler-mobile-header-h, the
 * header height alone excludes the inset), and the tab capsule owns
 * the bottom edge (--osler-pinned-bottom, published by
 * usePinnedBottomBar — in a quiz session that is the action bar
 * instead, which the widget likewise rests above). In immersive
 * sessions (quiz, exam, notes editor, the calculator page itself) the
 * header is hidden, so no top reserve applies. Landscape notch zones
 * reserve the inline insets. A remembered desktop geometry therefore
 * shrinks and shifts into the clear box on a small phone instead of
 * covering the search pill or the capsule.
 */
function clampGeometry(g: Geometry): Geometry {
  const margin = 8;
  const immersive = document.querySelector("[data-immersive]") !== null;
  const topReserve = margin + measuredInset("var(--osler-top-inset, 0px)")
    + (window.innerWidth < 768 && !immersive
      ? cssPxVar("--osler-mobile-header-h", 105)
      : 0);
  const bottomReserve = measuredInset("var(--osler-float-bottom, 0px)");
  const leftReserve = margin + measuredInset("env(safe-area-inset-left, 0px)");
  const rightReserve = margin + measuredInset("env(safe-area-inset-right, 0px)");
  const availableHeight =
    window.innerHeight - topReserve - bottomReserve - margin;
  // Floored so a tiny viewport still renders a body instead of a
  // negative width; it may overflow such a window, but it stays
  // visible and closable.
  const maxWidth = Math.max(
    48,
    Math.min(
      window.innerWidth - leftReserve - rightReserve,
      availableHeight / ASPECT,
    ),
  );
  const width = Math.max(Math.min(MIN_WIDTH, maxWidth), Math.min(g.width, maxWidth));
  const height = width * ASPECT;
  return {
    width,
    x: Math.max(
      leftReserve,
      Math.min(g.x, window.innerWidth - width - rightReserve),
    ),
    y: Math.max(
      topReserve,
      Math.min(g.y, window.innerHeight - bottomReserve - margin - height),
    ),
  };
}

export function openCalculatorWidget(): void {
  window.dispatchEvent(new CustomEvent(HOST_WIDGET_OPEN_EVENT, { detail: "calculator" }));
}

export const CALCULATOR_TOGGLE_EVENT = "osler-calculator-toggle";
export const CALCULATOR_OPEN_STATE_EVENT = "osler-calculator-open-state";

/** QBank/Notes buttons toggle, like the built-in calculator they replace. */
export function toggleCalculatorWidget(): void {
  window.dispatchEvent(new CustomEvent(CALCULATOR_TOGGLE_EVENT));
}

export function resetCalculatorPosition(): void {
  removeLocal(GEOMETRY_KEY);
  window.dispatchEvent(new CustomEvent(CALCULATOR_RESET_POSITION_EVENT));
}

export function CalculatorWidget() {
  const install = useCalculatorInstall();
  const [open, setOpen] = React.useState(false);
  const [geometry, setGeometry] = React.useState<Geometry | null>(null);
  const dragRef = React.useRef<{
    mode: "move" | "resize";
    startX: number;
    startY: number;
    origin: Geometry;
    last: Geometry;
  } | null>(null);
  // The width the student actually asked for (remembered, default, or
  // resize-dragged). Clamping for a small window shrinks the rendered
  // body without forgetting it, so rotating back restores the size
  // instead of latching the shrunken one.
  const preferredWidthRef = React.useRef<number | null>(null);

  const defaultGeometry = React.useCallback((): Geometry => {
    const width = Math.min(300, window.innerWidth - 32);
    return clampGeometry({
      width,
      x: window.innerWidth - width - 16,
      // Rest just above whatever owns the bottom edge (the phone tab
      // capsule, a quiz action bar), never on top of it.
      y: window.innerHeight - width * ASPECT - measuredInset("var(--osler-float-bottom, 0px)") - 16,
    });
  }, []);

  const installRef = React.useRef(install);
  installRef.current = install;
  const openRef = React.useRef(open);
  openRef.current = open;

  React.useEffect(() => {
    const show = () => {
      if (!installRef.current) return; // never pre-arm before install
      setGeometry((cur) => {
        const wanted = cur ?? loadGeometry() ?? defaultGeometry();
        preferredWidthRef.current ??= wanted.width;
        return clampGeometry({ ...wanted, width: preferredWidthRef.current });
      });
      setOpen(true);
    };
    const onOpen = (e: Event) => {
      if ((e as CustomEvent).detail === "calculator") show();
    };
    const onToggle = () => {
      if (openRef.current) setOpen(false);
      else show();
    };
    const onReset = () => {
      const fallback = defaultGeometry();
      preferredWidthRef.current = fallback.width;
      setGeometry(fallback);
    };
    window.addEventListener(HOST_WIDGET_OPEN_EVENT, onOpen);
    window.addEventListener(CALCULATOR_TOGGLE_EVENT, onToggle);
    window.addEventListener(CALCULATOR_RESET_POSITION_EVENT, onReset);
    return () => {
      window.removeEventListener(HOST_WIDGET_OPEN_EVENT, onOpen);
      window.removeEventListener(CALCULATOR_TOGGLE_EVENT, onToggle);
      window.removeEventListener(CALCULATOR_RESET_POSITION_EVENT, onReset);
    };
  }, [defaultGeometry]);

  React.useEffect(() => {
    window.dispatchEvent(new CustomEvent(CALCULATOR_OPEN_STATE_EVENT, { detail: open }));
  }, [open]);

  React.useEffect(() => {
    if (!install) setOpen(false);
  }, [install]);

  React.useEffect(() => {
    let frame = 0;
    const reclamp = () =>
      setGeometry((cur) =>
        cur
          ? clampGeometry({
              ...cur,
              width: preferredWidthRef.current ?? cur.width,
            })
          : cur,
      );
    const scheduleReclamp = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(reclamp);
      });
    };
    const onResize = () => {
      reclamp();
      // The pinned-bottom bar re-measures itself a frame or two after
      // a breakpoint swap; clamp again once it has settled so a
      // rotation cannot leave the body resting on the capsule.
      scheduleReclamp();
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("orientationchange", onResize);
    // The clear box also changes without a resize: immersive sessions
    // hide the phone header (shell root data-immersive), and a bar
    // claiming/releasing the bottom edge republishes
    // --osler-pinned-bottom on <html> style. Reclamp on both so the
    // body never rests over chrome that just appeared, and regains
    // the space chrome just gave back.
    const observer = new MutationObserver(scheduleReclamp);
    const shell = document.querySelector(".osler-shell-height");
    if (shell) {
      observer.observe(shell, {
        attributes: true,
        attributeFilter: ["data-immersive"],
      });
    }
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["style"],
    });
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("resize", onResize);
      window.removeEventListener("orientationchange", onResize);
    };
  }, []);

  useEscapeLayer(open, () => {
    setOpen(false);
    return true;
  });

  if (!install || !open || !geometry) return null;

  const beginDrag = (mode: "move" | "resize") => (e: React.PointerEvent) => {
    e.preventDefault();
    dragRef.current = {
      mode,
      startX: e.clientX,
      startY: e.clientY,
      origin: geometry,
      last: geometry,
    };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onDragMove = (e: React.PointerEvent) => {
    const drag = dragRef.current;
    if (!drag) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    const rtl = document.documentElement.dir === "rtl";
    if (drag.mode === "resize") {
      preferredWidthRef.current = drag.origin.width + (rtl ? -dx : dx);
    }
    const next = drag.mode === "move"
      ? clampGeometry({ ...drag.origin, x: drag.origin.x + dx, y: drag.origin.y + dy })
      : clampGeometry({ ...drag.origin, width: preferredWidthRef.current as number });
    drag.last = next;
    setGeometry(next);
  };
  const endDrag = () => {
    if (dragRef.current) writeLocal(GEOMETRY_KEY, JSON.stringify(dragRef.current.last));
    dragRef.current = null;
  };

  return (
    <div
      className="fixed z-[90] drop-shadow-[0_24px_40px_rgba(0,0,0,.55)] [container-type:inline-size]"
      style={{ left: geometry.x, top: geometry.y, width: geometry.width }}
    >
      {/* Drag handle: the body's top edge above the LCD. */}
      <div
        aria-hidden
        onPointerDown={beginDrag("move")}
        onPointerMove={onDragMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        className="absolute inset-x-[38%] top-0 z-10 flex h-[4%] min-h-6 cursor-grab touch-none items-start justify-center active:cursor-grabbing"
      >
        <span aria-hidden className="mt-1.5 h-1 w-10 rounded-full bg-white/25" />
      </div>
      <CalculatorSurface
        settings={install.settings}
        autoFocus
        onClose={() => setOpen(false)}
      />
      {/* Resize handle: bottom corner, width drives height (body aspect). */}
      <div
        aria-hidden
        onPointerDown={beginDrag("resize")}
        onPointerMove={onDragMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        className="absolute -bottom-1 -end-1 z-10 size-7 cursor-nwse-resize touch-none rounded-full"
      />
    </div>
  );
}

/**
 * Calculator button for the Notes toolbar: renders only when the plugin
 * is installed and enabled, opens the floating widget.
 */
export function CalculatorNotesButton({ iconOnly = false }: { iconOnly?: boolean }) {
  const { t } = useI18n();
  const install = useCalculatorInstall();
  if (!install) return null;
  if (iconOnly) {
    return (
      <Button
        variant="ghost"
        size="icon"
        onClick={() => {
          haptic("light");
          openCalculatorWidget();
        }}
        title={t("sciCalc.open")}
        aria-label={t("sciCalc.open")}
      >
        <CalculatorIcon className="size-4" />
      </Button>
    );
  }
  return (
    <Button
      size="sm"
      variant="outline"
      onClick={() => {
        haptic("light");
        openCalculatorWidget();
      }}
      title={t("sciCalc.open")}
    >
      <CalculatorIcon className="size-3.5" />
      {t("sciCalc.title")}
    </Button>
  );
}
