#!/usr/bin/env node
/**
 * Icon-only button audit — `npm run audit:icon-buttons`.
 *
 * A button whose only child is an icon has no accessible name unless it also
 * carries `aria-label`, `aria-labelledby`, `title`, or an `sr-only` text child.
 * Screen readers then announce "button", which is useless on the send button
 * or a camera shutter. The rest of the codebase labels these consistently, so
 * any hit here is an oversight rather than a style choice.
 *
 * Scope: `src/` (pass a different root as argv[2]).
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const roots = process.argv[2] ? [process.argv[2]] : ["src", "plugins"];
const files = [];
function walk(dir) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walk(full);
    else if (/\.tsx$/.test(entry)) files.push(full);
  }
}
for (const root of roots) walk(root);

/** index just past the opening tag that starts at `i` */
function endOfTag(src, i) {
  let depth = 0;
  let quote = null;
  for (let j = i; j < src.length; j++) {
    const c = src[j];
    if (quote) {
      if (c === quote && src[j - 1] !== "\\") quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") { quote = c; continue; }
    if (c === "{") depth++;
    else if (c === "}") depth--;
    else if (c === ">" && depth === 0) return j + 1;
  }
  return -1;
}

const NAMED = /(?:aria-label|aria-labelledby|\btitle)\s*=/;
const SINGLE_ELEMENT = /^<([A-Za-z][\w.]*)\b[^>]*\/>$/;
const SELF_CLOSING_ICON = /^<([A-Za-z][\w.]*)\b[^>]*\/>$/;

const hits = [];
for (const file of files) {
  const src = readFileSync(file, "utf8");
  const re = /<(Button|button)\b/g;
  let m;
  while ((m = re.exec(src))) {
    const tagEnd = endOfTag(src, m.index);
    if (tagEnd === -1) continue;
    const openTag = src.slice(m.index, tagEnd);
    if (NAMED.test(openTag)) continue;
    const close = `</${m[1]}>`;
    const closeAt = src.indexOf(close, tagEnd);
    if (closeAt === -1) continue;
    const children = src.slice(tagEnd, closeAt).trim();
    if (!children) continue; // self-closing or empty: not an icon button
    if (/sr-only/.test(children)) continue;
    const single = children.match(SINGLE_ELEMENT);
    if (!single) continue;
    if (!SELF_CLOSING_ICON.test(children)) continue;
    // A thumbnail button is named by its alt text; an empty alt names nothing.
    if (single[1].toLowerCase() === "img" && /\balt=(?:["'][^"']+["']|\{)/.test(children)) continue;
    // A single element child is the icon; anything else (text, expressions)
    // would have produced an accessible name.
    const line = src.slice(0, m.index).split("\n").length;
    hits.push({ file: relative(process.cwd(), file), line, icon: single[1] });
  }
}

if (hits.length) {
  console.error(`FAIL — ${hits.length} icon-only button(s) with no accessible name:`);
  for (const h of hits) console.error(`  ${h.file}:${h.line}  <${h.icon} />`);
  console.error("\nAdd aria-label={t(\"...\")}, aria-labelledby, title, or an sr-only child.");
  process.exit(1);
}
console.log(`OK  - every icon-only button in ${roots.join(", ")}/ carries an accessible name`);
