"use client";

/**
 * The mark-up bar, redrawn: one floating tray at the bottom of the page,
 * the way Apple Notes carries its tools — undo and redo, the pens standing
 * in the tray with the armed one lifted and ringed in its own ink, the flat
 * tools, the colour dots, the finger-writing toggle, then add and more.
 *
 * It floats over the document and never takes layout from it: the page
 * scrolls under it, and the tray is the only chrome at the bottom. The
 * material is Osler's own popover surface, frosted, so it belongs to the
 * app in both themes instead of reading as a foreign slab.
 *
 * Writing is the pen's job by default and the finger scrolls; the toggle in
 * the tray is for a device with no pen, and it says so with its own state
 * rather than hiding in a menu.
 */

import * as React from "react";
import { Check, ChevronDown, ChevronUp, Fingerprint, Highlighter, ListChecks, MoreHorizontal, Plus, Redo2, Type, Undo2 } from "lucide-react";
import { ICON_TRAY_LENGTH, TRAY_LENGTH, ToolArt, toolSlotWidthAt, type ToolName } from "./tool-icons";
import { formatPercent } from "@/lib/number-format";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";

export type BarTool = "none" | ToolName;

export const BAR_MATERIAL =
  "border border-border/70 bg-popover/88 text-popover-foreground shadow-[0_1px_2px_rgba(0,0,0,.06),0_16px_40px_rgba(0,0,0,.18)] backdrop-blur-[20px] backdrop-saturate-[180%] dark:shadow-[inset_0_1px_0_rgba(255,255,255,.08),0_16px_40px_rgba(0,0,0,.55)]";

const BAR_BUTTON =
  "grid size-9 shrink-0 place-items-center rounded-xl text-foreground/60 outline-none transition-[background-color,color,transform] duration-150 hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring active:scale-95 disabled:pointer-events-none disabled:opacity-30 motion-reduce:transition-none motion-reduce:active:scale-100";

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

const PEN_TOOLS: ToolName[] = ["pen", "chisel", "mono", "marker", "pencil"];
const ICON_TOOLS: ToolName[] = ["eraser", "lasso", "ruler", "text", "pan"];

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
  settings: BarSettings;
  onSettings: (patch: Partial<BarSettings>) => void;
  toolColours?: Partial<Record<ToolName, string>>;
  fingerDraws: boolean;
  onFingerDraws: (on: boolean) => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onToggleMarks?: () => void;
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
    notYet: string;
    tools: Record<ToolName, string>;
  };
}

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
  const { tool, onTool, settings, onSettings, toolColours, fingerDraws, onFingerDraws, canUndo, canRedo, onUndo, onRedo, onToggleMarks, labels } = props;
  const { colour, size, opacity, pressure, nibAngle } = settings;

  const [minimised, setMinimised] = React.useState(false);
  const [popover, setPopover] = React.useState(false);
  const [menu, setMenu] = React.useState<"add" | "more" | null>(null);
  const [compact, setCompact] = React.useState(false);
  const [moreOpen, setMoreOpen] = React.useState(false);
  const stageRef = React.useRef<HTMLDivElement>(null);
  const toolRefs = React.useRef<Partial<Record<ToolName, HTMLButtonElement | null>>>({});
  const [popoverLeft, setPopoverLeft] = React.useState<number | null>(null);

  React.useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => setCompact(el.clientWidth > 0 && el.clientWidth < 680);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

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

  const tint = {
    "--osler-ink": colour,
    "--osler-ink-light": shade(colour, "light", 0.42),
    "--osler-ink-dark": shade(colour, "dark", 0.32),
  } as React.CSSProperties;

  const armed = tool !== "none";
  const hasOptions = (id: ToolName) => PEN_TOOLS.includes(id);

  const pick = (id: ToolName) => {
    haptic("selection");
    setMenu(null);
    if (id === tool) {
      // Tapping the armed pen again opens its options; tapping a third
      // time puts it down. Apple Notes keeps the pen in hand.
      if (hasOptions(id) && !popover) setPopover(true);
      else {
        setPopover(false);
        onTool("none");
      }
      return;
    }
    onTool(id);
    setPopover(false);
  };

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

  const toolButton = (id: ToolName, length: number, pad: number) => {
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
        style={{
          width: Math.round(toolSlotWidthAt(id, length)) + pad * 2,
          height: 46,
          ...(ink
            ? ({ "--osler-ink": ink } as React.CSSProperties)
            : PEN_TOOLS.includes(id)
              ? {}
              : ({ "--osler-ink": "currentColor" } as React.CSSProperties)),
        }}
        className={cn(
          "relative grid shrink-0 place-items-end overflow-hidden rounded-[14px] pb-1 outline-none transition-[background-color,transform,color] duration-200 focus-visible:ring-2 focus-visible:ring-ring active:scale-95 motion-reduce:transition-none motion-reduce:active:scale-100",
          isArmed
            ? "bg-foreground/[0.09] text-foreground shadow-[inset_0_1px_0_rgba(255,255,255,.25)]"
            : "text-foreground/55 hover:bg-foreground/[0.05] hover:text-foreground/80",
        )}
      >
        <span
          className={cn(
            "block transition-transform duration-200 ease-out motion-reduce:transition-none",
            isArmed && "-translate-y-1.5",
          )}
        >
          <ToolArt name={id} size={26} tray trayLength={length} />
        </span>
        {isArmed && ink ? (
          <span
            aria-hidden
            className="absolute bottom-1 size-1.5 rounded-full"
            style={{ background: ink }}
          />
        ) : null}
      </button>
    );
  };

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
        style={{ background: "conic-gradient(#e2564b,#f2b01e,#1f9d55,#2f6fed,#8b5cf6,#e2564b)" }}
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
    <div role="menu" aria-label={labels.more} className="flex w-60 flex-col gap-1 p-1.5">
      {switchRow(labels.finger, fingerDraws, () => onFingerDraws(!fingerDraws))}
      <p className="px-2.5 pb-1 text-[11px] leading-snug text-foreground/50">{labels.fingerHint}</p>
      <div className="border-t border-border/70 pt-1">
        {menuRow("minimise", <ChevronDown className="size-[18px]" />, labels.minimise, () => {
          setMenu(null);
          setMoreOpen(false);
          setMinimised(true);
        })}
      </div>
    </div>
  );

  // The options panel sits over the pen it belongs to.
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

  const divider = <span className="mx-1 h-6 w-px shrink-0 bg-border/80" aria-hidden />;

  const fingerToggle = (
    <button
      type="button"
      role="switch"
      aria-checked={fingerDraws}
      aria-label={labels.finger}
      title={labels.finger}
      onClick={() => {
        haptic("selection");
        onFingerDraws(!fingerDraws);
      }}
      className={cn(
        BAR_BUTTON,
        fingerDraws && "bg-primary/15 text-primary hover:bg-primary/20 hover:text-primary",
      )}
    >
      <Fingerprint className="size-5" aria-hidden />
    </button>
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
        .osler-tool-slot > svg { display: block; }
      `}</style>
      <div
        className="absolute inset-x-0 flex justify-center p-2"
        style={{ bottom: "calc(var(--osler-float-bottom, 0px) + 0.5rem)" }}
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
              "pointer-events-auto flex items-center gap-1.5 rounded-full px-3 py-2 text-foreground/70 outline-none transition-transform duration-150 focus-visible:ring-2 focus-visible:ring-ring active:scale-95 motion-reduce:transition-none",
            )}
          >
            <ToolArt name={armed ? (tool as ToolName) : "pen"} size={22} />
            <ChevronUp className="size-4" aria-hidden />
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
                "pointer-events-auto relative z-10 flex max-w-[calc(100vw-1rem)] items-center gap-0.5 rounded-[26px] px-2 py-1.5",
              )}
            >
              <button type="button" onClick={onUndo} disabled={!canUndo} aria-label={labels.undo} title={labels.undo} className={BAR_BUTTON}>
                <Undo2 className="size-[18px]" aria-hidden />
              </button>
              <button type="button" onClick={onRedo} disabled={!canRedo} aria-label={labels.redo} title={labels.redo} className={BAR_BUTTON}>
                <Redo2 className="size-[18px]" aria-hidden />
              </button>
              {divider}
              {PEN_TOOLS.map((id) => toolButton(id, TRAY_LENGTH, 3))}
              {!compact && (
                <>
                  <span className="w-1 shrink-0" aria-hidden />
                  {ICON_TOOLS.map((id) => toolButton(id, ICON_TRAY_LENGTH, 2.5))}
                  {divider}
                  {colourDots("grid-cols-4 grid-rows-2")}
                  {divider}
                  {fingerToggle}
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
                </>
              )}
              {compact && (
                <>
                  {fingerToggle}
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
                </>
              )}
            </div>

            {menu && !compact && (
              <div
                data-osler-bar-ui=""
                style={{ bottom: "calc(100% + 10px)", insetInlineEnd: 8 }}
                className={cn(BAR_MATERIAL, "pointer-events-auto absolute z-30 rounded-[20px]")}
              >
                {menu === "add" ? addMenu : moreMenu}
              </div>
            )}

            {compact && moreOpen && (
              <div
                data-osler-bar-ui=""
                style={{ bottom: "calc(100% + 10px)", left: "50%", transform: "translateX(-50%)" }}
                className={cn(
                  BAR_MATERIAL,
                  "pointer-events-auto absolute z-30 flex w-[264px] max-w-[calc(100vw-1.5rem)] flex-col gap-2 rounded-[20px] p-2.5",
                )}
                role="group"
                aria-label={labels.more}
              >
                <div className="flex flex-wrap items-center gap-0.5">
                  {ICON_TOOLS.map((id) => toolButton(id, ICON_TRAY_LENGTH, 2.5))}
                </div>
                <div className="border-t border-border/70 pt-2">{colourDots("grid-cols-7")}</div>
                <div className="border-t border-border/70 pt-1">
                  {addMenu}
                  {switchRow(labels.finger, fingerDraws, () => onFingerDraws(!fingerDraws))}
                </div>
                <div className="flex justify-end border-t border-border/70 pt-1.5">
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
              </div>
            )}

            {popover && armed && (
              <div
                data-osler-bar-ui=""
                style={{
                  bottom: "calc(100% + 14px)",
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
