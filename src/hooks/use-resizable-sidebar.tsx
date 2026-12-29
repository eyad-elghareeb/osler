"use client";

import { readLocal, removeLocal, writeLocal } from "@/lib/osler/local";
import * as React from "react";
import { cn } from "@/lib/utils";

/**
 * Resizable sidebar hook — manages a persisted pixel width for a docked
 * sidebar. Returns the current width (in px) plus the native pointerdown
 * handler for the drag handle. The width is constrained to [min, max] and
 * persisted to localStorage under the given key.
 *
 * Use this with a sidebar that has:
 *   - `position: fixed; right: 0; top: <headerHeight>px; bottom: 0`
 *     (RTL panels may dock `left: 0` — pass `rtl` so the width math flips)
 *   - `width: <width>px` set inline (NOT a Tailwind class — we override at runtime)
 *
 * Drag handle should be a 4-6px wide strip on the sidebar's inner edge
 * (`SidebarResizeHandle` positions itself and attaches the handler).
 */
export function useResizableSidebar({
  storageKey,
  legacyStorageKey,
  defaultWidth = 384,
  minWidth = 280,
  maxWidth = 720,
  disabled = false,
  rtl = false,
}: {
  storageKey: string;
  /** Pre-rename key: read once as a fallback, then removed. */
  legacyStorageKey?: string;
  defaultWidth?: number;
  minWidth?: number;
  maxWidth?: number;
  disabled?: boolean;
  /** The panel docks on the inline-start side (RTL) — flips the growth direction. */
  rtl?: boolean;
}): {
  width: number | null; // null = use default (no inline style)
  isResizing: boolean;
  /** Native pointerdown for SidebarResizeHandle (see there for the gate). */
  onHandlePointerDown: (e: PointerEvent) => void;
  reset: () => void;
} {
  const [width, setWidth] = React.useState<number | null>(() => {
    if (typeof window === "undefined") return null;
    try {
      const raw = readLocal(storageKey) ?? (legacyStorageKey ? readLocal(legacyStorageKey) : null);
      if (raw && legacyStorageKey) removeLocal(legacyStorageKey);
      if (!raw) return null;
      const n = parseInt(raw, 10);
      if (isNaN(n)) return null;
      return Math.max(minWidth, Math.min(maxWidth, n));
    } catch {
      return null;
    }
  });
  const [isResizing, setIsResizing] = React.useState(false);
  const dragStateRef = React.useRef<{ startX: number; startWidth: number } | null>(null);

  const clamp = React.useCallback(
    (w: number) => Math.max(minWidth, Math.min(maxWidth, w)),
    [minWidth, maxWidth],
  );

  const persist = React.useCallback(
    (w: number) => {
      try {
        writeLocal(storageKey, String(w));
      } catch {
        /* ignore quota errors */
      }
    },
    [storageKey],
  );

  // Native pointerdown for the resize handle (SidebarResizeHandle attaches it
  // in the capture phase). Claiming the press — stop + preventDefault — keeps
  // the host overlay's framer-motion pan (swipe-to-dismiss) from ever arming,
  // so resizing never drags the whole panel toward its dismiss edge. When
  // disabled, the event flows untouched and swipe-dismiss keeps working.
  // Mouse, pen and touch all arrive as pointer events; touch pointers get
  // implicit capture, so document-level move listeners see every sample.
  const onHandlePointerDown = React.useCallback(
    (e: PointerEvent) => {
      if (disabled) return;
      e.preventDefault();
      e.stopPropagation();
      dragStateRef.current = { startX: e.clientX, startWidth: width ?? defaultWidth };
      setIsResizing(true);

      const onMove = (ev: PointerEvent) => {
        if (!dragStateRef.current) return;
        // Right-docked sidebar: dragging LEFT grows the width. Left-docked
        // (RTL) panels invert: dragging RIGHT grows.
        const growth = rtl
          ? ev.clientX - dragStateRef.current.startX
          : dragStateRef.current.startX - ev.clientX;
        setWidth(clamp(dragStateRef.current.startWidth + growth));
      };
      const onUp = () => {
        document.removeEventListener("pointermove", onMove);
        document.removeEventListener("pointerup", onUp);
        document.removeEventListener("pointercancel", onUp);
        dragStateRef.current = null;
        setIsResizing(false);
        setWidth((w) => {
          if (w != null) persist(w);
          return w;
        });
      };
      document.addEventListener("pointermove", onMove);
      document.addEventListener("pointerup", onUp);
      document.addEventListener("pointercancel", onUp);
    },
    [disabled, rtl, width, defaultWidth, clamp, persist],
  );

  // Disable text selection while dragging — prevents the underlying text from
  // being selected as the cursor sweeps across the page.
  React.useEffect(() => {
    if (!isResizing) return;
    const prevUserSelect = document.body.style.userSelect;
    const prevCursor = document.body.style.cursor;
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";
    return () => {
      document.body.style.userSelect = prevUserSelect;
      document.body.style.cursor = prevCursor;
    };
  }, [isResizing]);

  const reset = React.useCallback(() => {
    setWidth(defaultWidth);
    persist(defaultWidth);
  }, [defaultWidth, persist]);

  return {
    width,
    isResizing,
    onHandlePointerDown,
    reset,
  };
}

/**
 * Drag handle visual element. Sits on the inner edge of a docked sidebar
 * (left edge of a right-docked panel; right edge of a left-docked/RTL one).
 *
 * The resize gesture is attached NATIVELY in the capture phase via the
 * `onPointerDown` callback from `useResizableSidebar` — mouse, pen and touch
 * all arrive as pointer events, so one path covers every modality. The
 * capture claim matters: these handles live inside overlay roots that carry
 * a framer-motion pan gesture (swipe-to-dismiss), and the handler stops the
 * press before it reaches the pan so the panel never gets dragged toward
 * its dismiss edge at the same time the width resizes. When the consumer
 * leaves resizing disabled, the handler lets the event flow untouched and
 * swipe-dismiss keeps working.
 */
export function SidebarResizeHandle({
  onPointerDown,
  active,
  ariaLabel,
  rtl = false,
}: {
  /** Native pointer event (not a React synthetic) attached capture-phase. */
  onPointerDown?: (e: PointerEvent) => void;
  active?: boolean;
  ariaLabel: string;
  /** The panel docks on the inline-start side (RTL) — flip the inner edge. */
  rtl?: boolean;
}) {
  const elRef = React.useRef<HTMLDivElement | null>(null);
  const handlerRef = React.useRef(onPointerDown);
  handlerRef.current = onPointerDown;

  // Attach once — the stable ref keeps a busy panel (typing in an editor)
  // from re-registering the listener on every render.
  React.useEffect(() => {
    const el = elRef.current;
    if (!el) return;
    const down = (e: PointerEvent) => handlerRef.current?.(e);
    el.addEventListener("pointerdown", down, true);
    return () => el.removeEventListener("pointerdown", down, true);
  }, []);

  return (
    <div
      ref={elRef}
      role="separator"
      aria-orientation="vertical"
      aria-label={ariaLabel}
      onDoubleClick={(e) => {
        // Double-click does nothing here; reset is handled by the consumer.
        e.stopPropagation();
      }}
      className={cn(
        "absolute top-0 bottom-0 w-1.5 cursor-col-resize z-[60] group/handle",
        rtl ? "right-0 translate-x-1/2" : "left-0 -translate-x-1/2",
      )}
      style={{ touchAction: "none" }}
    >
      {/* Visible hit strip — only shows on hover or while dragging */}
      <div
        className="absolute inset-y-0 left-1/2 -translate-x-1/2 w-1 rounded-full transition-colors"
        style={{
          backgroundColor: active
            ? "var(--primary)"
            : "var(--border)",
          opacity: active ? 0.9 : 0,
        }}
      />
      <div
        className="absolute inset-y-0 left-1/2 -translate-x-1/2 w-1.5 rounded-full group-hover/handle:bg-primary/40 transition-colors"
        style={{ opacity: active ? 0 : 1 }}
      />
    </div>
  );
}
