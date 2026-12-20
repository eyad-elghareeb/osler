#!/usr/bin/env node
/**
 * No admin API method is defined twice, and no group is left unspread -
 * `npm run test:admin-api-methods`.
 *
 * The API object is composed from group modules with object spread, and a
 * duplicate key there is silent by construction: the later spread wins, the
 * earlier definition disappears, and neither tsc nor eslint says a word. The
 * other direction is just as quiet - a group module that is never spread keeps
 * its methods compiled and exported while `adminApi` no longer has them, and
 * the only symptom is a call site that fails at runtime.
 *
 * So: every method name appears exactly once across the base object and the
 * groups, and every group's object is spread into `adminApi`.
 */
import { readFileSync, readdirSync } from "node:fs";

const BASE = "src/components/osler/admin/admin-api.ts";
const GROUPS_DIR = "src/components/osler/admin/admin-api";

const base = readFileSync(BASE, "utf8");
const failures = [];

/**
 * Method keys of the object literal that starts at `marker`.
 *
 * Scoped to the object body on purpose: the same file holds interfaces whose
 * members are also two-space `name:` lines, and counting those would report
 * every capability as a duplicate method.
 */
function methods(source, marker) {
  const at = source.indexOf(marker);
  if (at === -1) return [];
  let depth = 0;
  let end = source.length;
  for (let i = source.indexOf("{", at); i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) { end = i; break; }
  }
  return [...source.slice(at, end).matchAll(/^ {2}([A-Za-z_][A-Za-z0-9_]*)\s*:/gm)].map((m) => m[1]);
}

const groups = readdirSync(GROUPS_DIR)
  .filter((f) => f.endsWith(".ts") && f !== "transport.ts" && f !== "cohort.ts")
  .map((file) => {
    const source = readFileSync(`${GROUPS_DIR}/${file}`, "utf8");
    const exported = /export const (\w+Api)\s*=/.exec(source)?.[1] ?? null;
    return { file, source, exported, methods: exported ? methods(source, `export const ${exported} = {`) : [] };
  });

/* ── Every group is spread into the composed object ───────────────────────── */
for (const group of groups) {
  if (!group.exported) {
    failures.push(`${group.file} exports no \`...Api\` object; this guard cannot see it`);
    continue;
  }
  if (!new RegExp(`\\.\\.\\.${group.exported}\\b`).test(base)) {
    failures.push(`${group.exported} (${group.file}) is never spread into adminApi: its methods would stop being exported`);
  }
}

/* ── No name is defined twice, in any direction ───────────────────────────── */
const seen = new Map();
for (const name of methods(base, "export const adminApi = {")) seen.set(name, BASE);
for (const group of groups) {
  for (const name of group.methods) {
    if (seen.has(name)) {
      failures.push(`${name} is defined in both ${seen.get(name)} and ${group.file}; the spread silently picks one`);
    } else {
      seen.set(name, group.file);
    }
  }
}

if (failures.length) {
  console.error("test:admin-api-methods — the API composition drifted:");
  for (const failure of failures) console.error(`  · ${failure}`);
  process.exit(1);
}
console.log(`test:admin-api-methods — ${seen.size} methods, each defined once across ${groups.length + 1} modules, every group spread`);
