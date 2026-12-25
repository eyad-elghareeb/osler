"use client";

/**
 * Which cohort the admin panel is looking at.
 *
 * Three rules, each of them about not lying:
 *
 * 1. It starts on the cohort the server reports for this request (`current`
 *    from /v1/admin/cohorts), never on "all". A control that opened on "all"
 *    would change what every existing admin sees the moment it shipped.
 * 2. The selection lives in the URL (`?cohort=`), so a link keeps its filter
 *    and a refresh cannot silently widen it.
 * 3. It shows what the last read ANSWERED FOR, not what it asked for. That
 *    comes from the `x-osler-cohort` header (see admin-cohort.ts in the
 *    Worker): a cohort id, "all", "instance", or nothing at all when the
 *    Worker predates the header - and then the control says so instead of
 *    repeating the selection back as if it were true.
 *
 * A single-cohort instance gets no control: there is nothing to choose, and an
 * always-present select with one option is noise that suggests otherwise.
 */
import * as React from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Globe2 } from "lucide-react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useI18n } from "@/components/osler/i18n-provider";
import { cn } from "@/lib/utils";
import {
  adminApi,
} from "@/components/osler/admin/admin-api";
import { cohortAnswerFor, cohortSelectionFromSearch, onCohortEcho, type CohortEcho } from "@/components/osler/admin/admin-api/cohort";

const ALL = "all";

export function CohortControl({ variant = "bar" }: { variant?: "bar" | "sheet" }) {
  const sheet = variant === "sheet";
  const { t } = useI18n();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [state, setState] = React.useState<{ current: string; cohorts: string[]; global: boolean } | null>(null);
  const [echo, setEcho] = React.useState<CohortEcho | null>(null);

  React.useEffect(() => {
    let cancelled = false;
    adminApi
      .cohorts()
      .then((answer) => {
        if (!cancelled) setState({ current: answer.current, cohorts: answer.cohorts, global: answer.scope?.global !== false });
      })
      // No list, no control: a guessed cohort list is worse than none.
      .catch(() => { if (!cancelled) setState({ current: "", cohorts: [], global: true }); });
    return () => { cancelled = true; };
  }, []);

  React.useEffect(() => onCohortEcho(setEcho), []);

  if (!state || state.cohorts.length < 2) return null;

  // Absent parameter means the server's own cohort - the host's - which is the
  // default this control must show. Never "all".
  const selection = cohortSelectionFromSearch(searchParams.toString()) ?? state.current;

  const choose = (next: string) => {
    const params = new URLSearchParams(searchParams.toString());
    if (next === state.current) params.delete("cohort");
    else params.set("cohort", next);
    const query = params.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
  };

  // Which screen asked, from the page the read was made on - not from the API
  // path, which never matched the route and left `answered` null on every
  // screen, so this control said "another screen's answer" about its own read.
  const answered = cohortAnswerFor(echo, pathname);
  const answeredLabel = !echo
    ? t("admin.cohort.answerUnknown")
    : answered === ALL
      ? t("admin.cohort.answerAll")
      : answered === "instance"
        ? t("admin.cohort.answerInstance")
        : answered
          ? answered
          : t("admin.cohort.answerOther", { cohort: echo.cohort });

  return (
    <div className={cn("min-w-0 items-center gap-1.5", sheet ? "flex w-full" : "hidden md:flex")} data-cohort-control>
      <Globe2 className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <Select value={selection} onValueChange={choose}>
        <SelectTrigger
          className={cn(
            "gap-1.5 px-2",
            sheet ? "h-11 min-w-0 flex-1 overflow-hidden text-sm *:data-[slot=select-value]:min-w-0 *:data-[slot=select-value]:overflow-hidden" : "h-11 w-auto min-w-[7rem] rounded-full px-3 text-xs",
          )}
          aria-label={t("admin.cohort.label")}
          title={`${t("admin.cohort.label")} — ${t("admin.cohort.answered", { cohort: answeredLabel })}`}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {state.cohorts.map((cohort) => (
            <SelectItem key={cohort} value={cohort}>
              {cohort === state.current ? `${cohort} (${t("admin.cohort.current")})` : cohort}
            </SelectItem>
          ))}
          <SelectItem value={ALL}>{state.global ? t("admin.cohort.all") : t("admin.cohort.allMine")}</SelectItem>
        </SelectContent>
      </Select>
      {/* What the screen actually answered for. Separate from the select on
          purpose: the selection is an intention, this is the fact. */}
      <span className={cn("text-muted-foreground", sheet ? "max-w-[38%] shrink-0 truncate text-xs" : "hidden max-w-32 truncate text-2xs lg:inline")} data-cohort-answer>
        {answeredLabel}
      </span>
    </div>
  );
}

