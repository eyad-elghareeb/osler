"use client";

import * as React from "react";
import { motion } from "framer-motion";
import { Calculator, X, History, Trash2 } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { MOTION_SPRING } from "@/lib/osler/motion";
import { isTextInput } from "@/lib/osler/shortcuts";

interface HistoryEntry {
  expr: string;
  result: string;
  at: number;
}

const HISTORY_KEY = "osler-calculator-history";
const HISTORY_MAX = 20;

function loadHistory(): HistoryEntry[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.slice(0, HISTORY_MAX) : [];
  } catch {
    return [];
  }
}

// Pointer-based drag (mouse + touch). The header is the handle; movement is
// tracked on window so fast flicks don't lose the gesture. Clamped to the
// viewport so the panel can't be thrown off-screen on small phones.
function useDrag(initialPos?: { x: number; y: number }) {
  const [pos, setPos] = React.useState(initialPos ?? null);
  const dragRef = React.useRef({ startX: 0, startY: 0, posX: 0, posY: 0, id: -1 });

  const onPointerDown = (e: React.PointerEvent) => {
    // The header is the drag handle, but it also holds the History and Close
    // buttons. Capturing the pointer here retargets the compatibility mouse
    // events — including `click` — to the capture target, so pressing either
    // button did nothing and the calculator could not be closed. A press that
    // lands on a control is not a drag.
    if ((e.target as HTMLElement).closest("button")) return;
    const target = e.currentTarget as HTMLElement;
    const rect = target.getBoundingClientRect();
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      posX: rect.left,
      posY: rect.top,
      id: e.pointerId,
    };
    try {
      target.setPointerCapture(e.pointerId);
    } catch {}

    const handleMove = (ev: PointerEvent) => {
      if (ev.pointerId !== dragRef.current.id) return;
      const w = window.innerWidth - 272;
      const h = window.innerHeight - 320;
      setPos({
        x: Math.min(Math.max(0, dragRef.current.posX + (ev.clientX - dragRef.current.startX)), Math.max(0, w)),
        y: Math.min(Math.max(0, dragRef.current.posY + (ev.clientY - dragRef.current.startY)), Math.max(0, h)),
      });
    };

    const handleUp = (ev: PointerEvent) => {
      if (ev.pointerId !== dragRef.current.id) return;
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleUp);
      window.removeEventListener("pointercancel", handleUp);
    };

    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleUp);
    window.addEventListener("pointercancel", handleUp);
  };

  return { pos, onPointerDown };
}

export function CalculatorModal({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const [display, setDisplay] = React.useState("0");
  const [equation, setEquation] = React.useState("");
  const [history, setHistory] = React.useState<HistoryEntry[]>(loadHistory);
  const [tapeOpen, setTapeOpen] = React.useState(false);
  const ref = React.useRef<HTMLDivElement>(null);
  const { pos, onPointerDown } = useDrag();

  const pushHistory = React.useCallback((expr: string, result: string) => {
    if (!expr || result === "Error") return;
    setHistory((prev) => {
      const next = [{ expr, result, at: Date.now() }, ...prev].slice(0, HISTORY_MAX);
      try {
        localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
      } catch {}
      return next;
    });
  }, []);

  const clearHistory = React.useCallback(() => {
    haptic("light");
    setHistory([]);
    try {
      localStorage.removeItem(HISTORY_KEY);
    } catch {}
  }, []);

  const reuse = React.useCallback((entry: HistoryEntry) => {
    haptic("selection");
    setEquation(entry.result);
    setDisplay(entry.result);
  }, []);

  React.useEffect(() => {
    const cb = (e: KeyboardEvent) => {
      // The modal floats over the quiz, whose option inputs stay mounted
      // behind it. Without this guard, typing an answer behind the calculator
      // (or any field on the page) pressed its buttons: `c` cleared the
      // equation, digits and `+`/`-` were swallowed into it.
      if (isTextInput(e.target)) return;
      if (e.key === "Escape") onClose();
      if (/^[0-9.+\-*/]$/.test(e.key)) {
        const btn = ref.current?.querySelector(
          `[data-key="${e.key}"]`
        ) as HTMLButtonElement;
        btn?.click();
      }
      if (e.key === "Enter") {
        (ref.current?.querySelector('[data-key="="]') as HTMLButtonElement)?.click();
      }
      if (e.key === "Backspace") {
        (ref.current?.querySelector('[data-key="←"]') as HTMLButtonElement)?.click();
      }
      if (e.key === "c" || e.key === "C") {
        (ref.current?.querySelector('[data-key="C"]') as HTMLButtonElement)?.click();
      }
    };
    window.addEventListener("keydown", cb);
    return () => window.removeEventListener("keydown", cb);
  }, [onClose]);

  const compute = (expr: string): string => {
    if (!expr) return "0";
    const tokens = expr.match(/(\d+\.?\d*|\.\d+|[+\-*/])/g);
    if (!tokens) return "Error";
    const pass1: (number | string)[] = [];
    let i = 0;
    while (i < tokens.length) {
      const t = tokens[i];
      if (t === "*" || t === "/") {
        const left = pass1.pop() as number;
        const right = parseFloat(tokens[++i]);
        if (t === "*") pass1.push(left * right);
        else {
          if (right === 0) return "Error";
          pass1.push(left / right);
        }
      } else if (t === "+" || t === "-") {
        pass1.push(t);
      } else {
        pass1.push(parseFloat(t));
      }
      i++;
    }
    let result = pass1[0] as number;
    for (let j = 1; j < pass1.length; j += 2) {
      const op = pass1[j] as string;
      const right = pass1[j + 1] as number;
      if (op === "+") result += right;
      else if (op === "-") result -= right;
    }
    if (!isFinite(result)) return "Error";
    return String(Math.round(result * 1e10) / 1e10);
  };

  const press = (key: string) => {
    if (key === "C") {
      setDisplay("0");
      setEquation("");
      return;
    }
    if (key === "=") {
      const src = equation || display;
      const result = compute(src);
      pushHistory(src, result);
      haptic(result === "Error" ? "error" : "light");
      setDisplay(result);
      setEquation(result === "Error" ? "" : result);
      return;
    }
    if (key === "←") {
      const next = equation.slice(0, -1);
      setEquation(next);
      setDisplay(next || "0");
      return;
    }
    const next = equation + key;
    setEquation(next);
    setDisplay(next);
  };

  const buttons = [
    ["C", "←", "/", "*"],
    ["7", "8", "9", "-"],
    ["4", "5", "6", "+"],
    ["1", "2", "3", "="],
    ["0", "."],
  ];

  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: 20 }}
      transition={MOTION_SPRING.soft}
      ref={ref}
      className="fixed z-50 bg-card border border-border rounded-xl shadow-e4 w-64 overflow-hidden"
      style={pos ? { left: pos.x, top: pos.y } : { right: 16, bottom: 80 }}
    >
      <div
        className="px-3 py-2 border-b border-border flex items-center justify-between bg-primary text-primary-foreground cursor-grab active:cursor-grabbing touch-none select-none"
        onPointerDown={onPointerDown}
      >
        <div className="flex items-center gap-1.5">
          <Calculator className="size-3.5" />
          <span className="text-xs font-semibold">{t("calculator.title")}</span>
        </div>
        <div className="flex items-center gap-1">
          <button
            onClick={() => { haptic("selection"); setTapeOpen((o) => !o); }}
            className="size-7 rounded-lg hover:bg-primary-foreground/15 active:bg-primary-foreground/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-foreground/60 flex items-center justify-center transition-colors"
            aria-label={t("calculator.history")}
            aria-pressed={tapeOpen}
            title={t("calculator.history")}
          >
            <History className="size-3.5" />
          </button>
          <button
            onClick={onClose}
            className="size-7 rounded-lg hover:bg-primary-foreground/15 active:bg-primary-foreground/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-foreground/60 flex items-center justify-center transition-colors"
            aria-label={t("common.close")}
          >
            <X className="size-3.5" />
          </button>
        </div>
      </div>
      <div className="p-2.5">
        <div className="bg-muted rounded-lg p-2 mb-2 text-right">
          <div className="text-[11px] text-muted-foreground h-3 tabular-nums truncate">
            {equation || "\u00A0"}
          </div>
          <div className="text-xl font-semibold tabular-nums truncate">
            {display}
          </div>
        </div>
        {tapeOpen && (
          <div className="mb-2 rounded-lg border border-border overflow-hidden">
            <div className="flex items-center justify-between px-2 py-1 border-b border-border bg-muted/40">
              <span className="text-[11px] font-semibold text-muted-foreground">{t("calculator.history")}</span>
              {history.length > 0 && (
                <button
                  onClick={clearHistory}
                  className="flex items-center gap-1 text-[11px] text-muted-foreground hover:text-destructive transition-colors"
                  aria-label={t("calculator.clearHistory")}
                >
                  <Trash2 className="size-3" />
                  {t("calculator.clearHistory")}
                </button>
              )}
            </div>
            <div className="max-h-28 overflow-y-auto osler-scroll">
              {history.length === 0 ? (
                <p className="text-[11px] text-muted-foreground text-center py-3 px-2">
                  {t("calculator.emptyHistory")}
                </p>
              ) : (
                history.map((h, i) => (
                  <button
                    key={`${h.at}-${i}`}
                    type="button"
                    onClick={() => reuse(h)}
                    className="w-full text-end px-2 py-1.5 hover:bg-muted/60 transition-colors border-b border-border/50 last:border-0"
                    title={h.expr}
                  >
                    <div className="text-[11px] text-muted-foreground tabular-nums truncate" dir="ltr">{h.expr}</div>
                    <div className="text-xs font-semibold tabular-nums truncate" dir="ltr">= {h.result}</div>
                  </button>
                ))
              )}
            </div>
          </div>
        )}
        <div className="grid grid-cols-4 gap-1">
          {buttons.flat().map((b) => {
            const isOp = ["/", "*", "-", "+", "="].includes(b);
            const isAction = ["C", "←"].includes(b);
            const isZero = b === "0";
            return (
              <button
                key={b}
                data-key={b}
                onClick={() => press(b)}
                className={`h-9 rounded-lg text-xs font-semibold transition-colors ${
                  isOp
                    ? "bg-primary text-primary-foreground hover:bg-primary/90"
                    : isAction
                    ? "bg-destructive/10 text-destructive hover:bg-destructive/20"
                    : "bg-muted hover:bg-muted/70"
                } ${isZero ? "col-span-2" : ""}`}
              >
                {b}
              </button>
            );
          })}
        </div>
      </div>
    </motion.div>
  );
}
