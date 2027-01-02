#!/usr/bin/env node
/**
 * Admin anti-slop guard — `npm run test:admin-anti-slop`.
 *
 * source: the admin shell/overview/users/table/opt-in sources are matched
 * for the class-wide regressions this round removed: full empty-state
 * posters as deferred-data gates, a second sidebar made of door cards on
 * the workspace overview, card-per-row user lists with stagger motion,
 * location/scope restated in the top bar, and a More tab tinted as if it
 * were a location. Each check names the surface so a failure says where
 * the slop came back.
 */
const CLAIM =
  "source: admin shell/overview/users/table/opt-in sources matched for poster gates, door-card grids, card-per-row lists, row stagger, repeated location signals and More-as-location";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(p, "utf8");
const failures = [];
const check = (ok, message) => { if (!ok) failures.push(message); };

const optIn = read("src/components/osler/admin/opt-in-data.tsx");
check(!optIn.includes("<EmptyState"),
  "opt-in-data: deferred gates must stay compact inline rows, not EmptyState posters");

const overview = read("src/components/osler/admin/workspace-overview.tsx");
check(overview.includes("divide-y divide-border"),
  "workspace-overview: doors must stay divided task rows in one surface");
check(!overview.includes("sm:grid-cols-2 lg:grid-cols-3"),
  "workspace-overview: door-card grid must not come back");

const users = read("src/components/osler/admin/users-table.tsx");
check(!users.includes("hover:shadow-e2"),
  "users-table: rows must not go back to card-per-row with hover shadow");
check(!users.includes("delay: Math.min(i * 0.03"),
  "users-table: routine row stagger motion must not come back");
check(!users.includes("hidden md:flex"),
  "users-table: the seven filters stay behind the toggle at every width");

const table = read("src/components/osler/admin/admin-table.tsx");
check(table.includes('scope="col"') && table.includes('aria-busy="true"'),
  "admin-table: headers keep scope=col and loading keeps aria-busy");
check(!table.includes("Motion.tr"),
  "admin-table: routine row stagger motion must not come back");

const shell = read("src/components/osler/admin/admin-shell.tsx");
check(!shell.includes('t("admin.shell.tagline")'),
  "admin-shell: the brand tagline must not restate location in the top bar/drawer");
check(shell.includes("const moreActive = moreOpen;"),
  "admin-shell: More is a drawer opener, tinted only while the drawer is open");
check(!shell.includes("bg-gradient-to-br from-primary/80"),
  "admin-shell: account avatar stays a solid token, not a decorative gradient");

// Round 2 (main surfaces): decorative gradients became solid tokens.
// The only gradients left in src/components/osler are functional scrims —
// the support-ticket scroll fade and the video-thumbnail legibility
// scrim — so any other file regaining one is the slop coming back.
import { readdirSync } from "node:fs";
import { join } from "node:path";
const GRADIENT_ALLOWLIST = new Set([
  "src/components/osler/admin/support-tickets-table.tsx",
  "src/components/osler/videos-studio/index.tsx",
]);
const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith(".tsx") ? [join(dir, e.name)] : []);
for (const file of walk("src/components/osler")) {
  if (GRADIENT_ALLOWLIST.has(file)) continue;
  check(!read(file).includes("bg-gradient"),
    `${file}: decorative gradient must stay a solid token (only functional scrims are allowlisted)`);
}
const globals = read("src/app/globals.css");
check(globals.includes(".osler-hover-reveal--tap {\n    min-width: 2.75rem;"),
  "globals: hover-reveal tap targets stay 44px on no-hover pointers");

const dashboard = read("src/app/admin/dashboard/page.tsx");
check(!dashboard.includes("FadeIn"),
  "admin dashboard: no routine entrance fade on the landing surface");

// Round 2: surfaces the first round did not touch.
const exams = read("src/components/osler/admin/exams-admin/exams-admin.tsx");
check(!exams.includes('className="p-4 lg:p-6"'),
  "exams: AdminPageFrame already pads the page; no second inset");

const usersToolbar = read("src/components/osler/admin/users-table.tsx");
check(usersToolbar.includes("One toolbar row"),
  "users-table: search, filters toggle and count stay one toolbar row");

const health = read("src/components/osler/admin/health-panel.tsx");
check(!health.includes("rounded-lg border border-border"),
  "health: rows sit in the rounded-xl card recipe, not rounded-lg");
check(health.includes('role="alert"'),
  "health: the load error announces itself");

const bankDialog = read("src/components/osler/admin/question-bank-questions-dialog.tsx");
check(!bankDialog.includes("emerald"),
  "question-bank dialog: correct-option state reads the success token, not a palette colour");

check(optIn.includes("line-clamp-2"),
  "opt-in gate: the deferred-data hint wraps on phones instead of truncating");

// Round 3: one DialogContent per dialog, assistant in the top bar.
// Three content-editor dialogs nested a second identical DialogContent
// inside the first — two overlays, two close buttons, double padding.
// DialogContent renders its own portal/overlay/close, so a DialogContent
// whose first child element is another DialogContent is always the bug.
for (const file of walk("src")) {
  const src = read(file);
  check(!/<DialogContent[^>]*>\s*<DialogContent/.test(src),
    `${file}: DialogContent must not nest inside DialogContent (double overlay/close)`);
}
const assistantWindow = read("src/components/osler/admin/admin-assistant-window.tsx");
check(assistantWindow.includes("export function AdminAssistantLauncher"),
  "admin assistant: launcher is exported for the shell top bar");
check(!assistantWindow.includes("osler-float-bottom"),
  "admin assistant: no floating pill anchor may come back");
check(shell.includes("<AdminAssistantLauncher />"),
  "admin-shell: assistant launcher sits in the top bar");
check(!globals.includes("8.25rem"),
  "globals: no assistant-pill page-bottom reserve may come back");


// Sortable admin tables (#1200): header buttons + aria-sort in the one
// AdminTable, wired where the full set is loaded (exams, scores);
// paginated lists sort server-side (tickets) or keep their one select
// (users) / toggle (review) — never a page-local re-sort that lies.
check(table.includes("aria-sort=") && table.includes('t("admin.table.sortBy"'),
  "admin-table: sortable headers keep aria-sort and a localized sort label");
check(table.includes("min-h-11") && table.includes("ArrowUpDown"),
  "admin-table: sort headers keep a 44px touch target and a direction indicator");
for (const [file, name] of [
  ["src/components/osler/admin/exams-admin/exams-admin.tsx", "exams"],
  ["src/components/osler/admin/exams-admin/scores-panel.tsx", "scores"],
]) {
  check(read(file).includes("sortable: true") && read(file).includes("sortValue:"),
    `${name}: AdminTable columns stay sortable with sort values`);
}
const tickets = read("src/components/osler/admin/support-tickets-table.tsx");
check(tickets.includes("TicketSort") && tickets.includes('t("admin.tickets.sortOldest")'),
  "tickets: oldest-first sort stays available (server-side, paginated list)");
const review = read("src/components/osler/admin/review-queue.tsx");
check(review.includes("aria-pressed={sortNewest}"),
  "review: sort toggle announces its state with aria-pressed");
check(users.includes("setFilters((prev) => ({ sort: prev.sort }))"),
  "users: clearing filters must not silently reset the chosen sort");


// Round 4 (#1209): pipeline/email/access headings, tables and surfaces,
// plus the notifications gate that could never be clicked.
for (const [file, name] of [
  ["src/components/osler/admin/pipeline-panel.tsx", "pipeline"],
  ["src/components/osler/admin/email-admin.tsx", "email"],
  ["src/components/osler/admin/access-panel.tsx", "access"],
]) {
  const src = read(file);
  check(!src.includes("rounded-lg"),
    `${name}: surfaces use the rounded-xl card recipe, not rounded-lg`);
  check(!src.includes('<h2 className="text-sm font-semibold">'),
    `${name}: section headings go through SectionHeading`);
  check(src.includes('scope="col"'),
    `${name}: table headers keep scope=col`);
}
const pipeline = read("src/components/osler/admin/pipeline-panel.tsx");
check(pipeline.includes('variant={report ? "outline" : "default"}'),
  "pipeline: one primary action per state (dry run, then publish)");
check(pipeline.includes('role="alert"'),
  "pipeline: the error banner announces itself");
check(pipeline.includes("divide-y divide-border"),
  "pipeline: batches are divided rows in one surface, not card-per-row");
const email = read("src/components/osler/admin/email-admin.tsx");
check(!email.includes("overflow-x-auto osler-scroll-x rounded"),
  "email: the delivery log sits flush in its card, no card-in-card");
const access = read("src/components/osler/admin/access-panel.tsx");
check(access.includes("divide-y divide-border") && !access.includes("osler-card--compact"),
  "access: request lists are divided rows in one surface, not card-per-row");
check(!access.includes("bg-primary/5"),
  "access: the code card uses the primary-soft token, not a raw tint");
const notifications = read("src/components/osler/admin/notifications-admin.tsx");
check(notifications.includes("busy={primed && items === null}"),
  "notifications: the un-primed gate is clickable, not a disabled spinner");

if (failures.length > 0) {
  console.error("admin anti-slop guard FAILED:");
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("admin anti-slop guard: compact gates, divided rows, one location signal, solid-token main surfaces, one toolbar row, single DialogContent, top-bar assistant, sortable tables, pipeline/email/access recipe, clickable notifications gate — ok");
