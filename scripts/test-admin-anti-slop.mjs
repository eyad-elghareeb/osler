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

const dashboard = read("src/app/admin/dashboard/page.tsx");
check(!dashboard.includes("FadeIn"),
  "admin dashboard: no routine entrance fade on the landing surface");

if (failures.length > 0) {
  console.error("admin anti-slop guard FAILED:");
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("admin anti-slop guard: compact gates, divided rows, one location signal — ok");
