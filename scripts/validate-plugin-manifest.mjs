#!/usr/bin/env node
/**
 * Validate an Osler plugin manifest (and optionally its source index)
 * before publishing it to a GitHub-raw plugin source.
 *
 * Read-only and offline: it never fetches the manifest URL. The Worker
 * re-validates everything at preview/install time and verifies the
 * SHA-256 in the source index against the fetched manifest bytes; this
 * script exists so a maker catches schema mistakes before pushing.
 *
 * Usage:
 *   node scripts/validate-plugin-manifest.mjs <manifest.json> [--index <index.json>] [--json]
 *   node scripts/validate-plugin-manifest.mjs --help
 *
 * Exit codes: 0 valid, 1 invalid, 2 usage error.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const PERMISSIONS = new Set([
  "content.read", "content.readPaid", "export.anki", "export.content",
  "import.content", "plugin.data", "plugin.settings", "ui.action",
  "ui.page", "network.declared", "webhooks.send", "notifications.send",
  "ai.provider",
]);
const SLOTS = new Set([
  "question.actions", "flashcard.actions", "dashboard.widgets",
  "navigation", "settings.sections", "command.palette",
  "lesson.toolbar", "admin.cohortTabs",
]);
const EVENTS = new Set([
  "plugin.installed", "plugin.updated", "plugin.enabled",
  "plugin.disabled", "plugin.action", "anki.exported",
  "content.published", "user.registered",
]);
const TRUST = new Set(["first-party", "reviewed", "community"]);
const OFFLINE = new Set(["online-only", "cache", "queue", "crdt"]);

function help() {
  console.log(`Validate an Osler plugin manifest before publishing.

Usage:
  node scripts/validate-plugin-manifest.mjs <manifest.json> [--index <index.json>] [--json]
  node scripts/validate-plugin-manifest.mjs --help

Examples:
  node scripts/validate-plugin-manifest.mjs docs/examples/plugins/example-source/manifest.json
  node scripts/validate-plugin-manifest.mjs manifest.json --index index.json --json

Read-only, offline. Exit 0 = valid, 1 = invalid, 2 = usage error.
See docs/plugins.md for the manifest and source-index schema.`);
}

function isRecord(v) { return !!v && typeof v === "object" && !Array.isArray(v); }
function localized(v) {
  return isRecord(v) && typeof v.en === "string" && v.en.trim()
    && typeof v.ar === "string" && v.ar.trim();
}

export function validateManifest(m) {
  const errors = [];
  if (!isRecord(m)) return ["manifest must be a JSON object"];
  if (typeof m.id !== "string" || !/^[a-z0-9][a-z0-9._-]{1,126}[a-z0-9]$/.test(m.id)) {
    errors.push("id must be lowercase dot/dash/underscore, 3-128 chars");
  }
  if (typeof m.version !== "string" || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(m.version)) {
    errors.push("version must be semver (x.y.z)");
  }
  if (m.apiVersion !== 1) errors.push("apiVersion must be 1");
  if (!localized(m.name)) errors.push("name needs non-empty en and ar");
  if (!localized(m.description)) errors.push("description needs non-empty en and ar");
  if (typeof m.author !== "string" || !m.author.trim()) errors.push("author is required");
  if (typeof m.license !== "string" || !m.license.trim()) errors.push("license is required");
  if (!TRUST.has(m.trust)) errors.push("trust must be first-party, reviewed or community");
  const permissions = Array.isArray(m.permissions) ? m.permissions : [];
  if (!Array.isArray(m.permissions)) errors.push("permissions must be an array");
  for (const p of permissions) if (!PERMISSIONS.has(p)) errors.push(`unknown permission: ${p}`);
  const domains = Array.isArray(m.networkDomains) ? m.networkDomains : [];
  if (!Array.isArray(m.networkDomains)) errors.push("networkDomains must be an array");
  if (domains.length > 20) errors.push("networkDomains max 20");
  for (const d of domains) {
    if (typeof d !== "string" || !/^[a-z0-9.-]+$/.test(d) || d.includes("*")) {
      errors.push(`invalid network domain: ${d}`);
    }
  }
  if (domains.length && !permissions.includes("network.declared")) {
    errors.push("networkDomains require the network.declared permission");
  }
  if (!isRecord(m.offline) || !OFFLINE.has(m.offline.mode)) {
    errors.push("offline.mode must be online-only, cache, queue or crdt");
  }
  if (m.storageQuotaBytes !== undefined
    && (!Number.isSafeInteger(m.storageQuotaBytes) || m.storageQuotaBytes < 0 || m.storageQuotaBytes > 1024 * 1024)) {
    errors.push("storageQuotaBytes must be 0..1048576");
  }
  const c = isRecord(m.contributes) ? m.contributes : {};
  for (const action of Array.isArray(c.actions) ? c.actions : []) {
    if (!SLOTS.has(action.slot)) errors.push(`unknown action slot: ${action.slot}`);
    if (!localized(action.label)) errors.push(`action ${action.id ?? "?"} label needs en and ar`);
  }
  if ((c.actions?.length ?? 0) && !permissions.includes("ui.action")) {
    errors.push("actions require the ui.action permission");
  }
  for (const page of Array.isArray(c.pages) ? c.pages : []) {
    if (!localized(page.label)) errors.push(`page ${page.id ?? "?"} label needs en and ar`);
  }
  if ((c.pages?.length ?? 0) && !permissions.includes("ui.page")) {
    errors.push("pages require the ui.page permission");
  }
  for (const event of Array.isArray(c.webhookEvents) ? c.webhookEvents : []) {
    if (!EVENTS.has(event)) errors.push(`unknown webhook event: ${event}`);
  }
  if ((c.webhookEvents?.length ?? 0) && !permissions.includes("webhooks.send")) {
    errors.push("webhookEvents require the webhooks.send permission");
  }
  return errors;
}

export function validateIndex(index, manifest, manifestBytes) {
  const errors = [];
  if (!isRecord(index) || index.version !== 1 || !Array.isArray(index.plugins)) {
    return ["index must be {version:1, plugins:[...]}"];
  }
  if (index.plugins.length > 200) errors.push("index max 200 plugins");
  const seen = new Set();
  for (const entry of index.plugins) {
    if (seen.has(entry.id)) errors.push(`duplicate plugin id in index: ${entry.id}`);
    seen.add(entry.id);
    if (typeof entry.id === "string" && entry.id.startsWith("osler.")) {
      errors.push(`external sources may not use reserved osler.* ids: ${entry.id}`);
    }
    if (typeof entry.manifestUrl !== "string"
      || !entry.manifestUrl.startsWith("https://raw.githubusercontent.com/")) {
      errors.push(`manifestUrl must be GitHub raw: ${entry.manifestUrl}`);
    }
    if (typeof entry.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
      errors.push(`sha256 must be lowercase hex: ${entry.id}`);
    }
  }
  if (manifest && manifestBytes) {
    const entry = index.plugins.find((e) => e.id === manifest.id);
    if (!entry) errors.push(`manifest ${manifest.id} is not listed in the index`);
    else {
      if (entry.version !== manifest.version) errors.push("index version does not match manifest version");
      const digest = createHash("sha256").update(manifestBytes).digest("hex");
      if (entry.sha256 !== digest) errors.push(`index sha256 does not match manifest bytes (expected ${digest})`);
    }
  }
  return errors;
}

function main(argv) {
  if (argv.includes("--help") || argv.includes("-h")) { help(); return 0; }
  const json = argv.includes("--json");
  const indexAt = argv.indexOf("--index");
  const indexPath = indexAt >= 0 ? argv[indexAt + 1] : null;
  const positional = argv.filter((a, i) => !a.startsWith("--") && (indexAt < 0 || i !== indexAt + 1));
  if (positional.length !== 1 || (indexAt >= 0 && !indexPath)) {
    console.error("usage: validate-plugin-manifest.mjs <manifest.json> [--index <index.json>] [--json]");
    return 2;
  }
  let manifestBytes; let manifest;
  try {
    manifestBytes = readFileSync(positional[0]);
    manifest = JSON.parse(manifestBytes.toString("utf8"));
  } catch (error) {
    const errors = [`cannot read/parse manifest: ${error.message}`];
    console.log(json ? JSON.stringify({ ok: false, errors }) : errors.join("\n"));
    return 1;
  }
  let errors = validateManifest(manifest);
  if (indexPath) {
    try {
      const index = JSON.parse(readFileSync(indexPath, "utf8"));
      errors = errors.concat(validateIndex(index, manifest, manifestBytes));
    } catch (error) {
      errors.push(`cannot read/parse index: ${error.message}`);
    }
  }
  const ok = errors.length === 0;
  if (json) console.log(JSON.stringify({ ok, pluginId: manifest.id ?? null, version: manifest.version ?? null, errors }));
  else console.log(ok ? `OK ${manifest.id} ${manifest.version}` : errors.map((e) => `FAIL ${e}`).join("\n"));
  return ok ? 0 : 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = main(process.argv.slice(2));
}
