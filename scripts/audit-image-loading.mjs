#!/usr/bin/env node
/**
 * Image loading audit — `npm run audit:image-loading`.
 *
 * Osler is a static export (`images.unoptimized`), so every `<img>` is a plain
 * browser image request with no Next pipeline in front of it. Without
 * `decoding="async"` the browser may decode on the main thread while the page
 * is still settling, and without `loading="lazy"` a list of station figures,
 * epub covers or admin thumbnails fetches every image up front even though
 * most of them are never scrolled to.
 *
 * Rule, for every real `<img>` element under `src/components/osler`:
 *   1. `decoding="async"` is required.
 *   2. `loading="lazy"` is required unless a `// img-eager-ok: <why>` line sits
 *      directly above the tag. Eager is correct for something that must paint
 *      with the first frame (a photo viewer, a cover
 *      shown while the book loads, the export logo preview).
 *
 * Comment and doc mentions of `<img` are skipped: a real JSX element is the
 * only one with a single `<` between `<img` and its closing `/>`.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const roots = process.argv[2] ? [process.argv[2]] : ["src/components/osler", "plugins"];
const files = [];
function walk(dir) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full);
    else if (/\.tsx$/.test(entry)) files.push(full);
  }
}
for (const root of roots) walk(root);

const failures = [];
for (const file of files) {
  const src = readFileSync(file, "utf8");
  const lines = src.split("\n");
  for (let at = src.indexOf("<img"); at !== -1; at = src.indexOf("<img", at + 1)) {
    const close = src.indexOf("/>", at);
    if (close === -1) continue;
    const tag = src.slice(at, close);
    // Doc and comment mentions (`<img>`, `<img src="…">` in a JSDoc block, a
    // regex or a string) have no closing `/>` of their own, so the search above
    // lands on some later element. A real JSX element starts with whitespace
    // after the tag name and does not sit on a comment line.
    if (!/^<img[\s]/.test(tag)) continue;
    const lineStart = src.lastIndexOf("\n", at) + 1;
    const prefix = src.slice(lineStart, at);
    if (/\/\/|\/\*|^\s*\*/.test(prefix)) continue;
    if (tag.slice(4).includes("<")) continue;

    const line = src.slice(0, at).split("\n").length;
    const above = lines
      .slice(Math.max(0, line - 3), line - 1)
      .reverse()
      .find((text) => text.trim().length > 0);
    const eagerOk = Boolean(above && above.includes("img-eager-ok"));

    if (!/decoding="async"/.test(tag)) {
      failures.push(`${relative(process.cwd(), file)}:${line}  missing decoding="async"`);
    }
    if (!/loading=/.test(tag) && !eagerOk) {
      failures.push(
        `${relative(process.cwd(), file)}:${line}  missing loading="lazy" (add a "// img-eager-ok: <why>" line above if it must paint with the first frame)`,
      );
    }
  }
}

if (failures.length === 0) {
  console.log(`ok: every <img> in ${roots.join(", ")} declares decoding, and loading unless marked eager (${files.length} files)`);
  process.exit(0);
}
console.error(`<img> without loading/decoding (${failures.length}):`);
for (const failure of failures) console.error("  " + failure);
process.exit(1);
