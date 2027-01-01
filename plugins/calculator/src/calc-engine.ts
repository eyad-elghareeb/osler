/**
 * Calculator expression engine — shunting-yard tokenize → RPN → evaluate.
 *
 * Pure and React-free so the keypad component and the test share one
 * implementation. Anything unbalanced or out of domain throws, and the caller
 * turns that into "Error" on the display.
 */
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
      // The literal is handed to parseFloat, which stops at a second dot and
      // returns a prefix, so `5..5` used to evaluate to 5. Reject anything
      // that is not a plain decimal instead of silently truncating it.
      const lit = s.slice(i, j);
      if (!/^(?:\d+\.?\d*|\.\d+)$/.test(lit)) throw new Error("bad number");
      toks.push({ t: "num", v: lit });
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
      const last = prev();
      if (!last || last.t === "op" || last.t === "fn" || (last.t === "p" && last.v === "(")) throw new Error("empty group");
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
      // "^" — 2^−3 keeps its sign for the exponent). Unary plus is the same
      // position with no sign to apply, so it is simply dropped: "+5",
      // "2^+3" and "2++3" are values, not errors.
      const last = prev();
      const unaryOK = !last || last.t === "op" || (last.t === "p" && last.v === "(") || last.t === "fn";
      const isUnary = (c === "-" || c === "+") && unaryOK;
      if (isUnary) { if (c === "-") toks.push({ t: "op", v: "u-" }); }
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
