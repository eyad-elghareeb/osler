"use client";

/**
 * The calculator body — the whole window, per the settled spec. The
 * navigation page and the floating widget both render this surface over
 * the one session engine (plugins/calculator/src/calculator.ts), so state
 * survives closing/reopening the floating widget. Settings and firmware
 * loading live in the plugin settings, not here. The floating widget
 * carries no chrome buttons at all (Eyad): SHIFT+AC plays the real
 * power-off LCD fade and closes it, and a SHIFT+= copies the result. The navigation page keeps its copy/insert pills in the
 * page margin.
 */

import * as React from "react";
import { Copy, NotebookPen } from "lucide-react";
import {
  useCalculatorCopy, type CalculatorCopy,
} from "@plugins/calculator/src/strings";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import { useOslerRouter } from "@/lib/osler/navigation";
import {
  canInsertIntoNote, insertIntoNote, subscribeNoteInsert,
} from "@/lib/osler/note-insert";
import {
  CALCULATOR_BODY, CALCULATOR_BODY_URL, CALCULATOR_KEYBOARD, CALCULATOR_KEYS,
  CALCULATOR_LCD, CALCULATOR_LCD_COLORS, CALCULATOR_STATUS, calculatorEngine,
  type CalculatorSettings,
} from "@plugins/calculator/src/calculator";
import { calculatorCopyText } from "@plugins/calculator/src/calculator-copy";

/**
 * Copy-result / insert-into-note buttons for the navigation page's
 * floating pill cluster (the pills sit in the margin around the
 * body, so they cannot be rendered from inside the surface; the
 * floating widget carries no buttons — SHIFT+= copies there).
 * Renders nothing until the engine is ready; insert only while a
 * note editor is listening.
 */
/** Copy the current result in the student's chosen format. */
async function copyCalculatorResult(
  settings: CalculatorSettings,
  t: CalculatorCopy,
  toast: ReturnType<typeof useToast>["toast"],
): Promise<void> {
  const text = calculatorCopyText(calculatorEngine(), settings.copyFormat);
  if (!text) {
    toast({ title: t("sciCalc.copyFailed"), variant: "destructive" });
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    if (settings.haptic) haptic("success");
    toast({ title: t("sciCalc.copied") });
  } catch {
    toast({ title: t("sciCalc.copyFailed"), variant: "destructive" });
  }
}

export function CalculatorActionButtons({
  settings,
  buttonClassName,
}: {
  settings: CalculatorSettings;
  buttonClassName: string;
}) {
  const t = useCalculatorCopy();
  const { toast } = useToast();
  const engine = calculatorEngine();
  const [state, setState] = React.useState(engine.state);
  const [canInsert, setCanInsert] = React.useState(canInsertIntoNote);

  React.useEffect(
    () => engine.subscribe(() => setState(engine.state)),
    [engine],
  );
  React.useEffect(() => subscribeNoteInsert(() => setCanInsert(canInsertIntoNote())), []);

  if (state !== "ready") return null;

  const copy = () => copyCalculatorResult(settings, t, toast);

  const insert = () => {
    const text = calculatorCopyText(engine, settings.copyFormat);
    if (!text || !insertIntoNote(text)) {
      toast({ title: t("sciCalc.copyFailed"), variant: "destructive" });
      return;
    }
    if (settings.haptic) haptic("success");
    toast({ title: t("sciCalc.inserted") });
  };

  return (
    <>
      {canInsert ? (
        <button
          type="button"
          aria-label={t("sciCalc.insertNote")}
          title={t("sciCalc.insertNote")}
          onClick={insert}
          className={buttonClassName}
        >
          <NotebookPen className="size-4" />
        </button>
      ) : null}
      <button
        type="button"
        aria-label={t("sciCalc.copy")}
        title={t("sciCalc.copy")}
        onClick={(e) => {
          void copy();
          // Hand focus back to the calculator so physical-keyboard
          // entry keeps working after tapping copy (the pill sits
          // outside the surface on the page, inside it in the widget).
          const surface =
            e.currentTarget.closest('[role="application"]')
            ?? document.querySelector('[role="application"]');
          (surface as HTMLElement | null)?.focus();
        }}
        className={buttonClassName}
      >
        <Copy className="size-4" />
      </button>
    </>
  );
}

export function CalculatorSurface({
  settings,
  onClose,
  autoFocus = false,
}: {
  settings: CalculatorSettings;
  onClose?: () => void;
  autoFocus?: boolean;
}) {
  const t = useCalculatorCopy();
  const { toast } = useToast();
  const { navigate } = useOslerRouter();
  const engine = calculatorEngine();
  const canvasRef = React.useRef<HTMLCanvasElement>(null);
  const rootRef = React.useRef<HTMLDivElement>(null);
  const [state, setState] = React.useState(engine.state);
  const [downCode, setDownCode] = React.useState<number | null>(null);
  const [poweringOff, setPoweringOff] = React.useState(false);
  const downTimer = React.useRef(0);
  const powerOffTimer = React.useRef(0);
  const poweringOffRef = React.useRef(false);
  const shiftArmed = React.useRef(false);

  // A pending power-off must not outlive the surface: if the widget
  // is closed some other way (Escape, drag handle) and reopened
  // inside the fade window, a stale timer would toggle SHIFT on the
  // shared engine and close the fresh window.
  React.useEffect(() => () => {
    window.clearTimeout(downTimer.current);
    window.clearTimeout(powerOffTimer.current);
  }, []);

  React.useEffect(() => {
    engine.speed = settings.speed;
    engine.setEngine(settings.engine);
  }, [engine, settings.speed, settings.engine]);

  // Attach to the session engine and paint the LCD from its stabilized
  // VRAM on every frame it emits.
  React.useEffect(() => {
    const detach = engine.attach();
    let lastPainted: Uint8Array | null = null;
    let lastState = "";
    const paint = () => {
      setState(engine.state);
      // Skip the repaint when the presented frame is byte-identical
      // (cursor held phase, repeated press emits): comparing 512
      // bytes is far cheaper than repainting ~3k LCD dots.
      if (
        engine.state === "ready" && lastState === "ready" && lastPainted
        && lastPainted.every((byte, i) => byte === engine.disp[i])
      ) return;
      lastState = engine.state;
      lastPainted = engine.state === "ready" ? Uint8Array.from(engine.disp) : null;
      const cvs = canvasRef.current;
      const ctx = cvs?.getContext("2d");
      if (!cvs || !ctx) return;
      const { canvasWidth: W, canvasHeight: H, dot, originY } = CALCULATOR_LCD;
      const colors = settings.darkMode ? CALCULATOR_LCD_COLORS.dark : CALCULATOR_LCD_COLORS.light;
      ctx.fillStyle = colors.paper;
      ctx.fillRect(0, 0, W, H);
      if (engine.state !== "ready") return;
      const b = engine.disp;
      // Annunciator strip as printed on the real display: fixed
      // measured positions (not equal slots), condensed bold
      // capitals, S/A/D/R/G as paper letters in solid ink squares,
      // scroll triangles as filled polygons, our colourways kept.
      ctx.font = '700 34px "Arial Narrow", "Liberation Sans Narrow", "Roboto Condensed", "Noto Sans Condensed", sans-serif';
      ctx.textBaseline = "alphabetic";
      CALCULATOR_STATUS.forEach(([label, byte, mask, x, width, kind]) => {
        if (!(b[byte] & mask)) return;
        ctx.fillStyle = colors.ink;
        if (kind === "down" || kind === "up") {
          ctx.beginPath();
          if (kind === "down") {
            ctx.moveTo(x, 5); ctx.lineTo(x + width - 1, 5); ctx.lineTo(x + width / 2, 29);
          } else {
            ctx.moveTo(x, 29); ctx.lineTo(x + width - 1, 29); ctx.lineTo(x + width / 2, 5);
          }
          ctx.closePath();
          ctx.fill();
          return;
        }
        // Squeeze to the measured label width so a wider fallback
        // font can never make neighbouring groups collide.
        const measured = ctx.measureText(label).width;
        const squeeze = Math.min(0.9, (kind === "box" ? width - 8 : width) / measured);
        if (kind === "box") ctx.fillRect(x, 3, width, 29);
        ctx.fillStyle = kind === "box" ? colors.paper : colors.ink;
        ctx.save();
        ctx.translate(kind === "box" ? x + (width - measured * squeeze) / 2 : x, 0);
        ctx.scale(squeeze, 1);
        ctx.fillText(label, 0, 29);
        ctx.restore();
      });
      const ox = (W - 96 * dot) / 2;
      const dots = new Path2D();
      for (let iy = 0; iy < 31; iy += 1) {
        for (let ix = 0; ix < 12; ix += 1) {
          const byte = b[(iy + 1) * 16 + ix];
          if (!byte) continue;
          for (let bit = 0; bit < 8; bit += 1) {
            if (byte & (0x80 >> bit)) {
              dots.rect(ox + (ix * 8 + bit) * dot, originY + iy * dot, dot, dot);
            }
          }
        }
      }
      // Ink explicitly: on a face with no annunciator lit (MODE 0
      // QR check) the strip loop never sets fillStyle, so the dots
      // would paint in the paper colour and the screen looks empty.
      ctx.fillStyle = colors.ink;
      ctx.fill(dots);
    };
    paint();
    const unsubscribe = engine.subscribe(paint);
    return () => {
      unsubscribe();
      detach();
    };
  }, [engine, settings.darkMode]);

  React.useEffect(() => {
    if (autoFocus) rootRef.current?.focus();
  }, [autoFocus]);

  const press = React.useCallback((code: number) => {
    // The power-off fade is already running; further presses would
    // reach the engine after SHIFT is toggled back off (or re-arm
    // it), so the dying surface takes no more input.
    if (poweringOffRef.current) return;
    if (settings.haptic) haptic("light");
    setDownCode(code);
    window.clearTimeout(downTimer.current);
    downTimer.current = window.setTimeout(() => setDownCode(null), 140);
    // SHIFT+AC is OFF on the real calculator: in the floating widget
    // it plays the LCD power-off fade and closes the window (there is
    // no X button). AC itself is not sent, and SHIFT is toggled back
    // off before closing so reopening does not find it still armed.
    if (code === 66 && shiftArmed.current && onClose) {
      shiftArmed.current = false;
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      poweringOffRef.current = true;
      setPoweringOff(true);
      powerOffTimer.current = window.setTimeout(() => {
        engine.press(7);
        onClose();
      }, reduced ? 0 : 320);
      return;
    }
    // SHIFT+= copies the result (no copy button on the floating
    // body; the page pills still work). Equals is not sent, and
    // SHIFT is toggled back off so it does not stay armed.
    if (code === 96 && shiftArmed.current) {
      shiftArmed.current = false;
      engine.press(7);
      void copyCalculatorResult(settings, t, toast);
      return;
    }
    shiftArmed.current = code === 7 ? !shiftArmed.current : false;
    engine.press(code);
  }, [engine, onClose, settings, t, toast]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    // Enter/Space on a focused overlay button activates that button,
    // not the calculator's equals key. Escape closes the floating
    // widget (escape stack) instead of also pressing AC.
    if ((e.target as HTMLElement).closest("button") && (e.key === "Enter" || e.key === " ")) return;
    if (e.key === "Escape" && onClose) return;
    if (e.repeat && !["Backspace", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.key)) return;
    const code = CALCULATOR_KEYBOARD[e.key];
    if (code === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    press(code);
  };

  return (
    <div
      ref={rootRef}
      tabIndex={0}
      role="application"
      aria-label={t("sciCalc.title")}
      onKeyDown={onKeyDown}
      className="osler-calculator-surface relative w-full select-none overflow-hidden outline-none focus-visible:outline-none"
      style={{
        aspectRatio: `${CALCULATOR_BODY.width} / ${CALCULATOR_BODY.height}`,
        // One corner silhouette on all four corners: the artwork's
        // bottom radius (~62x76px of 548x1041) applied to the top
        // too, per Eyad — the artwork's own top corners (~51x36px)
        // looked squarer than the bottom. overflow-hidden clips the
        // square image corners to this shape.
        borderRadius: "11.3% / 7.3%",
      }}
    >
      {/* SVG body traced identically from the original artwork with measured key hit-areas over it.
          Vector edges/legends stay sharp at page and widget sizes.
          pointer-events-none: the artwork is not a picture to open —
          without it a tap between keys hit the global image lightbox
          delegation and covered the calculator with a zoom viewer. */}
      {/* img-eager-ok: the body is the surface; it paints with the first frame */}
      <img
        src={CALCULATOR_BODY_URL}
        alt=""
        decoding="async"
        draggable={false}
        data-lightbox="false"
        className="pointer-events-none absolute inset-0 h-full w-full"
      />
      {/* The SVG carries the LCD black frame and paper at the same
          measured geometry as the canvas below; no CSS repaint or
          backing is needed over vector artwork. */}
      {/* LCD paper corner radius is ~5 units of the 548-unit artwork, so it
          scales with the body (cqw = body width): a fixed 3px radius
          let the paper corners poke into the black frame at page
          size and over-rounded them in a small widget. */}
      <canvas
        ref={canvasRef}
        width={CALCULATOR_LCD.canvasWidth}
        height={CALCULATOR_LCD.canvasHeight}
        className="pointer-events-none absolute"
        style={{
          left: CALCULATOR_LCD.left,
          top: CALCULATOR_LCD.top,
          width: CALCULATOR_LCD.width,
          height: CALCULATOR_LCD.height,
          borderRadius: "0.9cqw",
        }}
      />
      <div
        aria-hidden
        className="pointer-events-none absolute"
        style={{
          left: CALCULATOR_LCD.left,
          top: CALCULATOR_LCD.top,
          width: CALCULATOR_LCD.width,
          height: CALCULATOR_LCD.height,
          borderRadius: "0.9cqw",
          boxShadow:
            "inset 0 0 0 1px rgba(20,30,22,.22), inset 0 2px 6px rgba(20,30,22,.20), inset 0 -1px 3px rgba(255,255,255,.25)",
          background:
            "linear-gradient(180deg, rgba(255,255,255,.10), rgba(255,255,255,0) 18%)",
        }}
      />
      {/* Power-off fade: the LCD paper washes over the digits the way
          the real display dies on SHIFT+AC, then the widget closes. */}
      <div
        aria-hidden
        className="pointer-events-none absolute z-10"
        style={{
          left: CALCULATOR_LCD.left,
          top: CALCULATOR_LCD.top,
          width: CALCULATOR_LCD.width,
          height: CALCULATOR_LCD.height,
          borderRadius: "0.9cqw",
          background: settings.darkMode ? CALCULATOR_LCD_COLORS.dark.paper : CALCULATOR_LCD_COLORS.light.paper,
          opacity: poweringOff ? 1 : 0,
          transition: "opacity 300ms ease-out",
        }}
      />
      {CALCULATOR_KEYS.map(([code, x, y, w, h, label]) => (
        <button
          key={label}
          type="button"
          tabIndex={-1}
          aria-label={label.replaceAll("_", " ")}
          title={label === "equals" ? t("sciCalc.shiftEqualsCopy") : label.replaceAll("_", " ")}
          onContextMenu={(e) => e.preventDefault()}
          onPointerDown={(e) => {
            e.preventDefault();
            rootRef.current?.focus();
            press(code);
          }}
          className={cn(
            "absolute touch-manipulation rounded-[18%] [-webkit-tap-highlight-color:transparent]",
            downCode === code && "bg-black/25 shadow-[inset_0_1px_2px_rgba(0,0,0,.5)]",
          )}
          style={{
            left: `${(x / CALCULATOR_BODY.width) * 100}%`,
            top: `${(y / CALCULATOR_BODY.height) * 100}%`,
            width: `${(w / CALCULATOR_BODY.width) * 100}%`,
            height: `${(h / CALCULATOR_BODY.height) * 100}%`,
          }}
        />
      ))}


      {state === "loading" || state === "idle" ? (
        <div
          className="absolute inset-x-[8%] top-[7%] rounded-2xl bg-black/55 text-center text-white backdrop-blur-sm"
          style={{
            // cqw = body width (the page/widget wrapper is the inline
            // container), so the card stays legible on a landscape
            // phone's ~197px body instead of overflowing it.
            fontSize: "clamp(11px, 4.2cqw, 14px)",
            padding: "clamp(8px, 3.5cqw, 12px) clamp(10px, 4.5cqw, 16px)",
          }}
        >
          {t("sciCalc.loading")}
        </div>
      ) : null}
      {state === "no-firmware" ? (
        <div
          className="absolute inset-x-[8%] top-[7%] rounded-2xl bg-black/70 text-center text-white backdrop-blur-sm"
          style={{
            fontSize: "clamp(11px, 4.2cqw, 14px)",
            padding: "clamp(10px, 4.5cqw, 16px)",
          }}
        >
          <p className="font-semibold">{t("sciCalc.noFirmwareTitle")}</p>
          <p className="mt-1 leading-relaxed text-white/80" style={{ fontSize: "0.86em" }}>
            {t("sciCalc.noFirmwareBody")}
          </p>
          <Button
            size="sm"
            className="mt-3"
            onClick={() => {
              haptic("light");
              onClose?.();
              navigate("settings", { section: "plugins" });
            }}
          >
            {t("sciCalc.openSettings")}
          </Button>
        </div>
      ) : null}
      {state === "error" ? (
        <div
          className="absolute inset-x-[8%] top-[7%] rounded-2xl bg-black/70 text-center text-white backdrop-blur-sm"
          style={{
            fontSize: "clamp(11px, 4.2cqw, 14px)",
            padding: "clamp(10px, 4.5cqw, 16px)",
          }}
        >
          <p className="font-semibold">
            {t("sciCalc.loadFailed")}
          </p>
          <Button
            size="sm"
            className="mt-3"
            onClick={() => {
              if (settings.haptic) haptic("light");
              engine.retry();
            }}
          >
            {t("sciCalc.retry")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}