"use client";

import * as React from "react";
import { BookOpenCheck, ChevronDown, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/components/osler/i18n-provider";
import { EmptyState } from "@/components/osler/ui-primitives";
import { loadContentForTypes } from "@/lib/osler/content";
import { contentToQuestions } from "@/lib/osler/qbank-pool";
import { storage } from "@/lib/osler/storage";
import { cn } from "@/lib/utils";
import {
  cramCounts,
  flattenCramGroups,
  groupCramItems,
  stepCramIndex,
  toCramItem,
  type CramGroupMode,
  type CramItem,
} from "@/lib/osler/cram";

/**
 * Cram mode: every question and its answer, in one list you scroll at speed.
 *
 * Not a quiz, and deliberately not a session: it reads the packs the client
 * already has, marks the questions this student has got wrong, and puts the
 * stem, the correct option and one line of why on one row. The keyboard drives
 * it (j/k or the arrow keys, wrapping at both ends) because the whole point is
 * moving through forty questions without reaching for the mouse.
 *
 * It says what it does not know rather than guessing: a pack whose content did
 * not load is reported, not silently left out.
 */

interface CramLoad {
  items: CramItem[];
  packs: number;
  failedPacks: number;
}

export function CramView() {
  const { t } = useI18n();
  const [state, setState] = React.useState<"loading" | "ready" | "empty">("loading");
  const [data, setData] = React.useState<CramLoad>({ items: [], packs: 0, failedPacks: 0 });
  const [mode, setMode] = React.useState<CramGroupMode>("topic");
  const [cursor, setCursor] = React.useState(0);
  const rowRefs = React.useRef<Map<string, HTMLElement>>(new Map());

  React.useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        // Progress first: the "what I got wrong" grouping is the reason most
        // people open this, and a record read is cheap.
        const missed = new Set<string>();
        for (const record of storage.allRecords()) {
          if (record.deletedAt) continue;
          if (!record.correct) missed.add(`${record.uid}:${record.qid}`);
        }
        const { items: loaded } = await loadContentForTypes(["quiz", "bank"]);
        if (cancelled) return;
        const built: CramItem[] = [];
        let packs = 0;
        let failedPacks = 0;
        for (const entry of loaded) {
          if (!entry.content) {
            if (entry.node?.uid) failedPacks += 1;
            continue;
          }
          const uid = entry.node?.uid ?? "";
          // The pool is the app's one normalizer for a published pack: it maps
          // `question` to `stem`, `options` to `choices`, and an array
          // `correct` onto `correctOptions`. Reading pack JSON directly here is
          // what left this list empty on every real pack — content has never
          // carried the field names this file was filtering on.
          const questions = contentToQuestions(entry.content, uid, entry.node?.title).filter(
            // Written prompts come through the pool with no choices and no
            // answer; cram mode shows questions with an answer and nothing else.
            (question) => question.choices.length > 0 && question.correct >= 0,
          );
          if (!questions.length) continue;
          packs += 1;
          const topic = entry.node?.title ?? null;
          for (const question of questions) {
            const sourceUid = question.sourceUid || uid;
            built.push(toCramItem(question, { topic, missed: missed.has(`${sourceUid}:${question.id}`) }));
          }
        }
        if (cancelled) return;
        setData({ items: built, packs, failedPacks });
        setState(built.length ? "ready" : "empty");
      } catch {
        if (!cancelled) setState("empty");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const groups = React.useMemo(() => groupCramItems(data.items, mode), [data.items, mode]);
  const flat = React.useMemo(() => flattenCramGroups(groups), [groups]);
  const counts = React.useMemo(() => cramCounts(data.items), [data.items]);

  // Keep the cursor inside the list when the grouping changes.
  React.useEffect(() => {
    setCursor((current) => (flat.length ? Math.min(current, flat.length - 1) : 0));
  }, [flat.length]);

  React.useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      let delta = 0;
      if (event.key === "j" || event.key === "ArrowDown") delta = 1;
      else if (event.key === "k" || event.key === "ArrowUp") delta = -1;
      else if (event.key === "Home") {
        event.preventDefault();
        setCursor(0);
        return;
      } else if (event.key === "End") {
        event.preventDefault();
        setCursor(Math.max(0, flat.length - 1));
        return;
      } else return;
      event.preventDefault();
      setCursor((current) => stepCramIndex(current, delta, flat.length));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [flat.length]);

  // Scroll the highlighted row into view without yanking the page around.
  React.useEffect(() => {
    const item = flat[cursor];
    if (!item) return;
    rowRefs.current.get(item.id)?.scrollIntoView({ block: "nearest" });
  }, [cursor, flat]);

  if (state === "loading") {
    return (
      <div className="flex items-center gap-2 p-6 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
        {t("cram.loading")}
      </div>
    );
  }

  if (state === "empty") {
    return (
      <EmptyState
        icon={BookOpenCheck}
        title={t("cram.empty")}
        description={t("cram.emptyHint")}
      />
    );
  }

  let flatIndex = 0;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3">
        <div className="min-w-0">
          <p className="text-sm font-medium">
            {t("cram.counts", { total: counts.total, missed: counts.missed, why: counts.withWhy })}
          </p>
          <p className="text-xs text-muted-foreground">{t("cram.hint")}</p>
          {data.failedPacks > 0 ? (
            <p className="text-xs text-warning">{t("cram.failedPacks", { n: data.failedPacks })}</p>
          ) : null}
        </div>
        <div className="flex gap-1 rounded-md border border-border p-0.5">
          {(["topic", "missed"] as const).map((option) => (
            <Button
              key={option}
              type="button"
              size="sm"
              variant={mode === option ? "default" : "ghost"}
              onClick={() => setMode(option)}
              className="gap-1.5"
            >
              {t(option === "topic" ? "cram.group.topic" : "cram.group.missed")}
              {option === "missed" ? <span className="tabular-nums opacity-70">{counts.missed}</span> : null}
            </Button>
          ))}
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {groups.map((group) => (
          <section key={group.key} className="mb-6">
            <h2 className="mb-2 flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              <ChevronDown className="h-3.5 w-3.5" aria-hidden />
              {group.key === "missed" ? t("cram.group.missed") : group.key === "rest" ? t("cram.group.rest") : group.label}
              <span className="tabular-nums opacity-70">{group.items.length}</span>
            </h2>
            <ul className="space-y-1">
              {group.items.map((item) => {
                const active = flatIndex === cursor;
                flatIndex += 1;
                return (
                  <li
                    key={item.id}
                    ref={(node) => {
                      if (node) rowRefs.current.set(item.id, node);
                      else rowRefs.current.delete(item.id);
                    }}
                    onClick={() => {
                      const index = flat.findIndex((i) => i.id === item.id);
                      if (index >= 0) setCursor(index);
                    }}
                    className={cn(
                      "cursor-pointer rounded-md border px-3 py-2 transition-colors",
                      active ? "border-primary/50 bg-primary/5" : "border-transparent hover:bg-muted/40",
                    )}
                  >
                    <p className="text-sm" dir="auto">{item.stem}</p>
                    {/* dir="auto" on the row too: the stem above follows its own
                        content, so an answer row pinned to the UI direction would
                        sit on the opposite side of an Arabic page from the
                        question it answers. */}
                    <p className="mt-1 flex flex-wrap items-baseline gap-2 text-sm" dir="auto">
                      {/* The answer letter is Latin in every language. */}
                      <span
                        className="inline-flex h-5 min-w-5 items-center justify-center rounded bg-success-soft px-1 text-xs font-semibold text-success"
                        dir="ltr"
                        style={{ unicodeBidi: "isolate" }}
                      >
                        {item.correctLabels.join(", ") || "—"}
                      </span>
                      <span className="text-success" dir="auto">{item.correctText || t("cram.noAnswer")}</span>
                    </p>
                    {item.why ? (
                      <p className="mt-1 text-xs text-muted-foreground" dir="auto">{item.why}</p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}
