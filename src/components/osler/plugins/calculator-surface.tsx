"use client";

/**
 * The calculator body — the whole window, per the settled spec. The
 * navigation page and the floating widget both render this surface over
 * the one session engine (lib/osler/plugins/calculator.ts), so state
 * survives closing/reopening the floating widget. Settings and firmware
 * loading live in the plugin settings, not here; the only chrome is a
 * small copy / insert-into-note / close cluster over the body corner.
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
} from "@/lib/osler/plugins/calculator";
import { calculatorCopyText } from "@/lib/osler/plugins/calculator-copy";

export function CalculatorSurface({
  settings,
  onClose,
  autoFocus = false,
}: {
  settings: CalculatorSettings;
  onClose?: () => void;
  autoFocus?: boolean;
}) {
  const { t } = useI18n();
  const { toast } = useToast();
  const { navigate } = useOslerRouter();
  const engine = calculatorEngine();
  const canvasRef = React.useRef<HTMLCanvasElement>(null);
  const rootRef = React.useRef<HTMLDivElement>(null);
  const [state, setState] = React.useState(engine.state);
  const [downCode, setDownCode] = React.useState<number | null>(null);
  const [canInsert, setCanInsert] = React.useState(canInsertIntoNote);
  const downTimer = React.useRef(0);

  React.useEffect(() => {
    engine.speed = settings.speed;
  }, [engine, settings.speed]);

  React.useEffect(() => subscribeNoteInsert(() => setCanInsert(canInsertIntoNote())), []);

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

  const [focused, setFocused] = React.useState(false);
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
    <div
      ref={rootRef}
      tabIndex={0}
      role="application"
      aria-label={t("sciCalc.title")}
      onKeyDown={onKeyDown}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      className={cn(
        "relative w-full select-none outline-none rounded-[10%]",
        focused && "ring-2 ring-primary/50",
      )}
      style={{ aspectRatio: `${CALCULATOR_BODY.width} / ${CALCULATOR_BODY.height}` }}
    >
      {/* Measured artwork with key hit-areas; plain img, no re-encode. */}
      {/* img-eager-ok: the body is the surface; it paints with the first frame */}
      <img
        src={CALCULATOR_BODY_URL}
        alt=""
        decoding="async"
        draggable={false}
        className="absolute inset-0 h-full w-full"
      />
      <canvas
        ref={canvasRef}
        width={CALCULATOR_LCD.canvasWidth}
        height={CALCULATOR_LCD.canvasHeight}
        className="absolute"
        style={{
          left: CALCULATOR_LCD.left,
          top: CALCULATOR_LCD.top,
          width: CALCULATOR_LCD.width,
          height: CALCULATOR_LCD.height,
          borderRadius: 3,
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
          borderRadius: 3,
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

      {state === "ready" || onClose ? (
        <div className="absolute end-1 top-1 z-20 flex gap-1">
          {state === "ready" && canInsert ? (
            <button
              type="button"
              aria-label={t("sciCalc.insertNote")}
              title={t("sciCalc.insertNote")}
              onClick={insert}
              className="flex size-8 items-center justify-center rounded-full bg-black/45 text-white backdrop-blur-sm transition-colors hover:bg-black/65 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60"
            >
              <NotebookPen className="size-4" />
            </button>
          ) : null}
          {state === "ready" ? (
          <button
            type="button"
            aria-label={t("sciCalc.copy")}
            title={t("sciCalc.copy")}
            onClick={() => void copy()}
            className="flex size-8 items-center justify-center rounded-full bg-black/45 text-white backdrop-blur-sm transition-colors hover:bg-black/65 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60"
          >
            <Copy className="size-4" />
          </button>
          ) : null}
          {onClose ? (
            <button
              type="button"
              aria-label={t("sciCalc.close")}
              title={t("sciCalc.close")}
              onClick={onClose}
              className="flex size-8 items-center justify-center rounded-full bg-black/45 text-white backdrop-blur-sm transition-colors hover:bg-black/65 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60"
            >
              <X className="size-4" />
            </button>
          ) : null}
        </div>
      ) : null}

      {state === "loading" || state === "idle" ? (
        <div className="absolute inset-x-[8%] top-[7%] rounded-2xl bg-black/55 px-4 py-3 text-center text-sm text-white backdrop-blur-sm">
          {t("sciCalc.loading")}
        </div>
      ) : null}
      {state === "no-firmware" || state === "error" ? (
        <div className="absolute inset-x-[8%] top-[7%] rounded-2xl bg-black/70 p-4 text-center text-white backdrop-blur-sm">
          <p className="text-sm font-semibold">
            {t(state === "error" ? "sciCalc.loadFailed" : "sciCalc.noFirmwareTitle")}
          </p>
          {state === "error" ? (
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
          ) : null}
          {state === "no-firmware" ? (
            <>
              <p className="mt-1 text-xs leading-relaxed text-white/80">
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
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
