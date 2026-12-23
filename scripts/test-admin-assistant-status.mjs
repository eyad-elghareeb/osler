#!/usr/bin/env node
/**
 * The admin assistant's waiting line - `npm run test:admin-assistant-status`.
 *
 * While a turn runs, the window says what it is doing: thinking, then the
 * readable name of the tool that is executing. That claim rests on three
 * things a screenshot cannot prove:
 *
 *   - the NDJSON status lines parse into exactly a phase and a tool name,
 *     and a line carrying arguments (or anything else) has them stripped
 *     before they can reach the screen;
 *   - every tool in the worker's catalogue has a label in both admin
 *     dictionaries, so the line never falls back to a raw identifier for a
 *     tool that exists;
 *   - a tool with no label yet still humanises instead of going blank;
 *   - the proposal preview parses into capped, known-shape rows (a worker
 *     that predates it sends none and the card falls back to raw arguments),
 *     every preview kind and note code is translated in both dictionaries,
 *     and the raw arguments the card shows have credential-shaped fields
 *     and data-URI payloads redacted.
 *
 * The protocol module is loaded directly (Node strips the types), so what
 * runs here is the same code the browser runs. The catalogue and the
 * dictionaries are read as source, the way the worker's own tests re-derive
 * their lists, so the three cannot drift apart quietly.
 */
const CLAIM =
  "runs: the assistant status-line parser and tool-label lookup, and reads the worker tool catalogue against both admin dictionaries";
import { readFileSync } from "node:fs";

const protocol = await import(
  new URL("../src/components/osler/admin/admin-assistant-protocol.ts", import.meta.url).href
);
const {
  parseAssistantStreamLine,
  assistantToolLabelKey,
  humanizeToolName,
  LABELLED_ASSISTANT_TOOLS,
  parseAssistantPreview,
  redactProposalArgsForDisplay,
  ASSISTANT_PREVIEW_NOTE_CODES,
} = protocol;

const failures = [];
const check = (ok, label) => {
  if (!ok) failures.push(label);
};
const eq = (actual, expected, label) => {
  const same = JSON.stringify(actual) === JSON.stringify(expected);
  if (!same) failures.push(`${label}\n    expected ${JSON.stringify(expected)}\n    got      ${JSON.stringify(actual)}`);
};

/* ── 1. The wire ──────────────────────────────────────────────────────── */

eq(
  parseAssistantStreamLine('{"type":"status","phase":"thinking"}'),
  { type: "status", activity: { phase: "thinking" } },
  "a thinking line parses",
);
eq(
  parseAssistantStreamLine('{"type":"status","phase":"tool","tool":"list_review_queue","kind":"read"}'),
  { type: "status", activity: { phase: "tool", tool: "list_review_queue", kind: "read" } },
  "a tool line parses with its name and kind",
);

// Arguments on a status line are stripped, not rendered: the waiting line
// names the tool and nothing the tool was asked about.
const stripped = parseAssistantStreamLine(
  '{"type":"status","phase":"tool","tool":"get_ticket","kind":"read","args":{"ticketId":"t-secret-1"}}',
);
eq(
  stripped,
  { type: "status", activity: { phase: "tool", tool: "get_ticket", kind: "read" } },
  "a status line carrying arguments keeps only the name and kind",
);
check(!JSON.stringify(stripped).includes("t-secret-1"), "no argument value survives parsing");

eq(
  parseAssistantStreamLine('{"type":"result","result":{"kind":"content","content":"Done.","toolCalls":[]}}'),
  { type: "result", result: { kind: "content", content: "Done.", toolCalls: [] } },
  "the closing result line parses",
);
eq(
  parseAssistantStreamLine('{"type":"error","status":403,"error":"The admin assistant is turned off","code":"ai_off"}'),
  { type: "error", error: "The admin assistant is turned off", status: 403 },
  "a closing error line parses with its status",
);

// Noise on the stream breaks nothing.
for (const noise of [
  "",
  "   ",
  "data: [DONE]",
  "not json at all",
  '{"type":"status","phase":"tool","tool":"Bad Name!","kind":"read"}',
  '{"type":"status","phase":"tool","tool":"list_tickets","kind":"sideways"}',
  '{"type":"status","phase":"dreaming"}',
  '{"type":"mystery"}',
  '{"type":"result","result":"a string is not a result"}',
  "42",
  "null",
]) {
  eq(parseAssistantStreamLine(noise), null, `noise parses to nothing: ${JSON.stringify(noise)}`);
}

/* ── 2. Labels for the whole catalogue, in both languages ────────────── */

const toolsSource = readFileSync(new URL("../cloudflare/worker/src/mcp/tools.ts", import.meta.url), "utf8");
const catalogue = [...toolsSource.matchAll(/^\s+name: "([a-z][a-z0-9_]*)",$/gm)].map((match) => match[1]);
check(catalogue.length >= 60, `the catalogue was actually read (${catalogue.length} tools)`);

const dictionaries = {
  en: readFileSync(new URL("../src/lib/osler/i18n/en-admin.ts", import.meta.url), "utf8"),
  ar: readFileSync(new URL("../src/lib/osler/i18n/ar-admin.ts", import.meta.url), "utf8"),
};
for (const tool of catalogue) {
  check(LABELLED_ASSISTANT_TOOLS.has(tool), `${tool} is in the labelled set`);
  eq(assistantToolLabelKey(tool), `admin.assistant.tool.${tool}`, `${tool} resolves to its label key`);
  for (const [lang, source] of Object.entries(dictionaries)) {
    check(source.includes(`"admin.assistant.tool.${tool}":`), `${tool} has a ${lang} label`);
  }
}
for (const tool of LABELLED_ASSISTANT_TOOLS) {
  check(catalogue.includes(tool), `labelled tool ${tool} still exists in the catalogue`);
}
for (const [lang, source] of Object.entries(dictionaries)) {
  check(source.includes('"admin.assistant.thinking":'), `the thinking line has a ${lang} label`);
  check(source.includes('"admin.assistant.runningTool":'), `the running-tool fallback has a ${lang} label`);
}

/* ── 3. The fallback for a tool nobody labelled yet ──────────────────── */

eq(assistantToolLabelKey("some_future_tool"), null, "an unlabelled tool has no label key");
eq(humanizeToolName("some_future_tool"), "Some future tool", "an unlabelled tool still humanises");
eq(humanizeToolName("list_review_queue"), "List review queue", "humanising drops the underscores");
eq(humanizeToolName("Bad Name!"), "", "a name that is not a tool name humanises to nothing");

/* ── 4. The proposal preview ──────────────────────────────────────────── */

eq(
  parseAssistantPreview({
    kind: "update",
    changes: [{ label: "config.siteName", before: "Osler", after: "Osler Two" }],
    notes: [{ code: "moreChanges", count: 3 }],
    currentAvailable: true,
  }),
  {
    kind: "update",
    changes: [{ label: "config.siteName", before: "Osler", after: "Osler Two" }],
    notes: [{ code: "moreChanges", count: 3 }],
    currentAvailable: true,
  },
  "a preview parses with its rows and notes",
);
eq(parseAssistantPreview(undefined), null, "no preview from an older worker parses to null");
eq(parseAssistantPreview({ kind: "sideways", changes: [] }), null, "an unknown preview kind is dropped");
eq(
  parseAssistantPreview({
    kind: "delete",
    changes: [{ label: "pack", before: "Cardiology", after: null }, { nope: true }, "junk"],
    notes: [{ code: "irreversible" }, { code: "inventedNote" }],
    currentAvailable: "yes",
  }),
  {
    kind: "delete",
    changes: [{ label: "pack", before: "Cardiology", after: null }],
    notes: [{ code: "irreversible" }],
    currentAvailable: false,
  },
  "malformed rows and unknown notes are dropped, not rendered",
);

for (const kind of ["create", "update", "delete", "action"]) {
  for (const [lang, source] of Object.entries(dictionaries)) {
    check(source.includes(`"admin.assistant.preview.${kind}":`), `preview kind ${kind} has a ${lang} label`);
  }
}
for (const code of ASSISTANT_PREVIEW_NOTE_CODES) {
  for (const [lang, source] of Object.entries(dictionaries)) {
    check(
      source.includes(`"admin.assistant.preview.note.${code}":`),
      `preview note ${code} has a ${lang} label`,
    );
  }
}
for (const key of ["before", "after", "hidden", "changed", "currentUnavailable", "rawArguments"]) {
  for (const [lang, source] of Object.entries(dictionaries)) {
    check(source.includes(`"admin.assistant.preview.${key}":`), `preview ${key} has a ${lang} label`);
  }
}

const redacted = redactProposalArgsForDisplay({
  title: "Cardiology",
  apiKey: "secret-value",
  nested: { continueToken: "tok-secret", keep: "visible" },
  assets: [{ path: "images/ecg.png", dataUri: `data:image/png;base64,${"A".repeat(4000)}` }],
});
const redactedText = JSON.stringify(redacted);
check(!redactedText.includes("secret-value"), "a credential field is redacted in the raw arguments");
check(!redactedText.includes("tok-secret"), "a continue token is redacted in the raw arguments");
check(!redactedText.includes("A".repeat(100)), "a data-URI payload is redacted in the raw arguments");
check(redactedText.includes("Cardiology"), "ordinary arguments stay readable for audit");
check(redactedText.includes("images/ecg.png"), "asset paths stay readable for audit");

/* The wider credential shapes, the depth cap, and the changed flag. */
let deepArgs = { apiKey: "deep-secret-value" };
for (let level = 0; level < 12; level += 1) deepArgs = { [`level${level}`]: deepArgs };
const wideRedacted = JSON.stringify(
  redactProposalArgsForDisplay({
    signingKey: "signing-secret",
    accessKey: "access-secret",
    key: "content-files/qbank/cardiology/questions.json",
    auth: "auth-secret",
    bearer: "bearer-secret",
    sessionId: "session-secret",
    author: "Cardiology Author",
    deep: deepArgs,
  }),
);
for (const secret of ["signing-secret", "access-secret", "auth-secret", "bearer-secret", "session-secret", "deep-secret-value"]) {
  check(!wideRedacted.includes(secret), `a ${secret.split("-")[0]} field is redacted in the raw arguments`);
}
check(wideRedacted.includes("content-files/qbank/cardiology/questions.json"), "the published-file key stays readable for audit");
check(wideRedacted.includes("Cardiology Author"), "author is not auth");
eq(
  parseAssistantPreview({
    kind: "update",
    changes: [{ label: "config.banner", before: "same…", after: "same…", changed: true }],
    notes: [{ code: "liveCopyUnavailable" }],
    currentAvailable: false,
  })?.changes[0]?.changed,
  true,
  "a changed flag survives parsing so the row is not context",
);

if (failures.length) {
  console.error(`admin assistant status test: ${failures.length} failed`);
  for (const failure of failures) console.error("  - " + failure);
  process.exit(1);
}
console.log(
  `admin assistant status test: status lines parse clean, ${catalogue.length} tools labelled in both languages, preview rows and redaction hold`,
);
