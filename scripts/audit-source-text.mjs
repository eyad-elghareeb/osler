/**
 * Source files must stay text: `npm run audit:source-text`.
 *
 * One NUL byte is enough for grep, ripgrep and `git grep` to classify a file as
 * binary, and they then skip it silently. `src/lib/osler/flashcard-decks.ts`
 * carried a literal NUL as a join separator, so the file was invisible to
 * exactly the searches used to find the next bug, and `git diff` showed it as
 * "Binary files differ" instead of a line change.
 *
 * A separator that cannot occur in the data is written as the "\u0000" escape:
 * the same string at runtime, and the file stays greppable.
 */
import fs from "node:fs";
import path from "node:path";

const ROOTS = ["src", "scripts", "plugins"];
const TEXT_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|css|json|md|txt)$/;

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (TEXT_EXT.test(entry.name)) out.push(full);
  }
  return out;
}

const offenders = [];
let checked = 0;
for (const root of ROOTS) {
  if (!fs.existsSync(root)) continue;
  for (const file of walk(root)) {
    checked++;
    const bytes = fs.readFileSync(file);
    const at = bytes.indexOf(0);
    if (at >= 0) offenders.push(`${file}: NUL byte at offset ${at}`);
  }
}

if (offenders.length) {
  console.error(`audit:source-text - ${offenders.length} file(s) are not plain text`);
  for (const o of offenders) console.error(`  - ${o}`);
  console.error('  Use the "\\u0000" escape (or another separator) instead of a literal NUL.');
  process.exit(1);
}
console.log(`audit:source-text - ok (${checked} files)`);
