/**
 * audit:button-fills — find shadcn surfaces that silently render as a FILLED
 * primary/destructive because their className never names a bare `bg-*`.
 *
 * Why this needs evaluating rather than pattern-matching
 * -----------------------------------------------------
 * `<Button className={cn("...", selected ? "bg-primary/10" : "hover:bg-muted/40")}>`
 * with no `variant` prop is the canonical case. The default variant supplies
 * `bg-primary text-primary-foreground`. A `hover:bg-*` is a DIFFERENT modifier,
 * so tailwind-merge leaves the resting `bg-primary` in force — and the element
 * looks fine in source because the `selected` branch does name a background.
 *
 * A regex over the className therefore reports "fine" on a broken element: it
 * finds `bg-primary/10` somewhere in the string and stops. So each element is
 * resolved by BRANCH: every alternative a ternary / `&&` can take is merged
 * separately, and the element is reported if any single branch leaves a filled
 * resting background. The merge itself is the real `twMerge`, not an imitation.
 *
 * Only selection-like surfaces are reported. A filled Button is CORRECT for a
 * call to action ("Save", "New content"); it is wrong for anything that toggles,
 * selects, or acts as a row/tile, because then N of them all read as CTAs.
 *
 * Usage: node scripts/audit-button-fills.mjs [glob-root]
 */
import { twMerge } from "tailwind-merge";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOTS = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
if (!ROOTS.length) ROOTS.push("src", "plugins");
/* --all drops the selection-attribute filter and lists EVERY default-variant
 * Button/Badge whose resting background is a filled brand fill, CTAs included.
 * A filled fill is correct for a call to action, so the default (filtered) mode
 * is the gate; this mode is for reviewing the whole population by eye. */
const ALL = process.argv.includes("--all");
const FILES = [/\.tsx$/];

/* ── the defaults these components ship with ──────────────────────────── */
const DEFAULTS = {
  Button: "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium transition-all active:scale-[0.97] disabled:pointer-events-none disabled:opacity-50 bg-primary text-primary-foreground shadow-e1 hover:bg-primary-hover hover:shadow-e2 active:shadow-e1 active:translate-y-px",
  Badge: "inline-flex items-center rounded-md border px-2.5 py-0.5 text-xs font-semibold transition-colors border-transparent bg-primary text-primary-foreground [a&]:hover:bg-primary/90",
};
/* a resting background that reads as a filled brand/danger fill */
const FILLED = /^bg-(primary|destructive)$/;
/* attributes that mean "this is a control that toggles / selects", not a CTA */
const SELECTIVE = /aria-selected|aria-pressed|aria-checked|aria-expanded\b[^"]*"?\s*(?:"|\s)|role="(option|tab|menuitem|menuitemradio|menuitemcheckbox|listbox|listitem|treeitem|radio|checkbox|switch|switcher)"|data-state=|data-highlighted=|data-active=|data-selected=/;

function walk(dir, out = []) {
  for (const e of readdirSync(dir)) {
    if (e === "node_modules" || e === ".next" || e === "out" || e === ".git") continue;
    const p = join(dir, e);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (FILES.some((r) => r.test(e))) out.push(p);
  }
  return out;
}

/** split `a, b, (c, d), e` on top-level commas */
function splitArgs(src) {
  const out = [];
  let depth = 0, quote = null, cur = "";
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quote) { cur += c; if (c === quote && src[i - 1] !== "\\") quote = null; continue; }
    if (c === '"' || c === "'" || c === "`") { quote = c; cur += c; continue; }
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    if (c === "," && depth === 0) { out.push(cur.trim()); cur = ""; continue; }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** the argument list of the outermost call named `name` in `src` */
function callArgs(src, name) {
  const i = src.indexOf(name + "(");
  if (i < 0) return null;
  let depth = 0, quote = null;
  for (let j = i + name.length; j < src.length; j++) {
    const c = src[j];
    if (quote) { if (c === quote && src[j - 1] !== "\\") quote = null; continue; }
    if (c === '"' || c === "'" || c === "`") { quote = c; continue; }
    if (c === "(") depth++;
    else if (c === ")") { depth--; if (depth === 0) return src.slice(i + name.length + 1, j); }
  }
  return null;
}

const strs = (expr) => (expr.match(/"([^"]*)"/g) ?? []).map((s) => s.slice(1, -1));

/**
 * The class set as it stands AT REST — i.e. with every condition in the
 * className false: the unselected / unhighlighted / not-drop-target case.
 *
 *   "a b"                  -> a b
 *   x ? "a" : "b"          -> b              (the else branch IS the rest)
 *   x && "a"               -> (nothing)      (an overlay, absent at rest)
 *   x || "a"               -> a, and x too   (either can apply)
 *   cn("a", x ? "b" : "c") -> a + c
 *
 * Resolving only the resting state is what makes this correct. Evaluating every
 * branch instead reports a false positive on any default-variant Button that
 * carries a `cond && "..."` overlay: with the condition false that element
 * really does fall back to the variant fill, but the surrounding ternary has
 * already named its resting background, so the element is fine.
 */
function resting(expr) {
  const args = callArgs(expr, "cn") ?? splitArgs(expr);
  const acc = { cls: [], unknown: false };
  const add = (e) => { const r = resting(e); acc.cls.push(...r.cls); acc.unknown ||= r.unknown; };

  for (const a of args) {
    const t = a.trim();
    if (!t) continue;
    const ternary = t.match(/^[^?"'`]*\?([\s\S]*?):([\s\S]*)$/);
    if (ternary) { add(ternary[2]); continue; }
    const and = t.match(/^[^&|]+?&&\s*([\s\S]+)$/);
    if (and) continue; // an overlay — absent at rest
    const or = t.match(/^[^?|]+?\|\|\s*([\s\S]+)$/);
    if (or) { add(t.split("||")[0]); add(or[1]); continue; }
    const cls = strs(t);
    if (cls.length) acc.cls.push(...cls);
    else if (!/^[a-zA-Z_$][\w$.]*$/.test(t)) acc.unknown = true;
  }
  return acc;
}

const restingBg = (merged) =>
  String(merged).split(/\s+/).filter((c) => c.startsWith("bg-") && !c.includes(":")).pop() ?? "(transparent)";

const rows = [];
/* coverage, so a low finding count is distinguishable from a parser that gave up */
const seen = { total: 0, varianted: 0, noClassName: 0, filtered: 0, checked: 0, unknown: 0, plain: 0, unknownAt: [] };
for (const file of ROOTS.flatMap((root) => walk(root))) {
  const src = readFileSync(file, "utf8");
  const lines = src.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/<([A-Z][A-Za-z0-9]*)\b/);
    if (!m || !DEFAULTS[m[1]]) continue;
    seen.total++;
    const comp = m[1];
    /* capture the whole element: from `<Comp` to the matching `>` */
    let depth = 0, quote = null, end = i, buf = "";
    for (let j = i; j < Math.min(i + 60, lines.length); j++) {
      buf += lines[j] + "\n";
      for (let k = 0; k < lines[j].length; k++) {
        const c = lines[j][k];
        if (quote) { if (c === quote && lines[j][k - 1] !== "\\") quote = null; continue; }
        if (c === '"' || c === "'" || c === "`") { quote = c; continue; }
        if (c === "<") depth++;
        /* `=>` is an arrow, not the end of a tag. Without this the depth hits 0
         * at the first `onClick={(e) => ...}` and the element is truncated
         * before its className, which reads as "no className" rather than as a
         * parse failure. */
        else if (c === ">" && lines[j][k - 1] !== "=") { depth--; if (depth === 0) { end = j; break; } }
      }
      if (depth === 0) break;
    }
    const el = buf.slice(0, buf.lastIndexOf(">") + 1);
    /* A className may continue past the tag's `>` inside a JSX expression, so
     * keep reading only while braces are still unbalanced — i.e. while we are
     * provably still inside this element's attribute list. A fixed line window
     * bleeds into the NEXT sibling and reads its classes as this element's. */
    let scope = el;
    if (el.includes("className={") || /className=\{\s*$/.test(el)) {
      let braces = 0, cont = "";
      for (let j = end + 1; j < Math.min(end + 20, lines.length); j++) {
        cont += lines[j] + "\n";
        for (const c of lines[j]) { if (c === "{") braces++; else if (c === "}") braces--; }
        if (braces <= 0) break;
      }
      scope = el + "\n" + cont;
    }
    if (/\bvariant=/.test(el)) { seen.varianted++; continue; }

    /* Two independent signals that this is a SURFACE rather than a CTA:
     *   1. it is a selection-like control (role/aria-selected/data-state), or
     *   2. its className writes a `hover:bg-*` — which is what an author does
     *      when they mean "a neutral surface that tints on hover", and never
     *      what an author does to a call to action.
     * Signal 2 needs no ARIA, so it also catches unmarked rows, tiles and chips.
     * A filled fill is CORRECT for a CTA, so --all exists to review the whole
     * population by eye. */
    const isSurface = SELECTIVE.test(el) || /\bhover:bg-/.test(scope);
    if (!ALL && !isSurface) { seen.filtered++; continue; }

    const cm = scope.match(/className=\{?cn\(([\s\S]*?)\)\}?/);
    const plain = el.match(/className="([^"]*)"/);
    if (!cm && !plain) { seen.noClassName++; continue; }
    seen.checked++;
    const r = cm ? resting(cm[1]) : { cls: plain[1].split(/\s+/), unknown: false };
    if (!cm) seen.plain++;
    if (r.unknown) { seen.unknown++; seen.unknownAt.push(`${file}:${i + 1}`); }
    const bg = restingBg(twMerge(DEFAULTS[comp], r.cls));
    if (!FILLED.test(bg) && !r.unknown) continue;
    rows.push({
      file, line: i + 1, comp, bg,
      reason: FILLED.test(bg) ? `rests as ${bg} — the ${comp} default fill` : "unresolved className expression (not judged)",
    });
  }
}

const coverage = () => `  coverage: ${seen.total} <Button|Badge> in ${ROOTS.join(", ")} — ${seen.varianted} pass a variant, `
  + `${seen.filtered} skipped, ${seen.noClassName} with no className, `
  + `${seen.checked} resolved (${seen.plain} plain string)`
  + (seen.unknown ? `, ${seen.unknown} NOT readable by the parser: ${seen.unknownAt.join(", ")}` : "");

if (!rows.length) {
  console.log(`\nOK - no ${Object.keys(DEFAULTS).join("/")} surface in ${ROOTS.join(", ")} renders as a filled brand fill`);
  console.log(coverage() + "\n");
  process.exit(0);
}
console.log(`\n${rows.length} ${Object.keys(DEFAULTS).join("/")} element(s) with a filled brand fill at rest${ALL ? " (--all: CTAs included, review by eye)" : ""}:\n`);
for (const r of rows) {
  console.log(`  ${r.file}:${r.line}  <${r.comp}>  ${r.reason}`);
}
console.log("");
console.log(coverage());
process.exit(1);
