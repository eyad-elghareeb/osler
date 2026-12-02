"use client";

/**
 * UWorld-style tool windows. The original uses jQuery UI draggable/resizable
 * plus a `setWindowPriority()` focus stack; this is the same behaviour built
 * on Pointer Events so it works with mouse, touch and Apple Pencil.
 */

import * as React from "react";
import { createPortal } from "react-dom";
import { Maximize2, Minimize2, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import { useI18n } from "@/components/osler/i18n-provider";

export type UwWindowId = "exhibit" | "notes" | "assistant" | "calculator" | "labvalues";

export interface UwRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const BASE_PRIORITY: Record<UwWindowId, number> = {
  calculator: 3,
  labvalues: 4,
  notes: 7,
  assistant: 7,
  exhibit: 8,
};

export function useUwWindowManager() {
  const [open, setOpen] = React.useState<Partial<Record<UwWindowId, boolean>>>({});
  const [z, setZ] = React.useState<Partial<Record<UwWindowId, number>>>({});
  const counter = React.useRef(100);

  const focusWindow = React.useCallback((id: UwWindowId) => {
    counter.current += 1;
    setZ((prev) => ({ ...prev, [id]: counter.current }));
  }, []);

  const setWindowOpen = React.useCallback((id: UwWindowId, value: boolean) => {
    setOpen((prev) => ({ ...prev, [id]: value }));
    if (value) focusWindow(id);
  }, [focusWindow]);

  const zIndexOf = React.useCallback(
    (id: UwWindowId) => (open[id] ? (z[id] ?? BASE_PRIORITY[id]) : 0),
    [open, z],
  );

  const anyOpen = Object.values(open).some(Boolean);

  return { open, z, setWindowOpen, focusWindow, zIndexOf, anyOpen };
}

export type UwWindowManager = ReturnType<typeof useUwWindowManager>;

function clampRect(rect: UwRect, minWidth: number, minHeight: number): UwRect {
  const maxW = window.innerWidth;
  const maxH = window.innerHeight;
  const width = Math.min(Math.max(rect.width, minWidth), maxW);
  const height = Math.min(Math.max(rect.height, minHeight), maxH);
  return {
    width,
    height,
    x: Math.min(Math.max(rect.x, 0), Math.max(0, maxW - width)),
    y: Math.min(Math.max(rect.y, 0), Math.max(0, maxH - height)),
  };
}

function centeredRect(width: number, height: number): UwRect {
  return clampRect(
    { x: (window.innerWidth - width) / 2, y: (window.innerHeight - height) / 2, width, height },
    Math.min(width, 200),
    Math.min(height, 160),
  );
}

export interface UseUwWindowOptions {
  id: UwWindowId;
  manager: UwWindowManager;
  initial: UwRect;
  minWidth?: number;
  minHeight?: number;
  resizable?: boolean;
}

export function useUwWindow({
  id,
  manager,
  initial,
  minWidth = 360,
  minHeight = 280,
  resizable = true,
}: UseUwWindowOptions) {
  const [rect, setRect] = React.useState<UwRect>(() => centeredRect(initial.width, initial.height));
  const [maximized, setMaximized] = React.useState(false);
  const beforeMaximize = React.useRef<UwRect | null>(null);

  React.useEffect(() => {
    const onResize = () => setRect((r) => clampRect(r, minWidth, minHeight));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [minWidth, minHeight]);

  const drag = React.useRef<{ pointerId: number; x: number; y: number; rect: UwRect } | null>(null);
  const resize = React.useRef<{
    pointerId: number;
    edge: string;
    x: number;
    y: number;
    rect: UwRect;
  } | null>(null);

  const headerProps = {
    onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
      if ((e.target as HTMLElement).closest("button")) return;
      manager.focusWindow(id);
      haptic("light");
      drag.current = { pointerId: e.pointerId, x: e.clientX, y: e.clientY, rect };
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    onPointerMove: (e: React.PointerEvent<HTMLElement>) => {
      const d = drag.current;
      if (!d || d.pointerId !== e.pointerId) return;
      setRect(clampRect({ ...d.rect, x: d.rect.x + e.clientX - d.x, y: d.rect.y + e.clientY - d.y }, minWidth, minHeight));
    },
    onPointerUp: () => { drag.current = null; },
    onPointerCancel: () => { drag.current = null; },
  };

  const handleProps = (edge: string) => ({
    onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => {
      manager.focusWindow(id);
      haptic("light");
      resize.current = { pointerId: e.pointerId, edge, x: e.clientX, y: e.clientY, rect };
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    onPointerMove: (e: React.PointerEvent<HTMLDivElement>) => {
      const r = resize.current;
      if (!r || r.pointerId !== e.pointerId) return;
      const dx = e.clientX - r.x;
      const dy = e.clientY - r.y;
      let next = { ...r.rect };
      if (r.edge.includes("e")) next.width += dx;
      if (r.edge.includes("s")) next.height += dy;
      if (r.edge.includes("w")) { next.x += dx; next.width -= dx; }
      if (r.edge.includes("n")) { next.y += dy; next.height -= dy; }
      setRect(clampRect(next, minWidth, minHeight));
    },
    onPointerUp: () => { resize.current = null; },
    onPointerCancel: () => { resize.current = null; },
  });

  const toggleMaximize = React.useCallback(() => {
    haptic("light");
    if (maximized) {
      if (beforeMaximize.current) setRect(clampRect(beforeMaximize.current, minWidth, minHeight));
      setMaximized(false);
    } else {
      beforeMaximize.current = rect;
      setRect({ x: 0, y: 0, width: window.innerWidth, height: window.innerHeight });
      setMaximized(true);
    }
  }, [maximized, rect, minWidth, minHeight]);

  return {
    rect,
    setRect,
    maximized,
    toggleMaximize,
    focused: (manager.z[id] ?? 0) > 0 && (manager.z[id] ?? 0) === Math.max(0, ...Object.values(manager.z)),
    headerProps,
    handleProps: resizable ? handleProps : () => ({}) ,
    zIndex: manager.zIndexOf(id),
  };
}

export type UwWindowState = ReturnType<typeof useUwWindow>;

export function UwWindow({
  win,
  title,
  children,
  footer,
  className,
  onClose,
}: {
  win: UwWindowState;
  title: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
  className?: string;
  onClose?: () => void;
}) {
  const { t } = useI18n();
  const { rect, maximized, toggleMaximize, handleProps, headerProps, zIndex } = win;

  React.useEffect(() => {
    if (!onClose) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !win.focused) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose, win.focused]);
  return createPortal(
    <div
      className={cn("uw-win", maximized && "uw-win--maximized", className)}
      style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height, zIndex }}
      role="dialog"
      aria-modal="false"
      aria-label={title}
    >
      <div className="uw-win__header" {...headerProps}>
        <span className="uw-win__title">{title}</span>
        <span className="uw-win__tools">
          <button type="button" onClick={toggleMaximize} aria-label={maximized ? t("uworld.restore") : t("uworld.maximize")}>
            {maximized ? <Minimize2 className="size-4" /> : <Maximize2 className="size-4" />}
          </button>
          {onClose && (
            <button type="button" onClick={onClose} aria-label={t("uworld.close")}>
              <X className="size-4" />
            </button>
          )}
        </span>
      </div>
      <div className="uw-win__body">{children}</div>
      {footer && <div className="uw-win__footer">{footer}</div>}
      {!maximized && ["n", "e", "s", "w", "ne", "se", "sw", "nw"].map((edge) => (
        <div key={edge} className={`uw-win__handle uw-win__handle--${edge}`} {...handleProps(edge)} />
      ))}
    </div>,
    document.body,
  );
}
