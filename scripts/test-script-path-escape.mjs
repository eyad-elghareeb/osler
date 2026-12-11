/**
 * Generated code must survive a Windows-style working directory.
 * The loopback test used to splice process.cwd() into a require("...") string;
 * backslashes collapsed and esbuild could not resolve the file on Windows.
 * Run: npm run test:script-paths
 */
import fs from "node:fs";
let failures = 0;
const check = (n, c, d) => { if (c) console.log(`  ok   ${n}`); else { failures++; console.log(`  FAIL ${n}${d ? " :: " + d : ""}`); } };

let lib = null;
try { lib = await import("./lib/stub-source.mjs"); } catch (e) { check("scripts/lib/stub-source.mjs exists", false, e.code); }

if (lib) {
  for (const root of ["C:\\Users\\eyad\\osler", "C:\\Users\\a b\\proj\\tab\\new", "D:\\x\\u0041\\n", "/home/u/osler", 'C:\\we"ird\\dir']) {
    const code = lib.helpersStubSource(root);
    let seen = null;
    try {
      new Function("require", "exports", code)((spec) => { seen = spec; return { assertSaneTimestamps() {} }; }, {});
    } catch (e) { check(`generated code parses for ${root}`, false, e.message); continue; }
    const expected = root.replace(/\\/g, "/") + "/src/lib/osler/sync/p2p-guard.ts";
    check(`specifier survives for ${root}`, seen === expected, `${seen}`);
  }
}
// no script may splice a path into a quoted require/import in generated code
const offenders = [];
for (const f of fs.readdirSync("scripts").filter((n) => n.endsWith(".mjs") || n.endsWith(".js"))) {
  const src = fs.readFileSync(`scripts/${f}`, "utf8");
  src.split("\n").forEach((line, i) => {
    if (/(require|import)\(\s*["'`][^"'`]*\$\{[^}]*(ROOT|root|cwd|dir|DIR)[^}]*\}/.test(line) && !line.includes("JSON.stringify")) offenders.push(`${f}:${i + 1}`);
  });
}
check("no script splices a root path into a quoted require/import", offenders.length === 0, offenders.join(", "));

// npm installs its CLIs as .cmd batch files on Windows, and a batch file cannot
// be spawned without a shell: `execFileSync("npx", ...)` fails there with ENOENT.
// Every test script bundles through `npx esbuild` first, so a bare npx broke the
// whole suite on Windows while CI (Linux) stayed green. scripts/lib/npx.mjs is
// the one place that decides how the shim is launched.
const bareNpx = [];
for (const f of fs.readdirSync("scripts").filter((n) => n.endsWith(".mjs") || n.endsWith(".js"))) {
  const src = fs.readFileSync(`scripts/${f}`, "utf8");
  src.split("\n").forEach((line, i) => {
    if (/^\s*["'`]npx["'`],?\s*$/.test(line)) bareNpx.push(`${f}:${i + 1}`);
  });
}
check("no script spawns a bare npx (use scripts/lib/npx.mjs)", bareNpx.length === 0, bareNpx.join(", "));

// `new URL(...).pathname` is percent-encoded and, on Windows, carries a leading
// slash before the drive letter ("/C:/Users/..."), so path.resolve turns it into
// "C:\\C:\\Users\\..." and the script reads files that do not exist. Three theme
// audits papered over that with a drive-letter regex, which still mangles a UNC
// path; fileURLToPath is the only correct conversion.
const urlPathname = [];
for (const f of fs.readdirSync("scripts").filter((n) => n.endsWith(".mjs") || n.endsWith(".js"))) {
  const src = fs.readFileSync(`scripts/${f}`, "utf8");
  src.split("\n").forEach((line, i) => {
    if (/new URL\([^)]*import\.meta\.url[^)]*\)\.pathname/.test(line)) urlPathname.push(`${f}:${i + 1}`);
  });
}
check("no script builds a path from new URL(...).pathname (use fileURLToPath)", urlPathname.length === 0, urlPathname.join(", "));

console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
