/**
 * The client refuses a too-large upload before it starts, and plans the parts
 * within the server's limits.
 *
 * The failure this exists for is not a wrong number - it is a refusal that
 * arrives after the wait: the file splits, every part uploads, and `complete`
 * says no. So the cases below are the boundaries, and the last one asserts the
 * message carries both numbers, because "too large" with no ceiling is a
 * support ticket.
 *
 * Runs the TypeScript module through esbuild, the way the repo's other
 * node-only tests do: `npm run test:upload-limits`.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";

const esbuild = (await import("esbuild")).default ?? (await import("esbuild"));
const BUILD_DIR = ".upload-limits-build";

await esbuild.build({
  entryPoints: ["src/lib/osler/upload-limits.ts"],
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node20",
  outfile: path.join(BUILD_DIR, "upload-limits.mjs"),
  logLevel: "silent",
});

const { planUpload, UploadTooLargeError, formatBytes } = await import(
  pathToFileURL(path.resolve(BUILD_DIR, "upload-limits.mjs")).href
);

const MB = 1024 * 1024;
const GB = 1024 * MB;
const THRESHOLD = 6 * MB;
const failures = [];
function check(label, ok, detail = "") {
  if (ok) console.log(`ok   ${label}`);
  else failures.push(`${label}${detail ? ` - ${detail}` : ""}`);
}

const plan = (bytes, opts = {}) => planUpload(bytes, { threshold: THRESHOLD, ...opts });

// A small file takes the single-request path, and the threshold is inclusive.
const small = plan(1 * MB);
check("1 MB takes the single path", small.path === "single", JSON.stringify(small));
const atThreshold = plan(THRESHOLD);
check("exactly the threshold still takes the single path", atThreshold.path === "single", JSON.stringify(atThreshold));

// Just above it splits, at the server's default part size, into the count the
// arithmetic says.
const over = plan(THRESHOLD + 1);
check("a byte over the threshold splits", over.path === "multipart", JSON.stringify(over));
const hundred = plan(100 * MB);
check(
  "100 MB plans 13 parts of 8 MB",
  hundred.path === "multipart" && hundred.partSize === 8 * MB && hundred.parts === 13,
  JSON.stringify(hundred),
);

// A part size below the server's floor is raised, not honoured: a part under
// 5 MB is refused by complete.
const tiny = plan(100 * MB, { partSize: 1 * MB });
check(
  "a part size below the 5 MB floor is raised to it",
  tiny.path === "multipart" && tiny.partSize === 5 * MB,
  JSON.stringify(tiny),
);
const huge = plan(100 * MB, { partSize: 1024 * MB });
check(
  "a part size above the 64 MB ceiling is lowered to it",
  huge.path === "multipart" && huge.partSize === 64 * MB,
  JSON.stringify(huge),
);
const zero = plan(100 * MB, { partSize: 0 });
check("a zero part size falls back to the default instead of looping forever", zero.path === "multipart" && zero.parts === 13, JSON.stringify(zero));

// The ceiling itself is accepted; one byte over is refused, here, with both
// numbers in the message.
const atCeiling = plan(5 * GB);
check("exactly 5 GB is accepted and splits", atCeiling.path === "multipart" && atCeiling.parts === 640, JSON.stringify(atCeiling));
let refused = null;
try {
  plan(5 * GB + 1);
} catch (error) {
  refused = error;
}
check("5 GB + 1 byte is refused", refused instanceof UploadTooLargeError, String(refused));
check(
  "the refusal names the file size and the ceiling",
  Boolean(refused) && refused.message.includes(formatBytes(5 * GB + 1)) && refused.message.includes(formatBytes(5 * GB)),
  refused?.message ?? "(no message)",
);
check("formatBytes reads as a person would write it", formatBytes(4.7 * MB) === "4.7 MB", formatBytes(4.7 * MB));

if (failures.length) {
  console.error(`test:upload-limits - FAILED (${failures.length})`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:upload-limits - ok (11 cases)");
