/**
 * Admin UX audit: destructive toasts that discard the reason.
 *
 * The worker returns an actionable message on every failure — "Forbidden",
 * "Content storage not configured", "DB write failed for content-files/qbank/x",
 * "upload exceeds the size limit". A toast carrying only "Save failed" leaves
 * an operator with a red banner and nothing to act on, and the detail is gone
 * when the toast auto-dismisses.
 *
 * Scope is deliberately narrow: a `catch` block containing a destructive
 * `toast(...)` whose text carries no error placeholder, no `description`, and
 * no `console.error`. The other ~60 catch blocks in the admin tree are
 * deliberate best-effort swallows (EPUB parsing, clipboard mirrors, permission
 * probes) that correctly return null/false with a comment explaining why, and
 * flagging those would be noise that trains people to ignore the audit.
 *
 * Usage: node scripts/audit-admin-error-surfacing.mjs [--verbose]  (exit 1 on failure)
 */

import { readFileSync, readdirSync } from "node:fs";
import { join, resolve, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BASE = join(ROOT, "src/components/osler/admin");
const VERBOSE = process.argv.includes("--verbose");

function files(dir, acc = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) files(full, acc);
    else if (/\.(ts|tsx)$/.test(e.name)) acc.push(full);
  }
  return acc;
}

/** Evidence that the failure's reason reaches the operator. Deliberately
 *  generous: an audit that flags correct code gets ignored, and then it is
 *  protecting nothing. */
const CARRIES_REASON = [
  /description:\s*(?!undefined|null)/, // a description at all
  // Any t() call with a params object — the key may be computed, and the params
  // are what carry the reason. `t("…", { kind })` on a client-side decode
  // failure and `t(key, { error: String(err) })` both qualify.
  /\bt\([^)]*,\s*\{[^}]*\}/,
  /\{\s*(errText|errorText|String\(e|String\(err)/, // {errText(err)} interpolated
  /set[A-Za-z]*(Error|Failure|Failed)\w*\(\s*e\??\.(message|status)/, // setLoadError(e?.message) — inline, not a toast
  /\bconsole\.(error|warn)\(/, // logged rather than lost
  // A caught error deliberately classified by status: the operator is told
  // which case they are in, which is the actionable part.
  /\b(error|err|e)\b[^\n]*\.status\s*===/,
];

const findings = [];
let catchCount = 0;
let toastCount = 0;

for (const file of files(BASE)) {
  const lines = readFileSync(file, "utf8").split("\n");
  lines.forEach((line, i) => {
    if (!/catch\b/.test(line)) return;
    catchCount += 1;
    const indent = line.match(/^\s*/)[0].length;
    const body = [];
    for (let j = i + 1; j < lines.length && j < i + 16; j++) {
      const ind = lines[j].match(/^\s*/)[0].length;
      if (lines[j].trim() && ind <= indent) break;
      body.push(lines[j]);
    }
    const text = body.join("\n");
    if (!/toast\s*\(/.test(text)) return;
    if (!/variant:\s*"destructive"/.test(text)) return;
    toastCount += 1;
    if (CARRIES_REASON.some((re) => re.test(text))) return;
    findings.push({
      where: `${relative(ROOT, file)}:${i + 1}`,
      body: body
        .map((b) => b.trim())
        .filter(Boolean)
        .slice(0, 4)
        .join("  "),
    });
  });
}

console.log(`scanned ${files(BASE).length} admin files · ${catchCount} catch blocks · ${toastCount} destructive toasts in catch blocks`);
if (VERBOSE) for (const f of findings) console.log(`  ! ${f.where}\n      ${f.body}`);

if (findings.length) {
  console.error(`\naudit:admin-error-surfacing — FAILED (${findings.length})\n`);
  for (const f of findings) console.error(`  ${f.where}\n      ${f.body}\n`);
  process.exit(1);
}
console.log("OK  - every destructive admin toast surfaces or logs the reason");
