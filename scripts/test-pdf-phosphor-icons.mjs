#!/usr/bin/env node
/** PDF toolbar Phosphor icons: Eyad picked option 2 (Phosphor, MIT) from
 * the four licensed sets rendered at real toolbar size on 2026-12-28.
 * The eighteen glyphs are vendored as inline path data in tool-icons.tsx
 * (regular at rest, duotone when armed/open/on), an armed pen wears
 * its ink colour, and the MIT notice travels with the
 * vendored data. This guard pins the mapping, the licence, and the
 * active wiring so a later edit cannot silently drop a glyph, lose the
 * notice, or leave the armed tool wearing the resting weight.
 * CLAIM: source: the component text named below, read from the working
 * tree; the rendered bar itself is photographed in the PR. */
const CLAIM = "source: the component text named below, read from the working tree";
void CLAIM;
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const failures = [];
const has = (path, needle, label) => {
  if (!read(path).includes(needle)) failures.push(`${label}: ${path} is missing ${JSON.stringify(needle)}`);
};
const lacks = (path, needle, label) => {
  if (read(path).includes(needle)) failures.push(`${label}: ${path} still contains ${JSON.stringify(needle)}`);
};

const icons = "src/components/osler/pdf-reader/tool-icons.tsx";
const bar = "src/components/osler/pdf-reader/annotations-bar.tsx";
const reader = "src/components/osler/pdf-reader/pdf-reader.tsx";

/* The eighteen chosen glyphs, Osler name -> Phosphor name, both weights. */
const MAPPING = {
  pan: "hand-palm",
  pen: "pen",
  chisel: "paint-brush",
  mono: "pen-nib",
  pencil: "pencil",
  marker: "highlighter",
  eraser: "eraser",
  lasso: "lasso",
  ruler: "ruler",
  text: "text-t",
  undo: "arrow-counter-clockwise",
  more: "dots-three",
  eye: "eye",
  palette: "palette",
  "clear-page": "trash",
  marks: "list-checks",
  "smart-shapes": "shapes",
  settings: "sliders-horizontal",
};
for (const [name, glyph] of Object.entries(MAPPING)) {
  has(icons, `// ${glyph}\n  ${JSON.stringify(name)}: {`, `glyph ${name} is Phosphor ${glyph}`);
}
const iconText = read(icons);
const regularCount = (iconText.match(/ {4}regular: \[/g) || []).length;
const duotoneCount = (iconText.match(/ {4}duotone: \[/g) || []).length;
if (regularCount !== 18) failures.push(`expected 18 regular glyphs, found ${regularCount}`);
if (duotoneCount !== 18) failures.push(`expected 18 duotone glyphs, found ${duotoneCount}`);
/* Every duotone carries its 20% second layer. */
const opacityCount = (iconText.match(/opacity: 0\.2/g) || []).length;
if (opacityCount < 18) failures.push(`expected at least 18 duotone 20% layers, found ${opacityCount}`);

/* The MIT notice travels with the vendored path data. */
has(icons, "MIT License", "licence named");
has(icons, "Copyright (c) 2023 Phosphor Icons", "copyright notice kept");
has(icons, "The above copyright notice and this permission notice shall be", "permission notice kept");
has(icons, "@phosphor-icons/core@2.1.1", "vendored version named");
/* Vendored, not imported: no Phosphor package in the bundle graph. */
lacks(icons, 'from "@phosphor-icons', "no Phosphor import");
lacks("package.json", "@phosphor-icons", "no Phosphor dependency");

/* Regular at rest, duotone when active; the pen family wears its ink. */
has(icons, 'data-osler-icon-weight={active ? "duotone" : "regular"}', "weight follows active");
has(icons, 'fill={active && INK_TOOLS.has(name) ? INK : "currentColor"}', "armed pen in ink, rest in text colour");
has(icons, 'const INK = "var(--osler-ink, currentColor)";', "ink variable read");
/* Undo still mirrors in RTL. */
has(icons, 'new Set(["undo", "back", "external"])', "undo mirrors in RTL");

/* The bar arms the duotone weight wherever a state exists. */
has(bar, "<ToolArt name={id} size={23} active={isArmed} />", "armed tool is duotone");
has(bar, "<ToolArt name={preset.tool} size={23} active={activePresetId === preset.id} />", "active preset is duotone");
has(bar, 'active={armed} />', "minimised armed tool is duotone");
has(bar, '<ReaderIcon name="more" size={22} active={menu} />', "open More menu is duotone");
has(bar, '<ReaderIcon name="smart-shapes" size={18} active={smartInk} />', "smart shapes on is duotone");

/* The restore eye is the Phosphor eye, not a lucide leftover. */
has(reader, '<ReaderIcon name="eye" size={24} />', "restore eye is Phosphor");
lacks(reader, "Eye,", "lucide Eye import gone");

if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log("pdf-phosphor-icons: ok");
