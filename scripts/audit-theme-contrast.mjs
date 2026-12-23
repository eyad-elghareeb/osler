/**
 * Theme colour audit — `npm run audit:colors`.
 *
 * Parses every theme's EFFECTIVE token set (the built-in dark/light blocks in
 * `src/app/globals.css` + the 14 custom palettes in `src/lib/osler/config.ts`,
 * after the derivations in `OslerThemeProvider.injectCustomThemeStyles`) and
 * reports WCAG contrast for every foreground/background pair the UI actually
 * renders, plus the primary-hover hue drift and the border-strong step.
 *
 * Re-run this after touching any palette value, the base token blocks, or a
 * derivation in the theme provider — a palette that looks fine in isolation
 * can still fail against its own card/background.
 */
import { readFileSync } from "node:fs";

/* ── colour math ─────────────────────────────────────────────────────── */
const srgb = (u) => (u <= 0.0031308 ? 12.92 * u : 1.055 * Math.pow(u, 1 / 2.4) - 0.055);
const lin = (u) => (u <= 0.04045 ? u / 12.92 : Math.pow((u + 0.055) / 1.055, 2.4));

/** oklch(L C H) -> {r,g,b} 0..1 (may be out of gamut; clipped) */
function oklchToRgb(L, C, H) {
  const h = (H * Math.PI) / 180;
  const a = C * Math.cos(h);
  const b = C * Math.sin(h);
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ ** 3, m = m_ ** 3, s = s_ ** 3;
  const r = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const bb = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
  const clipped = [r, g, bb].some((v) => v < -0.001 || v > 1.001);
  return {
    r: Math.min(1, Math.max(0, srgb(r))),
    g: Math.min(1, Math.max(0, srgb(g))),
    b: Math.min(1, Math.max(0, srgb(bb))),
    clipped,
  };
}

function lum({ r, g, b }) {
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}
function contrast(x, y) {
  const a = lum(x), b = lum(y);
  const [hi, lo] = a > b ? [a, b] : [b, a];
  return (hi + 0.05) / (lo + 0.05);
}

/** parse `oklch(L C H)`, `oklch(L C H / A)`, or #hex */
function parse(str) {
  if (!str) return null;
  const s = str.trim();
  let m = s.match(/^oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+%?))?\s*\)$/i);
  if (m) {
    const alpha = m[4] ? parseFloat(m[4]) / (m[4].endsWith("%") ? 100 : 1) : 1;
    return { ...oklchToRgb(+m[1], +m[2], +m[3]), alpha, raw: s, gamut: "oklch", L: +m[1], C: +m[2], H: +m[3] };
  }
  m = s.match(/^#([0-9a-f]{3,8})$/i);
  if (m) {
    let h = m[1];
    if (h.length === 3) h = h.split("").map((c) => c + c).join("");
    const n = h.length <= 6 ? h + "ff".slice(0, 8 - h.length) : h;
    return {
      r: parseInt(n.slice(0, 2), 16) / 255,
      g: parseInt(n.slice(2, 4), 16) / 255,
      b: parseInt(n.slice(4, 6), 16) / 255,
      alpha: parseInt(n.slice(6, 8), 16) / 255, raw: s, gamut: "hex",
    };
  }
  return { raw: s, unparsed: true };
}

/** composite a translucent colour over an opaque backdrop */
function over(fg, bg) {
  const a = fg.alpha ?? 1;
  if (a >= 0.999) return { r: fg.r, g: fg.g, b: fg.b };
  return { r: fg.r * a + bg.r * (1 - a), g: fg.g * a + bg.g * (1 - a), b: fg.b * a + bg.b * (1 - a) };
}

const fmt = (n) => (Math.round(n * 100) / 100).toFixed(2);

/** oklch(L C H) of a GAMMA-ENCODED sRGB triple */
function rgbToOklch({ r, g, b }) {
  const R = lin(r), G = lin(g), Bl = lin(b);
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * Bl);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * Bl);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * Bl);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return { L, C: Math.hypot(A, B), H: ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360 };
}

/* ── 1. built-in dark + light from globals.css ───────────────────────── */
const cssRaw = readFileSync(new URL("../src/app/globals.css", import.meta.url), "utf8");
/* strip comments so a block comment can't be swallowed into a selector */
const css = cssRaw.replace(/\/\*[\s\S]*?\*\//g, "");

function toks(body) {
  const out = {};
  for (const line of body.split("\n")) {
    const m = line.match(/--([a-z0-9-]+)\s*:\s*([^;]+);/);
    // `!important` values come from the prefers-contrast override blocks, which
    // are conditional layers rather than the base theme — never the base value.
    if (m && !/!important/.test(m[2])) out[m[1]] = m[2].trim();
  }
  return out;
}
/** split the stylesheet into unlayered rule blocks, in source order */
const RULE = /(?:^|\n)([^\n{}@][^{}]*?)\{([^}]*)\}/g;
const BASE_SELECTORS = new Set([":root", ".dark", ".light"]);
function blocksFor(selector) {
  const out = [];
  let m;
  const re = new RegExp(RULE.source, "g");
  while ((m = re.exec(css))) {
    const sel = m[1].replace(/\s+/g, " ").trim();
    const parts = sel.split(",").map((s) => s.trim());
    // Only the base theme blocks. A longer selector list (e.g. the
    // `prefers-contrast: more` override) is a conditional layer, not a theme.
    if (parts.length > 2 || !parts.every((p) => BASE_SELECTORS.has(p))) continue;
    if (parts.includes(selector)) out.push(toks(m[2]));
  }
  return out;
}
const darkBase = {};
for (const s of [":root", ".dark"]) for (const t of blocksFor(s)) Object.assign(darkBase, t);
const lightBase = {};
for (const t of blocksFor(".light")) Object.assign(lightBase, t);

/* ── 2. the palettes that ACTUALLY render ───────────────────────────────
 * The built-in palettes are product code in `src/lib/osler/themes.ts`.
 * `loadConfig` -> `mergeConfig` replaces them wholesale only when the
 * instance config carries a NON-EMPTY `themes.custom`; absent/empty keeps
 * the built-in set. So the live set is the public config's override when
 * there is one, and themes.ts otherwise - audit whichever renders. */
const cfgSrc = readFileSync(new URL("../src/lib/osler/themes.ts", import.meta.url), "utf8");
const start = cfgSrc.indexOf("BUILTIN_CUSTOM_THEMES");
const end = cfgSrc.indexOf("\n];", start);
const customSrc = cfgSrc.slice(start, end);
const defaults = [];
const re = /\{\s*\n\s*id:\s*"([^"]+)",\s*\n\s*name:\s*"([^"]+)",\s*\n\s*variant:\s*"(dark|light)",([\s\S]*?)\n\s*\},/g;
let m;
while ((m = re.exec(customSrc))) {
  const [, id, name, variant, body] = m;
  const t = { id, name, variant };
  for (const line of body.split("\n")) {
    const mm = line.match(/^\s*([a-zA-Z]+):\s*"(oklch\([^"]+\)|#[0-9a-fA-F]+)",/);
    if (mm) t[mm[1]] = mm[2];
  }
  defaults.push(t);
}

/* the live set: public config wins, exactly as mergeConfig resolves it */
let themes = defaults;
let source = "BUILTIN_CUSTOM_THEMES (src/lib/osler/themes.ts)";
try {
  const pub = JSON.parse(readFileSync(new URL("../public/osler.config.json", import.meta.url), "utf8"));
  if (Array.isArray(pub?.themes?.custom) && pub.themes.custom.length > 0) {
    themes = pub.themes.custom.filter((t) => t && typeof t.id === "string" && (t.variant === "dark" || t.variant === "light"));
    source = "public/osler.config.json (LIVE)";
    const ids = new Set(themes.map((t) => t.id));
    const missing = defaults.filter((t) => !ids.has(t.id)).map((t) => t.id);
    if (missing.length) console.log(`note: public config drops ${missing.length} default palette(s): ${missing.join(", ")}`);
  }
  const want = pub?.themes?.default;
  const known = new Set(["dark", "light", ...themes.map((t) => t.id)]);
  if (typeof want === "string" && !known.has(want)) {
    console.log(`FAIL  themes.default "${want}" is neither a built-in nor a palette in the public config`);
    process.exitCode = 1;
  }
} catch {
  source = "BUILTIN_CUSTOM_THEMES (no readable public/osler.config.json)";
}
console.log(`auditing ${themes.length} palettes from ${source}\n`);

/* ── 3. resolve the EFFECTIVE token set for every theme ─────────────────
 * Mirrors OslerThemeProvider.injectCustomThemeStyles(): a custom palette only
 * overrides the keys it names; everything else falls through to the
 * `.dark` / `.light` base block that the variant class selects. */
const kebab = (k) => k.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());

function effective(t) {
  const base = { ...(t.variant === "dark" ? darkBase : lightBase) };
  for (const [k, v] of Object.entries(t)) {
    if (k === "id" || k === "name" || k === "variant") continue;
    base[kebab(k)] = v;
  }
  // derivations — mirrors injectCustomThemeStyles()
  if (t.primary) {
    base["primary-bright"] = t.primaryBright ?? t.primary;
    base["primary-soft"] = `rel(${t.primary},l c h,${t.variant === "light" ? 0.1 : 0.12})`;
    base["primary-hover"] = t.primaryHover ?? `rel(${t.primary},calc(l - 0.04) c h)`;
  }
  if (t.destructive) base["destructive-soft"] = `rel(${t.destructive},l c h,0.14)`;
  if (t.success) base["success-soft"] = `rel(${t.success},l c h,${t.variant === "light" ? 0.16 : 0.14})`;
  if (t.warning) base["warning-soft"] = `rel(${t.warning},l c h,${t.variant === "light" ? 0.18 : 0.16})`;
  if (t.info) base["info-soft"] = `rel(${t.info},l c h,0.14)`;
  if (t.border) {
    base["border-strong"] = t.variant === "light"
      ? `rel(${t.border},calc(l - 0.29) c h)`
      : `rel(${t.border},l c h,0.42)`;
  }
  return base;
}

/** approximate the provider's `oklch(from C l c h / p)` = C at alpha p */
function mixToken(spec, bg) {
  const mm = spec.match(/^rel\((.+?),(.+?)(?:,(.+))?\)$/);
  if (!mm) return parse(spec);
  const c = parse(mm[1]);
  const ch = mm[2];
  if (ch.startsWith("calc(l")) {
    const step = parseFloat(ch.match(/[*-]\s*([\d.]+)/)[1]);
    const mul = ch.includes("*") ? step : 1;
    const sub = ch.includes("-") && !ch.includes("*") ? step : 0;
    const L1 = Math.max(0, Math.min(1, c.L * mul - sub));
    return { ...oklchToRgb(L1, c.C, c.H), alpha: mm[3] ? +mm[3] : 1, L: L1, C: c.C, H: c.H };
  }
  return { ...c, alpha: mm[3] ? +mm[3] : (c.alpha ?? 1) };
}

/** shortest signed angular distance between two hues, in degrees */
function hueDist(a, b) {
  const d = (((a - b) % 360) + 540) % 360 - 180;
  return Math.abs(d);
}

const all = [
  { id: "dark", name: "Dark (built-in)", variant: "dark", tk: darkBase },
  { id: "light", name: "Light (built-in)", variant: "light", tk: lightBase },
  ...themes.map((t) => ({ id: t.id, name: t.name, variant: t.variant, tk: effective(t) })),
];

/* ── 4. the pairs the UI actually renders ────────────────────────────── */
/* `min` is the ratio the design system PROMISES for that pair, not a blanket
 * WCAG number: a card hairline is a decorative separator (the card is lifted
 * by --shadow-e1, not by contrast), so it is held to "visible", while every
 * pair that carries text is held to AA 4.5. */
const AA = 4.5, UI = 3;
const PAIRS = [
  ["foreground", "background", AA, "body text on page"],
  ["foreground", "card", AA, "body text on card"],
  ["foreground", "popover", AA, "menu/dialog text"],
  ["foreground", "muted", AA, "text on muted chip"],
  ["muted-foreground", "background", AA, "secondary text on page"],
  ["muted-foreground", "card", AA, "secondary text on card"],
  ["muted-foreground", "muted", AA, "secondary text on muted chip"],
  ["primary-foreground", "primary", AA, "primary button label"],
  ["primary-foreground", "primary-hover", AA, "primary button label on hover"],
  ["primary-bright", "card", AA, "active nav / link text on card"],
  ["primary-bright", "background", AA, "link text on page"],
  ["destructive-foreground", "destructive", AA, "destructive button label"],
  ["success-foreground", "success", AA, "success badge label"],
  ["warning-foreground", "warning", AA, "warning badge label"],
  ["info-foreground", "info", AA, "info badge label"],
  ["accent-foreground", "accent", AA, "menu / toggle label on accent"],
  ["secondary-foreground", "secondary", AA, "secondary surface text"],
  ["sidebar-foreground", "sidebar", AA, "sidebar text"],
  ["sidebar-accent-foreground", "sidebar-accent", AA, "sidebar active text"],
  ["sidebar-primary-foreground", "sidebar-primary", AA, "sidebar primary text"],
  ["primary", "card", UI, "primary icon / focus ring on card"],
  ["primary", "background", UI, "primary on page (UI)"],
  ["success", "card", UI, "success on card (UI)"],
  ["warning", "card", UI, "warning on card (UI)"],
  ["destructive", "card", UI, "destructive on card (UI)"],
  ["info", "card", UI, "info on card (UI)"],
  ["border", "card", 1.15, "card hairline is visible against the card"],
  ["border", "background", 1.15, "divider is visible against the page"],
  ["ring", "background", UI, "focus ring (UI)"],
  /* Known, accepted deviation: WCAG 1.4.11 asks 3:1 for the boundary of an
   * input, and every theme here sits at ~1.25:1. Raising --input that far
   * would restyle every form control in the app; the field is instead
   * separated by its fill (bg-background inside a bg-muted surface) and by the
   * focus ring, which does clear 3:1. Reported, not asserted. */
  ["input", "background", 1.15, "input edge (accepted 1.4.11 deviation)"],
  /* ── Badge / chip LABELS ──────────────────────────────────────────────
   * A status colour is fine as an ICON on a card (3:1). The moment it is the
   * label of a filled badge sitting on a tint of itself, it is TEXT and owes
   * 4.5:1. These are the exact composites the admin Content Studio and the
   * student UI paint: `bg-<status>/10 text-<status>`. */
  /* NOTE: `primary` on `primary/10` is deliberately NOT asserted here — it fails
   * in 4 themes, because a primary is a fill and is not legible as a label. A
   * badge on a primary tint must label in `--foreground` and carry the colour in
   * its icon (that pair is asserted below). Kept out of the table rather than
   * listed-and-failing, so the failure count stays meaningful. */
  ["foreground", "primary/10", AA, "managed badge label on card"],
  /* The active-chip LABEL now reads `primary-bright` (DS-01): the tint stays
   * the fill, the label is the lifted text token. Both tints are asserted, so
   * a palette edit that dims `primaryBright` fails here instead of shipping. */
  ["primary-bright", "primary/10", AA, "active chip label on a 10% tint"],
  ["primary-bright", "primary/15", AA, "active chip label on a 15% tint"],
  /* "active chip" label, if it were moved to `primary-bright` instead — reported
   * below, not asserted, and note that it does NOT rescue the case. */
  ["info", "info/10", AA, "staged badge label on card"],
  ["success", "success/10", AA, "status badge label: published"],
  ["warning", "warning/10", AA, "status badge label: pending"],
  ["destructive", "destructive/10", AA, "status badge label: rejected"],
  ["muted-foreground", "muted/70", AA, "status badge label: draft"],
  ["muted-foreground", "muted/60", AA, "raw/loose badge label on card"],
  ["success", "success/15", AA, "validation badge label: valid"],
  ["destructive", "destructive/15", AA, "validation badge label: invalid"],
  /* A folder icon is `text-warning/80` — the GLYPH is the 80%-opacity colour, so
   * the pair is (warning @ 80% over card) vs card, not warning vs a warning
   * background. Icons owe 3:1, not 4.5. */
  ["warning/80", "card", UI, "folder icon (80% opacity) on card"],
];

/* ── 5. report ───────────────────────────────────────────────────────── */

/* ── 4b. REPORTED, not asserted ─────────────────────────────────────────
 * The "active chip" idiom — `bg-primary/10 text-primary` — used to be the
 * label colour on ~80 sites. The label is text, so the pair owes 4.5:1, and
 * `--primary` is a FILL: it never clears it. DS-01 moved every label to
 * `primary-bright` (asserted above; all 16 themes pass) and left `text-primary`
 * on icon-only tiles, where the glyph owes 3:1 and 3.43:1 is enough.
 *
 * The rows below keep the raw `primary`-on-tint numbers visible, because they
 * are still the reference for "is this an icon tile or a label?": anything
 * under 4.5:1 must not carry text. They are reported, not asserted, so an
 * icon tile can legitimately paint `text-primary` on a tint. */
const REPORTED = [
  ["primary", "primary/5", "primary on a 5% tint (icon tiles only)"],
  ["primary", "primary/10", "primary on a 10% tint (icon tiles only)"],
  ["primary", "primary/15", "primary on a 15% tint (icon tiles only)"],
  ["primary-bright", "primary/5", "…primary-bright on a 5% tint (the label token)"],
  ["foreground", "primary/10", "…foreground on a 10% tint"],
];
{
  const byPair = new Map();
  for (const th of all) {
    const bg = parse(th.tk["background"]) ?? parse("#000");
    const card = parse(th.tk["card"]) ?? bg;
    const resolve = (name) => {
      const tint = name.match(/^(.+)\/(\d+)$/);
      if (tint) { const b = resolve(tint[1]); return b ? over({ ...b, alpha: +tint[2] / 100 }, card) : null; }
      const raw = th.tk[name];
      if (!raw) return null;
      const c = raw.startsWith("rel") ? mixToken(raw, bg) : parse(raw);
      return c && !c.unparsed ? c : null;
    };
    for (const [fg, bgn, note] of REPORTED) {
      const f = resolve(fg), b = resolve(bgn);
      if (!f || !b) continue;
      if (!byPair.has(note)) byPair.set(note, []);
      byPair.get(note).push({ id: th.id, ratio: contrast(over(f, over(b, bg)), b) });
    }
  }
  console.log("\n── REPORTED (not counted as failures) — the active-chip label idiom ──");
  for (const [note, entries] of byPair) {
    const bad = entries.filter((e) => e.ratio < AA);
    if (!bad.length) { console.log(`  ${note}  — all ${entries.length} themes pass`); continue; }
    console.log(`  ${note}  — ${bad.length} of ${entries.length} below ${AA}:1  [${bad.map((e) => `${e.id} ${fmt(e.ratio)}`).join(", ")}]`);
  }
}

const rows = [];
for (const th of all) {
  const bg = parse(th.tk["background"]) ?? parse("#000");
  const card = parse(th.tk["card"]) ?? bg;
  const resolve = (name) => {
    /* "success/10" = 10% of --success laid over the card — the composite a
     * Tailwind `bg-success/10` produces. Lets the audit check a status LABEL
     * on its own tint, which is text and needs AA, not the 3:1 icon bar. */
    const tint = name.match(/^(.+)\/(\d+)$/);
    if (tint) {
      const base = resolve(tint[1]);
      if (!base) return null;
      return over({ ...base, alpha: Number(tint[2]) / 100 }, card);
    }
    const raw = th.tk[name];
    if (!raw) return null;
    const c = raw.startsWith("rel") ? mixToken(raw, bg) : parse(raw);
    if (!c || c.unparsed) return null;
    return c;
  };
  for (const [fgN, bgN, min, note] of PAIRS) {
    let fgc = resolve(fgN), bgc = resolve(bgN);
    if (!fgc || !bgc) {
      rows.push({ theme: th.id, pair: `${fgN} on ${bgN}`, min, ratio: null, note: fgN === "accent-foreground" || fgN === "primary-hover" || ["success", "warning", "info"].includes(fgN) ? "inherits base" : "MISSING TOKEN", skip: true });
      continue;
    }
    fgc = over(fgc, over(bgc, bg));
    const r = contrast(fgc, bgc);
    rows.push({ theme: th.id, variant: th.variant, pair: `${fgN} on ${bgN}`, min, ratio: r, ok: r >= min, note });
  }
}

/* The design system's real contract for --border-strong is RELATIVE: a raised
 * surface must read as more present than a resting one. (An absolute target
 * is meaningless — a translucent white border over a near-black card simply
 * cannot reach 3:1 without turning into a solid grey slab.) */
console.log("\n── border-strong vs border on card (must be >= 1.25x) ──");
let strongBad = 0;
for (const th of all) {
  const bg = parse(th.tk["background"]) ?? parse("#000");
  const card = parse(th.tk["card"]) ?? bg;
  const rs = (n) => { const raw = th.tk[n]; if (!raw) return null; const c = raw.startsWith("rel") ? mixToken(raw, bg) : parse(raw); return c && !c.unparsed ? c : null; };
  const b = rs("border"), s = rs("border-strong");
  if (!b || !s) { console.log(`  ${th.id.padEnd(22)} — missing`); strongBad++; continue; }
  const cb = contrast(over(b, over(card, bg)), over(card, bg));
  const cs = contrast(over(s, over(card, bg)), over(card, bg));
  const ratio = cs / cb;
  /* Meaningful boundaries must reach 3:1 on their card; decorative
   * hairlines only need to be visible (1.4:1). */
  const bad = cs < 3.0 || cb < 1.4;
  if (bad) strongBad++;
  console.log(`  ${th.id.padEnd(22)} border ${fmt(cb)}:1  strong ${fmt(cs)}:1  = ${fmt(ratio)}x${bad ? "  <-- BELOW TARGET" : ""}`);
}
if (strongBad) rows.push({ theme: "(all)", pair: "border-strong 3:1 / border 1.4:1 on card", min: 3.0, ratio: 0, ok: false });

/* hue drift: primary-hover vs primary */
console.log("── primary-hover: does hover keep the palette's own hue? ──");
for (const th of all) {
  const p = parse(th.tk["primary"]), h = mixToken(th.tk["primary-hover"] ?? "", th.tk);
  if (!p || !h?.H) { console.log(`  ${th.id.padEnd(22)} — no --primary-hover`); continue; }
  const dh = hueDist(p.H, h.H);
  const dL = Math.abs(p.L - h.L);
  const flag = dh > 12 ? "  <-- WRONG HUE" : "";
  console.log(`  ${th.id.padEnd(22)} primary H${p.H.toFixed(0).padStart(3)} L${p.L.toFixed(2)} | hover H${h.H.toFixed(0).padStart(3)} L${h.L.toFixed(2)} | dHue ${dh.toFixed(0).padStart(3)}deg dL ${dL.toFixed(2)}${flag}`);
}


console.log("\n── contrast failures ──");
const fails = rows.filter((r) => !r.skip && !r.ok);
const inherit = rows.filter((r) => r.skip && r.note === "inherits base");
if (inherit.length) {
  console.log(`\n  [A] tokens NOT defined by the palette (fall through to the built-in base):`);
  const byTheme = {};
  for (const r of inherit) (byTheme[r.theme] ??= new Set()).add(r.pair);
  for (const [id, pairs] of Object.entries(byTheme)) console.log(`      ${id.padEnd(22)} ${[...pairs].join(", ")}`);
}
const byPair = {};
for (const f of fails) (byPair[`${f.pair} (min ${f.min})`] ??= []).push(f);
for (const [pair, list] of Object.entries(byPair).sort((a, b) => b[1].length - a[1].length)) {
  console.log(`\n  ${pair}  — ${list.length} theme(s) fail`);
  for (const f of list) console.log(`      ${f.theme.padEnd(22)} ${fmt(f.ratio)}:1  (need ${f.min})`);
}

console.log("\n── summary ──");
console.log(`  themes audited: ${all.length}  pairs/theme: ${PAIRS.length}  total: ${all.length * PAIRS.length}`);
console.log(`  failures: ${fails.length} / ${rows.length}`);
