/**
 * The bundle importer must refuse a hostile archive before it inflates it.
 *
 * jszip inflates a whole entry into memory in one call, so a size check after
 * `async("blob")` is a check that has already lost: a few hundred KB of zip
 * can declare four gigabytes and take the admin's tab with it. The budget is
 * read from the archive's own directory (entry count, declared unpacked size)
 * plus the file's own size, all before anything is decompressed.
 */
import { readFileSync } from "node:fs";
import {
  BUNDLE_MAX_UNCOMPRESSED_BYTES,
  BUNDLE_MAX_ZIP_BYTES,
  BUNDLE_MAX_ZIP_ENTRIES,
  BundleParseError,
  assertZipArchiveSize,
  assertZipBudget,
} from "../src/components/osler/admin/content-studio/bundle";

const failures: string[] = [];
function check(label: string, ok: boolean, detail = ""): void {
  if (ok) console.log(`ok   ${label}`);
  else failures.push(`${label}${detail ? ` — ${detail}` : ""}`);
}

function caught(fn: () => void): { code?: string; params?: Record<string, string>; message?: string } {
  try {
    fn();
    return {};
  } catch (err) {
    if (err instanceof BundleParseError) return { code: err.code, params: err.params };
    return { message: String(err) };
  }
}

// The archive itself.
check("an archive at the cap is accepted", caught(() => assertZipArchiveSize(BUNDLE_MAX_ZIP_BYTES)).code === undefined);
{
  const e = caught(() => assertZipArchiveSize(BUNDLE_MAX_ZIP_BYTES + 1));
  check("one byte past the archive cap is refused", e.code === "zipTooLarge", JSON.stringify(e));
  check("the refusal carries the numbers", e.params?.size === "200.0" && e.params?.max === "200.0", JSON.stringify(e.params));
}

// Entry count.
check("an entry count at the cap is accepted", caught(() => assertZipBudget({ entryCount: BUNDLE_MAX_ZIP_ENTRIES, uncompressedBytes: 0 })).code === undefined);
{
  const e = caught(() => assertZipBudget({ entryCount: BUNDLE_MAX_ZIP_ENTRIES + 1, uncompressedBytes: 0 }));
  check("one entry past the cap is refused", e.code === "zipTooManyEntries", JSON.stringify(e));
  check("the refusal names the count and the cap", e.params?.count === String(BUNDLE_MAX_ZIP_ENTRIES + 1) && e.params?.max === String(BUNDLE_MAX_ZIP_ENTRIES));
}

// Declared unpacked size — the bomb case: a handful of entries, gigabytes out.
{
  const e = caught(() => assertZipBudget({ entryCount: 4, uncompressedBytes: 4_000_000_000 }));
  check("a small archive declaring 4 GB is refused", e.code === "zipUnpacksTooLarge", JSON.stringify(e));
  check("the refusal reports the declared size", e.params?.size === "4000.0" && e.params?.max === "1000.0", JSON.stringify(e.params));
}

// A real bundle still passes.
{
  const real = caught(() => {
    assertZipArchiveSize(12_000_000);
    assertZipBudget({ entryCount: 402, uncompressedBytes: 180_000_000 });
  });
  check("a realistic 200-pack bundle passes", real.code === undefined && real.message === undefined, JSON.stringify(real));
}

// Ordering in the shipped reader: budget before inflation.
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

check("the unpacked cap is a gigabyte", BUNDLE_MAX_UNCOMPRESSED_BYTES === 1_000_000_000);

if (failures.length) {
  for (const f of failures) console.error("FAIL: " + f);
  process.exit(1);
}
console.log("\nAll bundle zip-budget checks passed.");
