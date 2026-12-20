#!/usr/bin/env node
/**
 * The config invariant, checked against the built artifact.
 *
 * The site must ship the instance's public config and must not ship the config
 * document. Both halves matter and they fail in opposite directions:
 *
 *   - A build with no baked config deploys an instance whose branding, engine
 *     toggles, API URL and Turnstile site key are all the upstream defaults:
 *     sign-in and sync are simply off, and nothing in the deploy complains.
 *   - A build that still contains `out/osler.config.json` publishes the admin
 *     document at `/osler.config.json` to anyone who asks, which is the exact
 *     leak this work exists to close.
 *
 * So the check reads the artifact, not the source:
 *   1. `out/osler.config.json` must not exist;
 *   2. some first-load chunk must contain the baked public config, identified
 *      by this instance's own site name next to the schema marker.
 *
 * Called by both deploy paths — `scripts/deploy-pages.mjs` (Pages) and
 * `cloudflare/worker/scripts/deploy.mjs` (worker-only hosting, which uploads
 * `out/` as assets) — so neither can ship a build that skips it.
 *
 *   node scripts/check-built-config.mjs [--out out]
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function walkJs(dir, found = []) {
  if (!existsSync(dir)) return found;
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    const stat = statSync(path);
    if (stat.isDirectory()) walkJs(path, found);
    else if (entry.endsWith(".js")) found.push(path);
  }
  return found;
}

/**
 * @returns {{ ok: boolean, failures: string[], passes: string[] }}
 */
export function checkBuiltConfig({ root = ROOT, outDir = join(root, "out") } = {}) {
  const failures = [];
  const passes = [];

  if (!existsSync(outDir) || !statSync(outDir).isDirectory()) {
    return { ok: false, failures: [`no build at ${outDir}: run \`npm run build\` before deploying`], passes };
  }

  // 1. The config document must not be in the artifact.
  const served = join(outDir, "osler.config.json");
  if (existsSync(served)) {
    failures.push(
      `${served} is in the build: the deployed site would serve the instance config at /osler.config.json. Run \`npm run build\` (its last step strips the file).`,
    );
  } else {
    passes.push(`${served} is absent`);
  }

  // 2. The public config must be baked into a shipped chunk.
  let siteName = "";
  try {
    const source = JSON.parse(readFileSync(join(root, "public", "osler.config.json"), "utf8"));
    siteName = typeof source?.site?.name === "string" ? source.site.name : "";
  } catch {
    failures.push("public/osler.config.json is missing or unreadable: the build had no instance config to bake in.");
  }

  const chunks = walkJs(join(outDir, "_next", "static"));
  if (!chunks.length) {
    failures.push(`${join(outDir, "_next", "static")} has no JavaScript: the build is incomplete.`);
  } else if (siteName) {
    // Next inlines `process.env.NEXT_PUBLIC_OSLER_CONFIG` as a JS string
    // literal, so the JSON's quotes are backslash-escaped in the chunk bytes.
    const plain = `"name":"${siteName}"`;
    const escaped = JSON.stringify(plain).slice(1, -1);
    const hit = chunks.find((file) => {
      const text = readFileSync(file, "utf8");
      return text.includes("schemaVersion") && (text.includes(escaped) || text.includes(plain));
    });
    if (hit) {
      passes.push(`the public config is baked into ${relative(outDir, hit)}`);
    } else {
      failures.push(
        `no shipped chunk carries the baked public config for "${siteName}": the site would boot on upstream defaults (sign-in and sync off). Run \`npm run build\` and deploy its output.`,
      );
    }
  }

  return { ok: failures.length === 0, failures, passes };
}

const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (invokedDirectly) {
  const index = process.argv.indexOf("--out");
  const outDir = index >= 0 ? process.argv[index + 1] : join(ROOT, "out");
  const { ok, failures, passes } = checkBuiltConfig({ outDir });
  for (const line of passes) console.log(`ok   ${line}`);
  for (const line of failures) console.error(`FAIL ${line}`);
  process.exit(ok ? 0 : 1);
}
