"use client";

/**
 * Floating graphing calculator — host surface of `osler.upsilon`,
 * mounted in the app shell like the scientific calculator and
 * self-gating on the install, with no permanent pill: it opens from
 * the context menu, search page, Learn card or its settings card
 * (HOST_WIDGET_OPEN_EVENT). Draggable by its top edge, resizable from
 * the corner, position/size remembered on this device and clamped
 * clear of the floating chrome and safe areas.
 */

import * as React from "react";
import { HOST_WIDGET_OPEN_EVENT } from "@plugins/_host/api";
import { useEscapeLayer } from "@/lib/osler/escape-stack";
import { isRestrictedSession, useRestrictedSession } from "@/lib/osler/restricted-session";
import { readLocal, writeLocal } from "@/lib/osler/local";
import { UPSILON_ASPECT } from "@plugins/upsilon/src/upsilon";
import { UpsilonSurface } from "@plugins/upsilon/src/surface";
import { useUpsilonInstall } from "@plugins/upsilon/src/install";
import {
  UPSILON_GEOMETRY_KEY, UPSILON_RESET_POSITION_EVENT,
  consumeUpsilonPendingOpen,
} from "@plugins/upsilon/src/widget-events";

export {
  UPSILON_RESET_POSITION_EVENT, openUpsilonWidget, resetUpsilonPosition,
} from "@plugins/upsilon/src/widget-events";

const GEOMETRY_KEY = UPSILON_GEOMETRY_KEY;
const MIN_WIDTH = 240;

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

function measuredInset(cssValue: string): number {
  const probe = document.createElement("div");
  probe.style.cssText =
    `position:fixed;visibility:hidden;pointer-events:none;height:${cssValue}`;
  document.body.appendChild(probe);
  const value = probe.offsetHeight;
  probe.remove();
  return value;
}

function clampGeometry(g: Geometry): Geometry {
  const margin = 8;
  const immersive = document.querySelector("[data-immersive]") !== null;
  const topReserve = margin + measuredInset("var(--osler-top-inset, 0px)")
    + (window.innerWidth < 768 && !immersive
      ? Number.parseFloat(
        getComputedStyle(document.documentElement)
          .getPropertyValue("--osler-mobile-header-h"),
      ) || 105
      : 0);
  const bottomReserve = measuredInset("var(--osler-float-bottom, 0px)");
  const leftReserve = margin + measuredInset("env(safe-area-inset-left, 0px)");
  const rightReserve = margin + measuredInset("env(safe-area-inset-right, 0px)");
  const availableHeight = window.innerHeight - topReserve - bottomReserve - margin;
  const maxWidth = Math.max(
    48,
    Math.min(window.innerWidth - leftReserve - rightReserve, availableHeight / UPSILON_ASPECT),
  );
  const width = Math.max(Math.min(MIN_WIDTH, maxWidth), Math.min(g.width, maxWidth));
  const height = width * UPSILON_ASPECT;
  return {
    width,
    x: Math.max(leftReserve, Math.min(g.x, window.innerWidth - width - rightReserve)),
    y: Math.max(topReserve, Math.min(g.y, window.innerHeight - bottomReserve - margin - height)),
  };
}

export function UpsilonWidget() {
  const install = useUpsilonInstall();
  const restricted = useRestrictedSession();
  const [open, setOpen] = React.useState(false);
  const [geometry, setGeometry] = React.useState<Geometry | null>(null);
  const dragRef = React.useRef<{
    mode: "move" | "resize";
    startX: number;
    startY: number;
    origin: Geometry;
    last: Geometry;
  } | null>(null);
  const preferredWidthRef = React.useRef<number | null>(null);

  const defaultGeometry = React.useCallback((): Geometry => {
    const width = Math.min(280, window.innerWidth - 32);
    return clampGeometry({
      width,
      x: window.innerWidth - width - 16,
      y: window.innerHeight - width * UPSILON_ASPECT
        - measuredInset("var(--osler-float-bottom, 0px)") - 16,
    });
  }, []);

  const installRef = React.useRef(install);
  installRef.current = install;

  React.useEffect(() => {
    const onOpen = (e: Event) => {
      if ((e as CustomEvent).detail !== "upsilon") return;
      if (!installRef.current) return;
      // Not available in a running timed/exam attempt (it includes
      // Python): refuse the open, whatever surface asked.
      if (isRestrictedSession()) return;
      consumeUpsilonPendingOpen();
      setGeometry((cur) => {
        const wanted = cur ?? loadGeometry() ?? defaultGeometry();
        preferredWidthRef.current ??= wanted.width;
        return clampGeometry({ ...wanted, width: preferredWidthRef.current });
      });
      setOpen(true);
    };
    const onReset = () => {
      const fallback = defaultGeometry();
      preferredWidthRef.current = fallback.width;
      setGeometry(fallback);
    };
    window.addEventListener(HOST_WIDGET_OPEN_EVENT, onOpen);
    window.addEventListener(UPSILON_RESET_POSITION_EVENT, onReset);
    return () => {
      window.removeEventListener(HOST_WIDGET_OPEN_EVENT, onOpen);
      window.removeEventListener(UPSILON_RESET_POSITION_EVENT, onReset);
    };
  }, [defaultGeometry]);

  React.useEffect(() => {
    if (!install) setOpen(false);
  }, [install]);

  // An open tapped before this lazy chunk mounted (or before the
  // install read landed) is replayed once the install is known,
  // under the same restricted-session refusal as a live open.
  React.useEffect(() => {
    if (!install || open || restricted) return;
    if (consumeUpsilonPendingOpen()) {
      setGeometry((cur) => cur ?? loadGeometry() ?? defaultGeometry());
      setOpen(true);
    }
  }, [install, open, restricted, defaultGeometry]);

  // Opened before the attempt started: close (unmounting the frame)
  // when a timed/exam attempt begins, like the runner force-closes
  // its own banned tools.
  React.useEffect(() => {
    if (restricted) setOpen(false);
  }, [restricted]);

  React.useEffect(() => {
    const reclamp = () =>
      setGeometry((cur) =>
        cur
          ? clampGeometry({ ...cur, width: preferredWidthRef.current ?? cur.width })
          : cur,
      );
    window.addEventListener("resize", reclamp);
    window.addEventListener("orientationchange", reclamp);
    return () => {
      window.removeEventListener("resize", reclamp);
      window.removeEventListener("orientationchange", reclamp);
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
      className="fixed z-[90] drop-shadow-[0_24px_40px_rgba(0,0,0,.55)] select-none [-webkit-touch-callout:none]"
      style={{ left: geometry.x, top: geometry.y, width: geometry.width }}
    >
      <div
        aria-hidden
        onPointerDown={beginDrag("move")}
        onPointerMove={onDragMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        className="absolute inset-x-[38%] top-0 z-10 flex h-[3%] min-h-6 cursor-grab touch-none items-start justify-center active:cursor-grabbing"
      >
        <span aria-hidden className="mt-1.5 h-1 w-10 rounded-full bg-foreground/25" />
      </div>
      <UpsilonSurface
        autoFocus
        onClose={() => setOpen(false)}
      />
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
