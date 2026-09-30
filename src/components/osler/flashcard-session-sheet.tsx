import * as React from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Play, Shuffle, Zap, Layers, CalendarClock, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { haptic } from "@/lib/osler/native";
import { usePlatform } from "@/hooks/use-platform";
import { useSwipeBackDismiss } from "@/hooks/use-swipe-back-dismiss";
import { MOTION_SPRING } from "@/lib/osler/motion";
import { SegmentedControl } from "./ui-primitives";
import { useI18n } from "./i18n-provider";
import {
  buildCramSession,
  buildSession,
  classifyCards,
  scopeCounts,
  DECK_CAP_CHOICES,
  type CardOrder,
  type DeckScope,
  type RawReviewRecord,
} from "@/lib/osler/srs";

/**
 * Session setup for a flashcard deck: which cards, how many, in what order.
 *
 * This exists because starting a deck used to be `dueIds.length > 0 ? due :
 * cards.slice(0, 10)` — an arbitrary fallback that fired on the first session
 * of every new deck, so a 40-card deck silently gave a student 10 of them in
 * authored order. Every choice a student might want is now a visible control.
 *
 * Docks inside the study surface, like the settings panel: a bottom sheet on a
 * phone, a side sheet on desktop. Opened from the hub and from a deck page, so
 * the same setup is reachable wherever a session starts.
 */
export interface FlashcardSessionSheetProps {
  open: boolean;
  onClose: () => void;
  /** Deck (or branch folder) uid — reviews are keyed by it. */
  deckUid: string;
  /** Study-card ids in authored order. */
  reviewIds: string[];
  /** Stored records for this deck, keyed by bare review id. */
  records: Record<string, RawReviewRecord>;
  /** Called with the chosen review ids. Resolves nothing itself. */
  onStart: (reviewIds: string[]) => void;
}

type SessionKind = "schedule" | "cram";

export function FlashcardSessionSheet({
  open,
  onClose,
  deckUid,
  reviewIds,
  records,
  onStart,
}: FlashcardSessionSheetProps) {
  const { t } = useI18n();
  const platform = usePlatform();
  const isPhone = platform.isPhone;

  const [kind, setKind] = React.useState<SessionKind>("schedule");
  const [scope, setScope] = React.useState<DeckScope>("due");
  const [cap, setCap] = React.useState<number>(DECK_CAP_CHOICES[0]);
  const [order, setOrder] = React.useState<CardOrder>("deck");

  const lookup = React.useCallback(
    (id: string) => records[id],
    [records],
  );

  // Re-classified whenever the deck or its records change, so the counts in the
  // filter labels are always the current truth — including after a session that
  // scheduled half the deck away.
  const cards = React.useMemo(
    () => classifyCards(reviewIds, lookup),
    [reviewIds, lookup],
  );
  const counts = React.useMemo(() => scopeCounts(cards), [cards]);

  const dismissProps = useSwipeBackDismiss({
    onDismiss: () => onClose(),
    direction: isPhone ? "vertical" : "horizontal",
    disabled: !open,
  });

  /** What Start will actually open — computed once and reused for BOTH the
   *  button's enabled state and its label, so the two cannot disagree.
   *
   *  Cloze de-duplication happens here rather than after the fact, because a
   *  button promising 10 cards that then opens 4 is a bug the student feels. A
   *  three-blank card is three study cards sharing one source; showing them
   *  together turns review into re-reading a page just memorised, and rating
   *  the first blank leaks the answer to the next. */
  const { resolved, count } = React.useMemo(() => {
    const raw =
      kind === "cram"
        ? buildCramSession(cards, cap || cards.length, lookup)
        : buildSession(cards, { scope, cap, order });
    const seen = new Set<string>();
    const kept = raw.filter((id) => {
      const cardId = id.split("::")[0];
      if (seen.has(cardId)) return false;
      seen.add(cardId);
      return true;
    });
    return { resolved: kept, count: kept.length };
  }, [kind, cards, cap, scope, order, lookup]);

  const start = React.useCallback(() => {
    if (resolved.length === 0) return;
    haptic("success");
    onStart(resolved);
    onClose();
  }, [resolved, onStart, onClose]);

  const scopeOptions: Array<{ value: DeckScope; label: string; count: number }> = [
    { value: "due", label: t("flash.session.scopeDue"), count: counts.due },
    { value: "new", label: t("flash.session.scopeNew"), count: counts.new },
    { value: "leech", label: t("flash.session.scopeLeech"), count: counts.leech },
    { value: "all", label: t("flash.session.scopeAll"), count: counts.all },
  ];

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={isPhone ? { y: "100%", opacity: 0 } : { x: 360, opacity: 0 }}
          animate={isPhone ? { y: 0, opacity: 1 } : { x: 0, opacity: 1 }}
          exit={isPhone ? { y: "100%", opacity: 0 } : { x: 360, opacity: 0 }}
          transition={MOTION_SPRING.soft}
          {...dismissProps}
          className={cn(
            "absolute z-30 flex flex-col bg-card text-foreground",
            isPhone ? "inset-0 safe-pb" : "top-[calc(3rem+env(safe-area-inset-top,0px))] bottom-0 end-0 border-s border-border shadow-e4",
          )}
          style={isPhone ? undefined : { width: "24rem", maxWidth: "92vw" }}
          role="dialog"
          aria-label={t("flash.session.sheetTitle")}
        >
          <div className="flex items-center gap-3 px-4 py-3 border-b border-border shrink-0">
            <div className="size-9 rounded-full bg-primary/15 text-primary flex items-center justify-center shrink-0">
              <Layers className="size-4" />
            </div>
            <div className="flex-1 min-w-0">
              <h3 className="text-sm font-semibold">{t("flash.session.sheetTitle")}</h3>
              <p className="text-[11px] text-muted-foreground">
                {t("flash.session.sheetSubtitle", { total: reviewIds.length })}
              </p>
            </div>
            <button
              onClick={onClose}
              className="size-7 rounded-lg flex items-center justify-center text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
              aria-label={t("flash.session.closeSheet")}
            >
              <X className="size-4" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto osler-scroll px-4 py-5 space-y-6">
            {/* Scheduled review vs cram. Cram ignores due dates entirely — it is
                the night-before-an-exam mode, and hiding it behind the cap
                dropdown would leave it undiscoverable. */}
            <SegmentedControl
              fullWidth
              value={kind}
              onChange={(v) => { haptic("selection"); setKind(v); }}
              label={t("flash.session.mode")}
              options={[
                { value: "schedule", label: t("flash.session.modeSchedule"), icon: CalendarClock },
                { value: "cram", label: t("flash.session.modeCram"), icon: Zap },
              ]}
            />

            {kind === "schedule" ? (
              <>
                <fieldset className="space-y-2">
                  <legend className="osler-form-field__label mb-0">{t("flash.session.scope")}</legend>
                  <div className="grid grid-cols-2 gap-2">
                    {scopeOptions.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => { haptic("selection"); setScope(opt.value); }}
                        disabled={opt.count === 0}
                        className={cn(
                          "flex items-center justify-between gap-2 px-3 py-2.5 rounded-lg border transition-colors text-start",
                          scope === opt.value
                            ? "border-primary bg-primary/5 text-primary"
                            : "border-border hover:border-primary/40 text-muted-foreground",
                          opt.count === 0 && "opacity-40 cursor-not-allowed",
                        )}
                      >
                        <span className="text-xs font-medium">{opt.label}</span>
                        <span className="text-xs tabular-nums">{opt.count}</span>
                      </button>
                    ))}
                  </div>
                  {/* Why "new" and "due" do not add up: a new card is also due. */}
                  <p className="osler-form-field__hint">
                    {t("flash.session.scopeHint")}
                  </p>
                </fieldset>

                <fieldset className="space-y-2">
                  <legend className="osler-form-field__label mb-0">{t("flash.session.order")}</legend>
                  <SegmentedControl
                    fullWidth
                    value={order}
                    onChange={(v) => { haptic("selection"); setOrder(v); }}
                    label={t("flash.session.order")}
                    options={[
                      { value: "deck", label: t("flash.session.orderDeck"), icon: Layers },
                      { value: "random", label: t("flash.session.orderRandom"), icon: Shuffle },
                    ]}
                  />
                  {order === "random" && (
                    <p className="osler-form-field__hint">{t("flash.session.orderRandomHint")}</p>
                  )}
                </fieldset>
              </>
            ) : (
              <p className="osler-form-field__hint">{t("flash.session.cramHint")}</p>
            )}

            <fieldset className="space-y-2">
              <legend className="osler-form-field__label mb-0">{t("flash.session.size")}</legend>
              <SegmentedControl
                fullWidth
                value={String(cap)}
                onChange={(v) => { haptic("selection"); setCap(Number(v)); }}
                label={t("flash.session.size")}
                options={DECK_CAP_CHOICES.map((c) => ({
                  value: String(c),
                  label: c === 0 ? t("flash.session.sizeAll") : String(c),
                }))}
              />
            </fieldset>
          </div>

          <div className="shrink-0 border-t border-border p-4 safe-pb">
            <Button
              size="lg"
              className="w-full"
              onClick={start}
              disabled={count === 0}
            >
              <Play className="size-4" />
              {count === 0
                ? t("flash.session.nothingDue")
                : t("flash.session.startWith", { count })}
            </Button>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}