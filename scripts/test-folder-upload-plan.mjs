#!/usr/bin/env node
/** Folder-upload preview plan: duplicate decisions must be explicit. */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx([
  "esbuild",
  "src/components/osler/admin/content-studio/upload-plan.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  "--outfile=out/.folder-upload-plan.cjs",
  "--log-level=error",
]);

const requireBundle = createRequire(import.meta.url);
const { normalizeUploadPath, resolveUploadPlan, uploadPlanReady, buildUploadTree } =
  requireBundle("../out/.folder-upload-plan.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const entry = (id, path, extra = {}) => ({ id, path, include: true, ...extra });
const none = { staged: new Set(), published: new Set() };

eq(normalizeUploadPath("/cardio//heart.json/"), "cardio/heart.json", "path normalized");
eq(normalizeUploadPath("../secret.json"), null, "traversal refused");
eq(normalizeUploadPath("cardio\\heart.json"), null, "backslash refused");
eq(normalizeUploadPath("cardio/"), "cardio", "trailing slash trimmed");

let plan = resolveUploadPlan(
  [entry("a", "cardio/heart.json"), entry("b", "cardio/lung.json")],
  none,
);
eq(plan.map((x) => x.save), [true, true], "fresh folder saves");
eq(uploadPlanReady(plan), true, "fresh folder ready");

plan = resolveUploadPlan(
  [entry("a", "cardio/heart.json")],
  { staged: new Set(["cardio/heart.json"]), published: new Set() },
);
eq(plan[0].duplicate, "staged", "staged duplicate classified");
eq(plan[0].blocked, "duplicate-undecided", "duplicate blocks until answered");
eq(uploadPlanReady(plan), false, "undecided duplicate not ready");

plan = resolveUploadPlan(
  [entry("a", "cardio/heart.json", { decision: "keep-both" })],
  { staged: new Set(), published: new Set(["cardio/heart.json", "cardio/heart (2).json"]) },
);
eq(plan[0].finalPath, "cardio/heart (3).json", "keep both finds next free name");

plan = resolveUploadPlan(
  [entry("a", "x.json"), entry("b", "x.json", { decision: "replace" })],
  none,
);
eq(plan.map((x) => x.save), [false, true], "queue replace keeps later file only");

plan = resolveUploadPlan(
  [entry("a", "x.json"), entry("b", "x.json", { decision: "skip" })],
  none,
);
eq(plan.map((x) => x.save), [true, false], "queue skip keeps earlier file");

plan = resolveUploadPlan(
  [entry("a", "x.json", { decision: "keep-both" }), entry("b", "x (2).json")],
  { staged: new Set(["x.json"]), published: new Set() },
);
eq(plan.map((x) => x.finalPath), ["x (3).json", "x (2).json"], "keep both avoids queued names");

plan = resolveUploadPlan([entry("a", "../x.json")], none);
eq(plan[0].blocked, "invalid-path", "invalid editable path blocks");

const tree = buildUploadTree(resolveUploadPlan([
  entry("a", "cardio/images/heart.png"),
  entry("b", "cardio/heart.json"),
  entry("c", "lung.json"),
], none));
eq(tree.folders.map((x) => x.name), ["cardio"], "tree root folders");
eq(tree.folders[0].folders.map((x) => x.name), ["images"], "tree nested folders");
eq(tree.entryIds, ["c"], "tree root files");

if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log("folder upload plan: ok");
