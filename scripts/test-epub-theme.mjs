#!/usr/bin/env node
/**
 * EPUB rendition theming: `npm run test:epub-theme`.
 *
 * `src/lib/osler/epub/theme.ts` maps the app's design tokens onto the book's
 * own section iframes. The publisher's stylesheets win by default, so every
 * rule here is an `!important` override, and dropping one is invisible until a
 * reader hits the case it covers: white text on a white page in dark mode, or a
 * table that renders dark-on-dark. Nothing tested it.
 *
 * The contract these assertions pin: the page and body backgrounds are pinned
 * to the app background, body text and the inline text elements are pinned to
 * the foreground, secondary text and links keep their own token, publisher
 * table fills are dropped while hairlines are kept, code and media stay
 * transparent, the layout rules follow the reader's display preferences with
 * the palette's serif as the fallback, and a highlight rect always ends up with
 * a real colour even when the stored value is not one.
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx(
  ["esbuild", "src/lib/osler/epub/theme.ts", "--bundle", "--platform=node", "--format=cjs", "--alias:@=./src", "--outfile=out/.epub-theme.cjs", "--log-level=error"],
);

const requireBundle = createRequire(import.meta.url);
const { buildThemeRules, buildLayoutRules, epubHighlightStyles } = requireBundle("../out/.epub-theme.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

const palette = {
  bg: "#101418",
  fg: "#f2f4f7",
  muted: "#9aa4b2",
  primary: "#7aa2f7",
  border: "#2a3038",
  serif: "Georgia, serif",
  dark: true,
};

const rules = buildThemeRules(palette);
const selectorFor = (fragment) => Object.keys(rules).find((key) => key.split(",").map((s) => s.trim()).includes(fragment));

eq(rules.html["background-color"], "#101418 !important", "the page background is pinned to the app background");
eq(rules.body["background-color"], "#101418 !important", "the body background is pinned too");
eq(rules.body.color, "#f2f4f7 !important", "the body text is pinned to the foreground");

const textSelector = selectorFor("p");
eq(textSelector != null, true, "inline text elements get a foreground rule");
for (const element of ["h1", "h2", "li", "span", "div", "strong", "em", "blockquote"]) {
  if (!selectorFor(element)) failures.push(`the text rule does not cover ${element}`);
}
eq(rules[textSelector].color, "#f2f4f7 !important", "the inline text rule uses the foreground");

const secondary = selectorFor("blockquote");
eq(rules[secondary].color, "#9aa4b2 !important", "quotations and captions use the muted token");
eq(selectorFor("caption") === secondary, true, "captions share the muted rule");
eq(rules.a.color, "#7aa2f7 !important", "links use the primary token");

const tableRule = rules[selectorFor("td")];
eq(tableRule["background-color"], "transparent !important", "publisher cell fills are dropped");
eq(tableRule["border-color"], "#2a3038 !important", "table hairlines keep the border token");
eq(tableRule.color, "#f2f4f7 !important", "table text is pinned to the foreground");
eq(rules.th["font-weight"], "600 !important", "header cells stay bold against the reset");
eq(rules.hr["background-color"], "#2a3038 !important", "rules use the border token");
eq(rules[selectorFor("code")]["background-color"], "transparent !important", "code blocks keep the page background");
eq(rules[selectorFor("img")]["background-color"], "transparent !important", "media keeps the page background");

// Every rule must override the publisher: a missing !important is a rule that
// silently loses to the book's own stylesheet.
for (const [selector, declarations] of Object.entries(rules)) {
  for (const [property, value] of Object.entries(declarations)) {
    if (!String(value).endsWith("!important")) failures.push(`${selector} { ${property} } does not override the publisher: ${value}`);
  }
}

// --- layout ----------------------------------------------------------------
const layout = { lineHeight: 1.8, fontFamily: "Inter, sans-serif", maxWidth: 720 };
const layoutRules = buildLayoutRules(layout, palette);
eq(layoutRules.body["line-height"], "1.8 !important", "the reader's line height is applied");
eq(layoutRules.body["font-family"], "Inter, sans-serif !important", "the reader's font wins over the palette");
eq(layoutRules.body["max-width"], "720px !important", "the column width follows the preference");
eq(layoutRules.body.margin, "0 auto !important", "the column stays centred");
eq(layoutRules.img["max-width"], "100% !important", "images cannot blow out the column");
eq(layoutRules.img.height, "auto !important", "images keep their aspect ratio");
eq(layoutRules.pre["overflow-x"], "auto !important", "long code lines scroll instead of overflowing");
eq(layoutRules.table["max-width"], "100% !important", "wide tables cannot blow out the column");

const noFont = buildLayoutRules({ lineHeight: 1.5, maxWidth: 600 }, palette);
eq(noFont.body["font-family"], "Georgia, serif !important", "without a chosen font the palette serif is the fallback");

// --- highlight rects -------------------------------------------------------
const fromKey = epubHighlightStyles("green");
eq(fromKey.fill, "#86efac", "a palette key resolves to its light swatch");
eq(fromKey["fill-opacity"], "0.35", "the highlight keeps its pastel opacity");
eq(fromKey["mix-blend-mode"], "normal", "the blend mode is pinned so the tint survives a dark page");

const fromHex = epubHighlightStyles("#123456");
eq(fromHex.fill, "#123456", "a legacy hex value passes through");

for (const bad of ["", "greenish", "rgba(0,0,0,0.2)", "url(#x)"]) {
  eq(epubHighlightStyles(bad).fill, "#fde047", `an unusable colour (${JSON.stringify(bad)}) falls back to the default swatch`);
}

if (failures.length) {
  console.error(`test:epub-theme - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:epub-theme - ok");
