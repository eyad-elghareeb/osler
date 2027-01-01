#!/usr/bin/env node
/**
 * Guard: authored content never runs with the app's origin.
 *
 * Article HTML and exhibit iframes render content an author wrote, inside the
 * student's app. The refresh token lives in localStorage, so a frame that
 * shares the app origin and may run scripts can read it. `allow-same-origin`
 * next to `allow-scripts` cancels the sandbox exactly that way, so:
 *
 *   1. the shared AUTHORED_FRAME_SANDBOX value never pairs the two tokens;
 *   2. no component hardcodes its own sandbox string;
 *   3. every `srcDoc` iframe carries that shared sandbox, unless exempt
 *      with a stricter literal `sandbox="allow-scripts"` (student-supplied
 *      simulator code: no popups/forms/modals either);
 *   4. every `src` iframe does too, unless a `frame-sandbox-exempt: <reason>`
 *      comment sits right above it (third-party players, the user's own PDF).
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const SANDBOX_MODULE = "src/lib/osler/frame-sandbox.ts";
const failures = [];

let moduleSrc = "";
try {
  moduleSrc = readFileSync(SANDBOX_MODULE, "utf8");
} catch {
  failures.push(`${SANDBOX_MODULE}: missing — authored frames have no shared sandbox value to check`);
}
const value = (moduleSrc.match(/AUTHORED_FRAME_SANDBOX\s*=\s*([\s\S]*?);/) || [])[1] ?? "";
const tokens = value.match(/allow-[a-z-]+/g) ?? [];
if (!tokens.length) failures.push(`${SANDBOX_MODULE}: AUTHORED_FRAME_SANDBOX value not found`);
if (tokens.includes("allow-scripts") && tokens.includes("allow-same-origin")) {
  failures.push(
    `${SANDBOX_MODULE}: AUTHORED_FRAME_SANDBOX pairs allow-scripts with allow-same-origin, which cancels the sandbox and leaves authored content on the app origin`,
  );
}

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...walk(path));
    else if (/\.(ts|tsx)$/.test(entry)) out.push(path);
  }
  return out;
}

for (const path of [...walk("src"), ...walk("plugins")]) {
  const src = readFileSync(path, "utf8")
    .replace(/\/\*\s*frame-sandbox-exempt:[\s\S]*?\*\//g, "@@EXEMPT@@")
    .replace(/\/\*[\s\S]*?\*\//g, "");
  for (const match of src.matchAll(/sandbox=(?:"([^"]*)"|'([^']*)'|\{`([^`]*)`\})/g)) {
    const literal = match[1] ?? match[2] ?? match[3] ?? "";
    // An exempt cross-origin src frame (official third-party embed)
    // keeps ITS OWN origin with allow-same-origin; SOP still bars the
    // app origin. Only same-origin/srcDoc pairing cancels the sandbox.
    const before = src.slice(Math.max(0, match.index - 700), match.index);
    const exemptCrossOrigin = before.includes("@@EXEMPT@@")
      && /<iframe[\s\S]*\ssrc=/.test(before.slice(before.lastIndexOf("@@EXEMPT@@")));
    if (!exemptCrossOrigin && literal.includes("allow-scripts") && literal.includes("allow-same-origin")) {
      const line = src.slice(0, match.index).split("\n").length;
      failures.push(`${path}:${line}: inline sandbox pairs allow-scripts with allow-same-origin — use AUTHORED_FRAME_SANDBOX`);
    }
  }
  for (const match of src.matchAll(/<iframe\b/g)) {
    const tag = src.slice(match.index, match.index + 600);
    const end = tag.indexOf("/>");
    const body = end === -1 ? tag : tag.slice(0, end);
    const isSrcDoc = body.includes("srcDoc={");
    const isSrc = /\ssrc=/.test(body);
    if (!isSrcDoc && !isSrc) continue;
    const exempt = src.slice(Math.max(0, match.index - 40), match.index).includes("@@EXEMPT@@");
    if (exempt && (!isSrcDoc || body.includes('sandbox="allow-scripts"'))) continue;
    if (!body.includes("sandbox={AUTHORED_FRAME_SANDBOX}")) {
      const line = src.slice(0, match.index).split("\n").length;
      failures.push(`${path}:${line}: ${isSrcDoc ? "srcDoc" : "src"} iframe does not use AUTHORED_FRAME_SANDBOX`);
    }
  }
}

if (failures.length) {
  console.error("authored-frame sandbox audit failed:");
  for (const f of failures) console.error("  - " + f);
  process.exit(1);
}
console.log("authored-frame sandbox audit passed");
