"use client";

import * as React from "react";
import { m as Motion } from "framer-motion";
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
const ROUND_FACTOR = 1e10;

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

/* ═════════════════════════════════════════════════════════════════════
 * Expression engine — shimmy-free shunting-yard. Tokenize → RPN → eval.
 * Supports + − × ÷ ^ ( ) unary minus, postfix % and !, π / e constants,
 * implicit multiplication (2(3+4), 2π) and one-argument functions that
 * auto-open "(" (sin cos tan asin acos atan ln log √). Trig respects the
 * deg/rad mode. Anything unbalanced or out of domain throws → "Error".
 * ═════════════════════════════════════════════════════════════════════ */

type Tok =
  | { t: "num"; v: string }
  | { t: "op"; v: "+" | "-" | "*" | "/" | "^" | "u-" }
  | { t: "fn"; v: string }
  | { t: "p"; v: "(" | ")" }
  | { t: "post"; v: "!" | "%" }
  | { t: "const"; v: "π" | "e" };

const FN_NAMES = ["asin", "acos", "atan", "sin", "cos", "tan", "log", "ln", "√"] as const;
// Precedence + associativity for shunting-yard. Unary minus sits BETWEEN
// ^ and × ÷: −2² parks the sign as −(2²)… practically 2 2 ^ u-, while
// 2^−3 keeps its exponent sign. Postfix ties directly to their operand.
const PREC: Record<string, { p: number; right: boolean }> = {
  "+": { p: 1, right: false },
  "-": { p: 1, right: false },
  "*": { p: 2, right: false },
  "/": { p: 2, right: false },
  "^": { p: 3, right: true },
  "u-": { p: 2.5, right: true },
};

function tokenize(src: string): Tok[] {
  const s = src.replace(/[×]/g, "*").replace(/[÷]/g, "/").replace(/[−–]/g, "-").replace(/[\s'’,]/g, "");
  const toks: Tok[] = [];
  let i = 0;
  const prev = () => toks[toks.length - 1];
  // Postfix (% and !) may follow a value, a closing paren, or another
  // postfix op (2!! chains), since they all bind one pending value.
  const posOk = (): boolean => {
    const last = prev();
    return last?.t === "num" || last?.t === "const" || last?.t === "post" || (last?.t === "p" && last.v === ")");
  };
  const needsImplicitMul = (): boolean => {
    const last = prev();
    if (!last) return false;
    return last.t === "num" || last.t === "post" || last.t === "const" || (last.t === "p" && last.v === ")");
  };
  while (i < s.length) {
    const c = s[i];
    if (/[0-9.]/.test(c)) {
      if (needsImplicitMul()) toks.push({ t: "op", v: "*" });
      let j = i;
      while (j < s.length && /[0-9.]/.test(s[j])) j++;
      toks.push({ t: "num", v: s.slice(i, j) });
      i = j;
    } else if (c === "π" || c === "e") {
      if (needsImplicitMul()) toks.push({ t: "op", v: "*" });
      toks.push({ t: "const", v: c });
      i++;
    } else if (c === "√" || /[a-z]/i.test(c)) {
      const fn = FN_NAMES.find((f) => s.startsWith(f, i));
      if (!fn) throw new Error("bad token");
      if (needsImplicitMul()) toks.push({ t: "op", v: "*" });
      toks.push({ t: "fn", v: fn });
      i += fn.length;
      if (s[i] === "(") { toks.push({ t: "p", v: "(" }); i++; }
      else throw new Error("paren");
    } else if (c === "(") {
      if (needsImplicitMul()) toks.push({ t: "op", v: "*" });
      toks.push({ t: "p", v: "(" });
      i++;
    } else if (c === ")") {
      if (prev().t === "op" || prev().t === "fn" || prev().t === "p" && prev().v === "(") throw new Error("empty group");
      toks.push({ t: "p", v: ")" });
      i++;
    } else if (c === "%") {
      if (!posOk()) throw new Error("%");
      toks.push({ t: "post", v: "%" });
      i++;
    } else if (c === "!") {
      if (!posOk()) throw new Error("!");
      toks.push({ t: "post", v: "!" });
      i++;
    } else if (c === "+" || c === "-" || c === "*" || c === "/" || c === "^") {
      // Unary minus: at the start or right after an operator / "(" (or a
      // "^" — 2^−3 keeps its sign for the exponent).
      const last = prev();
      const unaryOK = !last || last.t === "op" || (last.t === "p" && last.v === "(") || last.t === "fn";
      const isUnary = c === "-" && unaryOK;
      if (isUnary) toks.push({ t: "op", v: "u-" });
      else {
        if (prev()?.t === "op" && !isUnary) throw new Error("double op");
        toks.push({ t: "op", v: c });
      }
      i++;
    } else throw new Error("bad char");
  }
  return toks;
}

function toRPN(toks: Tok[]): Tok[] {
  const out: Tok[] = [];
  const stack: Tok[] = [];
  for (const tok of toks) {
    if (tok.t === "num" || tok.t === "const" || tok.t === "post") out.push(tok);
    else if (tok.t === "fn") stack.push(tok);
    else if (tok.t === "op") {
      // Prefix ops (u-) bind to what FOLLOWS them: push directly, never pop.
      if (tok.v === "u-") {
        stack.push(tok);
      } else {
        while (stack.length) {
          const top = stack[stack.length - 1];
          if (top.t === "p" || top.t === "fn") break;
          const a = PREC[top.v];
          const b = PREC[tok.v];
          if (a.p > b.p || (a.p === b.p && !b.right)) out.push(stack.pop()!);
          else break;
        }
        stack.push(tok);
      }
    } else if (tok.t === "p") {
      if (tok.v === "(") stack.push(tok);
      else {
        let foundOpen = false;
        while (stack.length) {
          const top = stack.pop()!;
          if (top.t === "p") { foundOpen = true; break; }
          out.push(top);
        }
        if (!foundOpen) throw new Error("paren");
        if (stack[stack.length - 1]?.t === "fn") out.push(stack.pop()!);
      }
    }
  }
  while (stack.length) {
    const top = stack.pop()!;
    if (top.t === "p") throw new Error("paren");
    out.push(top);
  }
  if (toks.length === 0) throw new Error("empty");
  return out;
}

function factorial(x: number): number {
  if (x < 0 || Math.abs(x - Math.round(x)) > 1e-9 || x > 170) return NaN;
  let acc = 1;
  for (let k = 2; k <= Math.round(x); k++) acc *= k;
  return acc;
}

export type AngleMode = "deg" | "rad";

export function evaluateExpression(src: string, angle: AngleMode): number {
  const rpn = toRPN(tokenize(src));
  const st: number[] = [];
  const trig = (fn: string, x: number): number => {
    if (angle === "deg" && ["sin", "cos", "tan"].includes(fn)) x = (x * Math.PI) / 180;
    let v: number;
    switch (fn) {
      case "sin": v = Math.sin(x); break;
      case "cos": v = Math.cos(x); break;
      case "tan": v = Math.tan(x); break;
      case "asin": v = Math.asin(x); break;
      case "acos": v = Math.acos(x); break;
      case "atan": v = Math.atan(x); break;
      case "ln": v = Math.log(x); break;
      case "log": v = Math.log10(x); break;
      case "√": v = Math.sqrt(x); break;
      default: throw new Error("fn");
    }
    if (angle === "deg" && ["asin", "acos", "atan"].includes(fn)) v = (v * 180) / Math.PI;
    return v;
  };
  for (const tok of rpn) {
    if (tok.t === "num") st.push(parseFloat(tok.v));
    else if (tok.t === "const") st.push(tok.v === "π" ? Math.PI : Math.E);
    else if (tok.t === "fn") {
      const a = st.pop();
      if (a == null) throw new Error("stack");
      st.push(trig(tok.v, a));
    } else if (tok.t === "post") {
      const a = st.pop();
      if (a == null) throw new Error("stack");
      if (tok.v === "%") st.push(a / 100);
      else st.push(factorial(a));
    } else if (tok.t === "op") {
      if (tok.v === "u-") {
        const a = st.pop();
        if (a == null) throw new Error("stack");
        st.push(-a);
      } else {
        const b = st.pop();
        const a = st.pop();
        if (a == null || b == null) throw new Error("stack");
        if (tok.v === "+") st.push(a + b);
        else if (tok.v === "-") st.push(a - b);
        else if (tok.v === "*") st.push(a * b);
        else if (tok.v === "/") st.push(a / b);
        else st.push(Math.pow(a, b));
      }
    }
  }
  if (st.length !== 1) throw new Error("stack");
  const val = st[0];
  if (!isFinite(val) || isNaN(val)) throw new Error("range");
  return val;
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
  const { t } = useI18n();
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
      // Never hijack browser shortcuts (Ctrl/Cmd+C/V, Alt combos).
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "Escape") { onClose(); return; }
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
          <div className="text-xl font-semibold tabular-nums truncate" dir="ltr">
            {display}
            {angle === "rad" && <span className="ms-1.5 text-[10px] font-medium text-muted-foreground uppercase">rad</span>}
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
              className={`flex-1 h-7 rounded-md text-[11px] font-semibold transition-colors disabled:opacity-40 disabled:cursor-default ${
                b === "Ans"
                  ? "bg-primary/10 text-primary hover:bg-primary/15"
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
                className={`h-8 rounded-lg text-[11px] font-semibold tabular-nums transition-colors ${
                  isAngle
                    ? angle === "deg"
                      ? "bg-primary/10 text-primary"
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
