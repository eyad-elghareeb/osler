/**
 * The admin app must not build HTML from unescaped values.
 * `npm run audit:admin-innerhtml`.
 *
 * The Tauri admin frontend renders almost everything through the `el()` helper,
 * which sets textContent, so `innerHTML` there is mostly used to CLEAR a
 * container (`innerHTML = ""`). The exceptions were the interesting part: a
 * handful of loading placeholders and one GitHub link interpolated values into
 * a template string with no escaping, which is the shape that turns a repo name
 * or a translated string into markup.
 *
 * This audit pins the rule rather than the sites: any `innerHTML` assignment
 * whose right-hand side interpolates something must pass that something through
 * `escapeHtml` (or `escapeAttr`). Empty strings and static literals are fine —
 * they cannot carry a value.
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = "tauri-admin/frontend";

/** Read the right-hand side of an innerHTML assignment starting at `i`. */
function readExpression(src, i) {
  while (i < src.length && /[\s+=]/.test(src[i])) i++;
  let out = "";
  let depth = 0; // ${ } nesting inside a template literal
  let quote = null;
  while (i < src.length) {
    const c = src[i];
    if (quote === "`") {
      if (c === "\\") { out += src.slice(i, i + 2); i += 2; continue; }
      if (c === "$" && src[i + 1] === "{") { depth++; out += "${"; i += 2; continue; }
      if (c === "}" && depth > 0) { depth--; out += c; i++; continue; }
      if (c === "`" && depth === 0) { out += c; i++; break; }
      out += c; i++; continue;
    }
    if (quote) {
      if (c === "\\") { out += src.slice(i, i + 2); i += 2; continue; }
      out += c; i++;
      if (c === quote) quote = null;
      continue;
    }
    if (c === "`" || c === '"' || c === "'") { quote = c; out += c; i++; continue; }
    if (c === ";") break;
    // A statement that wraps continues on the next line only when the next line
    // starts with something that cannot start a new statement.
    if (c === "\n" && !/[\s+.)\]]/.test(src[i + 1] ?? "")) break;
    out += c; i++;
  }
  return out;
}

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith(".js")) out.push(full);
  }
  return out;
}

const offenders = [];
let checked = 0;
let interpolating = 0;

/** `html:` on an el() option is the second HTML sink: the helper assigns it to
 *  innerHTML. It is only as safe as what goes into it, and the usual shape is
 *  t("key", { value }) with an HTML template behind the key — so an argument
 *  that is not a string literal and not escaped is the thing to catch. */
function unescapedHtmlOption(expr) {
  for (const m of expr.matchAll(/\b\w+:\s*([^,}]+)/g)) {
    const value = m[1].trim();
    if (/^["'`]/.test(value)) continue; // literal
    if (/^(escapeHtml|escapeAttr)\(/.test(value)) continue; // escaped
    if (/^(true|false|null|undefined|\d+)$/.test(value)) continue; // not markup
    return value;
  }
  return null;
}

for (const file of walk(ROOT)) {
  checked++;
  const src = fs.readFileSync(file, "utf8");
  const sinks = [
    { re: /\.innerHTML\s*(\+?=)/g, kind: "innerHTML" },
    { re: /\bhtml:\s*/g, kind: "html:" },
  ];
  for (const sink of sinks) {
    let m;
    while ((m = sink.re.exec(src))) {
      const expr = readExpression(src, sink.re.lastIndex);
      if (sink.kind === "innerHTML") {
        const interpolates = /\$\{|\+\s*[A-Za-z_`"'(]/.test(expr);
        if (!interpolates) continue;
      }
      interpolating++;
      if (/escapeHtml|escapeAttr/.test(expr)) continue;
      const line = src.slice(0, m.index).split("\n").length;
      const where = `${file}:${line} (${sink.kind})`;
      if (sink.kind === "html:") {
        const bad = unescapedHtmlOption(expr);
        if (!bad) continue;
        offenders.push(`${where}: unescaped value ${bad.slice(0, 60)}`);
      } else {
        offenders.push(`${where}: ${expr.replace(/\s+/g, " ").trim().slice(0, 120)}`);
      }
    }
  }
}

if (offenders.length) {
  console.error(`audit:admin-innerhtml - ${offenders.length} assignment(s) interpolate without escaping`);
  for (const o of offenders) console.error(`  - ${o}`);
  console.error("  Wrap each interpolated value in escapeHtml(), or build the node with el().");
  process.exit(1);
}
console.log(`audit:admin-innerhtml - ok (${checked} files, ${interpolating} interpolated assignment(s), all escaped)`);
