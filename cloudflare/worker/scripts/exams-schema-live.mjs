// Second look at the exams schema check: run it against wrangler's own local
// D1 instead of a database this repo builds. The point is independence - the
// shape comes from a D1 that wrangler applied the migrations to, so a bug in
// our own reading of the SQL files shows up here as a disagreement.
//
//   node scripts/exams-schema-live.mjs
//
// Builds two local databases under /tmp: one with every migration applied, one
// with only 0001, and prints what the check says about each. Needs wrangler
// installed (it is a dev dependency of this package) and nothing remote.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { register } from "node:module";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const workerDir = path.join(here, "..");

register(path.join(here, "ts-extension-resolve.mjs"), import.meta.url);
const { checkExamsSchema, describeExamsSchema } = await import("../src/exams-schema.ts");

function wrangler(args) {
  return execFileSync("npx", ["--no-install", "wrangler", "d1", ...args], { cwd: workerDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** D1-shaped adapter over wrangler's own local database. */
function d1Over(persistTo) {
  return {
    prepare(sql) {
      return {
        all: async () => {
          const out = wrangler(["execute", "osler-exams", "--local", "--persist-to", persistTo, "--json", "--command", sql]);
          return { results: JSON.parse(out.slice(out.indexOf("[")))[0].results };
        },
      };
    },
  };
}

function build(dir, { upTo } = {}) {
  fs.rmSync(dir, { recursive: true, force: true });
  if (upTo) {
    const file = fs.readdirSync(path.join(workerDir, "migrations-exams")).filter((f) => f.endsWith(".sql")).sort().find((f) => f.startsWith(upTo));
    wrangler(["execute", "osler-exams", "--local", "--persist-to", dir, "--file", path.join("migrations-exams", file)]);
  } else {
    wrangler(["migrations", "apply", "osler-exams", "--local", "--persist-to", dir]);
  }
  return dir;
}

const cases = [
  ["fresh: wrangler applied every migration", build("/tmp/osler-d1-fresh")],
  ["behind: wrangler applied 0001 only", build("/tmp/osler-d1-behind", { upTo: "0001" })],
];

let failed = false;
for (const [label, dir] of cases) {
  const report = await checkExamsSchema(d1Over(dir));
  console.log(`\n== ${label}`);
  console.log(JSON.stringify(report));
  console.log(describeExamsSchema(report) ?? "(in step)");
  const wantOk = label.startsWith("fresh");
  if (report.ok !== wantOk) failed = true;
}
process.exit(failed ? 1 : 0);
