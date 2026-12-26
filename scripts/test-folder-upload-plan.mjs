#!/usr/bin/env node
/** Folder-upload preview plan: duplicate decisions must be explicit.
 * CLAIM: runs: the upload-plan helpers from
 * src/components/osler/admin/content-studio/upload-plan.ts, bundled and
 * executed on the path/duplicate cases below. */
const CLAIM = "runs: the upload-plan helpers from src/components/osler/admin/content-studio/upload-plan.ts, bundled and executed on the path/duplicate cases below";
void CLAIM;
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
const { normalizeUploadPath, normalizeUploadSubpath, initialUploadPath, resolveUploadPlan, uploadPlanReady, buildUploadTree } =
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
eq(normalizeUploadPath("./cardiology"), null, "dot segment refused");
eq(normalizeUploadPath(".env"), null, "hidden segment refused");
eq(normalizeUploadPath("__drafts__/x.json"), null, "drafts overlay refused");
eq(normalizeUploadPath("heart\u202ejson"), null, "bidi spoof refused");
eq(normalizeUploadSubpath(""), "", "empty subpath is category root");
eq(normalizeUploadSubpath(" cardio//sub "), "cardio/sub", "subpath normalized once");
eq(initialUploadPath("cardiology/heart.json", "qbank/cardiology"), "heart.json", "destination tail folded at queue creation");
eq(initialUploadPath("heart.json", "qbank/cardiology"), "heart.json", "plain file unchanged");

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

plan = resolveUploadPlan(
  [entry("a", "x.json"), entry("b", "x.json", { decision: "replace" })],
  { staged: new Set(), published: new Set(["x.json"]) },
);
eq(plan[1].duplicate, "queue-published", "queue duplicate keeps published fact");
eq(plan.map((x) => [x.save, x.blocked]), [[false, null], [true, null]], "replace clears earlier block");

plan = resolveUploadPlan(
  [entry("a", "x.json", { include: false }), entry("b", "x.json")],
  none,
);
eq(plan[1].duplicate, null, "excluded row does not create queue duplicate");
eq(plan[1].save, true, "second row saves after excluded first");

plan = resolveUploadPlan(
  [entry("a", "x.json"), entry("b", "x.json", { decision: "replace" }), entry("c", "x.json", { decision: "replace" })],
  none,
);
eq(plan.map((x) => x.save), [false, false, true], "last replace wins");

plan = resolveUploadPlan([entry("a", "x.json", { decision: "skip" })], none);
eq([plan[0].duplicate, plan[0].save], [null, true], "stale skip ignored when no duplicate");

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

// Replace must not disable an earlier keep-both row: its final path differs.
{
  const rows = resolveUploadPlan([
    { id: "a", path: "x.json", include: true },
    { id: "b", path: "x.json", include: true, decision: "keep-both" },
    { id: "c", path: "x.json", include: true, decision: "replace" },
  ], { staged: new Set(), published: new Set() });
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  if (byId.a.save) throw new Error("replace should disable the plain earlier row");
  if (!byId.b.save || byId.b.finalPath !== "x (2).json") throw new Error("keep-both row must survive a later replace");
  if (!byId.c.save) throw new Error("replace keeper must save");
}

// Queue-internal file/folder collision is blocked.
{
  const rows = resolveUploadPlan([
    { id: "a", path: "cardio", include: true },
    { id: "b", path: "cardio/heart.json", include: true },
  ], { staged: new Set(), published: new Set() });
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  if (!byId.a.save) throw new Error("first row should save");
  if (byId.b.save || byId.b.blocked !== "final-path-collision") throw new Error("descendant of a queued file must be blocked");
}
