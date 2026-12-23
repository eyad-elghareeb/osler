/**
 * Render the exact CSS `OslerThemeProvider` injects for every custom palette,
 * and validate the result. Complements `audit:colors`, which checks the
 * *math* — this checks that the *emitted stylesheet* is well-formed and that
 * each palette gets a complete variable set with its own hue.
 *
 * Run: node scripts/audit-theme-injection.mjs
 */
import { readFileSync, writeFileSync, rmSync, mkdtempSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]$/, "");
const provider = readFileSync(join(root, "src/components/osler/theme-provider.tsx"), "utf8");
const cfgSrc = readFileSync(join(root, "src/lib/osler/themes.ts"), "utf8");

/** slice a top-level `function name(...) { ... }` out of the provider */
function grab(name, from = 0) {
  const i = provider.indexOf(`function ${name}`, from);
  if (i < 0) throw new Error(`function ${name} not found`);
  let depth = 0, started = false;
  for (let j = i; j < provider.length; j++) {
    if (provider[j] === "{") { depth++; started = true; }
    else if (provider[j] === "}") {
      depth--;
      if (started && depth === 0) return provider.slice(i, j + 1);
    }
  }
  throw new Error(`unbalanced braces in ${name}`);
}

/* The three functions the injection path depends on, taken verbatim from the
 * shipped provider — so this audits the real code, not a transcription. */
const source = [grab("isSafeThemeColor"), grab("safeColor"), grab("injectCustomThemeStyles")].join("\n\n");

/* the palettes, parsed out of BUILTIN_CUSTOM_THEMES (themes.ts) */
const palettes = [];
{
  const block = cfgSrc.slice(cfgSrc.indexOf("BUILTIN_CUSTOM_THEMES"));
  const re = /\{\s*\n\s*id:\s*"([^"]+)",\s*\n\s*name:\s*"([^"]+)",\s*\n\s*variant:\s*"(dark|light)",([\s\S]*?)\n\s*\},/g;
  let m;
  while ((m = re.exec(block))) {
    const t = { id: m[1], name: m[2], variant: m[3] };
    for (const line of m[4].split("\n")) {
      const mm = line.match(/^\s*([a-zA-Z]+):\s*"(oklch\([^"]+\)|#[0-9a-fA-F]+)",/);
      if (mm) t[mm[1]] = mm[2];
    }
    palettes.push(t);
  }
}

/* minimal DOM stubs so the real function can run verbatim */
const driver = `
const __blocks = [];
const document = {
  getElementById: () => null,
  createElement: () => ({ id: "", textContent: "", setAttribute() {}, remove() {} }),
  head: { appendChild: (el) => __blocks.push(el.textContent) },
};
const CSS = { escape: (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, (c) => "\\\\" + c) };
${source}
injectCustomThemeStyles(${JSON.stringify(palettes)});
process.stdout.write(__blocks.join("\\n"));
`;

const dir = mkdtempSync(join(tmpdir(), "osler-theme-"));
/* .mts so Node strips the extracted TypeScript annotations natively */
const file = join(dir, "inject.mts");
writeFileSync(file, driver);
const css = execFileSync(process.execPath, ["--experimental-strip-types", file], { encoding: "utf8" });
rmSync(dir, { recursive: true, force: true });

/* ── validate ─────────────────────────────────────────────────────────── */
let bad = 0;
const fail = (m) => { console.log(`  FAIL  ${m}`); bad++; };

console.log(`emitted ${css.length} bytes for ${palettes.length} palettes\n`);

const rules = [...css.matchAll(/\.theme-([a-z0-9-]+)\s*\{([^}]*)\}/g)];
if (rules.length !== palettes.length) fail(`expected ${palettes.length} rules, got ${rules.length}`);

/* every declaration must be `--name: value;` with a value that parses */
const REQUIRED = [
  "background", "foreground", "primary", "primary-foreground", "primary-bright",
  "primary-hover", "primary-soft", "card", "card-foreground", "popover",
  "popover-foreground", "secondary", "secondary-foreground", "muted",
  "muted-foreground", "border", "input", "ring", "border-strong",
  "chart-1", "chart-2", "chart-3", "chart-4", "chart-5",
  "sidebar", "sidebar-foreground", "sidebar-primary", "sidebar-primary-foreground",
  "sidebar-accent", "sidebar-accent-foreground", "sidebar-border", "sidebar-ring",
];
/* Statuses are intentionally inherited from the .dark / .light base of the
 * palette's variant, so a palette need not declare them. `destructive` used to
 * be in REQUIRED while this comment claimed the opposite — which is why seven
 * palettes carried a copy of the base value and pinned it against a later base
 * fix. A palette MAY still override one; the value is validated if present.
 *
 * `accent` moved here for the same reason, and with more force: it is shadcn's
 * NEUTRAL interactive-surface wash (outline/ghost button hover, focused menu /
 * command / select rows, calendar range fill) and it paints at full opacity.
 * All 14 palettes overrode it with their own saturated hue, so every hover in
 * every theme flashed a solid block of brand colour. A palette MAY still
 * override one — the value is validated if present — but the intended state
 * is that accent stays near-neutral and comes from the base. */
const INHERITED = new Set(["success", "warning", "info", "destructive", "destructive-foreground", "accent"]);

for (const r of rules) {
  const id = r[1];
  const decls = new Map();
  for (const line of r[2].split("\n")) {
    const t = line.trim();
    if (!t) continue;
    const mm = t.match(/^--([a-z0-9-]+):\s*(.+);$/);
    if (!mm) { fail(`${id}: unparseable declaration ${JSON.stringify(t)}`); continue; }
    if (decls.has(mm[1])) fail(`${id}: --${mm[1]} declared twice`);
    const v = mm[2].trim();
    if (/(^|[^-\w])(url|expression|javascript)/i.test(v)) fail(`${id}: --${mm[1]} has a suspicious value ${v}`);
    if (!/^[-#/*a-zA-Z0-9(),.%\s_+]+$/.test(v)) fail(`${id}: --${mm[1]} value has illegal chars: ${v}`);
    if (/[{};]/.test(v)) fail(`${id}: --${mm[1]} value can break out of the declaration: ${v}`);
    decls.set(mm[1], v);
  }
  for (const need of REQUIRED) {
    if (!decls.has(need)) fail(`${id}: missing --${need}`);
  }
  for (const [k] of decls) {
    if (k.startsWith("chart-") || k.startsWith("sidebar-")) continue;
    if (!REQUIRED.includes(k) && !INHERITED.has(k) && !k.endsWith("-soft")) {
      fail(`${id}: unexpected --${k}`);
    }
  }
  /* primary-hover must keep the palette's own hue: a relative-colour step, not
   * a literal and not an inherited value. */
  const hov = decls.get("primary-hover");
  const hovStep = hov?.match(/^oklch\(from\s+oklch\(\s*[\d.]+\s+[\d.]+\s+[\d.]+\s*\)\s+calc\(l\s*([+-])\s*([\d.]+)\)\s+c\s+h\)$/);
  if (!hov) fail(`${id}: missing --primary-hover`);
  else if (!hovStep) fail(`${id}: primary-hover is not a relative-colour step: ${hov}`);
  else {
    if (hovStep[1] !== "-") fail(`${id}: primary-hover does not darken`);
    const step = parseFloat(hovStep[2]);
    if (!(step > 0.02 && step <= 0.08)) fail(`${id}: primary-hover step ${step} outside the 0.02-0.08 band`);
  }
  /* every derived tint must set alpha relatively, never via color-mix against a
   * possibly-translucent source */
  for (const [k, v] of decls) {
    if (!k.endsWith("-soft") && k !== "border-strong") continue;
    if (!/^oklch\(from /.test(v)) {
      fail(`${id}: --${k} = ${v} — derived tints must use relative-colour alpha`);
    }
    if (/color-mix/.test(v)) fail(`${id}: --${k} uses color-mix, which compounds an existing alpha`);
  }
}

console.log(bad === 0 ? `OK - every palette emits a complete, well-formed variable set` : `${bad} problem(s)`);

/* `npm run audit:colors -- --print <theme-id>` dumps one palette's block. */
const printAt = process.argv.indexOf("--print");
if (printAt > -1) {
  const want = process.argv[printAt + 1];
  const r = rules.find((x) => x[1] === want);
  if (!r) {
    console.error(`no such theme: ${want}. available: ${rules.map((x) => x[1]).join(", ")}`);
  } else {
    console.log(`\n.theme-${r[1]} {\n${r[2].split(/\r?\n/).map((l) => "  " + l.trim()).filter((l) => l.trim() !== "}").join("\n")}\n}`);
  }
}

process.exit(bad === 0 ? 0 : 1);
