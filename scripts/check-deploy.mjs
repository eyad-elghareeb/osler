#!/usr/bin/env node
/**
 * Pre-deploy check. Run after `npm run build`, before `npm run deploy:pages`.
 *
 * The failure this exists to stop is a build that looks fine and has login and
 * sync silently off, because the config it shipped with was the repo's default
 * rather than the live one. It asserts the built artifact, not the source: the
 * file the site will actually serve.
 *
 *   node scripts/check-deploy.mjs
 *   node scripts/check-deploy.mjs --expect-api-url https://example.workers.dev
 *
 * It exits non-zero and prints what is wrong. It never warns and continues.
 */
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(`check-deploy — pre-deploy artifact check (read-only).
Usage: node scripts/check-deploy.mjs [--out <dir>] [--expect-api-url <url>]
       osler deploy check [--expect-api-url <url>] [--json]
Exit 0 = artifact is safe to deploy, 1 = a check failed (printed).`);
  process.exit(0);
}
const out = (() => { const i = process.argv.indexOf("--out"); return i >= 0 ? process.argv[i + 1] : "out"; })();
const failures = [];
const passes = [];

const argOf = (name) => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
};
const expectApiUrl = argOf("--expect-api-url") || process.env.OSLER_EXPECT_API_URL || "";

const configPath = join("public", "osler.config.json");
let config = null;
if (!existsSync(configPath)) {
  failures.push(`${configPath} is missing: the build had no instance config to bake in.`);
} else {
  try {
    config = JSON.parse(readFileSync(configPath, "utf8"));
    passes.push(`${configPath} parses`);
  } catch (error) {
    failures.push(`${configPath} is not valid JSON: ${error.message}`);
  }
}

// The site serves no config document: the public projection is baked into the
// bundle and `scripts/strip-public-config.mjs` deletes the raw file from the
// build. If it is back in `out/`, the deploy would publish the instance config
// at /osler.config.json.
const servedConfigPath = join(out, "osler.config.json");
if (existsSync(servedConfigPath)) {
  failures.push(
    `${servedConfigPath} is in the build: the deployed site would serve the instance config at /osler.config.json. Run \`npm run build\` (its last step strips the file) before deploying.`,
  );
} else {
  passes.push(`${servedConfigPath} is absent (the site serves no config document)`);
}

if (config) {
  const cloud = config.cloud ?? {};
  if (cloud.enabled === true) {
    passes.push("cloud.enabled is true");
  } else {
    failures.push(`cloud.enabled is ${JSON.stringify(cloud.enabled)}: a deployed build would have sign-in and sync off. Write the live config into the build before deploying.`);
  }
  const url = String(cloud.apiUrl ?? "").trim();
  if (!url) {
    failures.push("cloud.apiUrl is empty: the build points at no backend, so nothing syncs.");
  } else if (!/^https:\/\/[^\s]+$/i.test(url)) {
    failures.push(`cloud.apiUrl is ${JSON.stringify(url)}, which is not an https URL.`);
  } else if (!/\.workers\.dev\/?$/i.test(url) && !/^https:\/\//i.test(url)) {
    failures.push(`cloud.apiUrl is ${JSON.stringify(url)}.`);
  } else {
    passes.push(`cloud.apiUrl is set (${url})`);
  }
  if (expectApiUrl && url !== expectApiUrl) {
    failures.push(`cloud.apiUrl is ${JSON.stringify(url)} but this deploy expects ${JSON.stringify(expectApiUrl)}.`);
  }
  const key = String(cloud.turnstileSiteKey ?? "").trim();
  if (!/^0x4[A-Za-z0-9_-]{10,}$/.test(key)) {
    failures.push(`cloud.turnstileSiteKey is ${JSON.stringify(key)}: without a site key the sign-in challenge cannot render and login fails.`);
  } else {
    passes.push("cloud.turnstileSiteKey is present");
  }
}

// The reader cannot open a document without pdf.js, and it has gone missing
// from the lockfile before: a plain `npm install` pruned it and the bundle
// resolved nothing at runtime. So look for it in the bytes that ship.
const staticDir = join(out, "_next", "static");
const walk = (dir, found = []) => {
  if (!existsSync(dir)) return found;
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    const stat = statSync(path);
    if (stat.isDirectory()) walk(path, found);
    else if (entry.endsWith(".js")) found.push(path);
  }
  return found;
};
const bundles = walk(staticDir);
if (!bundles.length) {
  failures.push(`${staticDir} has no JavaScript bundles: nothing was built.`);
} else {
  const marker = bundles.find((path) => {
    const text = readFileSync(path, "utf8");
    return text.includes("GlobalWorkerOptions") || text.includes("pdfjs-dist") || text.includes("PDFDocumentLoadingTask");
  });
  if (marker) {
    passes.push(`pdf.js is in the bundle (${marker.replace(out + "/", "")})`);
  } else {
    failures.push("no pdf.js in any built bundle: the reader will fail to open a document. Check that pdfjs-dist is in package.json and the lockfile.");
  }
}

for (const line of passes) console.log(`  ok   ${line}`);
if (failures.length) {
  console.error("");
  for (const line of failures) console.error(`  FAIL ${line}`);
  console.error(`\ncheck-deploy: ${failures.length} problem${failures.length === 1 ? "" : "s"}. Do not deploy this build.`);
  process.exit(1);
}
console.log("\ncheck-deploy: the build is deployable.");
