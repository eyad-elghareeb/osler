"use client";

/**
 * The mark-up bar.
 *
 * One floating pill that the student carries around the document, modelled on
 * Apple's Markup tray: undo and redo, the pens standing in the tray with the
 * armed one lifted out of it, the flat tools, the colour dots, then add and
 * more. The armed pen carries its own colour in its tip and owns the popover
 * above it (weight, opacity, its switches), so nothing opens a second row.
 *
 * The material is the app's own popover surface at 88% with a backdrop blur,
 * so the bar is frosted white in the light theme and graphite in the dark
 * one, and follows a custom palette like every other floating surface. It
 * used to be painted dark in both themes, which read as a foreign object on
 * a light page.
 *
 * Every control here does something. Add opens the things a student can put
 * on the page (a text box, a highlight, the marks list); More holds the
 * finger switch, the bar's dock position and minimise. The bar also drags
 * to any of the four edges, minimises to a chip so the page is never
 * blocked, and on a phone the row keeps only what a thumb reaches for and
 * folds the rest behind a chevron instead of shrinking hit targets.
 *
 * The artwork is not in this file. `ToolArt` owns it and every slot is a
 * fixed square box, so replacing the drawings cannot change the bar's layout.
 */

import * as React from "react";
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Check, ChevronDown, ChevronUp, Highlighter, ListChecks, MoreHorizontal, Plus, Redo2, Type, Undo2 } from "lucide-react";
import { ICON_TRAY_LENGTH, ROW_HEIGHT, TRAY_LENGTH, ToolArt, toolSlotWidthAt, type ToolName } from "./tool-icons";
import { formatPercent } from "@/lib/number-format";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";

export type BarTool = "none" | ToolName;
export type BarEdge = "bottom" | "top" | "left" | "right";

/**
 * The one material every floating surface over a document shares: the bar,
 * its popovers, the marks panel and the selection pill. Semantic tokens, so
 * light, dark and custom palettes all get their own frosted surface instead
 * of a hardcoded dark slab.
 */
export const BAR_MATERIAL =
  "border border-border/70 bg-popover/88 text-popover-foreground shadow-[0_1px_2px_rgba(0,0,0,.06),0_16px_40px_rgba(0,0,0,.18)] backdrop-blur-[20px] backdrop-saturate-[180%] dark:shadow-[inset_0_1px_0_rgba(255,255,255,.08),0_16px_40px_rgba(0,0,0,.55)]";

/** A quiet icon button inside the bar: 36px, lifts on press, visible focus. */
const BAR_BUTTON =
  "grid size-9 shrink-0 place-items-center rounded-xl text-foreground/60 outline-none transition-[background-color,color,transform] duration-150 hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring active:scale-95 disabled:pointer-events-none disabled:opacity-30 motion-reduce:transition-none motion-reduce:active:scale-100";

export interface BarColour {
  id: string;
  hex: string;
}

/** The colours the student can reach without leaving the pencil. The id is
 *  the i18n suffix (`pdf.reader.colour.<id>`), never shown raw. */
export const BAR_COLOURS: BarColour[] = [
  { id: "ink", hex: "#1f2329" },
  { id: "blue", hex: "#2f6fed" },
  { id: "green", hex: "#1f9d55" },
  { id: "amber", hex: "#f2b01e" },
  { id: "coral", hex: "#e2564b" },
  { id: "violet", hex: "#8b5cf6" },
];

/** The pens, left to right. */
const PEN_TOOLS: ToolName[] = ["pen", "chisel", "mono", "marker", "pencil"];

/** The tools drawn as line icons rather than pens. They do a different job,
 *  so they sit together on the right of the pens and are drawn a step
 *  smaller. */
const ICON_TOOLS: ToolName[] = ["eraser", "lasso", "ruler", "pan", "text"];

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
  /** Each pen's own ink colour, so every tip in the tray shows the colour
   *  that pen will draw with rather than the one in the hand. */
  toolColours?: Partial<Record<ToolName, string>>;
  /** Whether a finger draws, and the switch that changes it. Global, not per
   *  pen: it is about the hand, not the tool. */
  fingerDraws: boolean;
  onFingerDraws: (on: boolean) => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  /** Open or close the document's marks list, from the Add menu. */
  onToggleMarks?: () => void;
  /** Zoom, fit and the page counter. Kept at the far end so a tool leads. */
  meta?: React.ReactNode;
  /** Labels, already translated. */
  labels: {
    toolbar: string;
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
    add: string;
    addText: string;
    addHighlight: string;
    marks: string;
    customColour: string;
    colours: Record<string, string>;
    barPosition: string;
    dock: Record<BarEdge, string>;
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
  const { tool, onTool, settings, onSettings, toolColours, fingerDraws, onFingerDraws, canUndo, canRedo, onUndo, onRedo, onToggleMarks, meta, labels } = props;
  const { colour, size, opacity, pressure, nibAngle } = settings;

  const [edge, setEdge] = React.useState<BarEdge>("bottom");
  const [minimised, setMinimised] = React.useState(false);
  const [popover, setPopover] = React.useState(false);
  const [menu, setMenu] = React.useState<"add" | "more" | null>(null);
  // On a narrow screen the full row is ~760px of controls: it used to scroll
  // inside the pill with a fade, which put a sliced colour dot at the edge
  // and hid the rest behind a gesture nothing announced. Below this width
  // the row carries only what a thumb reaches for — undo, redo, the pens —
  // and the chevron opens the rest. Everything is one tap away either way;
  // nothing is ever half off the edge.
  const [compact, setCompact] = React.useState(false);
  const [moreOpen, setMoreOpen] = React.useState(false);
  const stageRef = React.useRef<HTMLDivElement>(null);
  const barRef = React.useRef<HTMLDivElement>(null);
  const toolRefs = React.useRef<Partial<Record<ToolName, HTMLButtonElement | null>>>({});
  // Where the panel sits: over the tool it belongs to, and just clear of that
  // tool's own tip. Both are measured from the bar rather than assumed, so a
  // re-cut drawing that stands taller moves the panel up with it and no band
  // of empty bar is left under the panel.
  const [popoverAt, setPopoverAt] = React.useState<{ left: number | null; gap: number }>({ left: null, gap: 24 });
  const drag = React.useRef<{ x: number; y: number; moved: boolean } | null>(null);

  // A row that scrolls has to look scrollable. A dot cut off at the edge
  // reads as a broken bar, so each end that has more behind it fades out.
  const [overflowing, setOverflowing] = React.useState({ start: false, end: false, rtl: false });
  // The row's own budget is the width of the surface it floats on, measured
  // rather than assumed, so a split view or a small phone both get the
  // compact row without a breakpoint guessing at it.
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

  // A press anywhere else on the page puts the panels away, the way every
  // Apple popover behaves; Escape does the same from the keyboard.
  React.useEffect(() => {
    if (!menu && !popover && !moreOpen) return;
    const onDown = (event: PointerEvent) => {
      if (!(event.target as HTMLElement).closest("[data-osler-bar-ui]")) {
        setMenu(null);
        setPopover(false);
        setMoreOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenu(null);
        setPopover(false);
        setMoreOpen(false);
      }
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menu, popover, moreOpen]);

  // The tip of every tool takes the armed colour; the rest of the artwork
  // keeps its own material, so a red pencil still looks like a pencil.
  const tint = {
    "--osler-ink": colour,
    "--osler-ink-light": shade(colour, "light", 0.42),
    "--osler-ink-dark": shade(colour, "dark", 0.32),
  } as React.CSSProperties;

  const armed = tool !== "none";
  const vertical = edge === "left" || edge === "right";

  // A tool with no options of its own opens no panel: the eraser, the lasso
  // and the ruler have nothing to set, and a panel with a weight row they
  // ignore would be a row of controls that do not do anything.
  const hasOptions = (id: ToolName) => PEN_TOOLS.includes(id);

  const pick = (id: ToolName) => {
    haptic("selection");
    setMenu(null);
    if (id === tool) {
      setPopover(false);
      onTool("none");
      return;
    }
    onTool(id);
    setPopover(hasOptions(id));
  };

  // One switch row, Apple-sized: a 36x20 track whose knob travels towards
  // the inline end, so it flips with the writing direction instead of
  // sliding out of its own track in Arabic.
  const switchRow = (label: string, on: boolean, toggle: () => void) => (
    <button
      key={label}
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      onClick={() => {
        haptic("light");
        toggle();
      }}
      className={cn(
        "flex w-full items-center justify-between gap-3 rounded-[10px] px-2.5 py-2 text-start text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
        on ? "bg-primary/12 text-foreground" : "bg-foreground/[0.04] text-foreground/70 hover:bg-foreground/[0.07]",
      )}
    >
      <span>{label}</span>
      <span
        aria-hidden
        className={cn(
          "flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors duration-200 motion-reduce:transition-none",
          on ? "bg-primary" : "bg-foreground/20",
        )}
      >
        <span
          className={cn(
            "size-4 rounded-full bg-white shadow-[0_1px_3px_rgba(0,0,0,.3)] transition-transform duration-200 motion-reduce:transition-none",
            on && "translate-x-4 rtl:-translate-x-4",
          )}
        />
      </span>
    </button>
  );

  // The pens sit as one cluster: each slot is only as wide as its own
  // drawing plus this much air on each side, so the row reads as a row of
  // tools rather than eight evenly spaced boxes. The icon tools take a
  // narrower slot and a smaller drawing, which is what separates the two
  // groups.
  const TOOL_SLOT_PAD = 3;
  const ICON_SLOT_PAD = 2.5;

  // One tool button. The slot's width comes from the drawing's own viewBox,
  // so a re-cut drawing sizes itself and the bar's layout follows it. The
  // armed tool lifts out of the tray on a soft wash, the way the selected
  // pen stands taller than its neighbours in Apple's tray.
  const toolButton = (id: ToolName, length: number, pad: number) => {
    const isArmed = tool === id;
    return (
      <button
        key={id}
        ref={(el) => { toolRefs.current[id] = el; }}
        type="button"
        onClick={() => pick(id)}
        aria-pressed={isArmed}
        aria-label={labels.tools[id]}
        title={labels.tools[id]}
        style={{
          width: Math.round(toolSlotWidthAt(id, length)) + pad * 2,
          height: ROW_HEIGHT + 6,
          // Pens take their ink colour in the tip; the flat tools are
          // line icons and take the button's own colour, so they stay
          // quiet grey until armed instead of turning ink-blue.
          ...(toolColours?.[id]
            ? ({ "--osler-ink": toolColours[id] } as React.CSSProperties)
            : PEN_TOOLS.includes(id)
              ? {}
              : ({ "--osler-ink": "currentColor" } as React.CSSProperties)),
        }}
        className={cn(
          "relative grid shrink-0 place-items-center rounded-[14px] outline-none transition-[background-color,transform,color] duration-200 focus-visible:ring-2 focus-visible:ring-ring active:scale-95 motion-reduce:transition-none motion-reduce:active:scale-100",
          isArmed
            ? "-translate-y-[3px] bg-foreground/[0.09] text-foreground shadow-[inset_0_1px_0_rgba(255,255,255,.25)] motion-reduce:translate-y-0"
            : "text-foreground/55 hover:bg-foreground/[0.05] hover:text-foreground/80",
        )}
      >
        <ToolArt name={id} size={26} tray={!vertical} trayLength={length} />
      </button>
    );
  };

  // The colour dots, plus the colour wheel Apple puts at the end of the
  // row: any colour the student wants, through the platform picker.
  const colourDots = (cols: string) => (
    <div className={cn("grid shrink-0 gap-1.5 px-1", cols)} role="group" aria-label={labels.customColour}>
      {BAR_COLOURS.map((c) => {
        const selected = colour.toLowerCase() === c.hex.toLowerCase();
        const name = labels.colours[c.id] ?? c.id;
        return (
          <button
            key={c.id}
            type="button"
            onClick={() => {
              haptic("selection");
              onSettings({ colour: c.hex });
            }}
            aria-label={name}
            title={name}
            aria-pressed={selected}
            className={cn(
              "size-5 rounded-full outline-none transition-transform duration-150 focus-visible:ring-2 focus-visible:ring-ring active:scale-90 motion-reduce:transition-none",
              selected && "ring-2 ring-foreground/70 ring-offset-2 ring-offset-[var(--popover)]",
            )}
            style={{ background: c.hex }}
          />
        );
      })}
      <label
        title={labels.customColour}
        className="relative size-5 cursor-pointer rounded-full outline-none transition-transform duration-150 focus-within:ring-2 focus-within:ring-ring active:scale-90 motion-reduce:transition-none"
        style={{
          background:
            "conic-gradient(#e2564b,#f2b01e,#1f9d55,#2f6fed,#8b5cf6,#e2564b)",
        }}
      >
        <input
          type="color"
          aria-label={labels.customColour}
          value={/^#[0-9a-f]{6}$/i.test(colour) ? colour : "#2f6fed"}
          onChange={(event) => onSettings({ colour: event.target.value })}
          className="absolute inset-0 size-full cursor-pointer opacity-0"
        />
      </label>
    </div>
  );

  // A menu row: icon, label, and a check when it names the current state.
  const menuRow = (
    key: string,
    icon: React.ReactNode,
    label: string,
    action: () => void,
    checked?: boolean,
  ) => (
    <button
      key={key}
      type="button"
      role={checked === undefined ? "menuitem" : "menuitemradio"}
      aria-checked={checked}
      onClick={() => {
        haptic("light");
        action();
      }}
      className="flex w-full items-center gap-2.5 rounded-[10px] px-2.5 py-2 text-start text-[13px] font-medium text-foreground/85 outline-none transition-colors hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="grid size-5 shrink-0 place-items-center text-foreground/55">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {checked ? <Check className="size-4 shrink-0 text-primary" aria-hidden /> : null}
    </button>
  );

  const addMenu = (
    <div role="menu" aria-label={labels.add} className="flex w-full min-w-52 flex-col p-1.5">
      {menuRow("text", <Type className="size-[18px]" />, labels.addText, () => {
        setMenu(null);
        setMoreOpen(false);
        onTool("text");
      })}
      {menuRow("highlight", <Highlighter className="size-[18px]" />, labels.addHighlight, () => {
        setMenu(null);
        setMoreOpen(false);
        onTool("marker");
        setPopover(true);
      })}
      {onToggleMarks
        ? menuRow("marks", <ListChecks className="size-[18px]" />, labels.marks, () => {
            setMenu(null);
            setMoreOpen(false);
            onToggleMarks();
          })
        : null}
    </div>
  );

  const moreMenu = (
    <div role="menu" aria-label={labels.more} className="flex w-56 flex-col gap-1 p-1.5">
      {switchRow(labels.finger, fingerDraws, () => onFingerDraws(!fingerDraws))}
      <p className="px-2.5 pb-1 text-[11px] leading-snug text-foreground/50">{labels.fingerHint}</p>
      <div className="border-t border-border/70 pt-1" role="group" aria-label={labels.barPosition}>
        <p className="px-2.5 pb-0.5 pt-1 text-[11px] font-semibold uppercase tracking-wide text-foreground/45">
          {labels.barPosition}
        </p>
        {(
          [
            ["bottom", ArrowDown],
            ["top", ArrowUp],
            ["left", ArrowLeft],
            ["right", ArrowRight],
          ] as [BarEdge, typeof ArrowDown][]
        ).map(([dock, DockIcon]) =>
          menuRow(
            dock,
            <DockIcon className="size-[18px]" aria-hidden />,
            labels.dock[dock],
            () => {
              setEdge(dock);
              setMenu(null);
            },
            edge === dock,
          ),
        )}
      </div>
      <div className="border-t border-border/70 pt-1">
        {menuRow("minimise", <ChevronDown className="size-[18px]" />, labels.minimise, () => {
          setMenu(null);
          setMoreOpen(false);
          setMinimised(true);
        })}
      </div>
    </div>
  );

  // The popover sits above the tool it belongs to, not above the bar: that
  // is what makes it feel attached to the pencil in the hand. Docked at the
  // top it hangs below the bar instead, and docked at a side it opens
  // towards the page, so it is never off the edge it was docked to.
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
      // Clear the drawing's own tip when it stands out of the tray, and
      // leave a hair of air above the bar when it does not.
      const stand = a ? Math.max(0, Math.round(b.top - a.top)) : 0;
      setPopoverAt({ left: Math.round(t.left + t.width / 2 - h.left), gap: stand + 8 });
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

  // Arrow keys walk the tray the way they walk every Apple toolbar, in the
  // reading direction, skipping anything disabled.
  const onBarKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    const buttons = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"),
    );
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (index < 0) return;
    event.preventDefault();
    const rtl = getComputedStyle(event.currentTarget).direction === "rtl";
    const forward =
      event.key === "ArrowDown" || (event.key === "ArrowRight" && !rtl) || (event.key === "ArrowLeft" && rtl);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? buttons.length - 1
          : (index + (forward ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next]?.focus();
  };

  const fade = 18;
  const fadeTo = overflowing.rtl ? "to left" : "to right";
  const fadeMask = !overflowing.start && !overflowing.end
    ? undefined
    : overflowing.start && overflowing.end
      ? `linear-gradient(${fadeTo}, transparent 0, #000 ${fade}px, #000 calc(100% - ${fade}px), transparent 100%)`
      : overflowing.start
        ? `linear-gradient(${fadeTo}, transparent 0, #000 ${fade}px)`
        : `linear-gradient(${fadeTo}, #000 calc(100% - ${fade}px), transparent 100%)`;

  // Docked at the bottom the bar floats above whatever owns the screen's
  // bottom edge — on a phone that is the tab capsule, which used to sit on
  // top of the tray and hide it. `--osler-float-bottom` is that resting
  // line; on desktop it is 0 and the bar keeps its 12px of air.
  const edgeStyle: React.CSSProperties =
    edge === "bottom"
      ? { insetInline: 0, bottom: "calc(var(--osler-float-bottom, 0px) + 0.75rem)", justifyContent: "center" }
      : edge === "top"
        ? { insetInline: 0, top: "0.75rem", justifyContent: "center" }
        : edge === "left"
          ? { insetBlock: 0, left: "0.75rem", alignItems: "center" }
          : { insetBlock: 0, right: "0.75rem", alignItems: "center" };

  // Where an anchored panel opens, given the dock: away from the edge the
  // bar is docked to, never off it.
  const panelStyle = (align: "centre" | "end"): React.CSSProperties => {
    if (edge === "top") {
      return align === "centre"
        ? { top: "calc(100% + 8px)", left: "50%", transform: "translateX(-50%)" }
        : { top: "calc(100% + 8px)", insetInlineEnd: 8 };
    }
    if (vertical) {
      return edge === "left"
        ? { left: "calc(100% + 8px)", top: "50%", transform: "translateY(-50%)" }
        : { right: "calc(100% + 8px)", top: "50%", transform: "translateY(-50%)" };
    }
    return align === "centre"
      ? { bottom: "calc(100% + 8px)", left: "50%", transform: "translateX(-50%)" }
      : { bottom: "calc(100% + 8px)", insetInlineEnd: 8 };
  };

  const divider = vertical ? (
    <span className="my-1 h-px w-5 shrink-0 bg-border/80" aria-hidden />
  ) : (
    <span className="mx-1 h-5 w-px shrink-0 bg-border/80" aria-hidden />
  );

  return (
    <div
      className="pointer-events-none absolute inset-0 z-10"
      style={tint}
      data-osler-stage=""
      ref={stageRef}
    >
      <style>{`
        .osler-tool-slot { display: inline-grid; place-items: center; }
        /* The artwork brings its own size: a standing tool is drawn at the
           tray length, which is taller than the row, and the bar crops its
           foot. A blanket width/height here would size it to the row
           instead and the tray crop would never happen. */
        .osler-tool-slot > svg { display: block; }
      `}</style>
      <div className="absolute flex p-2" style={{ position: "absolute", ...edgeStyle }}>
        {minimised ? (
          <button
            type="button"
            data-osler-bar-ui=""
            onClick={() => setMinimised(false)}
            aria-label={labels.expand}
            title={labels.expand}
            className={cn(
              BAR_MATERIAL,
              "pointer-events-auto flex items-center gap-1.5 rounded-2xl px-3 py-2 text-foreground/70 outline-none transition-transform duration-150 focus-visible:ring-2 focus-visible:ring-ring active:scale-95 motion-reduce:transition-none",
            )}
          >
            <ToolArt name={armed ? (tool as ToolName) : "pen"} size={22} />
            <ChevronDown className="size-4" aria-hidden />
          </button>
        ) : (
          <div className="relative flex">
            <div
              ref={barRef}
              role="toolbar"
              aria-label={labels.toolbar}
              data-osler-bar-ui=""
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onKeyDown={onBarKeyDown}
              onScroll={measureOverflow}
              style={{
                maskImage: vertical || compact ? undefined : fadeMask,
                WebkitMaskImage: vertical || compact ? undefined : fadeMask,
              }}
              className={cn(
                BAR_MATERIAL,
                "pointer-events-auto relative z-10 flex max-w-[calc(100vw-1rem)] items-center gap-0.5 rounded-[24px] px-2 py-1",
                vertical
                  ? "max-h-full flex-col overflow-y-auto [scrollbar-width:none]"
                  : compact
                    ? "overflow-visible"
                    : "overflow-x-auto [scrollbar-width:none]",
              )}
            >
              <button
                type="button"
                onClick={onUndo}
                disabled={!canUndo}
                aria-label={labels.undo}
                title={labels.undo}
                className={BAR_BUTTON}
              >
                <Undo2 className="size-[18px]" aria-hidden />
              </button>
              <button
                type="button"
                onClick={onRedo}
                disabled={!canRedo}
                aria-label={labels.redo}
                title={labels.redo}
                className={BAR_BUTTON}
              >
                <Redo2 className="size-[18px]" aria-hidden />
              </button>
              {divider}

              {PEN_TOOLS.map((id) => toolButton(id, TRAY_LENGTH, TOOL_SLOT_PAD))}

              {!compact && (
                <>
                  <span className="w-1 shrink-0" aria-hidden />
                  {ICON_TOOLS.map((id) => toolButton(id, ICON_TRAY_LENGTH, ICON_SLOT_PAD))}

                  {divider}
                  {colourDots("grid-cols-4 grid-rows-2")}
                  {divider}
                  <button
                    type="button"
                    onClick={() => {
                      setPopover(false);
                      setMenu(menu === "add" ? null : "add");
                    }}
                    aria-haspopup="menu"
                    aria-expanded={menu === "add"}
                    aria-label={labels.add}
                    title={labels.add}
                    className={cn(BAR_BUTTON, menu === "add" && "bg-foreground/[0.09] text-foreground")}
                  >
                    <Plus className="size-5" aria-hidden />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setPopover(false);
                      setMenu(menu === "more" ? null : "more");
                    }}
                    aria-haspopup="menu"
                    aria-expanded={menu === "more"}
                    aria-label={labels.more}
                    title={labels.more}
                    className={cn(BAR_BUTTON, menu === "more" && "bg-foreground/[0.09] text-foreground")}
                  >
                    <MoreHorizontal className="size-5" aria-hidden />
                  </button>
                  {meta ? (
                    <>
                      {divider}
                      <span className="flex shrink-0 items-center gap-0.5 px-1">{meta}</span>
                    </>
                  ) : null}
                </>
              )}

              {compact && (
                <button
                  type="button"
                  onClick={() => setMoreOpen((was) => !was)}
                  aria-expanded={moreOpen}
                  aria-label={labels.more}
                  title={labels.more}
                  className={cn(BAR_BUTTON, moreOpen && "bg-foreground/[0.09] text-foreground")}
                >
                  <ChevronUp
                    className={cn("size-5 transition-transform duration-200 motion-reduce:transition-none", moreOpen && "rotate-180")}
                    aria-hidden
                  />
                </button>
              )}
            </div>

            {menu && !compact && (
              <div
                data-osler-bar-ui=""
                style={panelStyle("end")}
                className={cn(BAR_MATERIAL, "pointer-events-auto absolute z-30 rounded-[20px]")}
              >
                {menu === "add" ? addMenu : moreMenu}
              </div>
            )}

            {compact && moreOpen && (
              <div
                data-osler-bar-ui=""
                // Placed with an inline style, like the tool popover: a
                // Tailwind arbitrary value cannot carry `calc(100% + 8px)`
                // (calc needs spaces around the +), so the class form
                // silently drops the offset and the panel lands at the
                // bar's top edge and runs off the bottom of the screen.
                style={panelStyle("centre")}
                className={cn(
                  BAR_MATERIAL,
                  "pointer-events-auto absolute z-30 flex w-[248px] max-w-[calc(100vw-1.5rem)] flex-col gap-2 rounded-[20px] p-2.5",
                )}
                role="group"
                aria-label={labels.more}
              >
                <div className="flex flex-wrap items-center gap-0.5">
                  {ICON_TOOLS.map((id) => toolButton(id, ICON_TRAY_LENGTH, ICON_SLOT_PAD))}
                </div>
                <div className="border-t border-border/70 pt-2">{colourDots("grid-cols-7")}</div>
                <div className="border-t border-border/70 pt-1">
                  {addMenu}
                  {switchRow(labels.finger, fingerDraws, () => onFingerDraws(!fingerDraws))}
                </div>
                {meta ? (
                  <div className="flex flex-wrap items-center justify-between gap-1 border-t border-border/70 pt-1.5 [&_span]:whitespace-nowrap">
                    <span className="flex items-center gap-0.5">{meta}</span>
                    <button
                      type="button"
                      onClick={() => { setMoreOpen(false); setMinimised(true); }}
                      aria-label={labels.minimise}
                      title={labels.minimise}
                      className={BAR_BUTTON}
                    >
                      <ChevronDown className="size-5" aria-hidden />
                    </button>
                  </div>
                ) : null}
              </div>
            )}

            {popover && armed && (
              <div
                data-osler-bar-ui=""
                style={
                  vertical || edge === "top"
                    ? panelStyle("centre")
                    : {
                        // The panel clears the armed tool's own tip, so the
                        // gap above the bar is the tool's height and not a
                        // fixed band of empty space.
                        bottom: `calc(100% + ${popoverAt.gap}px)`,
                        ...(popoverAt.left === null
                          ? { left: "50%", transform: "translateX(-50%)" }
                          : { left: popoverAt.left, transform: "translateX(-50%)" }),
                      }
                }
                className={cn(
                  BAR_MATERIAL,
                  "pointer-events-auto absolute z-30 flex w-[176px] flex-col gap-2 rounded-[20px] p-2.5",
                )}
              >
                {/* Only the rows this tool has. The panel is as tall as its
                    own controls, so a tool without a pressure row carries
                    no band where that row would have been. */}
                <div className="grid grid-cols-3 gap-1" role="group" aria-label={labels.weight}>
                  {[1, 2, 3].map((w) => (
                    <button
                      key={w}
                      type="button"
                      onClick={() => onSettings({ size: w })}
                      aria-label={`${labels.weight} ${w}`}
                      aria-pressed={size === w}
                      className={cn(
                        "grid h-9 place-items-center rounded-[10px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                        size === w ? "bg-foreground/[0.1]" : "hover:bg-foreground/[0.05]",
                      )}
                    >
                      <span
                        className="block rounded-full"
                        style={{ width: 4 + w * 3, height: 4 + w * 3, background: colour }}
                      />
                    </button>
                  ))}
                </div>
                {tool === "chisel" && (
                  <label className="flex items-center gap-2 px-1 text-xs text-foreground/65">
                    <span className="w-9 shrink-0 tabular-nums">
                      {Math.round((nibAngle * 180) / Math.PI)}°
                    </span>
                    <input
                      type="range"
                      min={15}
                      max={75}
                      step={5}
                      value={Math.round((nibAngle * 180) / Math.PI)}
                      onChange={(e) => onSettings({ nibAngle: (Number(e.target.value) * Math.PI) / 180 })}
                      aria-label={labels.nibAngle}
                      className="h-1.5 min-w-0 flex-1 accent-primary"
                    />
                  </label>
                )}
                {(tool === "pen" || tool === "pencil") &&
                  switchRow(labels.pressure, pressure, () => onSettings({ pressure: !pressure }))}
                <label className="flex items-center gap-2 px-1 text-xs text-foreground/65">
                  <span className="w-9 shrink-0 tabular-nums">
                    {formatPercent(lang, Math.round(opacity * 100))}
                  </span>
                  <input
                    type="range"
                    min={10}
                    max={100}
                    value={Math.round(opacity * 100)}
                    onChange={(e) => onSettings({ opacity: Number(e.target.value) / 100 })}
                    aria-label={labels.opacity}
                    className="h-1.5 min-w-0 flex-1 accent-primary"
                  />
                </label>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
