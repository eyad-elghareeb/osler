"use client";

/**
 * QBank → Create test → "Build from IDs".
 *
 * A person who has a list of question IDs (from a review screen, a corrections
 * sheet, a support thread, a colleague) should be able to paste it and get a
 * test with exactly those questions, in that order. Everything about the ID
 * format lives behind `parseQuestionRefList` / `normalizeQuestionRef` in
 * `lib/osler/question-refs`, and the ID → question lookup behind
 * `lib/osler/question-ref-index`, so a change of format is a change to those
 * two files and not to this panel.
 *
 * The panel never builds a shorter test than it promised. Anything that does
 * not resolve (unknown ID, unparseable token, a pack that fails to load) is
 * counted and listed on screen before the test starts, and again after it
 * starts if the count changed.
 */

import * as React from "react";
import { AlertCircle, ClipboardList, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { OslerCard, SectionHeading } from "@/components/osler/ui-primitives";
import { useI18n } from "@/components/osler/i18n-provider";
import { toast } from "@/hooks/use-toast";
import { haptic } from "@/lib/osler/native";
import { buildQuestionPool, type OrderMode, type PoolQuestion } from "@/lib/osler/qbank-pool";
import { parseQuestionRefList } from "@/lib/osler/question-refs";
import {
  loadIndexWithin,
  loadQuestionRefIndex,
  resetQuestionRefIndexCache,
  resolveQuestionRefs,
  type QuestionRefIndex,
} from "@/lib/osler/question-ref-index";
import type { AnyContent, ContentTreeNode, EngineType } from "@/lib/osler/types";
import type { TestMode } from "./shared";

export interface IdBuilderSessionMeta {
  title: string;
  engine: EngineType;
  mode?: TestMode;
  timerMinutes?: number;
}

export function IdBuilder({
  tree,
  onLoadPack,
  testMode,
  timerMinutes,
  order,
  onStartCustomSession,
}: {
  tree: ContentTreeNode[];
  onLoadPack: (node: ContentTreeNode) => Promise<AnyContent | null>;
  testMode: TestMode;
  timerMinutes?: number;
  order: OrderMode;
  onStartCustomSession?: (pool: PoolQuestion[], meta: IdBuilderSessionMeta) => void;
}) {
  const { t } = useI18n();
  const [text, setText] = React.useState("");
  const [index, setIndex] = React.useState<QuestionRefIndex | null>(null);
  const [indexState, setIndexState] = React.useState<"idle" | "loading" | "ready" | "unavailable">("idle");
  const [busy, setBusy] = React.useState(false);
  // "Checking" alone is a lie once it has been a while: say the wait is longer
  // than usual rather than let a slow fetch look like a stuck one.
  const [slowLookup, setSlowLookup] = React.useState(false);
  React.useEffect(() => {
    if (indexState !== "loading") {
      setSlowLookup(false);
      return;
    }
    const timer = setTimeout(() => setSlowLookup(true), 6_000);
    return () => clearTimeout(timer);
  }, [indexState]);

  const parsed = React.useMemo(() => parseQuestionRefList(text), [text]);

  // Load the index the first time there is something to resolve. It is one
  // small content file, fetched through the same cache-busted content path as
  // the manifests, and memoized for the session.
  // One load per paste, and it always ends. The previous version keyed the
  // effect on indexState, so setting it to "loading" re-ran the effect, the
  // early return skipped the work, and the CLEANUP marked the in-flight load
  // cancelled - so the fetch could resolve, or time out, and the card stayed in
  // "Checking IDs..." forever. That is why a fifteen-second escape hatch did
  // nothing: the handler that would have used it had already been discarded.
  // The deadline is now a timer that sets the state itself (loadIndexWithin),
  // so no future failure mode - a hung connection, a promise that never
  // settles - can leave the card loading.
  const loadStarted = React.useRef(false);
  React.useEffect(() => {
    if (parsed.refs.length === 0) {
      loadStarted.current = false; // clearing the box allows a retry
      return;
    }
    if (loadStarted.current) return;
    loadStarted.current = true;
    setIndexState("loading");
    return loadIndexWithin(
      () => loadQuestionRefIndex("qbank"),
      15_000,
      (loaded) => {
        setIndex(loaded);
        setIndexState(loaded ? "ready" : "unavailable");
      },
    );
  }, [parsed.refs.length]);

  const resolution = React.useMemo(
    () => (index && parsed.refs.length > 0 ? resolveQuestionRefs(parsed.refs, index, "qbank") : null),
    [index, parsed.refs],
  );

  const matched = resolution?.found.length ?? 0;
  const missing = resolution?.missing ?? [];
  const duplicates = React.useMemo(
    () => Array.from(new Set([...parsed.duplicates, ...(resolution?.duplicates ?? [])])),
    [parsed.duplicates, resolution],
  );

  const leafByPath = React.useMemo(() => {
    const map = new Map<string, ContentTreeNode>();
    const walk = (nodes: ContentTreeNode[]) => {
      for (const node of nodes) {
        if (node.items.length > 0) walk(node.items);
        else map.set(node.path.replace(/\/+$/, ""), node);
      }
    };
    walk(tree);
    return map;
  }, [tree]);

  const handleBuild = async () => {
    if (!onStartCustomSession || !resolution || resolution.found.length === 0 || busy) return;
    setBusy(true);
    try {
      // Resolve every distinct pack once, then rank the pool by paste order.
      const rank = new Map<string, number>();
      const nodes: ContentTreeNode[] = [];
      for (const target of resolution.found) {
        const node = leafByPath.get(target.path);
        if (!node) continue;
        if (!nodes.includes(node)) nodes.push(node);
        rank.set(`${node.uid}|${target.id}`, rank.size);
      }
      const entries: { node: ContentTreeNode; content: AnyContent }[] = [];
      const failedPacks: string[] = [];
      for (const node of nodes) {
        const content = await onLoadPack(node);
        if (content) entries.push({ node, content });
        else failedPacks.push(node.title);
      }

      let pool = buildQuestionPool(entries).filter((q) => rank.has(`${q.sourceUid}|${q.id}`));
      pool.sort((a, b) => (rank.get(`${a.sourceUid}|${a.id}`) ?? 0) - (rank.get(`${b.sourceUid}|${b.id}`) ?? 0));
      if (order === "random") {
        for (let i = pool.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [pool[i], pool[j]] = [pool[j], pool[i]];
        }
      }

      if (pool.length === 0) {
        toast({ title: t("qbank.ids.noneMatchedTitle"), description: t("qbank.ids.noneMatchedDesc") });
        return;
      }

      // Never hand over a shorter test without saying so. A pack that failed
      // to load already explains the shortfall, so the two notices never both
      // fire for the same missing questions.
      if (failedPacks.length > 0) {
        toast({
          title: t("qbank.ids.packFailedTitle"),
          description: t("qbank.ids.packFailed", { n: failedPacks.length }),
        });
      } else if (pool.length < resolution.found.length) {
        toast({
          title: t("qbank.ids.partialTitle"),
          description: t("qbank.ids.partialDesc", { n: resolution.found.length - pool.length }),
        });
      }

      const hasMcq = pool.some((q) => q.correct >= 0);
      const hasWritten = pool.some((q) => q.correct < 0);
      const engine: EngineType = hasMcq && hasWritten ? "mixed" : hasWritten ? "written" : "quiz";
      haptic("selection");
      onStartCustomSession(pool, {
        title: t("qbank.ids.sessionTitle"),
        engine,
        mode: testMode,
        timerMinutes,
      });
    } finally {
      setBusy(false);
    }
  };

  const canBuild = !!onStartCustomSession && matched > 0 && !busy;

  return (
    <OslerCard data-walkthrough="qbank-create-ids">
      <SectionHeading icon={ClipboardList} description={t("qbank.ids.hint")}>
        {t("qbank.ids.title")}
      </SectionHeading>

      <div className="mt-3 space-y-3">
        <Textarea
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder={t("qbank.ids.placeholder")}
          dir="ltr"
          rows={4}
          className="font-mono text-xs"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          aria-label={t("qbank.ids.title")}
        />

        {parsed.tokens.length > 0 && (
          <div className="space-y-2 text-xs">
            {indexState === "ready" && (
              <p className="text-muted-foreground">
                {t("qbank.ids.summary", { matched, total: parsed.refs.length })}
              </p>
            )}
            {(indexState === "loading" || indexState === "idle") && (
              <p className="text-muted-foreground">
                {t("qbank.ids.indexLoading")}
                {slowLookup && indexState === "loading" ? ` ${t("qbank.ids.indexSlow")}` : ""}
              </p>
            )}

            {indexState === "unavailable" && (
              <div className="flex items-start gap-2">
                <p className="flex items-start gap-1.5 text-muted-foreground">
                  <AlertCircle className="size-3.5 mt-0.5 shrink-0" />
                  {t("qbank.ids.indexUnavailable")}
                </p>
                {/* A failed or timed-out load is memoized for the session, so
                    without this the reader would have to reload the page to
                    try again. */}
                <button
                  type="button"
                  className="shrink-0 rounded-xs border border-border px-2 py-0.5 text-2xs hover:bg-muted"
                  onClick={() => {
                    resetQuestionRefIndexCache();
                    setIndex(null);
                    setIndexState("idle");
                  }}
                >
                  {t("common.retry")}
                </button>
              </div>
            )}

            {missing.length > 0 && (
              <div className="space-y-1">
                <p className="font-medium text-foreground">
                  {t("qbank.ids.notFound")} ({missing.length})
                </p>
                <div className="flex flex-wrap gap-1">
                  {missing.map((ref) => (
                    <span
                      key={ref}
                      dir="ltr"
                      className="rounded-xs bg-destructive/10 px-1.5 py-0.5 font-mono text-2xs text-destructive"
                    >
                      {ref}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {parsed.invalid.length > 0 && (
              <div className="space-y-1">
                <p className="font-medium text-foreground">
                  {t("qbank.ids.invalid")} ({parsed.invalid.length})
                </p>
                <div className="flex flex-wrap gap-1">
                  {parsed.invalid.map((token, i) => (
                    <span
                      key={`${token}-${i}`}
                      dir="ltr"
                      className="rounded-xs bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground"
                    >
                      {token}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {duplicates.length > 0 && (
              <p className="text-muted-foreground">
                {t("qbank.ids.duplicates", { n: duplicates.length })}
              </p>
            )}
          </div>
        )}

        <Button onClick={handleBuild} disabled={!canBuild} className="w-full sm:w-auto">
          {busy ? <Loader2 className="size-4 animate-spin" /> : <ClipboardList className="size-4" />}
          {t("qbank.ids.start")}
        </Button>
      </div>
    </OslerCard>
  );
}
