/**
 * Copy-result extraction for the scientific calculator, read from the
 * emulated machine's battery RAM (verified against the 2nd-edition
 * firmware in Node, 2026-12-30):
 *
 * - Result: 10-byte BCD float at RAM 0x140 — 15 mantissa digits packed
 *   in 8 bytes (first byte's high nibble is zero), a two-digit BCD
 *   exponent in ten's complement (0x97 = −3), and a sign byte whose
 *   0x04 bit marks a negative value. Exact/symbolic results (√2, π
 *   forms) store a non-BCD structure there instead; those copy as the
 *   expression only in expression mode and are refused in result mode
 *   rather than guessed.
 * - Expression: the firmware's own token text at RAM 0x154, ASCII for
 *   digits/operators with a few token bytes mapped below (× 0x4E,
 *   ÷ 0x4F, unary minus 0x60). Unknown token bytes end the expression
 *   rather than leaking control characters into a note.
 */

import type { CalculatorCopyFormat } from "@/lib/osler/plugins/calculator";

interface CopySource {
  ramView(): Uint8Array | null;
}

const RESULT_ADDR = 0x140;
const EXPRESSION_ADDR = 0x154;
const EXPRESSION_MAX = 64;

const TOKEN_TEXT: Record<number, string> = {
  0x4e: "×",
  0x4f: "÷",
  0x60: "-",
};

function resultText(ram: Uint8Array): string | null {
  const bytes = ram.slice(RESULT_ADDR, RESULT_ADDR + 10);
  if (bytes.every((b) => b === 0)) return "0";
  // A BCD result's first nibble is always zero (15 digits in 8 bytes);
  // exact/symbolic forms store a structure there instead (√2: 0x80…).
  if ((bytes[0] >> 4) !== 0) return null;
  let digits = "";
  for (let i = 0; i < 8; i += 1) {
    const hi = bytes[i] >> 4;
    const lo = bytes[i] & 0x0f;
    if (hi > 9 || lo > 9) return null; // exact/symbolic form, not BCD
    digits += (i === 0 ? "" : String(hi)) + String(lo);
  }
  digits = digits.replace(/0+$/, "") || "0";
  const expByte = bytes[8];
  const expHi = expByte >> 4;
  const expLo = expByte & 0x0f;
  if (expHi > 9 || expLo > 9) return null;
  let exponent = expHi * 10 + expLo;
  if (exponent >= 50) exponent -= 100; // ten's complement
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

function expressionText(ram: Uint8Array): string | null {
  let out = "";
  for (let i = 0; i < EXPRESSION_MAX; i += 1) {
    const byte = ram[EXPRESSION_ADDR + i];
    if (byte === 0) break;
    if (TOKEN_TEXT[byte]) {
      out += TOKEN_TEXT[byte];
    } else if (byte >= 0x20 && byte < 0x7f) {
      out += String.fromCharCode(byte);
    } else {
      break;
    }
  }
  out = out.trim();
  return out || null;
}

export function calculatorCopyText(
  engine: CopySource,
  format: CalculatorCopyFormat,
): string | null {
  const ram = engine.ramView();
  if (!ram) return null;
  const result = resultText(ram);
  if (format === "result") return result;
  const expression = expressionText(ram);
  if (expression && result) return `${expression} = ${result}`;
  return result ?? expression;
}
