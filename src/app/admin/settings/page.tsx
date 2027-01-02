"use client";

import { isAdminRole } from "@/lib/osler/roles";
import * as React from "react";
import { Suspense } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { m as Motion } from "framer-motion";
import {
  Settings as SettingsIcon,
  Palette,
  Languages,
  Sparkles,
  LayoutGrid,
  RotateCcw,
  Info,
  ShieldAlert,
  ShieldCheck,
  ArrowLeft,
  ChevronRight,
  Gauge,
  CreditCard,
  Blocks,
} from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { AdminRouteGuard } from "@/components/osler/admin/admin-route-guard";
import {
  useAdminSettings,
  type AdminLanding,
} from "@/components/osler/admin/admin-settings-context";
import { haptic } from "@/lib/osler/native";
import { useAdminIdentity } from "@/components/osler/admin/admin-context";
import { effectiveAutoLoad } from "@/components/osler/admin/opt-in-policy";
import { APP_VERSION } from "@/lib/osler/version";
import { MOTION_TRANSITION } from "@/lib/osler/motion";
import { OslerCard } from "@/components/osler/ui-primitives";
import { AdminPageFrame } from "@/components/osler/admin/admin-page-frame";
import { RouteReady } from "@/components/osler/route-ready";
import { cn } from "@/lib/utils";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { toast } from "@/hooks/use-toast";
import { LanguageSettingsSection } from "@/components/osler/settings/language-section";
import { ThemeSettingsSection } from "@/components/osler/settings/theme-section";
import { AdminAiHubSection, type AdminAiTab } from "@/components/osler/admin/admin-ai-hub-section";
import { EnginesSettingsSection } from "@/components/osler/settings/engines-section";
import { PlanSettingsSection } from "@/components/osler/settings/plan-section";
import { InstanceSettingsSection } from "@/components/osler/settings/instance-section";
import { PaidPlansPanel } from "@/components/osler/admin/paid-plans-panel";
import { PluginsAdminPanel } from "@/components/osler/admin/plugins-admin-panel";
import { NavigationStack } from "@/components/osler/navigation-stack";
import { useIsMobile } from "@/hooks/use-mobile";
import type { LucideIcon } from "lucide-react";

interface AdminSectionDef {
  id: string;
  labelKey: string;
  descriptionKey: string;
  icon: LucideIcon;
}

const SECTIONS: AdminSectionDef[] = [
  { id: "appearance", labelKey: "admin.settings.section.appearance", descriptionKey: "admin.settings.section.appearance.desc", icon: Palette },
  { id: "language", labelKey: "admin.settings.section.language", descriptionKey: "admin.settings.section.language.desc", icon: Languages },
  { id: "ai", labelKey: "admin.settings.section.ai", descriptionKey: "admin.settings.section.ai.desc", icon: Sparkles },
  { id: "engines", labelKey: "admin.settings.section.engines", descriptionKey: "admin.settings.section.engines.desc", icon: LayoutGrid },
  { id: "plan", labelKey: "admin.settings.section.plan", descriptionKey: "admin.settings.section.plan.desc", icon: Gauge },
  { id: "paidPlans", labelKey: "admin.settings.section.paidPlans", descriptionKey: "admin.settings.section.paidPlans.desc", icon: CreditCard },
  { id: "plugins", labelKey: "admin.settings.section.plugins", descriptionKey: "admin.settings.section.plugins.desc", icon: Blocks },
  { id: "instance", labelKey: "admin.settings.section.instance", descriptionKey: "admin.settings.section.instance.desc", icon: ShieldCheck },
  { id: "behavior", labelKey: "admin.settings.section.behavior", descriptionKey: "admin.settings.section.behavior.desc", icon: RotateCcw },
  { id: "about", labelKey: "admin.settings.section.about", descriptionKey: "admin.settings.section.about.desc", icon: Info },
  { id: "danger", labelKey: "admin.settings.section.danger", descriptionKey: "admin.settings.section.danger.desc", icon: ShieldAlert },
];

/** Landing pages, with the roles that can actually open them. Offering a
 *  super-admin-only page to a content admin made the saved preference a trap:
 *  sign-in bounced through an Access Denied screen before landing correctly. */
const LANDING_OPTIONS: [AdminLanding, string, "all" | "admin"][] = [
  ["dashboard", "admin.nav.dashboard", "admin"],
  ["content", "admin.nav.content", "all"],
  ["review", "admin.nav.review", "admin"],
  ["audit", "admin.nav.audit", "admin"],
];

/** Landings only a super-admin can actually open (see AdminHomeRedirect). */
const SUPER_ADMIN_ONLY = new Set<string>(["dashboard", "review", "audit", "tickets", "users", "analytics", "notifications", "email"]);

/** Section ids that used to be their own rail entries and are now tabs
 *  inside the one AI section, like the student hub's aliases. The old
 *  deep links keep opening the panel they name. */
const SECTION_ALIASES: Record<string, AdminAiTab> = {
  aiProviders: "instance",
  apiTokens: "agents",
};

function renderSection(id: string, aiTab?: AdminAiTab) {
  switch (id) {
    case "appearance":
      return <ThemeSettingsSection />;
    case "language":
      return <LanguageSettingsSection />;
    case "ai":
      return <AdminAiHubSection initialTab={aiTab} />;
    case "engines":
      return <EnginesSettingsSection />;
    case "plan":
      return <PlanSettingsSection />;
    case "paidPlans":
      // Plans are instance terms (repricing is the instance admin's);
      // pack locks live in Content and student unlocks in Users.
      return <PaidPlansPanel />;
    case "plugins":
      // Plugin governance is instance-wide and super-admin only; batch
      // admins have no plugin role (the Worker config door enforces it).
      return <PluginsAdminPanel />;
    case "instance":
      // Version and content backups. Reading them is admin-only, and the
      // backup runs on the Worker, so a content admin never sees this.
      return <InstanceSettingsSection />;
    case "behavior":
      return <BehaviorSettingsSection />;
    case "about":
      return <AboutSettingsSection />;
    case "danger":
      return <DangerZoneSection />;
    default:
      return null;
  }
}

/**
 * The admin settings hub, section-addressed like the student one: the panel is
 * `?section=<id>`, so a reload keeps it, the back button steps back through the
 * panels a person visited, and a panel can be linked. `useSearchParams` needs a
 * Suspense boundary to prerender cleanly, which is what the wrapper is for.
 */
export default function AdminSettingsPage() {
  return (
    <Suspense fallback={null}>
      <AdminSettingsView />
    </Suspense>
  );
}

function AdminSettingsView() {
  const { t, rtl } = useI18n();
  const isMobile = useIsMobile();
  const identity = useAdminIdentity();
  // General AI/System lives outside the batch workspace, super admin
  // only for now (Eyad's decision): the AI hub, plan switch, engine
  // toggles and instance backup all write (or read) instance-wide
  // state, so a cohort admin neither sees nor can deep-link them. What
  // stays for them is personal: appearance, language, behaviour, about.
  const isSuper = identity.scope?.global
    ?? identity.capabilities.manageInstance
    ?? isAdminRole(identity.user.role);
  const sections = React.useMemo(
    () => SECTIONS.filter(
      (s) => !["ai", "plan", "paidPlans", "engines", "instance", "plugins"].includes(s.id) || isSuper,
    ),
    [isSuper],
  );

  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  // The section is read from the URL, checked against the same catalog the rail
  // renders: a section added there is linkable without a second list to keep in
  // step, and a section the rail would not offer is not reachable by URL either.
  const requested = searchParams.get("section");
  const linkable = React.useMemo(() => new Set(sections.map((s) => s.id)), [sections]);
  // An alias names the AI section with a tab open. The instance tab is
  // super-admin only, so its alias is not linkable for a content admin:
  // the parameter drops and they land on the default panel, as with any
  // section their role cannot open.
  const aliasTab = requested ? SECTION_ALIASES[requested] : undefined;
  const aliasLinked = Boolean(aliasTab && isSuper);
  const linked = Boolean(requested && (linkable.has(requested) || aliasLinked));
  const section = aliasLinked ? "ai" : linked ? (requested as string) : "appearance";
  const tabParam = searchParams.get("tab");
  const aiTab: AdminAiTab | undefined =
    aliasTab ??
    (tabParam === "voice" || tabParam === "providers" || tabParam === "instance" || tabParam === "agents"
      ? tabParam
      : undefined);
  const mobileHome = !linked;

  const goToSection = React.useCallback(
    (id: string | null, mode: "push" | "replace" = "push") => {
      const params = new URLSearchParams(searchParams.toString());
      if (id) params.set("section", id);
      else params.delete("section");
      const query = params.toString();
      const target = query ? `${pathname}?${query}` : pathname;
      if (mode === "replace") router.replace(target, { scroll: false });
      else router.push(target, { scroll: false });
    },
    [pathname, router, searchParams],
  );

  const pickSection = (id: string) => {
    haptic("selection");
    goToSection(id);
  };
  const goHome = () => {
    haptic("selection");
    goToSection(null);
  };

  // A URL naming a section that does not exist, or one this role cannot open,
  // drops the parameter and lands on the default panel rather than rendering
  // nothing at all.
  React.useEffect(() => {
    if (requested && !linkable.has(requested) && !aliasLinked) goToSection(null, "replace");
  }, [requested, linkable, aliasLinked, goToSection]);

  const activeMeta = sections.find((s) => s.id === section);

  // ── Mobile: iOS NavigationController-style stacked pages, mirroring the
  // main app's Settings (full-height NavigationStack, eyebrow + described
  // section rows, plain back link + section h1 on sub-pages). ──────────────
  if (isMobile) {
    return (
      <AdminRouteGuard>
        <RouteReady />
        <div className="h-full flex flex-col">
          <NavigationStack
            className="flex-1 min-h-0"
            homeClassName="osler-page"
            subpageClassName="osler-page"
            rtl={rtl}
            home={
              <div className="max-w-2xl mx-auto px-4 py-3">
                <h1 className="px-1 pb-1 text-xl font-bold tracking-tight">{t("admin.settings.title")}</h1>
                <div className="text-2xs uppercase tracking-wider text-muted-foreground px-1 mb-2">
                  {t("admin.settings.mobileHomeSubtitle")}
                </div>
                <div className="rounded-xl border border-border overflow-hidden bg-card">
                  {sections.map((s, idx) => {
                    const I = s.icon;
                    return (
                      <button
                        key={s.id}
                        aria-current={section === s.id ? "page" : undefined}
                        onClick={() => pickSection(s.id)}
                        className={cn(
                          "w-full text-start px-4 py-3 flex items-center gap-3 hover:bg-muted/60 transition-colors",
                          idx > 0 && "border-t border-border",
                        )}
                      >
                        <span className="size-8 rounded-md bg-primary-soft text-primary-bright flex items-center justify-center shrink-0">
                          <I className="size-4" />
                        </span>
                        <span className="flex-1 min-w-0">
                          <span className="block text-sm font-medium truncate">{t(s.labelKey as any)}</span>
                          <span className="block text-2xs leading-snug text-muted-foreground line-clamp-2">{t(s.descriptionKey as any)}</span>
                        </span>
                        <ChevronRight className={cn("size-4 text-muted-foreground shrink-0", rtl && "rtl-flip-x")} />
                      </button>
                    );
                  })}
                </div>
              </div>
            }
            subpage={
              mobileHome ? null : (
                <div className="px-4 py-4">
                  <div className="flex items-center gap-2 mb-4">
                    <button
                      onClick={goHome}
                      className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground transition-colors osler-touch-target -ms-1 ps-1"
                      aria-label={t("admin.settings.backToList")}
                    >
                      <ArrowLeft className={cn("size-4", rtl && "rtl-flip-x")} />
                      <span>{t("admin.settings.backToList")}</span>
                    </button>
                  </div>
                  <h1 className="text-xl md:text-2xl font-bold tracking-tight flex items-center gap-2 mb-4">
                    {renderIcon(activeMeta)}
                    {activeMeta ? t(activeMeta.labelKey as any) : t("admin.settings.title")}
                  </h1>
                  {renderSection(section, aiTab)}
                </div>
              )
            }
            onBack={goHome}
          />
        </div>
      </AdminRouteGuard>
    );
  }

  // ── Desktop: sidebar + content pane ───────────────────────────────
  return (
    <AdminRouteGuard>
      <RouteReady />
      <AdminPageFrame
        scope={isSuper ? "instance" : "workspace"}
        inlineIcon={SettingsIcon}
        title={t("admin.settings.title")}
        subtitle={t("admin.settings.subtitle")}
      >
        <div className="grid grid-cols-1 lg:grid-cols-[220px_1fr] xl:grid-cols-[260px_1fr] gap-6 mt-6">
            <aside className="lg:sticky lg:top-0 lg:self-start">
              <div className="osler-section-heading">{t("admin.settings.sidebarTitle")}</div>
              <nav className="flex flex-wrap gap-1 lg:block lg:space-y-0.5">
                {sections.map((s) => {
                  const I = s.icon;
                  const active = section === s.id;
                  return (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      key={s.id}
                      aria-current={active ? "page" : undefined}
                      onClick={() => pickSection(s.id)}
                      className={cn(
                        "relative h-9 w-auto justify-start text-start font-medium lg:w-full",
                        active
                          ? "bg-primary-soft text-foreground"
                          : "text-muted-foreground hover:text-foreground hover:bg-muted/60",
                      )}
                    >
                      <I className="size-4 shrink-0" />
                      <span className="truncate">{t(s.labelKey as any)}</span>
                    </Button>
                  );
                })}
              </nav>
            </aside>

            {/* Content pane — keyed enter-only fade. An exit animation here
                (AnimatePresence mode="wait") blanked the pane between section
                switches; same recipe as the main settings view. */}
            <div className="min-w-0">
              <Motion.div
                key={section}
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                transition={MOTION_TRANSITION.quick}
              >
                {renderSection(section, aiTab)}
              </Motion.div>
            </div>
          </div>
      </AdminPageFrame>
    </AdminRouteGuard>
  );
}

function renderIcon(meta?: AdminSectionDef) {
  if (!meta) return null;
  const I = meta.icon;
  return <I className="size-5 text-primary" />;
}

/* ── Admin-specific sections ───────────────────────────────────────────── */

function BehaviorSettingsSection() {
  const { t } = useI18n();
  const { settings, update } = useAdminSettings();
  const identity = useAdminIdentity();
  // Mirror AdminHomeRedirect: a content_admin cannot open the super-admin
  // landings, so show the value that is actually in effect instead of a blank
  // Select for the stored default ("dashboard").
  const effectiveLanding = isAdminRole(identity.user.role) || !SUPER_ADMIN_ONLY.has(settings.defaultLanding)
    ? settings.defaultLanding
    : "content";

  return (
    <SettingsCard icon={RotateCcw} title={t("admin.settings.section.behavior")}>
      <div className="divide-y divide-border">
        <ToggleRow
          label={t("admin.settings.behavior.reducedMotion")}
          desc={t("admin.settings.behavior.reducedMotionDesc")}
          checked={settings.reducedMotion}
          onChange={(v) => update("reducedMotion", v, t("admin.settings.behavior.reducedMotion"))}
        />
        <ToggleRow
          label={t("admin.settings.behavior.autoSave")}
          desc={t("admin.settings.behavior.autoSaveDesc")}
          checked={settings.autoSaveDrafts}
          onChange={(v) => update("autoSaveDrafts", v, t("admin.settings.behavior.autoSave"))}
        />
        <ToggleRow
          label={t("admin.settings.behavior.autoLoad")}
          desc={t("admin.settings.behavior.autoLoadDesc")}
          checked={effectiveAutoLoad(settings.autoLoadSections, identity.instance?.paidPlan)}
          onChange={(v) => update("autoLoadSections", v, t("admin.settings.behavior.autoLoad"))}
        />
        <ToggleRow
          label={t("admin.settings.behavior.advanced")}
          desc={t("admin.settings.behavior.advancedDesc")}
          checked={settings.showAdvancedFields}
          onChange={(v) => update("showAdvancedFields", v, t("admin.settings.behavior.advanced"))}
        />
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-4">
          <div>
            <Label htmlFor="admin-settings-page-size" className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              {t("admin.settings.behavior.pageSize")}
            </Label>
            <Select
              value={String(settings.pageSize)}
              onValueChange={(v) => update("pageSize", Number(v), t("admin.settings.behavior.pageSize"))}
            >
              <SelectTrigger id="admin-settings-page-size" className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                {[10, 25, 50, 100].map((n) => (
                  <SelectItem key={n} value={String(n)}>{n}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="mt-1 text-2xs text-muted-foreground">{t("admin.settings.behavior.pageSizeHint")}</p>
          </div>
          <div>
            <Label htmlFor="admin-settings-landing" className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              {t("admin.settings.behavior.landing")}
            </Label>
            <Select
              value={effectiveLanding}
              onValueChange={(v) => update("defaultLanding", v as AdminLanding, t("admin.settings.behavior.landing"))}
            >
              <SelectTrigger id="admin-settings-landing" className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                {/* Only offer pages this admin can actually open — a
                    content admin picking "Review Queue" used to land on an
                    Access Denied screen that bounced them to Content. */}
                {LANDING_OPTIONS.filter(([, , role]) => role === "all" || role === identity.user.role).map(([value, labelKey]) => (
                  <SelectItem key={value} value={value}>{t(labelKey as never)}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
      </div>
    </SettingsCard>
  );
}

function AboutSettingsSection() {
  const { t } = useI18n();
  const identity = useAdminIdentity();

  return (
    <SettingsCard icon={Info} title={t("admin.settings.about.title")}>
      <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
        <Field label={t("admin.settings.about.version")} value={`Osler ${APP_VERSION}`} />
        <Field label={t("admin.settings.about.role")} value={t(`admin.users.roles.${identity.user.role}` as never)} />
        <Field label={t("admin.settings.about.storage")} value={t("admin.settings.about.storageLocal")} />
        <Field label={t("admin.settings.about.user")} value={`@${identity.user.username}`} />
      </dl>
    </SettingsCard>
  );
}

function DangerZoneSection() {
  const { t } = useI18n();
  const { reset } = useAdminSettings();
  return (
    <SettingsCard
      icon={ShieldAlert}
      title={t("admin.settings.section.danger")}
      desc={t("admin.settings.danger.resetDesc")}
      tone="destructive"
    >
      <AlertDialog>
        <AlertDialogTrigger asChild>
          <Button variant="outline" size="sm" className="min-h-11 text-destructive border-destructive/30 hover:bg-destructive-soft hover:text-destructive sm:min-h-9">
            <RotateCcw className="size-3.5 me-1.5" />
            {t("admin.settings.danger.reset")}
          </Button>
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("admin.settings.danger.reset")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("admin.settings.danger.resetConfirm")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              className={cn(buttonVariants({ variant: "destructive" }))}
              onClick={() => {
                haptic("warning");
                reset();
                toast({ title: t("admin.settings.danger.reset") });
              }}
            >
              {t("admin.settings.danger.reset")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsCard>
  );
}

// ── Helpers ────────────────────────────────────────────────────────────────

function SettingsCard({
  icon: Icon,
  title,
  desc,
  tone = "default",
  children,
}: {
  icon: React.ElementType;
  title: string;
  desc?: string;
  tone?: "default" | "destructive";
  children: React.ReactNode;
}) {
  return (
    <OslerCard padding="roomy" className={cn(tone === "destructive" && "border-destructive/30")}>
      <div className="flex items-start gap-3 mb-4">
        <div
          className={cn(
            "size-9 rounded-lg flex items-center justify-center shrink-0",
            tone === "destructive"
              ? "bg-destructive/10 text-destructive"
              : "bg-primary/10 text-primary-bright",
          )}
        >
          <Icon className="size-4" />
        </div>
        <div className="min-w-0">
          <h3 className="text-sm font-semibold">{title}</h3>
          {desc && <p className="text-xs text-muted-foreground mt-0.5">{desc}</p>}
        </div>
      </div>
      {children}
    </OslerCard>
  );
}

function ToggleRow({
  label,
  desc,
  checked,
  onChange,
}: {
  label: string;
  desc: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div className="flex min-h-11 items-center justify-between gap-3 py-2.5 first:pt-0">
      <div className="min-w-0">
        <div className="text-sm font-medium">{label}</div>
        <div className="text-xs text-muted-foreground">{desc}</div>
      </div>
      <Switch checked={checked} onCheckedChange={onChange} aria-label={label} className="shrink-0" />
    </div>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div className="border border-border rounded-xl px-3.5 py-2.5 bg-muted/30">
      <dt className="text-xs uppercase tracking-wider text-muted-foreground">{label}</dt>
      <dd className="text-sm font-medium truncate">{value}</dd>
    </div>
  );
}
