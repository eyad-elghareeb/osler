"use client";

/**
 * D1 question banks inside the Custom tab, UWorld-style: pick bank(s),
 * tick topics and subtopics with their question counts, choose how many
 * questions and in which order, then launch into the normal quiz view.
 *
 * A bank is not a pack: no file, no local copy, and its answer key never
 * reaches the browser. Questions enter the session key-stripped
 * (`correct: -1`, `d1BankId` set) and the server grades each submitted
 * answer — the same shape a scheduled exam attempt already uses.
 */

import * as React from "react";
import { ChevronDown, Database, Loader2, Play, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { useI18n } from "@/components/osler/i18n-provider";
import { OslerCard, Pill, SectionHeading, SegmentedControl } from "@/components/osler/ui-primitives";
import {
  listD1Banks,
  listD1BankTopics,
  listD1Questions,
  type D1Bank,
  type D1BankTopics,
} from "@/lib/osler/cloud";
import { haptic } from "@/lib/osler/native";
import type { PoolQuestion } from "@/lib/osler/qbank-pool";
import { cn } from "@/lib/utils";
import { toast } from "@/hooks/use-toast";
import type { TestMode } from "./shared";
import type { EngineType } from "@/lib/osler/types";

type BanksState =
  | { kind: "loading" }
  | { kind: "failed" }
  | { kind: "ready"; banks: D1Bank[] };

interface BankSelection {
  topics: D1BankTopics | null;
  topicsFailed: boolean;
  /** Selected topic (chapter) names; "" is uncategorized. */
  chapters: Set<string>;
  /** Selected subtopics as `${topic}\0${tag}` — scoped to their topic, so
   *  the same tag name under two topics is two different ticks. Empty for a
   *  topic means every subtopic of that topic. */
  tags: Set<string>;
  expanded: Set<string>;
}

const MAX_COUNT = 50;

export function D1CustomBuilder({
  testMode,
  onStartCustomSession,
}: {
  testMode: TestMode;
  onStartCustomSession?: (
    pool: PoolQuestion[],
    meta: { title: string; engine: EngineType; mode?: TestMode; timerMinutes?: number },
  ) => void;
}) {
  const { t } = useI18n();
  const [state, setState] = React.useState<BanksState>({ kind: "loading" });
  const [selected, setSelected] = React.useState<Map<string, BankSelection>>(new Map());
  const [countInput, setCountInput] = React.useState("20");
  const [order, setOrder] = React.useState<"sequential" | "random">("random");
  const [difficulty, setDifficulty] = React.useState<string>("");
  const [starting, setStarting] = React.useState(false);

  const load = React.useCallback(async () => {
    setState({ kind: "loading" });
    try {
      const res = await listD1Banks();
      setState({ kind: "ready", banks: res.banks ?? [] });
    } catch {
      setState({ kind: "failed" });
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load]);

  const toggleBank = React.useCallback(
    async (bank: D1Bank) => {
      haptic("selection");
      if (selected.has(bank.id)) {
        setSelected((prev) => {
          const next = new Map(prev);
          next.delete(bank.id);
          return next;
        });
        return;
      }
      const entry: BankSelection = {
        topics: null,
        topicsFailed: false,
        chapters: new Set(),
        tags: new Set(),
        expanded: new Set(),
      };
      setSelected((prev) => new Map(prev).set(bank.id, entry));
      try {
        const topics = await listD1BankTopics(bank.id);
        setSelected((prev) => {
          const current = prev.get(bank.id);
          if (!current) return prev;
          const next = new Map(prev);
          next.set(bank.id, {
            ...current,
            topics,
            // UWorld default: everything ticked, untick to narrow.
            chapters: new Set(topics.topics.map((topic) => topic.name)),
          });
          return next;
        });
      } catch {
        setSelected((prev) => {
          const current = prev.get(bank.id);
          if (!current) return prev;
          const next = new Map(prev);
          next.set(bank.id, { ...current, topicsFailed: true });
          return next;
        });
      }
    },
    [selected],
  );

  const patchSelection = React.useCallback((bankId: string, patch: Partial<BankSelection>) => {
    setSelected((prev) => {
      const current = prev.get(bankId);
      if (!current) return prev;
      const next = new Map(prev);
      next.set(bankId, { ...current, ...patch });
      return next;
    });
  }, []);

  const selectedBanks = state.kind === "ready" ? state.banks.filter((bank) => selected.has(bank.id)) : [];
  const available = selectedBanks.reduce((sum, bank) => {
    const selection = selected.get(bank.id);
    if (!selection?.topics) return sum;
    let bankAvailable = selection.topics.topics
      .filter((topic) => selection.chapters.has(topic.name))
      .reduce((topicSum, topic) => {
        const picked = topic.subtopics.filter((sub) => selection.tags.has(`${topic.name}\0${sub.name}`));
        // Subtopics ticked: only those questions match (upper bound — a
        // question can carry two ticked tags).
        return topicSum + (picked.length ? Math.min(topic.count, picked.reduce((n, sub) => n + sub.count, 0)) : topic.count);
      }, 0);
    if (difficulty) {
      const cap = selection.topics.difficulties.find((entry) => entry.name === difficulty)?.count ?? 0;
      bankAvailable = Math.min(bankAvailable, cap);
    }
    return sum + bankAvailable;
  }, 0);
  const difficulties = React.useMemo(() => {
    const names = new Set<string>();
    for (const selection of selected.values()) {
      for (const entry of selection.topics?.difficulties ?? []) names.add(entry.name);
    }
    return [...names].sort();
  }, [selected]);
  const desiredCount = Math.max(1, Math.min(parseInt(countInput) || 1, MAX_COUNT));
  const topicsReady = selectedBanks.length > 0 && selectedBanks.every((bank) => selected.get(bank.id)?.topics);
  const canStart = !!onStartCustomSession && topicsReady && available > 0 && !starting;

  const start = async () => {
    if (!canStart || !onStartCustomSession) return;
    setStarting(true);
    try {
      const perBank = await Promise.all(
        selectedBanks.map(async (bank) => {
          const selection = selected.get(bank.id)!;
          // One fetch per ticked topic when subtopics narrow it, so a tag
          // only ever matches inside its own topic; topics without ticked
          // subtopics share one fetch.
          const groups = new Map<string, { chapters: string[]; tags: string[] }>();
          for (const topic of selection.topics!.topics) {
            if (!selection.chapters.has(topic.name)) continue;
            const picked = topic.subtopics
              .filter((sub) => selection.tags.has(`${topic.name}\0${sub.name}`))
              .map((sub) => sub.name);
            const key = picked.length ? `t:${topic.name}` : "all";
            const group = groups.get(key) ?? { chapters: [], tags: picked };
            group.chapters.push(topic.name);
            groups.set(key, group);
          }
          const fetched = await Promise.all(
            [...groups.values()].map((group) =>
              listD1Questions(bank.id, {
                limit: desiredCount,
                chapters: group.chapters,
                tags: group.tags,
                difficulty: difficulty || undefined,
                order,
              }),
            ),
          );
          const seen = new Set<string>();
          const questions = fetched
            .flatMap((res) => res.questions)
            .filter((q) => q.options.length >= 2 && !seen.has(q.id) && seen.add(q.id));
          return questions.map(
            (q): PoolQuestion => ({
              id: q.id,
              stem: q.stem,
              choices: q.options,
              // Key-stripped: the server grades, the verdict patches this in.
              correct: -1,
              multiple: q.multiple || undefined,
              minSelect: q.minSelect,
              maxSelect: q.maxSelect,
              explanation: "",
              tags: q.tags,
              difficulty: q.difficulty ?? undefined,
              chapter: q.chapter ?? undefined,
              sourceUid: `d1:${bank.id}`,
              sourceTitle: bank.name,
              d1BankId: bank.id,
            }),
          );
        }),
      );
      // Interleave banks so sequential order does not let the first bank
      // fill the whole test.
      let pool: PoolQuestion[] = [];
      for (let i = 0; pool.length < desiredCount && perBank.some((list) => i < list.length); i++) {
        for (const list of perBank) if (list[i]) pool.push(list[i]);
      }
      if (order === "random") {
        for (let i = pool.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [pool[i], pool[j]] = [pool[j], pool[i]];
        }
      }
      pool = pool.slice(0, desiredCount);
      if (pool.length === 0) {
        toast({ title: t("qbank.create.filterEmptyTitle"), description: t("qbank.create.filterEmptyDesc") });
        return;
      }
      haptic("success");
      onStartCustomSession(pool, {
        title:
          selectedBanks.length === 1
            ? selectedBanks[0].name
            : t("qbank.banks.manyTitle", { n: String(selectedBanks.length) }),
        engine: "bank",
        mode: testMode,
        timerMinutes: testMode === "timed" ? pool.length : undefined,
      });
    } catch {
      toast({ title: t("qbank.banks.runnerFailed"), description: t("qbank.banks.loadFailedBody"), variant: "destructive" });
    } finally {
      setStarting(false);
    }
  };

  if (state.kind === "loading") return null;

  if (state.kind === "failed") {
    return (
      <Card role="alert" className="flex flex-row items-center justify-between gap-2 px-3 py-2">
        <div className="min-w-0">
          <p className="text-xs font-medium">{t("qbank.banks.loadFailed")}</p>
          <p className="text-2xs text-muted-foreground">{t("qbank.banks.loadFailedBody")}</p>
        </div>
        <Button size="sm" variant="outline" className="h-7 shrink-0 gap-1.5 text-xs" onClick={() => { haptic("light"); void load(); }}>
          <RefreshCw className="size-3" /> {t("qbank.banks.retry")}
        </Button>
      </Card>
    );
  }

  if (state.banks.length === 0) return null;

  return (
    <OslerCard data-slot="d1-custom-builder">
      <SectionHeading icon={Database} description={t("qbank.banks.customHint")}>
        {t("qbank.banks.title")}
      </SectionHeading>

      {/* Bank checklist */}
      <div className="mt-4 space-y-1" role="group" aria-label={t("qbank.banks.title")}>
        {state.banks.map((bank) => {
          const isSelected = selected.has(bank.id);
          return (
            <label
              key={bank.id}
              className={cn(
                "flex min-h-11 cursor-pointer items-center gap-3 rounded-lg px-3 py-2 transition-colors",
                isSelected ? "bg-primary/8" : "hover:bg-muted/60",
                !bank.available && "cursor-not-allowed opacity-60",
              )}
            >
              <Checkbox
                aria-label={bank.name}
                checked={isSelected}
                disabled={!bank.available}
                onCheckedChange={() => void toggleBank(bank)}
                className="size-4 shrink-0"
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium" title={bank.name}>{bank.name}</span>
                <span className="block text-2xs text-muted-foreground">
                  {bank.available
                    ? t(bank.questions === 1 ? "qbank.banks.questionOne" : "qbank.banks.questionMany", { n: String(bank.questions) })
                    : t("qbank.banks.unavailable")}
                </span>
              </span>
              <span className="shrink-0 rounded border border-primary/40 bg-primary/10 px-1 text-[11px] font-bold uppercase leading-4 text-primary">D1</span>
            </label>
          );
        })}
      </div>

      {/* Topic tree per selected bank */}
      {selectedBanks.map((bank) => {
        const selection = selected.get(bank.id)!;
        return (
          <div key={bank.id} className="mt-4 border-t border-border pt-3">
            <div className="flex items-center gap-2">
              <h3 className="min-w-0 flex-1 truncate text-sm font-semibold">{bank.name}</h3>
              {selection.topics && (
                <>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-6 px-2 text-xs"
                    onClick={() => {
                      haptic("selection");
                      patchSelection(bank.id, {
                        chapters: new Set(selection.topics!.topics.map((topic) => topic.name)),
                        tags: new Set(),
                      });
                    }}
                  >
                    {t("qbank.chapters.selectAll")}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-6 px-2 text-xs"
                    onClick={() => {
                      haptic("selection");
                      patchSelection(bank.id, { chapters: new Set(), tags: new Set() });
                    }}
                  >
                    {t("qbank.chapters.clear")}
                  </Button>
                </>
              )}
            </div>

            {!selection.topics && !selection.topicsFailed && (
              <div className="grid place-items-center py-6" aria-busy="true">
                <Loader2 className="size-4 animate-spin text-muted-foreground" />
              </div>
            )}
            {selection.topicsFailed && (
              <p role="alert" className="py-3 text-xs text-muted-foreground">{t("qbank.banks.loadFailedBody")}</p>
            )}
            {selection.topics && selection.topics.topics.length === 0 && (
              <p className="py-3 text-xs text-muted-foreground">{t("qbank.banks.empty")}</p>
            )}
            {selection.topics && selection.topics.topics.length > 0 && (
              <div className="mt-2 max-h-72 space-y-0.5 overflow-y-auto osler-scroll pe-1">
                {selection.topics.topics.map((topic) => {
                  const topicChecked = selection.chapters.has(topic.name);
                  const expanded = selection.expanded.has(topic.name);
                  const label = topic.name || t("qbank.banks.uncategorized");
                  return (
                    <div key={topic.name || "__uncategorized"}>
                      <div
                        className={cn(
                          "flex min-h-10 items-center gap-2 rounded-lg px-2 py-1.5 transition-colors",
                          topicChecked ? "bg-primary/8" : "hover:bg-muted/60",
                        )}
                      >
                        <Checkbox
                          aria-label={label}
                          checked={topicChecked}
                          onCheckedChange={() => {
                            haptic("light");
                            const chapters = new Set(selection.chapters);
                            const tags = new Set(selection.tags);
                            if (topicChecked) {
                              chapters.delete(topic.name);
                              for (const key of [...tags]) if (key.startsWith(`${topic.name}\0`)) tags.delete(key);
                            } else chapters.add(topic.name);
                            patchSelection(bank.id, { chapters, tags });
                          }}
                          className="size-4 shrink-0"
                        />
                        <span className="min-w-0 flex-1 truncate text-sm" title={label}>{label}</span>
                        <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">({topic.count})</span>
                        {topic.subtopics.length > 0 && (
                          <button
                            type="button"
                            aria-expanded={expanded}
                            aria-label={t("qbank.banks.subtopicsOf", { name: label })}
                            onClick={() => {
                              const next = new Set(selection.expanded);
                              if (expanded) next.delete(topic.name);
                              else next.add(topic.name);
                              patchSelection(bank.id, { expanded: next });
                            }}
                            className="grid size-11 shrink-0 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                          >
                            <ChevronDown className={cn("size-4 transition-transform", expanded && "rotate-180")} />
                          </button>
                        )}
                      </div>
                      {expanded && topic.subtopics.length > 0 && (
                        <div className="ms-6 space-y-0.5 border-s border-border ps-2">
                          {topic.subtopics.map((subtopic) => {
                            const subKey = `${topic.name}\0${subtopic.name}`;
                            const subChecked = selection.tags.has(subKey);
                            return (
                              <label
                                key={subtopic.name}
                                className={cn(
                                  "flex min-h-9 cursor-pointer items-center gap-2 rounded-lg px-2 py-1 transition-colors",
                                  subChecked ? "bg-primary/8" : "hover:bg-muted/60",
                                )}
                              >
                                <Checkbox
                                  aria-label={subtopic.name}
                                  checked={subChecked}
                                  onCheckedChange={() => {
                                    haptic("light");
                                    const tags = new Set(selection.tags);
                                    if (subChecked) tags.delete(subKey);
                                    else tags.add(subKey);
                                    // Picking a subtopic implies its topic.
                                    const chapters = new Set(selection.chapters);
                                    if (!subChecked) chapters.add(topic.name);
                                    patchSelection(bank.id, { tags, chapters });
                                  }}
                                  className="size-4 shrink-0"
                                />
                                <span className="min-w-0 flex-1 truncate text-xs" title={subtopic.name}>{subtopic.name}</span>
                                <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">({subtopic.count})</span>
                              </label>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}

      {/* Count / order / difficulty / start */}
      {selectedBanks.length > 0 && (
        <div className="mt-4 space-y-3 border-t border-border pt-3">
          {difficulties.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-muted-foreground">{t("qbank.create.difficulty")}</span>
              <Pill active={difficulty === ""} onClick={() => { haptic("selection"); setDifficulty(""); }}>
                {t("qbank.create.difficultyAll")}
              </Pill>
              {difficulties.map((name) => (
                <Pill key={name} active={difficulty === name} onClick={() => { haptic("selection"); setDifficulty(name); }}>
                  {name}
                </Pill>
              ))}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-1" role="group" aria-label={t("qbank.create.countStepper")}>
              {[10, 20, 40].map((n) => (
                <button
                  key={n}
                  type="button"
                  onClick={() => { haptic("light"); setCountInput(String(n)); }}
                  className={cn(
                    "rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors",
                    desiredCount === n
                      ? "border-primary bg-primary/10 text-primary-bright"
                      : "border-border bg-card text-muted-foreground hover:border-primary/40 hover:text-foreground",
                  )}
                >
                  {n}
                </button>
              ))}
              <input
                aria-label={t("qbank.create.countStepper")}
                type="number"
                inputMode="numeric"
                min={1}
                max={MAX_COUNT}
                value={countInput}
                onChange={(event) => setCountInput(event.target.value)}
                className="h-8 w-16 rounded-lg border border-border bg-card text-center text-sm font-medium tabular-nums focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
              />
            </div>
            <span className="text-xs text-muted-foreground">
              {t("qbank.create.availableAfterFilter", { n: available })}
            </span>
            <div className="ms-auto flex items-center gap-2">
              <span className="text-xs text-muted-foreground">{t("qbank.home.questionOrder")}:</span>
              <SegmentedControl
                label={t("qbank.home.questionOrder")}
                value={order}
                onChange={(next) => { haptic("selection"); setOrder(next); }}
                options={[
                  { value: "sequential" as const, label: t("qbank.home.defaultOrder") },
                  { value: "random" as const, label: t("qbank.home.randomized") },
                ]}
              />
            </div>
          </div>
          <Button onClick={() => void start()} disabled={!canStart} className="h-11 w-full rounded-xl text-sm font-semibold">
            {starting ? <Loader2 className="me-2 size-4 animate-spin" /> : <Play className="me-2 size-4" />}
            {t("qbank.banks.startTest")}
          </Button>
        </div>
      )}
    </OslerCard>
  );
}
