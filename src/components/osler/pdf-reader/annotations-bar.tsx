"use client";

/**
 * The mark-up bar.
 *
 * One floating pill that the student carries around the document: undo and
 * redo, the tools in the order Apple's Markup uses, the colour dots, add and
 * more. The armed tool carries the current colour in its tip and owns the
 * popover above it (weight and opacity), so nothing opens a second row.
 *
 * Three behaviours that are easy to get wrong and are built here rather than
 * later: the bar drags to any of the four edges and remembers where it was put,
 * it minimises to a chip so the page is never blocked, and on a phone the row
 * scrolls sideways instead of shrinking the hit targets below a thumb.
 *
 * The artwork is not in this file. `ToolArt` owns it and every slot is a fixed
 * square box, so replacing the drawings cannot change the bar's layout.
 */

import * as React from "react";
import { ChevronDown, ChevronUp, Plus, Redo2, Undo2, MoreHorizontal } from "lucide-react";
import { RISEN_LENGTH, ROW_HEIGHT, ToolArt, toolSlotWidth, toolStands, type ToolName } from "./tool-icons";

export type BarTool = "none" | ToolName;
export type BarEdge = "bottom" | "top" | "left" | "right";

export interface BarColour {
  id: string;
  hex: string;
}

/** The colours the student can reach without leaving the pencil. */
export const BAR_COLOURS: BarColour[] = [
  { id: "ink", hex: "#1f2329" },
  { id: "blue", hex: "#2f6fed" },
  { id: "green", hex: "#1f9d55" },
  { id: "amber", hex: "#f2b01e" },
  { id: "coral", hex: "#e2564b" },
  { id: "violet", hex: "#8b5cf6" },
];

const TOOLS: { id: ToolName; label: string; live: boolean }[] = [
  { id: "pen", label: "pen", live: true },
  { id: "chisel", label: "chisel", live: true },
  { id: "mono", label: "mono", live: true },
  { id: "marker", label: "marker", live: true },
  { id: "eraser", label: "eraser", live: true },
  { id: "lasso", label: "lasso", live: true },
  { id: "ruler", label: "ruler", live: true },
  { id: "pencil", label: "pencil", live: true },
];

interface AnnotationsBarProps {
  tool: BarTool;
  onTool: (tool: BarTool) => void;
  colour: string;
  onColour: (hex: string) => void;
  weight: number;
  onWeight: (weight: number) => void;
  opacity: number;
  onOpacity: (opacity: number) => void;
  /** Whether the pen's pressure changes the width of a stroke. */
  pressure: boolean;
  onPressure: (on: boolean) => void;
  /** The chisel nib's angle in radians. */
  nibAngle: number;
  onNibAngle: (angle: number) => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  /** Zoom, fit and the page counter. Kept at the far end so a tool leads. */
  meta?: React.ReactNode;
  /** Labels, already translated. */
  labels: {
    undo: string;
    redo: string;
    weight: string;
    opacity: string;
    pressure: string;
    nibAngle: string;
    minimise: string;
    expand: string;
    more: string;
    notYet: string;
    tools: Record<ToolName, string>;
  };
}

/** Mix a hex colour towards white or black, for the tip's own gradient. */
function shade(hex: string, towards: "light" | "dark", amount: number): string {
  const m = /^#?([\da-f]{6})$/i.exec(hex);
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  const rgb = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  const target = towards === "light" ? 255 : 0;
  const out = rgb.map((c) => Math.round(c + (target - c) * amount));
  return `#${out.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
}

export function AnnotationsBar(props: AnnotationsBarProps) {
  const {
    tool, onTool, colour, onColour, weight, onWeight, opacity, onOpacity, pressure, onPressure,
    nibAngle, onNibAngle,
    canUndo, canRedo, onUndo, onRedo, meta, labels,
  } = props;

  const [edge, setEdge] = React.useState<BarEdge>("bottom");
  const [minimised, setMinimised] = React.useState(false);
  const [popover, setPopover] = React.useState(false);
  const barRef = React.useRef<HTMLDivElement>(null);
  const toolRefs = React.useRef<Partial<Record<ToolName, HTMLButtonElement | null>>>({});
  const [popoverLeft, setPopoverLeft] = React.useState<number | null>(null);
  const drag = React.useRef<{ x: number; y: number; moved: boolean } | null>(null);

  // A row that scrolls has to look scrollable. A dot cut off at the edge reads
  // as a broken bar, so each end that has more behind it fades out.
  const [overflowing, setOverflowing] = React.useState({ start: false, end: false, rtl: false });
  const measureOverflow = React.useCallback(() => {
    const el = barRef.current;
    if (!el) return;
    const rtl = getComputedStyle(el).direction === "rtl";
    const room = el.scrollWidth - el.clientWidth;
    const at = Math.abs(el.scrollLeft);
    const start = at > 1;
    const end = room - at > 1;
    setOverflowing((prev) =>
      prev.start === start && prev.end === end && prev.rtl === rtl ? prev : { start, end, rtl },
    );
  }, []);

  React.useEffect(() => {
    const el = barRef.current;
    if (!el) return;
    measureOverflow();
    const ro = new ResizeObserver(measureOverflow);
    ro.observe(el);
    return () => ro.disconnect();
  }, [measureOverflow, edge, minimised, tool, colour, weight]);

  // The tip of every tool takes the armed colour; the rest of the artwork keeps
  // its own material, so a red pencil still looks like a pencil.
  const tint = {
    "--osler-ink": colour,
    "--osler-ink-light": shade(colour, "light", 0.42),
    "--osler-ink-dark": shade(colour, "dark", 0.32),
  } as React.CSSProperties;

  const armed = tool !== "none";

  // The eight tools sit as one cluster: each slot is only as wide as its own
  // drawing plus this much air on each side, so the row reads as a row of tools
  // rather than eight evenly spaced boxes.
  const TOOL_SLOT_PAD = 3;

  // The popover sits above the tool it belongs to, not above the bar: that is
  // what makes it feel attached to the pencil in the hand.
  React.useLayoutEffect(() => {
    if (!popover || tool === "none") return setPopoverLeft(null);
    const bar = barRef.current;
    const button = toolRefs.current[tool as ToolName];
    if (!bar || !button) return setPopoverLeft(null);
    const host = (bar.parentElement ?? bar).getBoundingClientRect();
    const t = button.getBoundingClientRect();
    setPopoverLeft(t.left - host.left + t.width / 2);
  }, [popover, tool]);

  // Where the armed tool stands, so its full-length copy can rise out of the
  // bar at exactly that spot. The bar clips, so the copy's foot is hidden
  // behind the bar's own edge and the tool reads as standing in a tray.
  const [riser, setRiser] = React.useState<React.CSSProperties | null>(null);
  React.useLayoutEffect(() => {
    const bar = barRef.current;
    const button = tool === "none" ? null : toolRefs.current[tool as ToolName];
    if (!bar || !button) {
      setRiser(null);
      return;
    }
    const host = (bar.parentElement ?? bar).getBoundingClientRect();
    const t = button.getBoundingClientRect();
    const b = bar.getBoundingClientRect();
    if (edge === "left" || edge === "right") {
      // A bar on a side edge is a column with only a few pixels of screen to its
      // outside, so a tool stepping out would be cut off by the window. It keeps
      // its slot there instead; the armed slot is still the one lit up.
      setRiser(null);
      return;
    }
    setRiser({
      left: t.left - host.left + t.width / 2,
      bottom: host.bottom - b.top - 16,
      transform: "translateX(-50%)",
    });
  }, [tool, edge, minimised, weight]);

  const pick = (id: ToolName) => {
    if (id === tool) {
      setPopover(false);
      onTool("none");
      return;
    }
    onTool(id);
    setPopover(true);
  };

  // Drag anywhere on the bar's own background to move it to an edge.
  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest("button")) return;
    drag.current = { x: event.clientX, y: event.clientY, moved: false };
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    if (Math.hypot(event.clientX - drag.current.x, event.clientY - drag.current.y) > 6) {
      drag.current.moved = true;
    }
  };

  const onPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    const moved = drag.current.moved;
    drag.current = null;
    if (!moved) return;
    const host = (event.currentTarget as HTMLElement).closest("[data-osler-stage]");
    const box = (host ?? document.body).getBoundingClientRect();
    const dx = event.clientX - (box.left + box.width / 2);
    const dy = event.clientY - (box.top + box.height / 2);
    const next: BarEdge =
      Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? "right" : "left") : dy > 0 ? "bottom" : "top";
    setEdge(next);
  };

  const vertical = edge === "left" || edge === "right";

  const fade = 18;
  const fadeTo = overflowing.rtl ? "to left" : "to right";
  const fadeMask = !overflowing.start && !overflowing.end
    ? undefined
    : overflowing.start && overflowing.end
      ? `linear-gradient(${fadeTo}, transparent 0, #000 ${fade}px, #000 calc(100% - ${fade}px), transparent 100%)`
      : overflowing.start
        ? `linear-gradient(${fadeTo}, transparent 0, #000 ${fade}px)`
        : `linear-gradient(${fadeTo}, #000 calc(100% - ${fade}px), transparent 100%)`;

  const edgeClass =
    edge === "bottom"
      ? "inset-x-0 bottom-3 justify-center"
      : edge === "top"
        ? "inset-x-0 top-3 justify-center"
        : edge === "left"
          ? "inset-y-0 left-3 items-center"
          : "inset-y-0 right-3 items-center";

  return (
    <div
      className="pointer-events-none absolute inset-0 z-10"
      style={tint}
      data-osler-stage=""
    >
      <style>{`
        .osler-tool-slot { display: inline-grid; place-items: center; }
        /* The armed tool leaves the tray: it appears at full length above the
           bar, at the slot it came from, and rises into place. */
        @keyframes osler-rise {
          from { opacity: 0; transform: translateY(12px); }
          to { opacity: 1; transform: translateY(0); }
        }
        .osler-riser { animation: osler-rise 180ms cubic-bezier(.2,.8,.2,1); }
        /* The artwork brings its own size: a standing tool is drawn at the tray
           length, which is taller than the row, and the bar crops its foot. A
           blanket width/height here would size it to the row instead and the
           tray crop would never happen. */
        .osler-tool-slot > svg { display: block; }
      `}</style>
      <div className={"absolute flex p-2 " + edgeClass} style={{ position: "absolute" }}>
        {minimised ? (
          <button
            type="button"
            onClick={() => setMinimised(false)}
            aria-label={labels.expand}
            title={labels.expand}
            className="pointer-events-auto flex items-center gap-1.5 rounded-2xl border border-white/10 bg-[rgba(28,34,43,.9)] px-2.5 py-1.5 text-[#cfe0ff] shadow-lg backdrop-blur"
          >
            <ToolArt name={armed ? (tool as ToolName) : "pen"} size={22} />
            <ChevronDown className="size-3.5" />
          </button>
        ) : (
          <>
          {armed && riser && (
            <div className="pointer-events-none absolute z-0" style={riser} aria-hidden>
              <div className="osler-riser">
                <ToolArt name={tool as ToolName} size={RISEN_LENGTH} />
              </div>
            </div>
          )}
          <div
            ref={barRef}
            role="toolbar"
            aria-label={labels.tools.pen}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onScroll={measureOverflow}
            style={{
              maskImage: vertical ? undefined : fadeMask,
              WebkitMaskImage: vertical ? undefined : fadeMask,
            }}
            className={
              "pointer-events-auto relative z-10 flex max-w-[calc(100vw-1rem)] items-center gap-0.5 rounded-[22px] " +
              "border border-white/10 bg-[rgba(28,34,43,.86)] px-2 py-1.5 shadow-[0_8px_24px_rgba(0,0,0,.45)] backdrop-blur " +
              (vertical
                ? "flex-col overflow-y-auto [scrollbar-width:none]"
                : "overflow-x-auto [scrollbar-width:none]")
            }
          >
            <button
              type="button"
              onClick={onUndo}
              disabled={!canUndo}
              aria-label={labels.undo}
              title={labels.undo}
              className="grid size-8 shrink-0 place-items-center rounded-xl text-white/55 disabled:opacity-30"
            >
              <Undo2 className="size-4" />
            </button>
            <button
              type="button"
              onClick={onRedo}
              disabled={!canRedo}
              aria-label={labels.redo}
              title={labels.redo}
              className="grid size-8 shrink-0 place-items-center rounded-xl text-white/55 disabled:opacity-30"
            >
              <Redo2 className="size-4" />
            </button>
            <span className="mx-1 h-5 w-px shrink-0 bg-white/10" aria-hidden />

            {TOOLS.map((t) => {
              const isArmed = tool === t.id;
              return (
                <button
                  key={t.id}
                  ref={(el) => { toolRefs.current[t.id] = el; }}
                  type="button"
                  onClick={() => (t.live ? pick(t.id) : undefined)}
                  disabled={!t.live}
                  aria-pressed={isArmed}
                  aria-label={t.live ? labels.tools[t.id] : `${labels.tools[t.id]} — ${labels.notYet}`}
                  title={t.live ? labels.tools[t.id] : `${labels.tools[t.id]} — ${labels.notYet}`}
                  style={{ width: Math.round(toolSlotWidth(t.id)) + TOOL_SLOT_PAD * 2, height: ROW_HEIGHT }}
                  className={
                    "relative grid shrink-0 place-items-center rounded-[14px] " +
                    (isArmed
                      ? "bg-[rgba(79,140,255,.18)] text-[#cfe0ff] ring-1 ring-inset ring-[rgba(79,140,255,.45)] [&_.osler-tool-slot]:opacity-25"
                      : t.live
                        ? "text-white/70 hover:bg-white/5"
                        : "text-white/25")
                  }
                >
                  <ToolArt name={t.id} size={26} tray={!vertical} />
                </button>
              );
            })}

            <span className="mx-1 h-5 w-px shrink-0 bg-white/10" aria-hidden />

            <div className="grid shrink-0 grid-cols-3 grid-rows-2 gap-1 px-1">
              {BAR_COLOURS.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => onColour(c.hex)}
                  aria-label={c.id}
                  aria-pressed={colour.toLowerCase() === c.hex.toLowerCase()}
                  className={
                    "size-[18px] rounded-full border-2 " +
                    (colour.toLowerCase() === c.hex.toLowerCase()
                      ? "border-white"
                      : "border-white/25")
                  }
                  style={{ background: c.hex }}
                />
              ))}
            </div>

            <span className="mx-1 h-5 w-px shrink-0 bg-white/10" aria-hidden />
            <button
              type="button"
              aria-label={labels.more}
              title={labels.more}
              className="grid size-8 shrink-0 place-items-center rounded-xl text-white/55"
            >
              <Plus className="size-4" />
            </button>
            <button
              type="button"
              aria-label={labels.more}
              title={labels.more}
              className="grid size-8 shrink-0 place-items-center rounded-xl text-white/55"
            >
              <MoreHorizontal className="size-4" />
            </button>
            {meta ? (
              <>
                <span className="mx-1 h-5 w-px shrink-0 bg-white/10" aria-hidden />
                <span className="flex shrink-0 items-center gap-0.5 px-1">{meta}</span>
              </>
            ) : null}

            <button
              type="button"
              onClick={() => setMinimised(true)}
              aria-label={labels.minimise}
              title={labels.minimise}
              className="grid size-7 shrink-0 place-items-center rounded-lg text-white/40"
            >
              <ChevronUp className="size-3.5" />
            </button>

          </div>
          {popover && armed && (
              <div style={popoverLeft === null ? undefined : { left: popoverLeft, transform: "translateX(-50%)" }}
              className="pointer-events-auto absolute bottom-[calc(100%+70px)] z-30 w-max rounded-2xl border border-white/10 bg-[rgba(32,38,48,.97)] p-2.5 shadow-[0_14px_34px_rgba(0,0,0,.5)]">
                <div className="flex items-end gap-1.5">
                  {[1, 2, 3].map((w) => (
                    <button
                      key={w}
                      type="button"
                      onClick={() => onWeight(w)}
                      aria-label={`${labels.weight} ${w}`}
                      aria-pressed={weight === w}
                      className={
                        "grid h-7 w-8 place-items-center rounded-lg " +
                        (weight === w
                          ? "bg-[rgba(79,140,255,.22)] ring-1 ring-inset ring-[rgba(79,140,255,.5)]"
                          : "bg-white/5")
                      }
                    >
                      <span
                        className="block rounded-full bg-white/85"
                        style={{ width: 3 + w * 2.5, height: 3 + w * 2.5 }}
                      />
                    </button>
                  ))}
                </div>
                {tool === "chisel" && (
                  <label className="mt-2 flex items-center gap-2 text-[10px] text-white/60">
                    <span className="tabular-nums">{Math.round((nibAngle * 180) / Math.PI)}°</span>
                    <input
                      type="range"
                      min={15}
                      max={75}
                      step={5}
                      value={Math.round((nibAngle * 180) / Math.PI)}
                      onChange={(e) => onNibAngle((Number(e.target.value) * Math.PI) / 180)}
                      aria-label={labels.nibAngle}
                      className="h-1 w-24 accent-[#4f8cff]"
                    />
                  </label>
                )}
                {(tool === "pen" || tool === "pencil") && (
                  <button
                    type="button"
                    onClick={() => onPressure(!pressure)}
                    aria-pressed={pressure}
                    aria-label={labels.pressure}
                    className={
                      "mt-2 flex w-full items-center justify-between gap-3 rounded-lg px-2 py-1 text-[10px] " +
                      (pressure ? "bg-[rgba(79,140,255,.18)] text-white/85" : "bg-white/5 text-white/55")
                    }
                  >
                    <span>{labels.pressure}</span>
                    <span
                      className={
                        "h-3 w-6 rounded-full p-0.5 transition-colors " +
                        (pressure ? "bg-[#4f8cff]" : "bg-white/25")
                      }
                    >
                      <span
                        className={
                          "block size-2 rounded-full bg-white transition-transform " +
                          (pressure ? "translate-x-3" : "translate-x-0")
                        }
                      />
                    </span>
                  </button>
                )}
                <label className="mt-2 flex items-center gap-2 text-[10px] text-white/60">
                  <span className="tabular-nums">{Math.round(opacity * 100)}%</span>
                  <input
                    type="range"
                    min={10}
                    max={100}
                    value={Math.round(opacity * 100)}
                    onChange={(e) => onOpacity(Number(e.target.value) / 100)}
                    aria-label={labels.opacity}
                    className="h-1 w-24 accent-[#4f8cff]"
                  />
                </label>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
