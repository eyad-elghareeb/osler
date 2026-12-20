/**
 * Every Worker source file, concatenated.
 *
 * Guards that read `index.ts` by name went blind when the code they watched
 * moved into its own module: the marker they searched for was no longer in the
 * one file they read, and a guard that finds nothing passes quietly. Read the
 * whole tree instead, so a marker that moves is still found. (See
 * cloudflare/worker/src/__tests__/SOURCE_GUARDS.md.)
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export const WORKER_SRC = "cloudflare/worker/src";

export function readWorkerSources(dir = WORKER_SRC) {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".ts"))
    .sort()
    .map((f) => readFileSync(join(dir, f), "utf8"))
    .join("\n");
}
