// src/components/osler/admin/content-studio/text-safety.ts
var CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;
var BIDI_CONTROLS = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
function hasControlChars(text) {
  return new RegExp(CONTROL_CHARS.source).test(text);
}
function stripUnsafeText(text) {
  return text.replace(CONTROL_CHARS, "").replace(BIDI_CONTROLS, "");
}

// src/components/osler/admin/content-studio/bundle.ts
var BUNDLE_FORMAT = "osler-content-bundle";
var BUNDLE_VERSION = 1;
var BUNDLE_MAX_BODY_BYTES = 2e6;
var BUNDLE_MAX_PACKS = 200;
var BUNDLE_MAX_ASSETS = 50;
var BundleParseError = class extends Error {
  constructor(code, params = {}) {
    super(`bundle:${code}`);
    this.code = code;
    this.params = params;
    this.name = "BundleParseError";
  }
};
function parseBundleFile(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new BundleParseError("notBundle");
  }
  if (!parsed || typeof parsed !== "object") throw new BundleParseError("notBundle");
  const bundle2 = parsed;
  if (bundle2.format !== BUNDLE_FORMAT) throw new BundleParseError("notBundle");
  if (bundle2.version !== BUNDLE_VERSION) {
    throw new BundleParseError("badVersion", { version: String(bundle2.version), expected: String(BUNDLE_VERSION) });
  }
  if (!Array.isArray(bundle2.packs) || bundle2.packs.length === 0) throw new BundleParseError("empty");
  if (bundle2.packs.length > BUNDLE_MAX_PACKS) {
    throw new BundleParseError("tooMany", { count: String(bundle2.packs.length), max: String(BUNDLE_MAX_PACKS) });
  }
  const packs = [];
  for (const entry of bundle2.packs) {
    if (!entry || typeof entry !== "object") throw new BundleParseError("brokenEntry");
    const e = entry;
    const title = stripUnsafeText(typeof e.title === "string" && e.title ? e.title : "?");
    if (typeof e.body !== "string" || !e.body) throw new BundleParseError("noBody", { title });
    if (e.body.length > BUNDLE_MAX_BODY_BYTES) throw new BundleParseError("tooLarge", { title });
    let assets;
    if (e.assets !== void 0) {
      if (!Array.isArray(e.assets)) throw new BundleParseError("brokenEntry");
      if (e.assets.length > BUNDLE_MAX_ASSETS) throw new BundleParseError("tooManyAssets", { title, max: String(BUNDLE_MAX_ASSETS) });
      assets = [];
      for (const a of e.assets) {
        if (!a || typeof a !== "object") throw new BundleParseError("brokenEntry");
        const r = a;
        if (typeof r.path !== "string" || !r.path) throw new BundleParseError("brokenEntry");
        if (hasControlChars(r.path)) {
          throw new BundleParseError("badAssetPath", { path: r.path.slice(0, 80) });
        }
        const safePath = stripUnsafeText(r.path);
        if (typeof r.dataUri !== "string" && typeof r.text !== "string") throw new BundleParseError("brokenEntry");
        assets.push({
          path: safePath,
          ...typeof r.dataUri === "string" ? { dataUri: r.dataUri } : {},
          ...typeof r.text === "string" ? { text: r.text } : {}
        });
      }
    }
    packs.push({
      id: typeof e.id === "string" ? e.id : "",
      contentType: typeof e.contentType === "string" ? e.contentType : "",
      title: typeof e.title === "string" ? stripUnsafeText(e.title) : "",
      language: e.language === "ar" ? "ar" : "en",
      targetPath: typeof e.targetPath === "string" ? e.targetPath : null,
      publishedKey: typeof e.publishedKey === "string" ? e.publishedKey : null,
      status: typeof e.status === "string" ? e.status : "",
      updatedAt: typeof e.updatedAt === "number" ? e.updatedAt : null,
      body: e.body,
      ...assets ? { assets } : {}
    });
  }
  return { format: BUNDLE_FORMAT, version: BUNDLE_VERSION, exportedAt: typeof bundle2.exportedAt === "number" ? bundle2.exportedAt : 0, packs };
}

// scripts/bundle-paths.ts
var failures = [];
function check(label, ok, detail = "") {
  if (ok) console.log(`ok   ${label}`);
  else failures.push(`${label}${detail ? ` \u2014 ${detail}` : ""}`);
}
function bundle(pack) {
  return JSON.stringify({
    format: "osler-content-bundle",
    version: 1,
    exportedAt: 0,
    packs: [{ id: "p1", contentType: "qbank", title: "Pack", language: "en", body: "body", ...pack }]
  });
}
function parse(pack) {
  try {
    const parsed = parseBundleFile(bundle(pack));
    return { ok: true, title: parsed.packs[0].title, paths: (parsed.packs[0].assets ?? []).map((a) => a.path) };
  } catch (err) {
    if (err instanceof BundleParseError) return { ok: false, code: err.code, params: err.params };
    return { ok: false, code: `threw:${String(err)}` };
  }
}
{
  const nul = parse({ assets: [{ path: "images/ecg\0.png", dataUri: "data:image/png;base64,AA" }] });
  check("a NUL in an asset path is refused", nul.ok === false && nul.code === "badAssetPath", JSON.stringify(nul));
  check("the refusal names the path", !nul.ok && (nul.params?.path ?? "").includes("images/ecg"), JSON.stringify(!nul.ok && nul.params));
  const bel = parse({ assets: [{ path: "images/ec\x07g.png", dataUri: "data:image/png;base64,AA" }] });
  check("any other control character is refused too", bel.ok === false && bel.code === "badAssetPath", JSON.stringify(bel));
}
{
  const titled = parse({ title: "Results\u202Egnp.exe" });
  check("a bidi override is stripped from a title", titled.ok === true && titled.title === "Resultsgnp.exe", JSON.stringify(titled));
  const isolated = parse({ title: "Pack\u2066name\u2069" });
  check("isolates are stripped from a title", isolated.ok === true && isolated.title === "Packname", JSON.stringify(isolated));
  const path = parse({ assets: [{ path: "images/ecg\u202E1.png", dataUri: "data:image/png;base64,AA" }] });
  check("a bidi override is stripped from a path", path.ok === true && path.paths[0] === "images/ecg1.png", JSON.stringify(path));
}
{
  const arabic = parse({ title: "\u0645\u0644\u0641 \u0627\u0644\u0627\u062E\u062A\u0628\u0627\u0631" });
  check("an Arabic title survives", arabic.ok === true && arabic.title === "\u0645\u0644\u0641 \u0627\u0644\u0627\u062E\u062A\u0628\u0627\u0631", JSON.stringify(arabic));
  const spaced = parse({ assets: [{ path: "images/ecg 1.png", dataUri: "data:image/png;base64,AA" }] });
  check("a normal path survives byte-identical", spaced.ok === true && spaced.paths[0] === "images/ecg 1.png", JSON.stringify(spaced));
}
{
  const traversal = parse({ assets: [{ path: "../../etc/passwd", dataUri: "data:image/png;base64,AA" }] });
  check("parse leaves traversal to the server's shape check", traversal.ok === true, JSON.stringify(traversal));
}
if (failures.length) {
  for (const f of failures) console.error("FAIL: " + f);
  process.exit(1);
}
console.log("\nAll bundle path/title safety checks passed.");
