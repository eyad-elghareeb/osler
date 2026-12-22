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
import { ICON_TRAY_LENGTH, ROW_HEIGHT, TRAY_LENGTH, ToolArt, toolSlotWidthAt, type ToolName } from "./tool-icons";
import { formatPercent } from "@/lib/number-format";
import { useI18n } from "@/components/osler/i18n-provider";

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

/** The pens, left to right. */
const PEN_TOOLS: { id: ToolName; label: string; live: boolean }[] = [
  { id: "pen", label: "pen", live: true },
  { id: "chisel", label: "chisel", live: true },
  { id: "mono", label: "mono", live: true },
  { id: "marker", label: "marker", live: true },
  { id: "pencil", label: "pencil", live: true },
];

/** The tools drawn as line icons rather than pens. They do a different job, so
 *  they sit together on the right of the pens and are drawn a step smaller. */
const ICON_TOOLS: { id: ToolName; label: string; live: boolean }[] = [
  { id: "eraser", label: "eraser", live: true },
  { id: "lasso", label: "lasso", live: true },
  { id: "ruler", label: "ruler", live: true },
  { id: "pan", label: "pan", live: true },
  { id: "text", label: "text", live: true },
];

/** What one pen keeps for itself. The bar never holds these: it shows the
 *  armed tool's set and hands back the one field that changed. */
export interface BarSettings {
  colour: string;
  size: number;
  opacity: number;
  pressure: boolean;
  tilt: boolean;
  nibAngle: number;
}

interface AnnotationsBarProps {
  tool: BarTool;
  onTool: (tool: BarTool) => void;
  /** The armed tool's own settings, or the last pen's when no pen is armed. */
  settings: BarSettings;
  onSettings: (patch: Partial<BarSettings>) => void;
  /** Each pen's own ink colour, so every tip in the tray shows the colour that
   *  pen will draw with rather than the one in the hand. */
  toolColours?: Partial<Record<ToolName, string>>;
  /** Whether a finger draws, and the switch that changes it. Global, not per
   *  pen: it is about the hand, not the tool. */
  fingerDraws: boolean;
  onFingerDraws: (on: boolean) => void;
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
    tilt: string;
    nibAngle: string;
    finger: string;
    fingerHint: string;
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
  const { lang } = useI18n();
  const { tool, onTool, settings, onSettings, toolColours, fingerDraws, onFingerDraws, canUndo, canRedo, onUndo, onRedo, meta, labels } = props;
  const { colour, size, opacity, pressure, nibAngle } = settings;

  const [edge, setEdge] = React.useState<BarEdge>("bottom");
  const [minimised, setMinimised] = React.useState(false);
  const [popover, setPopover] = React.useState(false);
  // On a narrow screen the full row is 709px of controls: it used to scroll
  // inside the pill with a fade, which put a sliced colour dot at the edge and
  // hid the rest behind a gesture nothing announced. Below this width the row
  // carries only what a thumb reaches for — undo, redo, the pens — and the
  // chevron opens the rest. Everything is one tap away either way; nothing is
  // ever half off the edge.
  const [compact, setCompact] = React.useState(false);
  const [moreOpen, setMoreOpen] = React.useState(false);
  const stageRef = React.useRef<HTMLDivElement>(null);
  const barRef = React.useRef<HTMLDivElement>(null);
  const toolRefs = React.useRef<Partial<Record<ToolName, HTMLButtonElement | null>>>({});
  // Where the panel sits: over the tool it belongs to, and just clear of that
  // tool's own tip. Both are measured from the bar rather than assumed, so a
  // re-cut drawing that stands taller moves the panel up with it and no band of
  // empty bar is left under the panel.
  const [popoverAt, setPopoverAt] = React.useState<{ left: number | null; gap: number }>({ left: null, gap: 24 });
  const drag = React.useRef<{ x: number; y: number; moved: boolean } | null>(null);

  // A row that scrolls has to look scrollable. A dot cut off at the edge reads
  // as a broken bar, so each end that has more behind it fades out.
  const [overflowing, setOverflowing] = React.useState({ start: false, end: false, rtl: false });
  // The row's own budget is the width of the surface it floats on, measured
  // rather than assumed, so a split view or a small phone both get the compact
  // row without a breakpoint guessing at it.
  React.useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => setCompact(el.clientWidth > 0 && el.clientWidth < 560);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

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
  }, [measureOverflow, edge, minimised, tool, colour, size]);

  // The tip of every tool takes the armed colour; the rest of the artwork keeps
  // its own material, so a red pencil still looks like a pencil.
  const tint = {
    "--osler-ink": colour,
    "--osler-ink-light": shade(colour, "light", 0.42),
    "--osler-ink-dark": shade(colour, "dark", 0.32),
  } as React.CSSProperties;

  const armed = tool !== "none";

  // A tool with no options of its own opens no panel: the eraser, the lasso and
  // the ruler have nothing to set, and a panel with a weight row they ignore
  // would be a row of controls that do not do anything.
  const hasOptions = (id: ToolName) => PEN_TOOLS.some((t) => t.id === id);

  // One switch row. The pressure switch and the finger switch have to look
  // identical, so the shape is written once.
  const switchRow = (label: string, on: boolean, toggle: () => void) => (
    <button
      key={label}
      type="button"
      onClick={toggle}
      aria-pressed={on}
      aria-label={label}
      className={
        "flex w-full items-center justify-between gap-3 rounded-lg px-2 py-1 text-[10px] " +
        (on ? "bg-[rgba(79,140,255,.18)] text-white/85" : "bg-white/5 text-white/55")
      }
    >
      <span>{label}</span>
      <span
        className={
          "h-3 w-6 rounded-full p-0.5 transition-colors " + (on ? "bg-[#4f8cff]" : "bg-white/25")
        }
      >
        <span
          className={
            "block size-2 rounded-full bg-white transition-transform " +
            (on ? "translate-x-3" : "translate-x-0")
          }
        />
      </span>
    </button>
  );

  // The pens sit as one cluster: each slot is only as wide as its own drawing
  // plus this much air on each side, so the row reads as a row of tools rather
  // than eight evenly spaced boxes. The icon tools take a narrower slot and a
  // smaller drawing, which is what separates the two groups.
  const TOOL_SLOT_PAD = 3;
  const ICON_SLOT_PAD = 2.5;

  // One tool button. The slot's width comes from the drawing's own viewBox, so
  // a re-cut drawing sizes itself and the bar's layout follows it.
  const toolButton = (
    t: { id: ToolName; label: string; live: boolean },
    length: number,
    pad: number,
  ) => {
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
        style={{
          width: Math.round(toolSlotWidthAt(t.id, length)) + pad * 2,
          height: ROW_HEIGHT,
          ...(toolColours?.[t.id]
            ? ({ "--osler-ink": toolColours[t.id] } as React.CSSProperties)
            : {}),
        }}
        className={
          "relative grid shrink-0 place-items-center rounded-[14px] " +
          (isArmed
            ? "bg-white/10 text-[#cfe0ff]"
            : t.live
              ? "text-white/70 hover:bg-white/5"
              : "text-white/25")
        }
      >
        <ToolArt name={t.id} size={26} tray={!vertical} trayLength={length} />
      </button>
    );
  };

  // The popover sits above the tool it belongs to, not above the bar: that is
  // what makes it feel attached to the pencil in the hand.

  const pick = (id: ToolName) => {
    if (id === tool) {
      setPopover(false);
      onTool("none");
      return;
    }
    onTool(id);
    setPopover(hasOptions(id));
  };

  React.useEffect(() => {
    if (!popover || !armed) return;
    const place = () => {
      const bar = barRef.current;
      const button = toolRefs.current[tool as ToolName];
      const host = bar?.parentElement;
      if (!bar || !button || !host) return;
      const b = bar.getBoundingClientRect();
      const t = button.getBoundingClientRect();
      const art = button.querySelector("svg");
      const a = art?.getBoundingClientRect();
      const h = host.getBoundingClientRect();
      // Clear the drawing's own tip when it stands out of the tray, and leave a
      // hair of air above the bar when it does not.
      const stand = a ? Math.max(0, Math.round(b.top - a.top)) : 0;
      setPopoverAt({ left: Math.round(t.left + t.width / 2 - h.left), gap: stand + 6 });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [popover, armed, tool, edge, size, colour]);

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
      ref={stageRef}
    >
      <style>{`
        .osler-tool-slot { display: inline-grid; place-items: center; }
        /* The armed tool leaves the tray: it appears at full length above the
           bar, at the slot it came from, and rises into place. */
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
            className="pointer-events-auto flex items-center gap-1.5 rounded-2xl bg-[rgba(28,34,43,.9)] px-2.5 py-1.5 text-[#cfe0ff] shadow-[inset_0_1px_0_rgba(255,255,255,.06),0_8px_24px_rgba(0,0,0,.45)] backdrop-blur"
          >
            <ToolArt name={armed ? (tool as ToolName) : "pen"} size={22} />
            <ChevronDown className="size-3.5" />
          </button>
        ) : (
          <>
          <div
            ref={barRef}
            role="toolbar"
            aria-label={labels.tools.pen}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onScroll={measureOverflow}
            style={{
              maskImage: vertical || compact ? undefined : fadeMask,
              WebkitMaskImage: vertical || compact ? undefined : fadeMask,
            }}
            className={
              "pointer-events-auto relative z-10 flex max-w-[calc(100vw-1rem)] items-center gap-0.5 rounded-[22px] " +
              "bg-[rgba(34,40,50,.88)] px-2 py-[2px] shadow-[inset_0_1px_0_rgba(255,255,255,.07),0_8px_24px_rgba(0,0,0,.45)] backdrop-blur " +
              (vertical
                ? "flex-col overflow-y-auto [scrollbar-width:none]"
                : compact
                  ? "overflow-visible"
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
            <span className="mx-1 h-4 w-px shrink-0 bg-white/[0.06]" aria-hidden />

            {PEN_TOOLS.map((t) => toolButton(t, TRAY_LENGTH, TOOL_SLOT_PAD))}

            {!compact && (
              <>
                <span className="w-1 shrink-0" aria-hidden />
                {ICON_TOOLS.map((t) => toolButton(t, ICON_TRAY_LENGTH, ICON_SLOT_PAD))}

                <span className="mx-1 h-4 w-px shrink-0 bg-white/[0.06]" aria-hidden />

                <div className="grid shrink-0 grid-cols-3 grid-rows-2 gap-1 px-1">
                  {BAR_COLOURS.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => onSettings({ colour: c.hex })}
                      aria-label={c.id}
                      aria-pressed={colour.toLowerCase() === c.hex.toLowerCase()}
                      className={
                        "size-[18px] rounded-full " +
                        (colour.toLowerCase() === c.hex.toLowerCase()
                          ? "ring-2 ring-white/90 ring-offset-2 ring-offset-[rgba(28,34,43)]"
                          : "")
                      }
                      style={{ background: c.hex }}
                    />
                  ))}
                </div>

                <span className="mx-1 h-4 w-px shrink-0 bg-white/[0.06]" aria-hidden />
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
                    <span className="mx-1 h-4 w-px shrink-0 bg-white/[0.06]" aria-hidden />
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
              </>
            )}

            {compact && (
              <button
                type="button"
                onClick={() => setMoreOpen((was) => !was)}
                aria-expanded={moreOpen}
                aria-label={labels.more}
                title={labels.more}
                className="grid size-8 shrink-0 place-items-center rounded-xl text-white/55"
              >
                <ChevronUp className={"size-4 transition-transform " + (moreOpen ? "rotate-180" : "")} />
              </button>
            )}

          </div>

          {compact && moreOpen && (
            <div
              // Placed with an inline style, like the tool popover: a Tailwind
              // arbitrary value cannot carry `calc(100% + 8px)` (calc needs
              // spaces around the +), so the class form silently drops the
              // offset and the panel lands at the bar's top edge and runs off
              // the bottom of the screen.
              style={{ bottom: "calc(100% + 8px)", left: "50%", transform: "translateX(-50%)" }}
              className="pointer-events-auto absolute z-30 flex w-[212px] flex-col gap-2 rounded-2xl bg-[#20262f] p-2.5 shadow-[0_14px_34px_rgba(0,0,0,.5)]"
              role="group"
              aria-label={labels.more}
            >
              <div className="flex flex-wrap items-center gap-0.5">
                {ICON_TOOLS.map((t) => toolButton(t, ICON_TRAY_LENGTH, ICON_SLOT_PAD))}
              </div>
              <div className="grid grid-cols-6 gap-1.5 border-t border-white/10 px-0.5 pt-2">
                {BAR_COLOURS.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => onSettings({ colour: c.hex })}
                    aria-label={c.id}
                    aria-pressed={colour.toLowerCase() === c.hex.toLowerCase()}
                    className={
                      "size-[18px] rounded-full " +
                      (colour.toLowerCase() === c.hex.toLowerCase()
                        ? "ring-2 ring-white/90 ring-offset-2 ring-offset-[rgba(32,38,48)]"
                        : "")
                    }
                    style={{ background: c.hex }}
                  />
                ))}
              </div>
              {meta ? (
                <div className="flex flex-wrap items-center justify-between gap-1 border-t border-white/10 pt-1.5 [&_span]:whitespace-nowrap">
                  <span className="flex items-center gap-0.5">{meta}</span>
                  <button
                    type="button"
                    onClick={() => { setMoreOpen(false); setMinimised(true); }}
                    aria-label={labels.minimise}
                    title={labels.minimise}
                    className="grid size-7 shrink-0 place-items-center rounded-lg text-white/40"
                  >
                    <ChevronDown className="size-3.5" />
                  </button>
                </div>
              ) : null}
            </div>
          )}
          {popover && armed && (
              <div
              style={{
                // The panel clears the armed tool's own tip, so the gap above the
                // bar is the tool's height and not a fixed band of empty space.
                bottom: `calc(100% + ${popoverAt.gap}px)`,
                ...(popoverAt.left === null ? {} : { left: popoverAt.left, transform: "translateX(-50%)" }),
              }}
              className="pointer-events-auto absolute z-30 flex w-[152px] flex-col gap-2 rounded-2xl bg-[#20262f] p-2.5 shadow-[0_14px_34px_rgba(0,0,0,.5)]">
                {/* Only the rows this tool has. The panel is as tall as its own
                    controls, so a tool without a pressure row carries no band
                    where that row would have been. */}
                <div className="grid grid-cols-3 gap-1">
                  {[1, 2, 3].map((w) => (
                    <button
                      key={w}
                      type="button"
                      onClick={() => onSettings({ size: w })}
                      aria-label={`${labels.weight} ${w}`}
                      aria-pressed={size === w}
                      className={
                        "grid h-7 place-items-center rounded-lg " +
                        (size === w ? "bg-white/15" : "")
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
                  <label className="flex items-center gap-2 text-[10px] text-white/60">
                    <span className="w-7 shrink-0 tabular-nums">{Math.round((nibAngle * 180) / Math.PI)}°</span>
                    <input
                      type="range"
                      min={15}
                      max={75}
                      step={5}
                      value={Math.round((nibAngle * 180) / Math.PI)}
                      onChange={(e) => onSettings({ nibAngle: (Number(e.target.value) * Math.PI) / 180 })}
                      aria-label={labels.nibAngle}
                      className="h-1 min-w-0 flex-1 accent-[#4f8cff]"
                    />
                  </label>
                )}
                {(tool === "pen" || tool === "pencil") && (
                  switchRow(labels.pressure, pressure, () => onSettings({ pressure: !pressure }))
                )}
                <div className="border-t border-white/10 pt-1.5">
                  {switchRow(labels.finger, fingerDraws, () => onFingerDraws(!fingerDraws))}
                  <p className="px-1 pt-1 text-[9px] leading-tight text-white/45">{labels.fingerHint}</p>
                </div>
                <label className="flex items-center gap-2 text-[10px] text-white/60">
                  <span className="w-7 shrink-0 tabular-nums">{formatPercent(lang, Math.round(opacity * 100))}</span>
                  <input
                    type="range"
                    min={10}
                    max={100}
                    value={Math.round(opacity * 100)}
                    onChange={(e) => onSettings({ opacity: Number(e.target.value) / 100 })}
                    aria-label={labels.opacity}
                    className="h-1 min-w-0 flex-1 accent-[#4f8cff]"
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
