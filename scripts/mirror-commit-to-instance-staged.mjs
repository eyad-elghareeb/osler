/**
 * Mirror ONE osler commit into osler-mu61, reading each file from the
 * COMMIT rather than from osler's working tree.
 *
 * The repo's mirror-commit-to-instance.mjs copies the working tree, so
 * mirroring a series of commits in a row collapses them: the first mirror
 * writes the HEAD content of every file it touches, and the later mirrors
 * find "no change". This variant takes the file's content from the commit
 * itself, so each mirror reproduces exactly that commit — and the two
 * histories stay comparable commit by commit.
 *
 * Files listed in the instance-owned set are never copied; the script
 * prints them so the change gets re-applied by hand instead of being
 * silently overwritten.
 *
 * Usage:
 *   node scripts/mirror-commit-to-instance-staged.mjs <commit>          # dry run
 *   node scripts/mirror-commit-to-instance-staged.mjs <commit> --apply
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

/** A file's content at a commit, or null when the commit does not have it.
 *  Binary files are returned as Buffers — encoding them as UTF-8 mangles
 *  WOFF2/PNG bytes (which is how the instance's fonts got corrupted). */
const atCommit = (rev, file) => {
  try {
    const raw = execFileSync("git", ["show", `${rev}:${file}`], {
      cwd: OSLER,
      encoding: null,
      maxBuffer: 1 << 28,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return raw.includes(0) ? raw : raw.toString("utf8");
  } catch {
    return null;
  }
};

const rev = process.argv[2];
if (!rev) {
  console.error("usage: node scripts/mirror-commit-to-instance-staged.mjs <commit> [--apply]");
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
  const content = atCommit(rev, f);
  const dest = join(MU61, f);
  if (content === null) {
    // Deleted in osler at this commit — mirror the deletion.
    skipped.push(f);
    console.log(`  DELETE                  ${f}`);
    if (APPLY && existsSync(dest)) rmSync(dest);
    continue;
  }
  const same = existsSync(dest) && (Buffer.isBuffer(content)
    ? readFileSync(dest).equals(content)
    : execFileSync("git", ["show", `HEAD:${f}`], {
        cwd: MU61,
        encoding: "utf8",
        maxBuffer: 1 << 28,
        stdio: ["ignore", "pipe", "ignore"],
      }) === content);
  if (same) {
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
