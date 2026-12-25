"use client";

/**
 * The student's active-cohort switcher: one small dropdown in the top bar.
 *
 * A student an admin checked into several cohorts (their batch plus a
 * shared-content group like MRCP) studies in ONE at a time. This control
 * names that one — unmistakably, in the chrome, on every screen — and
 * switching repoints the session server-side, then lands on the scoped
 * home (`/c/<cohort>/`) so the URL, the service-worker cache and every
 * content fetch agree on the cohort by construction. Progress and
 * results are keyed per cohort on the server, so they switch with it.
 *
 * One membership (the ordinary student) renders nothing: a dropdown with
 * one option is noise that suggests a choice the student does not have.
 * Adding cohorts is the admin's checklist, never this control.
 */
import * as React from "react";
import { GraduationCap, Loader2 } from "lucide-react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useI18n } from "@/components/osler/i18n-provider";
import { useToast } from "@/hooks/use-toast";
import { fetchMyCohorts, switchMyCohort, type MyCohortMembership } from "@/lib/osler/cloud";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";

export function CohortSwitcher({ variant = "bar" }: { variant?: "bar" | "mobile" }) {
  const { t } = useI18n();
  const { toast } = useToast();
  const [memberships, setMemberships] = React.useState<MyCohortMembership[] | null>(null);
  const [active, setActive] = React.useState<string | null>(null);
  const [switching, setSwitching] = React.useState(false);

  React.useEffect(() => {
    let cancelled = false;
    fetchMyCohorts().then((answer) => {
      if (cancelled || !answer) return;
      setMemberships(answer.memberships);
      // The URL scope wins when it names a membership: it is what the
      // content on screen was actually fetched under.
      const scoped = /^\/c\/([^/]+)/.exec(window.location.pathname)?.[1];
      setActive(
        scoped && answer.memberships.some((m) => m.cohortId === scoped)
          ? scoped
          : answer.activeCohortId,
      );
    });
    return () => { cancelled = true; };
  }, []);

  if (!memberships || memberships.length < 2 || !active) return null;

  const choose = async (next: string) => {
    if (next === active || switching) return;
    haptic("selection");
    setSwitching(true);
    try {
      await switchMyCohort(next);
      const label = memberships.find((m) => m.cohortId === next)?.label ?? next;
      toast({ title: t("cohort.switcher.switched", { cohort: label }) });
      // Hard navigation to the scoped home: in-memory content caches, the
      // service worker and the version poll all key on the scope prefix,
      // so a soft swap could paint the previous cohort's content.
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- deliberate hard navigation: scope-keyed caches must not survive the switch
      window.location.assign(`/c/${encodeURIComponent(next)}/`);
    } catch {
      haptic("error");
      toast({ title: t("cohort.switcher.failed"), variant: "destructive" });
      setSwitching(false);
    }
  };

  return (
    <div className="flex min-w-0 items-center" data-cohort-switcher>
      <Select value={active} onValueChange={(next) => void choose(next)} disabled={switching}>
        <SelectTrigger
          aria-label={t("cohort.switcher.label")}
          title={t("cohort.switcher.label")}
          className={cn(
            "gap-1.5 border-border bg-muted/40 px-2 hover:bg-muted/60 data-[size=default]:h-10",
            variant === "mobile"
              ? "h-10 max-w-24 sm:max-w-[7.5rem] rounded-full text-xs"
              : "h-10 max-w-36 lg:max-w-44 rounded-md text-xs",
          )}
        >
          {switching ? (
            <Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground" aria-hidden />
          ) : (
            <GraduationCap className="size-4 shrink-0 text-primary" aria-hidden />
          )}
          <span className="min-w-0 truncate">
            <SelectValue />
          </span>
        </SelectTrigger>
        <SelectContent>
          {memberships.map((m) => (
            <SelectItem key={m.cohortId} value={m.cohortId} className="min-h-11 py-2.5">
              {m.label}
              {m.kind === "group" ? ` · ${t("cohort.switcher.group")}` : ""}
              {m.isPrimary ? ` · ${t("cohort.switcher.primary")}` : ""}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
