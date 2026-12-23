#!/usr/bin/env node
/**
 * Search + export inside the admin assistant's conversation:
 * `npm run test:admin-assistant-transcript`.
 *
 * The risks are silent ones: a match offset that drifts highlights the wrong
 * characters while looking like it works, a wrap-around that lands one past
 * the end strands the admin, and an export that drops a turn (or invents
 * one) is only noticed after the file is shared. The pure logic is pinned
 * below; the wiring is asserted at source level - client-side only, both
 * dictionaries carrying the new keys.
 */
const CLAIM =
  "runs: the bundled transcript search, highlight and export logic, and reads the window source for the wiring and both dictionaries for the keys";
void CLAIM;
import { readFileSync } from "node:fs";
import { runNpx } from "./lib/npx.mjs";
import { createRequire } from "node:module";

const OUT = "out/.admin-assistant-transcript.cjs";
runNpx([
  "esbuild",
  "src/components/osler/admin/admin-assistant-transcript.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  `--outfile=${OUT}`,
  "--alias:@=./src",
  "--log-level=error",
]);
const {
  findTranscriptMatches,
  stepMatchIndex,
  highlightSegments,
  buildTranscriptExport,
  transcriptExportFilename,
} = createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}\n    expected ${b}\n    got      ${a}`);
};
const ok = (cond, label) => {
  if (!cond) failures.push(label);
};

const messages = [
  { id: "m1", role: "user", content: "Any tickets about Login?" },
  { id: "m2", role: "assistant", content: "Two login tickets, one about billing.", tools: [{ name: "list_tickets", kind: "read", ok: true }] },
  { id: "m3", role: "assistant", content: "", tools: [{ name: "update_config", kind: "write", ok: false }] },
  { id: "m4", role: "user", content: "شكرًا، وماذا عن التذاكر؟" },
];

/* ── finding ────────────────────────────────────────────────────────── */

const login = findTranscriptMatches(messages, "login");
eq(login.map((m) => [m.index, m.messageId]), [[0, "m1"], [1, "m2"]], "case-insensitive, across messages, in reading order");
eq(messages[0].content.slice(login[0].start, login[0].end), "Login", "offsets slice the matched text, original case kept");
eq(findTranscriptMatches(messages, "  login  ").length, 2, "the query is trimmed");
eq(findTranscriptMatches(messages, ""), [], "an empty query matches nothing");
eq(findTranscriptMatches(messages, "   "), [], "a whitespace query matches nothing");
eq(findTranscriptMatches(messages, "absent"), [], "no occurrence, no matches");
eq(findTranscriptMatches(messages, "التذاكر").map((m) => m.messageId), ["m4"], "Arabic text is searchable");
eq(
  findTranscriptMatches([{ id: "x", role: "user", content: "aaa" }], "aa").length,
  1,
  "matches never overlap",
);
eq(
  findTranscriptMatches([{ id: "x", role: "user", content: "İstanbul istanbul" }], "istanbul").length,
  1,
  "a length-changing lowercase falls back to exact matching instead of drifting offsets",
);

/* ── stepping ───────────────────────────────────────────────────────── */

eq(stepMatchIndex(0, 3, 1), 1, "next advances");
eq(stepMatchIndex(2, 3, 1), 0, "next wraps past the end");
eq(stepMatchIndex(0, 3, -1), 2, "previous wraps past the start");
eq(stepMatchIndex(-1, 3, 1), 0, "from nowhere, next is the first");
eq(stepMatchIndex(-1, 3, -1), 2, "from nowhere, previous is the last");
eq(stepMatchIndex(0, 0, 1), -1, "no matches, no position");

/* ── highlighting ───────────────────────────────────────────────────── */

const segments = highlightSegments(messages[1].content, login.filter((m) => m.messageId === "m2"));
eq(segments.map((s) => s.text).join(""), messages[1].content, "segments rebuild the message exactly");
eq(segments.filter((s) => s.matchIndex !== null).map((s) => [s.text, s.matchIndex]), [["login", 1]], "the match segment carries its global index");
eq(highlightSegments("plain", []), [{ text: "plain", matchIndex: null }], "no matches, one plain segment");

/* ── export ─────────────────────────────────────────────────────────── */

const labels = {
  title: "Admin assistant",
  you: "You",
  assistant: "Admin assistant",
  tools: "Tools used",
  toolRead: "read",
  toolWrite: "write",
  toolFailed: "(failed)",
  exportedAt: "Exported 22 Dec 2026",
};

const markdown = buildTranscriptExport(messages, "markdown", labels);
ok(markdown.startsWith("# Admin assistant\n\n_Exported 22 Dec 2026_\n"), "markdown opens with title and export time");
ok(markdown.includes("## You\n\nAny tickets about Login?"), "the admin's turn is a headed section");
ok(markdown.includes("> Tools used: read: list_tickets"), "tools used are listed under the turn");
ok(markdown.includes("## Admin assistant\n\n> Tools used: write: update_config (failed)"), "a tool-only turn still exports, failure marked");
ok(markdown.endsWith("\n") && !markdown.endsWith("\n\n"), "one trailing newline");

const text = buildTranscriptExport(messages, "text", labels);
ok(text.startsWith("Admin assistant\nExported 22 Dec 2026\n"), "plain text opens with title and export time");
ok(text.includes("You:\nAny tickets about Login?"), "plain text labels the admin's turn");
ok(text.includes("[Tools used: write: update_config (failed)]"), "plain text lists tools too");
ok(!text.includes("#"), "plain text carries no markdown");

eq(
  buildTranscriptExport([{ id: "e", role: "assistant", content: "  " }], "markdown", { ...labels, exportedAt: "" }),
  "# Admin assistant\n",
  "an empty turn exports nothing, and an omitted timestamp leaves no gap",
);
eq(transcriptExportFilename("markdown", new Date(2026, 11, 22, 23, 8)), "osler-admin-assistant-20261222-2308.md", "markdown filename, padded");
eq(transcriptExportFilename("text", new Date(2026, 0, 2, 3, 4)), "osler-admin-assistant-20260102-0304.txt", "text filename, padded");

/* ── wiring ─────────────────────────────────────────────────────────── */

const windowSource = readFileSync("src/components/osler/admin/admin-assistant-window.tsx", "utf8");
const transcriptSource = readFileSync("src/components/osler/admin/admin-assistant-transcript.ts", "utf8");
ok(windowSource.includes("downloadBlob"), "export downloads through the shared blob helper");
ok(!/fetch\(|aiApi/.test(transcriptSource), "search/export logic makes no network call - it never leaves the session");
for (const key of ["search", "searchPlaceholder", "searchCount", "searchNoResults", "export", "exportMarkdown", "exportText"]) {
  for (const dict of ["en-admin", "ar-admin"]) {
    ok(
      readFileSync(`src/lib/osler/i18n/${dict}.ts`, "utf8").includes(`"admin.assistant.${key}"`),
      `${dict} carries admin.assistant.${key}`,
    );
  }
}

if (failures.length) {
  console.error(`admin-assistant-transcript test: ${failures.length} failed`);
  for (const failure of failures) console.error("  - " + failure);
  process.exit(1);
}
console.log("admin-assistant-transcript test: find, step, highlight and export all hold");
