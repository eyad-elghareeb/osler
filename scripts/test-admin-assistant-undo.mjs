#!/usr/bin/env node
/**
 * The admin assistant's undo offer - `npm run test:admin-assistant-undo`.
 *
 * After a confirmed reversible action, the worker answers with an inverse
 * proposal and the window shows an Undo button that opens its confirmation
 * card. The claims a screenshot cannot prove:
 *
 *   - the client accepts an undo offer only for the allowlisted reversible
 *     actions, with the allowlisted inverse - an offer claiming to undo a
 *     delete, or to undo a publish by deleting, is dropped, not rendered;
 *   - an expired or malformed offer is dropped the same way;
 *   - the client's allowlist mirrors the worker's, re-derived from both
 *     sources, so the two cannot drift apart quietly;
 *   - the undo strings exist in both admin dictionaries.
 *
 * The protocol module is loaded directly (Node strips the types), so what
 * runs here is the same code the browser runs.
 */
const CLAIM =
  "runs: the assistant undo-offer parser, and reads the worker undo allowlist against the client's mirror and both admin dictionaries";
import { readFileSync } from "node:fs";

const protocol = await import(
  new URL("../src/components/osler/admin/admin-assistant-protocol.ts", import.meta.url).href
);
const { parseUndoProposal, UNDO_INVERSE_TOOLS } = protocol;

const failures = [];
const check = (ok, label) => {
  if (!ok) failures.push(label);
};
const eq = (actual, expected, label) => {
  const same = JSON.stringify(actual) === JSON.stringify(expected);
  if (!same) failures.push(`${label}\n    expected ${JSON.stringify(expected)}\n    got      ${JSON.stringify(actual)}`);
};

const NOW = 1_700_000_000_000;
const offer = (overrides = {}) => ({
  kind: "proposal",
  token: "signed.token",
  tool: "unpublish_content",
  args: { id: "pack-1" },
  summary: "Retract a published object back to draft (id: pack-1)",
  call: { name: "unpublish_content", arguments: { id: "pack-1" } },
  undoOf: "publish_content",
  expiresAt: NOW + 60_000,
  ...overrides,
});

/* ── 1. A well-formed offer for a reversible action ───────────────────── */

eq(parseUndoProposal(offer(), NOW), offer(), "a publish undo offer parses");
eq(
  parseUndoProposal(
    offer({
      tool: "update_ticket",
      args: { id: "ticket-1", status: "open", expectedVersion: 3 },
      call: { name: "update_ticket", arguments: { id: "ticket-1", status: "open", expectedVersion: 3 } },
      undoOf: "update_ticket",
    }),
    NOW,
  )?.tool,
  "update_ticket",
  "a ticket undo offer parses",
);

/* ── 2. Offers outside the allowlist are dropped ──────────────────────── */

// The worker never mints these; if a response claims one anyway, the
// window shows no button for it.
for (const [label, value] of [
  ["undoing a delete", offer({ undoOf: "delete_content_object" })],
  ["undoing a config overwrite", offer({ undoOf: "update_config", tool: "update_config", call: { name: "update_config", arguments: {} } })],
  ["undoing a publish by deleting", offer({ tool: "delete_content_object", call: { name: "delete_content_object", arguments: { id: "pack-1" } } })],
  ["undoing an unpublish by unpublishing again", offer({ undoOf: "unpublish_content" })],
  ["a reply-bearing ticket undo shape", offer({ undoOf: "update_ticket" })],
]) {
  eq(parseUndoProposal(value, NOW), null, `${label} is refused`);
}

/* ── 3. Malformed and expired offers are dropped ──────────────────────── */

for (const [label, value] of [
  ["null", null],
  ["a string", "undo please"],
  ["no token", offer({ token: "" })],
  ["not a proposal", offer({ kind: "content" })],
  ["args not an object", offer({ args: ["pack-1"] })],
  ["call naming another tool", offer({ call: { name: "publish_content", arguments: { id: "pack-1" } } })],
  ["no summary", offer({ summary: "" })],
  ["expired", offer({ expiresAt: NOW - 1 })],
  ["expiring exactly now", offer({ expiresAt: NOW })],
  ["no expiry", offer({ expiresAt: undefined })],
]) {
  eq(parseUndoProposal(value, NOW), null, `${label} is refused`);
}

/* ── 4. The client's allowlist mirrors the worker's ───────────────────── */

const workerSource = readFileSync(new URL("../cloudflare/worker/src/ai-assistant.ts", import.meta.url), "utf8");
const workerBlock = workerSource.match(/export const UNDO_INVERSE_TOOLS[^=]*= \{([^}]*)\}/);
check(!!workerBlock, "the worker allowlist was found in source");
const workerMap = {};
for (const match of (workerBlock?.[1] ?? "").matchAll(/([a-z_]+): "([a-z_]+)"/g)) {
  workerMap[match[1]] = match[2];
}
check(Object.keys(workerMap).length >= 5, `the worker allowlist was actually read (${Object.keys(workerMap).length} actions)`);
eq({ ...UNDO_INVERSE_TOOLS }, workerMap, "the client allowlist mirrors the worker's exactly");

/* ── 5. The undo strings ship in both languages ───────────────────────── */

const dictionaries = {
  en: readFileSync(new URL("../src/lib/osler/i18n/en-admin.ts", import.meta.url), "utf8"),
  ar: readFileSync(new URL("../src/lib/osler/i18n/ar-admin.ts", import.meta.url), "utf8"),
};
for (const key of ["admin.assistant.undo", "admin.assistant.undoDismiss", "admin.assistant.undoNote", "admin.assistant.undoProposalTitle"]) {
  for (const [lang, source] of Object.entries(dictionaries)) {
    check(source.includes(`"${key}":`), `${key} has a ${lang} label`);
  }
}

if (failures.length) {
  console.error(`admin assistant undo test: ${failures.length} failed`);
  for (const failure of failures) console.error("  - " + failure);
  process.exit(1);
}
console.log(
  `admin assistant undo test: offers parse only inside the ${Object.keys(workerMap).length}-action allowlist, mirrored in both languages`,
);
void CLAIM;
