#!/usr/bin/env node
/**
 * Generate the upload limits for the client, from the Worker's own numbers.
 *
 * The Worker owns them (cloudflare/worker/src/upload-multipart.ts) because it
 * is the side that refuses: it enforces the assembled ceiling at `complete`
 * time and per part as they arrive. The client cannot import a Worker module,
 * so it read the numbers as its own literals - and the copy had drifted: it
 * knew the part size but not the assembled ceiling, so a file over the ceiling
 * uploaded every part and was refused at the last second, after the wait.
 *
 *   npm run gen:upload-limits     rewrite the generated file
 *   npm run audit:upload-limits   fail if it has drifted (also run by prebuild)
 *
 * Only the numbers are generated. The planning that uses them is hand-written
 * in src/lib/osler/upload-limits.ts, because the client asks a different
 * question of them: "which path, how many parts" rather than "may this land".
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]$/, "");

export const SOURCE = join(root, "cloudflare/worker/src/upload-multipart.ts");
export const TS_OUT = join(root, "src/lib/osler/upload-limits.generated.ts");

/** The numbers the client has to agree with, and the name each is exported as. */
export const LIMITS = [
  "MAX_UPLOAD_BYTES",
  "MULTIPART_MIN_PART_BYTES",
  "MULTIPART_MAX_PART_BYTES",
  "MULTIPART_DEFAULT_PART_BYTES",
  "MULTIPART_MAX_PARTS",
  "MAX_INFLIGHT_UPLOADS",
];

/** Pull `export const NAME = <integer expression>;` out of the Worker source. */
export function valueFrom(source, name) {
  const match = source.match(new RegExp(`export const ${name}\\s*=\\s*([0-9_\\s*]+);`));
  if (!match) throw new Error(`${name} is not declared as a plain integer constant in the Worker source`);
  const expression = match[1].trim();
  const value = Number(expression.replace(/_/g, "").split("*").map((part) => Number(part.trim())).reduce((a, b) => a * b, 1));
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} did not evaluate to a positive number`);
  return { expression, value };
}

export function render() {
  const source = readFileSync(SOURCE, "utf8");
  const rows = LIMITS.map((name) => ({ name, ...valueFrom(source, name) }));
  const body = rows
    .map(({ name, expression, value }) => `/** ${value.toLocaleString("en-US")} bytes. */\nexport const ${name} = ${expression.replace(/\s+/g, " ")};`)
    .join("\n\n");
  return `// GENERATED FILE — do not edit by hand.
//
// Source of truth: cloudflare/worker/src/upload-multipart.ts, the side that
// actually refuses an upload. Regenerate with \`npm run gen:upload-limits\`;
// \`npm run audit:upload-limits\` fails when this file and the Worker disagree.
//
// Data only. The planning that reads it is hand-written in upload-limits.ts.

${body}
`;
}

if (process.argv[1] && process.argv[1].endsWith("gen-upload-limits.mjs")) {
  writeFileSync(TS_OUT, render());
  console.log(`gen:upload-limits - wrote ${TS_OUT} from ${SOURCE}`);
}
