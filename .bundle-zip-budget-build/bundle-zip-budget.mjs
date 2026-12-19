// scripts/bundle-zip-budget.ts
import { readFileSync } from "node:fs";

// src/components/osler/admin/content-studio/bundle.ts
var BUNDLE_MAX_ZIP_BYTES = 2e8;
var BUNDLE_MAX_ZIP_ENTRIES = 1e4;
var BUNDLE_MAX_UNCOMPRESSED_BYTES = 1e9;
var BundleParseError = class extends Error {
  constructor(code, params = {}) {
    super(`bundle:${code}`);
    this.code = code;
    this.params = params;
    this.name = "BundleParseError";
  }
};
var mb = (bytes) => (bytes / 1e6).toFixed(1);
function assertZipArchiveSize(bytes) {
  if (bytes > BUNDLE_MAX_ZIP_BYTES) {
    throw new BundleParseError("zipTooLarge", { size: mb(bytes), max: mb(BUNDLE_MAX_ZIP_BYTES) });
  }
}
function assertZipBudget(input) {
  if (input.entryCount > BUNDLE_MAX_ZIP_ENTRIES) {
    throw new BundleParseError("zipTooManyEntries", {
      count: String(input.entryCount),
      max: String(BUNDLE_MAX_ZIP_ENTRIES)
    });
  }
  if (input.uncompressedBytes > BUNDLE_MAX_UNCOMPRESSED_BYTES) {
    throw new BundleParseError("zipUnpacksTooLarge", {
      size: mb(input.uncompressedBytes),
      max: mb(BUNDLE_MAX_UNCOMPRESSED_BYTES)
    });
  }
}

// scripts/bundle-zip-budget.ts
var failures = [];
function check(label, ok, detail = "") {
  if (ok) console.log(`ok   ${label}`);
  else failures.push(`${label}${detail ? ` \u2014 ${detail}` : ""}`);
}
function caught(fn) {
  try {
    fn();
    return {};
  } catch (err) {
    if (err instanceof BundleParseError) return { code: err.code, params: err.params };
    return { message: String(err) };
  }
}
check("an archive at the cap is accepted", caught(() => assertZipArchiveSize(BUNDLE_MAX_ZIP_BYTES)).code === void 0);
{
  const e = caught(() => assertZipArchiveSize(BUNDLE_MAX_ZIP_BYTES + 1));
  check("one byte past the archive cap is refused", e.code === "zipTooLarge", JSON.stringify(e));
  check("the refusal carries the numbers", e.params?.size === "200.0" && e.params?.max === "200.0", JSON.stringify(e.params));
}
check("an entry count at the cap is accepted", caught(() => assertZipBudget({ entryCount: BUNDLE_MAX_ZIP_ENTRIES, uncompressedBytes: 0 })).code === void 0);
{
  const e = caught(() => assertZipBudget({ entryCount: BUNDLE_MAX_ZIP_ENTRIES + 1, uncompressedBytes: 0 }));
  check("one entry past the cap is refused", e.code === "zipTooManyEntries", JSON.stringify(e));
  check("the refusal names the count and the cap", e.params?.count === String(BUNDLE_MAX_ZIP_ENTRIES + 1) && e.params?.max === String(BUNDLE_MAX_ZIP_ENTRIES));
}
{
  const e = caught(() => assertZipBudget({ entryCount: 4, uncompressedBytes: 4e9 }));
  check("a small archive declaring 4 GB is refused", e.code === "zipUnpacksTooLarge", JSON.stringify(e));
  check("the refusal reports the declared size", e.params?.size === "4000.0" && e.params?.max === "1000.0", JSON.stringify(e.params));
}
{
  const real = caught(() => {
    assertZipArchiveSize(12e6);
    assertZipBudget({ entryCount: 402, uncompressedBytes: 18e7 });
  });
  check("a realistic 200-pack bundle passes", real.code === void 0 && real.message === void 0, JSON.stringify(real));
}
{
  const dialog = readFileSync("src/components/osler/admin/content-studio/import-dialog.tsx", "utf8");
  const body = dialog.slice(dialog.indexOf("async function readZipBundle"));
  const archive = body.indexOf("assertZipArchiveSize(file.size)");
  const load = body.indexOf("loadAsync(");
  const budget = body.indexOf("assertZipBudget(");
  const firstInflate = body.indexOf('.async("');
  check("archive size checked before loadAsync", archive !== -1 && archive < load, `archive=${archive} load=${load}`);
  check("budget checked before the first inflate", budget !== -1 && budget < firstInflate, `budget=${budget} inflate=${firstInflate}`);
}
check("the unpacked cap is a gigabyte", BUNDLE_MAX_UNCOMPRESSED_BYTES === 1e9);
if (failures.length) {
  for (const f of failures) console.error("FAIL: " + f);
  process.exit(1);
}
console.log("\nAll bundle zip-budget checks passed.");
