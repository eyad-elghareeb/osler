#!/usr/bin/env node
/**
 * Remove the instance config document from the built site.
 *
 * `next build` copies everything in `public/` into `out/`, and the instance
 * config lives in `public/osler.config.json` because the Tauri admin app and
 * every instance tooling script writes it there. That also made it a served
 * file: `GET /osler.config.json` returned the whole admin document to anyone
 * who asked, on every deployed instance.
 *
 * The site does not need it any more. `next.config.ts` projects the config onto
 * the public schema at build time and bakes that into the bundle
 * (`NEXT_PUBLIC_OSLER_CONFIG`), and the Worker serves the live copy at
 * `GET /v1/config`. So the file is deleted here, after the export, and the
 * deployed site has no config document to fetch at all.
 *
 * Runs as the last step of `npm run build`. `--check` verifies without
 * deleting, which is what the pre-deploy check uses.
 *
 *   node scripts/strip-public-config.mjs
 *   node scripts/strip-public-config.mjs --out dist --check
 */
import { existsSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

const argOf = (name) => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
};

const out = argOf("--out") ?? "out";
const check = process.argv.includes("--check");
const configPath = join(out, "osler.config.json");

if (!existsSync(out) || !statSync(out).isDirectory()) {
  console.error(`strip-public-config: no build directory at ${out}. Run \`npm run build\` first.`);
  process.exit(2);
}

if (!existsSync(configPath)) {
  if (check) {
    console.log(`strip-public-config: OK — ${configPath} is not in the build.`);
    process.exit(0);
  }
  console.log(`strip-public-config: ${configPath} already absent.`);
  process.exit(0);
}

if (check) {
  console.error(
    `strip-public-config: ${configPath} is still in the build. The site would serve the instance config at /osler.config.json. Run \`npm run build\` again.`,
  );
  process.exit(1);
}

rmSync(configPath, { force: true });

if (existsSync(configPath)) {
  console.error(`strip-public-config: failed to delete ${configPath}.`);
  process.exit(1);
}

console.log(`strip-public-config: removed ${configPath}. The site serves no config document; the public config is baked into the bundle.`);
