"use client";

// ---------------------------------------------------------------------------
// "Your plan", for the student.
//
// Three things, in the unit the plan was sold in: what you are on, how much of
// today's answers you have used, and how much storage it includes. Nothing here
// decides anything. The numbers come from the Worker's own resolution — the
// same one the content gate and the AI budget use — and this component only
// prints them.
//
// The honest-empty rule: an instance with no plans configured answers
// `{ plan: null }`, and then this renders nothing at all. Most instances sell
// nothing, and a student should not meet an empty box explaining a feature
// their school does not have.
//
// Numbers are String() and dates go through dateLocale, per docs/numerals.md.
// ---------------------------------------------------------------------------

import * as React from "react";
import { Sparkles } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { dateLocale } from "@/lib/osler/i18n";
import { aiApi, type StudentPlan } from "@/components/osler/admin/admin-api";

function megabytes(bytes: number): string {
  return String(Math.round(bytes / 1_000_000));
}

export function PlanCard() {
  const { t, lang } = useI18n();
  const [state, setState] = React.useState<StudentPlan | null>(null);
  const [loaded, setLoaded] = React.useState(false);

  React.useEffect(() => {
    let alive = true;
    aiApi
      .studentPlan()
      .then((res) => {
        if (alive) setState(res);
      })
      // A failed read is not worth a sentence here: this is a summary of
      // something the student can still use, and a red box on the account page
      // would say more than the failure means. The AI refusal itself is where
      // a real limit speaks.
      .catch(() => {})
      .finally(() => {
        if (alive) setLoaded(true);
      });
    return () => {
      alive = false;
    };
  }, []);

  if (!loaded || !state?.plan) return null;

  const plan = state.plan;
  const answersPerDay = state.ai?.answersPerDay ?? plan.answersPerDay;
  const answersUsed = state.ai?.answersUsedToday ?? 0;
  const share = answersPerDay > 0 ? Math.min(1, answersUsed / answersPerDay) : 0;

  return (
    <section className="rounded-lg border p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-semibold">
          <Sparkles className="size-4" /> {t("settings.plan.title")}
        </h3>
        <span className="text-sm font-semibold">{plan.name}</span>
      </div>

      <div className="mt-3 space-y-3 text-sm">
        <div>
          <p className="text-muted-foreground">
            {t("settings.plan.answers", { used: String(answersUsed), total: String(answersPerDay) })}
          </p>
          <div
            className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-muted"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={answersPerDay}
            aria-valuenow={answersUsed}
          >
            <div className="h-full rounded-full bg-primary" style={{ width: `${Math.round(share * 100)}%` }} />
          </div>
        </div>

        {state.storage ? (
          <p className="text-muted-foreground">
            {t("settings.plan.storage", {
              used: megabytes(state.storage.usedBytes),
              total: megabytes(state.storage.limitBytes),
            })}
          </p>
        ) : null}

        <p className="text-xs text-muted-foreground">
          {plan.expiresAt
            ? t("settings.plan.until", { date: new Date(plan.expiresAt).toLocaleDateString(dateLocale(lang), { dateStyle: "medium" }) })
            : t("settings.plan.noEnd")}
        </p>

        <p className="text-xs text-muted-foreground">{t("settings.plan.atLimit")}</p>
      </div>
    </section>
  );
}
