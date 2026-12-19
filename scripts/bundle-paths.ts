/**
 * Imported bundle metadata must not carry controls or bidi overrides.
 *
 * A NUL or a control character in an asset path survives into an R2 key, a DOM
 * attribute and a log line; today only the server's `assertImportAssetShape`
 * refuses it, per asset, after the import has started. A bidi override in a
 * title makes the admin list display a pack as something it is not — U+202E
 * flips the rest of the string, so "Results\u202Egnp.exe" reads as
 * "Resultsexe.png" and looks like a rendering bug rather than data.
 *
 * Legitimate Arabic must survive: the ranges here are formatting controls, not
 * letters.
 */
import { BundleParseError, parseBundleFile } from "../src/components/osler/admin/content-studio/bundle";

const failures: string[] = [];
function check(label: string, ok: boolean, detail = ""): void {
  if (ok) console.log(`ok   ${label}`);
  else failures.push(`${label}${detail ? ` — ${detail}` : ""}`);
}

function bundle(pack: Record<string, unknown>): string {
  return JSON.stringify({
    format: "osler-content-bundle",
    version: 1,
    exportedAt: 0,
    packs: [{ id: "p1", contentType: "qbank", title: "Pack", language: "en", body: "body", ...pack }],
  });
}

function parse(pack: Record<string, unknown>): { ok: true; title: string; paths: string[] } | { ok: false; code?: string; params?: Record<string, string> } {
  try {
    const parsed = parseBundleFile(bundle(pack));
    return { ok: true, title: parsed.packs[0].title, paths: (parsed.packs[0].assets ?? []).map((a) => a.path) };
  } catch (err) {
    if (err instanceof BundleParseError) return { ok: false, code: err.code, params: err.params };
    return { ok: false, code: `threw:${String(err)}` };
  }
}

// Control characters in a path are refused, not silently rewritten.
{
  const nul = parse({ assets: [{ path: "images/ecg\u0000.png", dataUri: "data:image/png;base64,AA" }] });
  check("a NUL in an asset path is refused", nul.ok === false && nul.code === "badAssetPath", JSON.stringify(nul));
  check("the refusal names the path", !nul.ok && (nul.params?.path ?? "").includes("images/ecg"), JSON.stringify(!nul.ok && nul.params));

  const bel = parse({ assets: [{ path: "images/ec\u0007g.png", dataUri: "data:image/png;base64,AA" }] });
  check("any other control character is refused too", bel.ok === false && bel.code === "badAssetPath", JSON.stringify(bel));
}

// Bidi overrides are stripped, and the rest of the string is the author's.
{
  const titled = parse({ title: "Results\u202Egnp.exe" });
  check("a bidi override is stripped from a title", titled.ok === true && titled.title === "Resultsgnp.exe", JSON.stringify(titled));

  const isolated = parse({ title: "Pack\u2066name\u2069" });
  check("isolates are stripped from a title", isolated.ok === true && isolated.title === "Packname", JSON.stringify(isolated));

  const path = parse({ assets: [{ path: "images/ecg\u202E1.png", dataUri: "data:image/png;base64,AA" }] });
  check("a bidi override is stripped from a path", path.ok === true && path.paths[0] === "images/ecg1.png", JSON.stringify(path));
}

// Legitimate text is untouched.
{
  const arabic = parse({ title: "ملف الاختبار" });
  check("an Arabic title survives", arabic.ok === true && arabic.title === "ملف الاختبار", JSON.stringify(arabic));

  const spaced = parse({ assets: [{ path: "images/ecg 1.png", dataUri: "data:image/png;base64,AA" }] });
  check("a normal path survives byte-identical", spaced.ok === true && spaced.paths[0] === "images/ecg 1.png", JSON.stringify(spaced));
}

// Traversal is still the server's call — parse does not duplicate that policy.
{
  const traversal = parse({ assets: [{ path: "../../etc/passwd", dataUri: "data:image/png;base64,AA" }] });
  check("parse leaves traversal to the server's shape check", traversal.ok === true, JSON.stringify(traversal));
}

if (failures.length) {
  for (const f of failures) console.error("FAIL: " + f);
  process.exit(1);
}
console.log("\nAll bundle path/title safety checks passed.");
