"use client";

/**
 * UrWorld tool windows. Draggable/resizable windows with a focus stack, built
 * on Pointer Events so it works with mouse, touch and Apple Pencil.
 */

import { useEscapeLayer } from "@/lib/osler/escape-stack";
import * as React from "react";
import { createPortal } from "react-dom";
import { Maximize2, Minimize2, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import { useI18n } from "@/components/osler/i18n-provider";

export type UrwWindowId = "exhibit" | "notes" | "assistant" | "calculator" | "labvalues";

export interface UrwRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const BASE_PRIORITY: Record<UrwWindowId, number> = {
  calculator: 3,
  labvalues: 4,
  notes: 7,
  assistant: 7,
  exhibit: 8,
};

export function useUrwWindowManager() {
  const [open, setOpen] = React.useState<Partial<Record<UrwWindowId, boolean>>>({});
  const [z, setZ] = React.useState<Partial<Record<UrwWindowId, number>>>({});
  const counter = React.useRef(100);

  const focusWindow = React.useCallback((id: UrwWindowId) => {
    counter.current += 1;
    setZ((prev) => ({ ...prev, [id]: counter.current }));
  }, []);

  const setWindowOpen = React.useCallback((id: UrwWindowId, value: boolean) => {
    setOpen((prev) => ({ ...prev, [id]: value }));
    if (value) focusWindow(id);
  }, [focusWindow]);

  const zIndexOf = React.useCallback(
    (id: UrwWindowId) => (open[id] ? (z[id] ?? BASE_PRIORITY[id]) : 0),
    [open, z],
  );

  const anyOpen = Object.values(open).some(Boolean);

  return { open, z, setWindowOpen, focusWindow, zIndexOf, anyOpen };
}

export type UrwWindowManager = ReturnType<typeof useUrwWindowManager>;

function clampRect(rect: UrwRect, minWidth: number, minHeight: number): UrwRect {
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

function centeredRect(width: number, height: number): UrwRect {
  return clampRect(
    { x: (window.innerWidth - width) / 2, y: (window.innerHeight - height) / 2, width, height },
    Math.min(width, 200),
    Math.min(height, 160),
  );
}

export interface UseUrwWindowOptions {
  id: UrwWindowId;
  manager: UrwWindowManager;
  initial: UrwRect;
  minWidth?: number;
  minHeight?: number;
  resizable?: boolean;
}

export function useUrwWindow({
  id,
  manager,
  initial,
  minWidth = 360,
  minHeight = 280,
  resizable = true,
}: UseUrwWindowOptions) {
  const [rect, setRect] = React.useState<UrwRect>(() => centeredRect(initial.width, initial.height));
  const [maximized, setMaximized] = React.useState(false);
  const beforeMaximize = React.useRef<UrwRect | null>(null);

  React.useEffect(() => {
    const onResize = () => setRect((r) => clampRect(r, minWidth, minHeight));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [minWidth, minHeight]);

  const drag = React.useRef<{ pointerId: number; x: number; y: number; rect: UrwRect } | null>(null);
  const resize = React.useRef<{
    pointerId: number;
    edge: string;
    x: number;
    y: number;
    rect: UrwRect;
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

export type UrwWindowState = ReturnType<typeof useUrwWindow>;

export function UrwWindow({
  win,
  title,
  children,
  footer,
  className,
  onClose,
}: {
  win: UrwWindowState;
  title: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
  className?: string;
  onClose?: () => void;
}) {
  const { t } = useI18n();
  const { rect, maximized, toggleMaximize, handleProps, headerProps, zIndex } = win;

  // Focused window answers Escape through the shared stack; embedded
  // panels (notes editor tier) register later and peel first.
  useEscapeLayer(!!onClose, () => { if (!win.focused) return false; onClose?.(); return true; });
  return createPortal(
    <div
      className={cn("urw-win", maximized && "urw-win--maximized", className)}
      style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height, zIndex }}
      role="dialog"
      aria-modal="false"
      aria-label={title}
    >
      <div className="urw-win__header" {...headerProps}>
        <span className="urw-win__title">{title}</span>
        <span className="urw-win__tools">
          <button type="button" onClick={toggleMaximize} aria-label={maximized ? t("urworld.restore") : t("urworld.maximize")}>
            {maximized ? <Minimize2 className="size-4" /> : <Maximize2 className="size-4" />}
          </button>
          {onClose && (
            <button type="button" onClick={onClose} aria-label={t("urworld.close")}>
              <X className="size-4" />
            </button>
          )}
        </span>
      </div>
      <div className="urw-win__body">{children}</div>
      {footer && <div className="urw-win__footer">{footer}</div>}
      {!maximized && ["n", "e", "s", "w", "ne", "se", "sw", "nw"].map((edge) => (
        <div key={edge} className={`urw-win__handle urw-win__handle--${edge}`} {...handleProps(edge)} />
      ))}
    </div>,
    document.body,
  );
}
