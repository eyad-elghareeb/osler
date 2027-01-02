#!/usr/bin/env node
/**
 * Notes folder tree: `npm run test:notes-folders`.
 *
 * The notes surfaces build a breadcrumb and a children map from the stored
 * folders. Both walks are unbounded on the stored data, and the stored data can
 * be cyclic without the app ever accepting a cyclic move: two devices moving X
 * under Y and Y under X while offline both validate locally, and the sync merge
 * keeps both records. A cycle there used to spin the breadcrumb forever and made
 * every folder in it invisible in the tree.
 *
 * The cyclic cases run in a CHILD PROCESS with a timeout, so a regression fails
 * loudly instead of hanging CI. The timeout is generous on purpose: the child
 * loads the bundled module (markdown/Katex pipeline included), and on a loaded
 * machine that startup alone outlasts a tight wall-clock budget — the check
 * then reports a cycle that never terminated when nothing was spinning. A
 * real regression still fails, just after the longer budget.
 */
const CLAIM = "runs: the notes folder helpers from the bundled shared module, cyclic cases in a timed child process";
import { spawnSync } from "node:child_process";
import { runNpx } from "./lib/npx.mjs";
import path from "node:path";
import { createRequire } from "node:module";

const OUT = "out/.notes-folders.cjs";
runNpx(
  [
    "esbuild",
    "src/components/osler/notes/shared.tsx",
    "--bundle",
    "--platform=node",
    "--format=cjs",
    `--outfile=${OUT}`,
    // The module pulls the markdown/Katex pipeline; fonts and CSS are
    // irrelevant to the pure folder helpers under test.
    "--loader:.css=empty",
    "--loader:.woff=empty",
    "--loader:.woff2=empty",
    "--loader:.ttf=empty",
    "--log-level=error",
  ],
);

const { folderChain, folderIndex, descendantFolderIds, folderPathLabel, folderPathLabels, zipSegment } = createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (cond, label) => {
  if (!cond) failures.push(label);
};

const folder = (id, parentId = null, name = id) => ({ id, parentId, name, createdAt: 0, updatedAt: 0 });
const tree = [folder("a"), folder("b", "a"), folder("c", "b"), folder("x")];

eq(folderChain(tree, "c").map((f) => f.id), ["a", "b", "c"], "the chain is root-first");
eq(folderChain(tree, null).map((f) => f.id), [], "no folder means no chain");
eq(folderChain(tree, "missing").map((f) => f.id), [], "an unknown id has no chain");
eq(folderChain([folder("orphan", "gone")], "orphan").map((f) => f.id), ["orphan"], "a dangling parent ends the walk");

/* Batch labels must match the one-at-a-time label for every folder,
 * including dangling and cyclic trees (the pickers sort by these). */
for (const set of [tree, [folder("orphan", "gone")], [folder("a", "b"), folder("b", "a")]]) {
  const labels = folderPathLabels(set);
  for (const f of set) eq(labels.get(f.id), folderPathLabel(set, f.id), `batch label matches single label for ${f.id}`);
}
eq(folderPathLabels(tree).get("c"), "a / b / c", "the batch label is the root-first path");

const index = folderIndex(tree, []);
eq((index.childFolders.get(null) ?? []).map((f) => f.id), ["a", "x"], "root folders are name-sorted");
eq((index.childFolders.get("a") ?? []).map((f) => f.id), ["b"], "a child is filed under its parent");
eq(index.folderNoteCounts.get("a"), 0, "counts start at zero");

const notes = [
  { id: "n1", folderId: "c", tags: [], title: "", body: "" },
  { id: "n2", folderId: "a", tags: [], title: "", body: "" },
];
const counted = folderIndex(tree, notes);
eq(counted.folderNoteCounts.get("a"), 2, "a folder counts its whole subtree");
eq(counted.folderNoteCounts.get("b"), 1, "a middle folder counts its own subtree");
eq(counted.folderNoteCounts.get("x"), 0, "an unrelated folder counts nothing");

const dangling = folderIndex([folder("a"), folder("orphan", "gone")], []);
eq((dangling.childFolders.get(null) ?? []).map((f) => f.id), ["a", "orphan"], "a dangling-parent folder is surfaced at the root");
eq(dangling.childFolders.get("gone"), undefined, "it is not filed under the missing id");

const cycle = [folder("a", "b"), folder("b", "a")];
eq([...descendantFolderIds(cycle, "a")].sort(), ["b"], "descendants of a cycle member terminate");

const runChild = (body) =>
  spawnSync(process.execPath, ["-e", `const m = require(${JSON.stringify(path.resolve(OUT))});\n${body}`], {
    encoding: "utf8",
    timeout: 30_000,
  });

const chainChild = runChild(`const cycle = [{ id: "a", parentId: "b", name: "a" }, { id: "b", parentId: "a", name: "b" }];
process.stdout.write(JSON.stringify(m.folderChain(cycle, "a").map((f) => f.id)));`);
if (chainChild.signal) failures.push(`the breadcrumb walk never terminated on a cycle (killed by ${chainChild.signal})`);
else if (chainChild.status !== 0) failures.push(`breadcrumb child exited ${chainChild.status}: ${(chainChild.stderr || "").trim()}`);
else ok(JSON.parse(chainChild.stdout).length <= 2, "the breadcrumb stops at the cycle instead of looping");

const indexChild = runChild(`const cycle = [{ id: "a", parentId: "b", name: "a" }, { id: "b", parentId: "a", name: "b" }];
const idx = m.folderIndex(cycle, []);
process.stdout.write(JSON.stringify({
  root: (idx.childFolders.get(null) ?? []).map((f) => f.id),
  aKids: (idx.childFolders.get("a") ?? []).map((f) => f.id),
  bKids: (idx.childFolders.get("b") ?? []).map((f) => f.id),
}));`);
if (indexChild.signal) failures.push(`the folder index never terminated on a cycle (killed by ${indexChild.signal})`);
else if (indexChild.status !== 0) failures.push(`index child exited ${indexChild.status}: ${(indexChild.stderr || "").trim()}`);
else {
  const out = JSON.parse(indexChild.stdout);
  eq(out.root, ["a", "b"], "cycle members are surfaced at the root");
  eq(out.aKids, [], "a cycle member is nobody's child, so the renderer cannot recurse");
  eq(out.bKids, [], "and neither is the other one");
}

// Zip entry segments: dot-only names are path instructions, not names.
eq(zipSegment("..", "folder"), "folder", "dot-dot folder cannot walk out of the zip");
eq(zipSegment(".", "folder"), "folder", "single dot folder falls back");
eq(zipSegment("... ", "folder"), "folder", "trailing dots/spaces fall back");
eq(zipSegment("Anatomy 101", "folder"), "Anatomy-101", "ordinary folder name survives");
eq(zipSegment("a/b\\c", "folder"), "abc", "separators stripped from a segment");

if (failures.length) {
  console.error(`test:notes-folders FAILED (${failures.length})`);
  for (const f of failures) console.error(" - " + f);
  process.exit(1);
}
console.log("test:notes-folders ok: breadcrumb, children map, subtree counts, orphans and cycles");
