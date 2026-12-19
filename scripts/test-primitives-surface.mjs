#!/usr/bin/env node
/**
 * ui-primitives surface: `npm run test:primitives-surface`.
 *
 * `src/components/osler/ui-primitives/index.tsx` is the design system's single entry
 * point — 115 files import from it — and it is being split up (the swipeable
 * sheets moved to `ui-primitives/sheets.tsx`). A split is only safe if the
 * public surface stays exactly the same and no moved module is left orphaned,
 * so this pins both:
 *
 *  1. every name on the public list is still exported by the entry point,
 *     either declared there or re-exported from a submodule;
 *  2. every module under `ui-primitives/` is re-exported by the entry point;
 *  3. the sheets module exports exactly the two sheet primitives.
 *
 * Text-level on purpose: importing a client component into node would drag in
 * React, framer-motion and Radix for a check about names, and the compiler
 * already proves the shapes are right.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BARREL = path.join(ROOT, "src/components/osler/ui-primitives/index.tsx");
const DIR = path.join(ROOT, "src/components/osler/ui-primitives");

/** The public surface as of the split. Adding a primitive means adding it here. */
const PUBLIC_NAMES = [
  "PageHeader",
  "SectionHeading",
  "SectionLabel",
  "FormNotice",
  "ContentUnavailableState",
  "EmptyState",
  "ComingSoonState",
  "LoadingState",
  "StatTile",
  "StatTileProps",
  "OslerCard",
  "InteractiveCard",
  "SegmentedControl",
  "SegmentedOption",
  "FormField",
  "PopoverForm",
  "MetricBar",
  "ChartCard",
  "AnimatedDisclosure",
  "SkeletonText",
  "SkeletonCard",
  "HubSkeleton",
  "SelectableCard",
  "Pill",
  "ToolButton",
  "PackSheetHeader",
  "PackSheetFooter",
  "SectionList",
  "SectionItem",
  "SwipeableSheetContent",
  "SwipeableSideSheetContent",
];

const DECL = /^\s*export\s+(?:async\s+)?(?:function|const|let|class|interface|type)\s+([A-Za-z0-9_]+)/gm;
const REEXPORT = /^\s*export\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/gm;

function declaredNames(text) {
  return [...text.matchAll(DECL)].map((m) => m[1]);
}

function reexportedNames(text) {
  const out = [];
  for (const m of text.matchAll(REEXPORT)) {
    for (const raw of m[1].split(",")) {
      const name = raw.trim().replace(/^type\s+/, "").split(/\s+as\s+/).pop()?.trim();
      if (name) out.push(name);
    }
  }
  return out;
}

const failures = [];
const barrelText = fs.readFileSync(BARREL, "utf8");
const barrelNames = new Set([...declaredNames(barrelText), ...reexportedNames(barrelText)]);

// 1. the public surface is intact
for (const name of PUBLIC_NAMES) {
  if (!barrelNames.has(name)) failures.push(`the entry point no longer exports ${name}`);
}

// 2. no orphaned module under ui-primitives/
// Component modules (.tsx) must be reachable from the entry point. A plain .ts
// sibling is an internal helper (e.g. loading-delay.ts) that components import
// directly, so it is deliberately not re-exported.
const moduleFiles = fs.existsSync(DIR)
  ? fs.readdirSync(DIR).filter((f) => f.endsWith(".tsx") && f !== "index.tsx")
  : [];
for (const file of moduleFiles) {
  const spec = `./${file.replace(/\.tsx?$/, "")}`;
  if (!barrelText.includes(`"${spec}"`)) {
    failures.push(`ui-primitives/${file} is not re-exported by the entry point (orphaned module)`);
  }
}

// 3. the sheets module keeps exactly its two primitives
const sheetsPath = path.join(DIR, "sheets.tsx");
if (fs.existsSync(sheetsPath)) {
  const sheetsExports = declaredNames(fs.readFileSync(sheetsPath, "utf8"));
  const expected = ["SwipeableSheetContent", "SwipeableSideSheetContent"];
  for (const name of expected) {
    if (!sheetsExports.includes(name)) failures.push(`sheets.tsx no longer exports ${name}`);
  }
  for (const name of sheetsExports) {
    if (!expected.includes(name)) failures.push(`sheets.tsx exports an unexpected name: ${name}`);
  }
}

// 4. a split module owns its primitives
// The move is only done if the entry point stops declaring them itself; a
// leftover local definition would shadow the re-export and drift silently.
const SPLIT_MODULES = {
  "cards.tsx": ["StatTile", "StatTileProps", "OslerCard", "InteractiveCard"],
  "charts.tsx": ["MetricBar", "ChartCard"],
  "controls.tsx": ["SegmentedControl", "SegmentedOption", "SelectableCard", "Pill", "ToolButton"],
  "headings.tsx": ["PageHeader", "SectionHeading", "SectionLabel"],
  "overlays.tsx": ["AnimatedDisclosure", "PackSheetHeader", "PackSheetFooter"],
  "sections.tsx": ["SectionList", "SectionItem"],
  "states.tsx": [
    "FormNotice",
    "ContentUnavailableState",
    "EmptyState",
    "ComingSoonState",
    "LoadingState",
  ],
};
const barrelDeclared = declaredNames(barrelText);
for (const [file, expected] of Object.entries(SPLIT_MODULES)) {
  const modulePath = path.join(DIR, file);
  if (!fs.existsSync(modulePath)) continue;
  const moduleExports = declaredNames(fs.readFileSync(modulePath, "utf8"));
  for (const name of expected) {
    if (!moduleExports.includes(name)) failures.push(`${file} no longer exports ${name}`);
    if (barrelDeclared.includes(name)) {
      failures.push(`${name} is declared in both the entry point and ${file}`);
    }
  }
}

if (failures.length) {
  console.error(`test:primitives-surface FAILED (${failures.length})`);
  for (const f of failures) console.error(" - " + f);
  process.exit(1);
}
console.log(
  `test:primitives-surface ok: ${PUBLIC_NAMES.length} public names, ${moduleFiles.length} submodule(s) re-exported`,
);
