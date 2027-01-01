#!/usr/bin/env node
/**
 * Guard: global search must not survive into (or open during) a
 * restricted attempt.
 *
 * CLAIM: source: the app shell closes search when a timed/exam
 * attempt starts, never renders the search popover/sheet while one
 * runs, refuses the search shortcut while restricted, and re-checks
 * at select time — the same gate #1105 gave the context menu and
 * floating plugin tools. The desktop popover is non-modal and
 * portals out of the (hidden) header, so a search opened before the
 * attempt otherwise stays usable over it via keyboard, exposing
 * the full library/notes/question index and plugin search actions.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CLAIM = "source: the app-shell search wiring";
void CLAIM;
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const shell = readFileSync(join(ROOT, "src/components/osler/app-shell.tsx"), "utf8");

assert.ok(shell.includes("useRestrictedSession()"),
  "shell reads the restricted-attempt signal");
assert.ok(shell.includes("if (restricted) setSearchOpen(false)"),
  "search force-closes when a restricted attempt starts");
assert.ok(shell.includes("searchOpen && !restricted && !isMobile"),
  "desktop search popover never renders while restricted");
assert.ok(shell.includes("searchOpen && !restricted && isMobile"),
  "mobile search sheet never renders while restricted");
assert.ok(shell.includes("if (isRestrictedSession()) return;"),
  "search shortcut / select re-checks restriction at action time");

console.log("restricted-search guard ok: global search closes and stays closed in a restricted attempt");
