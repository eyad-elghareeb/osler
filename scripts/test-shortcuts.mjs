#!/usr/bin/env node
/**
 * Keyboard shortcuts: `npm run test:shortcuts`.
 *
 * `src/lib/osler/shortcuts.ts` parses a stored binding, decides whether a
 * keystroke matches it, and encodes a captured chord back into a binding. A
 * mismatch between the encoder and the parser is silent: the shortcut simply
 * never fires, and the settings list happily shows the key.
 *
 * That is the bug pinned here. The settings capture input stored `e.key`
 * verbatim, so a binding set to Space, `?` or `+` was written in a shape
 * `parseBinding`/`chordMatches` can never match (a bare space trims away to
 * nothing, `?` normalizes to `/`, `+` splits the chord apart). And
 * `parseBinding` never normalized the key it read, so a binding saved as
 * `esc` or `shift+?` could not match either.
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const OUT = "out/.shortcuts.cjs";
execFileSync(
  "npx",
  ["esbuild", "src/lib/osler/shortcuts.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${OUT}`, "--alias:@=./src", "--log-level=error"],
  { stdio: "inherit" },
);

const S = createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}\n    expected ${b}\n    got      ${a}`);
};
const ok = (cond, label) => {
  if (!cond) failures.push(label);
};

/** A KeyboardEvent stand-in: the matcher only reads these fields. */
const ev = (key, mods = {}) => ({
  key,
  ctrlKey: !!mods.ctrl,
  metaKey: !!mods.meta,
  shiftKey: !!mods.shift,
  altKey: !!mods.alt,
});
const chord = (binding, i = 0) => S.parseBinding(binding)[i];

/* ── parsing ───────────────────────────────────────────────────────── */

eq(S.parseBinding(""), [], "an empty binding parses to nothing");
eq(S.parseBinding("   "), [], "a blank binding parses to nothing");
eq(chord("k"), { mod: false, shift: false, alt: false, key: "k" }, "a bare key parses");
eq(chord("mod+k"), { mod: true, shift: false, alt: false, key: "k" }, "mod is recognised");
eq(chord("mod+shift+n"), { mod: true, shift: true, alt: false, key: "n" }, "mod and shift combine");
eq(chord("alt+shift+x"), { mod: false, shift: true, alt: true, key: "x" }, "alt and shift combine");
eq(chord("MOD+K").key, "k", "parsing is case-insensitive");
eq(chord("shift+/").key, "/", "a slash binding keeps its slash");
eq(chord("mod+=").key, "=", "the equals key parses");
eq(chord("mod+-").key, "-", "the minus key parses");
eq(S.parseBinding("g d").map((c) => c.key), ["g", "d"], "a two-chord sequence parses into two chords");
eq(S.parseBinding("g d").length, 2, "a sequence keeps both chords");

// Keys whose normalized name differs from the raw one must be normalized here
// too: the matcher compares against `normalizeKey(e.key)`, so a chord that
// keeps `esc`, `?`, `del` or a bare space can never match.
eq(chord("esc").key, "escape", "an esc binding normalizes to escape");
eq(chord("del").key, "delete", "a del binding normalizes to delete");
eq(chord("shift+?").key, "/", "a ? binding normalizes to the slash key");
eq(chord("plus").key, "+", "a plus binding normalizes to the plus key");
eq(chord("space").key, "space", "a space binding normalizes to space");
eq(chord("shift+plus"), { mod: false, shift: true, alt: false, key: "+" }, "shift+plus parses as the plus key");

/* ── matching ──────────────────────────────────────────────────────── */

ok(S.chordMatches(ev("k", { ctrl: true }), chord("mod+k")), "mod+k matches Ctrl+K");
ok(!S.chordMatches(ev("k"), chord("mod+k")), "mod+k does not match a bare K");
ok(!S.chordMatches(ev("k", { ctrl: true, shift: true }), chord("mod+k")), "an extra shift stops the match");
ok(!S.chordMatches(ev("k", { ctrl: true, alt: true }), chord("mod+k")), "an extra alt stops the match");
ok(S.chordMatches(ev("n", { ctrl: true, shift: true }), chord("mod+shift+n")), "mod+shift+n matches");
ok(!S.chordMatches(ev("n", { ctrl: true }), chord("mod+shift+n")), "mod+shift+n needs the shift");
ok(S.chordMatches(ev("ArrowRight"), chord("arrowright")), "an arrow key matches its name");
ok(S.chordMatches(ev(" "), chord("space")), "the space key matches the space chord");
ok(S.chordMatches(ev("Escape"), chord("escape")), "the escape key matches the escape chord");
ok(S.chordMatches(ev("?", { shift: true }), chord("shift+/")), "the ? keystroke matches shift+/");
ok(!S.chordMatches(ev("/"), chord("shift+/")), "a bare slash does not match shift+/");
ok(S.chordMatches(ev("?", { shift: true }), chord("shift+?")), "a stored shift+? still matches the ? keystroke");
ok(S.chordMatches(ev("+", { shift: true }), chord("shift+plus")), "a stored shift+plus matches the + keystroke");
ok(S.chordMatches(ev("Delete"), chord("del")), "a stored del binding still matches Delete");
ok(!S.chordMatches(ev(""), chord("k")), "an empty key never matches");
ok(S.chordMatches(ev("K", { ctrl: true }), chord("mod+k")), "the keystroke is case-insensitive");

/* ── capture round trip ────────────────────────────────────────────── */

// What the capture encoder writes must be what the matcher can read.
const captured = (key, mods) => S.captureChord(ev(key, mods));
eq(captured("k", { ctrl: true }), "mod+k", "a captured Ctrl+K is stored as mod+k");
eq(captured("K", { ctrl: true, shift: true }), "mod+shift+k", "a captured chord lists mod, then shift");
eq(captured("ArrowRight"), "arrowright", "a captured arrow is stored by name");
eq(captured(" "), "space", "a captured space is stored as space, not a bare blank");
eq(captured("?", { shift: true }), "shift+/", "a captured ? is stored as shift+/");
eq(captured("Escape"), "escape", "a captured Escape is stored as escape");
eq(captured("+", { shift: true }), "shift+plus", "a captured + is stored as plus, which the parser can split");
eq(captured("Shift"), null, "a modifier press on its own captures nothing");
eq(captured("Control"), null, "a control press on its own captures nothing");
eq(captured("Tab"), null, "a tab press captures nothing");

for (const key of [" ", "?", "+", "-", "=", ",", "[", "]", "\\", "Escape", "Enter", "ArrowUp", "a"]) {
  const mods = key === "?" || key === "+" ? { shift: true } : {};
  const binding = S.captureChord(ev(key, mods));
  const parsed = S.parseBinding(binding);
  ok(parsed.length === 1, `a captured "${binding}" parses back to one chord`);
  ok(parsed.length === 1 && S.chordMatches(ev(key, mods), parsed[0]), `a captured "${binding}" matches the keystroke that produced it`);
}

/* ── every shipped default must be reachable ───────────────────────── */

eq(S.SHORTCUT_ACTIONS.length, new Set(S.SHORTCUT_ACTIONS.map((a) => a.id)).size, "action ids are unique");
for (const a of S.SHORTCUT_ACTIONS) {
  const chords = S.parseBinding(a.defaultBinding);
  ok(chords.length > 0, `${a.id}: the default binding "${a.defaultBinding}" parses`);
  for (const c of chords) {
    const event = ev(c.key, { ctrl: c.mod, shift: c.shift, alt: c.alt });
    ok(S.chordMatches(event, c), `${a.id}: "${a.defaultBinding}" matches its own keystroke (the key must be in normalized form)`);
    eq(S.parseBinding(S.captureChord(event)).length, 1, `${a.id}: "${a.defaultBinding}" survives a capture round trip`);
  }
}

/* ── describing ────────────────────────────────────────────────────── */

eq(S.describeBinding(""), "Disabled", "an empty binding reads as Disabled");
eq(S.describeBinding("mod+k"), "Ctrl+K", "a mod chord describes as Ctrl on this platform");
eq(S.describeBinding("mod+shift+n"), "Ctrl+Shift+N", "modifiers describe in order");
eq(S.describeBinding("g d"), "G then D", "a sequence describes as a sequence");
eq(S.describeBinding("shift+/"), "Shift+/", "a slash chord describes with its slash");
eq(S.describeBinding("arrowright"), "Ctrl+→".replace("Ctrl+", ""), "an arrow describes as its glyph");
eq(S.describeBinding("escape"), "Esc", "escape describes as Esc");
eq(S.describeBinding("space"), "Space", "space describes as Space");

/* ── conflicts ─────────────────────────────────────────────────────── */

const bindings = S.defaultBindings();
eq(bindings["global.search"], "mod+k", "the defaults carry every action");
eq(S.findConflicts(bindings, "global.theme", "mod+k"), ["global.search", "admin.palette"], "re-using a global chord reports both global and same-scope clashes");
eq(S.findConflicts(bindings, "global.theme", "mod+j"), [], "re-using an action's own chord is not a conflict");
eq(S.findConflicts(bindings, "global.theme", ""), [], "clearing a binding conflicts with nothing");
eq(S.findConflicts(bindings, "qbank.flag", "r"), ["qbank.retry"], "a same-scope clash is reported");
eq(S.findConflicts(bindings, "qbank.flag", "mod+shift+?"), [], "a chord nothing else uses is free");
eq(S.findConflicts(bindings, "qbank.flag", "esc"), ["qbank.goHome"], "a normalized chord conflicts inside its own scope (escape is also bound in flashcard/reader/videos, which do not clash)");

/* ── result ────────────────────────────────────────────────────────── */

if (failures.length) {
  console.error(`\nshortcuts: ${failures.length} failure(s)\n`);
  for (const f of failures) console.error(`  ✗ ${f}`);
  process.exit(1);
}
console.log("shortcuts: all assertions passed");
