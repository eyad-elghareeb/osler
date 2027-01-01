#!/usr/bin/env node
/**
 * Guard for the Google Translate plugin's restricted-attempt gate.
 *
 * CLAIM: source: the panel refuses to open, closes and aborts
 * in-flight sends, and re-checks before the external send while a
 * timed/exam attempt runs, so selected attempt text never leaves
 * the device from inside the attempt.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CLAIM = "source: the translate panel source text";
void CLAIM;
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const panel = readFileSync(join(ROOT, "plugins/google-translate/src/panel.tsx"), "utf8");

assert.ok(panel.includes("isRestrictedSession()") && panel.includes("useRestrictedSession()"),
  "panel gates on the restricted-attempt signal");
assert.ok(panel.includes("if (restricted) close()"),
  "panel closes (aborting any in-flight send) when an attempt starts");
assert.ok(panel.includes("if (isRestrictedSession()) { close(); return; }"),
  "panel re-checks restriction before the external send");

console.log("google-translate guard ok: restricted-attempt gate on open, close and send");
