#!/usr/bin/env node
/**
 * Exam folder tree: `npm run test:exam-folders`.
 *
 * The exams hub and the admin console both derive their folder tree from a flat
 * list the server hands over, and both walks here are unbounded on that data: a
 * subtree walk that recurses over children, and a path walk that follows parents
 * up. A folder graph that points back at itself (two admins moving X under Y and
 * Y under X, then a merge) makes the first overflow the stack and the second
 * spin forever, and the hub that renders either one dies with it.
 *
 * The cyclic cases run in a CHILD PROCESS with a timeout so a regression fails
 * loudly instead of hanging CI.
 */
import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import { createRequire } from "node:module";

const OUT = "out/.exam-folders.cjs";
execFileSync(
  "npx",
  ["esbuild", "src/lib/osler/exam-folders.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${OUT}`, "--log-level=error"],
  { stdio: "inherit" },
);

const { folderSubtreeIds, folderChildren, folderPath, examsInSubtree, folderExamCounts } =
  createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

const f = (id, parentId = null, name = id) => ({ id, parentId, name, position: 0 });
const tree = [f("a"), f("b", "a"), f("c", "b"), f("x")];

eq(folderSubtreeIds(tree, "a"), ["b", "c", "a"], "a subtree lists descendants then the folder itself");
eq(folderSubtreeIds(tree, "c"), ["c"], "a leaf subtree is just itself");
eq(folderChildren(tree, null).map((x) => x.id), ["a", "x"], "root children");
eq(folderChildren(tree, "a").map((x) => x.id), ["b"], "direct children only");
eq(folderPath(tree, "c").map((x) => x.id), ["a", "b", "c"], "the path is root-first");
eq(folderPath(tree, null), [], "no folder means no path");
eq(folderPath(tree, "missing"), [], "an unknown folder has no path");
eq(folderPath([f("orphan", "gone")], "orphan"), [], "a dangling parent yields no path");

const exams = [
  { id: "e1", folderId: "c" },
  { id: "e2", folderId: "a" },
  { id: "e3", folderId: null },
];
eq(examsInSubtree(exams, tree, "a").map((e) => e.id), ["e1", "e2"], "subtree exams include descendants");
eq(examsInSubtree(exams, tree, "b").map((e) => e.id), ["e1"], "a middle folder sees only its subtree");
eq([...folderExamCounts(exams)], [["c", 1], ["a", 1]], "direct counts skip unfiled exams");

const runChild = (body) =>
  spawnSync(process.execPath, ["-e", `const m = require(${JSON.stringify(path.resolve(OUT))});\n${body}`], {
    encoding: "utf8",
    timeout: 5000,
  });

const cycle = `const cycle = [{ id: "a", parentId: "b", name: "a" }, { id: "b", parentId: "a", name: "b" }];`;

const sub = runChild(`${cycle}\nprocess.stdout.write(JSON.stringify(m.folderSubtreeIds(cycle, "a")));`);
if (sub.signal) failures.push(`the subtree walk never terminated on a cycle (killed by ${sub.signal})`);
else if (sub.status !== 0) failures.push(`subtree child exited ${sub.status}: ${(sub.stderr || "").trim().slice(0, 200)}`);
else eq(JSON.parse(sub.stdout), ["b", "a"], "a cyclic subtree lists each folder once, self last");

const pth = runChild(`${cycle}\nprocess.stdout.write(JSON.stringify(m.folderPath(cycle, "a").map((x) => x.id)));`);
if (pth.signal) failures.push(`the path walk never terminated on a cycle (killed by ${pth.signal})`);
else if (pth.status !== 0) failures.push(`path child exited ${pth.status}: ${(pth.stderr || "").trim().slice(0, 200)}`);
else eq(JSON.parse(pth.stdout), ["b", "a"], "a cyclic path stops at the repeat instead of looping");

if (failures.length) {
  console.error(`test:exam-folders FAILED (${failures.length})`);
  for (const f2 of failures) console.error(" - " + f2);
  process.exit(1);
}
console.log("test:exam-folders ok: subtrees, children, paths, subtree exams, counts and cycles");
