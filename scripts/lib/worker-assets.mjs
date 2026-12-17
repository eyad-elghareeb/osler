// worker-assets.mjs — decides whether a Worker deploy also uploads the static
// export, and says what that upload costs before it happens.
//
// Worker-only hosting means one Worker serves the app and the API. The
// `[assets]` block that makes that possible cannot sit in the committed
// wrangler.toml: wrangler fails the whole deploy when the directory is
// missing, and the directory is missing for every instance that hosts the app
// on Pages (and for CI's worker deploy, which never downloads the build). So
// the deploy script asks this module what is on disk and, when there is an
// export, adds the block to a config generated for that one run.
//
// The budget numbers are Cloudflare's published Workers static-asset limits.
// They are reported as warnings, never as a refusal: wrangler is the authority
// on what it will accept, and a wrong number here must not block a deploy that
// would have worked. The one hard stop is a directory that exists without an
// `index.html` — that is a build that did not finish, and uploading it would
// publish a site with no front door.

import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** Cloudflare's published limits for Workers static assets. */
export const ASSET_LIMITS = {
  maxFiles: 20_000,
  maxFileBytes: 25 * 1024 * 1024,
  maxTotalBytes: 100 * 1024 * 1024,
};

const SKIP_DIRS = new Set(["node_modules", ".git"]);

/**
 * Walk an export directory. Returns file count, total bytes, the largest file
 * and any budget warnings — never throws for a missing directory, so the
 * caller decides what a missing directory means.
 */
export function scanAssetDir(dir, limits = ASSET_LIMITS) {
  const totals = { files: 0, bytes: 0, largestBytes: 0, largestPath: "", warnings: [] };
  if (!existsSync(dir)) return { ...totals, exists: false };

  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(join(current, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      const full = join(current, entry.name);
      const size = statSync(full).size;
      totals.files += 1;
      totals.bytes += size;
      if (size > totals.largestBytes) {
        totals.largestBytes = size;
        totals.largestPath = full;
      }
    }
  };
  walk(dir);

  if (totals.files > limits.maxFiles) {
    totals.warnings.push(
      `${totals.files} files exceeds Cloudflare's ${limits.maxFiles}-file limit for static assets`,
    );
  }
  if (totals.largestBytes > limits.maxFileBytes) {
    totals.warnings.push(
      `${totals.largestPath} is ${megabytes(totals.largestBytes)} MB, over Cloudflare's ${megabytes(limits.maxFileBytes)} MB per-file limit`,
    );
  }
  if (totals.bytes > limits.maxTotalBytes) {
    totals.warnings.push(
      `${megabytes(totals.bytes)} MB of assets is over Cloudflare's ${megabytes(limits.maxTotalBytes)} MB total budget`,
    );
  }
  return { ...totals, exists: true };
}

function megabytes(bytes) {
  return (bytes / (1024 * 1024)).toFixed(1);
}

/**
 * What this deploy should upload.
 *
 *   { mode: "assets", dir, files, bytes, warnings }
 *       An export is on disk; the Worker serves the app too.
 *   { mode: "none", reason }
 *       No export on disk; the app is expected on Pages and the Worker keeps
 *       serving the API only, exactly as before.
 *   { mode: "broken", reason }
 *       `out/` exists but has no index.html: a build that stopped part-way.
 *       Refuse rather than publish a site with no front door.
 */
export function decideAssets({ outDir, limits = ASSET_LIMITS }) {
  if (!existsSync(outDir)) {
    return { mode: "none", reason: "no export at out/ — the app is expected on Pages (or build it first)" };
  }
  if (!existsSync(join(outDir, "index.html"))) {
    return {
      mode: "broken",
      reason: "out/ exists but has no index.html — that is a build that did not finish. Run `npm run build` again, or delete out/ to deploy the API only.",
    };
  }
  const scan = scanAssetDir(outDir, limits);
  return { mode: "assets", dir: outDir, files: scan.files, bytes: scan.bytes, warnings: scan.warnings };
}

/** The `[assets]` block the deploy adds, matching what wrangler.toml documents. */
export function assetsBlock({ dir }) {
  return [
    "",
    "# Added by cloudflare/worker/scripts/deploy.mjs for this deploy only:",
    "# worker-only hosting (the Worker serves the static export too).",
    "[assets]",
    `directory = ${JSON.stringify(dir)}`,
    'binding = "ASSETS"',
    '# Unmatched requests reach the Worker rather than an asset-layer 404, so',
    '# /v1/* misses stay JSON and page misses get the export\'s own 404 page.',
    'not_found_handling = "none"',
    "",
  ].join("\n");
}
