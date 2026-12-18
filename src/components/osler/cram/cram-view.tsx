"use client";

import * as React from "react";
import { BookOpenCheck, ChevronDown, Loader2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { useI18n } from "@/components/osler/i18n-provider";
import { EmptyState } from "@/components/osler/ui-primitives";
import { loadContentForTypes } from "@/lib/osler/content";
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
  type CramSourceQuestion,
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
  /** Whole sections whose manifest did not load. Counted, not named: a
   *  student does not need folder names, only to know the list is partial. */
  failedFolders: number;
}

/** Questions out of whatever shape a pack carries. Only the `questions` array
 *  is read: that is what a qbank pack holds, and a shape this does not
 *  recognise contributes nothing rather than a broken row. */
function questionsFrom(content: unknown): CramSourceQuestion[] {
  if (!content || typeof content !== "object") return [];
  const questions = (content as { questions?: unknown }).questions;
  if (!Array.isArray(questions)) return [];
  return questions.filter((q): q is CramSourceQuestion => {
    const candidate = q as Partial<CramSourceQuestion>;
    return Boolean(candidate && typeof candidate.id === "string" && typeof candidate.stem === "string" && Array.isArray(candidate.choices));
  });
}

export function CramView() {
  const { t } = useI18n();
  const [state, setState] = React.useState<"loading" | "ready" | "empty" | "failed">("loading");
  // Bumped by the retry button. The load reads the store and the packs, so a
  // retry has to re-run it rather than re-render what failed.
  const [attempt, setAttempt] = React.useState(0);
  const [data, setData] = React.useState<CramLoad>({ items: [], packs: 0, failedPacks: 0, failedFolders: 0 });
  const [mode, setMode] = React.useState<CramGroupMode>("topic");
  const [cursor, setCursor] = React.useState(0);
  const rowRefs = React.useRef<Map<string, HTMLElement>>(new Map());

  React.useEffect(() => {
    let cancelled = false;
    setState("loading");
    void (async () => {
      try {
        // Progress first: the "what I got wrong" grouping is the reason most
        // people open this, and a record read is cheap.
        const missed = new Set<string>();
        for (const record of storage.allRecords()) {
          if (record.deletedAt) continue;
          if (!record.correct) missed.add(`${record.uid}:${record.qid}`);
        }
        const { items: loaded, failedFolders } = await loadContentForTypes(["quiz", "bank"]);
        if (cancelled) return;
        const built: CramItem[] = [];
        let packs = 0;
        let failedPacks = 0;
        for (const entry of loaded) {
          if (!entry.content) {
            if (entry.node?.uid) failedPacks += 1;
            continue;
          }
          const questions = questionsFrom(entry.content);
          if (!questions.length) continue;
          packs += 1;
          const topic = entry.node?.title ?? null;
          const uid = entry.node?.uid ?? "";
          for (const question of questions) {
            built.push(toCramItem(question, { topic, missed: missed.has(`${uid}:${question.id}`) }));
          }
        }
        if (cancelled) return;
        setData({ items: built, packs, failedPacks, failedFolders: failedFolders.length });
        // Nothing to list because a folder failed is not "nothing to cram":
        // the render of this state is what caught it.
        setState(built.length ? "ready" : failedFolders.length > 0 ? "failed" : "empty");
      } catch {
        // Not "nothing to cram": the read itself failed, and a student who
        // has been working through these packs must not be told the list is
        // empty. Say it failed and offer the retry.
        if (!cancelled) setState("failed");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [attempt]);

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

  if (state === "failed") {
    return (
      <Card role="alert" className="mx-4 mt-4 flex flex-row items-center justify-between gap-3 px-3 py-2">
        <div className="min-w-0">
          <p className="text-sm font-medium">{t("cram.loadFailed")}</p>
          <p className="text-xs text-muted-foreground">{t("cram.loadFailedHint")}</p>
        </div>
        <Button size="sm" variant="outline" className="h-7 shrink-0 gap-1.5 text-xs" onClick={() => setAttempt((n) => n + 1)}>
          <RefreshCw className="size-3" /> {t("cram.retry")}
        </Button>
      </Card>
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
          {data.failedFolders > 0 ? (
            <p className="text-xs text-warning">{t("content.sectionsFailed")}</p>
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
