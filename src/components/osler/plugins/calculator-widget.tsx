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

function clampGeometry(g: Geometry): Geometry {
  const width = Math.max(MIN_WIDTH, Math.min(g.width, window.innerWidth - 16, (window.innerHeight - 16) / ASPECT));
  const height = width * ASPECT;
  return {
    width,
    x: Math.max(8, Math.min(g.x, window.innerWidth - width - 8)),
    y: Math.max(8, Math.min(g.y, window.innerHeight - height - 8)),
  };
}

export function openCalculatorWidget(): void {
  window.dispatchEvent(new CustomEvent(HOST_WIDGET_OPEN_EVENT, { detail: "calculator" }));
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

  const defaultGeometry = React.useCallback((): Geometry => {
    const width = Math.min(300, window.innerWidth - 32);
    return clampGeometry({
      width,
      x: window.innerWidth - width - 16,
      y: Math.max(8, window.innerHeight - width * ASPECT - 84),
    });
  }, []);

  React.useEffect(() => {
    const onOpen = (e: Event) => {
      if ((e as CustomEvent).detail !== "calculator") return;
      setGeometry((cur) => clampGeometry(cur ?? loadGeometry() ?? defaultGeometry()));
      setOpen(true);
    };
    const onReset = () => setGeometry(defaultGeometry());
    window.addEventListener(HOST_WIDGET_OPEN_EVENT, onOpen);
    window.addEventListener(CALCULATOR_RESET_POSITION_EVENT, onReset);
    return () => {
      window.removeEventListener(HOST_WIDGET_OPEN_EVENT, onOpen);
      window.removeEventListener(CALCULATOR_RESET_POSITION_EVENT, onReset);
    };
  }, [defaultGeometry]);

  React.useEffect(() => {
    if (!install) setOpen(false);
  }, [install]);

  React.useEffect(() => {
    const onResize = () => setGeometry((cur) => (cur ? clampGeometry(cur) : cur));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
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
    const next = drag.mode === "move"
      ? clampGeometry({ ...drag.origin, x: drag.origin.x + dx, y: drag.origin.y + dy })
      : clampGeometry({ ...drag.origin, width: drag.origin.width + dx });
    drag.last = next;
    setGeometry(next);
  };
  const endDrag = () => {
    if (dragRef.current) writeLocal(GEOMETRY_KEY, JSON.stringify(dragRef.current.last));
    dragRef.current = null;
  };

  return (
    <div
      className="fixed z-[90] drop-shadow-[0_24px_40px_rgba(0,0,0,.55)]"
      style={{ left: geometry.x, top: geometry.y, width: geometry.width }}
    >
      {/* Drag handle: the body's top edge above the LCD. */}
      <div
        aria-hidden
        onPointerDown={beginDrag("move")}
        onPointerMove={onDragMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        className="absolute inset-x-[18%] top-0 z-10 h-[4%] min-h-6 cursor-grab touch-none active:cursor-grabbing"
      />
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
