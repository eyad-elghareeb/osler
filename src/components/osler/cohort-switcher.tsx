"use client";

/**
 * The student's active-cohort switcher, inside the profile menu.
 *
 * A student an admin checked into several cohorts (their batch plus a
 * shared-content group like MRCP) studies in ONE at a time. Keeping the
 * choice in the profile menu leaves the top bar to search and account
 * actions instead of squeezing every control on a phone. Switching
 * repoints the session server-side, then lands on the scoped home
 * (`/c/<cohort>/`) so the URL, the service-worker cache and every
 * content fetch agree on the cohort by construction. Progress and
 * results are keyed per cohort on the server, so they switch with it.
 *
 * One membership (the ordinary student) renders nothing: a choice with
 * one option is noise that suggests a choice the student does not have.
 * Adding cohorts is the admin's checklist, never this control.
 */
import * as React from "react";
import { GraduationCap, Loader2 } from "lucide-react";
import {
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { useI18n } from "@/components/osler/i18n-provider";
import { useToast } from "@/hooks/use-toast";
import { fetchMyCohorts, switchMyCohort, type MyCohortMembership } from "@/lib/osler/cloud";
import { haptic } from "@/lib/osler/native";

export function CohortMenuSection() {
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
    <>
      <DropdownMenuSeparator />
      <div data-cohort-switcher>
        <DropdownMenuLabel className="flex items-center gap-2 px-2 pb-1 pt-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          {switching ? (
            <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden />
          ) : (
            <GraduationCap className="size-4 shrink-0 text-primary" aria-hidden />
          )}
          {t("cohort.switcher.label")}
        </DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={active}
          onValueChange={(next) => void choose(next)}
          aria-label={t("cohort.switcher.label")}
        >
          {memberships.map((m) => (
            <DropdownMenuRadioItem
              key={m.cohortId}
              value={m.cohortId}
              disabled={switching}
              className="min-h-11 cursor-pointer py-2.5 ps-8 pe-2"
              onSelect={(event) => event.preventDefault()}
            >
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate">{m.label}</span>
                {(m.kind === "group" || m.isPrimary) && (
                  <span className="text-xs text-muted-foreground">
                    {[
                      m.kind === "group" ? t("cohort.switcher.group") : null,
                      m.isPrimary ? t("cohort.switcher.primary") : null,
                    ].filter(Boolean).join(" · ")}
                  </span>
                )}
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </div>
    </>
  );
}
