"use client";

/**
 * The student's cohort → semester switcher: one dropdown, wherever it is
 * mounted (top bar today, profile menu tomorrow — it owns its data and
 * renders nothing when there is nothing to choose, so the mount point
 * never has to know).
 *
 * A student an admin checked into several cohorts (their batch plus a
 * shared-content group like MRCP), or approved into several semesters,
 * studies in ONE cohort/semester at a time. This control names that one
 * — unmistakably, in the chrome, on every screen — grouped cohort-first:
 * a cohort header, its open semesters under it, check on the active
 * one. Switching repoints the session server-side when the cohort
 * changes, then lands on the scoped home (`/c/<cohort>/s/<semester>/`)
 * so the URL, the service-worker cache and every content fetch agree on
 * the scope by construction. Progress and results are keyed per cohort
 * on the server, so they switch with it. Picking another open semester
 * of the same cohort is the URL alone: approval opened that content,
 * and the enrolled-semester pointer is the admin's, never this control's.
 *
 * Closed semesters of the student's own cohorts sit in a separate
 * "request another semester" section: asking records a request for an
 * admin to approve; approval opens content only.
 *
 * Visibility: one open choice and nothing to request renders nothing —
 * a dropdown with one option is noise that suggests a choice the
 * student does not have. One open choice WITH a requestable semester
 * still shows, because the request is the one action that student
 * needs from here; likewise a student with nothing open yet but a
 * semester to request.
 */
import * as React from "react";
import { Check, ChevronDown, Clock, GraduationCap, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useI18n } from "@/components/osler/i18n-provider";
import { useToast } from "@/hooks/use-toast";
import {
  fetchMyCohorts,
  requestSemesterAccess,
  switchMyCohort,
  type MyCohortMembership,
  type MyCohortSemester,
  type MyCohorts,
} from "@/lib/osler/cloud";
import { haptic } from "@/lib/osler/native";
import { pageScope } from "@/lib/osler/scope-path";
import { cn } from "@/lib/utils";

/** One selectable scope: a cohort, and the open semester inside it.
 *  `semester: null` is the legacy shape — a Worker that does not list
 *  semesters yet, where the cohort itself is the one open choice. */
interface Choice {
  cohort: MyCohortMembership;
  semester: MyCohortSemester | null;
}

function openChoices(cohort: MyCohortMembership): Choice[] {
  if (cohort.semesters.length === 0) return [{ cohort, semester: null }];
  return cohort.semesters.filter((s) => s.open).map((semester) => ({ cohort, semester }));
}

function requestableSemesters(cohort: MyCohortMembership): MyCohortSemester[] {
  return cohort.semesters.filter((s) => !s.open);
}

export function CohortSwitcher({
  variant = "bar",
  align = "end",
}: {
  variant?: "bar" | "mobile";
  align?: "start" | "center" | "end";
}) {
  const { t } = useI18n();
  const { toast } = useToast();
  const [answer, setAnswer] = React.useState<MyCohorts | null>(null);
  const [switching, setSwitching] = React.useState(false);
  const [requesting, setRequesting] = React.useState<string | null>(null);

  React.useEffect(() => {
    let cancelled = false;
    fetchMyCohorts().then((next) => {
      if (!cancelled && next) setAnswer(next);
    });
    return () => { cancelled = true; };
  }, []);

  if (!answer) return null;

  const memberships = answer.memberships;
  const choices = memberships.flatMap(openChoices);
  const requestable = memberships.flatMap((cohort) =>
    requestableSemesters(cohort).map((semester) => ({ cohort, semester })),
  );
  if (choices.length <= 1 && requestable.length === 0) return null;

  // The URL scope wins when it names an open choice: it is what the
  // content on screen was actually fetched under. Otherwise the
  // session's active cohort/semester from the Worker.
  const scope = pageScope();
  const scopedMembership = scope
    ? memberships.find((m) => m.cohortId === scope.cohortId)
    : undefined;
  const active = scopedMembership
    ? (choices.find(
        (c) =>
          c.cohort.cohortId === scopedMembership.cohortId &&
          (c.semester?.id ?? null) === scope?.semesterId,
      ) ??
      // A cohort-scoped URL names no semester: the enrolled one is
      // what the batch-wide fallback serves, so it carries the check.
      choices.find(
        (c) =>
          c.cohort.cohortId === scopedMembership.cohortId &&
          c.semester?.id === scopedMembership.semesterId,
      ) ??
      choices.find((c) => c.cohort.cohortId === scopedMembership.cohortId) ??
      null)
    : (choices.find(
        (c) =>
          c.cohort.cohortId === answer.activeCohortId &&
          (c.semester === null || c.semester.id === answer.activeSemesterId),
      ) ??
      choices.find((c) => c.cohort.cohortId === answer.activeCohortId) ??
      choices[0] ??
      null);
  const isActive = (choice: Choice) =>
    active !== null &&
    choice.cohort.cohortId === active.cohort.cohortId &&
    choice.semester?.id === active.semester?.id;

  const cohortSuffix = (cohort: MyCohortMembership) =>
    [
      cohort.kind === "group" ? t("cohort.switcher.group") : null,
      cohort.isPrimary ? t("cohort.switcher.primary") : null,
    ]
      .filter(Boolean)
      .join(" · ");

  const choose = async (choice: Choice) => {
    if (switching) return;
    const semesterId = choice.semester?.id ?? null;
    // Re-picking the scope already on screen (or the active scope from
    // an unscoped page) changes nothing; picking it from a differently
    // scoped URL still navigates, so the address bar tells the truth.
    if (
      isActive(choice) &&
      (!scope || (scope.cohortId === choice.cohort.cohortId && scope.semesterId === semesterId))
    ) {
      return;
    }
    haptic("selection");
    setSwitching(true);
    try {
      if (choice.cohort.cohortId !== answer.activeCohortId) {
        await switchMyCohort(choice.cohort.cohortId);
      }
      toast({
        title: choice.semester
          ? t("cohort.switcher.switchedSemester", {
              cohort: choice.cohort.label,
              semester: choice.semester.name,
            })
          : t("cohort.switcher.switched", { cohort: choice.cohort.label }),
      });
      // Hard navigation to the scoped home: in-memory content caches, the
      // service worker and the version poll all key on the scope prefix,
      // so a soft swap could paint the previous scope's content.
      const path = semesterId
        ? `/c/${encodeURIComponent(choice.cohort.cohortId)}/s/${encodeURIComponent(semesterId)}/`
        : `/c/${encodeURIComponent(choice.cohort.cohortId)}/`;
      window.location.assign(path);
    } catch {
      haptic("error");
      toast({ title: t("cohort.switcher.failed"), variant: "destructive" });
      setSwitching(false);
    }
  };

  const request = async (cohort: MyCohortMembership, semester: MyCohortSemester) => {
    const key = `${cohort.cohortId}/${semester.id}`;
    if (requesting || semester.requestStatus === "pending") return;
    haptic("light");
    setRequesting(key);
    try {
      const result = await requestSemesterAccess(cohort.cohortId, semester.id);
      // Reflect the outcome at once; the menu stays open so the
      // student sees the row settle instead of wondering if it sent.
      // "open" means an approval landed first: the row moves up into
      // the open choices instead of sitting pending.
      const alreadyOpen = result.requestStatus === "open";
      setAnswer((prev) =>
        prev
          ? {
              ...prev,
              memberships: prev.memberships.map((m) =>
                m.cohortId !== cohort.cohortId
                  ? m
                  : {
                      ...m,
                      semesters: m.semesters.map((s) =>
                        s.id !== semester.id
                          ? s
                          : alreadyOpen
                            ? { ...s, open: true, requestStatus: "approved" as const }
                            : { ...s, requestStatus: "pending" as const },
                      ),
                    },
              ),
            }
          : prev,
      );
      haptic("success");
      toast({
        title: alreadyOpen
          ? t("cohort.switcher.requestAlreadyOpen", { semester: semester.name })
          : t("cohort.switcher.requestSent", { semester: semester.name }),
      });
    } catch {
      haptic("error");
      toast({ title: t("cohort.switcher.requestFailed"), variant: "destructive" });
    } finally {
      setRequesting(null);
    }
  };

  const triggerLabel = active
    ? active.semester
      ? `${active.cohort.label} · ${active.semester.name}`
      : active.cohort.label
    : t("cohort.switcher.requestSection");

  return (
    <div className="flex min-w-0 items-center" data-cohort-switcher>
      <DropdownMenu>
        <DropdownMenuTrigger asChild disabled={switching}>
          <button
            type="button"
            aria-label={t("cohort.switcher.label")}
            title={t("cohort.switcher.label")}
            className={cn(
              "flex min-h-11 min-w-0 items-center gap-1.5 border border-border bg-muted/40 px-2.5 text-xs text-foreground transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60",
              variant === "mobile"
                ? "max-w-28 rounded-full sm:max-w-36"
                : "max-w-44 rounded-md lg:max-w-56",
            )}
          >
            {switching ? (
              <Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground" aria-hidden />
            ) : (
              <GraduationCap className="size-4 shrink-0 text-primary" aria-hidden />
            )}
            <span className="min-w-0 truncate">{triggerLabel}</span>
            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align={align} className="w-72">
          {memberships.map((cohort) => {
            const open = openChoices(cohort);
            if (open.length === 0) return null;
            const suffix = cohortSuffix(cohort);
            return (
              <DropdownMenuGroup key={cohort.cohortId}>
                {/* Named semesters group under their cohort; the legacy
                    cohort-only row names itself, so no header repeats it. */}
                {open[0].semester !== null && (
                  <DropdownMenuLabel className="truncate text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    {cohort.label}
                    {suffix ? ` · ${suffix}` : ""}
                  </DropdownMenuLabel>
                )}
                {open.map((choice) => (
                  <DropdownMenuItem
                    key={choice.semester?.id ?? cohort.cohortId}
                    data-cohort-id={cohort.cohortId}
                    data-semester-id={choice.semester?.id}
                    aria-current={isActive(choice) ? "true" : undefined}
                    className="min-h-11 py-2.5"
                    onSelect={() => void choose(choice)}
                  >
                    <span className="flex size-4 shrink-0 items-center justify-center" aria-hidden>
                      {isActive(choice) && <Check className="size-4 text-primary" />}
                    </span>
                    <span className="min-w-0 truncate">
                      {choice.semester
                        ? choice.semester.name
                        : `${cohort.label}${suffix ? ` · ${suffix}` : ""}`}
                    </span>
                    {isActive(choice) && (
                      <span className="sr-only">{t("cohort.switcher.current")}</span>
                    )}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuGroup>
            );
          })}

          {requestable.length > 0 && (
            <>
              {choices.length > 0 && <DropdownMenuSeparator />}
              <DropdownMenuGroup>
                <DropdownMenuLabel className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  {t("cohort.switcher.requestSection")}
                </DropdownMenuLabel>
                {requestable.map(({ cohort, semester }) => {
                  const key = `${cohort.cohortId}/${semester.id}`;
                  const pending = semester.requestStatus === "pending";
                  const sending = requesting === key;
                  return (
                    <div
                      key={key}
                      className="flex min-h-11 items-center gap-2 px-2 py-1"
                      data-request-semester={semester.id}
                      data-cohort-id={cohort.cohortId}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm">{semester.name}</div>
                        {(memberships.length > 1 ||
                          semester.requestStatus === "rejected") && (
                          <div className="truncate text-xs text-muted-foreground">
                            {[
                              memberships.length > 1 ? cohort.label : null,
                              semester.requestStatus === "rejected"
                                ? t("cohort.switcher.requestRejected")
                                : null,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </div>
                        )}
                      </div>
                      {pending || sending ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled
                          aria-label={t("cohort.switcher.requestPendingFor", {
                            semester: semester.name,
                            cohort: cohort.label,
                          })}
                          className="min-h-11 shrink-0 gap-1.5 px-2.5 text-xs text-muted-foreground"
                        >
                          {sending ? (
                            <Loader2 className="size-3.5 animate-spin" aria-hidden />
                          ) : (
                            <Clock className="size-3.5" aria-hidden />
                          )}
                          {sending
                            ? t("cohort.switcher.requesting")
                            : t("cohort.switcher.requestPending")}
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={requesting !== null}
                          aria-label={t("cohort.switcher.requestFor", {
                            semester: semester.name,
                            cohort: cohort.label,
                          })}
                          className="min-h-11 shrink-0 px-3 text-xs"
                          onClick={() => void request(cohort, semester)}
                        >
                          {semester.requestStatus === "rejected"
                            ? t("cohort.switcher.requestAgain")
                            : t("cohort.switcher.request")}
                        </Button>
                      )}
                    </div>
                  );
                })}
              </DropdownMenuGroup>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
