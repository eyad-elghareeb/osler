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
import { deflateRawSync } from "node:zlib";
import {
  inflateZipEntryCapped,
  parseZipCentralDirectory,
} from "../plugins/_host/local-package";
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

// Ordering in the shipped readers: budget before inflation, and every
// entry read inflates under a cap equal to its own declaration — the
// declared size is attacker-controlled, so actual output must be
// verified against it while streaming, not trusted from the directory.
{
  const dialog = readFileSync("src/components/osler/admin/content-studio/import-dialog.tsx", "utf8");
  const body = dialog.slice(dialog.indexOf("async function readZipBundle"));
  const archive = body.indexOf("assertZipArchiveSize(file.size)");
  const parse = body.indexOf("parseZipCentralDirectory(");
  const budget = body.indexOf("assertZipBudget(");
  const firstInflate = body.indexOf("inflateZipEntryCapped(");
  check("archive size checked before parsing the directory", archive !== -1 && archive < parse, `archive=${archive} parse=${parse}`);
  check("budget checked before the first inflate", budget !== -1 && budget < firstInflate, `budget=${budget} inflate=${firstInflate}`);
  check("bundle reader does not use JSZip whole-entry inflate", !dialog.includes("loadAsync("));
  for (const path of [
    "src/lib/osler/banks/bundle-file.ts",
    "src/components/osler/admin/editors/epub-tools.ts",
  ]) {
    const source = readFileSync(path, "utf8");
    check(`${path} inflates capped at the declared size`,
      source.includes("inflateZipEntryCapped(") && source.includes("entry.uncompressed")
      && !source.includes("loadAsync("));
  }
}

// Actual vs declared, on a real deflate stream: an entry that inflates
// past its declaration aborts, and one that inflates short refuses —
// the budget numbers are only honest if the bytes match them.
{
  const payload = new TextEncoder().encode("x".repeat(100_000));
  const compressed = new Uint8Array(deflateRawSync(payload));
  const name = new TextEncoder().encode("bundle.json");
  const local = new Uint8Array(30 + name.length + compressed.length);
  const localView = new DataView(local.buffer);
  localView.setUint32(0, 0x04034b50, true);
  localView.setUint16(8, 8, true); // deflate
  localView.setUint32(18, compressed.length, true);
  localView.setUint32(22, payload.length, true);
  localView.setUint16(26, name.length, true);
  local.set(name, 30);
  local.set(compressed, 30 + name.length);
  const central = new Uint8Array(46 + name.length);
  const centralView = new DataView(central.buffer);
  centralView.setUint32(0, 0x02014b50, true);
  centralView.setUint16(10, 8, true);
  centralView.setUint32(20, compressed.length, true);
  centralView.setUint32(24, payload.length, true);
  centralView.setUint16(28, name.length, true);
  central.set(name, 46);
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(8, 1, true);
  eocdView.setUint16(10, 1, true);
  eocdView.setUint32(12, central.length, true);
  eocdView.setUint32(16, local.length, true);
  const zipBytes = new Uint8Array(local.length + central.length + eocd.length);
  zipBytes.set(local, 0);
  zipBytes.set(central, local.length);
  zipBytes.set(eocd, local.length + central.length);

  const entries = parseZipCentralDirectory(zipBytes);
  check("central directory parses", entries?.length === 1 && entries[0].uncompressed === payload.length);
  const entry = entries![0];
  const honest = await inflateZipEntryCapped(zipBytes, entry, entry.uncompressed)
    .catch(() => null);
  check("honest entry inflates to its declared size", honest?.length === payload.length);
  const lyingSmall = { ...entry, uncompressed: 10 };
  const refusedSmall = await inflateZipEntryCapped(zipBytes, lyingSmall, lyingSmall.uncompressed)
    .then(() => false, () => true);
  check("entry inflating past its declaration is refused", refusedSmall);
  const lyingLarge = { ...entry, uncompressed: payload.length + 1000 };
  const refusedLarge = await inflateZipEntryCapped(zipBytes, lyingLarge, lyingLarge.uncompressed)
    .then(() => false, () => true);
  check("entry inflating short of its declaration is refused", refusedLarge);
}

check("the unpacked cap is a gigabyte", BUNDLE_MAX_UNCOMPRESSED_BYTES === 1_000_000_000);

if (failures.length) {
  for (const f of failures) console.error("FAIL: " + f);
  process.exit(1);
}
console.log("\nAll bundle zip-budget checks passed.");
