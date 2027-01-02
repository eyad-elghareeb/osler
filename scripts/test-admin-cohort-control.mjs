#!/usr/bin/env node
/**
 * The cohort control cannot claim a scope the server did not apply -
 * `npm run test:admin-cohort-control`.
 *
 * Source-level, like the rest of this repo's frontend guards. Each assertion is
 * one of the three rules the control exists to keep:
 *
 *   it starts on the cohort the server reports, never on "all";
 *   the selection lives in the URL, so a link keeps its filter;
 *   it carries what the last read answered for in the trigger's title (no
 *   visible label beside the dropdown - the owner hid it), and says so when
 *   the Worker reports nothing.
 *
 * Plus the two things that make those rules real rather than decorative: the
 * selection is only sent to the reads that honour it, and the Worker echoes the
 * header at one dispatch point and exposes it to the browser.
 */
/**
 * source: the cohort control's default, its URL-carried selection and its
 * answered-label wiring are matched in the control's source, and
 * cohortAnswerFor is executed over the eight cases below.
 */
// `runs:`, not `source:`: this check executes the app's own cohortAnswerFor over
// eight cases, one of them the exact defect. Calling app code is executing, and
// the rule now refuses a source: claim on a script that does it - the pass line
// looked identical either way, which is why the rule is a lint rather than a
// thing to remember.
const CLAIM =
  "runs: cohortAnswerFor, resolveWorkspaceCohort, seam prefix, echo mismatch and href cohort cases, plus workspace/switcher wiring as source facts";
import { readFileSync, mkdtempSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { build } from "esbuild";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const CONTROL = "src/components/osler/admin/cohort-control.tsx";
const API = "src/components/osler/admin/admin-api.ts";
const TRANSPORT = "src/components/osler/admin/admin-api/transport.ts";
const COHORT = "src/components/osler/admin/admin-api/cohort.ts";
const WORKER = "cloudflare/worker/src/index.ts";
const HTTP = "cloudflare/worker/src/http.ts";
const CLASSIFICATION = "cloudflare/worker/src/admin-cohort.ts";

const read = (p) => readFileSync(p, "utf8");
const control = read(CONTROL);
const api = read(API);
const transport = read(TRANSPORT);
const cohortModule = read(COHORT);
const failures = [];
const check = (ok, message) => { if (!ok) failures.push(message); };

/* ── 1. Workspace resolution: grant batch wins, never "all"/shared ─────── */
const workspace = read("src/components/osler/admin/cohort-workspace.tsx");
check(workspace.includes("resolveWorkspaceCohort({"),
  "the landing workspace must resolve through the one pure rule");
check(!workspace.includes('"all"') || workspace.includes('never "all"'),
  "the workspace must never offer an all-batches scope");
check(workspace.includes("probeWorkspaceCohort<AdminCohortsAnswer>(target)"),
  "a switch must probe the target through the seam before the label moves");
check(workspace.includes("switchToken") && workspace.includes("switchToken.current !== token"),
  "rapid switching must be race-safe: a stale probe result is discarded");
check(workspace.includes('key={workspace.selected') === false,
  "the remount key lives in the shell, not the workspace hook");
check(read("src/components/osler/admin/admin-shell.tsx").includes("key={workspace.selected"),
  "switching must remount the page subtree so old-batch state cannot survive");
check(control.includes('role="listbox"') && control.includes('aria-haspopup="listbox"'),
  "the super-admin switcher must be a real listbox");
check(control.includes("data-cohort-locked") && control.includes("admin.workspace.locked"),
  "a cohort admin must see a locked batch identity, not no control");
check(!control.includes("hidden md:flex"),
  "the switcher must be visible in the top bar on phones too");
/* Phone geometry: search + account sit after the trigger (96px of chrome
 * past its end edge), so a 288px end-anchored menu starts at vw-384 —
 * off-screen at 375/360/320px, mirrored in RTL. The bar menu must anchor
 * to the viewport under the top bar on phones and only hang from the
 * trigger from sm up, where there is room. */
check(control.includes("fixed inset-x-3 top-[calc(3rem+var(--osler-top-inset,0px)+0.375rem)]")
  && control.includes("sm:absolute sm:inset-x-auto sm:end-0"),
  "the phone switcher menu must anchor to the viewport, not the trigger's end edge");

/* ── 2. The selection lives in the URL, explicitly ──────────────────────── */
check(workspace.includes("useSearchParams") && workspace.includes('params.set("cohort", cohort)'),
  "the workspace must be spelled out as ?cohort= in the URL");
check(workspace.includes("replaceUrl(target, false)"),
  "switching must drop other params that could reference the old batch");

/* ── 3. Seam binding + echo hard-fail ───────────────────────────────────── */
check(transport.includes("withWorkspaceScope(withCohortSelection(path, selection, method), selection)"),
  "every admin request, writes included, must carry the /c/<batch>/ seam");
check(/const requested = withCohortSelection\(path, selection, method\);/.test(transport) === false,
  "selection is applied inside scopedAdminPath, once, with the method");
check(transport.includes("ADMIN_SCOPE_MISMATCH_EVENT") && transport.includes("cohortEchoMismatch(echo, selection, path, method)"),
  "an echo contradicting the workspace must hard-fail, not render");
check(transport.includes("probeWorkspaceCohort"),
  "the switch probe must exist in transport");

/* ── 4. The selection only reaches the reads that honour it ─────────────── */
check(cohortModule.includes("COHORT_SCOPED_READS = /^\\/v1\\/admin\\/(question-banks|qbank-analysis|content|users|invites|exams|badges|question-flags)"),
  "only the reads that honour the parameter may receive the cohort selection");
check(!/\|stats\||\|audit\||\|health\|/.test(cohortModule),
  "a read that ignores the parameter must not be given the selection");
check(/recordCohortEcho\(path, echo,/.test(transport),
  "every admin response's echo must be recorded");
check(/window\.location\.pathname/.test(transport),
  "the echo must record the page the read was made on, not only the API path");

/* ── 6. The label decision, executed ──────────────────────────────────────── */
// Source matching cannot see whether the control says "another screen's
// answer" about its own read, so the decision is bundled and run: the two
// facts are separate, and this is the assertion that keeps them so.
const outfile = join(mkdtempSync(join(tmpdir(), "cohort-echo-")), "cohort.mjs");
await build({
  entryPoints: [join(ROOT, COHORT)],
  bundle: true,
  format: "esm",
  outfile,
  logLevel: "silent",
});
const { cohortAnswerFor, resolveWorkspaceCohort, withWorkspaceScope, cohortEchoMismatch, withCohortParam, workspaceCohortId, withCohortSelection, workspaceWriteRefusal, isInstanceDoorAdminPath } = await import(pathToFileURL(outfile).href);
const echo = (page, cohort = "cohort-a") => ({ path: "/v1/admin/users", page, cohort, at: 1 });
const labelCases = [
  ["its own read on the same screen answers with that cohort", echo("/admin/users"), "/admin/users", "cohort-a"],
  ["a nested route counts as the same screen", echo("/admin/users/123"), "/admin/users", "cohort-a"],
  ["a trailing slash on either side is the same screen", echo("/admin/users/"), "/admin/users", "cohort-a"],
  ["a read made on another screen is not this screen's answer", echo("/admin/exams"), "/admin/users", null],
  ["an echo with no page recorded cannot be claimed", echo(null), "/admin/users", null],
  ["no echo at all is not this screen's answer", null, "/admin/users", null],
  ["the server answering all is reachable", echo("/admin/users", "all"), "/admin/users", "all"],
  ["the server answering instance is reachable", echo("/admin/users", "instance"), "/admin/users", "instance"],
];
for (const [label, e, pathname, expected] of labelCases) {
  const actual = cohortAnswerFor(e, pathname);
  check(actual === expected, `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

/* ── 6b. Workspace rules, executed ──────────────────────────────────────── */
const resolveCases = [
  ["grant admin lands in grant batch, not membership/shared", { requested: null, cohorts: ["batch-61", "batch-62"], current: "shared", global: false, grantBatches: ["batch-62"] }, "batch-62"],
  ["grant admin tampered ?cohort= is ignored", { requested: "batch-61", cohorts: ["batch-61", "batch-62"], current: "batch-61", global: false, grantBatches: ["batch-62"] }, "batch-62"],
  ["grant admin honours own batch in URL", { requested: "batch-62", cohorts: ["batch-61", "batch-62"], current: "shared", global: false, grantBatches: ["batch-61", "batch-62"] }, "batch-62"],
  ["super honours valid ?cohort=", { requested: "batch-61", cohorts: ["batch-61", "batch-62"], current: "batch-62", global: true, grantBatches: [] }, "batch-61"],
  ["super ?cohort=all never aggregates", { requested: "all", cohorts: ["batch-61", "batch-62"], current: "batch-62", global: true, grantBatches: [] }, "batch-62"],
  ["super shared current falls to first batch", { requested: null, cohorts: ["batch-61"], current: "shared", global: true, grantBatches: [] }, "batch-61"],
  ["no batches resolves null", { requested: null, cohorts: [], current: "shared", global: true, grantBatches: [] }, null],
];
for (const [label, input, expected] of resolveCases) {
  const actual = resolveWorkspaceCohort(input);
  check(actual === expected, `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
check(withWorkspaceScope("/v1/admin/users", "batch-62") === "/c/batch-62/v1/admin/users", "seam prefix binds the request");
check(withWorkspaceScope("/c/batch-62/v1/admin/users", "batch-62") === "/c/batch-62/v1/admin/users", "seam prefix is idempotent");
check(withWorkspaceScope("/v1/admin/users", "all") === "/v1/admin/users", "all is never a workspace seam");
check(workspaceCohortId("shared") === null && workspaceCohortId("all") === null, "shared/all are not workspaces");
check(cohortEchoMismatch("batch-61", "batch-62") === true, "echo of another batch mismatches");
check(cohortEchoMismatch("all", "batch-62") === true, "echo all over a workspace mismatches");
check(cohortEchoMismatch("batch-62", "batch-62") === false, "echo of the workspace matches");
check(cohortEchoMismatch("instance", "batch-62") === false, "instance-classified reads do not mismatch");
check(cohortEchoMismatch(null, "batch-62") === false, "missing echo is not proof of mismatch");
check(withCohortParam("/admin/users?id=1", "batch-62") === "/admin/users?id=1&cohort=batch-62", "href keeps params and gains cohort");
check(withCohortParam("/admin/dashboard#health", "batch-62") === "/admin/dashboard?cohort=batch-62#health", "href keeps hash after cohort");
/* No silent all-cohort authoring: ?cohort=all/global never reaches a write. */
check(withCohortSelection("/v1/admin/content/abc/publish?cohort=all", "batch-62") === "/v1/admin/content/abc/publish?cohort=batch-62",
  "a mutation carrying ?cohort=all is rewritten to the workspace batch");
check(withCohortSelection("/v1/admin/content/abc/publish?cohort=global", null) === "/v1/admin/content/abc/publish",
  "a mutation carrying ?cohort=global with no workspace strips it, never sends it");
check(withCohortSelection("/v1/admin/users", "all") === "/v1/admin/users",
  "selection all is never appended");
check(withCohortSelection("/v1/admin/billing/plans?cohort=all", "batch-62") === "/v1/admin/billing/plans",
  "plan definitions are instance terms: cohort is stripped, never rewritten to the workspace");
check(workspaceWriteRefusal("/v1/admin/content/abc/publish", "POST", null) === true,
  "workspace-less mutation is refused client-side");
check(workspaceWriteRefusal("/v1/admin/content/abc/publish", "POST", "all") === true,
  "all is not a workspace for writes");
check(workspaceWriteRefusal("/v1/admin/content/abc/publish", "POST", "batch-62") === false,
  "workspace-bound mutation proceeds");
check(workspaceWriteRefusal("/v1/admin/cohorts", "POST", null) === false,
  "creating the first batch is exempt");
check(workspaceWriteRefusal("/v1/admin/users", "GET", null) === false,
  "reads are not refused");
/* ── 6e. System/AI instance door, executed ──────────────────────────────
 * General AI/System lives outside the batch workspace: the panel sends
 * those paths pathless (no seam, no ?cohort=) and the Worker refuses
 * them inside a named workspace. The assistant stays workspace-bound. */
for (const [path, method] of [
  ["/v1/admin/stats", "GET"], ["/v1/admin/health", "GET"],
  ["/v1/admin/analytics/overview", "GET"], ["/v1/admin/audit", "GET"],
  ["/v1/admin/email/test", "POST"], ["/v1/admin/config", "PATCH"],
  ["/v1/admin/ai/status", "GET"], ["/v1/admin/ai/caps", "PUT"],
  ["/v1/admin/instance/content-backup", "POST"],
  ["/v1/admin/billing/plans", "PUT"], ["/v1/admin/tokens", "POST"],
  ["/v1/admin/question-flags/settings", "PUT"],
  ["/v1/admin/cohorts", "POST"],
]) {
  check(isInstanceDoorAdminPath(path, method) === true, `${method} ${path} is instance-door`);
  check(withCohortSelection(`${path}?cohort=batch-62`, "batch-62", method) === path,
    `${method} ${path} carries no cohort selection`);
  check(workspaceWriteRefusal(path, method, null) === false,
    `${method} ${path} needs no workspace`);
}
for (const [path, method] of [
  ["/v1/admin/ai/assistant", "POST"], ["/v1/admin/ai/assistant/confirm", "POST"],
  ["/v1/admin/content", "POST"], ["/v1/admin/users", "GET"],
  ["/v1/admin/access/requests", "GET"], ["/v1/admin/cohorts", "GET"],
  ["/v1/admin/curriculum", "PUT"], ["/v1/admin/tickets", "GET"],
]) {
  check(isInstanceDoorAdminPath(path, method) === false, `${method} ${path} stays workspace-bound`);
}
check(cohortEchoMismatch("all", "batch-62", "/v1/admin/stats") === false,
  "pathless stats echoing all is honest under an open workspace");
check(cohortEchoMismatch("instance", "batch-62", "/v1/admin/config", "PATCH") === false,
  "instance echo on a System write matches");
check(cohortEchoMismatch("batch-62", "batch-62", "/v1/admin/stats") === true,
  "a batch echo on a System read means it was confined — hard fail");
check(transport.includes("isInstanceDoorAdminPath(path, method)"),
  "transport routes System paths through the pathless instance door");
/* ── 6c. #912 mutation selection, executed ───────────────────────────────
 * Authoring writes carry the explicit cohort; all/global/shared is
 * rewritten to the workspace or stripped, never sent. */
const selectionCases = [
  ["read carries the workspace", withCohortSelection("/v1/admin/content", "batch-62", "GET"), "/v1/admin/content?cohort=batch-62"],
  ["mutation strips selected all", withCohortSelection("/v1/admin/content", "all", "POST"), "/v1/admin/content"],
  ["mutation rewrites an all already in the path", withCohortSelection("/v1/admin/content?cohort=all&x=1", "batch-62", "POST"), "/v1/admin/content?cohort=batch-62&x=1"],
  ["mutation strips path all with no workspace", withCohortSelection("/v1/admin/content?cohort=all&x=1", null, "POST"), "/v1/admin/content?x=1"],
  ["mutation carries a specific workspace", withCohortSelection("/v1/admin/content", "batch-62", "POST"), "/v1/admin/content?cohort=batch-62"],
  ["authoring mutation carries a specific workspace", withCohortSelection("/v1/admin/curriculum", "batch-62", "PUT"), "/v1/admin/curriculum?cohort=batch-62"],
  ["announcements authoring write carries it", withCohortSelection("/v1/admin/announcements", "batch-62", "POST"), "/v1/admin/announcements?cohort=batch-62"],
  ["search authoring write carries it", withCohortSelection("/v1/admin/search/reindex", "batch-62", "POST"), "/v1/admin/search/reindex?cohort=batch-62"],
  ["authoring read does not carry it", withCohortSelection("/v1/admin/curriculum", "batch-62", "GET"), "/v1/admin/curriculum"],
  ["instance mutation carries no selection", withCohortSelection("/v1/admin/config", "batch-62", "PUT"), "/v1/admin/config"],
  ["read on an unscoped route carries nothing", withCohortSelection("/v1/admin/config", "batch-62", "GET"), "/v1/admin/config"],
  ["shared in path rewritten on authoring write", withCohortSelection("/v1/admin/curriculum?cohort=shared", "batch-62", "PUT"), "/v1/admin/curriculum?cohort=batch-62"],
  ["global in path stripped with no workspace", withCohortSelection("/v1/admin/curriculum?cohort=global", null, "PUT"), "/v1/admin/curriculum"],
];
for (const [label, actual, expected] of selectionCases) {
  check(actual === expected, `${label}: expected ${expected}, got ${actual}`);
}
check(transport.includes("assertWorkspaceWrite(path, method, selection)"),
  "transport enforces the workspace-required write refusal");
/* Every bypass of `req` refuses workspace-less writes and captures the
 * selection at send time, judging the echo against that capture — on
 * error responses too, not only on success. */
const contentApi = read("src/components/osler/admin/admin-api/content.ts");
for (const [label, src, needle] of [
  ["assistantTurn refuses + captures", api, 'assertWorkspaceWrite("/v1/admin/ai/assistant", "POST", selection)'],
  ["authedFetch captures at send", api, "scopedAdminPath(path, selection, method)"],
  ["asset PUT fetch refuses + captures", contentApi, 'assertWorkspaceWrite(`/v1/admin/content/${id}/asset`, "PUT", selection)'],
  ["multipart parts refuse + capture", contentApi, 'assertWorkspaceWrite("/v1/admin/content/upload-multipart/part", "PUT", selection)'],
  ["multipart XHR gets the captured selection", contentApi, "undefined, selection,"],
  ["reqBinary captures before awaits", transport, "const selection = currentWorkspaceSelection();"],
]) {
  check(src.includes(needle), label);
}
check((contentApi.match(/assertWorkspaceWrite\(`\/v1\/admin\/content\/\$\{id\}\/asset`/g) ?? []).length === 2,
  "both asset PUT paths (fetch and XHR) refuse workspace-less writes");
for (const [label, src] of [["transport", transport], ["admin-api", api], ["content", contentApi]]) {
  check(!/if \(res\.ok\) assertAdminScopeEcho/.test(src) && !/if \(!res\.ok\) throw[^\n]*\n\s*assertAdminScopeEcho/.test(src),
    `${label}: echo hard-fail is not success-only`);
}
check(!transport.includes("assertAdminScopeEcho(xhr.getResponseHeader(\"x-osler-cohort\"))"),
  "XHR echo is judged against the captured selection, not the current one");
check(!api.includes('assertAdminScopeEcho(res.headers.get("x-osler-cohort"))'),
  "authedFetch/assistant echo is judged against the captured selection");
/* Old page really inert (keyboard too) and the switcher keeps the old
 * batch's name + spinner until the probe succeeds. */
const shell = read("src/components/osler/admin/admin-shell.tsx");
check(shell.includes("inert={workspace.switchingTo ? true : undefined}"),
  "the old page is inert during the switch probe, not only pointer-events-none");
check(!control.includes("switchingLabel") && control.includes("{chipText}"),
  "switcher label stays on the old batch while probing");
check(workspace.includes("retryable: false") && shell.includes("workspace.switchError.retryable"),
  "an invalid/tampered switch target offers no dead Retry");
check(workspace.includes("current.hash") && workspace.includes('here === "/admin/health"'),
  "workspace URL normalisation preserves the hash and never races a redirect door (/admin/health -> #health)");
check(read("scripts/e2e/lib/world.mjs").includes("replace(/^\\/c\\/[^/]+(?=\\/v1\\/)/"),
  "e2e stubs normalise the seam prefix generally");

/* ── 6d. System/AI outside the workspace, super only ───────────────────── */
const dashboard = read("src/app/admin/dashboard/page.tsx");
check(!dashboard.includes("StatsOverview") && !dashboard.includes("HealthPanel") && !dashboard.includes("instanceAdmin"),
  "batch dashboard carries no instance stats/health section");
const analytics = read("src/app/admin/analytics/page.tsx");
check(analytics.includes("HealthPanel") && analytics.includes('scope="instance"'),
  "instance stats/health live on the System analytics page, labelled instance");
const settings = read("src/app/admin/settings/page.tsx");
check(settings.includes('["ai", "plan", "paidPlans", "engines", "instance", "plugins"]') && settings.includes("identity.scope?.global"),
  "AI/System settings sections are super-only and not deep-linkable for a cohort admin");
check(read("src/components/osler/admin/admin-assistant-window.tsx").includes("identity.scope?.global"),
  "the general AI assistant is super-only (cohort scope never opens it)");
check(shell.includes("data-system-nav") && shell.includes('t("admin.workspace.system")'),
  "super admin gets a separate, labelled System nav section");
check(read("src/components/osler/admin/admin-command-palette.tsx").includes("systemOnly"),
  "palette System entries are super-only");

/* ── 5. The Worker echoes it, once, and the browser can read it ───────────── */
check(read(WORKER).includes("adminResponse.headers.set(COHORT_ECHO_HEADER"),
  "the admin dispatch must stamp the echo header");
check(/x-osler-cohort/.test(read(HTTP)),
  "the echo header must be exposed for cross-origin reads");
check(read(CLASSIFICATION).includes('"/v1/admin/cohorts"'),
  "the cohorts route itself must be classified");

if (failures.length) {
  console.error("test:admin-cohort-control — the control drifted:");
  for (const failure of failures) console.error(`  · ${failure}`);
  process.exit(1);
}
console.log("test:admin-cohort-control — workspace resolves to the grant/current batch (never all/shared), switch probes the seam before labelling, every request is seam-bound, echo mismatch hard-fails");
