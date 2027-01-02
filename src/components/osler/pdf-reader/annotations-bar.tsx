"use client";

/**
 * The mark-up bar: one floating pill at the bottom of the page, in
 * Osler's popover material, carrying exactly what Eyad settled on —
 * pan, pen, highlighter, eraser, text; undo (no redo); preset colours
 * plus a custom picker. It floats over the document and never takes
 * layout from it: the page scrolls under it and the bar is the only
 * chrome at the bottom.
 *
 * The pan tool is explicit because "put the tool down to scroll" was a
 * gesture nobody found: the hand is right there, one finger moves the
 * page, and tapping it again hands the page back. The more menu holds
 * the two settings that are not tools — who may draw (pencil only, or
 * a finger too) and clearing the page — and the hint that explains the
 * mode in force, because a gesture nobody is told about is a gesture
 * nobody finds.
 */

import * as React from "react";
import { ReaderIcon, ToolArt, type ToolName } from "./tool-icons";
import { formatPercent } from "@/lib/number-format";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import type { DrawInputMode } from "@/lib/osler/ink-input";
import { BAR_BOTTOM_OFFSET, BAR_EDGE_OFFSET, BAR_TOP_OFFSET, isVerticalDock, snapToolbarDock, type ToolbarDock } from "@/lib/osler/pdf-toolbar-dock";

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

/** The five tools, in the order a hand reaches for them: move the page
 *  first, then the things that mark it. */
const TOOLS: ToolName[] = ["pan", "pen", "chisel", "mono", "pencil", "marker", "eraser", "lasso", "ruler", "text"];
/** Tools with weight/opacity options behind a second tap. */
const OPTION_TOOLS: ToolName[] = ["pen", "chisel", "mono", "pencil", "marker"];

export interface BarSettings {
  colour: string;
  size: number;
  opacity: number;
  nibAngle?: number;
}

export interface BarPreset {
  id: string;
  tool: ToolName;
  colour: string;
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
  /** Who may work an armed tool, and the switch for it. */
  inputMode: DrawInputMode;
  onInputMode: (mode: DrawInputMode) => void;
  /** Smart shapes + scribble-to-erase, and the switch for both. */
  smartInk: boolean;
  onSmartInk: (on: boolean) => void;
  /** Clear every mark on the page being read. Offered only when the
   *  page has marks; the bar asks first, the reader does it. */
  canClearPage: boolean;
  onClearPage: () => void;
  /** The page being read: the clear confirm is armed for one page, so
   *  scrolling to another disarms it instead of retargeting it. */
  page: number;
  /** Where the bar is docked, and the drag that moves it. The reader
   *  remembers it on the account; the bar only reports the snap. */
  dock: ToolbarDock;
  onDock: (dock: ToolbarDock) => void;
  /** Extra pens the student added (same tool, own colour), unlimited. */
  presets?: BarPreset[];
  activePresetId?: string | null;
  onPreset?: (id: string) => void;
  onAddPreset?: () => void;
  onRemovePreset?: (id: string) => void;
  /** Fade the whole bar out while writing/scrolling; it returns on idle. */
  hidden?: boolean;
  /** Told when a panel (menu, pen options, palette, clear confirm) is open,
   *  so the reader holds the chrome instead of fading it from under the
   *  panel — and the panel does not resurface with the chrome on idle. */
  onPanelsOpenChange?: (open: boolean) => void;
  labels: {
    toolbar: string;
    undo: string;
    weight: string;
    opacity: string;
    minimise: string;
    expand: string;
    moveBar: string;
    more: string;
    marks: string;
    customColour: string;
    colours: Record<string, string>;
    scrollHint: string;
    inputMode: string;
    pencilOnly: string;
    touchDrawing: string;
    smartInk: string;
    smartInkHint: string;
    clearPage: string;
    clearPageConfirm: string;
    clearPageAction: string;
    cancel: string;
    nibAngle: string;
    addPen: string;
    removePen: string;
    tools: Record<ToolName, string>;
  };
}

/** Memoised: the reader re-renders on every page turn while scrolling,
 *  and the bar has nothing to say about that. */
export const AnnotationsBar = React.memo(function AnnotationsBar(props: AnnotationsBarProps) {
  const { lang } = useI18n();
  const { tool, onTool, settings, onSettings, toolColours, canUndo, onUndo, onToggleMarks, inputMode, onInputMode, smartInk, onSmartInk, canClearPage, onClearPage, page, dock, onDock, presets = [], activePresetId, onPreset, onAddPreset, onRemovePreset, hidden = false, onPanelsOpenChange, labels } = props;
  const { colour, size, opacity } = settings;

  const [minimised, setMinimised] = React.useState(false);
  const [popover, setPopover] = React.useState(false);
  const [menu, setMenu] = React.useState(false);
  const [palette, setPalette] = React.useState(false);
  // Clearing a page is asked, not done: the menu turns into the question
  // and only the explicit action clears. Undo is the way back either way.
  const [confirmClear, setConfirmClear] = React.useState(false);
  const cancelClearRef = React.useRef<HTMLButtonElement | null>(null);
  const clearItemRef = React.useRef<HTMLButtonElement | null>(null);
  const moreRef = React.useRef<HTMLButtonElement | null>(null);
  const returnFocusRef = React.useRef<"clear" | "more" | null>(null);
  // Clear-confirm is a destructive choice: focus Cancel on entry, and
  // hand focus back when it leaves — to the clear-page item when
  // cancelling inside the menu, to More when Escape or the clear
  // action closes the menu with it. Otherwise the focused button
  // unmounts and keyboard users land on <body>.
  React.useEffect(() => {
    if (confirmClear) cancelClearRef.current?.focus();
    else if (returnFocusRef.current) {
      const target = returnFocusRef.current === "clear" ? clearItemRef.current : moreRef.current;
      returnFocusRef.current = null;
      (target ?? moreRef.current)?.focus();
    }
  }, [confirmClear]);
  // Every menu close disarms the confirm with it. Closing via More,
  // a tool, the palette or a drag used to leave confirmClear set, so
  // the next menu open resurfaced the destructive alertdialog —
  // unfocused this time, its Tab trap bypassed — instead of the menu.
  const closeMenu = React.useCallback(() => {
    setMenu(false);
    setConfirmClear(false);
  }, []);
  const [compact, setCompact] = React.useState(false);
  const stageRef = React.useRef<HTMLDivElement>(null);
  const toolRefs = React.useRef<Partial<Record<ToolName, HTMLButtonElement | null>>>({});
  const [popoverLeft, setPopoverLeft] = React.useState<number | null>(null);
  // A drag in progress: where the hand grabbed, how far it has come,
  // and whether it has come far enough to be a move rather than a tap
  // (the minimised icon opens on a tap and moves on a drag).
  const dragRef = React.useRef<{ id: number; x: number; y: number; moved: boolean; centreDx: number; centreDy: number } | null>(null);
  const [dragOffset, setDragOffset] = React.useState<{ x: number; y: number } | null>(null);
  const vertical = isVerticalDock(dock);
  // Ten tools plus undo/colour/more cannot fit a phone or an iPad in
  // portrait at full size (843px with colour dots), so compact keeps the
  // full 44px height at 40px wide, collapses colours to one button, and
  // the tools scroll inside the pill (More pinned) for the rest.
  const barButton = compact && !vertical ? cn(BAR_BUTTON, "h-11 w-10") : BAR_BUTTON;

  React.useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => setCompact(el.clientWidth > 0 && el.clientWidth < 900);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  React.useEffect(() => {
    if (!menu && !popover && !palette) return;
    const onDown = (event: PointerEvent) => {
      if (!(event.target as HTMLElement).closest("[data-osler-bar-ui]")) {
        closeMenu();
        setPopover(false);
        setPalette(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        // Consumed here: the studio's Escape leaves the reader, and one
        // press must peel this panel, not the document under it.
        event.preventDefault();
        if (confirmClear) returnFocusRef.current = "more";
        closeMenu();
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
  }, [menu, popover, palette, confirmClear, closeMenu]);

  // The confirm names one page. Wheel/keyboard scrolling does not
  // close the menu, so without this the armed question silently
  // retargets to whatever page is current when Clear is clicked —
  // and stays armed over a page with nothing to clear.
  const confirmClearRef = React.useRef(false);
  confirmClearRef.current = confirmClear;
  React.useEffect(() => {
    if (!confirmClearRef.current) return;
    returnFocusRef.current = "clear";
    setConfirmClear(false);
  }, [page, canClearPage]);

  // The reader holds the chrome while a panel is open, so this is only the
  // belt to that brace: if the chrome ever does hide with a panel up, the
  // panel (confirm included) must not resurface when the chrome returns.
  React.useEffect(() => {
    if (!hidden) return;
    setMenu(false);
    setPopover(false);
    setPalette(false);
    setConfirmClear(false);
  }, [hidden]);
  const panelsOpen = menu || popover || palette || confirmClear;
  React.useEffect(() => {
    onPanelsOpenChange?.(panelsOpen);
  }, [panelsOpen, onPanelsOpenChange]);

  const armed = tool !== "none";

  const pick = (id: ToolName) => {
    haptic("selection");
    closeMenu();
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
          barButton,
          // Filled coloured tools: the armed one is at full strength on
          // its tint, the rest sit a step back so the hand finds it.
          isArmed
            ? "bg-primary/12 text-foreground shadow-[inset_0_0_0_1px_var(--border-strong,rgba(0,0,0,.12))] hover:bg-primary/15"
            : "[&_svg]:opacity-90 [&_svg]:saturate-[.92]",
        )}
      >
        <ToolArt name={id} size={23} active={isArmed} />
        {isArmed && ink ? (
          <span aria-hidden className="absolute bottom-1 size-1.5 rounded-full ring-1 ring-foreground/30" style={{ background: ink }} />
        ) : null}
      </button>
    );
  };

  // The dot stays 24px; its hit area grows around it — 44px in the
  // palette popover, 32px inline where seven 44px dots would push the
  // bar off a small tablet.
  const colourDots = (large: boolean) => (
    <div
      className={cn("flex shrink-0 items-center", large ? "gap-0.5 px-0.5" : "gap-0", large && vertical && "flex-col")}
      role="group"
      aria-label={labels.customColour}
    >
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
              "grid shrink-0 place-items-center rounded-full outline-none transition-transform duration-150 focus-visible:ring-2 focus-visible:ring-ring active:scale-90 motion-reduce:transition-none",
              large ? "size-11" : "size-8",
            )}
          >
            <span
              aria-hidden
              className={cn(
                "size-6 rounded-full",
                selected && "ring-2 ring-foreground/70 ring-offset-2 ring-offset-[var(--popover)]",
              )}
              style={{ background: c.hex }}
            />
          </button>
        );
      })}
      <label
        title={labels.customColour}
        className={cn(
          "relative grid shrink-0 cursor-pointer place-items-center rounded-full text-white outline-none transition-transform duration-150 focus-within:ring-2 focus-within:ring-ring active:scale-90 motion-reduce:transition-none",
          large ? "size-11" : "size-8",
        )}
      >
        <span
          aria-hidden
          className="grid size-6 place-items-center rounded-full"
          style={{ background: "conic-gradient(#e2564b,#f2b01e,#1f9d55,#2f6fed,#8b5cf6,#e2564b)" }}
        >
          <ReaderIcon name="plus" size={13} />
        </span>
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
      ref={key === "clear-page" ? clearItemRef : undefined}
      type="button"
      role="menuitem"
      onClick={() => {
        haptic("light");
        action();
      }}
      className="flex min-h-11 w-full items-center gap-2.5 rounded-[10px] px-2.5 py-2 text-start text-[13px] font-medium text-foreground/85 outline-none transition-colors hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="grid size-5 shrink-0 place-items-center text-foreground/55">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
    </button>
  );

  const modeButton = (mode: DrawInputMode, icon: "input-pencil" | "input-touch", label: string) => (
    <button
      type="button"
      aria-pressed={inputMode === mode}
      onClick={() => {
        haptic("selection");
        onInputMode(mode);
      }}
      className={cn(
        "flex min-h-11 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-[10px] px-2 text-[12.5px] font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
        inputMode === mode
          ? "bg-primary/14 text-foreground shadow-[inset_0_0_0_1px_var(--border-strong,rgba(0,0,0,.12))]"
          : "text-foreground/60 hover:bg-foreground/[0.06] hover:text-foreground",
      )}
    >
      <ReaderIcon name={icon} size={18} />
      <span className="truncate">{label}</span>
    </button>
  );

  // The menu caps at 100vw-5.75rem (edge offset + vertical bar + panel
  // gap + margin) so it stays on a phone screen when the bar docks on
  // a side and the panel opens beside it.
  const moreMenu = confirmClear ? (
    <div
      role="alertdialog"
      aria-modal="true"
      aria-label={labels.clearPage}
      aria-describedby="osler-clear-page-confirm"
      onKeyDown={(event) => {
        if (event.key !== "Tab") return;
        const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
        if (!buttons.length) return;
        const first = buttons[0];
        const last = buttons[buttons.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }}
      className="flex w-64 max-w-[calc(100vw-1.5rem)] flex-col gap-2 p-2.5"
    >
      <p id="osler-clear-page-confirm" className="px-1 text-[13px] font-medium leading-snug text-foreground/90">{labels.clearPageConfirm}</p>
      <div className="flex gap-1.5">
        <button
          ref={cancelClearRef}
          type="button"
          onClick={() => { returnFocusRef.current = "clear"; setConfirmClear(false); }}
          className="min-h-11 flex-1 rounded-[10px] bg-foreground/[0.06] px-3 text-[13px] font-medium text-foreground/85 outline-none transition-colors hover:bg-foreground/[0.1] focus-visible:ring-2 focus-visible:ring-ring"
        >
          {labels.cancel}
        </button>
        <button
          type="button"
          onClick={() => {
            haptic("warning");
            returnFocusRef.current = "more";
            closeMenu();
            onClearPage();
          }}
          className="min-h-11 flex-1 rounded-[10px] bg-destructive px-3 text-[13px] font-medium text-white outline-none transition-transform focus-visible:ring-2 focus-visible:ring-ring active:scale-95 motion-reduce:transition-none"
        >
          {labels.clearPageAction}
        </button>
      </div>
    </div>
  ) : (
    <div role="menu" aria-label={labels.more} className="flex w-80 max-w-[calc(100vw-5.75rem)] flex-col gap-1 p-1.5">
      <p className="px-2.5 pt-1 text-[11px] font-semibold uppercase tracking-wide text-foreground/45">{labels.inputMode}</p>
      <div role="group" aria-label={labels.inputMode} className="flex gap-1 rounded-[12px] bg-foreground/[0.04] p-1">
        {modeButton("pencil-only", "input-pencil", labels.pencilOnly)}
        {modeButton("touch", "input-touch", labels.touchDrawing)}
      </div>
      <p className="px-2.5 py-1 text-[11px] leading-snug text-foreground/50">{labels.scrollHint}</p>
      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={smartInk}
        onClick={() => {
          haptic("selection");
          onSmartInk(!smartInk);
        }}
        className="flex min-h-11 w-full items-center gap-2.5 rounded-[10px] px-2.5 py-2 text-start outline-none transition-colors hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="grid size-5 shrink-0 place-items-center text-foreground/55">
          <ReaderIcon name="smart-shapes" size={18} active={smartInk} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] font-medium text-foreground/85">{labels.smartInk}</span>
          <span className="block text-[11px] leading-snug text-foreground/50">{labels.smartInkHint}</span>
        </span>
        <span
          aria-hidden
          className={cn(
            "relative h-6 w-11 shrink-0 rounded-full transition-colors duration-150 motion-reduce:transition-none",
            smartInk ? "bg-primary" : "bg-foreground/15",
          )}
        >
          <span
            className={cn(
              "absolute start-0.5 top-0.5 size-5 rounded-full bg-white shadow transition-transform duration-150 motion-reduce:transition-none",
              smartInk && "translate-x-5 rtl:-translate-x-5",
            )}
          />
        </span>
      </button>
      {onToggleMarks
        ? menuRow("marks", <ReaderIcon name="marks" size={18} />, labels.marks, () => {
            closeMenu();
            onToggleMarks();
          })
        : null}
      {canClearPage
        ? menuRow("clear-page", <ReaderIcon name="clear-page" size={18} />, labels.clearPage, () => setConfirmClear(true))
        : null}
      <div className="border-t border-border/70 pt-1">
        {menuRow("minimise", <ReaderIcon name="minimise" size={18} />, labels.minimise, () => {
          closeMenu();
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
      if (!button) return;
      // The popover is positioned inside the dock container, not the
      // stage: measuring against the full stage pushed it roughly half a
      // bar-width off on wide screens.
      // Rect-relative: offset/scroll arithmetic breaks in RTL (negative
      // scrollLeft, overflow to the left).
      const dock = button.closest<HTMLElement>("[data-osler-dock]") ?? button.offsetParent as HTMLElement | null;
      const btn = button.getBoundingClientRect();
      const box = dock?.getBoundingClientRect();
      const raw = box ? btn.left - box.left + btn.width / 2 : btn.width / 2;
      const width = box?.width ?? raw;
      setPopoverLeft(Math.min(Math.max(92, Math.round(raw)), Math.max(92, width - 92)));
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [popover, armed, tool, size, colour]);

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
      event.key === "ArrowDown" ? true : event.key === "ArrowUp" ? false : event.key === "ArrowRight" ? !rtl : rtl;
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? buttons.length - 1
          : (index + (forward ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next]?.focus();
  };


  // Dragging the bar, or its minimised icon: the grip (or the icon
  // itself) follows the hand, and letting go snaps to the nearest
  // anchor — an edge's middle or end, corners included. A tap on the
  // minimised icon still opens it; only travel past the slop is a move.
  const startDrag = (event: React.PointerEvent<HTMLElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const bar = (event.currentTarget as HTMLElement).closest("[data-osler-dock]")?.getBoundingClientRect();
    dragRef.current = {
      id: event.pointerId, x: event.clientX, y: event.clientY, moved: false,
      centreDx: bar ? bar.left + bar.width / 2 - event.clientX : 0,
      centreDy: bar ? bar.top + bar.height / 2 - event.clientY : 0,
    };
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* synthetic pointer */ }
  };
  const moveDrag = (event: React.PointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.id !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 8) return;
    drag.moved = true;
    closeMenu();
    setPopover(false);
    setPalette(false);
    setDragOffset({ x: dx, y: dy });
  };
  const endDrag = (event: React.PointerEvent<HTMLElement>): boolean => {
    const drag = dragRef.current;
    dragRef.current = null;
    setDragOffset(null);
    if (!drag || drag.id !== event.pointerId || !drag.moved) return false;
    const stage = stageRef.current?.getBoundingClientRect();
    if (stage && stage.width > 0 && stage.height > 0) {
      haptic("selection");
      onDock(snapToolbarDock({
        x: (event.clientX + drag.centreDx - stage.left) / stage.width,
        y: (event.clientY + drag.centreDy - stage.top) / stage.height,
      }));
    }
    return true;
  };
  const dragProps = {
    onPointerDown: startDrag,
    onPointerMove: moveDrag,
    onPointerUp: (event: React.PointerEvent<HTMLElement>) => { endDrag(event); },
    onPointerCancel: () => { dragRef.current = null; setDragOffset(null); },
    style: { touchAction: "none" } as React.CSSProperties,
  };

  const divider = vertical
    ? <span className="my-0.5 h-px w-6 shrink-0 bg-border/80" aria-hidden />
    : compact
      ? null
      : <span className="mx-0.5 h-6 w-px shrink-0 bg-border/80" aria-hidden />;

  // Where the dock sits on the stage. Edges are physical (left is the
  // page's left in either language: a bar the hand put on the right
  // stays on the right when the interface flips), align runs along the
  // edge, and the offsets keep the bar clear of the reader's top
  // chrome and the phone's tab capsule at the bottom.
  const edgeOffset = BAR_EDGE_OFFSET;
  const topOffset = BAR_TOP_OFFSET;
  const bottomOffset = BAR_BOTTOM_OFFSET;
  const dockStyle: React.CSSProperties = (() => {
    const along = dock.align === "start" ? "start" : dock.align === "end" ? "end" : "center";
    if (dock.edge === "bottom" || dock.edge === "top") {
      return {
        ...(dock.edge === "bottom" ? { bottom: bottomOffset } : { top: topOffset }),
        ...(along === "center"
          ? { left: "50%", transform: "translateX(-50%)" }
          : along === "start"
            ? { left: edgeOffset }
            : { right: edgeOffset }),
      };
    }
    return {
      ...(dock.edge === "left" ? { left: edgeOffset } : { right: edgeOffset }),
      ...(along === "center"
        ? { top: "50%", transform: "translateY(-50%)" }
        : along === "start"
          ? { top: topOffset }
          : { bottom: bottomOffset }),
    };
  })();
  // Panels open toward the page, never off the edge the bar sits on.
  const panelStyle = (gap: number): React.CSSProperties => {
    if (dock.edge === "bottom") return { bottom: `calc(100% + ${gap}px)`, insetInlineEnd: 0 };
    if (dock.edge === "top") return { top: `calc(100% + ${gap}px)`, insetInlineEnd: 0 };
    if (dock.edge === "left") return { left: `calc(100% + ${gap}px)`, top: 0 };
    return { right: `calc(100% + ${gap}px)`, top: 0 };
  };
  const compactColours = compact || vertical;


  return (
    <div
      aria-hidden={hidden || undefined}
      inert={hidden || undefined}
      data-osler-chrome=""
      className={cn(
        // Hide a touch quicker than it returns, drifting toward the edge it
        // is docked to; visibility flips only after the fade out, and back
        // the moment the fade in starts, so it never blocks or flashes.
        // The top bar runs the same timing, so the chrome moves as one.
        "pointer-events-none absolute inset-0 z-10 [transition:opacity_320ms_ease-out,transform_320ms_ease-out,visibility_0s] motion-reduce:transition-none",
        hidden &&
          cn(
            "invisible opacity-0 [transition:opacity_200ms_ease,transform_200ms_ease,visibility_0s_linear_200ms] [&_*]:!pointer-events-none",
            dock.edge === "bottom" && "translate-y-2",
            dock.edge === "top" && "-translate-y-2",
            dock.edge === "left" && "-translate-x-2",
            dock.edge === "right" && "translate-x-2",
          ),
      )}
      style={{ "--osler-ink": colour } as React.CSSProperties}
      data-osler-stage=""
      ref={stageRef}
    >
      <div
        className="absolute flex"
        data-osler-dock={`${dock.edge}-${dock.align}`}
        style={{
          ...dockStyle,
          ...(dragOffset
            ? { transform: `${dockStyle.transform ? `${dockStyle.transform} ` : ""}translate(${dragOffset.x}px, ${dragOffset.y}px)` }
            : {}),
        }}
      >
        {minimised ? (
          <button
            type="button"
            data-osler-bar-ui=""
            {...dragProps}
            onPointerUp={(event) => { if (!endDrag(event)) setMinimised(false); }}
            onClick={(event) => { if (event.detail === 0) setMinimised(false); }}
            aria-label={labels.expand}
            title={labels.expand}
            className={cn(
              BAR_MATERIAL,
              "pointer-events-auto relative flex size-11 items-center justify-center rounded-full text-foreground/70 outline-none transition-transform duration-150 focus-visible:ring-2 focus-visible:ring-ring active:scale-95 motion-reduce:transition-none",
            )}
          >
            <ToolArt name={armed ? (tool as ToolName) : "pen"} size={22} active={armed} />
            {armed && ["pen", "chisel", "mono", "pencil", "marker"].includes(tool) ? (
              <span aria-hidden className="absolute bottom-1 size-1.5 rounded-full ring-1 ring-foreground/30" style={{ background: colour }} />
            ) : null}
          </button>
        ) : (
          <div className="relative flex">
            <div
              role="toolbar"
              aria-label={labels.toolbar}
              data-osler-bar-ui=""
              onKeyDown={onBarKeyDown}
              aria-orientation={vertical ? "vertical" : "horizontal"}
              className={cn(
                BAR_MATERIAL,
                "pointer-events-auto relative z-10 flex items-center gap-0.5 rounded-[20px]",
                vertical
                  ? "max-h-[calc(100dvh-7rem)] flex-col px-1 py-1.5"
                  : compact
                    ? "max-w-[calc(100vw-1rem)] gap-0 px-1 py-1"
                    : "max-w-[calc(100vw-1rem)] px-1.5 py-1",
              )}
            >
              {/* The tools scroll inside the pill; More stays pinned at
                  the end. On a phone the ten tools cannot fit, and when
                  the whole pill scrolled, More — input mode, marks,
                  clear page, minimise — sat off-screen past the last
                  tool with nothing naming the scroll that reached it. */}
              <div
                className={cn(
                  "flex min-h-0 min-w-0 flex-1 items-center gap-0.5 overscroll-contain",
                  vertical ? "flex-col overflow-y-auto" : "overflow-x-auto",
                  compact && !vertical && "gap-0",
                )}
              >
              <button
                type="button"
                {...dragProps}
                onClick={(event) => {
                  if (event.detail !== 0) return;
                  const edges = ["bottom", "right", "top", "left"] as const;
                  onDock({ edge: edges[(edges.indexOf(dock.edge) + 1) % edges.length], align: dock.align });
                }}
                aria-label={labels.moveBar}
                title={labels.moveBar}
                className={cn(barButton, "cursor-grab active:cursor-grabbing", !vertical && (compact ? "w-6" : "w-8"))}
              >
                <ReaderIcon name="grip" size={20} className={vertical ? "rotate-90" : undefined} />
              </button>
              {divider}
              <button type="button" onClick={onUndo} disabled={!canUndo} aria-label={labels.undo} title={labels.undo} className={barButton}>
                <ReaderIcon name="undo" size={22} />
              </button>
              {divider}
              {TOOLS.map(toolButton)}
              {presets.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => { haptic("selection"); onPreset?.(preset.id); }}
                  aria-pressed={activePresetId === preset.id}
                  aria-label={`${labels.tools[preset.tool]} — ${preset.colour}`}
                  title={`${labels.tools[preset.tool]} — ${preset.colour}`}
                  style={{ "--osler-ink": preset.colour } as React.CSSProperties}
                  className={cn(barButton, activePresetId === preset.id ? "bg-primary/12 text-foreground shadow-[inset_0_0_0_1px_var(--border-strong,rgba(0,0,0,.12))]" : "[&_svg]:opacity-90 [&_svg]:saturate-[.92]")}
                >
                  <ToolArt name={preset.tool} size={23} active={activePresetId === preset.id} />
                  <span aria-hidden className="absolute bottom-1 size-1.5 rounded-full ring-1 ring-foreground/30" style={{ background: preset.colour }} />
                </button>
              ))}
              {divider}
              {compactColours ? (
                <button
                  type="button"
                  onClick={() => {
                    closeMenu();
                    setPalette((was) => !was);
                  }}
                  aria-haspopup="true"
                  aria-expanded={palette}
                  aria-controls={palette ? "pdf-annotations-palette" : undefined}
                  aria-label={labels.customColour}
                  title={labels.customColour}
                  className={barButton}
                >
                  <span
                    aria-hidden
                    className="size-6 rounded-full ring-1 ring-foreground/20"
                    style={{ background: colour }}
                  />
                </button>
              ) : (
                colourDots(false)
              )}
              </div>
              <button
                ref={moreRef}
                type="button"
                data-osler-bar-more=""
                onClick={() => {
                  setPopover(false);
                  setPalette(false);
                  if (menu) closeMenu();
                  else {
                    setConfirmClear(false);
                    setMenu(true);
                  }
                }}
                aria-haspopup="menu"
                aria-expanded={menu}
                aria-controls={menu ? "pdf-annotations-menu" : undefined}
                aria-label={labels.more}
                title={labels.more}
                className={cn(barButton, menu && "bg-foreground/[0.09] text-foreground")}
              >
                <ReaderIcon name="more" size={22} active={menu} />
              </button>
            </div>

            {menu && (
              <div
                id="pdf-annotations-menu"
                data-osler-bar-ui=""
                style={panelStyle(10)}
                className={cn(BAR_MATERIAL, "pointer-events-auto absolute z-30 rounded-[20px]")}
              >
                {moreMenu}
              </div>
            )}

            {compactColours && palette && (
              <div
                id="pdf-annotations-palette"
                data-osler-bar-ui=""
                style={panelStyle(10)}
                className={cn(BAR_MATERIAL, "pointer-events-auto absolute z-30 rounded-[20px] px-1.5 py-1.5")}
              >
                {colourDots(true)}
              </div>
            )}

            {popover && armed && OPTION_TOOLS.includes(tool as ToolName) && (
              <div
                data-osler-bar-ui=""
                style={
                  dock.edge === "bottom"
                    ? {
                        bottom: "calc(100% + 12px)",
                        ...(popoverLeft === null
                          ? { left: "50%", transform: "translateX(-50%)" }
                          : { left: popoverLeft, transform: "translateX(-50%)" }),
                      }
                    : panelStyle(12)
                }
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
                        "grid h-11 place-items-center rounded-[10px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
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
                    className="h-11 min-w-0 flex-1 accent-primary"
                  />
                </label>
                {(tool === "chisel" || tool === "marker") && (
                  <label className="flex items-center gap-2 px-1 text-xs text-foreground/65">
                    <span className="w-9 shrink-0 tabular-nums">
                      {Math.round(((settings.nibAngle ?? Math.PI / 4) * 180) / Math.PI)}°
                    </span>
                    <input
                      type="range"
                      min={15}
                      max={75}
                      step={5}
                      value={Math.round(((settings.nibAngle ?? Math.PI / 4) * 180) / Math.PI)}
                      onChange={(e) => onSettings({ nibAngle: (Number(e.target.value) * Math.PI) / 180 })}
                      aria-label={labels.nibAngle}
                      className="h-11 min-w-0 flex-1 accent-primary"
                    />
                  </label>
                )}
                {onAddPreset && (
                  <button
                    type="button"
                    onClick={() => { haptic("selection"); onAddPreset(); }}
                    className="flex min-h-11 items-center justify-center gap-1.5 rounded-[10px] bg-foreground/[0.06] px-3 text-[13px] font-medium text-foreground/85 outline-none transition-colors hover:bg-foreground/[0.1] focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <ReaderIcon name="add-pen" size={19} />
                    {labels.addPen}
                  </button>
                )}
                {onRemovePreset && activePresetId && (
                  <button
                    type="button"
                    onClick={() => { haptic("warning"); onRemovePreset(activePresetId); }}
                    className="min-h-11 rounded-[10px] px-3 text-[13px] font-medium text-destructive outline-none transition-colors hover:bg-destructive/10 focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {labels.removePen}
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
});
