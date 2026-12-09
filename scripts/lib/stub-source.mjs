/**
 * Generated-source helpers for test scripts.
 *
 * Never splice a filesystem path into generated code with "${path}" inside
 * quotes: on Windows process.cwd() is C:\Users\..., and in a JS string the
 * backslashes become escapes (\U, \t ...), so the specifier no longer resolves.
 * `requireLiteral` turns a path into a safe JS string literal (forward slashes,
 * JSON-escaped).
 */
export function requireLiteral(...parts) {
  const joined = parts.join("/").replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  return JSON.stringify(joined);
}

/** Source of the in-memory sync-helpers stub used by the P2P loopback test. */
export function helpersStubSource(root) {
  return `
    const { assertSaneTimestamps } = require(${requireLiteral(root, "src/lib/osler/sync/p2p-guard.ts")});
    exports.buildExportPayload = async () => globalThis.__helpers.exportPayload();
    exports.mergePayloadIntoStorage = async (p) => { assertSaneTimestamps(p); globalThis.__helpers.merged.push(p); };`;
}
