/**
 * Copy-result extraction for the scientific calculator. In ROM mode it is read from the
 * emulated machine's battery RAM (mapped and verified against the
 * 2nd-edition firmware in Node, 2026-12-30):
 *
 * - Gate: RAM +0xFE is 0x03 (result shown) or 0x23 (history recall);
 *   anything else means no current result, so copy refuses rather than
 *   pairing a fresh expression with a stale answer.
 * - Expression: token stream at +0x154, decoded with the table below;
 *   an unknown token refuses expression mode instead of truncating.
 * - Result: displayed form from the token buffer at +0x398, except
 *   S⇔D/repeating states (type byte +0x100 = AA/EE) where that buffer
 *   is unreliable and the 10-byte register at +0x140 is decoded
 *   instead — packed-BCD decimal, exact surd (0x80 marker) or exact
 *   fraction. Copy is as-displayed: 1/3 copies "1/3", √2 copies "√2".
 */

import type { CalculatorCopyFormat } from "./calculator";

interface CopySource {
  ramView?: () => Uint8Array | null;
  resultText(): string;
}

const STATE_ADDR = 0x0fe;
const TYPE_ADDR = 0x100;
const RESULT_ADDR = 0x140;
const EXPRESSION_ADDR = 0x154;
const DISPLAY_ADDR = 0x398;

/** Firmware token byte → text. Template slots (B8…B9, BA separator,
 *  BB/BC wrappers, 21 placeholder) render as parentheses or nothing. */
const TOKEN_TEXT: Record<number, string> = {
  0x21: "□", 0x25: "%", 0x2b: "+", 0x2c: ",", 0x2d: "-", 0x2e: ".",
  0x28: "(", 0x29: ")", 0x4e: "×", 0x4f: "÷", 0x54: "M", 0x57: "!",
  0x58: "x", 0x59: "y", 0x5c: "°", 0x5d: "Π(", 0x5e: "^", 0x60: "-",
  0x63: "Abs(", 0x68: "log(", 0x6a: "∫(", 0x6b: "d/dx(", 0x6c: "Pol(",
  0x6d: "Rec(", 0x73: "e^", 0x74: "×10^", 0x7c: "⌟", 0x81: "e",
  0x82: "π", 0x8b: "Ans", 0x8c: "Ran#", 0x93: "10^", 0x98: "√",
  0x99: "M+", 0x9f: "ˣ√", 0xa0: "sin(", 0xa1: "cos(", 0xa2: "tan(",
  0xa3: "ln(", 0xa4: "", 0xa6: "GCD(", 0xa7: "LCM(", 0xa9: "M-",
  0xae: "/", 0xb0: "sin⁻¹(", 0xb1: "cos⁻¹(", 0xb2: "tan⁻¹(",
  0xb8: "(", 0xb9: ")", 0xba: ",", 0xbb: "", 0xbc: "", 0xbd: "/",
  0xbe: "nPr", 0xbf: "nCr", 0xc2: "RanInt#",
};

function decodeTokens(ram: Uint8Array, addr: number, max: number): string | null {
  let out = "";
  for (let i = 0; i < max; i += 1) {
    const byte = ram[addr + i];
    if (byte === 0) break;
    if (byte >= 0x30 && byte <= 0x39) {
      out += String.fromCharCode(byte);
    } else if (byte === 0xe0) {
      // Display-only scientific marker: E0 E1 F<digit> = ×10^digit.
      if (ram[addr + i + 1] !== 0xe1) return null;
      const digit = ram[addr + i + 2] & 0x0f;
      out += `×10^${digit}`;
      i += 2;
    } else if (byte in TOKEN_TEXT) {
      out += TOKEN_TEXT[byte];
    } else {
      return null;
    }
  }
  out = out.replace(/\(\□\)/g, "").trim();
  return out || null;
}

function bcdDigits(bytes: Uint8Array, count: number): string | null {
  let digits = "";
  for (let i = 0; i < count; i += 1) {
    const hi = bytes[i] >> 4;
    const lo = bytes[i] & 0x0f;
    if (hi > 9 || lo > 9) return null;
    digits += (i === 0 ? "" : String(hi)) + String(lo);
  }
  return digits;
}

function decimalText(bytes: Uint8Array): string | null {
  if (bytes.every((b) => b === 0)) return "0";
  if ((bytes[0] >> 4) !== 0) return null;
  const raw = bcdDigits(bytes, 8);
  if (!raw) return null;
  const digits = raw.replace(/0+$/, "") || "0";
  const expHi = bytes[8] >> 4;
  const expLo = bytes[8] & 0x0f;
  if (expHi > 9 || expLo > 9) return null;
  let exponent = expHi * 10 + expLo;
  if (exponent >= 50) exponent -= 100;
  const negative = (bytes[9] & 0x04) !== 0;
  let body: string;
  if (exponent >= 0 && exponent < 15) {
    const intPart = digits.slice(0, exponent + 1).padEnd(exponent + 1, "0");
    const fracPart = digits.slice(exponent + 1);
    body = fracPart ? `${intPart}.${fracPart}` : intPart;
  } else if (exponent < 0 && exponent >= -4) {
    body = `0.${"0".repeat(-exponent - 1)}${digits}`;
  } else {
    const mantissa = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
    body = `${mantissa}e${exponent}`;
  }
  return negative ? `-${body}` : body;
}

/** Exact surd register: (int + coef·√radicand) / denominator. */
function surdText(bytes: Uint8Array): string | null {
  const bcd = (b: number) => ((b >> 4) <= 9 && (b & 0x0f) <= 9 ? (b >> 4) * 10 + (b & 0x0f) : null);
  const intPart = bcd(bytes[2]);
  const radicand = bcd(bytes[5]);
  const coef = bcd(bytes[6]);
  const den = bcd(bytes[7]);
  if (intPart === null || radicand === null || coef === null || den === null) return null;
  const negative = bytes[8] === 0x06;
  const surd = `${coef === 1 ? "" : coef}√${radicand}`;
  const numerator = bytes[9] ? `${intPart}+${surd}` : surd;
  const body = den === 1 ? numerator : `(${numerator})/${den}`;
  return negative ? `-${body}` : body;
}

/** Exact fraction register: nibble stream 2 <whole|num> A [<num> A] <den>. */
function fractionText(bytes: Uint8Array): string | null {
  const nibbles: number[] = [];
  for (let i = 0; i < 8; i += 1) nibbles.push(bytes[i] >> 4, bytes[i] & 0x0f);
  if (nibbles[0] !== 2) return null;
  const parts: string[] = [];
  let current = "";
  for (let i = 1; i < nibbles.length && parts.length < 3; i += 1) {
    const n = nibbles[i];
    if (n === 0x0a) {
      parts.push(current);
      current = "";
    } else if (n <= 9) {
      current += String(n);
    } else {
      return null;
    }
  }
  if (current) parts.push(current);
  const clean = parts.map((p) => p.replace(/^0+(?=\d)/, ""));
  if (clean.length === 2) return `${clean[0]}/${clean[1]}`;
  if (clean.length === 3) return `${clean[0]}+${clean[1]}/${clean[2]}`;
  return null;
}

function registerText(ram: Uint8Array): string | null {
  const bytes = ram.slice(RESULT_ADDR, RESULT_ADDR + 10);
  if (bytes[0] === 0x80) return surdText(bytes);
  return decimalText(bytes) ?? fractionText(bytes);
}

export function calculatorCopyText(
  engine: CopySource,
  format: CalculatorCopyFormat,
): string | null {
  const ram = engine.ramView?.() ?? null;
  if (!ram) {
    // Clean-room WASM (the default) publishes the result as text.
    const text = engine.resultText().trim();
    return text || null;
  }
  const state = ram[STATE_ADDR];
  if (state !== 0x03 && state !== 0x23) return null;
  const type = ram[TYPE_ADDR];
  const result = type === 0xaa || type === 0xee
    ? registerText(ram)
    : decodeTokens(ram, DISPLAY_ADDR, 48) ?? registerText(ram);
  if (!result) return null;
  if (format === "result") return result;
  const expression = decodeTokens(ram, EXPRESSION_ADDR, 96);
  return expression ? `${expression} = ${result}` : null;
}
