/**
 * Regression test: a translated string is never parsed for structure.
 *
 * Two call sites read the SHAPE of a translated string:
 *
 *  - `pwa-install-button.tsx` stripped `{icon}` with `.replace("{icon}", "")`
 *    and then appended the icon plus the phrase again at the end of the
 *    sentence, so both hints rendered their tail twice ("... then Add to Home
 *    Screen." followed by another "Add to Home Screen."). It also assumed the
 *    icon belongs at the end, which is a translation decision.
 *  - `notes-panel.tsx` derived the no-pack-title subtitle with
 *    `.split(":")[0]`, so the copy depended on a colon that a translation is
 *    free to drop or move.
 *
 * In a two-language app the translation is exactly the thing that changes
 * without anyone touching the code, so the placeholder has to be an actual
 * placeholder and the label has to be its own key.
 *
 * Run: npm run test:i18n-structure
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const esbuild = (await import("esbuild")).default ?? (await import("esbuild"));
const BUILD_DIR = ".i18n-structure-build";

await esbuild.build({
  entryPoints: ["src/lib/osler/i18n/placeholder-split.ts"],
  bundle: true,
  format: "cjs",
  platform: "node",
  outdir: BUILD_DIR,
  logLevel: "silent",
});

const { splitOnPlaceholder } = require(path.resolve(BUILD_DIR, "placeholder-split.js"));
fs.rmSync(BUILD_DIR, { recursive: true, force: true });

let failures = 0;
function check(name, condition, detail) {
  if (condition) {
    console.log(`  ok   ${name}`);
  } else {
    failures += 1;
    console.error(`  FAIL ${name}${detail ? `: ${detail}` : ""}`);
  }
}

console.log("splitOnPlaceholder");
{
  const parts = splitOnPlaceholder("Tap {icon} then Add to Home Screen.", "{icon}");
  check("splits around the token", parts && parts.before === "Tap " && parts.after === " then Add to Home Screen.", JSON.stringify(parts));
}
{
  const parts = splitOnPlaceholder("{icon} then the rest", "{icon}");
  check("handles a token at the start", parts && parts.before === "" && parts.after === " then the rest", JSON.stringify(parts));
}
{
  const parts = splitOnPlaceholder("the end {icon}", "{icon}");
  check("handles a token at the end", parts && parts.before === "the end " && parts.after === "", JSON.stringify(parts));
}
{
  const parts = splitOnPlaceholder("a {icon} b {icon} c", "{icon}");
  check("splits at the first token only, keeping the rest verbatim", parts && parts.after === " b {icon} c", JSON.stringify(parts));
}
check("missing token returns null", splitOnPlaceholder("no token here", "{icon}") === null);
check("empty token returns null", splitOnPlaceholder("text", "") === null);

// The dictionaries must keep the tokens the components rely on.
const Q = String.raw`(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')`;
function parseDict(file, name) {
  const src = fs.readFileSync(file, "utf8");
  const start = src.indexOf(`export const ${name}`);
  const open = src.indexOf("{", start);
  let depth = 0;
  let end = open;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  const body = src.slice(open + 1, end);
  const re = new RegExp(String.raw`"((?:[^"\\]|\\.)*)"\s*:\s*(${Q}(?:\s*\+\s*${Q})*)`, "g");
  const out = new Map();
  let m;
  while ((m = re.exec(body))) out.set(m[1], m[2]);
  return out;
}
function valueOf(expr) {
  return [...(expr ?? "").matchAll(/"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'/g)]
    .map((x) => x[1] ?? x[2])
    .join("");
}
function count(text, token) {
  return text.split(token).length - 1;
}

console.log("dictionaries");
for (const [lang, file] of [["en", "src/lib/osler/i18n/en.ts"], ["ar", "src/lib/osler/i18n/ar.ts"]]) {
  const dict = parseDict(file, lang);
  for (const key of ["pwa.iosHint", "pwa.browserHint"]) {
    const text = valueOf(dict.get(key));
    check(`${lang} ${key} carries exactly one {icon}`, count(text, "{icon}") === 1, `${count(text, "{icon}")} found in ${JSON.stringify(text)}`);
  }
  check(`${lang} qbank.notes.subtitle.thisPack keeps {name}`, valueOf(dict.get("qbank.notes.subtitle.thisPack")).includes("{name}"));
  check(`${lang} qbank.notes.subtitle.thisPackNoName exists and interpolates nothing`, dict.has("qbank.notes.subtitle.thisPackNoName") && !valueOf(dict.get("qbank.notes.subtitle.thisPackNoName")).includes("{"));
}

// And the components must not go back to parsing the string.
console.log("call sites");
// Comments explain the old behaviour and mention the pattern, so drop them first.
const stripComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
{
  const pwa = stripComments(fs.readFileSync("src/components/osler/pwa-install-button.tsx", "utf8"));
  check("the icon token is no longer stripped with replace()", !/\.replace\("\{icon\}"/.test(pwa));
  check("the hint renders through the placeholder split", /splitOnPlaceholder\(text, "\{icon\}"\)/.test(pwa));
}
{
  const notes = stripComments(fs.readFileSync("src/components/osler/notes-panel.tsx", "utf8"));
  check("the subtitle no longer splits a translation on a colon", !/\.split\(":"\)\[0\]/.test(notes));
  check("the no-title case uses its own key", /qbank\.notes\.subtitle\.thisPackNoName/.test(notes));
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nAll i18n structure checks passed");
