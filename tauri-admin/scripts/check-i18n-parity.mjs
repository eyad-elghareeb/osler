// Parity check: every key in the `en` table must exist in `ar`, and vice versa.
// Run from tauri-admin/: node scripts/check-i18n-parity.js
//
// ESM rather than CommonJS: the repo's eslint config bans `require()`, and a
// linted source file that fails `npm run lint` from the repo root gets the whole
// lint gate ignored. `.mjs` makes the module type explicit rather than relying
// on the absence of a "type" field.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const file = path.join(__dirname, "..", "frontend", "i18n.js");
const src = fs.readFileSync(file, "utf8");

const iEn = src.indexOf("en: {");
const iAr = src.indexOf("ar: {");
// The `ar` table is the last member of STRINGS, so bound it at the object's
// own closing brace rather than running to EOF — otherwise the helper code
// below the table contributes its string literals as bogus keys.
const iStrEnd = src.indexOf("\n  };", iAr);
if (iEn < 0 || iAr < 0 || iStrEnd < 0) {
  console.error("Could not find the en/ar table markers in i18n.js");
  process.exit(1);
}

const keyPattern = /"([A-Za-z0-9_.\-]+)"\s*:/g;
const collect = (text) => {
  const out = new Set();
  for (const m of text.matchAll(keyPattern)) out.add(m[1]);
  return out;
};

const en = collect(src.slice(iEn, iAr));
const ar = collect(src.slice(iAr, iStrEnd));

const onlyEn = [...en].filter((k) => !ar.has(k));
const onlyAr = [...ar].filter((k) => !en.has(k));

console.log(`en: ${en.size} keys, ar: ${ar.size} keys`);
if (onlyEn.length) console.log(`only in en (${onlyEn.length}):`, onlyEn.join(", "));
if (onlyAr.length) console.log(`only in ar (${onlyAr.length}):`, onlyAr.join(", "));

// Also report keys referenced by the views that exist in neither table.
// Trailing-dot keys are runtime-composed prefixes (`t("gh.user.tokenSource." + v)`),
// so they can't be checked statically and are skipped.
//
// The walk covers every frontend JS file, not just views/: `main.js` and
// `frontend/components/` call t() too, and leaving them out meant a missing
// key there passed with exit 0 while rendering as its own dotted string.
//
// The step/qa exemption is also narrowed. It existed because a whole family
// was unchecked, which is exactly how a missing wizard key would ship
// silently; the families that genuinely need it are now checked by prefix
// and a missing sibling fails.
const frontendDir = path.join(__dirname, "..", "frontend");
const used = new Set();
const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p);
    else if (entry.name.endsWith(".js")) {
      const text = fs.readFileSync(p, "utf8");
      for (const m of text.matchAll(/\bt\(\s*["'`]([A-Za-z0-9_.\-]+)["'`]/g)) used.add(m[1]);
    }
  }
};
walk(frontendDir);
const missing = [...used]
  .filter((k) => !en.has(k) && !k.endsWith("."))
  .sort();
if (missing.length) console.log(`referenced but missing (${missing.length}):`, missing.join(", "));

process.exit(onlyEn.length || onlyAr.length || missing.length ? 1 : 0);
