/**
 * Card is flex-col by default; a row layout must say flex-row.
 *
 * The shared Card primitive ships `flex flex-col gap-6 py-6`. A call site
 * that writes `flex items-center gap-3 p-3` expecting a compact row keeps
 * the column direction (tailwind-merge only dedupes conflicting groups,
 * and bare `flex` does not conflict with `flex-col`), so children stack
 * centred in a tall card — Eyad's Plugins settings screenshot: each
 * installed plugin a huge card with name, switch and Settings button
 * stacked in the middle. The same latent bug sat in the privacy card,
 * the question-flags banner and the account loading card.
 *
 * Rule: any <Card className="... flex ..."> must name its direction
 * explicitly (flex-row or flex-col).
 *
 * Run: npm run test:card-row
 *
 * CLAIM: source: every Card call site that sets flex also sets an
 * explicit flex direction.
 */
const CLAIM = "source: Card flex call sites name their direction";
void CLAIM;
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../src", import.meta.url));
let failures = 0;
let scanned = 0;

const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.name.endsWith(".tsx")) {
      const text = fs.readFileSync(full, "utf8");
      for (const match of text.matchAll(/<Card\s+className="([^"]*)"/g)) {
        scanned += 1;
        const classes = match[1].split(/\s+/);
        if (!classes.includes("flex")) continue;
        if (classes.includes("flex-row") || classes.includes("flex-col")) continue;
        failures += 1;
        console.log(`  FAIL ${path.relative(root, full)}: <Card className="${match[1]}"> sets flex without a direction (Card defaults to flex-col)`);
      }
    }
  }
};
walk(root);

if (failures) {
  console.log(`\n${failures} Card row(s) would stack as a column. Add flex-row (or flex-col if stacking is intended).`);
  process.exit(1);
}
console.log(`  ok   ${scanned} Card call sites scanned, every flex Card names its direction`);
