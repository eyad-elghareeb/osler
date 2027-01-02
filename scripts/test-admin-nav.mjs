#!/usr/bin/env node
/**
 * The admin nav gate: `npm run test:admin-nav`.
 *
 * The sidebar used to decide visibility with `isAdmin` and a dozen inline
 * spreads, which meant a surface could be shown to a role the Worker refuses -
 * and the only thing that caught it was somebody noticing a 403. The nav is a
 * table with one gate per entry now, and this pins the gate itself: what a
 * content admin sees, what a full admin sees, and what an instance running a
 * Worker older than `manageInstance` sees.
 *
 * It is a unit test of the pure builder rather than a render test: the gate is
 * the thing that can be wrong, and it does not need a DOM to be wrong in.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const esbuild = (await import("esbuild")).default ?? (await import("esbuild"));
fs.mkdirSync("out", { recursive: true });
let mod = null;
try {
  await esbuild.build({
    entryPoints: ["src/components/osler/admin/admin-nav.ts"],
    bundle: true,
    format: "cjs",
    platform: "node",
    outdir: "out/.admin-nav",
    logLevel: "silent",
  });
  mod = require(path.resolve("out/.admin-nav/admin-nav.js"));
} catch (e) {
  console.log("  FAIL admin-nav module missing or unbuildable:", String(e.message).split("\n")[0]);
}
if (!mod) process.exit(1);

const { ADMIN_NAV, buildAdminNav, splitWorkspaceNav } = mod;
let failures = 0;
const check = (name, ok, detail) => {
  if (!ok) { failures++; console.log(`  FAIL ${name}${detail ? `: ${detail}` : ""}`); }
};

const engineOn = () => true;
const engineOff = () => false;
const hrefs = (nav) => [...nav.work, ...nav.system].map((i) => i.href);

// ── A content admin: the staff-wide surfaces only ──────────────────────────
{
  // An old Worker returns manageUsers: isAdmin(session), so a content admin
  // gets manageUsers false and manageInstance is absent entirely.
  const nav = buildAdminNav({ manageContent: true, manageUsers: false }, { engineEnabled: engineOn });
  const got = hrefs(nav);
  for (const href of ["/admin/content", "/admin/export", "/admin/cards", "/admin/settings"]) {
    check(`content admin sees ${href}`, got.includes(href), got.join(", "));
  }
  for (const href of ["/admin/dashboard", "/admin/users", "/admin/audit", "/admin/billing", "/admin/exams", "/admin/tickets"]) {
    check(`content admin does NOT see ${href}`, !got.includes(href), got.join(", "));
  }
}

// ── A full admin: both groups ──────────────────────────────────────────────
{
  const nav = buildAdminNav({ manageContent: true, manageInstance: true, manageUsers: true }, { engineEnabled: engineOn });
  const got = hrefs(nav);
  for (const href of ["/admin/dashboard", "/admin/users", "/admin/audit", "/admin/exams", "/admin/content"]) {
    check(`full admin sees ${href}`, got.includes(href), got.join(", "));
  }
  // Health is a Dashboard section now, not a tab: no role gets a nav entry
  // for it, and /admin/health only redirects to the section.
  check("full admin does NOT see /admin/health as a tab", !got.includes("/admin/health"), got.join(", "));
  // No Paid tab: pack locks live in Content, unlocks in Users, plans in Settings.
  check("full admin does NOT see /admin/billing as a tab", !got.includes("/admin/billing"), got.join(", "));
}

// ── A Worker older than manageInstance: the pre-change nav, not a bare one ─
{
  const nav = buildAdminNav({ manageContent: true, manageUsers: true }, { engineEnabled: engineOn });
  const got = hrefs(nav);
  for (const href of ["/admin/dashboard", "/admin/users", "/admin/audit"]) {
    check(`old worker: full-admin surfaces fall back to manageUsers (${href})`, got.includes(href), got.join(", "));
  }
  // A batch_admin: manageInstance false, manageUsers true. Their batch
  // surfaces show; instance surfaces never do.
  const nav2 = buildAdminNav({ manageContent: true, manageInstance: false, manageUsers: true }, { engineEnabled: engineOn });
  for (const href of ["/admin/users", "/admin/exams", "/admin/cohorts", "/admin/review", "/admin/access", "/admin/curriculum", "/admin/content", "/admin/dashboard", "/admin/tickets", "/admin/pipeline", "/admin/notifications"]) {
    check(`batch admin sees ${href}`, hrefs(nav2).includes(href), hrefs(nav2).join(", "));
  }
  for (const href of ["/admin/audit", "/admin/analytics", "/admin/email", "/admin/health"]) {
    check(`batch admin does NOT see ${href}`, !hrefs(nav2).includes(href), hrefs(nav2).join(", "));
  }
}

// ── The engine gate, the order, and the badges ─────────────────────────────
{
  const on = buildAdminNav({ manageContent: true, manageInstance: true }, { engineEnabled: engineOn });
  const off = buildAdminNav({ manageContent: true, manageInstance: true }, { engineEnabled: engineOff });
  check("the exam console appears when the engine is on", hrefs(on).includes("/admin/exams"));
  check("and disappears when it is off", !hrefs(off).includes("/admin/exams"));

  const full = hrefs(buildAdminNav({ manageContent: true, manageInstance: true }, { engineEnabled: engineOn }));
  const expected = ADMIN_NAV.filter((e) => e.group !== "system").map((e) => e.href)
    .filter((h) => h !== "/admin/exams");
  check("work items keep the table's order", JSON.stringify(full.filter((h) => expected.includes(h))) === JSON.stringify(expected), full.join(", "));

  const badged = buildAdminNav({ manageContent: true, manageInstance: true }, {
    engineEnabled: engineOn,
    badges: { "/admin/review": { count: 3, tone: "warning" } },
  });
  const review = badged.work.find((i) => i.href === "/admin/review");
  check("a badge lands on its entry", review && review.badge === 3 && review.badgeTone === "warning", JSON.stringify(review));
}

// ── Every entry is reachable by at least one role ──────────────────────────
{
  const all = new Set([
    ...hrefs(buildAdminNav({ manageContent: true, manageInstance: true }, { engineEnabled: engineOn })),
    ...hrefs(buildAdminNav({ manageContent: true }, { engineEnabled: engineOn })),
  ]);
  const unreachable = ADMIN_NAV.map((e) => e.href).filter((h) => !all.has(h));
  check("no entry is unreachable for every role", unreachable.length === 0, unreachable.join(", "));
}


// ── System outside the workspace: super only, never mixed into batch nav ──
{
  const batch = buildAdminNav({ manageContent: true, manageInstance: false, manageUsers: true }, { engineEnabled: engineOn });
  const splitBatch = splitWorkspaceNav(batch, { instanceAdmin: false });
  check("cohort admin gets no System section", splitBatch.system.length === 0, JSON.stringify(splitBatch.system));
  check("cohort admin keeps personal Settings in More tools",
    splitBatch.more.some((i) => i.href === "/admin/settings"));
  check("cohort admin doors are the five workspace doors (no Paid tab)",
    splitBatch.doors.length === 5 && !splitBatch.doors.some((i) => i.href === "/admin/billing"), splitBatch.doors.map((i) => i.href).join(","));
  const sup = buildAdminNav({ manageContent: true, manageInstance: true, manageUsers: true }, { engineEnabled: engineOn });
  const splitSuper = splitWorkspaceNav(sup, { instanceAdmin: true });
  const systemHrefs = splitSuper.system.map((i) => i.href);
  for (const href of ["/admin/analytics", "/admin/audit", "/admin/email", "/admin/settings"]) {
    check(`super System door holds ${href}`, systemHrefs.includes(href), systemHrefs.join(","));
  }
  check("System doors are not in More tools or workspace doors",
    ![...splitSuper.more, ...splitSuper.doors].some((i) => systemHrefs.includes(i.href)));
  // Even if instance entries somehow reached a cohort nav, the split
  // withholds the whole System section from a non-instance admin.
  const leaked = splitWorkspaceNav(sup, { instanceAdmin: false });
  check("non-instance split withholds System even from a full nav", leaked.system.length === 0);
}

// ── System deep links: hiding the nav entry is not the guard ──────────────
// A cohort admin who types (or is sent) a System URL must be refused by the
// route itself. Every instance-gated nav href — plus /admin/health, the
// back-compatible System door with no nav entry — pins requireSuperAdmin on
// its page, so a new System surface cannot ship deep-linkable by forgetting
// the prop (the /admin/email hole this pin was added for).
{
  const read = (rel) => fs.readFileSync(path.resolve(rel), "utf8");
  const systemHrefs = ADMIN_NAV.filter((e) => e.gate === "instance").map((e) => e.href);
  check("System set is analytics/audit/email",
    JSON.stringify([...systemHrefs].sort()) ===
      JSON.stringify(["/admin/analytics", "/admin/audit", "/admin/email"]),
    systemHrefs.join(","));
  for (const href of [...systemHrefs, "/admin/health"]) {
    const page = read(`src/app${href}/page.tsx`);
    check(`${href} deep link requires super admin`,
      page.includes("<AdminRouteGuard requireSuperAdmin>"));
    check(`${href} has no unguarded AdminRouteGuard`,
      !page.includes("<AdminRouteGuard>"));
  }
  // /admin/health must refuse before redirecting, not bounce a cohort admin
  // through System analytics: the redirect component renders inside the guard.
  const health = read("src/app/admin/health/page.tsx");
  check("health redirect renders inside the super-admin guard",
    health.indexOf("<AdminRouteGuard requireSuperAdmin>") < health.indexOf("<HealthRedirect />") &&
      health.indexOf("function HealthRedirect") < health.indexOf('router.replace(withCohortParam("/admin/analytics#health", cohort))'));
  // Settings is personal for a cohort admin, System for the super admin: its
  // instance sections (and the AI aliases that deep-link them) stay super-only.
  const settings = read("src/app/admin/settings/page.tsx");
  check("settings System sections are super-only",
    settings.includes('!["ai", "plan", "paidPlans", "engines", "instance", "plugins"].includes(s.id) || isSuper'));
  check("settings AI section aliases are super-only",
    settings.includes("const aliasLinked = Boolean(aliasTab && isSuper)"));
  // The palette mirrors the same set: systemOnly entries are withheld from a
  // non-super admin, and each one names a route pinned above.
  const palette = read("src/components/osler/admin/admin-command-palette.tsx");
  check("palette withholds systemOnly entries from non-super admins",
    palette.includes("(isSuper || !p.systemOnly)"));
  const paletteSystem = [...palette.matchAll(/href: "([^"]+)"[^}]*systemOnly: true/g)]
    .map((m) => m[1].split("#")[0]);
  check("palette systemOnly entries all name guarded System routes",
    paletteSystem.length > 0 &&
      paletteSystem.every((href) => systemHrefs.includes(href)),
    paletteSystem.join(","));
}

// ── The /admin home redirect survives workspace URL normalisation ────────
// The workspace rewrites a bare /admin to /admin?cohort=<batch> when its
// registry load resolves; that replace cancels the home redirect's own
// replace if it lands first, and with identity/settings unchanged nothing
// re-ran the effect — /admin spun forever (measured in Chromium, QC r6,
// while /admin/dashboard directly rendered). The redirect must depend on
// the cohort param and carry it into the target.
{
  const read = (rel) => fs.readFileSync(path.resolve(rel), "utf8");
  const redirect = read("src/components/osler/admin/admin-home-redirect.tsx");
  check("home redirect reads the cohort param",
    redirect.includes('searchParams.get("cohort")'));
  check("home redirect carries the cohort into its target",
    redirect.includes("withCohortParam(`/admin/${landing}`, cohort)"));
  check("home redirect re-runs when the cohort param lands",
    redirect.includes("[cohort, identity, router, settings.defaultLanding]"));
  // The Arabic single-attempt option shipped with the English word "try"
  // inside it ("محاولة واحدة: try واحد لكل طالب", seen in the exam dialog
  // at 412px, QC r6). No Arabic exam string may carry that stray word.
  const arAdmin = read("src/lib/osler/i18n/ar-admin.ts");
  check("Arabic exam strings carry no stray English 'try'",
    !/admin\.exams\.[^"]*": "[^"]*\btry\b/.test(arAdmin));
}

if (failures) { console.log(`test:admin-nav — ${failures} failure(s)`); process.exit(1); }
console.log("test:admin-nav — gates hold per role; System section is super-only and outside the workspace doors");
