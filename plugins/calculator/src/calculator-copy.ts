/**
 * Copy-result extraction for the clean-room calculator: the Rust core
 * publishes the displayed result as UTF-8 text, so copy is as-displayed
 * (1/3 copies "1/3", √2 copies "√2") with no firmware RAM decoding.
 */
import type { CalculatorCopyFormat } from "./calculator";

interface CopySource {
  resultText(): string;
}

export function calculatorCopyText(
  engine: CopySource,
  _format: CalculatorCopyFormat,
): string | null {
  const text = engine.resultText().trim();
  return text || null;
}
