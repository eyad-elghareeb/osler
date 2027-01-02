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
import { createRequire } from "node:module";
import { runNpx } from "../../../scripts/lib/npx.mjs";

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

// A selection whose emoji straddles the character cap used to split a
// surrogate pair, and encodeURIComponent threw URIError on the lone
// half — the whole translation failed. Drive the real function with a
// stubbed fetch and check the query it builds.
runNpx(["esbuild", "plugins/google-translate/src/translate.ts", "--bundle", "--platform=node",
  "--format=cjs", "--outfile=out/.google-translate.cjs", "--log-level=error"], { cwd: ROOT });
const { googleTranslate, GOOGLE_TRANSLATE_MAX_CHARS } =
  createRequire(import.meta.url)(join(ROOT, "out/.google-translate.cjs"));
let requested = "";
globalThis.fetch = async (url) => {
  requested = String(url);
  return { ok: true, json: async () => [[["مرحبا", "hello"]]] };
};
const straddling = "a".repeat(GOOGLE_TRANSLATE_MAX_CHARS - 1) + "\u{1F600}x";
assert.equal(await googleTranslate(straddling, "ar"), "مرحبا",
  "a cap-split surrogate pair does not fail the translation");
assert.equal(new URL(requested).searchParams.get("q"), "a".repeat(GOOGLE_TRANSLATE_MAX_CHARS - 1),
  "the lone surrogate half is dropped from the query");
// A selection already carrying a lone half (the host cap split it).
assert.equal(await googleTranslate("hello \uD83D", "ar"), "مرحبا",
  "a pre-split selection does not fail the translation");

console.log("google-translate guard ok: restricted-attempt gate on open, close and send");
