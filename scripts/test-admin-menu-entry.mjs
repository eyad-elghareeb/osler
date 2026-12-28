#!/usr/bin/env node
/**
 * Admin entrance placement - `npm run test:admin-menu-entry`.
 *
 * The admin panel entrance lives inside the profile (avatar) menu and
 * nowhere else in the chrome, so a screenshot of the app shows no admin
 * affordance. It used to be a shield button in both top bars (desktop and
 * the mobile scroll-away bar). This pins the shape that replaced it:
 *
 *   - exactly one /admin link in the shell, inside UserMenu's dropdown;
 *   - staff roles (admin, content_admin) see it from the local session;
 *   - a scoped staff-grant holder (student role + manageContent) sees it
 *     through the lazy /v1/admin/me probe, keyed by user id so one
 *     account's grant never draws the entry for the next account or a
 *     guest on the same device;
 *   - the label ships in both dictionaries.
 *
 * Source-level, like the other shell contracts: the repo has no DOM
 * harness for the shell, and the browser flows cover the rendering.
 */
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(path, "utf8").replaceAll("\r\n", "\n");
const shell = read("src/components/osler/app-shell.tsx");
const cloud = read("src/lib/osler/cloud.ts");
const en = read("src/lib/osler/i18n/en.ts");
const ar = read("src/lib/osler/i18n/ar.ts");

const failures = [];
const check = (ok, label) => {
  if (!ok) failures.push(label);
};

// One entrance, and it is the menu item.
const adminLinks = shell.match(/href="\/admin"/g) ?? [];
check(adminLinks.length === 1, `expected exactly one /admin link in app-shell, found ${adminLinks.length}`);
const userMenuAt = shell.indexOf("function UserMenu(");
const mobileBarAt = shell.indexOf("function MobileScrollAwayBar(");
const linkAt = shell.indexOf('href="/admin"');
check(userMenuAt !== -1 && linkAt > userMenuAt && (mobileBarAt === -1 || linkAt < mobileBarAt),
  "the /admin link must live inside UserMenu, not in a top bar");
check(!shell.includes("isAdminUser"), "the top bars must not carry an admin shortcut prop");
check(shell.includes("<DropdownMenuItem asChild"), "the entry must be a real menu item (arrow keys, typeahead, Enter)");
check(shell.includes('prefetch={false}'), "the /admin link must not prefetch (static export has no prefetch payload)");

// Who sees it.
check(shell.includes("isStaffRole(cloudSession?.user.role)"),
  "staff roles (admin + content_admin) must see the entry from the local session");
check(shell.includes("scopedAdminFor === cloudSession.user.id"),
  "the scoped-grant result must be keyed by user id, never a bare boolean");
check(shell.includes("fetchAdminPanelAccess()"),
  "scoped grant holders must be resolved through the capability probe");
check(shell.includes("onOpenChange={handleMenuOpenChange}"),
  "the probe must run when the menu opens, not on every page load");

// The probe itself: capability from the Worker, hidden on any refusal.
check(cloud.includes('"/v1/admin/me"'), "the probe must ask /v1/admin/me");
check(cloud.includes("manageContent === true"),
  "only a true manageContent capability may draw the entry");
check(cloud.includes("if (!session?.token) return false;"),
  "a guest (no session) must never trigger or pass the probe");

// Both languages ship together.
check(en.includes('"nav.adminPanel": "Admin panel"'), "en nav.adminPanel missing");
check(ar.includes('"nav.adminPanel": "لوحة الإدارة"'), "ar nav.adminPanel missing");
check(shell.includes('t("nav.adminPanel")'), "the entry label must go through t()");

if (failures.length) {
  console.error(`test-admin-menu-entry: ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test-admin-menu-entry: ok");
