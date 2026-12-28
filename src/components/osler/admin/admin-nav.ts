/**
 * The admin nav, as data: one table, one gate per entry, no role comparison.
 *
 * `instance` is a surface the Worker reserves for the full admin; `batch` is
 * instance or a batch_admin (confined to their batches by the Worker);
 * `content` is every staff role. The capabilities come from /v1/admin/me, so the nav cannot
 * disagree with what the routes will actually allow - and the gate is testable
 * without a DOM, which is what scripts/test-admin-nav.mjs does.
 */
import type { ElementType } from "react";
import { BarChart3, ClipboardList, CreditCard, FileBadge, FileDown, FileText, Flag, GitBranch, GraduationCap, KeyRound, LayoutDashboard, LifeBuoy, Mail, Megaphone, ScrollText, Settings as SettingsIcon, Share2, Users } from "lucide-react";

export type NavGate = "content" | "batch" | "instance";
export type NavGroup = "work" | "system";

export interface AdminNavEntry {
  href: string;
  icon: ElementType;
  labelKey: string;
  gate: NavGate;
  group: NavGroup;
  /** Hidden entirely when this engine is off in the instance config. */
  engine?: "exam";
}

export interface AdminNavItem {
  href: string;
  icon: ElementType;
  labelKey: string;
  gate: NavGate;
  badge?: number;
  badgeTone?: "warning" | "info";
}

/** What /v1/admin/me returns. `manageInstance` is newer than `manageUsers`, so
 *  a Worker that predates it is read as the old full-admin gate rather than as
 *  "no instance surfaces" - that fallback is the difference between an upgrade
 *  and a nav that loses half its entries. */
export interface AdminCapabilities {
  manageInstance?: boolean;
  manageUsers?: boolean;
  manageContent?: boolean;
}

export const ADMIN_NAV: AdminNavEntry[] = [
  { href: "/admin/dashboard", icon: LayoutDashboard, labelKey: "admin.nav.dashboard", gate: "batch", group: "work" },
  { href: "/admin/content", icon: FileText, labelKey: "admin.nav.content", gate: "content", group: "work" },
  // Export and the card studio read the content library and write a file into
  // the admin's own browser, so they need no publishing rights.
  { href: "/admin/export", icon: FileDown, labelKey: "admin.nav.export", gate: "content", group: "work" },
  { href: "/admin/cards", icon: Share2, labelKey: "admin.nav.cards", gate: "content", group: "work" },
  { href: "/admin/review", icon: ClipboardList, labelKey: "admin.nav.review", gate: "batch", group: "work" },
  // Exams are publish-tier in the worker, and a plugin: engines.exam hides it.
  { href: "/admin/exams", icon: FileBadge, labelKey: "admin.nav.exams", gate: "batch", group: "work", engine: "exam" },
  { href: "/admin/tickets", icon: LifeBuoy, labelKey: "admin.nav.tickets", gate: "batch", group: "work" },
  // Suspicious-question flags are content work: every staff tier, scoped
  // to its own cohorts by the Worker.
  { href: "/admin/question-flags", icon: Flag, labelKey: "admin.nav.questionFlags", gate: "content", group: "work" },
  { href: "/admin/pipeline", icon: GitBranch, labelKey: "admin.nav.pipeline", gate: "batch", group: "work" },
  { href: "/admin/access", icon: KeyRound, labelKey: "admin.nav.access", gate: "batch", group: "work" },
  { href: "/admin/cohorts", icon: GraduationCap, labelKey: "admin.nav.cohorts", gate: "batch", group: "work" },
  // A grant is a money path; the Worker confines a batch_admin to their
  // batches and refuses it to a content_admin. Plans stay read-only there.
  { href: "/admin/billing", icon: CreditCard, labelKey: "admin.nav.billing", gate: "batch", group: "work" },
  // No Health entry: instance health is a section of the Dashboard now
  // (/admin/health redirects to /admin/dashboard#health). Four read-only
  // rows never justified a tab of their own.
  { href: "/admin/notifications", icon: Megaphone, labelKey: "admin.nav.notifications", gate: "batch", group: "work" },
  { href: "/admin/users", icon: Users, labelKey: "admin.nav.users", gate: "batch", group: "system" },
  { href: "/admin/curriculum", icon: GraduationCap, labelKey: "admin.curriculum.title", gate: "batch", group: "system" },
  { href: "/admin/analytics", icon: BarChart3, labelKey: "admin.nav.analytics", gate: "instance", group: "system" },
  { href: "/admin/audit", icon: ScrollText, labelKey: "admin.nav.audit", gate: "instance", group: "system" },
  { href: "/admin/email", icon: Mail, labelKey: "admin.nav.email", gate: "instance", group: "system" },
  { href: "/admin/settings", icon: SettingsIcon, labelKey: "admin.settings.title", gate: "content", group: "system" },
];


export function buildAdminNav(
  caps: AdminCapabilities,
  opts: { engineEnabled: (engine: "exam") => boolean; badges?: Record<string, { count: number; tone: "warning" | "info" }> },
): { work: AdminNavItem[]; system: AdminNavItem[] } {
  const instanceAdmin = caps.manageInstance ?? caps.manageUsers ?? false;
  // manageUsers is instance-or-batch_admin in the Worker now; on an older
  // Worker it was instance-only, which is the same set manageInstance names.
  const batchAdmin = instanceAdmin || caps.manageUsers === true;
  const gateOpen = (gate: NavGate) =>
    gate === "instance" ? instanceAdmin : gate === "batch" ? batchAdmin : caps.manageContent === true;
  const navFrom = (group: NavGroup): AdminNavItem[] =>
    ADMIN_NAV.filter((item) => item.group === group && gateOpen(item.gate) && (!item.engine || opts.engineEnabled(item.engine)))
      .map(({ href, icon, labelKey, gate }) => {
        const badge = opts.badges?.[href];
        return badge ? { href, icon, labelKey, gate, badge: badge.count, badgeTone: badge.tone } : { href, icon, labelKey, gate };
      });
  return { work: navFrom("work"), system: navFrom("system") };
}

/**
 * مساحة الدفعة doors: the six workspace sections, each mapped to the
 * existing scoped surface that already serves it (deep links unchanged).
 * Every other ADMIN_NAV entry stays reachable under "more tools" in the
 * shell — nothing is orphaned, and instance-only doors keep their gate,
 * so a cohort admin never sees them.
 */
export interface WorkspaceDoor {
  href: string;
  labelKey: string;
}

export const WORKSPACE_DOORS: WorkspaceDoor[] = [
  { href: "/admin/dashboard", labelKey: "admin.workspace.overview" },
  { href: "/admin/content", labelKey: "admin.workspace.content" },
  { href: "/admin/users", labelKey: "admin.workspace.students" },
  { href: "/admin/billing", labelKey: "admin.workspace.paid" },
  { href: "/admin/exams", labelKey: "admin.workspace.exams" },
  { href: "/admin/cohorts", labelKey: "admin.workspace.settings" },
];

/** Split the gated nav into workspace doors (in door order, workspace
 *  labels), the remaining batch-scoped tools, and the System section.
 *
 *  System is OUTSIDE the batch workspace (Eyad's decision): general
 *  AI/settings, analytics, audit and email are instance-wide, super
 *  admin only for now, and never mixed into a batch's nav or numbers.
 *  A cohort admin gets no System section at all — the instance-gated
 *  entries are already absent from their nav, and Settings (their
 *  personal appearance/language panels) stays under More tools for
 *  them, while for the super admin it joins System, where its AI and
 *  instance sections live. */
export function splitWorkspaceNav(
  nav: { work: AdminNavItem[]; system: AdminNavItem[] },
  opts: { instanceAdmin: boolean },
): {
  doors: AdminNavItem[];
  more: AdminNavItem[];
  system: AdminNavItem[];
} {
  const all = [...nav.work, ...nav.system];
  const byHref = new Map(all.map((item) => [item.href, item]));
  const doors = WORKSPACE_DOORS.flatMap((door) => {
    const item = byHref.get(door.href);
    return item ? [{ ...item, labelKey: door.labelKey }] : [];
  });
  const doorHrefs = new Set(doors.map((d) => d.href));
  const rest = all.filter((item) => !doorHrefs.has(item.href));
  const isSystem = (item: AdminNavItem) =>
    item.gate === "instance" || (opts.instanceAdmin && item.href === "/admin/settings");
  return {
    doors,
    more: rest.filter((item) => !isSystem(item)),
    system: opts.instanceAdmin ? rest.filter(isSystem) : [],
  };
}
