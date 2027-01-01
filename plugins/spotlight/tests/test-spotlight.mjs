#!/usr/bin/env node
/**
 * Guard for the Spotlight plugin's restricted-attempt gate.
 *
 * CLAIM: source: the bar never mounts and closes itself while a
 * timed/exam attempt runs, so the full search index cannot stay
 * open over the attempt (the bar has no focus trap; keyboard focus
 * can reach the page behind it and start the attempt under it).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CLAIM = "source: the spotlight bar source text";
void CLAIM;
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const bar = readFileSync(join(ROOT, "plugins/spotlight/src/spotlight.tsx"), "utf8");

assert.ok(bar.includes("useRestrictedSession()"),
  "bar gates on the restricted-attempt signal");
assert.ok(bar.includes("if (restricted) return null"),
  "bar never mounts in a restricted attempt");
assert.ok(bar.includes("if (restricted) onClose()"),
  "bar closes itself when an attempt starts");

console.log("spotlight guard ok: restricted-attempt gate on mount and close");
