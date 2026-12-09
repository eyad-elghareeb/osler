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
 * Two invariants, both read from source because neither is reachable in jsdom:
 *   1. No file docks at both edges.
 *   2. Where a file docks with a logical class, that class matches the
 *      direction of its `x` entrance offset.
 *
 * Run: npm run test:panel-docks
 */
import fs from "node:fs";
import path from "node:path";

let failures = 0;
const check = (name, condition, detail) => {
  if (condition) {
    console.log(`  ok   ${name}`);
    return;
  }
  failures++;
  console.log(`  FAIL ${name}${detail ? " :: " + detail : ""}`);
};
const read = (file) => fs.readFileSync(file, "utf8");

const walk = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
const sources = walk("src").filter((file) => file.endsWith(".tsx"));

// `x: rtl ? 300 : -300` enters from the inline-start edge; the reverse enters
// from the inline-end edge.
const FROM_START = /x: rtl \? \d+ : -\d+/;
const FROM_END = /x: rtl \? -\d+ : \d+/;

// A panel whose entrance is RTL-aware must not dock on a physical edge:
// `fixed right-0` pins it to the right in both directions, so in RTL it slides
// in from the left and lands on the right. The lab-values and AI-assistant
// docks did exactly that until they were converted to `end-0` + `border-s`.
// An explicit `rtl ? "left-0" : "right-0"` ternary is fine — the choice is
// spelled out there — so this only rejects the unconditional class.
for (const file of sources) {
  const src = read(file);
  if (FROM_END.test(src)) {
    check(
      `${file}: no physical right dock beside an RTL entrance`,
      !src.includes("fixed right-0"),
      "docks at `fixed right-0` while its animation enters from the inline-end edge",
    );
  }
  if (FROM_START.test(src)) {
    check(
      `${file}: no physical left dock beside an RTL entrance`,
      !src.includes("fixed left-0"),
      "docks at `fixed left-0` while its animation enters from the inline-start edge",
    );
  }
}

for (const file of sources) {
  const src = read(file);
  const docksStart = src.includes('"start-0"');
  const docksEnd = src.includes('"end-0"');
  if (docksStart && docksEnd) {
    check(`${file}: docks on one edge only`, false, "has both start-0 and end-0");
  }
  if (FROM_END.test(src) && docksStart) {
    check(
      `${file}: dock matches its inline-end entrance`,
      false,
      "animation enters from the inline-end edge but the panel docks at start-0",
    );
  }
  if (FROM_START.test(src) && docksEnd) {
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
  check(`${name}: slides in from the inline-end edge`, FROM_END.test(src));
  check(
    `${name}: docks at end-0`,
    src.includes('"end-0"') && !src.includes('"start-0"'),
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
