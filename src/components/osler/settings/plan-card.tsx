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
// The honest-empty rule, corrected: an instance that sells nothing answers
// `{ plan: null, ai: null, storage: null, packs: [] }` and this renders
// nothing. An account with no PLAN but a real allowance, real storage or a pack
// it owns is a different answer and gets shown — hiding it told a student whose
// plan lapsed that they owned nothing, while the content gate went on opening
// the pack they had paid for.
//
// Numbers are String() and dates go through dateLocale, per docs/numerals.md.
// ---------------------------------------------------------------------------

import * as React from "react";
import { Sparkles } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { dateLocale } from "@/lib/osler/i18n";
import { aiApi, type StudentPlan } from "@/components/osler/admin/admin-api";
import { planCardView } from "@/lib/osler/plan-card-state";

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

  const view = planCardView(loaded, state);
  if (view.kind === "hidden") return null;

  const answersPerDay = view.answersPerDay;
  const answersUsed = view.answersUsed;
  const share = answersPerDay > 0 ? Math.min(1, answersUsed / answersPerDay) : 0;

  return (
    <section className="rounded-lg border p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-semibold">
          <Sparkles className="size-4" /> {t("settings.plan.title")}
        </h3>
        <span className="text-sm font-semibold">
          {view.kind === "plan" ? view.name : t("settings.plan.free")}
        </span>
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

        {view.kind === "plan" && view.voiceMinutesPerDay ? (
          <p className="text-muted-foreground">
            {t("settings.plan.voice", { minutes: String(view.voiceMinutesPerDay) })}
          </p>
        ) : null}

        {view.storage ? (
          <p className="text-muted-foreground">
            {t("settings.plan.storage", {
              used: megabytes(view.storage.usedBytes),
              total: megabytes(view.storage.limitBytes),
            })}
          </p>
        ) : null}

        {view.kind === "free" && view.packs.length > 0 ? (
          <p className="text-muted-foreground">{t("settings.plan.packsOwned", { packs: view.packs.join(", ") })}</p>
        ) : null}

        {view.kind === "plan" ? (
          <p className="text-xs text-muted-foreground">
            {view.expiresAt
              ? t("settings.plan.until", { date: new Date(view.expiresAt).toLocaleDateString(dateLocale(lang), { dateStyle: "medium" }) })
              : t("settings.plan.noEnd")}
          </p>
        ) : (
          // Says what happened without guessing why: the API cannot tell a plan
          // that ended from one that was never bought, and inventing the reason
          // is how a card ends up wrong about someone's account.
          <p className="text-xs text-muted-foreground">{t("settings.plan.freeNote")}</p>
        )}

        <p className="text-xs text-muted-foreground">{t("settings.plan.atLimit")}</p>
      </div>
    </section>
  );
}
