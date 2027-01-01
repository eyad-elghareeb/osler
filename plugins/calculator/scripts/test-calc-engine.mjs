#!/usr/bin/env node
/**
 * Calculator expression engine: `npm run test:calc-engine`.
 *
 * The keypad's numbers land in dose and fluid arithmetic, and the engine is a
 * hand-written shunting-yard with its own precedence table, implicit
 * multiplication, postfix operators and deg/rad trig. A wrong precedence or a
 * silently accepted malformed literal shows a plausible wrong number instead
 * of "Error", so every rule the header comment claims is pinned here:
 * precedence and associativity, unary minus against `^`, implicit
 * multiplication, postfix `%` and `!`, the function set, deg/rad handling,
 * separator normalization, and the error cases that must not evaluate.
 */
import { runNpx } from "../../../scripts/lib/npx.mjs";
import { createRequire } from "node:module";

const OUT = "out/.calc-engine.cjs";
runNpx(
  ["esbuild", "plugins/calculator/src/calc-engine.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${OUT}`, "--log-level=error"],
);

const { evaluateExpression } = createRequire(import.meta.url)(`../../../${OUT}`);

const failures = [];
const near = (actual, expected, label, tol = 1e-9) => {
  if (typeof actual !== "number" || !Number.isFinite(actual) || Math.abs(actual - expected) > tol) {
    failures.push(`${label}: expected ~${expected}, got ${actual}`);
  }
};
/** The engine must refuse this input rather than produce a number. */
const throws = (src, angle, label) => {
  let out;
  try {
    out = evaluateExpression(src, angle);
  } catch {
    return;
  }
  failures.push(`${label}: expected a thrown error for ${JSON.stringify(src)}, got ${out}`);
};
const ev = (src, angle = "deg") => evaluateExpression(src, angle);

/* ── Precedence and associativity ─────────────────────────────────── */
near(ev("1+2*3"), 7, "multiplication binds tighter than addition");
near(ev("(1+2)*3"), 9, "parentheses override precedence");
near(ev("10-4-3"), 3, "subtraction is left associative");
near(ev("1-2-3"), -4, "chained subtraction stays left associative");
near(ev("12/2/3"), 2, "division is left associative");
near(ev("10/4"), 2.5, "division keeps its fraction");
near(ev("2^3^2"), 512, "exponentiation is right associative");
near(ev("2^0.5"), Math.SQRT2, "fractional exponents work");

/* ── Unary minus ──────────────────────────────────────────────────── */
near(ev("-2^2"), -4, "unary minus wraps the whole power (-(2^2))");
near(ev("2^-3"), 0.125, "a unary minus in the exponent keeps its sign");
near(ev("3-(-2)"), 5, "a negative operand after a minus adds");
near(ev("--3"), 3, "double negation cancels");
near(ev("-3!"), -6, "unary minus applies to the factorial result");
near(ev("7+-3"), 4, "a unary minus after an operator is a sign");
near(ev("+5"), 5, "a leading unary plus is a sign, not an error");
near(ev("2^+3"), 8, "a unary plus in the exponent keeps the value");
near(ev("7++3"), 10, "a unary plus after an operator is a sign");

/* ── Implicit multiplication ──────────────────────────────────────── */
near(ev("2(3+4)"), 14, "a number before a group multiplies it");
near(ev("(1+2)(3+4)"), 21, "adjacent groups multiply");
near(ev("2(3)(4)"), 24, "chained adjacent groups multiply");
near(ev("2π"), 2 * Math.PI, "a number before a constant multiplies it");
near(ev("2√(9)"), 6, "a number before a function multiplies its result");

/* ── Constants ────────────────────────────────────────────────────── */
near(ev("π"), Math.PI, "pi resolves");
near(ev("e"), Math.E, "e resolves");
near(ev("ln(e)"), 1, "ln(e) is 1");

/* ── Functions ────────────────────────────────────────────────────── */
near(ev("sin(30)"), 0.5, "sin respects degrees");
near(ev("sin(30)", "rad"), Math.sin(30), "sin respects radians");
near(ev("cos(60)"), 0.5, "cos respects degrees");
near(ev("sin(90)"), 1, "sin(90 deg) is 1");
near(ev("tan(45)"), 1, "tan(45 deg) is 1");
near(ev("asin(0.5)"), 30, "asin returns degrees in deg mode");
near(ev("acos(0)"), 90, "acos returns degrees in deg mode");
near(ev("atan(1)"), 45, "atan returns degrees in deg mode");
near(ev("asin(0.5)", "rad"), Math.asin(0.5), "asin returns radians in rad mode");
near(ev("ln(e)"), 1, "ln is the natural log");
near(ev("log(1000)"), 3, "log is base 10");
near(ev("√(16)"), 4, "the square root function works");

/* ── Postfix operators ────────────────────────────────────────────── */
near(ev("50%"), 0.5, "a bare percent divides by 100");
near(ev("3%"), 0.03, "a small bare percent divides by 100");
near(ev("200*10%"), 20, "percent binds to its operand before the product");
near(ev("2%+3"), 3.02, "percent binds tighter than addition");
near(ev("5!"), 120, "factorial multiplies down from the operand");
near(ev("0!"), 1, "0! is 1");
near(ev("3!!"), 720, "postfix operators chain (3! = 6, then 6!)");
near(ev("170!"), 7.257415615307994e306, "170! stays inside the double range", 1e290);

/* ── Input normalization ──────────────────────────────────────────── */
near(ev("7÷2"), 3.5, "the division glyph is accepted");
near(ev("2 − 3"), -1, "the typographic minus and spaces are accepted");
near(ev("1,000+1"), 1001, "commas are treated as thousands separators");
near(ev(" 1 + 2 "), 3, "surrounding spaces are ignored");
near(ev(".5+.5"), 1, "a leading decimal point is accepted");
near(ev("5."), 5, "a trailing decimal point is accepted");

/* ── Malformed input must not produce a number ────────────────────── */
throws("", "deg", "an empty expression is an error");
throws("   ", "deg", "whitespace only is an error");
throws("2+", "deg", "a trailing operator is an error");
throws("2+*3", "deg", "two operators in a row are an error");
throws("2**3", "deg", "a doubled operator is an error");
throws("(2+3", "deg", "an unclosed group is an error");
throws("2+3)", "deg", "an unmatched closing paren is an error");
throws("1+2)", "deg", "a trailing closing paren is an error");
throws("()", "deg", "an empty group is an error");
throws("√9", "deg", "a function without its parenthesis is an error");
throws("sin30", "deg", "a function without its parenthesis is an error");
throws("%5", "deg", "a leading percent is an error");
throws("!5", "deg", "a leading factorial is an error");
throws("5..5", "deg", "a doubled decimal point is an error, not a truncated number");
throws("5..5+1", "deg", "a doubled decimal point inside a longer expression is an error");
throws("1.2.3", "deg", "two decimal points in one literal are an error");
throws("..5", "deg", "a doubled leading decimal point is an error");
throws(")2+3", "deg", "a leading closing paren is an error");
throws("+", "deg", "a lone plus is an error");

/* ── Out-of-domain results must not display as numbers ────────────── */
throws("1/0", "deg", "division by zero is an error");
throws("√(-1)", "deg", "the square root of a negative is an error");
throws("asin(2)", "deg", "asin outside its domain is an error");
throws("(-3)!", "deg", "the factorial of a negative is an error");
throws("5%!", "deg", "the factorial of a fraction is an error");
throws("171!", "deg", "171! overflows the double range");
throws("ln(0)", "deg", "ln(0) is an error");

if (failures.length) {
  console.error(`test:calc-engine FAILED (${failures.length})`);
  for (const f of failures) console.error(" - " + f);
  process.exit(1);
}
console.log("test:calc-engine ok: precedence, unary minus, implicit multiplication, postfix, trig modes, normalization, errors");
