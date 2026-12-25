"use client";

/**
 * The mark-up bar: one floating pill at the bottom of the page, in
 * Osler's popover material, carrying exactly what Eyad settled on —
 * pen, highlighter, eraser, text; undo (no redo); preset colours plus a
 * custom picker. It floats over the document and never takes layout
 * from it: the page scrolls under it and the bar is the only chrome at
 * the bottom.
 *
 * Drawing is touch-exclusive while a tool is armed, so the bar is also
 * the scroll switch: tap the armed tool again to put it down and the
 * finger scrolls again. The hint in the more menu says so, because a
 * gesture nobody is told about is a gesture nobody finds.
 */

import * as React from "react";
import { ReaderIcon, ToolArt, type ToolName } from "./tool-icons";
import { formatPercent } from "@/lib/number-format";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";

export type BarTool = "none" | ToolName;

export const BAR_MATERIAL =
  "border border-border/70 bg-popover/88 text-popover-foreground shadow-[0_1px_2px_rgba(0,0,0,.06),0_16px_40px_rgba(0,0,0,.18)] backdrop-blur-[20px] backdrop-saturate-[180%] dark:shadow-[inset_0_1px_0_rgba(255,255,255,.08),0_16px_40px_rgba(0,0,0,.55)]";

/** One button size for the whole bar: a 44px target, the size a finger
 *  can hit without aiming, at every width. */
const BAR_BUTTON =
  "relative grid size-11 shrink-0 place-items-center rounded-[14px] text-foreground/60 outline-none transition-[background-color,color,transform] duration-150 hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring active:scale-95 disabled:pointer-events-none disabled:opacity-30 motion-reduce:transition-none motion-reduce:active:scale-100";

export interface BarColour {
  id: string;
  hex: string;
}

export const BAR_COLOURS: BarColour[] = [
  { id: "ink", hex: "#1f2329" },
  { id: "blue", hex: "#2f6fed" },
  { id: "green", hex: "#1f9d55" },
  { id: "amber", hex: "#f2b01e" },
  { id: "coral", hex: "#e2564b" },
  { id: "violet", hex: "#8b5cf6" },
];

/** The four tools, in the order a hand reaches for them. */
const TOOLS: ToolName[] = ["pen", "marker", "eraser", "text"];
/** Tools with weight/opacity options behind a second tap. */
const OPTION_TOOLS: ToolName[] = ["pen", "marker"];

export interface BarSettings {
  colour: string;
  size: number;
  opacity: number;
}

interface AnnotationsBarProps {
  tool: BarTool;
  onTool: (tool: BarTool) => void;
  settings: BarSettings;
  onSettings: (patch: Partial<BarSettings>) => void;
  toolColours?: Partial<Record<ToolName, string>>;
  canUndo: boolean;
  onUndo: () => void;
  onToggleMarks?: () => void;
  labels: {
    toolbar: string;
    undo: string;
    weight: string;
    opacity: string;
    minimise: string;
    expand: string;
    more: string;
    marks: string;
    customColour: string;
    colours: Record<string, string>;
    scrollHint: string;
    tools: Record<ToolName, string>;
  };
}

export function AnnotationsBar(props: AnnotationsBarProps) {
  const { lang } = useI18n();
  const { tool, onTool, settings, onSettings, toolColours, canUndo, onUndo, onToggleMarks, labels } = props;
  const { colour, size, opacity } = settings;

  const [minimised, setMinimised] = React.useState(false);
  const [popover, setPopover] = React.useState(false);
  const [menu, setMenu] = React.useState(false);
  const [palette, setPalette] = React.useState(false);
  const [compact, setCompact] = React.useState(false);
  const stageRef = React.useRef<HTMLDivElement>(null);
  const toolRefs = React.useRef<Partial<Record<ToolName, HTMLButtonElement | null>>>({});
  const [popoverLeft, setPopoverLeft] = React.useState<number | null>(null);

  React.useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => setCompact(el.clientWidth > 0 && el.clientWidth < 620);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  React.useEffect(() => {
    if (!menu && !popover && !palette) return;
    const onDown = (event: PointerEvent) => {
      if (!(event.target as HTMLElement).closest("[data-osler-bar-ui]")) {
        setMenu(false);
        setPopover(false);
        setPalette(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenu(false);
        setPopover(false);
        setPalette(false);
      }
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menu, popover, palette]);

  const armed = tool !== "none";

  const pick = (id: ToolName) => {
    haptic("selection");
    setMenu(false);
    setPalette(false);
    if (id === tool) {
      // Tapping the armed pen or marker again opens its options; tapping
      // a third time puts it down, and putting it down is how the finger
      // goes back to scrolling. Eraser and text have no options, so the
      // second tap puts them straight down.
      if (OPTION_TOOLS.includes(id) && !popover) setPopover(true);
      else {
        setPopover(false);
        onTool("none");
      }
      return;
    }
    onTool(id);
    setPopover(false);
  };

  const toolButton = (id: ToolName) => {
    const isArmed = tool === id;
    const ink = toolColours?.[id];
    return (
      <button
        key={id}
        ref={(el) => { toolRefs.current[id] = el; }}
        type="button"
        onClick={() => pick(id)}
        aria-pressed={isArmed}
        aria-label={labels.tools[id]}
        title={labels.tools[id]}
        style={ink ? ({ "--osler-ink": ink } as React.CSSProperties) : undefined}
        className={cn(
          BAR_BUTTON,
          isArmed &&
            "bg-primary/12 text-foreground shadow-[inset_0_0_0_1px_var(--border-strong,rgba(0,0,0,.12))] hover:bg-primary/15",
        )}
      >
        <ToolArt name={id} size={23} />
        {isArmed && ink ? (
          <span aria-hidden className="absolute bottom-1 size-1.5 rounded-full" style={{ background: ink }} />
        ) : null}
      </button>
    );
  };

  const colourDots = (
    <div className="flex shrink-0 items-center gap-1.5 px-1" role="group" aria-label={labels.customColour}>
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
              "size-6 shrink-0 rounded-full outline-none transition-transform duration-150 focus-visible:ring-2 focus-visible:ring-ring active:scale-90 motion-reduce:transition-none",
              selected && "ring-2 ring-foreground/70 ring-offset-2 ring-offset-[var(--popover)]",
            )}
            style={{ background: c.hex }}
          />
        );
      })}
      <label
        title={labels.customColour}
        className="relative grid size-6 shrink-0 cursor-pointer place-items-center rounded-full text-white outline-none transition-transform duration-150 focus-within:ring-2 focus-within:ring-ring active:scale-90 motion-reduce:transition-none"
        style={{ background: "conic-gradient(#e2564b,#f2b01e,#1f9d55,#2f6fed,#8b5cf6,#e2564b)" }}
      >
        <ReaderIcon name="plus" size={13} />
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

  const menuRow = (key: string, icon: React.ReactNode, label: string, action: () => void) => (
    <button
      key={key}
      type="button"
      role="menuitem"
      onClick={() => {
        haptic("light");
        action();
      }}
      className="flex w-full items-center gap-2.5 rounded-[10px] px-2.5 py-2 text-start text-[13px] font-medium text-foreground/85 outline-none transition-colors hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="grid size-5 shrink-0 place-items-center text-foreground/55">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
    </button>
  );

  const moreMenu = (
    <div role="menu" aria-label={labels.more} className="flex w-64 max-w-[calc(100vw-1.5rem)] flex-col gap-1 p-1.5">
      <p className="px-2.5 py-1 text-[11px] leading-snug text-foreground/50">{labels.scrollHint}</p>
      {onToggleMarks
        ? menuRow("marks", <ReaderIcon name="marks" size={18} />, labels.marks, () => {
            setMenu(false);
            onToggleMarks();
          })
        : null}
      <div className="border-t border-border/70 pt-1">
        {menuRow("minimise", <ReaderIcon name="minimise" size={18} />, labels.minimise, () => {
          setMenu(false);
          setMinimised(true);
        })}
      </div>
    </div>
  );

  // The options panel sits over the tool it belongs to.
  React.useEffect(() => {
    if (!popover || !armed) return;
    const place = () => {
      const button = toolRefs.current[tool as ToolName];
      const host = stageRef.current;
      if (!button || !host) return;
      const t = button.getBoundingClientRect();
      const h = host.getBoundingClientRect();
      setPopoverLeft(Math.round(t.left + t.width / 2 - h.left));
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [popover, armed, tool, size, colour]);

  const onBarKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const buttons = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"),
    );
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (index < 0) return;
    event.preventDefault();
    const rtl = getComputedStyle(event.currentTarget).direction === "rtl";
    const forward = event.key === "ArrowRight" ? !rtl : rtl;
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? buttons.length - 1
          : (index + (forward ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next]?.focus();
  };

  const divider = <span className="mx-0.5 h-6 w-px shrink-0 bg-border/80" aria-hidden />;

  return (
    <div
      className="pointer-events-none absolute inset-0 z-10"
      style={{ "--osler-ink": colour } as React.CSSProperties}
      data-osler-stage=""
      ref={stageRef}
    >
      <div
        className="absolute inset-x-0 flex justify-center px-2"
        style={{ bottom: "calc(var(--osler-float-bottom, 0px) + max(0.625rem, env(safe-area-inset-bottom, 0px)))" }}
      >
        {minimised ? (
          <button
            type="button"
            data-osler-bar-ui=""
            onClick={() => setMinimised(false)}
            aria-label={labels.expand}
            title={labels.expand}
            className={cn(
              BAR_MATERIAL,
              "pointer-events-auto flex size-11 items-center justify-center rounded-full text-foreground/70 outline-none transition-transform duration-150 focus-visible:ring-2 focus-visible:ring-ring active:scale-95 motion-reduce:transition-none",
            )}
          >
            <ToolArt name={armed ? (tool as ToolName) : "pen"} size={22} />
          </button>
        ) : (
          <div className="relative flex">
            <div
              role="toolbar"
              aria-label={labels.toolbar}
              data-osler-bar-ui=""
              onKeyDown={onBarKeyDown}
              className={cn(
                BAR_MATERIAL,
                "pointer-events-auto relative z-10 flex max-w-[calc(100vw-1rem)] items-center gap-0.5 rounded-[20px] px-1.5 py-1",
              )}
            >
              <button type="button" onClick={onUndo} disabled={!canUndo} aria-label={labels.undo} title={labels.undo} className={BAR_BUTTON}>
                <ReaderIcon name="undo" size={22} />
              </button>
              {divider}
              {TOOLS.map(toolButton)}
              {divider}
              {compact ? (
                <button
                  type="button"
                  onClick={() => {
                    setMenu(false);
                    setPalette((was) => !was);
                  }}
                  aria-haspopup="true"
                  aria-expanded={palette}
                  aria-label={labels.customColour}
                  title={labels.customColour}
                  className={BAR_BUTTON}
                >
                  <span
                    aria-hidden
                    className="size-6 rounded-full ring-1 ring-foreground/20"
                    style={{ background: colour }}
                  />
                </button>
              ) : (
                colourDots
              )}
              <button
                type="button"
                onClick={() => {
                  setPopover(false);
                  setPalette(false);
                  setMenu((was) => !was);
                }}
                aria-haspopup="menu"
                aria-expanded={menu}
                aria-label={labels.more}
                title={labels.more}
                className={cn(BAR_BUTTON, menu && "bg-foreground/[0.09] text-foreground")}
              >
                <ReaderIcon name="more" size={22} />
              </button>
            </div>

            {menu && (
              <div
                data-osler-bar-ui=""
                style={{ bottom: "calc(100% + 10px)", insetInlineEnd: 0 }}
                className={cn(BAR_MATERIAL, "pointer-events-auto absolute z-30 rounded-[20px]")}
              >
                {moreMenu}
              </div>
            )}

            {compact && palette && (
              <div
                data-osler-bar-ui=""
                style={{ bottom: "calc(100% + 10px)", left: "50%", transform: "translateX(-50%)" }}
                className={cn(BAR_MATERIAL, "pointer-events-auto absolute z-30 rounded-[20px] px-2 py-2.5")}
              >
                {colourDots}
              </div>
            )}

            {popover && armed && OPTION_TOOLS.includes(tool as ToolName) && (
              <div
                data-osler-bar-ui=""
                style={{
                  bottom: "calc(100% + 12px)",
                  ...(popoverLeft === null
                    ? { left: "50%", transform: "translateX(-50%)" }
                    : { left: popoverLeft, transform: "translateX(-50%)" }),
                }}
                className={cn(
                  BAR_MATERIAL,
                  "pointer-events-auto absolute z-30 flex w-[184px] flex-col gap-2 rounded-[20px] p-2.5",
                )}
              >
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
                        className="block w-10 rounded-full"
                        style={{ height: 1.5 + w * 1.8, background: colour }}
                      />
                    </button>
                  ))}
                </div>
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
