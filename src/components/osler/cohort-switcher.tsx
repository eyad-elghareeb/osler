"use client";

/**
 * The student's cohort → semester switcher: one dropdown, wherever it is
 * mounted inside the profile menu — it owns its data and renders
 * nothing when there is nothing to choose, so the mount point never
 * has to know. Keeping it in the profile menu leaves the top bar to
 * search and account actions.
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
 * Cohorts start collapsed — the active one marked — and expand on
 * click to reveal their semesters. Closed semesters of the student's
 * own cohorts sit under their cohort as a "request another semester"
 * section: asking records a request for an admin to approve; approval
 * opens content only. Expanding, requesting and picking a semester
 * all keep the menu open (the pick then hard-navigates to the scope).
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
  DropdownMenuGroup,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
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

export function CohortMenuSection() {
  const { t } = useI18n();
  const { toast } = useToast();
  const [answer, setAnswer] = React.useState<MyCohorts | null>(null);
  const [loadFailed, setLoadFailed] = React.useState(false);
  const [loadNonce, setLoadNonce] = React.useState(0);
  const [switching, setSwitching] = React.useState(false);
  const [requesting, setRequesting] = React.useState<string | null>(null);
  // Every cohort starts collapsed; the active one is only marked.
  const [expanded, setExpanded] = React.useState<string | null>(null);

  React.useEffect(() => {
    let cancelled = false;
    fetchMyCohorts().then((next) => {
      if (cancelled) return;
      if (next) { setAnswer(next); setLoadFailed(false); }
      else setLoadFailed(true);
    });
    return () => { cancelled = true; };
  }, [loadNonce]);

  if (!answer) {
    if (!loadFailed) return null;
    return (
      <button type="button" onClick={() => { haptic("light"); setLoadFailed(false); setLoadNonce((n) => n + 1); }} className="flex min-h-11 w-full items-center px-3 text-start text-xs text-muted-foreground hover:text-foreground">
        {t("cohort.switcher.loadFailedRetry")}
      </button>
    );
  }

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
          value={active ? `${active.cohort.cohortId}/${active.semester?.id ?? ""}` : ""}
          onValueChange={(next) => {
            const choice = choices.find(
              (c) => `${c.cohort.cohortId}/${c.semester?.id ?? ""}` === next,
            );
            if (choice) void choose(choice);
          }}
          aria-label={t("cohort.switcher.label")}
        >
          {memberships.map((cohort) => {
            const open = openChoices(cohort);
            const closed = requestableSemesters(cohort);
            if (open.length === 0 && closed.length === 0) return null;
            const suffix = cohortSuffix(cohort);
            const isExpanded = expanded === cohort.cohortId;
            const cohortActive = active?.cohort.cohortId === cohort.cohortId;
            const legacyOnly = open.length === 1 && open[0].semester === null && closed.length === 0;
            return (
              <DropdownMenuGroup key={cohort.cohortId}>
                {legacyOnly ? (
                  <DropdownMenuRadioItem
                    value={`${cohort.cohortId}/`}
                    data-cohort-id={cohort.cohortId}
                    disabled={switching}
                    className="min-h-11 cursor-pointer py-2.5 ps-8 pe-2"
                    onSelect={(event) => event.preventDefault()}
                  >
                    <span className="min-w-0 break-words leading-snug">
                      {cohort.label}
                      {suffix ? ` · ${suffix}` : ""}
                    </span>
                    {cohortActive && (
                      <span className="sr-only">{t("cohort.switcher.current")}</span>
                    )}
                  </DropdownMenuRadioItem>
                ) : (
                  <>
                    <button
                      type="button"
                      aria-expanded={isExpanded}
                      data-cohort-toggle={cohort.cohortId}
                      className="flex min-h-11 w-full items-center gap-2 rounded-sm px-2 py-2.5 text-start text-sm outline-none transition-colors hover:bg-accent focus-visible:bg-accent"
                      onClick={() => {
                        haptic("selection");
                        setExpanded(isExpanded ? null : cohort.cohortId);
                      }}
                    >
                      <span className="flex size-4 shrink-0 items-center justify-center" aria-hidden>
                        {cohortActive && <Check className="size-4 text-primary" />}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block break-words font-medium leading-snug">{cohort.label}</span>
                        {(suffix || (cohortActive && active?.semester)) && (
                          <span className="block truncate text-xs text-muted-foreground">
                            {[
                              cohortActive && active?.semester ? active.semester.name : null,
                              suffix || null,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </span>
                        )}
                      </span>
                      {cohortActive && (
                        <span className="sr-only">{t("cohort.switcher.current")}</span>
                      )}
                      <ChevronDown
                        className={cn(
                          "size-4 shrink-0 text-muted-foreground transition-transform",
                          isExpanded && "rotate-180",
                        )}
                        aria-hidden
                      />
                    </button>
                    {isExpanded && (
                      <div className="ms-4 border-s border-border ps-1">
                        {open.map((choice) => (
                          <DropdownMenuRadioItem
                            key={choice.semester?.id ?? cohort.cohortId}
                            value={`${cohort.cohortId}/${choice.semester?.id ?? ""}`}
                            data-cohort-id={cohort.cohortId}
                            data-semester-id={choice.semester?.id}
                            disabled={switching}
                            className="min-h-11 cursor-pointer py-2.5 ps-8 pe-2"
                            onSelect={(event) => event.preventDefault()}
                          >
                            <span className="min-w-0 truncate">
                              {choice.semester ? choice.semester.name : cohort.label}
                            </span>
                            {isActive(choice) && (
                              <span className="sr-only">{t("cohort.switcher.current")}</span>
                            )}
                          </DropdownMenuRadioItem>
                        ))}
                        {closed.length > 0 && (
                          <>
                            <DropdownMenuLabel className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                              {t("cohort.switcher.requestSection")}
                            </DropdownMenuLabel>
                            {closed.map((semester) => {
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
                                    {semester.requestStatus === "rejected" && (
                                      <div className="truncate text-xs text-muted-foreground">
                                        {t("cohort.switcher.requestRejected")}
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
                          </>
                        )}
                      </div>
                    )}
                  </>
                )}
              </DropdownMenuGroup>
            );
          })}
        </DropdownMenuRadioGroup>
      </div>
    </>
  );
}
