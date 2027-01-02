#!/usr/bin/env node
/**
 * Plugin boundary guard — `npm run audit:plugin-boundaries`.
 *
 * The rule (Eyad, 2027-01-01): ALL of a plugin's code and page
 * shape/UI live inside plugins/<name>/ only. Core (src/, scripts/,
 * cloudflare/, docs/, public/) and the host runtime (plugins/_host/)
 * may contain only the universal connection/base: mounting a surface,
 * checking install state, the declarative manifest system, and the
 * documented exceptions below.
 *
 * This guard scans every tracked text file outside a plugin's own
 * folder for plugin-specific terms. A mention is allowed only when
 * scripts/plugin-boundaries-allowlist.json records it with a category
 * and a hit-count ratchet: a NEW file mentioning a plugin, or a
 * recorded file mentioning it MORE, fails. Lower counts when code
 * moves into the plugin folder; never raise one to silence this —
 * move the code, or record a real exception with its category.
 *
 * Documented universal-exception categories:
 *   host-connection  core/host mounting or gating a plugin surface
 *                    (import, install check, registry entry). No page
 *                    shape, styles or behaviour may hide here.
 *   i18n-dictionary  plugin UI strings in the host EN/AR dictionaries.
 *                    The dictionary is the host mechanism; splitting it
 *                    per plugin needs a host i18n registration API.
 *   worker-backend   the Worker's plugin platform + per-plugin server
 *                    endpoints (Anki export, webhook dispatch). Plugins
 *                    are client-side; the server half is host code.
 *   worker-test / worker-migration
 *                    Worker tests, and applied D1 migrations (immutable
 *                    history; never edited to satisfy this guard).
 *   route-shell      Next.js routes must live under src/app; the shell
 *                    only mounts the plugin's own component.
 *   docs-catalog     README/docs catalogues naming every plugin, and
 *                    press-kit screenshots under docs/assets/.
 *   host-test        host-level tests/e2e/audits that exercise a plugin
 *                    through the host (plugin-owned tests live in
 *                    plugins/<name>/tests/).
 *   host-tooling     build/CSP/validator tooling that must name plugin
 *                    domains, assets or manifest rules.
 *   host-config      package.json scripts, .gitignore, tsconfig paths.
 *   public-asset     files Next serves from public/ (copied there at
 *                    build time from the plugin folder where the
 *                    plugin owns the source).
 *   cross-plugin     one plugin naming another (reviewed case by case).
 *
 * The calculator plugin is out of scope here (its owning lane guards
 * it): plugins/calculator/ is not scanned and calculator terms are
 * not matched. Its remaining host entries (plugin-page branch,
 * local-purge entry, settings section) move with that lane.
 *
 * Regenerate the allowlist after a deliberate move:
 *   node scripts/audit-plugin-boundaries.mjs --write-allowlist
 * then review the diff — every added line needs a category above.
 *
 * CLAIM: runs: the term scan over tracked text files outside each
 * plugin's folder, failing on unrecorded or grown plugin mentions.
 */
const CLAIM = "runs: the term scan over tracked text files outside each plugin's folder, failing on unrecorded or grown plugin mentions";
void CLAIM;
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ALLOWLIST_PATH = join(ROOT, "scripts/plugin-boundaries-allowlist.json");

// Plugin-specific terms. Deliberately specific: generic words that are
// also core features (walkthrough "spotlight", "tracker", "epsilon")
// are not matched — only shapes that name the plugin itself.
const PLUGINS = {
  anki: /anki/gi,
  excalidraw: /excalidraw/gi,
  "google-translate": /google[-_ ]?translate/gi,
  "my-content": /my[-_ ]?content/gi,
  "notion-library": /notion/gi,
  pomodoro: /pomodoro/gi,
  spotlight: /osler\.spotlight|@plugins\/spotlight|SpotlightBar/gi,
  "study-tracker": /study[-_ ]?tracker/gi,
  upsilon: /upsilon|numworks|graphCalc/gi,
  urworld: /urworld|nbme/gi,
  "voice-dictation": /voice[-_ ]?dictation|tinyasr|DictationButton/gi,
  webhooks: /webhook/gi,
};

const BINARY = /\.(webp|png|jpe?g|gif|ico|wasm|woff2?|ttf|otf|mp3|mp4|zip|pdf)$/i;
const SELF = new Set([
  "scripts/audit-plugin-boundaries.mjs",
  "scripts/plugin-boundaries-allowlist.json",
]);

function trackedFiles() {
  try {
    return execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" })
      .split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

function categoryFor(path) {
  if (path.startsWith("cloudflare/worker/migrations/")) return "worker-migration";
  if (path.startsWith("cloudflare/") && path.includes("__tests__")) return "worker-test";
  if (path.startsWith("cloudflare/")) return "worker-backend";
  if (path.startsWith("src/lib/osler/i18n/")) return "i18n-dictionary";
  if (path.startsWith("src/app/")) return "route-shell";
  if (path.startsWith("docs/") || path.endsWith(".md") || path.startsWith("skills/")) return "docs-catalog";
  if (path.startsWith("public/")) return "public-asset";
  if (path === "package.json" || path === ".gitignore" || path === "tsconfig.json") return "host-config";
  if (path.startsWith("scripts/e2e/") || /^scripts\/(test|audit)-/.test(path)) return "host-test";
  if (path.startsWith("scripts/")) return "host-tooling";
  if (path.startsWith("plugins/_host/")) return "host-connection";
  if (path.startsWith("plugins/_schema/")) return "host-tooling";
  if (/^plugins\/[^/]+\/manifest\.json$/.test(path)) return "host-connection";
  if (path.startsWith("plugins/")) return "cross-plugin";
  return "host-connection";
}

function scan() {
  const found = new Map(); // `${path}\0${plugin}` -> {path, plugin, hits}
  for (const path of trackedFiles()) {
    if (SELF.has(path) || BINARY.test(path)) continue;
    if (path.startsWith("plugins/calculator/")) continue;
    if (path === "package-lock.json") continue;
    const own = path.match(/^plugins\/([^/]+)\//)?.[1];
    let text;
    try {
      text = readFileSync(join(ROOT, path), "utf8");
    } catch {
      continue;
    }
    if (text.includes("\0")) continue;
    for (const [plugin, pattern] of Object.entries(PLUGINS)) {
      if (own === plugin) continue;
      const hits = text.match(pattern)?.length ?? 0;
      if (hits > 0) found.set(`${path}\0${plugin}`, { path, plugin, hits });
    }
  }
  return [...found.values()].sort((a, b) =>
    a.path.localeCompare(b.path) || a.plugin.localeCompare(b.plugin));
}

const found = scan();

if (process.argv.includes("--write-allowlist")) {
  const entries = found.map(({ path, plugin, hits }) => ({
    path, plugin, max: hits, category: categoryFor(path),
  }));
  writeFileSync(ALLOWLIST_PATH, `${JSON.stringify(entries, null, 1)}\n`);
  console.log(`plugin-boundaries allowlist written: ${entries.length} entries`);
  process.exit(0);
}

if (!existsSync(ALLOWLIST_PATH)) {
  console.error("plugin-boundaries: allowlist missing; run with --write-allowlist and review it");
  process.exit(1);
}
const allowlist = JSON.parse(readFileSync(ALLOWLIST_PATH, "utf8"));
const allowed = new Map(allowlist.map((e) => [`${e.path}\0${e.plugin}`, e]));
const failures = [];
for (const { path, plugin, hits } of found) {
  const entry = allowed.get(`${path}\0${plugin}`);
  if (!entry) {
    failures.push(
      `${path} mentions plugin "${plugin}" (${hits}x) outside plugins/${plugin}/. ` +
      `Move the code/page shape into plugins/${plugin}/, or record a documented ` +
      `exception in scripts/plugin-boundaries-allowlist.json (see categories in this file).`,
    );
  } else if (hits > entry.max) {
    failures.push(
      `${path} mentions plugin "${plugin}" ${hits}x, above its recorded ratchet ${entry.max} ` +
      `(${entry.category}). Move the new code into plugins/${plugin}/ instead of raising the count.`,
    );
  }
}
// A stale entry (file moved/deleted, mention gone) silently re-allows
// a future file at that path to mention the plugin up to the recorded
// count, so the ratchet only shrinks if stale entries fail here.
for (const entry of allowlist) {
  if (!found.some((f) => f.path === entry.path && f.plugin === entry.plugin)) {
    failures.push(
      `${entry.path} no longer mentions plugin "${entry.plugin}": remove its stale ` +
      `allowlist entry (scripts/plugin-boundaries-allowlist.json) so the ratchet shrinks.`,
    );
  }
}
if (failures.length) {
  console.error(`FAIL audit-plugin-boundaries (${failures.length}):\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
console.log(
  `plugin-boundaries ok: ${found.length} recorded mentions across ` +
  `${new Set(found.map((f) => f.path)).size} files, none unrecorded, grown or stale`,
);
