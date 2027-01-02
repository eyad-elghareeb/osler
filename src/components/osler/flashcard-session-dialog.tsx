"use client";

import * as React from "react";
import { m as Motion } from "framer-motion";
import {
  BookOpenCheck,
  CalendarClock,
  Layers,
  ListChecks,
  Loader2,
  Minus,
  Play,
  Plus,
  RotateCcw,
  Shuffle,
  Sparkles,
  Tag,
  Zap,
  type LucideIcon,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import { sourceCardId } from "@/lib/osler/flashcard-card";
import { MOTION_TRANSITION } from "@/lib/osler/motion";
import {
  MetricBar,
  Pill,
  SectionItem,
  SectionLabel,
  SectionList,
  SelectableCard,
} from "./ui-primitives";
import { useI18n } from "./i18n-provider";
import {
  buildCramSession,
  buildSession,
  classifyCards,
  collapseToCards,
  pickOneUnitPerCard,
  scopeCardCounts,
  shuffleCardGroups,
  DECK_CAP_CHOICES,
  type CardOrder,
  type DeckScope,
  type RawReviewRecord,
} from "@/lib/osler/srs";
import { UNFILED, isFilterableBuckets, type SubdeckBucket } from "@/lib/osler/flashcard-decks";
import { formatPercent } from "@/lib/number-format";

/**
 * Session setup for a flashcard deck: which cards, how many, in what order.
 *
 * This exists because starting a deck used to be `dueIds.length > 0 ? due :
 * cards.slice(0, 10)` — an arbitrary fallback that fired on the first session
 * of every new deck, so a 40-card deck silently gave a student 10 of them in
 * authored order. Every choice a student might want is now a visible control.
 *
 * A centred modal, matching the QBank session dialog: both answer "what should
 * this session be?", and having one as a side sheet and the other as a modal
 * made the same decision look like two different features. It supersedes the
 * hub, and is reachable from a folder page and from the session's own restart.
 */
export interface FlashcardSessionDialogProps {
  open: boolean;
  onClose: () => void;
  /** Deck (or branch folder) title, shown as the dialog heading. */
  title: string;
  /** Study-card ids in authored order. */
  reviewIds: string[];
  /** Stored records for this deck, keyed by bare review id. */
  records: Record<string, RawReviewRecord>;
  /**
   * Browsable groups for this deck: folder structure, declared subdecks, or
   * tags — whichever the deck already has. Empty (or a single bucket) means no
   * filter is rendered at all.
   */
  buckets: SubdeckBucket[];
  /** Card count of the whole deck — the denominator coverage is measured against. */
  cardCount: number;
  /** Called with the chosen review ids. Resolves nothing itself. */
  onStart: (reviewIds: string[]) => void;
  /** The deck's cards are still arriving — the sheet is otherwise showing a
   *  true-looking zero. Start stays disabled, but says so honestly. */
  loading?: boolean;
}

type SessionKind = "schedule" | "cram";

/** The session-size ladder. `0` stays "no cap" — it is a sentinel, not a number,
 *  so the stepper runs on the real values and "All" is reachable by stepping off
 *  the top rather than by typing a zero.
 *
 *  The top of the ladder is the DECK, not a constant: it used to stop at 50, which
 *  silently capped a 54-card deck at 50 and made the ladder lie about its own
 *  range. QBank bounds its question count by `totalQuestions` with no ceiling at
 *  all, and a deck that holds 200 cards should be able to say so.
 *
 *  Steps of 5 because the presets sit on multiples of 5, so a stepped value and a
 *  preset value are never two different-looking numbers for the same session. */
const CAP_MIN = 5;
const CAP_STEP = 5;

/** Clamp a session size into the ladder's live range. `0` (no cap) is not a
 *  candidate here: callers decide that separately, so it can never be read as a
 *  real 0 and floor the ladder at CAP_MIN. */
function clampCap(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(Math.round(n), max));
}

const SCOPE_META: Record<DeckScope, { icon: LucideIcon; labelKey: "flash.session.scopeDue" | "flash.session.scopeNew" | "flash.session.scopeLeech" | "flash.session.scopeAll"; countKey: "due" | "new" | "leech" | "all" }> = {
  due: { icon: CalendarClock, labelKey: "flash.session.scopeDue", countKey: "due" },
  new: { icon: Sparkles, labelKey: "flash.session.scopeNew", countKey: "new" },
  leech: { icon: RotateCcw, labelKey: "flash.session.scopeLeech", countKey: "leech" },
  all: { icon: ListChecks, labelKey: "flash.session.scopeAll", countKey: "all" },
};

const SCOPES: DeckScope[] = ["due", "new", "leech", "all"];

export function FlashcardSessionDialog({
  open,
  onClose,
  title,
  reviewIds,
  records,
  buckets,
  cardCount,
  loading = false,
  onStart,
}: FlashcardSessionDialogProps) {
  const { t, lang } = useI18n();

  const [kind, setKind] = React.useState<SessionKind>("schedule");
  const [scope, setScope] = React.useState<DeckScope>("due");
  const [cap, setCap] = React.useState<number>(DECK_CAP_CHOICES[0]);
  /** Raw text while the size field is being typed into; null when the field is
   *  showing the derived value. The DERIVED value is what the ladder clamps the
   *  stored choice to on read, rather than writing the clamped number back —
   *  see `effectiveCap` for why a write-back was wrong. */
  const [capDraft, setCapDraft] = React.useState<string | null>(null);
  const [order, setOrder] = React.useState<CardOrder>("deck");
  /** UNFILED = the whole deck; otherwise a `SubdeckBucket.id`. */
  const [group, setGroup] = React.useState(UNFILED);

  const lookup = React.useCallback((id: string) => records[id], [records]);

  const showGroups = isFilterableBuckets(buckets);

  /** A review id belongs to a bucket only if that bucket holds it. Cloze review
   *  ids are `<cardId>::c<n>`, and buckets are keyed by the CARD id, so the
   *  match is on the half before `::` — matching the full review id would put
   *  every cloze card in the unassigned bucket. */
  const inGroup = React.useCallback(
    (id: string) => {
      if (group === UNFILED) return true;
      const cardId = sourceCardId(id);
      return buckets.some((b) => b.id === group && b.cardIds.includes(cardId));
    },
    [group, buckets],
  );

  /** Review ids inside the chosen group, in authored order. */
  const scopedIds = React.useMemo(
    () => (group === UNFILED ? reviewIds : reviewIds.filter(inGroup)),
    [reviewIds, group, inGroup],
  );

  // Re-classified whenever the deck or its records change, so the counts in the
  // filter labels are always the current truth — including after a session that
  // scheduled half the deck away.
  const cards = React.useMemo(() => classifyCards(scopedIds, lookup), [scopedIds, lookup]);
  const counts = React.useMemo(() => scopeCardCounts(cards), [cards]);

  /** What Start will actually open — computed once and reused for BOTH the
   *  button's enabled state and its label, so the two cannot disagree.
   *
   *  Cloze de-duplication happens BEFORE the cap, because a button promising
   *  10 cards that then opens 8 is a bug the student feels. A three-blank card
   *  is three study units sharing one source; showing them together turns
   *  review into re-reading a page just memorised, and rating the first blank
   *  leaks the answer to the next. Collapsing first also makes `cap` count
   *  cards, which is what the size field and the coverage bar already say. */
  const picked = React.useMemo(() => {
    if (kind === "cram") {
      // Rank every unit (so the blank a card is worst at wins), keep the best
      // one per card, then take the cap in cards.
      return collapseToCards(buildCramSession(cards, cards.length, lookup), cap || cards.length);
    }
    // Order first (shuffle or authored), then keep the most-due unit per card,
    // then cap in cards. Picking the most-due sibling — rather than always the
    // first — is what lets a cloze card's second and third blanks ever be
    // studied; `collapseToCards` alone would hide `c1` forever.
    //
    // Shuffle is by SOURCE CARD, not by unit: shuffling units would give a
    // three-blank cloze card three chances to land inside the cap and a basic
    // card only one, so a random session would over-pick cloze cards.
    const ordered = buildSession(cards, { scope, cap: 0, order: "deck" });
    const shuffled = order === "random" ? shuffleCardGroups(ordered) : ordered;
    return pickOneUnitPerCard(shuffled, lookup, cap);
  }, [kind, cards, cap, scope, order, lookup]);
  const count = picked.length;

  /** How many study cards the WHOLE deck can produce — the ceiling the ladder may
   *  reach, the counterpart of QBank's `totalQuestions`.
   *
   *  Distinct CARD ids, not review ids: a three-blank cloze is three review units
   *  of one card, so counting units would let the ladder promise a session larger
   *  than the number of cards, while counting raw `cardCount` would cap a cloze
   *  deck BELOW what it can actually serve (4 cloze cards, 12 deletions). Distinct
   *  card ids is the one number that is the deck size for basic decks and the
   *  reachable set for cloze ones.
   *
   *  Deliberately independent of the scope and group filters. QBank lets you ask
   *  for 20 questions and open 3 when a filter matches 3, and the coverage bar and
   *  the Start label both state the real number; bounding the ladder by the
   *  filtered pool instead would make it jump as the filters change, which is the
   *  behaviour being replaced. */
  const deckStudyCount = React.useMemo(() => collapseToCards(reviewIds, 0).length, [reviewIds]);

  // A group that no longer holds any cards (the deck changed under the
  // dialog, or its bucket vanished) must not leave the dialog showing zero
  // cards with no way back except picking another pill. Fall back to the
  // whole deck.
  //
  // Keyed on the group's own emptiness, NOT on the picked count: a group
  // whose cards are all scheduled into the future picks zero under the
  // "due" scope, and resetting on that zero bounced the student's pill tap
  // straight back to the whole deck in the same commit where the scope
  // fallback below would have moved "due" -> "all" and made the group
  // startable. While the deck is still loading every count reads zero, so
  // the fallback also waits for the cards to arrive.
  React.useEffect(() => {
    if (group !== UNFILED && !loading && counts.all === 0) setGroup(UNFILED);
  }, [group, loading, counts.all]);

  // Same rule for the scope: finishing the due queue and pressing "New
  // session" used to reopen the sheet on an empty "Due" scope with Start
  // disabled, which reads as a dead end. Move to the first scope that can
  // actually start a session. Empty pills are already disabled, so this can
  // only ever replace an emptied selection, never a choice the student made.
  React.useEffect(() => {
    if (kind !== "schedule" || counts[scope] > 0) return;
    const next = SCOPES.find((value) => counts[value] > 0);
    if (next) setScope(next);
  }, [kind, scope, counts]);

  const handleStart = () => {
    if (picked.length === 0) return;
    haptic("success");
    onStart(picked);
    onClose();
  };

  /* The size ladder runs 5 → the deck's own study-card count in steps of 5, then
   * hands over to "All". Asking for 50 in a 12-card deck used to open 12, with
   * the coverage bar and the Start label quietly restating the truth; the control
   * now cannot express a session larger than the deck, which is what QBank does
   * with `totalQuestions`.
   *
   * Both buttons stay live except at the ends, and stepping DOWN from "All" lands
   * on the largest real cap — so "All" is escapable with the same control that
   * set it, and neither button is ever a dead decoration.
   *
   * A deck smaller than one rung cannot use steps of 5 without collapsing the
   * ladder to a single rung, so a small deck drops to steps of 1 from 1. */
  const isAll = cap === 0;
  const maxCap = Math.max(1, deckStudyCount);
  const minCap = maxCap < CAP_MIN ? 1 : CAP_MIN;
  const capStep = maxCap < CAP_STEP ? 1 : CAP_STEP;

  /** The stored choice, clamped to the deck on READ.
   *
   *  Clamping on write-back looked equivalent and was not: the dialog renders
   *  before the deck's cards arrive, so `reviewIds` — and `cardCount` — are 0 on
   *  the first paint. A write-back effect therefore read the ceiling as 1 and
   *  clamped the opening choice from 10 down to 1 PERMANENTLY, because no later
   *  pass ever raises a value it only ever lowers. Deriving has no such
   *  direction: the deck arrives, the ceiling becomes 60, and the untouched
   *  stored 10 simply reads as 10. */
  const effectiveCap = isAll ? 0 : clampCap(cap, minCap, maxCap);
  const shownCap = capDraft ?? (isAll ? "" : String(effectiveCap));

  const setCapTo = (next: number) => {
    haptic("light");
    setCap(next);
    setCapDraft(null);
  };
  const stepCap = (direction: 1 | -1) => {
    // Both branches test `isAll` explicitly: `0` is the no-cap sentinel, and
    // `clampCap` would happily read it as a real 0 and floor the ladder at
    // minCap — which is how "All" ends up with a dead decrement button.
    if (direction === 1) {
      if (isAll || effectiveCap >= maxCap) return;
      setCapTo(clampCap(effectiveCap + capStep, minCap, maxCap));
      return;
    }
    setCapTo(isAll ? maxCap : clampCap(effectiveCap - capStep, minCap, maxCap));
  };

  // Narrowing the deck must narrow the choice, or Start would quietly open fewer
  // cards than the field claims. "All" is left alone — it is already correct for
  // any deck.
  //
  // Clamping is a READ (`effectiveCap`) rather than a write-back, because a
  // write-back met a transient this dialog always has: it renders before the
  // deck's cards arrive, so `reviewIds` — and `cardCount` — are 0 on the first
  // paint. A write-back effect therefore read the ceiling as 1 and clamped the
  // opening choice from 10 down to 1 PERMANENTLY, because no later pass ever
  // raises a value it only ever lowers. Deriving has no such direction: the deck
  // arrives, the ceiling becomes 60, and the untouched stored 10 reads as 10.

  /* Share of the CHOSEN SCOPE this session covers.
   *
   * The denominator counts SOURCE CARDS, not review units — `count` is already
   * de-duplicated the same way, so both sides are in the same unit or the
   * percentage lies.
   *
   * When a group is active the denominator is that group, not the whole deck —
   * otherwise selecting the smallest subdeck reads as a sliver of a bar it has
   * no part in. */
  const coverageDenominator = counts.all;
  const coverage = coverageDenominator > 0 ? Math.round((count / coverageDenominator) * 100) : 0;

  /** What the group row is called, and which icon its pills carry. */
  const groupLabel = buckets[0]?.source === "tag" ? t("flash.session.tag") : t("flash.session.subdeck");
  const GroupIcon = buckets[0]?.source === "tag" ? Tag : BookOpenCheck;
  const activeBucket = buckets.find((b) => b.id === group);

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        className="flex max-h-[min(920px,calc(100dvh-1.5rem))] flex-col overflow-hidden p-0 sm:max-w-2xl"
        data-walkthrough="flash-session"
      >
        <Motion.div
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={MOTION_TRANSITION.normal}
          className="flex min-h-0 flex-1 flex-col"
        >
          <SectionList className="min-h-0 flex-1 overflow-y-auto px-5 py-5 sm:px-6 space-y-4">
            {/* Header */}
            <SectionItem>
              <DialogHeader className="text-start">
                <div className="mb-2 flex items-start gap-3">
                  <div className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary ring-1 ring-primary/20">
                    <Layers className="size-5" />
                  </div>
                  <div className="min-w-0">
                    <DialogTitle className="text-lg font-bold tracking-tight sm:text-xl">
                      {group === UNFILED
                        ? title
                        : `${title} · ${activeBucket?.source === "unfiled" ? t("flash.session.subdeckUnassigned") : activeBucket?.title ?? groupLabel}`}
                    </DialogTitle>
                    <DialogDescription className="mt-0.5 text-xs leading-relaxed sm:text-sm">
                      {t("flash.session.sheetSubtitle", { total: counts.all })}
                    </DialogDescription>
                  </div>
                </div>
              </DialogHeader>
            </SectionItem>

            {/* How much of the deck this session covers. Deliberately NO stat-tile
                row here: these four numbers are the same four the scope pills
                below already carry, and a count on an interactive control is
                worth more than the same count on a passive tile one screen
                earlier. The hub's tiles are the place to read the library at a
                glance; this dialog is the place to choose from it. */}
            <SectionItem>
              <div className="rounded-xl border border-border bg-muted/20 px-3.5 py-3">
                <div className="flex items-center justify-between gap-3 text-xs">
                  <span className="font-medium text-foreground">{t("flash.session.coverage")}</span>
                  <span className="tabular-nums text-muted-foreground">
                    {formatPercent(lang, coverage)} · {count}/{coverageDenominator}
                  </span>
                </div>
                <MetricBar value={coverage} label={t("flash.session.coverage")} className="mt-2" />
              </div>
            </SectionItem>

            {/* Mode */}
            <SectionItem>
              <div>
                <SectionLabel icon={Layers}>{t("flash.session.mode")}</SectionLabel>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2" data-walkthrough="flash-session-mode">
                  <SelectableCard
                    active={kind === "schedule"}
                    icon={CalendarClock}
                    label={t("flash.session.modeSchedule")}
                    description={t("flash.session.modeScheduleDesc")}
                    onClick={() => { haptic("selection"); setKind("schedule"); }}
                  />
                  <SelectableCard
                    active={kind === "cram"}
                    icon={Zap}
                    label={t("flash.session.modeCram")}
                    description={t("flash.session.modeCramDesc")}
                    onClick={() => { haptic("selection"); setKind("cram"); }}
                  />
                </div>
              </div>
            </SectionItem>

            {/* Scope. Disabled when empty: a filter that opens a session of zero
                cards with no way out is worse than one that cannot be picked. */}
            {kind === "schedule" ? (
              <SectionItem>
                <div>
                  <SectionLabel icon={ListChecks}>{t("flash.session.scope")}</SectionLabel>
                  <div className="flex flex-wrap gap-2" data-walkthrough="flash-session-scope">
                    {SCOPES.map((value) => {
                      const meta = SCOPE_META[value];
                      const Icon = meta.icon;
                      const n = counts[meta.countKey];
                      return (
                        <Pill
                          key={value}
                          active={scope === value}
                          icon={Icon}
                          disabled={n === 0}
                          onClick={() => { haptic("selection"); setScope(value); }}
                        >
                          {t(meta.labelKey)} <span className="tabular-nums">{n}</span>
                        </Pill>
                      );
                    })}
                  </div>
                  {/* Why "new" and "due" do not add up: a new card is also due. */}
                  <p className="osler-form-field__hint mt-2">{t("flash.session.scopeHint")}</p>
                </div>
              </SectionItem>
            ) : (
              <SectionItem>
                <p className="osler-form-field__hint">{t("flash.session.cramHint")}</p>
              </SectionItem>
            )}

            {/* Folders / subdecks / tags — whichever this deck already has. Only
                rendered when picking one would actually change the session; a
                single bucket is a filter with no other option. */}
            {showGroups && (
              <SectionItem>
                <div>
                  <SectionLabel icon={GroupIcon}>{groupLabel}</SectionLabel>
                  <div
                    className="flex max-h-32 flex-wrap gap-2 overflow-y-auto osler-scroll pe-1"
                    data-walkthrough="flash-session-subdeck"
                  >
                    <Pill
                      active={group === UNFILED}
                      icon={Layers}
                      onClick={() => { haptic("selection"); setGroup(UNFILED); }}
                    >
                      {/* Counted in source cards, matching every bucket pill beside it. */}
                      {t("flash.session.subdeckAll")} <span className="tabular-nums">{cardCount}</span>
                    </Pill>
                    {buckets.map((b) => (
                      <Pill
                        key={b.id || "unfiled"}
                        active={group === b.id}
                        icon={b.source === "unfiled" ? Layers : b.source === "tag" ? Tag : BookOpenCheck}
                        disabled={b.cardIds.length === 0}
                        onClick={() => { haptic("selection"); setGroup(b.id); }}
                      >
                        {b.source === "unfiled" ? t("flash.session.subdeckUnassigned") : b.title}
                        <span className="tabular-nums">{b.cardIds.length}</span>
                      </Pill>
                    ))}
                  </div>
                </div>
              </SectionItem>
            )}

            {/* Order. Hidden in cram: a lapse-ranked queue has no deck order to
                preserve, so offering the toggle would be a choice that does
                nothing. */}
            {kind === "schedule" && (
              <SectionItem>
                <div>
                  <SectionLabel icon={Shuffle}>{t("flash.session.order")}</SectionLabel>
                  <div className="flex overflow-hidden rounded-lg border border-border bg-card" data-walkthrough="flash-session-order">
                    <button
                      type="button"
                      onClick={() => { haptic("selection"); setOrder("deck"); }}
                      className={cn(
                        "flex flex-1 items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40",
                        order === "deck" ? "bg-primary/10 text-primary-bright" : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <BookOpenCheck className="size-3.5" />
                      {t("flash.session.orderDeck")}
                    </button>
                    <button
                      type="button"
                      onClick={() => { haptic("selection"); setOrder("random"); }}
                      className={cn(
                        "flex flex-1 items-center justify-center gap-1.5 border-s border-border px-3 py-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40",
                        order === "random" ? "bg-primary/10 text-primary-bright" : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <Shuffle className="size-3.5" />
                      {t("flash.session.orderRandom")}
                    </button>
                  </div>
                  {order === "random" && (
                    <p className="osler-form-field__hint mt-2">{t("flash.session.orderRandomHint")}</p>
                  )}
                </div>
              </SectionItem>
            )}

            {/* Size. The stepper is the control and the presets are shortcuts
                into the same ladder, so a typed value and a preset value never
                describe the same session differently. Visual recipe (36px
                buttons, centred tabular field, presets after) matches the QBank
                create-test stepper — the two answer the same question and should
                not look like two features. */}
            <SectionItem>
              <div>
                <SectionLabel icon={Layers}>{t("flash.session.size")}</SectionLabel>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-3" data-walkthrough="flash-session-size">
                  <div className="flex items-center gap-1">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      onClick={() => stepCap(-1)}
                      disabled={!isAll && effectiveCap <= minCap}
                      aria-label={t("flash.session.decrementSize")}
                      className="border border-border bg-card hover:bg-muted/60"
                    >
                      <Minus className="size-3.5" />
                    </Button>
                    {isAll ? (
                      <span className="flex h-9 w-20 items-center justify-center rounded-lg border border-primary/40 bg-primary/10 text-sm font-semibold tabular-nums text-primary-bright">
                        {t("flash.session.sizeAll")}
                      </span>
                    ) : (
                      <input
                        type="number"
                        inputMode="numeric"
                        min={minCap}
                        max={maxCap}
                        value={shownCap}
                        onChange={(e) => {
                          const raw = e.target.value;
                          setCapDraft(raw);
                          const v = parseInt(raw, 10);
                          // Mid-typing: keep the text, leave the session alone,
                          // so a lone "-" never becomes a 1-card session.
                          if (!Number.isNaN(v)) setCap(clampCap(v, minCap, maxCap));
                        }}
                        onBlur={() => setCapDraft(null)}
                        aria-label={t("flash.session.size")}
                        className="h-9 w-20 rounded-lg border border-border bg-card text-center text-sm font-medium tabular-nums focus:border-primary/40 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                      />
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      onClick={() => stepCap(1)}
                      disabled={isAll || effectiveCap >= maxCap}
                      aria-label={t("flash.session.incrementSize")}
                      className="border border-border bg-card hover:bg-muted/60"
                    >
                      <Plus className="size-3.5" />
                    </Button>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {/* A preset larger than the pool is not rendered rather than
                        disabled: it is not a choice this session has, and a dead
                        control next to live ones reads as a broken row. "All" is
                        kept — it is meaningful at any size. */}
                    {DECK_CAP_CHOICES.filter((choice) => choice === 0 || choice <= maxCap).map((choice) => (
                      <Pill
                        key={choice}
                        active={effectiveCap === choice}
                        onClick={() => setCapTo(choice)}
                      >
                        {choice === 0 ? t("flash.session.sizeAll") : choice}
                      </Pill>
                    ))}
                  </div>
                </div>
                <p className="osler-form-field__hint mt-2">{t("flash.session.sizeHint")}</p>
              </div>
            </SectionItem>
          </SectionList>

          <DialogFooter className="shrink-0 border-t border-border bg-card px-5 py-3 sm:px-6 sm:py-3.5">
            <div className="flex w-full items-center justify-between gap-2">
              <Button type="button" variant="ghost" size="sm" onClick={onClose}>
                {t("common.cancel")}
              </Button>
              <Button
                type="button"
                onClick={handleStart}
                disabled={count === 0}
                data-walkthrough="flash-session-start"
              >
                {loading ? <Loader2 className="size-4 animate-spin" /> : <Play className="size-4" />}
                {loading
                  ? t("flash.session.loadingDeck")
                  : count === 0
                    ? t("flash.session.nothingDue")
                    : t("flash.session.startWith", { count })}
              </Button>
            </div>
          </DialogFooter>
        </Motion.div>
      </DialogContent>
    </Dialog>
  );
}
