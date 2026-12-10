#!/usr/bin/env node
/**
 * Note-folder cycle guard: `npm run test:folder-tree`.
 *
 * `folderContains` walks a folder's parent chain to refuse a move that would
 * cycle the tree. The move path cannot create a cycle, but sync can: two devices
 * moving X under Y and Y under X while offline both validate locally, and the
 * merge keeps both records. Walking that tree with no memory spins forever and
 * freezes the tab.
 *
 * The cyclic case runs in a CHILD PROCESS with a timeout on purpose. A red proof
 * for an infinite loop has to fail, not hang, or a regression turns CI into a
 * six-minute timeout with no message.
 */
import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import { createRequire } from "node:module";

const OUT = "out/.folder-tree.cjs";
execFileSync(
  "npx",
  ["esbuild", "src/lib/osler/folder-tree.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${OUT}`, "--log-level=error"],
  { stdio: "inherit" },
);

const { folderContains } = createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

const tree = [
  { id: "a", parentId: null },
  { id: "b", parentId: "a" },
  { id: "c", parentId: "b" },
  { id: "x", parentId: null },
];

eq(folderContains(tree, "c", "a"), true, "a grandparent is an ancestor");
eq(folderContains(tree, "b", "a"), true, "a direct parent is an ancestor");
eq(folderContains(tree, "a", "a"), true, "a folder contains itself");
eq(folderContains(tree, "a", "c"), false, "a child is not an ancestor of its parent");
eq(folderContains(tree, "c", "x"), false, "an unrelated folder is not an ancestor");
eq(folderContains(tree, "x", "a"), false, "a root folder has no ancestors");
eq(folderContains([], "a", "a"), true, "an id always contains itself, even with no records");
eq(folderContains([{ id: "orphan", parentId: "missing" }], "orphan", "a"), false, "a dangling parent ends the walk");

const runChild = (body) =>
  spawnSync(process.execPath, ["-e", `const { folderContains } = require(${JSON.stringify(path.resolve(OUT))});\n${body}`], {
    encoding: "utf8",
    timeout: 5000,
  });

/* a -> b -> a is what a two-device merge produces; asking about an ancestor
 * outside the cycle must terminate. */
const child = runChild(`const cycle = [{ id: "a", parentId: "b" }, { id: "b", parentId: "a" }];
process.stdout.write(String(folderContains(cycle, "a", "z")));`);
if (child.signal) {
  failures.push(`a cyclic folder tree never terminated (child killed by ${child.signal})`);
} else if (child.status !== 0) {
  failures.push(`the cyclic case exited ${child.status}: ${(child.stderr || "").trim()}`);
} else {
  eq(child.stdout, "false", "an ancestor outside the cycle is not reported as one");
}

const reachable = runChild(`const cycle = [{ id: "a", parentId: "b" }, { id: "b", parentId: "a" }];
process.stdout.write(String(folderContains(cycle, "a", "b")));`);
if (reachable.signal) failures.push(`the reachable-ancestor case never terminated (${reachable.signal})`);
else eq(reachable.stdout, "true", "an ancestor inside the cycle is still found");

if (failures.length) {
  console.error(`test:folder-tree FAILED (${failures.length})`);
  for (const f of failures) console.error(" - " + f);
  process.exit(1);
}
console.log("test:folder-tree ok: ancestry, self, dangling parents and a cyclic tree terminating");
