/**
 * No USER-FACING route may answer 500 because a request body was malformed.
 *
 * readJson / readJsonLarge / readJsonBody THROW on a malformed body. A call
 * that lets that escape reaches the single top-level catch and answers 500,
 * which the client renders as "our servers hiccuped — wait a moment and retry".
 * That is advice that cannot work: the request will fail identically on every
 * retry, and it blames the server for the client's own fault. The honest status
 * is 400, and the fix is the non-throwing readBodyOrNull.
 *
 * SCOPE, deliberately: routes a real user's browser can reach — auth, account,
 * guest and support tickets. Admin routes are NOT in scope, because their bodies
 * come from our own admin-api, which always serialises valid JSON; converting 19
 * admin call sites right before a release would add diff and risk for a fault
 * that cannot occur in practice. Widening the list below is a one-line change
 * if that ever stops being true.
 *
 * Checked PER CALL SITE, not per route: one route block can hold several body
 * reads and only some need guarding, so a block-level check either misses a
 * second unguarded read or skips the whole block because another read in it
 * already used readBodyOrNull.
 *
 * Acceptable guards, in the forms this codebase actually uses:
 *   1. readBodyOrNull instead of a throwing reader,
 *   2. `if (!body)` / `if (!body || …)` on the following lines,
 *   3. `.catch(bodyFallback(…))` attached to the call (the body is
 *      optional there — a plain `.catch(() => null)` / `({})` also
 *      swallows a BodyRefusalError, proceeding on defaults the caller
 *      never chose, and is a failure anywhere in the worker),
 *   4. an inline try/catch that answers a 4xx or rethrows the refusal.
 * All four are recognised — an audit that flags correct code stops being read.
 *
 * ── Why this reads every source file, one file at a time ────────────────────
 *
 * It used to read only index.ts. When the body readers moved to http.ts, the
 * guard it validates (readBodyOrNull) could no longer be found, so the audit
 * silently reported 1 of 7 reads guarded — a false alarm, and the opposite of
 * what it exists for. Appending the new file to one big buffer is not the fix:
 * http.ts's own helper definitions match the call-site pattern, so the walk
 * then counts a definition as a route read.
 *
 * So each file is parsed on its own. A call site is a line in that file's text;
 * a route is the nearest `url.pathname` above it *in the same file*; and a
 * helper body is resolved by looking for its declaration in whichever file
 * declares it. Calls inside the readers themselves (readJson → readJsonBody →
 * requestBodyText, readBodyOrNull → readJson) are plumbing, not call sites, and
 * are skipped by name. That keeps the audit correct as handlers move between
 * modules, without loosening what it accepts.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const IN_SCOPE = [/^\/v1\/auth\//, /^\/v1\/account/, /^\/v1\/guest\//, /^\/v1\/admin\/tickets/, /^\/v1\/support\//, /^\/v1\/sync$/];

/** The throwing readers. A read inside one of these is that reader's own
 *  plumbing, never a route that forgot a guard. readBodyOrNull is deliberately
 *  NOT here: it is a validated helper, so the read inside it is counted as one
 *  of the guarded helper reads, which is what it is. */
const READER_FUNCTIONS = new Set(["readJson", "readJsonBody", "readJsonLarge"]);

const SRC = fileURLToPath(new URL("../src/", import.meta.url));

/** Every TypeScript source the Worker ships, tests excluded. */
function sources(dir = SRC) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "__tests__") out.push(...sources(full));
    } else if (entry.name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out.sort();
}

/** One source file, split once. */
function load(file) {
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  // Top-level function ranges, by declaration line. Used to tell a helper's own
  // body from a call site, and to name the function a call sits inside.
  const functions = [];
  const decl = /^(?:export\s+)?(?:async\s+)?function\s+(\w+)\s*\(/;
  for (let i = 0; i < lines.length; i++) {
    const match = decl.exec(lines[i]);
    if (match) functions.push({ name: match[1], start: i, end: lines.length });
  }
  for (let i = 0; i < functions.length - 1; i++) functions[i].end = functions[i + 1].start;
  return { file, lines, functions };
}

const files = sources().map(load);

/** The function a line sits inside, if any. */
function enclosingFunction(file, idx) {
  let found = null;
  for (const fn of file.functions) {
    if (fn.start <= idx && idx < fn.end) found = fn;
  }
  return found;
}

/** The route string nearest above `idx`, for a readable failure message. */
function routeFor(file, idx) {
  for (let i = idx; i >= 0 && i > idx - 400; i--) {
    const m = /url\.pathname === "([^"]+)"|path === "([^"]+)"|path\.startsWith\("([^"]+)"\)|pathUnder\((?:url\.pathname|path), "([^"]+)"\)/.exec(file.lines[i]);
    if (m) return m[1] ?? m[2] ?? m[3] ?? m[4];
  }
  return "(unresolved)";
}

/** The body of a named function, from whichever file declares it. */
function functionBody(name) {
  for (const file of files) {
    const fn = file.functions.find((candidate) => candidate.name === name);
    if (fn) return file.lines.slice(fn.start, fn.end).join("\n");
  }
  return "";
}

const CALL = /await (readJsonLarge|readJsonBody|readJson)\(request(?:,\s*[^)]+)?\)/;
const failures = [];
const unresolved = [];
let checked = 0;
let checkedHelpers = 0;

const GUARDED_HELPERS = new Map([
  ["readBodyOrNull", /try\s*\{\s*return await readJson\(request\);\s*\}\s*catch\s*\(error\)\s*\{[\s\S]*?rethrowBodyRefusal\(error\);[\s\S]*?return null;/s],
  ["readTelemetryBody", /try\s*\{[\s\S]*?await readJsonBody\(request, TELEMETRY_BODY_MAX_BYTES\)[\s\S]*?catch[\s\S]*?BodyRefusalError[\s\S]*?status: 400/],
  ["handleSupportThreadsList", /const body = await readJsonBody\(request, SUPPORT_BODY_MAX_BYTES\)\.catch\(bodyFallback\(null\)\);/],
  ["handleSupportTicketsStatus", /const body = await readJsonBody\(request, SUPPORT_BODY_MAX_BYTES\)\.catch\(bodyFallback\(null\)\);/],
  ["handleSupportTicketCreate", /try\s*\{\s*body = await readJsonBody\(request, TICKET_BODY_MAX_BYTES\);\s*\}\s*catch[\s\S]*?BodyRefusalError[\s\S]*?400,/],
]);

const validatedHelpers = new Set();
for (const [name, guard] of GUARDED_HELPERS) {
  const body = functionBody(name);
  const reads = [...body.matchAll(new RegExp(CALL.source, "g"))];
  if (reads.length !== 1 || !guard.test(body)) {
    failures.push(`${name} must contain exactly one body read and an explicit 4xx/null guard`);
  } else {
    validatedHelpers.add(name);
  }
}

for (const file of files) {
  const { lines } = file;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const call = CALL.exec(line);
    if (!call) continue;

    // The readers call each other. That is their implementation, not a route.
    const owner = enclosingFunction(file, i);
    if (owner && READER_FUNCTIONS.has(owner.name)) continue;

    const route = routeFor(file, i);
    // The audit reads the route string NEAREST ABOVE each call, so a handler
    // function defined far from its dispatch block (support handlers sit
    // thousands of lines from their route matches) resolves to nothing — those
    // calls must stay visible rather than silently scoping themselves out.
    if (route === "(unresolved)") {
      if (owner && validatedHelpers.has(owner.name)) {
        checkedHelpers++;
        continue;
      }
      unresolved.push(`${file.file.slice(SRC.length)} L${i + 1}: ${call[1]}`);
      continue;
    }
    if (!IN_SCOPE.some((re) => re.test(route))) continue;
    // A path.startsWith block reports its prefix; anything under it is in scope
    // only if that prefix matches.
    checked++;

    const reader = call[1];

    const attachedCatch = /await \w+\(request\)\s*\.catch\(/.test(line);
    // A following `if (!body)` only guards a reader that RETURNS null. Every
    // call this pattern matches is a THROWING reader (readBodyOrNull never
    // matches CALL), so a null check after one is not a guard at all: the throw
    // escapes before it runs. Counting it was how a broken site could pass.
    const nullGuard = false;
    const inlineCatch = new RegExp(
      `try\\s*\\{[^}]*await ${reader}\\(request(?:,\\s*[^)]+)?\\)[\\s\\S]{0,200}?catch[\\s\\S]{0,900}?\\b4\\d\\d\\b`,
    ).test([lines[i - 2] ?? "", lines[i - 1] ?? "", line, ...lines.slice(i + 1, i + 14)].join("\n"));

    if (attachedCatch || nullGuard || inlineCatch) continue;

    failures.push(
      `${route} (${file.file.slice(SRC.length)} L${i + 1}) calls the throwing ${reader} with no guard — a malformed body answers 500`,
    );
  }
}

// A refusal swallowed anywhere — not only on user-facing routes —
// proceeds on defaults: reindex-all, publish-with-defaults, delete-
// every-subscription. The plain fallback catch and the bare try/catch
// swallow around a body reader are therefore failures worker-wide.
const SWALLOW = [
  /\breadJson(?:Large|Body)?\([^)]*\)\.catch\(\(\) =>/,
  /try \{[^}]*\breadJson(?:Large|Body)?\([^}]*\} catch \{[^}]*\}/,
];
for (const file of files) {
  // The seam's clone reads only resolve scope; a refused clone
  // classifies as no cohort and the route's own read of the original
  // re-raises the refusal before any action, so nothing proceeds on
  // defaults there. Every other file is held to the rule.
  if (file.file.endsWith("seam-identities.ts")) continue;
  const text = file.lines.join("\n");
  for (const pattern of SWALLOW) {
    for (const match of text.matchAll(new RegExp(pattern.source, "g"))) {
      failures.push(`${file.file.slice(SRC.length)} swallows a body refusal: ${match[0].slice(0, 110)}`);
    }
  }
}

// The side workers are seams of their own: the AI worker holds the
// provider keys (round 86 found it reading bodies with bare
// request.json() — duplicate keys last-wins, unbounded — while the
// main worker refused) and the email relay holds the Gmail account,
// where a duplicate "to" mailed the second address and a duplicate
// "idempotencyKey" read as no key (round 87). Both must read through
// the shared bounded reader with their own known fields and rethrow
// the refusal to their entry, never collapse it into the
// malformed-body null.
for (const [label, readerCall] of [
  ["ai-worker", /readBoundedJson\(request, MAX_BODY_BYTES, AI_KNOWN_FIELDS\)/],
  ["email-worker", /readBoundedJson\(request, MAX_REQUEST_BYTES, EMAIL_KNOWN_FIELDS\)/],
]) {
  const sideIndex = readFileSync(
    fileURLToPath(new URL(`../../${label}/src/index.ts`, import.meta.url)),
    "utf8",
  );
  if (/request\.json\(\)/.test(sideIndex)) {
    failures.push(`${label}/src/index.ts reads a body with bare request.json() — duplicates last-wins, unbounded`);
  }
  if (!readerCall.test(sideIndex)) {
    failures.push(`${label}/src/index.ts must read bodies through readBoundedJson with its known fields`);
  }
  if (!/if \(error instanceof BodyRefusalError\) throw error;/.test(sideIndex)) {
    failures.push(`${label}/src/index.ts must rethrow a body refusal, not swallow it into null`);
  }
}

// Round 88 closed the last bare body reads inside the main worker:
// the voice relay's /prepare (a duplicate "funding"/"maxSeconds"
// read last-value-wins against the bill and the ceiling the object
// exists to enforce), the MCP exam ctx (req.json() where the web
// admin path it claims to mirror refuses), and the voice client's
// wire frames. No shipped source may read a request body bare again;
// comment lines naming the old shape are not reads.
for (const file of files) {
  for (let i = 0; i < file.lines.length; i++) {
    const line = file.lines[i];
    const trimmed = line.trimStart();
    if (trimmed.startsWith("//") || trimmed.startsWith("*")) continue;
    if (/\b(?:request|req)\.json\(\)/.test(line)) {
      failures.push(`${file.file.slice(SRC.length)} L${i + 1} reads a body with bare request.json() — duplicates last-wins, unbounded`);
    }
  }
}
{
  const relay = readFileSync(new URL("../src/voice-relay.ts", import.meta.url), "utf8");
  if (!/readBoundedJson\(request, MAX_PREPARE_BYTES, VOICE_KNOWN_FIELDS\)/.test(relay)) {
    failures.push("voice-relay.ts must read /prepare through readBoundedJson with its known fields");
  }
  if (!/error instanceof BodyRefusalError/.test(relay)) {
    failures.push("voice-relay.ts must answer a body refusal as itself, not swallow it into Bad session");
  }
  const examTools = readFileSync(new URL("../src/mcp/exam-tools.ts", import.meta.url), "utf8");
  if (!/readJson: \(req\) => readJson\(req\)/.test(examTools)) {
    failures.push("mcp/exam-tools.ts must give exam routes the web path's readJson, not a bare read");
  }
  const voiceProtocol = readFileSync(new URL("../src/voice-protocol.ts", import.meta.url), "utf8");
  if (!/safeParseJSON\(raw, 32, VOICE_FRAME_FIELDS\)/.test(voiceProtocol)) {
    failures.push("voice-protocol.ts must read client frames through safeParseJSON with its known fields");
  }
}

// Round 89: the sync OCC token is the same refusal shape on a
// different channel. A present-but-unreadable token used to drop
// (Number() + NaN filter on the headers, a filtering sanitize on the
// MCP argument, a finite check at the seam) and the push went through
// unconditionally — the overwrite the guard exists to prevent. All
// three doors must read the token through the strict parser.
{
  const index = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  if (!/parseSyncSinceHeaders\(request\.headers\)/.test(index)) {
    failures.push("index.ts must read sync OCC headers through parseSyncSinceHeaders");
  }
  if (/!isNaN\(since\)/.test(index)) {
    failures.push("index.ts drops an unreadable sync OCC token instead of refusing");
  }
  const studentTools = readFileSync(new URL("../src/mcp/student-tools.ts", import.meta.url), "utf8");
  if (!/parseSinceByKind\(raw\)/.test(studentTools) || /sanitizeSince/.test(studentTools)) {
    failures.push("mcp/student-tools.ts must read sinceByKind through parseSinceByKind, not a filtering sanitize");
  }
  const syncStore = readFileSync(new URL("../src/sync-store.ts", import.meta.url), "utf8");
  if (!/parseSinceByKind\(opts\.sinceByKind\)/.test(syncStore)) {
    failures.push("sync-store.ts must validate sinceByKind at the shared push seam");
  }
}

// Round 90: the MCP JSON-RPC envelope is the same refusal shape one
// layer out. A tools/call with no id (or id: null) used to run the
// tool and suppress the response, and a non-object arguments ran it
// on defaults. The envelope must be validated before dispatch, and
// the id-less-means-notification shortcut must not come back.
{
  const rpc = readFileSync(new URL("../src/mcp/rpc.ts", import.meta.url), "utf8");
  if (!/envelopeRefusal\(entry\)/.test(rpc)) {
    failures.push("mcp/rpc.ts must validate the JSON-RPC envelope through envelopeRefusal before dispatch");
  }
  if (/entry\.id === undefined \|\| entry\.id === null/.test(rpc)) {
    failures.push("mcp/rpc.ts treats a missing/null id as a notification for every method instead of refusing");
  }
  if (/arguments \?\? \{\}/.test(rpc)) {
    failures.push("mcp/rpc.ts replaces present-but-invalid arguments with defaults instead of refusing");
  }
}

// Round 91: the MCP batch is the envelope's last ambiguous shape.
// Entries dispatched as they were validated, so a batch whose later
// entry was refused had already executed its earlier tools/call
// entries (a whole-batch retry then ran them twice), and two entries
// sharing one id both executed and answered under that id. The batch
// must be validated whole — envelope and unique ids — before any
// entry dispatches.
{
  const rpc = readFileSync(new URL("../src/mcp/rpc.ts", import.meta.url), "utf8");
  if (!/batchRefusals\(ctx, entries\)/.test(rpc)) {
    failures.push("mcp/rpc.ts must validate the whole batch through batchRefusals before dispatch");
  }
  if (!/duplicate id/.test(rpc)) {
    failures.push("mcp/rpc.ts must refuse a batch whose entries repeat an id");
  }
  // Round 92: the preflight must also cover the refusals dispatch
  // raises deterministically (unknown/out-of-scope tool or prompt,
  // non-object arguments, unknown method), through the same helpers
  // dispatch throws from — otherwise a batch ending in a typo still
  // executes its earlier entries before the refusal is discovered.
  if (!/dispatchRefusal\(ctx, entry/.test(rpc)) {
    failures.push("mcp/rpc.ts batch preflight must include dispatchRefusal, not just the envelope");
  }
  if (!/checkToolCall\(ctx, req\.params\)/.test(rpc) || !/checkPromptGet\(ctx, req\.params\)/.test(rpc)) {
    failures.push("mcp/rpc.ts dispatch must throw from the same checkToolCall/checkPromptGet the preflight reads");
  }
}

if (failures.length) {
  console.error("audit:body-readers — FAILED\n");
  for (const f of failures) console.error(`  ${f}`);
  console.error(`\n${failures.length} failure(s) of ${checked} in-scope body reads`);
  process.exit(1);
}
if (unresolved.length) {
  console.error("audit:body-readers — WARNING (route could not be resolved; kept out of scope by accident once, keep this list short)");
  for (const u of unresolved) console.error(`  ${u}`);
}
console.log(`OK  - all ${checked} user-facing body reads and ${checkedHelpers} validated helper reads are guarded; none can answer 500 on a bad body (${unresolved.length} unresolved out of scope)`);
