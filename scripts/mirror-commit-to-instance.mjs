/**
 * Mirror ONE osler commit into osler-mu61.
 *
 * The two repos have no merge base, so a commit cannot be cherry-picked — its
 * changed files are ported and committed separately on the instance's own
 * history. Files listed in check-instance-parity.mjs's EXPECTED_DIFFERENT are
 * never copied; the script prints what it skipped so the change gets re-applied
 * by hand instead of being silently overwritten.
 *
 * Usage:
 *   node scripts/mirror-commit-to-instance.mjs <commit>          # dry run
 *   node scripts/mirror-commit-to-instance.mjs <commit> --apply
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The upstream tree is the repository this script lives in. */
const OSLER = process.env.OSLER_ROOT ?? resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** The instance is a separate checkout, and there is no honest guess for where
 *  it is on someone's disk: it has to be given. */
const MU61 = process.env.MU61_ROOT;
if (!MU61) {
  console.error("MU61_ROOT must point at the instance checkout to mirror into.");
  process.exit(2);
}
const APPLY = process.argv.includes("--apply");

/** Per-instance files that must never be overwritten by a mirror. */
const INSTANCE_OWNED = ["package.json", "cloudflare/worker/wrangler.toml", ".github/workflows/ci.yml"];

/** Upstream-only paths: an instance deliberately does not carry the desktop
 *  admin app or its release, so a mirror must not put them back. Prefixes end
 *  in "/" and match a directory. */
const UPSTREAM_ONLY = ["tauri-admin/", ".github/workflows/release.yml"];

const git = (repo, args) =>
  execFileSync("git", args, { cwd: repo, encoding: "utf8", maxBuffer: 1 << 28 });

const rev = process.argv[2];
if (!rev) {
  console.error("usage: node scripts/mirror-commit-to-instance.mjs <commit> [--apply]");
  process.exit(2);
}

const subject = git(OSLER, ["log", "-1", "--format=%s", rev]).trim();
const files = git(OSLER, ["diff-tree", "--no-commit-id", "--name-only", "-r", rev])
  .split("\n")
  .filter(Boolean);

if (!files.length) {
  console.log(`${rev} touches no files — nothing to mirror.`);
  process.exit(0);
}

console.log(`mirroring ${rev.slice(0, 8)}  ${subject}`);
console.log(`  ${files.length} file(s)\n`);

const copied = [];
const skipped = [];
for (const f of files) {
  if (INSTANCE_OWNED.includes(f)) {
    skipped.push(f);
    console.log(`  SKIP (instance-owned)  ${f}`);
    continue;
  }
  if (UPSTREAM_ONLY.some((prefix) => f === prefix || f.startsWith(prefix))) {
    skipped.push(f);
    console.log(`  SKIP (upstream only)   ${f}`);
    continue;
  }
  const dest = join(MU61, f);
  if (!existsSync(join(OSLER, f))) {
    // Deleted in osler — mirror the deletion.
    skipped.push(f);
    console.log(`  DELETE                  ${f}`);
    if (APPLY) execFileSync("git", ["rm", "-q", "--", f], { cwd: MU61, stdio: "inherit" });
    continue;
  }
  const content = readFileSync(join(OSLER, f), "utf8");
  if (existsSync(dest) && readFileSync(dest, "utf8") === content) {
    console.log(`  no change               ${f}`);
    continue;
  }
  if (!APPLY) {
    console.log(`  would copy              ${f}`);
    continue;
  }
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, content);
  copied.push(f);
  console.log(`  copied                  ${f}`);
}

if (skipped.length) {
  console.log(`\n${skipped.length} file(s) need a manual, instance-specific edit:`);
  for (const f of skipped) console.log(`  ${f}`);
}
if (!APPLY) {
  console.log("\n(dry run — pass --apply to write)");
  process.exit(0);
}
if (!copied.length) {
  console.log("\nnothing to commit on the instance.");
  process.exit(0);
}

execFileSync("git", ["add", "--", ...copied], { cwd: MU61, stdio: "inherit" });
console.log(`\nstaged ${copied.length} file(s) in ${MU61} — commit with:`);
console.log(`  git -C ${MU61} commit -m "<subject>"`);
