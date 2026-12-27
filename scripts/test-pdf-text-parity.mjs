#!/usr/bin/env node
/**
 * The two PDF text layers agree on their limits: `npm run test:pdf-text-parity`.
 *
 * The browser import (`pdf-import/pdf-text.ts`) and the worker's MCP path
 * (`cloudflare/worker/src/mcp/pdf-text.ts`) hand the same `pages` array to the
 * same parsers, and their docstrings promise the two cannot drift. The file and
 * page caps are part of that promise, and a drift is silent: the studio accepts
 * a PDF the MCP tool refuses, or imports 120 pages where the tool imports 400,
 * and the two drafts for the same file stop matching.
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { runNpx } from "./lib/npx.mjs";

runNpx([
  "esbuild", "src/lib/osler/pdf-import/pdf-text.ts", "--bundle", "--platform=node", "--format=cjs",
  "--outfile=out/.pdf-text-client.cjs", "--log-level=error",
]);

const requireBundle = createRequire(import.meta.url);
const { DEFAULT_MAX_PAGES } = requireBundle("../out/.pdf-text-client.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (value, label) => { if (!value) failures.push(`${label}: expected truthy, got ${JSON.stringify(value)}`); };

const CLIENT = readFileSync("src/lib/osler/pdf-import/pdf-text.ts", "utf-8");
const WORKER = readFileSync("cloudflare/worker/src/mcp/pdf-text.ts", "utf-8");
const TOOLS = readFileSync("cloudflare/worker/src/mcp/tools.ts", "utf-8");

const numericLiteral = (source, pattern, label) => {
  const match = source.match(pattern);
  if (!match) { failures.push(`${label}: pattern not found`); return null; }
  return Number(match[1].replace(/_/g, ""));
};

// --- the file cap ----------------------------------------------------------
const clientBytes = numericLiteral(CLIENT, /const MAX_BYTES = ([\d_]+);/, "the client byte cap");
const workerBytes = numericLiteral(WORKER, /const MAX_PDF_BYTES = ([\d_]+);/, "the worker byte cap");
ok(clientBytes > 0 && workerBytes > 0, "both sides declare a byte cap");
eq(clientBytes, workerBytes, "the browser and the MCP path accept the same maximum file size");

// --- the page cap ----------------------------------------------------------
eq(DEFAULT_MAX_PAGES, 120, "the browser defaults to 120 pages");
const mcpDefault = numericLiteral(TOOLS, /parseWindowArg\("maxPages", args\?\.maxPages, 1, \d+, (\d+)\)/, "the MCP page default");
eq(mcpDefault, DEFAULT_MAX_PAGES, "and the MCP tools default to the same page count");
const mcpCeiling = numericLiteral(TOOLS, /parseWindowArg\("maxPages", args\?\.maxPages, 1, (\d+), \d+\)/, "the MCP page ceiling");
ok(mcpCeiling >= mcpDefault, "the MCP ceiling is not below its default");

// Both paths must report the same three fields, because the parsers and the
// review screen read the same shape.
for (const field of ["pageCount", "pages", "truncated"]) {
  ok(WORKER.includes(`${field}:`), `the worker result carries ${field}`);
  ok(CLIENT.includes(`${field}`), `the client result carries ${field}`);
}

if (failures.length) {
  console.error(`test:pdf-text-parity - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:pdf-text-parity - ok");
