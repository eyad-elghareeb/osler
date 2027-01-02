#!/usr/bin/env node
/**
 * The docs drift audit actually fails on drift —
 * `npm run test:docs-drift`.
 *
 * WHAT THIS PROVES: audit-docs-drift.mjs, pointed at a fixture root
 * with `--root`, passes on a faithful copy of the key docs and then
 * fails — naming the diverging line — when one copy of the
 * content-authoring guide is edited without the other. An audit that
 * only ever passes would let the two copies drift apart silently,
 * which is the failure the audit exists to catch.
 *
 * The fixture copies only the files the audit reads; every other
 * backticked repo path the docs reference is stubbed into existence,
 * because path existence is the audit's other job and is already
 * exercised against the real tree by `npm run audit:docs-drift`.
 */
const CLAIM = "runs: audit-docs-drift.mjs against a fixture root, checking a faithful copy passes and a one-sided guide edit fails";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, appendFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const AUDIT = join(ROOT, "scripts", "audit-docs-drift.mjs");
const failures = [];
const check = (name, ok, detail = "") => {
  if (!ok) failures.push(`${name}${detail ? `: ${detail}` : ""}`);
};

/* Files the audit reads for content, copied verbatim. */
const COPIED = [
  "AGENTS.md",
  ".github/CONTRIBUTING.md",
  "docs/contributing.md",
  "docs/SELF-HOSTING.md",
  "docs/overview.md",
  "docs/admin-guide.md",
  "docs/skills/osler-content-authoring.md",
  "skills/osler-content-authoring/SKILL.md",
  "package.json",
  "cloudflare/worker/package.json",
  "public/osler.config.json",
  "src/lib/osler/config.ts",
  "src/lib/osler/themes.ts",
];
const KEY_DOCS = COPIED.slice(0, 6);

const fixture = mkdtempSync(join(tmpdir(), "osler-docs-drift-"));
try {
  for (const path of COPIED) {
    mkdirSync(join(fixture, dirname(path)), { recursive: true });
    copyFileSync(join(ROOT, path), join(fixture, path));
  }
  /* Stub every other referenced path (and the i18n dictionaries, whose
   * existence is all the audit checks) so the fixture is a tree the
   * audit can pass on. A path that is an ancestor of another becomes
   * a directory; the rest become empty files. */
  const referenced = new Set(
    ["en", "ar", "en-admin", "ar-admin", "en-walkthrough", "ar-walkthrough"]
      .map((dict) => `src/lib/osler/i18n/${dict}.ts`),
  );
  const PATH_RE = /`((?:src|docs|scripts|public|cloudflare|skills|\.github|native-instance-manager|plugins|crates)\/[^`\s]+)`/g;
  for (const doc of KEY_DOCS) {
    for (const match of readFileSync(join(ROOT, doc), "utf8").matchAll(PATH_RE)) {
      const raw = match[1].replace(/[.,;:)]+$/, "");
      if (/[<>\*\[\]{}…$]/.test(raw)) continue;
      referenced.add(raw.split(/[:#]/)[0]);
    }
  }
  const paths = [...referenced].filter((path) => !existsSync(join(fixture, path)));
  for (const path of paths) {
    const isAncestor = paths.some((other) => other !== path && other.startsWith(`${path.replace(/\/$/, "")}/`));
    if (isAncestor || path.endsWith("/")) {
      mkdirSync(join(fixture, path), { recursive: true });
    } else {
      mkdirSync(join(fixture, dirname(path)), { recursive: true });
      writeFileSync(join(fixture, path), "");
    }
  }

  const run = () => spawnSync(process.execPath, [AUDIT, "--root", fixture], { encoding: "utf8" });

  const clean = run();
  check("faithful fixture passes", clean.status === 0, clean.stderr || clean.stdout);

  appendFileSync(join(fixture, "docs/skills/osler-content-authoring.md"), "One-sided edit.\n");
  const diverged = run();
  check("one-sided guide edit fails", diverged.status !== 0, diverged.stdout);
  check(
    "failure names the diverging line",
    diverged.stderr.includes("bodies diverge") && diverged.stderr.includes("One-sided edit."),
    diverged.stderr,
  );
} finally {
  rmSync(fixture, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`test-docs-drift: ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}
console.log("ok: docs drift audit passes a faithful fixture and fails a one-sided guide edit");
