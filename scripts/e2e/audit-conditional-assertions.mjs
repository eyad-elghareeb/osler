#!/usr/bin/env node
/**
 * Find the shape that has now cost this suite three greens that meant nothing:
 * an assertion (or a soft `return`) sitting inside a conditional.
 *
 * `if (await dialog.count()) await assertDialogOrigin(...)` reads like a guard
 * and behaves like a decision to pass: when the element is missing the check
 * does not run, and the flow reports green for having proved nothing.
 *
 * Not every conditional is a bug, and this script does not pretend to tell
 * them apart. A guard around an ACTION is fine - "click Next if the pack has
 * one" is branch logic, and the flow still asserts the outcome afterwards. A
 * guard around an ASSERTION, or around a `return` that ends the flow with a
 * happy message, is the one to look at.
 *
 * So this is a report, not a gate: it lists every conditional whose block
 * contains an assertion or a return, and a person decides. `npm run
 * test:ui:audit-assertions`.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SPECS = join(import.meta.dirname, "specs");
const GUARD = /\bif\s*\(\s*await\b/;
const ASSERTION = /\b(assert[A-Z]\w*|expect\(|throw new Error)/;
const SOFT_RETURN = /\breturn\b/;

const findings = [];
for (const file of readdirSync(SPECS).filter((f) => f.endsWith(".spec.mjs")).sort()) {
  const lines = readFileSync(join(SPECS, file), "utf8").split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!GUARD.test(lines[i])) continue;
    // The block: this line plus the next few, until the brace depth returns.
    const block = [];
    let depth = 0;
    let opened = false;
    for (let j = i; j < Math.min(lines.length, i + 14); j++) {
      const line = lines[j];
      block.push(line);
      for (const ch of line) {
        if (ch === "{") {
          depth += 1;
          opened = true;
        } else if (ch === "}") depth -= 1;
      }
      if (opened && depth <= 0) break;
      if (!opened && j > i) break;
    }
    const body = block.join("\n");
    const hasAssertion = ASSERTION.test(body);
    const hasReturn = SOFT_RETURN.test(body);
    if (!hasAssertion && !hasReturn) continue;
    findings.push({
      where: `${file}:${i + 1}`,
      guard: lines[i].trim(),
      kind: hasAssertion ? "assertion inside a conditional" : "soft return inside a conditional",
    });
  }
}

if (!findings.length) {
  console.log("no assertion or soft return sits inside a conditional");
  process.exit(0);
}
console.log(`${findings.length} conditional(s) contain an assertion or a soft return - review each:\n`);
for (const f of findings) {
  console.log(`  ${f.where}  ${f.kind}`);
  console.log(`      ${f.guard.slice(0, 140)}`);
}
console.log(
  "\nA guard around an ACTION is fine. A guard around an ASSERTION, or a return that ends the flow with a happy message, is a green that means nothing.",
);
