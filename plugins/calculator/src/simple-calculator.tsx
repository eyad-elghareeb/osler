"use client";

import { hasModalAbove, useEscapeLayer } from "@/lib/osler/escape-stack";
import { readLocal, writeLocal, removeLocal } from "@/lib/osler/local";
import * as React from "react";
import { m as Motion } from "framer-motion";
import { Calculator, X, History, Trash2 } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { useCalculatorCopy } from "@plugins/calculator/src/strings";
import { haptic } from "@/lib/osler/native";
import { MOTION_SPRING } from "@/lib/osler/motion";
import { isTextInput } from "@/lib/osler/shortcuts";
import { evaluateExpression, type AngleMode } from "@plugins/calculator/src/calc-engine";

interface HistoryEntry {
  expr: string;
  result: string;
  at: number;
}

const HISTORY_KEY = "osler-calculator-history";
const HISTORY_MAX = 20;
const ROUND_FACTOR = 1e10;

function loadHistory(): HistoryEntry[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = readLocal(HISTORY_KEY);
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
  const dragRef = React.useRef({ startX: 0, startY: 0, posX: 0, posY: 0, id: -1, clW: 272, clH: 320 });

  const onPointerDown = (e: React.PointerEvent) => {
    // The header is the drag handle, but it also holds the History and Close
    // buttons. Capturing the pointer here retargets the compatibility mouse
    // events — including `click` — to the capture target, so pressing either
    // button did nothing and the calculator could not be closed. A press that
    // lands on a control is not a drag.
    if ((e.target as HTMLElement).closest("button")) return;
    const target = e.currentTarget as HTMLElement;
    const panel = target.parentElement as HTMLElement;
    const panelRect = panel.getBoundingClientRect();
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      posX: panelRect.left,
      posY: panelRect.top,
      id: e.pointerId,
      clW: panelRect.width,
      clH: panelRect.height,
    };
    try {
      target.setPointerCapture(e.pointerId);
    } catch {}

    const handleMove = (ev: PointerEvent) => {
      if (ev.pointerId !== dragRef.current.id) return;
      const w = window.innerWidth - dragRef.current.clW - 16;
      const h = window.innerHeight - dragRef.current.clH - 8;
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
  const t = useCalculatorCopy();
  const { t: hostT } = useI18n();
  const [display, setDisplay] = React.useState("0");
  const [equation, setEquation] = React.useState("");
  const [history, setHistory] = React.useState<HistoryEntry[]>(loadHistory);
  const [tapeOpen, setTapeOpen] = React.useState(false);
  const [angle, setAngle] = React.useState<AngleMode>("deg");
  const [memory, setMemory] = React.useState<number | null>(null);
  const ansRef = React.useRef("0");
  const ref = React.useRef<HTMLDivElement>(null);
  const { pos, onPointerDown } = useDrag();

  const pushHistory = React.useCallback((expr: string, result: string) => {
    if (!expr || result === "Error") return;
    setHistory((prev) => {
      const next = [{ expr, result, at: Date.now() }, ...prev].slice(0, HISTORY_MAX);
      try {
        writeLocal(HISTORY_KEY, JSON.stringify(next));
      } catch {}
      return next;
    });
  }, []);

  const clearHistory = React.useCallback(() => {
    haptic("light");
    setHistory([]);
    try {
      removeLocal(HISTORY_KEY);
    } catch {}
  }, []);

  const reuse = React.useCallback((entry: HistoryEntry) => {
    haptic("selection");
    setEquation(entry.result);
    setDisplay(entry.result);
  }, []);

  useEscapeLayer(true, () => { onClose(); return true; }, ref);
  React.useEffect(() => {
    const cb = (e: KeyboardEvent) => {
      // The modal floats over the quiz, whose option inputs stay mounted
      // behind it. Without this guard, typing an answer behind the calculator
      // (or any field on the page) pressed its buttons: `c` cleared the
      // equation, digits and `+`/`-` were swallowed into it.
      if (e.defaultPrevented) return;
      // A stacked modal (exit/finish confirm) owns the keyboard: without
      // this, Enter on its focused button was preventDefaulted into "="
      // here and Escape closed the calculator under the dialog.
      if (hasModalAbove(ref.current)) return;
      if (isTextInput(e.target)) return;
      // Never hijack browser shortcuts (Ctrl/Cmd+C/V, Alt combos).
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      // Suppress the browser default: a keypad button keeps focus after a
      // mouse click, so Enter would otherwise click it a SECOND time after
      // our synthesized key (e.g. "7" + Enter → "77").
      if (e.key === "Enter") { e.preventDefault(); (ref.current?.querySelector('[data-key="="]') as HTMLButtonElement)?.click(); return; }
      if (e.key === "Backspace") { e.preventDefault(); (ref.current?.querySelector('[data-key="←"]') as HTMLButtonElement)?.click(); return; }
      if (e.key === "c" || e.key === "C") { e.preventDefault(); (ref.current?.querySelector('[data-key="C"]') as HTMLButtonElement)?.click(); return; }
      // Keyboard ⇄ keypad mapping. "e" maps to Euler's constant like the
      // keypad; "p" gives π. Functions stay keypad-only.
      const map: Record<string, string> = { "*": "×", "/": "÷", "-": "−", p: "π", e: "e", "(": "(", ")": ")", "^": "^", "!": "!", "%": "%" };
      const mapped = map[e.key] ?? (/^[0-9.]$/.test(e.key) ? e.key : null);
      if (mapped) {
        e.preventDefault();
        (ref.current?.querySelector(`[data-key="${CSS.escape(mapped)}"]`) as HTMLButtonElement)?.click();
      }
    };
    window.addEventListener("keydown", cb);
    return () => window.removeEventListener("keydown", cb);
  }, [onClose]);

  const balancedParens = React.useCallback((eq: string) => {
    let depth = 0;
    for (const ch of eq) {
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
    }
    return depth;
  }, []);

  const compute = (expr: string): string => {
    if (!expr) return "0";
    try {
      const val = evaluateExpression(expr, angle);
      const out = Math.round(val * ROUND_FACTOR) / ROUND_FACTOR;
      return String(out);
    } catch {
      return "Error";
    }
  };

  // Insert a raw token with implicit multiplication and operator cleanup:
  // a digit after a value continues the number; a lone leading zero is
  // replaced; a value or "(" after a value inserts ×; ")" is only appended
  // while a group is open; a binary op after an op replaces it (except the
  // unary minus, which may follow an op or an opening paren).
  const insert = React.useCallback((key: string) => {
    setEquation((eq) => {
      const last = eq[eq.length - 1] ?? "";
      const lastIsValue = /[0-9.]/.test(last) || last === "π" || last === "e" || last === ")" || last === "!" || last === "%";
      if (/^[0-9.]$/.test(key)) {
        // Continuing a number (after digit/dot) or after a clean start.
        if (eq === "0" && key !== ".") return key;
        if (key === "." && last === ".") return eq; // no double decimal point
        if (/[0-9.]/.test(last) || last === "") return eq + key;
        return eq + "×" + key;
      }
      if (/^-?\d+(\.\d+)?$/.test(key)) {
        // A complete recalled numeric value (MR/Ans), possibly multi-digit or
        // negative. Single digits are handled above; this must precede the
        // "no operand" guard so recall works on an empty equation.
        if (lastIsValue) return eq + "×" + key;
        return eq + key;
      }
      if (key === ")") {
        if (last === "(" || balancedParens(eq) <= 0) return eq;
        return eq + ")";
      }
      if (key === "(") {
        if (lastIsValue) return eq + "×(";
        return eq + "(";
      }
      if (key === "π" || key === "e") {
        if (lastIsValue) return eq + "×" + key;
        return eq + key;
      }
      if (key === "!" || key === "%") {
        if (lastIsValue) return eq + key;
        return eq; // refuse: postfix ops need a value behind them
      }
      // Function inserts (sin/√/ln/…) auto-open their paren.
      if (key.endsWith("(")) {
        if (lastIsValue) return eq + "×" + key;
        return eq + key;
      }
      // Binary operators.
      if (key === "−") {
        // Unary minus right after another op or an opening paren.
        if (/[(×÷−+^]$|^\s*$/.test(eq)) return eq + key;
        return eq + key; // otherwise plain binary minus
      }
      if (!eq) return eq; // refuse a binary op without anything to act on
      if (/[×÷+−^]$/.test(last)) return eq.slice(0, -1) + key; // replace
      if (last === "(") return eq; // refuse an op to start a group (− handled above)
      return eq + key;
    });
  }, [balancedParens]);

  // Sci keys print compact labels but insert their engine-ready forms.
  const INSERT_MAP: Record<string, string> = {
    sin: "sin(", cos: "cos(", tan: "tan(", ln: "ln(", log: "log(", "√": "√(", "x²": "^2",
  };

  const press = (key: string) => {
    if (key === "C") {
      setEquation("");
      setDisplay("0");
      haptic("light");
      return;
    }
    if (key === "=") {
      const src = equation || display;
      const result = compute(src);
      pushHistory(src, result);
      haptic(result === "Error" ? "error" : "success");
      if (result !== "Error") ansRef.current = result;
      setDisplay(result);
      setEquation(result === "Error" ? "" : result);
      return;
    }
    if (key === "←") {
      haptic("selection");
      setEquation((eq) => {
        const next = eq.slice(0, -1);
        setDisplay(next || "0");
        return next;
      });
      return;
    }
    if (key === "deg" || key === "rad") {
      setAngle((a) => (a === "deg" ? "rad" : "deg"));
      haptic("selection");
      return;
    }
    if (key === "M+") {
      haptic("light");
      const v = compute(equation || display);
      if (v !== "Error") setMemory(parseFloat(v));
      return;
    }
    if (key === "MR") {
      if (memory == null) return;
      haptic("selection");
      insert(String(Math.round(memory * ROUND_FACTOR) / ROUND_FACTOR));
      return;
    }
    if (key === "MC") {
      haptic("light");
      setMemory(null);
      return;
    }
    if (key === "Ans") {
      insert(ansRef.current);
      return;
    }
    insert(INSERT_MAP[key] ?? key);
  };

  // Keypad: a scientific strip on top (functions, constants, powers) and the
  // familiar numeric pad below. Same height per row keeps the panel compact.
  const sciKeys = ["sin", "cos", "tan", "x²", "√", "ln", "log", "(", ")", "^", "π", "e", "%", "!", "deg"] as const;
  const numKeys = ["C", "←", "÷", "×", "7", "8", "9", "−", "4", "5", "6", "+", "1", "2", "3", "=", "0", "."] as const;

  return (
    <Motion.div
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: 20 }}
      transition={MOTION_SPRING.soft}
      ref={ref}
      role="dialog"
      aria-modal="false"
      aria-label={t("calculator.title")}
      className="fixed z-50 bg-card border border-border rounded-xl shadow-e4 w-72 overflow-hidden"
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
            aria-label={hostT("common.close")}
          >
            <X className="size-3.5" />
          </button>
        </div>
      </div>
      <div className="p-2.5">
        <div className="bg-muted rounded-lg p-2 mb-2 text-end">
          <div className="text-2xs text-muted-foreground h-3 tabular-nums truncate">
            {equation || "\u00A0"}
          </div>
          <div className="text-xl font-semibold tabular-nums truncate" dir="ltr">
            {display}
            {angle === "rad" && <span className="ms-1.5 text-2xs font-medium text-muted-foreground uppercase">rad</span>}
          </div>
        </div>
        {tapeOpen && (
          <div className="mb-2 rounded-lg border border-border overflow-hidden">
            <div className="flex items-center justify-between px-2 py-1 border-b border-border bg-muted/40">
              <span className="text-2xs font-semibold text-muted-foreground">{t("calculator.history")}</span>
              {history.length > 0 && (
                <button
                  onClick={clearHistory}
                  className="flex items-center gap-1 text-2xs text-muted-foreground hover:text-destructive transition-colors"
                  aria-label={t("calculator.clearHistory")}
                >
                  <Trash2 className="size-3" />
                  {t("calculator.clearHistory")}
                </button>
              )}
            </div>
            <div className="max-h-28 overflow-y-auto osler-scroll">
              {history.length === 0 ? (
                <p className="text-2xs text-muted-foreground text-center py-3 px-2">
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
                    <div className="text-2xs text-muted-foreground tabular-nums truncate" dir="ltr">{h.expr}</div>
                    <div className="text-xs font-semibold tabular-nums truncate" dir="ltr">= {h.result}</div>
                  </button>
                ))
              )}
            </div>
          </div>
        )}
        {/* Memory strip */}
        <div className="flex items-center gap-1 mb-1.5">
          {(["Ans", "M+", "MR", "MC"] as const).map((b) => (
            <button
              key={b}
              type="button"
              data-key={b}
              onClick={() => press(b)}
              disabled={b === "MR" && memory == null}
              aria-label={t(b === "Ans" ? "calculator.lastAnswer" : b === "M+" ? "calculator.memoryAdd" : b === "MR" ? "calculator.memoryRecall" : "calculator.memoryClear")}
              className={`flex-1 h-7 rounded-md text-2xs font-semibold transition-colors disabled:opacity-40 disabled:cursor-default ${
                b === "Ans"
                  ? "bg-primary/10 text-primary-bright hover:bg-primary/15"
                  : "bg-muted hover:bg-muted/70 text-foreground"
              }`}
            >
              {b}
            </button>
          ))}
        </div>
        {/* Scientific strip */}
        <div className="grid grid-cols-5 gap-1 mb-1.5">
          {sciKeys.map((b) => {
            const isAngle = b === "deg";
            const label = isAngle ? angle : b;
            return (
              <button
                key={b}
                type="button"
                data-key={b}
                onClick={() => press(b)}
                aria-label={isAngle ? t(angle === "deg" ? "calculator.angleDeg" : "calculator.angleRad") : undefined}
                className={`h-8 rounded-lg text-2xs font-semibold tabular-nums transition-colors ${
                  isAngle
                    ? angle === "deg"
                      ? "bg-primary/10 text-primary-bright"
                      : "bg-muted text-muted-foreground hover:text-foreground"
                    : "bg-secondary text-secondary-foreground hover:bg-secondary/80"
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>
        <div className="grid grid-cols-4 gap-1">
          {numKeys.map((b) => {
            const isOp = ["÷", "×", "−", "+"].includes(b);
            const isAction = ["C", "←"].includes(b);
            const isEq = b === "=";
            return (
              <button
                key={b}
                type="button"
                data-key={b}
                onClick={() => press(b)}
                className={`h-9 rounded-lg text-xs font-semibold transition-colors ${
                  isEq
                    ? "bg-primary text-primary-foreground hover:bg-primary/90"
                    : isOp
                    ? "bg-primary/85 text-primary-foreground hover:bg-primary"
                    : isAction
                    ? "bg-destructive/10 text-destructive hover:bg-destructive/20"
                    : "bg-muted hover:bg-muted/70"
                } ${b === "0" ? "col-span-2" : ""}`}
              >
                {b}
              </button>
            );
          })}
        </div>
      </div>
    </Motion.div>
  );
}
