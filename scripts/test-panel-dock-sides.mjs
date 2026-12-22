#!/usr/bin/env node
/**
 * A docked panel must sit on the side its entrance animation comes from.
 *
 * The RTL conversion in 74ec1ef turned `rtl ? "left-0" : "right-0"` into
 * `"start-0"`. That ternary means the inline-END edge (left in RTL, right in
 * LTR), so its logical class is `end-0`. With `start-0` the quiz and flashcard
 * settings panels docked on the opposite side from the animation that slides
 * them in, so in the English UI they opened on the left. The same commit
 * inverted two more: the library sidebar (docked at `end-0` while its
 * animation enters from the inline-start edge) and the tab-bar settings badge.
 *
 * One invariant, read from source because it is not reachable in jsdom:
 * where a file declares a dock edge and an `x` entrance offset, the edge
 * matches the direction the entrance comes from. A conditional pair
 * (`rtl ? "start-0" : "end-0"`) is one choice between the edges, not a
 * panel on each of them, and a variant-prefixed token (`rtl:start-0`) is
 * conditional by construction; neither counts as an unconditional dock.
 * The first version of this check was `src.includes('"start-0"')` plus a
 * per-file "not both edges" rule, which went red on exactly that
 * legitimate variant list, stayed green on a token that survived only in
 * a comment, and would have gone red on a file holding two docks on
 * opposite edges — which is not a defect. Comments are blanked before
 * anything is matched, and the classifier is exercised on fixtures below
 * so the wrong-reason failures cannot come back quietly.
 *
 * A dock declaration is an exact `"start-0"` / `"end-0"` literal in a class
 * list (the house pattern for the two settings panels and the library
 * sidebar) or a class string carrying `fixed` and exactly one edge (the
 * assistant, lab-values and notes docks). An `absolute start-0 end-0`
 * stretch bar is neither, and is not a dock.
 *
 * What this still cannot see: a dock token in a dead branch, and which
 * entrance belongs to which dock in a file that declares both directions.
 * Source text cannot tell live code from unreachable code, and this check
 * does not claim to.
 *
 * Run: npm run test:panel-docks
 */
const CLAIM = "source: the dock class tokens and entrance offsets declared in src tsx files, comments blanked, a conditional edge pair read as one choice";
import fs from "node:fs";
import path from "node:path";
import { stripComments } from "./lib/code-text.mjs";

let failures = 0;
const check = (name, condition, detail) => {
  if (condition) {
    console.log(`  ok   ${name}`);
    return;
  }
  failures++;
  console.log(`  FAIL ${name}${detail ? " :: " + detail : ""}`);
};
const read = (file) => stripComments(fs.readFileSync(file, "utf8"), file);

const walk = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
const sources = walk("src").filter((file) => file.endsWith(".tsx"));

/**
 * The unconditional logical dock edges a source declares: a set holding
 * "start-0", "end-0", both, or neither.
 *
 * A ternary whose two arms name opposite edges is removed first — it is a
 * single conditional choice, so whichever arm runs, the panel docks on one
 * edge. A token behind a variant prefix (`rtl:start-0`, `sm:end-0`) is
 * likewise conditional and is not matched: the lookbehind rejects a token
 * preceded by `:` (a variant), `-` (the `-start-0.5` badge offset, a
 * different class), or a word character (a longer class name).
 */
function dockEdges(src) {
  const unconditional = src.replace(
    /\?\s*(["'`])[^"'`]*?(?<![\w:-])(start-0|end-0)(?![\w.-])[^"'`]*?\1\s*:\s*(["'`])[^"'`]*?(?<![\w:-])(start-0|end-0)(?![\w.-])[^"'`]*?\3/g,
    (pair, _q1, first, _q2, second) => (first === second ? pair : " "),
  );
  const edges = new Set();
  for (const m of unconditional.matchAll(/(["'`])(start-0|end-0)\1/g)) edges.add(m[2]);
  for (const m of unconditional.matchAll(/(["'`])([^"'`]*?)\1/g)) {
    const classes = m[2];
    if (!/\bfixed\b/.test(classes)) continue;
    const inString = [...classes.matchAll(/(?<![\w:-])(start-0|end-0)(?![\w.-])/g)].map((t) => t[1]);
    if (new Set(inString).size === 1) edges.add(inString[0]);
  }
  return edges;
}

/**
 * The entrance directions a source declares. `x: rtl ? 300 : -300` enters
 * from the inline-start edge (positive x in RTL is toward the left, where
 * inline-start sits); the reverse enters from the inline-end edge. The
 * identifier may be any name carrying "rtl" (`isRtl`, `rtlLayout`), not
 * only the literal `rtl` the first version matched.
 */
function entrances(src) {
  const found = new Set();
  for (const m of src.matchAll(/\bx:\s*[\w$]*rtl[\w$]*\s*\?\s*(-?\d+)\s*:\s*(-?\d+)/gi)) {
    const [rtlX, ltrX] = [Number(m[1]), Number(m[2])];
    if (rtlX > 0 && ltrX < 0) found.add("start");
    if (rtlX < 0 && ltrX > 0) found.add("end");
  }
  return found;
}

// The classifier, on fixtures: each of these is a shape the old
// `includes('"start-0"')` assertion judged wrongly or could not see.
const fixtures = [
  ["a conditional edge pair is one choice, not both edges",
    dockEdges('cn(rtl ? "start-0" : "end-0")').size === 0],
  ["a conditional pair inside longer class strings is one choice",
    dockEdges('cn(open ? "fixed start-0 border-e" : "fixed end-0 border-s")').size === 0],
  ["both edges unconditional is both edges",
    dockEdges('cn("start-0", "end-0")').size === 2],
  ["a variant-prefixed token is conditional, not a dock",
    dockEdges('cn("fixed rtl:start-0 ltr:end-0")').size === 0],
  ["a fixed dock in a template string is still a dock",
    dockEdges("className={`fixed end-0 top-0`}").has("end-0")],
  ["an absolute stretch bar is not a dock",
    dockEdges('className="absolute top-0 start-0 end-0 h-0.5"').size === 0],
  ["an absolute rail is not a dock",
    dockEdges('className="absolute inset-y-0 start-0 w-9"').size === 0],
  ["the badge offset is not a dock edge",
    dockEdges('cn("-start-0.5")').size === 0],
  ["an entrance under an isRtl name is read",
    entrances("initial={{ x: isRtl ? -300 : 300 }}").has("end")],
];
for (const [name, ok] of fixtures) check(`classifier: ${name}`, ok);
check(
  "classifier: a dock token in a comment is not a dock",
  dockEdges(stripComments('// was "start-0", now:\ncn("end-0")')).size === 1,
);

// A panel whose entrance is RTL-aware must not dock on a physical edge:
// `fixed right-0` pins it to the right in both directions, so in RTL it slides
// in from the left and lands on the right. The lab-values and AI-assistant
// docks did exactly that until they were converted to `end-0` + `border-s`.
// An explicit `rtl ? "left-0" : "right-0"` ternary is fine — the choice is
// spelled out there — so this only rejects the unconditional class.
for (const file of sources) {
  const raw = fs.readFileSync(file, "utf8");
  // Only a file naming an edge can dock or mis-dock; blanking comments with
  // the TypeScript parser is the expensive step, so it runs on those alone.
  if (!/(?:start|end|left|right)-0/.test(raw)) continue;
  const src = stripComments(raw, file);
  const enters = entrances(src);
  const edges = dockEdges(src);
  if (enters.has("end")) {
    check(
      `${file}: no physical right dock beside an RTL entrance`,
      !/\bfixed\s+right-0\b/.test(src),
      "docks at `fixed right-0` while its animation enters from the inline-end edge",
    );
  }
  if (enters.has("start")) {
    check(
      `${file}: no physical left dock beside an RTL entrance`,
      !/\bfixed\s+left-0\b/.test(src),
      "docks at `fixed left-0` while its animation enters from the inline-start edge",
    );
  }
  // A file with entrances from both edges may hold two docks, each matching
  // its own entrance; file-level text cannot pair them up, so the mismatch
  // check only runs where the pairing is unambiguous.
  if (enters.size === 1 && enters.has("end") && edges.has("start-0")) {
    check(
      `${file}: dock matches its inline-end entrance`,
      false,
      "animation enters from the inline-end edge but the panel docks at start-0",
    );
  }
  if (enters.size === 1 && enters.has("start") && edges.has("end-0")) {
    check(
      `${file}: dock matches its inline-start entrance`,
      false,
      "animation enters from the inline-start edge but the panel docks at end-0",
    );
  }
}

// The two settings panels, named so a failure says which panel is on the wrong side.
for (const file of [
  "src/components/osler/quiz-settings-panel.tsx",
  "src/components/osler/flashcard-settings-panel.tsx",
]) {
  const name = path.basename(file);
  const src = read(file);
  const edges = dockEdges(src);
  check(`${name}: entrance offset is from the inline-end edge`, entrances(src).has("end"));
  check(
    `${name}: docks at end-0`,
    edges.has("end-0") && !edges.has("start-0"),
    "expected end-0 and no start-0",
  );
  check(
    `${name}: inner border is logical`,
    src.includes("border-s") && !src.includes("border-l border-border"),
    "a physical border-l faces the outside once the panel docks at end-0",
  );
}

// The settings badge in the tab bar sits in the icon's inline-end corner.
const tabBar = read("src/components/osler/mobile-tab-bar.tsx");
check(
  "mobile-tab-bar: settings badge sits at the inline-end corner",
  tabBar.includes('"-end-0.5"') && !tabBar.includes('"-start-0.5"'),
  "expected -end-0.5 and no -start-0.5",
);

console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
