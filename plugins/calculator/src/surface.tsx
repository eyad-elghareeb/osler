"use client";

/**
 * The calculator body — the whole window, per the settled spec. The
 * navigation page and the floating widget both render this surface over
 * the one session engine (plugins/calculator/src/calculator.ts), so state
 * survives closing/reopening the floating widget. Settings and firmware
 * loading live in the plugin settings, not here; the only chrome is a
 * small copy / insert-into-note / close cluster, on the body for the
 * floating widget and in the page margin for the navigation page.
 */

import * as React from "react";
import { Copy, NotebookPen, X } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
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
  CALCULATOR_LCD, CALCULATOR_STATUS, calculatorEngine,
  type CalculatorSettings,
} from "@plugins/calculator/src/calculator";
import { calculatorCopyText } from "@plugins/calculator/src/calculator-copy";

/**
 * Copy-result / insert-into-note buttons, shared by the floating
 * widget's on-body cluster and the page's floating pill cluster (the
 * page pills sit in the margin around the body, so they cannot be
 * rendered from inside the surface). Renders nothing until the engine
 * is ready; insert only while a note editor is listening.
 */
export function CalculatorActionButtons({
  settings,
  buttonClassName,
}: {
  settings: CalculatorSettings;
  buttonClassName: string;
}) {
  const { t } = useI18n();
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

  const copy = async () => {
    const text = calculatorCopyText(engine, settings.copyFormat);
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
  };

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
  chrome = "overlay",
}: {
  settings: CalculatorSettings;
  onClose?: () => void;
  autoFocus?: boolean;
  /**
   * "overlay" (floating widget): copy/insert/close cluster on the body.
   * "none" (navigation page): the page renders its own floating pills
   * in the margin, clear of the LCD at every body size.
   */
  chrome?: "overlay" | "none";
}) {
  const { t } = useI18n();
  const { navigate } = useOslerRouter();
  const engine = calculatorEngine();
  const canvasRef = React.useRef<HTMLCanvasElement>(null);
  const rootRef = React.useRef<HTMLDivElement>(null);
  const [state, setState] = React.useState(engine.state);
  const [downCode, setDownCode] = React.useState<number | null>(null);
  const downTimer = React.useRef(0);

  React.useEffect(() => {
    engine.speed = settings.speed;
    engine.setEngine(settings.engine);
  }, [engine, settings.speed, settings.engine]);

  // Attach to the session engine and paint the LCD from its stabilized
  // VRAM on every frame it emits.
  React.useEffect(() => {
    const detach = engine.attach();
    const paint = () => {
      setState(engine.state);
      const cvs = canvasRef.current;
      const ctx = cvs?.getContext("2d");
      if (!cvs || !ctx) return;
      const { canvasWidth: W, canvasHeight: H, dot, originY, paper } = CALCULATOR_LCD;
      ctx.fillStyle = paper;
      ctx.fillRect(0, 0, W, H);
      if (engine.state !== "ready") return;
      const b = engine.disp;
      ctx.fillStyle = "#1d2620";
      ctx.font = '700 22px ui-monospace, "SF Mono", Menlo, Consolas, monospace';
      ctx.textBaseline = "middle";
      const slot = (W - 24) / CALCULATOR_STATUS.length;
      CALCULATOR_STATUS.forEach(([label, byte, mask], i) => {
        if (!(b[byte] & mask)) return;
        const w = ctx.measureText(label).width;
        const x = 12 + i * slot + (slot - w) / 2;
        ctx.fillText(label, x, 17);
        if (label === "D" || label === "R" || label === "G") {
          ctx.strokeStyle = "#1d2620";
          ctx.lineWidth = 2;
          ctx.strokeRect(x - 3, 3, w + 6, 28);
        }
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
      ctx.fill(dots);
    };
    paint();
    const unsubscribe = engine.subscribe(paint);
    return () => {
      unsubscribe();
      detach();
    };
  }, [engine]);

  React.useEffect(() => {
    if (autoFocus) rootRef.current?.focus();
  }, [autoFocus]);

  const press = React.useCallback((code: number) => {
    if (settings.haptic) haptic("light");
    setDownCode(code);
    window.clearTimeout(downTimer.current);
    downTimer.current = window.setTimeout(() => setDownCode(null), 140);
    engine.press(code);
  }, [engine, settings.haptic]);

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
      className="osler-calculator-surface relative w-full select-none overflow-hidden outline-none"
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
      {/* Measured artwork with key hit-areas; plain img, no re-encode.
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
      {/* The LCD's black frame, drawn in CSS over the artwork's own
          frame (measured bbox x42-504, y44-247 of 548x1041, corner
          radius ~14px). The artwork frame alone kept showing pale
          wedges outside its rounded corners on device, so the frame
          is repainted here and covers whatever the artwork carries
          underneath; the paper canvas sits inside it. */}
      {/* Body-colour backing slightly larger than the frame: the
          frame's rounded corners cut away to whatever is beneath, so
          any pale wedge in a cached older artwork showed through the
          corner. This backing (body colour #20242a) hides it. */}
      <div
        aria-hidden
        className="pointer-events-none absolute"
        style={{
          left: "6.2%",
          top: "2.9%",
          width: "87.6%",
          height: "22%",
          borderRadius: "2cqw",
          background: "#20242a",
        }}
      />
      <div
        aria-hidden
        className="pointer-events-none absolute bg-black"
        style={{
          left: "7.6642%",
          top: "4.2267%",
          width: "84.6715%",
          height: "19.5005%",
          borderRadius: "2.55cqw",
        }}
      />
      {/* LCD paper corner radius is ~5px of the 548px artwork, so it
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
      {CALCULATOR_KEYS.map(([code, x, y, w, h, label]) => (
        <button
          key={label}
          type="button"
          tabIndex={-1}
          aria-label={label.replaceAll("_", " ")}
          title={label.replaceAll("_", " ")}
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

      {chrome === "overlay" && (state === "ready" || onClose) ? (
        // Bottom-start dead strip below the key rows: the top corners
        // overlap the LCD paper (and its status row) at widget widths,
        // and the bottom-end corner carries the resize handle. The
        // strip is only 7.4% of the body height, so the cluster scales
        // with the body (cqw) and drops its 44px touch halo under a
        // 240px body — a fixed 28px cluster plus halo stole taps from
        // the bottom key row at small widget widths.
        <div className="absolute bottom-[min(0.25rem,1.5cqw)] start-[min(0.25rem,1.5cqw)] z-20 flex gap-1">
          <CalculatorActionButtons
            settings={settings}
            buttonClassName="osler-touch-halo flex size-[min(1.75rem,10.5cqw)] items-center justify-center rounded-full bg-black/45 text-white backdrop-blur-sm transition-colors hover:bg-black/65 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 @max-[15rem]:after:hidden"
          />
          {onClose ? (
            <button
              type="button"
              aria-label={t("sciCalc.close")}
              title={t("sciCalc.close")}
              onClick={onClose}
              className="osler-touch-halo flex size-[min(1.75rem,10.5cqw)] items-center justify-center rounded-full bg-black/45 text-white backdrop-blur-sm transition-colors hover:bg-black/65 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 @max-[15rem]:after:hidden"
            >
              <X className="size-4" />
            </button>
          ) : null}
        </div>
      ) : null}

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