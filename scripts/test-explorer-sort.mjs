#!/usr/bin/env node
/**
 * Content Studio explorer sort guard: `npm run test:explorer-sort` (#1201).
 *
 * The list columns sort the current folder with folders grouped first in
 * both directions, missing values last in both directions, and a third
 * header press returning to the authored order. Those are ordering
 * claims a source match cannot prove, so the pure module is bundled and
 * exercised directly.
 */
const CLAIM =
  "runs: the bundled explorer-sort module over fixture nodes - folders-first and missing-last ordering in both directions, the authored-order cycle, and persistence parse/serialize";
import { runNpx } from "./lib/npx.mjs";
import { createRequire } from "node:module";

const OUT = "out/.explorer-sort.cjs";
runNpx([
  "esbuild",
  "src/components/osler/admin/content-studio/explorer-sort.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  `--outfile=${OUT}`,
  "--log-level=error",
]);

const { nextExplorerSort, parseExplorerSort, serializeExplorerSort, sortExplorerItems } =
  createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ids = (nodes) => nodes.map((n) => n.id);

const items = [
  { id: "file-big", name: "Beta 10", kind: "file", size: 900, ext: "json",
    cloudObject: { status: "published", content_type: "quiz", updated_at: 300 } },
  { id: "folder-b", name: "Zeta", kind: "folder" },
  { id: "file-loose", name: "Alpha", kind: "file", size: 100, ext: "md" },
  { id: "folder-a", name: "Alpha folder", kind: "folder" },
  { id: "file-mid", name: "Beta 2", kind: "file", size: 500, ext: "json",
    cloudObject: { status: "draft", content_type: "library", updated_at: 100 } },
];

eq(ids(sortExplorerItems(items, null, "en")), ids(items), "authored order untouched");
eq(
  ids(sortExplorerItems(items, { key: "name", direction: "asc" }, "en")),
  ["folder-a", "folder-b", "file-loose", "file-mid", "file-big"],
  "name asc: folders first, numeric-aware (Beta 2 before Beta 10)",
);
eq(
  ids(sortExplorerItems(items, { key: "name", direction: "desc" }, "en")),
  ["folder-b", "folder-a", "file-big", "file-mid", "file-loose"],
  "name desc: folders still first",
);
eq(
  ids(sortExplorerItems(items, { key: "size", direction: "desc" }, "en")),
  ["folder-b", "folder-a", "file-big", "file-mid", "file-loose"],
  "size desc: heavy pack first, folders keep authored order",
);
eq(
  ids(sortExplorerItems(items, { key: "status", direction: "asc" }, "en")),
  ["folder-b", "folder-a", "file-mid", "file-big", "file-loose"],
  "status asc: draft before published, no-status loose file last",
);
eq(
  ids(sortExplorerItems(items, { key: "status", direction: "desc" }, "en")),
  ["folder-b", "folder-a", "file-big", "file-mid", "file-loose"],
  "status desc: missing still last, not first",
);
eq(
  ids(sortExplorerItems(items, { key: "updated", direction: "desc" }, "en")),
  ["folder-b", "folder-a", "file-big", "file-mid", "file-loose"],
  "updated desc: newest first, unknown last",
);
eq(
  ids(sortExplorerItems(items, { key: "type", direction: "asc" }, "en")),
  ["folder-b", "folder-a", "file-mid", "file-loose", "file-big"],
  "type asc: library, md, quiz",
);

eq(nextExplorerSort(null, "size"), { key: "size", direction: "asc" }, "first press asc");
eq(
  nextExplorerSort({ key: "size", direction: "asc" }, "size"),
  { key: "size", direction: "desc" },
  "second press desc",
);
eq(nextExplorerSort({ key: "size", direction: "desc" }, "size"), null, "third press authored");
eq(
  nextExplorerSort({ key: "size", direction: "desc" }, "name"),
  { key: "name", direction: "asc" },
  "new column starts asc",
);
eq(parseExplorerSort("size:desc"), { key: "size", direction: "desc" }, "parse persisted");
eq(parseExplorerSort("bogus:desc"), null, "parse rejects unknown key");
eq(parseExplorerSort("size:sideways"), null, "parse rejects unknown direction");
eq(parseExplorerSort(null), null, "parse empty");
eq(serializeExplorerSort({ key: "name", direction: "asc" }), "name:asc", "serialize");
eq(serializeExplorerSort(null), "", "serialize authored");

if (failures.length > 0) {
  console.error("explorer sort guard FAILED:");
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("explorer sort guard: folders-first, missing-last, authored cycle — ok");
