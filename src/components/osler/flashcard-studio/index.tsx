"use client";

import * as React from "react";
import { m as Motion } from "framer-motion";
import {
  Layers,
  RotateCcw,
  Trash2,
  Undo2,
  Check,
  X,
  Clock,
  Sparkles,
  Brain,
  Zap,
  BookOpen,
  ArrowLeft,
  ChevronRight,
  ChevronLeft,
  Lightbulb,
  Folder,
  Download,
  X as XIcon,
  GraduationCap,
  Target,
  TrendingUp,
  CalendarCheck,
  Info,
  Sliders,
  NotebookPen,
  LifeBuoy,
  Play,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { pushSavePreferences } from "@/lib/osler/cloud";
import { ENGINE_META, loadContentByUid, collectPackUrls, collectLeafUids, flattenTree, findNodeByUid } from "@/lib/osler/content";
import type {
  AnyContent,
  FlashcardContent,
  ContentTreeNode,
  Flashcard,
  FlashcardImage,
} from "@/lib/osler/types";
import { resolveContentAsset } from "@/lib/osler/richtext";
import { flashcardReview, type CardFontFamily } from "@/lib/osler/storage";
import { classifyCards, pickOneUnitPerCard, DECK_CAP_CHOICES, type ReviewRating } from "@/lib/osler/srs";
import { useFlashcardSettings } from "@/hooks/use-flashcard-settings";
import type { RawReviewRecord } from "@/lib/osler/srs";
import type { FlashcardReviewRecord } from "@/lib/osler/storage";
import { useContentTree } from "@/hooks/use-content-tree";
import { useToast } from "@/hooks/use-toast";
import { useShortcutBindings } from "@/hooks/use-shortcuts";
import { isTextInput } from "@/lib/osler/shortcuts";
import { matchSingleChordBinding } from "@/components/osler/qbank/shared";
import { MOTION_TRANSITION, MOTION_SPRING } from "@/lib/osler/motion";
import { formatPercent } from "@/lib/number-format";

import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { haptic } from "@/lib/osler/native";
import { setImmersiveMode } from "../immersive-mode";
import { useI18n } from "../i18n-provider";
import { dirForContent } from "@/lib/osler/i18n";
import { ContentCacheButton } from "../content-cache-button";
import { EmptyState, ComingSoonState, ChartCard, HubSkeleton, ContentUnavailableState, StaleTreeBanner } from "../ui-primitives";
import { FlashcardSettingsPanel, flashcardWidthClass } from "../flashcard-settings-panel";
import { FlashcardSessionDialog } from "../flashcard-session-dialog";
import { bucketsFromDeclared, bucketsFromTags, UNFILED, type SubdeckBucket } from "@/lib/osler/flashcard-decks";
import {
  cardNoteBody,
  cardNoteTitle,
  hasOnlyImages,
} from "@/lib/osler/flashcard-note-text";
import {
  expandCards,
  isClozeCard,
  sourceCardId,
  type StudyCard,
} from "@/lib/osler/flashcard-card";
import {
  asImageList,
  renderCardMarkdown,
  renderCloze,
} from "@/lib/osler/flashcard-render";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { NotesPanel } from "@/components/osler/lazy-tools";
import { ReportTicketDialog } from "@/components/osler/report-ticket-dialog";
import type { NotePrefill } from "@/components/osler/notes-panel";
import type { TicketContext } from "@/lib/osler/support";
import { useOslerSession } from "@/lib/osler/session-context";
import { NavigationStack } from "../navigation-stack";
import { useSwipeBackDismiss } from "@/hooks/use-swipe-back-dismiss";
import { useOslerRouter, routeFor } from "@/lib/osler/navigation";
import { ctxLinkAttrs, syncUrlParam } from "@/lib/osler/deep-link";
import { WalkthroughDialog, isWalkthroughCompleted, markWalkthroughCompleted } from "@/components/osler/walkthrough";
import { NextActionStrip } from "@/components/osler/next-action-strip";

import { markdownToAnkiHtml, clozeToAnkiHtml, ankiField, appendImagesHtml, downloadTextFile } from "@plugins/anki/src/text-export";

import {
  EMPTY_NODES,
  EMPTY_STUDY_CARDS,
  FLASHCARD_COLOR,
  MATURE_INTERVAL_DAYS,
  TICKET_CARD_FIELD_MAX,
  findNextUnrated,
  nextSessionId,
} from "./constants";
import { AnkiExportDialog } from "@plugins/anki/src/deck-export-dialog";
import { AnkiExportDialog as PluginAnkiExportDialog } from "@plugins/anki/src/export-dialog";
import { PluginActionMenu } from "@plugins/_host/action-menu";
import { ankiExportVisible, getAnkiStatus, type AnkiRef } from "@plugins/_host";
import { RateButton } from "./rate-button";
import { useDeckDueCounts, useReviewTick } from "./hooks";
import type { ActiveFlashcardSession, FlashcardStudioProps, SessionCard, ViewMode, WalkthroughActionBridge } from "./types";

export function FlashcardStudio(props: FlashcardStudioProps = {}) {
  const [walkthroughOpen, setWalkthroughOpen] = React.useState(false);
  const walkthroughOpenRef = React.useRef(false);
  walkthroughOpenRef.current = walkthroughOpen;
  const walkthroughActions = React.useRef<((action: string) => void) | null>(null);
  // The tour dim is click-through, so a first-run student can start a
  // study session mid-tour and get the guide card over the card and its
  // rating row. Entering study ends an open tour (consumed, like pausing
  // ends the QBank session tour); a deep-linked session with no tour open
  // must not consume the hub tour.
  const endWalkthroughOnSessionEntry = React.useCallback(() => {
    if (!walkthroughOpenRef.current) return;
    setWalkthroughOpen(false);
    markWalkthroughCompleted("flashcards");
  }, []);
  // First-time interactive tour for new users. Hub only — a deep-linked
  // deck (?uid) lands inside the study flow where a tour is noise. Delayed
  // so the hub entrance settles before the spotlight appears.
  React.useEffect(() => {
    if (!props.uid && !isWalkthroughCompleted("flashcards")) {
      const t = setTimeout(() => setWalkthroughOpen(true), 1200);
      return () => clearTimeout(t);
    }
  }, []); // mount-time check, mirroring the other hub tours
  return (
    <>
      <FlashcardStudioInner {...props} walkthroughActions={walkthroughActions} onSessionEntry={endWalkthroughOnSessionEntry} />
      <WalkthroughDialog
        tour="flashcards"
        open={walkthroughOpen}
        onOpenChange={setWalkthroughOpen}
        onAction={(action) => walkthroughActions.current?.(action)}
      />
    </>
  );
}

function FlashcardStudioInner({
  uid,
  onExit: propOnExit,
  onOpenPack: propOnOpenPack,
  onNavigateHome: propOnNavigateHome,
  onNavigateBack: propOnNavigateBack,
  walkthroughActions,
  onSessionEntry,
}: FlashcardStudioProps & { walkthroughActions?: WalkthroughActionBridge; onSessionEntry?: () => void } = {}) {
  const { navigate } = useOslerRouter();
  const router = useRouter();
  const onExit = propOnExit || (() => navigate("flashcards"));
  const onOpenPack = propOnOpenPack || ((item: ContentTreeNode) => navigate("flashcards", { uid: item.uid }));
  const onNavigateHome = propOnNavigateHome || (() => navigate("dashboard"));
  const onNavigateBack = propOnNavigateBack || (() => navigate("learn"));

  const { t, rtl, contentFilter, lang } = useI18n();
  const { toast } = useToast();
  const { cloudSession } = useOslerSession();
  const {
    trees,
    leafContent,
    loading,
    loadError,
    stale,
    retryingStale,
    retryStale,
    collectLeafUids,
    mergeCards,
    nodeCardCount,
    ensureLoaded,
  } = useContentTree({ types: ["flashcard"] });

  // Shared stable empty so `tree` keeps its identity when the flashcard
  // manifest hasn't loaded yet — otherwise `?? []` mints a new array every
  // render and any effect depending on `tree` re-runs in a loop.
  const tree = trees.flashcard ?? EMPTY_NODES;

  // One batched due-count pass for the whole tree (see useDeckDueCounts) —
  // the deck grid, the subdecks header and every child row read from this
  // map instead of each walking the review cache.
  const [mode, setMode] = React.useState<ViewMode>("decks");
  // Entering study ends any open hub tour (see the wrapper).
  React.useEffect(() => {
    if (mode === "study") onSessionEntry?.();
  }, [mode, onSessionEntry]);
  const dueByUid = useDeckDueCounts(tree, leafContent, mode !== "study");

  // Universal content-language filter (Settings → Language): root leaves are
  // filtered by lang; branches stay intact so the user can still drill in.
  const filteredTree = React.useMemo(() => {
    if (contentFilter === "all") return tree;
    return tree.filter(
      (node) => node.items.length > 0 || (node.lang ?? "en") === contentFilter,
    );
  }, [tree, contentFilter]);

  // Deep-nesting drill path: uids from the root down to the open folder
  // (mirrors the QBank Content tab's selectedFolders and the Videos hub's
  // folderUidPath). Each entry renders its own NavigationStack layer, so
  // folders nest to any depth and swipe-back pops exactly one level. Uids
  // re-resolve against the latest tree so reloads never serve stale nodes.
  const [folderUidPath, setFolderUidPath] = React.useState<string[]>([]);
  // The node a study session runs against (leaf deck or branch folder —
  // branches aggregate every descendant leaf, like video playlists).
  const [studyNodeUid, setStudyNodeUid] = React.useState<string | null>(null);
  // Folder pending Anki export confirmation (the export dialog). Null means
  // closed; set by the folder page's Export button.
  const [ankiNode, setAnkiNode] = React.useState<ContentTreeNode | null>(null);
  const [ankiExporting, setAnkiExporting] = React.useState(false);
  const [pluginAnkiRefs, setPluginAnkiRefs] = React.useState<AnkiRef[]>([]);
  const [pluginExportOpen, setPluginExportOpen] = React.useState(false);
  const [pluginActionsOpen, setPluginActionsOpen] = React.useState(false);

  /* Validate a deep-linked deck so the studio stays mounted on a bad uid.
     A BRANCH uid is valid here: Study All on a folder syncs `?uid=<branch>`
     (and a shared link may point at one), and the session aggregates its
     descendant leaves. Loading it as a leaf pack throws "No JSON data
     files", which replaced the whole studio with Deck Not Found the moment
     a student pressed Study All on any folder. `tree` is a dependency so a
     uid that arrives before the manifest does is re-judged once the tree
     can say whether it is a branch. */
  const [deepLinkError, setDeepLinkError] = React.useState(false);
  React.useEffect(() => {
    if (!uid) {
      setDeepLinkError(false);
      return;
    }
    const node = findNodeByUid(tree, uid);
    if (node && node.items.length > 0) {
      setDeepLinkError(false);
      return;
    }
    // Manifest still in flight: the uid may yet turn out to be a branch,
    // so do not judge it as a leaf pack until the tree can answer.
    if (loading && !node) return;
    let cancelled = false;
    setDeepLinkError(false);
    loadContentByUid(uid, "flashcard")
      .then((loaded) => {
        if (cancelled) return;
        if (loaded.type === "osce") {
          router.replace(routeFor("osce", { uid }));
          return;
        }
        if (loaded.type !== "flashcard") {
          router.replace(routeFor("qbank", { uid }));
          return;
        }
      })
      .catch((err) => {
        if (cancelled) return;
        console.error("Failed to load flashcard deck:", err);
        setDeepLinkError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [uid, router, tree, loading]);

  // Hide the global mobile tab bar while actively studying flashcards
  React.useEffect(() => {
    setImmersiveMode(mode === "study" || mode === "complete");
    return () => setImmersiveMode(false);
  }, [mode]);

  const [cardIndex, setCardIndex] = React.useState(0);
  const [flipped, setFlipped] = React.useState(false);
  const [isFlipping, setIsFlipping] = React.useState(false);
  /** The running session. Null outside a study session (decks/complete screen
   *  still has it — completion is a phase of the same session, not a reset). */
  const [activeSession, setActiveSession] = React.useState<ActiveFlashcardSession | null>(null);
  const [sessionResults, setSessionResults] = React.useState<
    { cardId: string; rating: ReviewRating }[]
  >([]);
  /**
   * The last rating applied, kept with the record it replaced so it can be put
   * back exactly. `previous` is the record as it stood BEFORE the rating — the
   * only thing that can be restored faithfully, since the scheduler's ease, fuzz
   * and lapse maths do not invert.
   *
   * `previousRating` is the session's own prior result for that card (when the
   * student navigated back and re-rated it), so undo restores the earlier result
   * instead of erasing the card from the session.
   */
  const [undoEntry, setUndoEntry] = React.useState<{
    cardIndex: number;
    cardId: string;
    /** Leaf deck the rating was written to. */
    deckUid: string;
    previous: FlashcardReviewRecord | null;
    previousRating: ReviewRating | null;
  } | null>(null);
  const lastDueReportedRef = React.useRef<number | null>(null);
  const lastDueReportAtRef = React.useRef(0);
  const [stats, setStats] = React.useState({
    new: 0,
    due: 0,
    /** Due breakdown for the next-action strip; the three sum to `due`. */
    overdue: 0,
    dueToday: 0,
    dueNew: 0,
    total: 0,
    decks: 0,
    /** Started but not graduated — in a relearning step, or a lapsed card. */
    learning: 0,
    /** Graduated with an interval at or past the mature threshold. */
    mature: 0,
    /** Lifetime accuracy, or null before the first review. */
    accuracy: null as number | null,
    reviewsToday: 0,
    basic: 0,
    cloze: 0,
  });

  // Swipe-back gesture to navigate to Learn hub — disabled while studying,
  // on the results screen, or while a folder subpage is open (the
  // NavigationStack owns the drag there and pops one level per swipe).
  const swipeDismissProps = useSwipeBackDismiss({
    onDismiss: () => onNavigateBack?.(),
    direction: "horizontal",
    rtl,
    disabled: mode === "study" || mode === "complete" || folderUidPath.length > 0,
  });

  /* ── Display settings (typography, layout, review bar) ────────────── */
  const { settings: flashSettings, update: updateFlashSettings } = useFlashcardSettings();
  const [settingsOpen, setSettingsOpen] = React.useState(false);
  const [notesOpen, setNotesOpen] = React.useState(false);
  const [notesCreateSeq, setNotesCreateSeq] = React.useState(0);
  const [reportOpen, setReportOpen] = React.useState(false);

  /** Opens the notes panel already holding this card, prefilled. A factory
   *  rather than an object so it reads the card on screen when the button is
   *  pressed — a plain value would be captured when the panel last opened. */
  const sendCardToNotes = React.useCallback(() => {
    setNotesOpen(true);
    setNotesCreateSeq((n) => n + 1);
  }, []);

  // Card text is styled through one object rather than a pile of Tailwind size
  // classes, so a font-size change re-renders the face without touching markup.
  // `fontFamily` maps to the same CSS stack the quiz settings panel offers.
  const cardType = React.useMemo<React.CSSProperties>(() => {
    const family: Record<CardFontFamily, string> = {
      system: "inherit",
      serif: "Lora, Georgia, serif",
      sans: "Inter, system-ui, sans-serif",
      mono: "ui-monospace, SFMono-Regular, Menlo, monospace",
    };
    return {
      fontFamily: family[flashSettings.fontFamily],
      fontSize: `${flashSettings.fontSize}px`,
      fontWeight: flashSettings.fontWeight,
      lineHeight: flashSettings.lineHeight,
      textAlign: flashSettings.textAlign,
    };
  }, [flashSettings.fontFamily, flashSettings.fontSize, flashSettings.fontWeight, flashSettings.lineHeight, flashSettings.textAlign]);

  // `osler-prose` sets its own font-size in places, so the settings values ride
  // on the wrapper via CSS custom properties that win on specificity.
  const cardTypeVars = React.useMemo(
    () =>
      ({
        "--card-fs": `${flashSettings.fontSize}px`,
        "--card-lh": String(flashSettings.lineHeight),
      }) as React.CSSProperties,
    [flashSettings.fontSize, flashSettings.lineHeight],
  );

  // Compute dashboard stats from leafContent in one pass.
  //
  // `new` counts cards never reviewed (no record, or a reset tombstone) — not
  // `total - due`, which conflates fresh cards with reviewed-but-not-due ones.
  //
  // The four state counts are MUTUALLY EXCLUSIVE and together equal `total`:
  // new / learning / mature cover the whole library once, and `due` is a
  // cross-cutting slice (any card whose due date has passed, new ones
  // included). The previous single "mastery" number was `(total - due) / total`,
  // which reported 100% for a deck nobody had opened yet — a never-seen card is
  // not due, so it counted as mastered. That is the kind of metric that makes a
  // student trust a number that means nothing.
  //
  // `accuracy` is LIFETIME (correctCount / reviewCount across every card) and is
  // labelled as such in the UI. A recent-window retention is not computable from
  // these records: they store cumulative counters and a single lastReviewed
  // timestamp, not a per-review log. Do not relabel this as "retention".
  React.useEffect(() => {
    if (mode === "study") return;
    const compute = () => {
      const reviews = flashcardReview.getAll();
      const now = Date.now();
      const startOfToday = new Date();
      startOfToday.setHours(0, 0, 0, 0);
      const todayStart = startOfToday.getTime();
      let totalReviewCount = 0;
      let totalCorrectCount = 0;
      let reviewsToday = 0;
      for (const r of Object.values(reviews)) {
        if (!r || r.deletedAt) continue;
        totalReviewCount += r.reviewCount ?? 0;
        totalCorrectCount += r.correctCount ?? 0;
        if ((r.lastReviewed ?? 0) >= todayStart) reviewsToday += 1;
      }
      let newC = 0, dueC = 0, overdueC = 0, dueTodayC = 0, dueNewC = 0, totalC = 0, basicC = 0, clozeC = 0;
      let learningC = 0, matureC = 0;
      for (const [uid, content] of leafContent) {
        if (content.type !== "flashcard") continue;
        const fc = content as FlashcardContent;
        for (const card of fc.cards) {
          // Everything below counts SOURCE cards, matching the deck grid and the
          // session sheet. A three-blank cloze card is ONE card that owes three
          // reviews — counting its units here said "12 cards" over a 4-card deck,
          // and read every partially-studied cloze card as freshly new.
          totalC += 1;
          if (isClozeCard(card)) clozeC += 1;
          else basicC += 1;
          let cardDue = false;
          let cardOverdue = false;
          let cardDueToday = false;
          let cardDueNew = false;
          let units = 0;
          let reviewed = 0;
          let matureUnits = 0;
          for (const sc of expandCards([card])) {
            units += 1;
            const r = reviews[`${uid}:${sc.reviewId}`];
            if (!r || r.deletedAt) {
              cardDue = true; // a never-seen blank is due now
              cardDueNew = true;
              continue;
            }
            reviewed += 1;
            if (r.dueDate <= now) {
              cardDue = true;
              if (r.dueDate < todayStart) cardOverdue = true;
              else cardDueToday = true;
            }
            // A record with no positive interval is mid-relearning: it was
            // rated again and the scheduler parked it in a short step. Interval
            // is in days, so `0` is the only "not graduated" value.
            if (r.interval >= MATURE_INTERVAL_DAYS) matureUnits += 1;
          }
          if (cardDue) {
            dueC += 1;
            // One bucket per card, worst first, so the strip's breakdown
            // sums to the due total even for a cloze card whose blanks are
            // in different states.
            if (cardOverdue) overdueC += 1;
            else if (cardDueToday) dueTodayC += 1;
            else if (cardDueNew) dueNewC += 1;
          }
          // Worst blank wins: a card is only as learned as its least-learned
          // deletion, so a half-mature cloze card is learning, not mature.
          if (reviewed === 0) newC += 1;
          else if (matureUnits === units) matureC += 1;
          else learningC += 1;
        }
      }
      // Report the due count for the push review reminder (best-effort,
      // only when it changed; the Worker ignores it without a chosen
      // reminder time, and a stale report never reminds).
      if (lastDueReportedRef.current !== dueC && Date.now() - lastDueReportAtRef.current > 3600_000) {
        lastDueReportedRef.current = dueC;
        lastDueReportAtRef.current = Date.now();
        void pushSavePreferences({ dueCount: dueC }).catch(() => {});
      }
      setStats({
        new: newC,
        due: dueC,
        overdue: overdueC,
        dueToday: dueTodayC,
        dueNew: dueNewC,
        total: totalC,
        decks: flattenTree(tree).length,
        learning: learningC,
        mature: matureC,
        accuracy: totalReviewCount > 0 ? Math.round((totalCorrectCount / totalReviewCount) * 100) : null,
        reviewsToday,
        basic: basicC,
        cloze: clozeC,
      });
    };
    compute();
    return flashcardReview.subscribe(compute);
  }, [leafContent, tree, mode]);

  /* The library's four states as one ordered row, so the bar and its legend
   * cannot drift apart: both render from this list, in this order, with these
   * colors. Each is a semantic token, never a palette literal. */
  const progressSegments = [
    { key: "new", labelKey: "flash.home.new" as const, count: stats.new, className: "bg-info" },
    { key: "learning", labelKey: "flash.home.learning" as const, count: stats.learning, className: "bg-primary" },
    { key: "mature", labelKey: "flash.home.mature" as const, count: stats.mature, className: "bg-success" },
  ];

  // Walkthrough action bridge — the tour dialog lives in the wrapper (stable
  // across deck/study mode changes) while the mode state lives here; re-bound
  // every render so the closure always sees the current tree and handlers.
  React.useLayoutEffect(() => {
    if (!walkthroughActions) return;
    walkthroughActions.current = (action: string) => {
      if (action === "open-sample-deck") {
        const leaf = flattenTree(filteredTree).find((node) => node.items.length === 0)
          ?? flattenTree(tree).find((node) => node.items.length === 0);
        if (leaf) void openSessionDialog(leaf);
      } else if (action === "flip-sample-card" && mode === "study") {
        setFlipped(true);
      }
    };
  });

  // The drill-down folders (root → open folder), re-resolved against the
  // latest tree. Levels whose nodes vanished (admin removed a folder) are
  // pruned so a stale uid can never render an empty page.
  const pathNodes = React.useMemo(
    () =>
      folderUidPath
        .map((uid) => findNodeByUid(tree, uid))
        .filter((n): n is ContentTreeNode => n !== null),
    [folderUidPath, tree],
  );
  React.useEffect(() => {
    if (pathNodes.length !== folderUidPath.length) {
      setFolderUidPath(pathNodes.map((n) => n.uid));
    }
    if (studyNodeUid && !findNodeByUid(tree, studyNodeUid)) {
      // Pack deleted mid-session (admin publish) — drop the session rather
      // than stranding the UI in study mode with no node to study. Toast
      // only when a session was actually in flight, so a stale uid left
      // behind on the hub never pops a message on its own.
      if (mode !== "decks") {
        toast({ title: t("flash.session.deckRemoved"), description: t("flash.session.deckRemovedDesc") });
      }
      setStudyNodeUid(null);
      setMode("decks");
      setSessionDialogOpen(false);
      setActiveSession(null);
      setSessionResults([]);
      setUndoEntry(null);
    }
  }, [pathNodes, folderUidPath.length, tree, studyNodeUid, mode, toast, t]);

  // Children visible under the content-language filter. Branches stay
  // intact so the user can always drill in; leaf packs filter by lang.
  const visibleChildren = React.useCallback(
    (node: ContentTreeNode): ContentTreeNode[] => {
      if (contentFilter === "all") return node.items;
      return node.items.filter(
        (child) => child.items.length > 0 || (child.lang ?? "en") === contentFilter,
      );
    },
    [contentFilter],
  );

  function pushFolder(node: ContentTreeNode) {
    haptic("selection");
    setFolderUidPath((p) => (p[p.length - 1] === node.uid ? p : [...p, node.uid]));
  }

  function popFolder(depth?: number) {
    haptic("selection");
    setFolderUidPath((p) => p.slice(0, depth ?? -1));
  }

  // The node the active session studies (leaf deck or branch folder —
  // branches aggregate every descendant leaf). Resolved live so a publish
  // that lands mid-session never studies a stale node object.
  const studyNode = studyNodeUid ? findNodeByUid(tree, studyNodeUid) : null;

  /** Ancestor chain (root → node) for breadcrumb trails. Null on no match. */
  function folderChain(uid: string): ContentTreeNode[] | null {
    const walk = (nodes: ContentTreeNode[], trail: ContentTreeNode[]): ContentTreeNode[] | null => {
      for (const node of nodes) {
        if (node.uid === uid) return [...trail, node];
        if (node.items.length > 0) {
          const found = walk(node.items, [...trail, node]);
          if (found) return found;
        }
      }
      return null;
    };
    return walk(tree, []);
  }
  const studyTrail = studyNodeUid ? folderChain(studyNodeUid) ?? [] : [];

  // The study node's cards, expanded into reviewable units (cloze cards
  // split into one unit per cloze index). The sheet FILTERS in these units and
  // collapses to one per source card when Start is pressed — collapsing here
  // instead left every cloze deck with only its first blank reachable forever,
  // because the sheet never saw `c2`/`c3` to choose from.
  const currentDeckCards = React.useMemo<StudyCard[]>(() => {
    if (!studyNode) return [];
    const seen = new Set<string>();
    return expandCards(mergeCards(collectLeafUids(studyNode))).filter((card) => {
      if (seen.has(card.reviewId)) return false;
      seen.add(card.reviewId);
      return true;
    });
  }, [studyNode, mergeCards]);

  /** The cards this session actually runs, in the order the sheet chose. */
  const sessionCards = React.useMemo(
    () => activeSession?.cards.map((c) => c.study) ?? EMPTY_STUDY_CARDS,
    [activeSession],
  );

  /** The card on screen, with the leaf deck it belongs to. */
  const currentSessionCard = activeSession?.cards[cardIndex];

  // Card id → the folder it was authored in (so image assets resolve against
  // the right pack) and → the data file when the leaf holds exactly one.
  // Built by walking the flashcard tree once and matching leaf uids to content.
  //
  // The admin deep-link needs a whole R2 key — folder AND filename. Several
  // .json files per leaf folder is a supported shape, so only a single-file leaf
  // yields a filename; with several, telling them apart would mean reading each
  // file, which is not worth a network round-trip for a shortcut link.
  const cardOriginById = React.useMemo(() => {
    const path = new Map<string, string>();
    const file = new Map<string, string>();
    const walk = (node: ContentTreeNode) => {
      if (node.items.length === 0) {
        const content = leafContent.get(node.uid);
        if (content?.type === "flashcard") {
          for (const card of (content as FlashcardContent).cards) {
            // First writer wins: duplicate ids are a content error, and the
            // first card is the one `mergeCards` KEEPS — resolving the image
            // against the second pack would point at the wrong bucket.
            if (!path.has(card.id)) path.set(card.id, node.path);
            if (node.files?.length === 1 && !file.has(card.id)) file.set(card.id, node.files[0]);
          }
        }
        return;
      }
      node.items.forEach(walk);
    };
    tree.forEach(walk);
    return { path, file };
  }, [tree, leafContent]);

  /* ── Session setup sheet ─────────────────────────────────────────── */
  const [sessionDialogOpen, setSessionDialogOpen] = React.useState(false);
  const [resetConfirmOpen, setResetConfirmOpen] = React.useState(false);
  /** True while the sheet has been opened on a deck whose cards are still
   *  loading. Without it the sheet reads "Nothing due" and disables Start for a
   *  beat on every cold deck (deep link, first tap after a reload), which looks
   *  like the deck is empty rather than still arriving. */
  const [deckWarming, setDeckWarming] = React.useState(false);
  const deckWarmRequestRef = React.useRef(0);

  // The deck's cards, as review ids — what the sheet filters. Recomputed when
  // the node or its merged content changes, so the sheet's counts are current.
  const sessionReviewIds = React.useMemo(
    () => currentDeckCards.map((c) => c.reviewId),
    [currentDeckCards],
  );

  /* Buckets the session dialog can filter by.
   *
   * A BRANCH node groups by its child folders, a LEAF by subdecks it declares
   * or failing that by card tags. Branches matter most: checked against the
   * live instance, the folder tree is the ONLY grouping that exists — across
   * three independent packs, zero cards carry tags, zero declare subdecks, and
   * 63 of 80 leaves sit three levels down. So "Study all" on a folder is the
   * one way to revise a whole branch, and these buckets are how you narrow it
   * without drilling further.
   *
   * Tags and declared subdecks still earn their place for content that has
   * them, and both degrade to nothing when absent. A card in no bucket lands
   * in "Unfiled" rather than vanishing: losing cards is the one failure a
   * filter must not have. */
  const deckBuckets = React.useMemo<SubdeckBucket[]>(() => {
    if (!studyNode) return [];

    if (studyNode.items.length > 0) {
      const folders: SubdeckBucket[] = studyNode.items
        .map((child) => ({
          id: child.uid,
          title: child.title,
          source: "folder" as const,
          cardIds: collectLeafUids(child).flatMap((uid) => {
            const c = leafContent.get(uid);
            return c?.type === "flashcard" ? (c as FlashcardContent).cards.map((k) => k.id) : [];
          }),
        }))
        .filter((b) => b.cardIds.length > 0);
      if (folders.length === 0) return [];
      const covered = new Set(folders.flatMap((b) => b.cardIds));
      const rest = collectLeafUids(studyNode)
        .flatMap((uid) => {
          const c = leafContent.get(uid);
          return c?.type === "flashcard" ? (c as FlashcardContent).cards.map((k) => k.id) : [];
        })
        .filter((id) => !covered.has(id));
      return rest.length > 0
        ? [...folders, { id: UNFILED, title: "", source: "unfiled" as const, cardIds: rest }]
        : folders;
    }

    const content = leafContent.get(studyNode.uid);
    if (content?.type !== "flashcard") return [];
    const fc = content as FlashcardContent;
    const fromDeclared = bucketsFromDeclared(fc.subdecks, fc.cards);
    if (fromDeclared.length > 1) return fromDeclared;
    return bucketsFromTags(fc.cards);
  }, [studyNode, leafContent]);

  // Stored records for that deck, so the sheet can classify new / due / leech
  // without every predicate reaching into the store.

  /** Source card id → the leaf deck it lives in. Reviews are stored per leaf,
   *  so a folder session must know each card's own deck, not the folder uid. */
  const leafUidByCardId = React.useMemo(() => {
    const map = new Map<string, string>();
    if (!studyNode) return map;
    for (const leafUid of collectLeafUids(studyNode)) {
      const content = leafContent.get(leafUid);
      if (content?.type !== "flashcard") continue;
      for (const card of (content as FlashcardContent).cards) {
        if (!map.has(card.id)) map.set(card.id, leafUid);
      }
    }
    return map;
  }, [studyNode, leafContent]);

  // Source cards, not review units: `sessionReviewIds` now carries every cloze
  // blank so the sheet can rotate between them, but a card is one card to the
  // "All" pill, the ladder and the coverage denominator.
  const deckCardCount = React.useMemo(
    () => new Set(sessionReviewIds.map(sourceCardId)).size,
    [sessionReviewIds],
  );

  /** Bumps on every review so scheduler reads backed by the external store
   *  refresh. Declared here because the sheet's record lookup needs it too. */
  const reviewTick = useReviewTick();

  // Stored records for this deck, so the sheet can classify new / due / leech
  // without every predicate reaching into the store. Derived rather than state:
  // an effect would let the sheet paint one frame of the PREVIOUS deck's records
  // (every card reading as new) before the lookup landed. `sessionDialogOpen`
  // invalidates on reopen — reviews may have changed while it was closed.
  const deckRecords = React.useMemo<Record<string, RawReviewRecord>>(() => {
    if (!studyNode || sessionReviewIds.length === 0) return {};
    return flashcardReview.recordsForCards(
      sessionReviewIds.map((reviewId) => ({
        deckUid: leafUidByCardId.get(sourceCardId(reviewId)) ?? studyNode.uid,
        reviewId,
      })),
    );
  }, [studyNode, sessionReviewIds, sessionDialogOpen, leafUidByCardId, reviewTick]);

  // Card id → declared pack lang, so study faces follow the CONTENT's
  // direction (Arabic decks render RTL even when the UI is English).
  const cardLangById = React.useMemo(() => {
    const map = new Map<string, string | undefined>();
    const walk = (node: ContentTreeNode) => {
      if (node.items.length === 0) {
        const content = leafContent.get(node.uid);
        if (content?.type === "flashcard") {
          for (const card of (content as FlashcardContent).cards) {
            if (!map.has(card.id)) map.set(card.id, node.lang);
          }
        }
        return;
      }
      node.items.forEach(walk);
    };
    tree.forEach(walk);
    return map;
  }, [tree, leafContent]);

  // The card area and every action below read the SESSION, never the deck —
  // otherwise a 5-card session would paint the deck's first five cards.
  const currentCard = currentSessionCard?.study;

  /** The leaf deck the current card's reviews belong to. Inside a session it
   *  comes from the frozen card; outside (the sheet's own preview) the deck. */
  const currentDeckUid = currentSessionCard?.deckUid ?? studyNode?.uid ?? "";

  /** Seeds the note NotesPanel creates for this card. `engine` + `itemId` are
   *  what let a later reader (or the report dialog) jump back to the exact card
   *  — a flashcard pack file holds many cards, so `questionIdx` alone cannot
   *  identify one. */
  const cardNotePrefill = React.useCallback((): NotePrefill | null => {
    if (!currentCard) return null;
    return {
      title: hasOnlyImages(currentCard.card)
        ? t("flash.notes.imageOnlyShort")
        : cardNoteTitle(currentCard.card) || t("flash.notes.untitled"),
      body: cardNoteBody(currentCard.card, t("flash.notes.imageOnly")),
      engine: "flashcard",
      itemId: currentCard.reviewId,
    };
  }, [currentCard, t]);

  // What each rating would schedule for the current card. Reads through the same
  // scheduler `recordReview` calls, so the button labels cannot drift from the
  // maths. Falls back to a never-reviewed card when there is nothing loaded.
  const ratePreview = React.useMemo(
    () =>
      flashcardReview.previewIntervals(
        currentDeckUid,
        currentCard?.reviewId ?? "",
      ),
    // reviewTick is the invalidation signal for a scheduler read backed by an
    // external store — without it the labels would freeze after the first tap.
    [currentDeckUid, currentCard?.reviewId, reviewTick],
  );

  /** Report context for the current card. `qid` carries the CARD's review id,
   *  which is unique per cloze index (so a report on one cloze points at that
   *  cloze) and is what the admin editor's `focus` parameter takes.
   *
   *  `card` is the flashcard counterpart of a QBank report's `question`: the
   *  admin ticket dialog renders it, so a report is triageable without opening
   *  the pack. Each field is clipped because a card body can carry 30 inline
   *  image tags and the whole context is capped at 16KB end to end. */
  const reportContext: TicketContext | undefined = React.useMemo(() => {
    if (!currentCard) return undefined;
    const card = currentCard.card;
    const clip = (v?: string) => (v ? v.slice(0, TICKET_CARD_FIELD_MAX) : undefined);
    const packTitle = findNodeByUid(tree, currentDeckUid)?.title ?? studyNode?.title;
    return {
      packUid: currentDeckUid || studyNode?.uid,
      packTitle,
      qid: currentCard.reviewId,
      engine: "flashcard",
      questionExcerpt: cardNoteTitle(currentCard.card) || undefined,
      card: {
        id: card.id,
        type: card.type,
        clozeIdx: currentCard.clozeIdx,
        front: clip(card.front),
        back: clip(card.back),
        text: clip(card.text),
        extra: clip(card.extra),
      },
    };
  }, [currentCard, currentDeckUid, studyNode?.uid, studyNode?.title, tree]);

  /** Open a session on an explicit set of study-card ids. The set is chosen by
   *  the session sheet — this function only mounts the session.
   *
   *  The ids are resolved to a CARD SNAPSHOT right here, so the session is
   *  immutable: later content refreshes cannot reorder it, resize it, or swap
   *  in cards the student did not choose. */
  function startSession(reviewIds: string[]) {
    if (reviewIds.length === 0 || !studyNode) return;
    const byId = new Map(currentDeckCards.map((card) => [card.reviewId, card]));
    const cards = reviewIds
      .map((id) => byId.get(id))
      .filter((card): card is StudyCard => card !== undefined)
      .map((study) => ({
        // The leaf the card was authored in — a folder session aggregates many
        // leaves and reviews are keyed per leaf.
        deckUid: leafUidByCardId.get(study.card.id) ?? studyNode.uid,
        study,
      }));
    beginSession(cards, "deck");
  }

  /** Mount a frozen session snapshot and enter study mode. */
  function beginSession(cards: SessionCard[], scope: "deck" | "library") {
    if (cards.length === 0) return;
    haptic("selection");
    setActiveSession({
      id: nextSessionId(),
      cards,
      scope,
    });
    setCardIndex(0);
    setFlipped(false);
    setIsFlipping(false);
    setSessionResults([]);
    setUndoEntry(null);
    setMode("study");
  }

  /**
   * The hub next action: start the due queue directly, across the whole
   * library, with no session sheet in between. Same pool rules as the sheet
   * (due scope, one unit per source card, the default cap) — only the order
   * differs: most-overdue first, then due today, then new, because a
   * one-tap queue should clear the oldest debt before teaching fresh cards.
   * Cards come from the already-loaded leaf content and records from the
   * storage wrapper, so this needs no fetch and no new backend state.
   */
  /** Returns false when the due queue is empty, so callers that offer a
   *  "new session" button can say so instead of appearing dead. */
  function startDueReview(): boolean {
    const reviews = flashcardReview.getAll();
    const now = Date.now();
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const todayStart = startOfToday.getTime();
    const byReviewId = new Map<string, SessionCard>();
    for (const [deckUid, content] of leafContent) {
      if (content.type !== "flashcard") continue;
      for (const study of expandCards((content as FlashcardContent).cards)) {
        // First deck wins on a duplicate review id, matching the folder
        // session's dedupe (results and undo are keyed by review id).
        if (!byReviewId.has(study.reviewId)) byReviewId.set(study.reviewId, { deckUid, study });
      }
    }
    const lookup = (reviewId: string) => {
      const card = byReviewId.get(reviewId);
      return card ? reviews[`${card.deckUid}:${reviewId}`] : undefined;
    };
    const dueIds = classifyCards([...byReviewId.keys()], lookup, now)
      .filter((card) => card.isDue)
      .map((card) => card.reviewId)
      .sort((a, b) => {
        const rank = (id: string) => {
          const dueDate = lookup(id)?.dueDate;
          if (!dueDate) return 2; // new
          return dueDate < todayStart ? 0 : 1; // overdue, then due today
        };
        return rank(a) - rank(b) || (lookup(a)?.dueDate ?? 0) - (lookup(b)?.dueDate ?? 0);
      });
    const picked = pickOneUnitPerCard(dueIds, lookup, DECK_CAP_CHOICES[0]);
    const cards = picked
      .map((id) => byReviewId.get(id))
      .filter((card): card is SessionCard => card !== undefined);
    if (cards.length === 0) return false;
    setStudyNodeUid(null);
    setSessionDialogOpen(false);
    beginSession(cards, "library");
    return true;
  }

  /** Load a deck/folder and open the session-setup sheet on it.
   *
   *  Deliberately does NOT bail when the content hasn't landed yet: the sheet
   *  renders from `currentDeckCards`, which fills in as the warm pass commits,
   *  so a cold deck opens on "0" for a beat and then shows its real counts.
   *  Reading the merged cards straight after `await ensureLoaded` was a stale
   *  closure — the state update had not committed — and made a click on an
   *  unwarmed deck silently do nothing. */
  async function openSessionDialog(node: ContentTreeNode) {
    // Open first, warm second: the sheet renders from `currentDeckCards`, which
    // fills in as the leaf commits, so a cold deck shows its header at once and
    // its real counts a beat later instead of the click appearing to do nothing.
    setStudyNodeUid(node.uid);
    setSessionDialogOpen(true);
    await warmDeck(node);
  }

  /** Only the latest overlapping warm request may clear the loading state. */
  async function warmDeck(node: ContentTreeNode) {
    const request = ++deckWarmRequestRef.current;
    setDeckWarming(true);
    try {
      await ensureLoaded(node);
    } finally {
      if (deckWarmRequestRef.current === request) setDeckWarming(false);
    }
  }

  /** A bare `/flashcards?uid=<deck>` link must land ON that deck, not on the hub.
   *  `uid` is otherwise only validated for a friendlier "not found" state, so a
   *  link shared from a deck card (or a browser reload of one) used to lose the
   *  deck entirely. Guarded by a ref so closing the sheet does not reopen it,
   *  and skipped while a session is in flight rather than interrupting it. */
  const deepLinkOpenedRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (!uid || tree.length === 0 || deepLinkError) return;
    if (mode === "study" || mode === "complete") return;
    if (deepLinkOpenedRef.current === uid) return;
    const node = findNodeByUid(tree, uid);
    if (!node) return;
    deepLinkOpenedRef.current = uid;
    void openSessionDialog(node);
  }, [uid, tree, deepLinkError, mode]);

  /**
   * The address bar mirrors the selected deck.
   *
   * A shared link then points at the DECK, not at the hub, and a reload
   * reopens the same sheet. The ref guard matters on mount: the deep link
   * above is still opening the deck at that point, so clearing `?uid=` on
   * the first render would strip the link the user just followed.
   */
  const syncedDeckRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (studyNodeUid) {
      syncedDeckRef.current = studyNodeUid;
      syncUrlParam("uid", studyNodeUid);
      return;
    }
    if (syncedDeckRef.current) {
      syncedDeckRef.current = null;
      syncUrlParam("uid", null);
    }
  }, [studyNodeUid]);

  /**
   * Re-run the current deck.
   *
   * Opens the session sheet rather than jumping straight in. Re-running a deck
   * you just finished used to hand back the same (empty) due queue, and the
   * obvious fix — clearing the deck's records — is destructive and wrong for
   * something labelled "restart": it would discard a student's real history to
   * let them read a deck again. The sheet already offers "Everything" and
   * "Cram", which is what either of those actually wanted. Forgetting a deck is
   * a separate, explicit, confirmed action (`resetDeckProgress`).
   */
  async function restartDeck() {
    if (activeSession?.scope === "library") {
      // The queue the student just cleared may have nothing left in it;
      // say so rather than leaving the button looking dead.
      if (!startDueReview()) {
        haptic("success");
        toast({
          title: t("flash.session.noDueLeft"),
          description: t("flash.session.noDueLeftDesc"),
        });
      }
      return;
    }
    if (!studyNode) return;
    setSessionDialogOpen(true);
    await warmDeck(studyNode);
  }

  /** Forget this deck's review history — explicit, and asked for first. */
  async function resetDeckProgress() {
    if (!studyNode || sessionReviewIds.length === 0) return;
    haptic("warning");
    // Clear each card under its OWN leaf: a folder's records live per leaf, and
    // clearing them under the folder uid would tombstone nothing the cards read.
    const byLeaf = new Map<string, string[]>();
    for (const reviewId of sessionReviewIds) {
      const leafUid = leafUidByCardId.get(sourceCardId(reviewId)) ?? studyNode.uid;
      const list = byLeaf.get(leafUid);
      if (list) list.push(reviewId);
      else byLeaf.set(leafUid, [reviewId]);
    }
    // Awaited, and reported only when the tombstones landed: the toast claims
    // the history is gone, and a refused write would bring it back on reload.
    try {
      const writes: Promise<void>[] = [];
      for (const [leafUid, ids] of byLeaf) writes.push(flashcardReview.clearDeck(leafUid, ids));
      // A branch session may have written legacy records under the folder uid
      // before cards carried their leaf; tombstone those too so the reset is
      // complete for anyone upgrading mid-history.
      if (studyNode.items.length > 0) {
        writes.push(flashcardReview.clearDeck(studyNode.uid, sessionReviewIds));
      }
      await Promise.all(writes);
    } catch {
      haptic("error");
      toast({ title: t("flash.deck.resetFailed"), variant: "destructive" });
      return;
    }
    setResetConfirmOpen(false);
    setSessionDialogOpen(true);
    toast({ title: t("flash.deck.reset") });
  }

  function flipCard() {
    if (isFlipping) return;
    haptic("light");
    setIsFlipping(true);
    setFlipped((f) => !f);
    setTimeout(() => setIsFlipping(false), 350);
  }

  /** Where the current press started, so a scroll-drag inside the card is not
   *  mistaken for a tap. A long answer scrolls under the thumb; without this,
   *  dragging it revealed the back the moment the finger lifted. */
  const tapStartRef = React.useRef<{
    x: number;
    y: number;
    pointerId: number;
    pointerType: string;
    lastY: number;
    scrollEl: HTMLElement | null;
    scrolling: boolean;
  } | null>(null);
  const cardSwipeRef = React.useRef<HTMLDivElement | null>(null);
  const suppressClickRef = React.useRef(0);
  const [swipeCandidate, setSwipeCandidate] = React.useState<ReviewRating | null>(null);
  const [swipeAnnouncement, setSwipeAnnouncement] = React.useState("");

  function resetSwipeVisual() {
    if (cardSwipeRef.current) cardSwipeRef.current.style.transform = "";
    setSwipeCandidate(null);
  }

  function handleCardPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (!e.isPrimary || e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (target.closest("a, button, input, textarea, select, label, img, [role='button'], [data-no-flip]")) {
      tapStartRef.current = null;
      return;
    }
    tapStartRef.current = {
      x: e.clientX,
      y: e.clientY,
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      lastY: e.clientY,
      scrollEl: target.closest(".osler-scroll") as HTMLElement | null,
      scrolling: false,
    };
    if (flipped && e.pointerType !== "mouse") {
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* capture is best-effort */ }
    }
  }

  // Swipe-to-grade, only once the answer is revealed: right = Good,
  // left = Again, up = Easy, down = Hard. The rating buttons below stay
  // the accessible alternative (and the only path before flipping), and
  // every swipe rating is announced for screen readers. A vertical drag
  // that can scroll a long answer scrolls it instead — that gesture never
  // grades, even when it reaches the end of the answer.
  function handleCardPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const start = tapStartRef.current;
    if (!start || !flipped || e.pointerId !== start.pointerId || start.pointerType === "mouse") return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    const stepY = e.clientY - start.lastY;
    start.lastY = e.clientY;
    const scrollEl = start.scrollEl;
    const canScroll = scrollEl !== null && scrollEl.scrollHeight > scrollEl.clientHeight + 1;
    if (canScroll && Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > 8) {
      const wantsDown = dy < 0;
      const atEdge = wantsDown
        ? scrollEl.scrollTop >= scrollEl.scrollHeight - scrollEl.clientHeight - 1
        : scrollEl.scrollTop <= 0;
      if (start.scrolling || !atEdge) {
        start.scrolling = true;
        scrollEl.scrollTop -= stepY;
        resetSwipeVisual();
        return;
      }
    }
    if (start.scrolling) return;
    if (Math.hypot(dx, dy) > 12 && cardSwipeRef.current) {
      // Transform the DOM node directly: a setState per pointermove
      // re-rendered the whole studio at pointer rate.
      cardSwipeRef.current.style.transform =
        `translate(${dx * 0.35}px, ${dy * 0.35}px) rotate(${dx * 0.02}deg)`;
      const rating: ReviewRating =
        Math.abs(dx) >= Math.abs(dy) ? (dx > 0 ? "good" : "again") : dy < 0 ? "easy" : "hard";
      setSwipeCandidate((prev) => (prev === rating ? prev : rating));
    }
  }
  function handleCardPointerUp(e: React.PointerEvent<HTMLDivElement>) {
    const start = tapStartRef.current;
    resetSwipeVisual();
    if (!start || e.pointerId !== start.pointerId) return;
    if (!flipped || start.scrolling || start.pointerType === "mouse") return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    if (Math.max(Math.abs(dx), Math.abs(dy)) < 64) return;
    const rating: ReviewRating =
      Math.abs(dx) >= Math.abs(dy) ? (dx > 0 ? "good" : "again") : dy < 0 ? "easy" : "hard";
    // The click that naturally follows pointerup must not flip the next
    // card open. tapStartRef stays set for the tap guard as a second line.
    suppressClickRef.current = Date.now();
    setSwipeAnnouncement(t("flash.swipe.rated", {
      rating: t(`flash.session.rate${rating[0].toUpperCase()}${rating.slice(1)}` as never),
    }));
    rateCard(rating);
  }
  function handleCardPointerCancel(e: React.PointerEvent<HTMLDivElement>) {
    if (tapStartRef.current?.pointerId === e.pointerId) tapStartRef.current = null;
    resetSwipeVisual();
  }

  /** A tap on the card reveals it — unless it landed on a link or control
   *  inside the rich text, which must keep its own behaviour. */
  function handleCardTap(e: React.MouseEvent<HTMLDivElement>) {
    if (Date.now() - suppressClickRef.current < 400) {
      suppressClickRef.current = 0;
      tapStartRef.current = null;
      return;
    }
    const start = tapStartRef.current;
    tapStartRef.current = null;
    // A drag is a scroll, not a tap. `click` still fires after a short drag on
    // most browsers, and the card face is the scroll surface itself.
    if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10) return;
    const target = e.target as HTMLElement;
    // Images open the app-wide lightbox; links, controls and text selections
    // keep their own behaviour. Everything else on the face reveals the card.
    if (target.closest("a, button, input, textarea, select, label, img, [role='button'], [data-no-flip]")) return;
    if (window.getSelection()?.toString()) return;
    flipCard();
  }

  function rateCard(rating: ReviewRating) {
    if (!activeSession || !currentCard) return;
    haptic(rating === "again" ? "light" : "selection");
    const cardId = currentCard.reviewId;
    const previousRating = sessionResults.find((r) => r.cardId === cardId)?.rating ?? null;
    const { previous } = flashcardReview.recordReview(
      currentDeckUid,
      cardId,
      rating,
    );
    // Idempotent by card id: navigating back and re-rating replaces that card's
    // result instead of appending a second one (which used to push "reviewed"
    // past the session size and double-count it on the completion screen).
    const nextResults = (() => {
      const at = sessionResults.findIndex((r) => r.cardId === cardId);
      if (at < 0) return [...sessionResults, { cardId, rating }];
      const next = sessionResults.slice();
      next[at] = { cardId, rating };
      return next;
    })();
    setSessionResults(nextResults);
    setUndoEntry({ cardIndex, cardId, deckUid: currentDeckUid, previous, previousRating });

    // Advance to the next card that has no rating yet, wrapping to the start.
    // Ending on "I rated the last POSITION" let a student page to the end,
    // rate one card and be told the session was complete with N-1 unrated.
    const rated = new Set(nextResults.map((r) => r.cardId));
    const nextIndex = findNextUnrated(cardIndex, sessionCards, rated);
    if (nextIndex >= 0) {
      setCardIndex(nextIndex);
      setFlipped(false);
      setIsFlipping(false);
    } else {
      setMode("complete");
    }
  }

  /**
   * Take back the last rating.
   *
   * Restores the record verbatim rather than running the scheduler backwards, and
   * steps back to the card. Also returns to the session when the rating was the
   * one that ended it — otherwise undo on a finished session would drop the
   * student into a deck view with no session behind it.
   */
  function undoLastRating() {
    if (!undoEntry || !activeSession) return;
    haptic("light");
    flashcardReview.revertReview(undoEntry.deckUid, undoEntry.cardId, undoEntry.previous);
    setSessionResults((prev) => {
      const rest = prev.filter((r) => r.cardId !== undoEntry.cardId);
      // Re-rating an earlier card replaces its result; undo restores that
      // earlier result instead of deleting the card from the session.
      return undoEntry.previousRating
        ? [...rest, { cardId: undoEntry.cardId, rating: undoEntry.previousRating }]
        : rest;
    });
    setUndoEntry(null);
    setMode("study");
    setCardIndex(undoEntry.cardIndex);
    // Land on the answer side: the student just saw it, and flipping it back to
    // the question would make the restored state look like nothing happened.
    setFlipped(true);
    setIsFlipping(false);
  }

  function nextCard() {
    if (cardIndex < sessionCards.length - 1) {
      haptic("selection");
      setCardIndex((i) => i + 1);
      setFlipped(false);
      setIsFlipping(false);
    }
  }

  function prevCard() {
    if (cardIndex > 0) {
      haptic("selection");
      setCardIndex((i) => i - 1);
      setFlipped(false);
      setIsFlipping(false);
    }
  }

  const bindings = useShortcutBindings();

  React.useEffect(() => {
    if (mode !== "study") return;
    const handler = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isTextInput(e.target)) return;
      // A sheet/panel over the card owns the keyboard. Without this, opening
      // the session sheet from inside study left the digits rating the card
      // hidden behind it and Esc closing the whole session under the sheet.
      if (sessionDialogOpen || settingsOpen || notesOpen || reportOpen || resetConfirmOpen || pluginExportOpen || pluginActionsOpen) return;
      const actionId = matchSingleChordBinding(e, bindings, "flashcard");
      if (!actionId) return;
      switch (actionId) {
        case "flashcard.flip": e.preventDefault(); flipCard(); return;
        case "flashcard.exit": e.preventDefault(); closeStudy(); return;
        case "flashcard.prev": e.preventDefault(); prevCard(); return;
        case "flashcard.next": e.preventDefault(); nextCard(); return;
        case "flashcard.restart": e.preventDefault(); restartDeck(); return;
        case "flashcard.settings":
          e.preventDefault();
          haptic("selection");
          setSettingsOpen((v) => !v);
          return;
        case "flashcard.report":
          if (!currentCard) return;
          e.preventDefault();
          haptic("selection");
          setReportOpen(true);
          return;
        case "flashcard.notes":
          if (!currentCard) return;
          e.preventDefault();
          sendCardToNotes();
          return;
        case "flashcard.again": case "flashcard.hard": case "flashcard.good": case "flashcard.easy": {
          if (!flipped) return;
          e.preventDefault();
          rateCard(actionId === "flashcard.again" ? "again" : actionId === "flashcard.hard" ? "hard" : actionId === "flashcard.good" ? "good" : "easy");
          return;
        }
        default: return;
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [mode, flipped, cardIndex, isFlipping, currentCard, sessionCards, studyNode, bindings, sessionDialogOpen, settingsOpen, notesOpen, reportOpen, resetConfirmOpen, pluginExportOpen, pluginActionsOpen]);

  // The card is a single scrolling surface, not a swipe gallery: a long
  // question or answer scrolls under the thumb instead of paging away. The
  // header chevrons and arrow-key shortcuts still move between cards, and a
  // tap anywhere on the card reveals it.

  // Render an image list for a card face. Entries are pre-normalized by
  // asImageList, but the guard below keeps a malformed authoring payload
  // from rendering a broken <img src={undefined}> that hides the whole face.
  const renderImages = (images: FlashcardImage[], packPath: string) => {
    if (images.length === 0) return null;
    return (
      <div className="flex flex-wrap items-center justify-center gap-3 my-3 w-full">
        {images.map((img, i) => {
          if (!img || typeof img.src !== "string" || !img.src.trim()) return null;
          return (
          <figure key={i} className="flex flex-col items-center max-w-full">
            <img
              src={resolveContentAsset(img.src, "flashcard", packPath)}
              alt={img.alt ?? ""}
              className="min-h-24 max-w-full rounded-lg border border-border object-contain bg-muted/40"
              style={{ maxHeight: `calc(42vh * ${flashSettings.imageScale})` }}
              loading="lazy"
              decoding="async"
            />
            {img.caption && (
              <figcaption className="mt-1 text-xs text-muted-foreground text-center">
                {img.caption}
              </figcaption>
            )}
          </figure>
          );
        })}
      </div>
    );
  };

  // Render a single flashcard face.
  //
  // Basic cards use the vertical shrink-to-reveal flip (front cover collapses
  // upward to expose the answer underneath). Cloze cards render a single
  // surface where the flip toggles the active deletion between `[…]` and the
  // highlighted answer.
  //
  // `isFlipped` belongs to the session's current card only — the snapshot's
  // cards are all rendered from this same face when they become current.
  const renderFlashcardFace = (
    study: StudyCard | undefined,
    isFlipped: boolean,
  ) => {
    if (!study) return null;
    const { card, clozeIdx } = study;
    const packPath = cardOriginById.path.get(card.id) ?? "";
    const frontImages = asImageList(card.image);
    const backImages = asImageList(card.backImage);

    // ── Cloze card ──────────────────────────────────────────────────
    // Structured images live outside the cloze `text` (front `image` +
    // answer-side `backImage`), so both faces render them explicitly — the
    // question stimulus must be visible BEFORE the reveal, not only after.
    // A cloze-typed card whose text carries no valid deletion falls back to
    // plain markdown so it never renders a blank face.
    if (card.text && (clozeIdx !== null || isClozeCard(card))) {
      const html = clozeIdx !== null
        ? renderCloze(card.text, clozeIdx, isFlipped, packPath)
        : renderCardMarkdown(card.text, packPath);
      const contentDir = dirForContent(cardLangById.get(card.id));
      const contentLang = cardLangById.get(card.id) ?? undefined;
      return (
        <div className="relative w-full h-full overflow-hidden rounded-xl border border-border shadow-e3 bg-card" style={cardTypeVars}>
          <div className="absolute inset-0 flex flex-col">
            <div className="shrink-0 px-4 sm:px-6 pt-4 sm:pt-5 pb-2 border-b border-border">
              <div className="text-2xs uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                <Sparkles className="size-3" />
                {t("flash.cloze")}
              </div>
            </div>
            {/* Content well: the card's own scroll surface. Short content is
                centred by `m-auto`; tall content scrolls from the very top. */}
            <div className="flex-1 min-h-0 flex flex-col overflow-y-auto overscroll-contain osler-scroll">
              <div className="m-auto w-full flex flex-col items-center px-4 sm:px-8 py-6">
              {renderImages(frontImages, packPath)}
              {/* Keyed by reveal state so the deletion morphs with a gentle
                  lift each flip; the swap itself is instant (no exit wait),
                  only the entrance animates. Transform-only: no reflow. */}
              <Motion.div
                key={isFlipped ? "revealed" : "hidden"}
                initial={{ opacity: 0, y: 8, scale: 0.99 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                transition={MOTION_TRANSITION.fast}
                className="w-full max-w-3xl osler-prose osler-card-prose"
                style={cardType}
                dir={contentDir}
                lang={contentLang}
                dangerouslySetInnerHTML={{ __html: html }}
              />
              {isFlipped && (card.extra || backImages.length > 0) && (
                <Motion.div
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ ...MOTION_TRANSITION.base, delay: 0.1 }}
                  className="mt-5 pt-4 border-t border-border w-full max-w-3xl"
                >
                  {card.extra && (
                    <div
                      className="osler-prose osler-card-prose text-muted-foreground"
                      style={cardType}
                      dir={contentDir}
                      lang={contentLang}
                      dangerouslySetInnerHTML={{ __html: renderCardMarkdown(card.extra, packPath) }}
                    />
                  )}
                  {renderImages(backImages, packPath)}
                </Motion.div>
              )}
              </div>
            </div>
          </div>
        </div>
      );
    }

    // ── Basic card ──────────────────────────────────────────────────
    // Reveal choreography (still a shrink-to-reveal, no 3D): the question
    // content dissolves first so text never visibly squash-stretches, the
    // empty cover then collapses upward, and the answer rises in staggered
    // underneath. All transform/opacity-only — the card box never reflows.
    return (
      <div className="relative w-full h-full overflow-hidden rounded-xl border border-border shadow-e3" style={cardTypeVars}>
        {/* Back layer — full-card answer with a small question echo at top. */}
        <div className="absolute inset-0 flex flex-col bg-card rounded-xl">
          <div className="shrink-0 px-4 sm:px-6 pt-4 sm:pt-5 pb-2 border-b border-border">
            <div className="text-2xs uppercase tracking-wider text-muted-foreground mb-1 flex items-center gap-1.5">
              <Lightbulb className="size-3" />
              {t("flash.question")}
            </div>
            <div
              className="text-xs sm:text-sm leading-snug max-w-3xl osler-prose text-muted-foreground line-clamp-3"
              dir={dirForContent(cardLangById.get(card.id))}
              lang={cardLangById.get(card.id) ?? undefined}
              dangerouslySetInnerHTML={{ __html: renderCardMarkdown(card.front ?? "", packPath) }}
            />
          </div>
          <Motion.div
            className="flex-1 min-h-0 flex flex-col overflow-y-auto overscroll-contain osler-scroll bg-[color-mix(in_oklch,var(--primary)_4%,var(--card))] rounded-b-xl"
            aria-hidden={!isFlipped}
            // The answer layer is mounted (it slides up from underneath) but a
            // hidden answer must not be reachable by keyboard or a screen
            // reader — 35% opacity is not invisible to assistive tech.
            inert={!isFlipped}
            animate={{
              opacity: isFlipped ? 1 : 0.35,
              y: isFlipped ? 0 : 10,
              scale: isFlipped ? 1 : 0.98,
            }}
            transition={
              isFlipped
                ? { ...MOTION_TRANSITION.base, delay: 0.16 }
                : MOTION_TRANSITION.fast
            }
          >
            <div className="m-auto w-full flex flex-col items-center px-4 sm:px-6 py-5">
            <div className="text-2xs uppercase tracking-wider text-muted-foreground mb-2 flex items-center gap-1.5">
              <Sparkles className="size-3" />
              {t("flash.answer")}
            </div>
            <Motion.div
              className="w-full max-w-3xl osler-prose osler-card-prose"
              style={cardType}
              dir={dirForContent(cardLangById.get(card.id))}
              lang={cardLangById.get(card.id) ?? undefined}
              dangerouslySetInnerHTML={{ __html: renderCardMarkdown(card.back ?? "", packPath) }}
              animate={{ opacity: isFlipped ? 1 : 0, y: isFlipped ? 0 : 6 }}
              transition={
                isFlipped
                  ? { ...MOTION_TRANSITION.base, delay: 0.22 }
                  : MOTION_TRANSITION.fast
              }
            />
            {renderImages(backImages, packPath)}
            </div>
          </Motion.div>
        </div>
        {/* Front cover — content dissolves, then the empty shell collapses
            upward to reveal the answer rising underneath. */}
        <Motion.div
          className="absolute inset-0 flex flex-col overflow-y-auto overscroll-contain osler-scroll bg-card rounded-xl"
          style={{ originY: 0, pointerEvents: isFlipped ? "none" : "auto" }}
          aria-hidden={isFlipped}
          // Collapsed to scaleY 0 rather than unmounted (so the flip can animate
          // both ways); its links must not stay in the tab order afterwards.
          inert={isFlipped}
          animate={{
            scaleY: isFlipped ? 0 : 1,
            opacity: isFlipped ? 0 : 1,
          }}
          transition={
            isFlipped
              ? { ...MOTION_TRANSITION.slow, delay: 0.08 }
              : MOTION_TRANSITION.slow
          }
        >
          <Motion.div
            className="m-auto flex w-full flex-col items-center px-6 sm:px-10 py-8"
            animate={{ opacity: isFlipped ? 0 : 1, y: isFlipped ? -10 : 0 }}
            transition={
              isFlipped
                ? MOTION_TRANSITION.fast
                : { ...MOTION_TRANSITION.base, delay: 0.15 }
            }
          >
            <div className="text-2xs uppercase tracking-wider text-muted-foreground mb-4 flex items-center gap-1.5">
              <Lightbulb className="size-3" />
              {t("flash.question")}
            </div>
            {renderImages(frontImages, packPath)}
            <div
              className="w-full max-w-3xl osler-prose osler-card-prose"
              style={cardType}
              dir={dirForContent(cardLangById.get(card.id))}
              lang={cardLangById.get(card.id) ?? undefined}
              dangerouslySetInnerHTML={{ __html: renderCardMarkdown(card.front ?? "", packPath) }}
            />
          </Motion.div>
        </Motion.div>
      </div>
    );
  };

  function backToDecks() {
    haptic("selection");
    setMode("decks");
    setStudyNodeUid(null);
    setFolderUidPath([]);
    setCardIndex(0);
    setFlipped(false);
    setIsFlipping(false);
    setActiveSession(null);
    setSessionResults([]);
    setUndoEntry(null);
  }

  // Closing a session returns to the folder it started from (the drill
  // path is preserved) — only the session state is cleared.
  function closeStudy() {
    haptic("selection");
    setMode("decks");
    setStudyNodeUid(null);
    setCardIndex(0);
    setFlipped(false);
    setIsFlipping(false);
    setActiveSession(null);
    setSessionResults([]);
    setUndoEntry(null);
  }

  /** Open the plugin Anki exporter for a folder/deck. .apkg needs no
   *  AnkiConnect connection or prior Settings visit; the legacy TSV dialog
   *  stays only for instances where plugins/Anki export are disabled. */
  async function openPluginAnkiExport(node: ContentTreeNode) {
    const refs: AnkiRef[] = [];
    const seen = new Set<string>();
    for (const leafUid of collectLeafUids(node)) {
      try {
        const content = await loadContentByUid(leafUid, "flashcard");
        if (content.type !== "flashcard") continue;
        for (const card of (content as FlashcardContent).cards) {
          const key = `${leafUid}:${card.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          refs.push({ kind: "flashcard", uid: leafUid, id: card.id });
        }
      } catch { /* missing leaf: server preview reports exclusions */ }
    }
    if (refs.length === 0) { toast({ title: t("flash.anki.empty") }); return; }
    setPluginAnkiRefs(refs.slice(0, 500));
    setPluginExportOpen(true);
  }

  /** Export a folder (or leaf deck) to Anki TSV — branches aggregate. */
  async function exportToAnki(node: ContentTreeNode) {
    await ensureLoaded(node);
    haptic("selection");
    const cards = mergeCards(collectLeafUids(node));
    // Empty folders export nothing — say so instead of downloading a
    // header-only file behind a success toast.
    if (cards.length === 0) {
      haptic("warning");
      toast({ title: t("flash.anki.empty") });
      return;
    }
    haptic("success");
    const title = node.title;
    const deckName = title.replace(/::/g, "-").trim() || "Osler";
    // Strip characters that break downloads on Windows/macOS (`/` `:` `?`
    // …) plus trailing dots/spaces, which Windows silently mangles.
    const slug = title.replace(/\s+/g, "-").toLowerCase().replace(/[<>:"/\\|?*\u0000-\u001F]+/g, "").replace(/[. ]+$/g, "") || "deck";

    // Anki imports one note type per file, so basic and cloze rows are kept
    // in separate buckets and written to separate files when both exist.
    const basicRows: string[] = [];
    const clozeRows: string[] = [];

    for (const card of cards) {
      const packPath = cardOriginById.path.get(card.id) ?? "";
      const sdId = card.subdeckId ?? "";
      const tagPrefix = sdId
        ? `${title.replace(/\s+/g, "::")}::${sdId.replace(/\s+/g, "::")}`
        : title.replace(/\s+/g, "::");
      const tags = [tagPrefix, ...(card.tags ?? [])]
        .map((tg) => tg.replace(/\s+/g, "-"))
        .join(" ");

      const isCloze = isClozeCard(card);

      if (isCloze && card.text) {
        // Cloze note type: Text + Extra fields. Braces are preserved so Anki
        // generates the deletions; markdown/images are converted to HTML.
        let textHtml = clozeToAnkiHtml(card.text, packPath);
        textHtml = appendImagesHtml(textHtml, asImageList(card.image), packPath);
        let extraHtml = markdownToAnkiHtml(card.extra ?? "", packPath);
        extraHtml = appendImagesHtml(extraHtml, asImageList(card.backImage), packPath);
        clozeRows.push(`${ankiField(textHtml)}\t${ankiField(extraHtml)}\t${tags}`);
      } else {
        // Basic note type: Front + Back fields.
        let frontHtml = markdownToAnkiHtml(card.front ?? "", packPath);
        frontHtml = appendImagesHtml(frontHtml, asImageList(card.image), packPath);
        let backHtml = markdownToAnkiHtml(card.back ?? "", packPath);
        backHtml = appendImagesHtml(backHtml, asImageList(card.backImage), packPath);
        basicRows.push(`${ankiField(frontHtml)}\t${ankiField(backHtml)}\t${tags}`);
      }
    }

    // Anki import header directives — tell Anki the columns are tab-separated,
    // fields contain HTML, which column holds tags, the note type, and the
    // target deck, so the user doesn't have to configure the import dialog.
    const header = (notetype: string, columns: string) =>
      [
        "#separator:tab",
        "#html:true",
        `#notetype:${notetype}`,
        `#deck:${deckName}`,
        "#tags column:3",
        `#columns:${columns}`,
      ].join("\n") + "\n";

    if (basicRows.length > 0) {
      downloadTextFile(
        `${slug}-anki-basic.txt`,
        header("Basic", "Front\tBack\tTags") + basicRows.join("\n"),
        "text/plain;charset=utf-8",
      );
    }
    if (clozeRows.length > 0) {
      downloadTextFile(
        `${slug}-anki-cloze.txt`,
        header("Cloze", "Text\tExtra\tTags") + clozeRows.join("\n"),
        "text/plain;charset=utf-8",
      );
    }
    toast({ title: t("flash.anki.exported"), description: t("flash.anki.textOnly") });
  }

  /** Run the pending Anki export from the confirm dialog, with a spinner on
   *  the Export button while card bodies load and files generate. */
  async function confirmAnkiExport() {
    const node = ankiNode;
    if (!node || ankiExporting) return;
    setAnkiExporting(true);
    try {
      await exportToAnki(node);
    } finally {
      setAnkiExporting(false);
      setAnkiNode(null);
    }
  }

  const doneCount = sessionResults.length;
  const totalCount = sessionCards.length;
  const correctCount = sessionResults.filter(
    (r) => r.rating === "good" || r.rating === "easy",
  ).length;
  const accuracy = doneCount > 0 ? Math.round((correctCount / doneCount) * 100) : 0;

  /**
   * renderDecksView — the top-level decks grid. Extracted as a closure so
   * the same JSX can be used both as the default view (when `mode ===
   * "decks"`) and as the `home` layer underneath the subdecks subpage in
   * NavigationStack. Reading component state directly avoids prop drilling.
   */
  const renderDecksView = () => {
    // Cold load: paint a structural skeleton that mirrors the hub layout
    // (header + 4 stat tiles + mastery card + deck grid) instead of the
    // centered ComingSoonState — the empty→hub swap was a full-page layout
    // shift (measured 0.235 CLS on /flashcards).
    if (loading && tree.length === 0) {
      return <HubSkeleton statCount={4} cardCount={6} />;
    }
    // A failed manifest is not an empty category — say so instead of
    // rendering the "no decks yet" state a blank hub used to masquerade as.
    if (loadError && tree.length === 0) {
      return (
        <div className="osler-page">
          <div className="osler-page__inner">
            <ContentUnavailableState
              onRetry={() => {
                haptic("light");
                window.dispatchEvent(new CustomEvent("osler-content-invalidated"));
              }}
            />
          </div>
        </div>
      );
    }
    return (
    <div className="osler-page">
      <div className="osler-page__inner">
        {/* Header */}
        <div className="osler-page-header">
          <div className="flex items-center gap-2 text-xs text-muted-foreground mb-1">
            <Layers className="size-3.5" />
            <span>{t("engine.flashcard")}</span>
          </div>
          <h1 className="osler-page-header__title">
            {t("flash.home.title")}
          </h1>
          <p className="osler-page-header__subtitle">
            {t("flash.home.subtitle")}
          </p>
        </div>

        {stale ? (
          <StaleTreeBanner
            testId="flashcards-stale-banner"
            className="mb-4"
            retrying={retryingStale}
            onRetry={retryStale}
          />
        ) : null}

        {/* ── Library: every metric, in one place ──────────────────────────
            This was two surfaces — a 4-up stat grid and the card below it —
            reporting new / learning / mature TWICE, so the same three numbers
            were on screen at once and either copy could disagree with the
            other. One card now, and every number has exactly one home. */}
        <ChartCard
          className="mb-4"
          titleAs="h2"
          data-walkthrough="flash-stats"
          title={
            <span className="flex items-center gap-1.5">
              <Target className="size-3.5" />
              {t("flash.home.progress")}
            </span>
          }
          actions={
            <span className="text-sm font-bold tabular-nums text-muted-foreground">
              {t("flash.home.cards", { n: String(stats.total) })}
            </span>
          }
        >
          {stats.total === 0 ? (
            <p className="py-4 text-center text-xs text-muted-foreground">
              {t("flash.home.noCardsYet")}
            </p>
          ) : (
            <>
              {/* Due leads and takes the space: it is the only number here a
                  student can act on. It is a cross-cutting slice (any card
                  past its date, new ones included) rather than the sum of the
                  three states below, which is why it is labelled on its own
                  and never as a share of the total. */}
              <div className="flex items-center gap-3 pb-4">
                <span className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-warning-soft border border-warning/30">
                  <Clock className="size-5 text-warning" />
                </span>
                <div className="min-w-0">
                  <div className="text-2xl font-bold tabular-nums leading-none">
                    {stats.due}
                  </div>
                  <div className="mt-1 text-2xs font-medium uppercase tracking-wider text-muted-foreground">
                    {t("flash.home.dueNow")}
                  </div>
                </div>
              </div>

              {/* A single percentage hid the difference between "not due" and
                  "learned", so this is a stacked bar: each segment is a real
                  card state, the segments together are the whole library, and
                  the legend carries the numbers. */}
              <div
                className="flex h-2.5 w-full overflow-hidden rounded-full bg-muted/40"
                role="img"
                aria-label={t("flash.home.progressAlt", {
                  new: stats.new,
                  learning: stats.learning,
                  mature: stats.mature,
                })}
              >
                {progressSegments.map(({ key, count, className }) =>
                  count > 0 ? (
                    <div
                      key={key}
                      className={cn("h-full first:rounded-s-full last:rounded-e-full", className)}
                      style={{ width: `${(count / stats.total) * 100}%` }}
                    />
                  ) : null,
                )}
              </div>
              <dl className="mt-2.5 grid grid-cols-3 gap-2">
                {progressSegments.map(({ key, labelKey, count, className }) => (
                  <div key={key} className="rounded-lg bg-muted/40 px-2 py-2 text-center">
                    <dt className="flex items-center justify-center gap-1.5 text-2xs font-medium text-muted-foreground">
                      <span className={cn("size-2 rounded-full", className)} aria-hidden />
                      {t(labelKey)}
                    </dt>
                    <dd className="mt-0.5 text-sm font-bold tabular-nums">{count}</dd>
                  </div>
                ))}
              </dl>
            </>
          )}

          {/* Lifetime figures, in a footer so the card states above keep the
              card's attention. Accuracy is LIFETIME, and says so — the records
              keep cumulative counters, not a per-review log, so a
              recent-window number is not available without a schema change. */}
          <div className="mt-3 grid grid-cols-2 gap-2 border-t border-border pt-3">
            <div className="rounded-lg bg-muted/40 px-2 py-2 text-center">
              <div className="flex items-center justify-center gap-1 text-sm font-bold tabular-nums">
                <TrendingUp className="size-3.5 text-success" />
                {stats.accuracy !== null ? formatPercent(lang, stats.accuracy) : "—"}
              </div>
              <div className="text-2xs text-muted-foreground">{t("flash.home.accuracy")}</div>
            </div>
            <div className="rounded-lg bg-muted/40 px-2 py-2 text-center">
              <div className="flex items-center justify-center gap-1 text-sm font-bold tabular-nums">
                <CalendarCheck className="size-3.5 text-info" />
                {stats.reviewsToday}
              </div>
              <div className="text-2xs text-muted-foreground">{t("flash.home.reviewsToday")}</div>
            </div>
          </div>
          {/* Reserve one line so hydrating basic/cloze counts post-paint
              never pushes the deck grid down (CLS). */}
          <p className={cn(
            "mt-2 text-2xs text-center min-h-4",
            stats.basic > 0 || stats.cloze > 0 ? "text-muted-foreground" : "invisible",
          )} aria-hidden={stats.basic === 0 && stats.cloze === 0}>
            {stats.basic > 0 || stats.cloze > 0
              ? t("flash.home.basicCloze", { basic: stats.basic, cloze: stats.cloze })
              : " "}
          </p>
        </ChartCard>

        {/* Deck grid */}
        {tree.length === 0 ? (
          <ComingSoonState icon={Layers} />
        ) : filteredTree.length === 0 ? (
          <EmptyState
            icon={Layers}
            title={t("flash.home.empty")}
            description={t("flash.home.emptyDesc")}
          />
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4" data-walkthrough="flash-decks">
            {filteredTree.map((node, idx) => {
              const isBranch = node.items.length > 0;
              // Counts from the manifest (no card allocation) and the batched
              // due map (one cache pass for the whole tree, not one per deck).
              const totalCards = nodeCardCount(node);
              const dueCount = dueByUid.get(node.uid) ?? 0;
              const pct = totalCards > 0
                ? Math.round(((totalCards - dueCount) / totalCards) * 100)
                : 0;
              // Per-pack content URLs for the offline download button —
              // branch nodes include all leaf descendant files.
              // Computed inline (cheap) to avoid hook-in-loop violations.
              const packUrls = collectPackUrls(node);
              return (
                <div
                  key={node.uid}
                  role="button"
                  tabIndex={0}
                  onClick={() => {
                    if (isBranch) {
                      pushFolder(node);
                    } else {
                      void openSessionDialog(node);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      if (isBranch) pushFolder(node);
                      else void openSessionDialog(node);
                    }
                  }}
                  {...(isBranch ? {} : ctxLinkAttrs(routeFor("flashcards", { uid: node.uid }), node.title))}
                  // Chrome follows the UI direction (see qbank PackCard);
                  // title/description carry the deck language below.
                  className="osler-fade-in text-start bg-card border border-border rounded-xl p-5 hover:border-primary/40 hover:shadow-e2 hover:bg-primary/[0.02] transition-colors group cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                  style={{ animationDelay: `${Math.min(idx, 10) * 0.04}s` }}
                >
                  <div className="flex items-center gap-3 mb-3">
                    <div
                      className="size-11 rounded-xl flex items-center justify-center shrink-0"
                      style={{
                        backgroundColor: `color-mix(in oklch, ${FLASHCARD_COLOR} 15%, transparent)`,
                        color: FLASHCARD_COLOR,
                      }}
                    >
                      {isBranch ? (
                        <Folder className="size-5" />
                      ) : (
                        <Layers className="size-5" />
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <h2 dir="auto" lang={node.lang ?? undefined} className={cn("font-semibold truncate text-start", node.lang === "ar" && "osler-ar-text")}>{node.title}</h2>
                      <p className="text-xs text-muted-foreground">
                        {isBranch
                          ? node.items.length === 1 ? t("flash.home.oneSubdeck") : t("flash.home.subdecks", { n: node.items.length })
                          : totalCards === 1 ? t("flash.home.oneCard") : t("flash.home.cards", { n: totalCards })}
                      </p>
                    </div>
                    <ContentCacheButton packId={node.uid} urls={packUrls} />
                    <ChevronRight className="size-4 text-muted-foreground/40 group-hover:text-muted-foreground transition-colors ms-auto shrink-0 rtl-flip-x" />
                  </div>
                  {node.description && (
                    <p dir="auto" lang={node.lang ?? undefined} className={cn("text-xs text-muted-foreground/70 line-clamp-2 mb-3 text-start", node.lang === "ar" && "osler-ar-text")}>
                      {node.description}
                    </p>
                  )}
                  <div className="flex items-center gap-3 text-xs">
                    <span className="text-success font-medium tabular-nums">
                      {t("flash.dueCount", { count: dueCount })}
                    </span>
                    <span className="text-muted-foreground">
                      {t("flash.totalCount", { count: totalCards })}
                    </span>
                  </div>
                  <div className="mt-2 h-1.5 rounded-full bg-muted/40 overflow-hidden">
                    <div
                      className="h-full rounded-full transition-[border-color,box-shadow,background-color,transform,width] duration-200"
                      style={{
                        width: `${pct}%`,
                        backgroundColor: FLASHCARD_COLOR,
                      }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {/* Next action: the due queue, last, under the deck grid — the flashcard
            counterpart of the QBank resume strip. Hidden when nothing is
            due; the library card below still reports the zero. */}
        {stats.due > 0 && (
          <NextActionStrip
            className="mt-4"
            icon={Clock}
            eyebrow={t("common.nextAction")}
            title={stats.due === 1
              ? t("flash.home.dueTitleOne")
              : t("flash.home.dueTitle", { n: stats.due })}
            description={[
              stats.overdue === 1
                ? t("flash.home.overdueCountOne")
                : stats.overdue > 1 ? t("flash.home.overdueCount", { n: stats.overdue }) : null,
              stats.dueToday === 1
                ? t("flash.home.dueTodayCountOne")
                : stats.dueToday > 1 ? t("flash.home.dueTodayCount", { n: stats.dueToday }) : null,
              stats.dueNew === 1
                ? t("flash.home.newCountOne")
                : stats.dueNew > 1 ? t("flash.home.newCount", { n: stats.dueNew }) : null,
            ].filter(Boolean).join(" · ")}
            actionLabel={t("flash.home.reviewDue")}
            actionAriaLabel={Math.min(stats.due, DECK_CAP_CHOICES[0]) === 1
              ? t("flash.home.reviewDueAriaOne")
              : t("flash.home.reviewDueAria", {
                  n: Math.min(stats.due, DECK_CAP_CHOICES[0]),
                })}
            onAction={startDueReview}
          />
        )}

      </div>
    </div>
    );
  };

  /* ── Complete view ──────────────────────────────────────────────── */
  if (deepLinkError && uid) {
    return (
      <div className="osler-page">
        <div className="osler-page__inner flex items-center">
          <EmptyState
            icon={Layers}
            title={t("empty.flashcard.title")}
            description={t("empty.flashcard.description")}
            actions={
              <Button variant="outline" onClick={() => navigate("flashcards")}>
                {t("empty.flashcard.back")}
              </Button>
            }
          />
        </div>
      </div>
    );
  }

  /* ── Overlays shared by every view ─────────────────────────────────
   *
   * These are declared once and included in all three view returns rather than
   * mounted per-view: the session sheet is reachable from the decks grid, from
   * a folder page AND from the session's own restart action, and the reset
   * confirmation is reachable from the completion screen. Duplicating the
   * mounts would mean three places to forget a prop — and a restart action
   * whose sheet silently does not open is the kind of bug that looks like the
   * feature is just broken.
   */
  const sessionDialog = (
    <FlashcardSessionDialog
      open={sessionDialogOpen}
      onClose={() => setSessionDialogOpen(false)}
      title={studyNode?.title ?? t("flash.session.sheetTitle")}
      reviewIds={sessionReviewIds}
      records={deckRecords}
      buckets={deckBuckets}
      cardCount={deckCardCount}
      loading={deckWarming && sessionReviewIds.length === 0}
      onStart={startSession}
    />
  );

  // Resetting a deck's history discards real review data, so it asks first.
  const resetDialog = (
    <AlertDialog open={resetConfirmOpen} onOpenChange={setResetConfirmOpen}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("flash.deck.resetTitle")}</AlertDialogTitle>
          <AlertDialogDescription>{t("flash.deck.resetDesc")}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel onClick={() => setResetConfirmOpen(false)}>
            {t("common.cancel")}
          </AlertDialogCancel>
          <AlertDialogAction
            onClick={resetDeckProgress}
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
          >
            {t("flash.deck.resetConfirm")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );

  if (mode === "complete" && (studyNode || activeSession?.scope === "library")) {
    return (
      <div className="h-full overflow-y-auto osler-scroll">
        <div className="max-w-lg mx-auto px-4 py-16 text-center">
          <Motion.div
            initial={{ scale: 0.8, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            transition={MOTION_SPRING.soft}
            className="size-20 rounded-full bg-success/15 border-2 border-success/30 flex items-center justify-center mx-auto mb-6"
          >
            <Brain className="size-9 text-success" />
          </Motion.div>

          <h2 className="text-2xl font-bold tracking-tight mb-2">{t("flash.session.completeTitle")}</h2>
          <p className="text-sm text-muted-foreground mb-8">
            {t("flash.session.reviewedIn", { count: doneCount, deck: activeSession?.scope === "library" ? t("flash.home.allDecks") : studyTrail.map((n) => n.title).join(" :: ") || studyNode?.title || t("flash.home.allDecks") })}
          </p>

          <div className="grid grid-cols-3 gap-3 mb-8">
            <div className="bg-card border border-border rounded-xl p-4">
              <div className="text-2xl font-bold tracking-tight tabular-nums text-foreground">{doneCount}</div>
              <div className="text-2xs text-muted-foreground mt-1">{t("flash.session.reviewed")}</div>
            </div>
            <div className="bg-card border border-border rounded-xl p-4">
              <div className="text-2xl font-bold tracking-tight tabular-nums text-success">{formatPercent(lang, accuracy)}</div>
              <div className="text-2xs text-muted-foreground mt-1">{t("flash.session.accuracy")}</div>
            </div>
            <div className="bg-card border border-border rounded-xl p-4">
              <div className="text-2xl font-bold tracking-tight tabular-nums text-warning">
                {sessionResults.filter((r) => r.rating === "again").length}
              </div>
              <div className="text-2xs text-muted-foreground mt-1">{t("flash.session.rateAgain")}</div>
            </div>
          </div>

          <div className="flex flex-col gap-2">
            {/* Undo stays available on the completion screen: the rating that ended
                the session is exactly the one most worth taking back. */}
            {undoEntry && (
              <Button size="lg" variant="outline" onClick={undoLastRating} className="w-full">
                <Undo2 className="size-4" />
                {t("flash.undo")}
              </Button>
            )}
            {/* A library session has no sheet to reopen: "new session" can
                only re-run the due queue, so once it is empty the button
                would do nothing — hide it (undoing a rating can make a
                card due again, and stats refresh brings it back). */}
            {(activeSession?.scope !== "library" || stats.due > 0) && (
              <Button size="lg" onClick={restartDeck} className="w-full">
                <Play className="size-4" />
                {t("flash.session.newSession")}
              </Button>
            )}
            {/* Forgetting the deck is destructive and irreversible, so it is a
                separate, confirmed action rather than the same button. */}
            {activeSession?.scope !== "library" && (
              <Button size="lg" variant="outline" onClick={() => setResetConfirmOpen(true)} className="w-full">
                <Trash2 className="size-4" />
                {t("flash.deck.resetAction")}
              </Button>
            )}
            <Button size="lg" variant="outline" onClick={backToDecks} className="w-full">
              <Layers className="size-4" />
              {t("flash.home.allDecks")}
            </Button>
          </div>
          {sessionDialog}
          {resetDialog}
          <PluginAnkiExportDialog open={pluginExportOpen} onOpenChange={setPluginExportOpen} refs={pluginAnkiRefs} />
        </div>
      </div>
    );
  }

  /* ── Study view (full-screen) ────────────────────────────────────── */
  if (mode === "study" && (studyNode || activeSession?.scope === "library") && currentCard) {
    return (
      <div className="fixed inset-0 z-50 bg-background flex flex-col safe-pb safe-px">
        {/* Outer owns side + bottom insets only: the header grows its own
            height by the top inset, so safe-screen here would double-count
            the top and crush the bar on notched iPhones. */}
        {/* Top bar (height grows with the notch; content row stays 48px) */}
        <header className="osler-wco-bar osler-titlebar-safe-x h-[calc(3rem+var(--osler-top-inset,0px))] flex items-center px-2 sm:px-4 gap-2 shrink-0 border-b border-border bg-card/60 backdrop-blur-md osler-titlebar-pt">
          <button
            onClick={closeStudy}
            className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground active:text-foreground transition-colors osler-touch-target rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            title={t("flash.exitTooltip")}
            aria-label={t("flash.exitTooltip")}
          >
            <XIcon className="size-4" />
            <span className="hidden sm:inline">{t("flash.exit")}</span>
          </button>

          <div className="h-5 w-px bg-border/60 hidden sm:block" />

          <div className="hidden sm:flex items-center gap-2 text-xs text-muted-foreground min-w-0">
            <BookOpen className="size-3.5 shrink-0" />
            <span className="font-medium text-foreground truncate">
              {activeSession?.scope === "library" ? t("flash.home.allDecks") : studyTrail.map((n) => n.title).join(" / ") || studyNode?.title}
            </span>
          </div>

          <div className="flex-1" />

          {/* Navigation arrows + counter */}
          <div className="flex items-center gap-1.5">
            <button
              onClick={prevCard}
              disabled={cardIndex === 0}
              className={cn(
                "size-7 rounded-md flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
                cardIndex === 0
                  ? "text-muted-foreground/30 cursor-not-allowed"
                  : "text-muted-foreground hover:text-foreground hover:bg-muted/60 active:bg-muted/80",
              )}
              title={t("flash.prevCardTooltip")}
              aria-label={t("flash.prevCardTooltip")}
            >
              <ChevronLeft className="size-4 rtl-flip-x" />
            </button>
            <div className="text-xs text-muted-foreground tabular-nums min-w-[3.5rem] text-center">
              {cardIndex + 1} / {totalCount}
            </div>
            <button
              onClick={nextCard}
              disabled={cardIndex >= sessionCards.length - 1}
              className={cn(
                "size-7 rounded-md flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
                cardIndex >= sessionCards.length - 1
                  ? "text-muted-foreground/30 cursor-not-allowed"
                  : "text-muted-foreground hover:text-foreground hover:bg-muted/60 active:bg-muted/80",
              )}
              title={t("flash.nextCardTooltip")}
              aria-label={t("flash.nextCardTooltip")}
            >
              <ChevronRight className="size-4 rtl-flip-x" />
            </button>
          </div>

          <button
            onClick={restartDeck}
            className="hidden sm:flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground active:text-foreground transition-colors ms-1 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            title={t("flash.restartTooltip")}
            aria-label={t("flash.restartTooltip")}
          >
            <RotateCcw className="size-3.5" />
            <span>{t("flash.restart")}</span>
          </button>

          {/* Keep this card — opens the notes panel already holding it. */}
          <button
            onClick={sendCardToNotes}
            disabled={!currentCard}
            className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground active:text-foreground transition-colors ms-1 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 osler-touch-target disabled:opacity-40"
            title={t("flash.sendToNotes")}
            aria-label={t("flash.sendToNotes")}
          >
            <NotebookPen className="size-3.5" />
          </button>

          {/* Report + (for admins) edit the card in place. Both icon-only: the
              header row is tight on a phone and these are infrequent actions. */}
          <button
            onClick={() => { haptic("selection"); setReportOpen(true); }}
            disabled={!currentCard}
            className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground active:text-foreground transition-colors ms-1 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 osler-touch-target disabled:opacity-40"
            title={t("flash.report")}
            aria-label={t("flash.report")}
          >
            <LifeBuoy className="size-3.5" />
          </button>

          {/* Undo the last rating. A mis-tap on a four-button bar is easy — an
              "easy" mis-tap schedules the card weeks out, and without this the
              only recovery was resetting the whole deck. */}
          {undoEntry && (
            <button
              onClick={undoLastRating}
              className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground active:text-foreground transition-colors ms-1 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 osler-touch-target"
              title={t("flash.undo")}
              aria-label={t("flash.undo")}
            >
              <Undo2 className="size-3.5" />
            </button>
          )}
          {ankiExportVisible() && currentCard ? (
            <button
              onClick={() => {
                haptic("light");
                setPluginAnkiRefs([{ kind: "flashcard", uid: currentDeckUid, id: sourceCardId(currentCard.reviewId) }]);
                setPluginExportOpen(true);
              }}
              className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground active:text-foreground transition-colors ms-1 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 osler-touch-target"
              title={t("anki.export")}
              aria-label={t("anki.export")}
            >
              <Download className="size-3.5" />
            </button>
          ) : null}
          <PluginActionMenu
            surface="flashcard"
            onOpenChange={setPluginActionsOpen}
            disabled={!flipped}
            disabledTitle={t("plugins.actionsAfterReveal")}
            context={{ packUid: currentDeckUid || studyNode?.uid, cardId: currentCard.reviewId }}
          />
          {/* Card settings — typography, layout and the repeat algorithm. Icon-only
              below `sm` because the header row is tight on a phone; the label
              appears once there is room. */}
          <button
            onClick={() => { haptic("selection"); setSettingsOpen(true); }}
            className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground active:text-foreground transition-colors ms-1 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 osler-touch-target"
            title={t("flash.settings.title")}
            aria-label={t("flash.settings.title")}
          >
            <Sliders className="size-3.5" />
            <span className="hidden sm:inline">{t("flash.settings.shortLabel")}</span>
          </button>
        </header>

        {/* Progress bar */}
        <div className="shrink-0 h-1 bg-muted/40">
          <div
            className="h-full bg-primary transition-[border-color,box-shadow,background-color,transform,width] duration-200"
            style={{ width: `${totalCount > 0 ? Math.min(100, (doneCount / totalCount) * 100) : 0}%` }}
          />
        </div>

        {/* Card area — one scrolling card, full height. The rating bar below
            is IN the flex flow with a constant height (it is mounted whether
            or not it is revealed), so flipping the answer resizes nothing and
            the card never shifts. That in-flow footprint is why the page
            padding is symmetric: the bar already reserves its own space, so
            nothing has to be reserved again with an oversized bottom pad. */}
        <div className="flex-1 min-h-0 bg-card p-4 sm:p-6" data-walkthrough="flash-card">
          <div className="w-full h-full flex items-center justify-center">
            <div
              key={`${activeSession?.id ?? "session"}:${currentCard.reviewId}`}
              ref={cardSwipeRef}
              className={cn("relative w-full h-full", flashcardWidthClass(flashSettings.cardWidth))}
              onClick={handleCardTap}
              onPointerDown={handleCardPointerDown}
              onPointerMove={handleCardPointerMove}
              onPointerUp={handleCardPointerUp}
              onPointerCancel={handleCardPointerCancel}
              style={{ touchAction: flipped ? "none" : undefined }}
            >
              {renderFlashcardFace(currentCard, flipped)}
              {swipeCandidate && (
                <div className="pointer-events-none absolute inset-x-0 top-3 z-10 flex justify-center" aria-hidden="true">
                  <span className="rounded-full border border-primary/40 bg-card px-3 py-1 text-xs font-semibold shadow-e2">
                    {t(`flash.session.rate${swipeCandidate[0].toUpperCase()}${swipeCandidate.slice(1)}` as never)}
                  </span>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Rating bar — IN the flex flow, and mounted whether or not the answer is
            revealed. A constant height is the whole point: revealing the answer
            resizes nothing, so the card never shifts under the user's thumb.
            Before the first flip it reads as a hint strip that teaches the
            interaction rather than as dead space, and the buttons are disabled
            so they are neither tappable nor tabbable yet.

            No safe-area maths here: the outer container already carries
            `safe-pb` / `safe-px`, and the old overlay re-added the bottom inset
            on top of it — roughly 34px of dead space on a notched iPhone. */}
        <div aria-live="polite" className="sr-only">{swipeAnnouncement}</div>
        <div
          className="shrink-0 border-t border-border bg-card/80 px-4 pt-2.5 pb-2 backdrop-blur-md"
          data-walkthrough="flash-rate"
        >
          <div className="max-w-lg mx-auto">
            <div className="text-2xs uppercase tracking-wider text-muted-foreground text-center mb-2 h-4">
              {t(flipped ? "flash.swipe.hint" : "flash.rateHint")}
              {/* First card of the session teaches the keys, and only where
                  there is a keyboard: a phone has no Space bar. */}
              {!flipped && cardIndex === 0 && (
                <span className="hidden sm:inline"> · {t("flash.firstCardHint")}</span>
              )}
            </div>
            <Motion.div
              className={cn("grid grid-cols-4 gap-1.5", !flipped && "opacity-30")}
              animate={{ y: flipped ? 0 : 4 }}
              transition={MOTION_TRANSITION.fast}
            >
              <RateButton
                label={t("flash.session.rateAgain")}
                minutes={ratePreview.again.dueInMinutes}
                showInterval={flashSettings.showIntervals}
                disabled={!flipped}
                shortcut="1"
                rating="again"
                color="red"
                icon={X}
                onRate={rateCard}
              />
              <RateButton
                label={t("flash.session.rateHard")}
                minutes={ratePreview.hard.dueInMinutes}
                showInterval={flashSettings.showIntervals}
                disabled={!flipped}
                shortcut="2"
                rating="hard"
                color="orange"
                icon={RotateCcw}
                onRate={rateCard}
              />
              <RateButton
                label={t("flash.session.rateGood")}
                minutes={ratePreview.good.dueInMinutes}
                showInterval={flashSettings.showIntervals}
                disabled={!flipped}
                shortcut="3"
                rating="good"
                color="emerald"
                icon={Check}
                onRate={rateCard}
              />
              <RateButton
                label={t("flash.session.rateEasy")}
                minutes={ratePreview.easy.dueInMinutes}
                showInterval={flashSettings.showIntervals}
                disabled={!flipped}
                shortcut="4"
                rating="easy"
                color="blue"
                icon={Zap}
                onRate={rateCard}
              />
            </Motion.div>
            {/* Only the bindings that are NOT already printed on a button —
                the rating digits live in each RateButton's own kbd chip, and
                duplicating them here cost four labels and a line of height. */}
            {flashSettings.showKeyboardHints && (
              <div className="hidden sm:flex items-center justify-center gap-3 mt-1.5 text-2xs text-muted-foreground/40">
                <span><kbd className="px-1 py-0.5 rounded-xs border border-border text-2xs">←</kbd><kbd className="px-1 py-0.5 rounded-xs border border-border text-2xs">→</kbd> {t("flash.keyboardNav")}</span>
                <span><kbd className="px-1 py-0.5 rounded-xs border border-border text-2xs">Esc</kbd> {t("flash.exit")}</span>
              </div>
            )}
          </div>
        </div>

        <FlashcardSettingsPanel
          open={settingsOpen}
          onClose={() => setSettingsOpen(false)}
        />

        {/* The panel is scoped to this deck so the note list shows only notes
            taken from it; `boundaryOpen` keeps the lazy chunk's failure from
            painting an empty box before the first note is ever opened. */}
        <NotesPanel
          open={notesOpen}
          boundaryOpen={notesOpen}
          onClose={() => setNotesOpen(false)}
          createSignal={notesCreateSeq}
          createPrefill={cardNotePrefill}
          packUid={studyNode?.uid}
          packTitle={studyNode?.title}
        />

        {/* Mounted only while reporting so its subtree does not sit in the
            flashcards route's static chunk graph. */}
        {reportOpen && (
          <ReportTicketDialog
            open
            onOpenChange={setReportOpen}
            source="flashcard"
            context={reportContext}
          />
        )}
        {sessionDialog}
      </div>
    );
  }

  /* ── Folder pages (one NavigationStack layer per folder depth) ── */
  // Mirrors the QBank Content tab: each drilled folder renders its own keyed
  // layer (key = folder uid), so drilling deeper pushes a new slide-in layer
  // and swiping back pops exactly one level, revealing the parent folder
  // underneath. Branch rows drill deeper; leaf decks start a session.
  const renderFolderPage = (folder: ContentTreeNode, depth: number) => {
    const children = visibleChildren(folder);
    const totalCards = nodeCardCount(folder);
    const totalDue = dueByUid.get(folder.uid) ?? 0;
    const backLabel = depth > 0
      ? (pathNodes[depth - 1]?.title ?? t("flash.home.allDecks"))
      : t("flash.home.allDecks");
    const packUrls = collectPackUrls(folder);
    return (
      <div key={folder.uid} className="osler-page__inner">
        {/* Header */}
        <div className="mb-6">
          <button
            onClick={() => popFolder(depth)}
            className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors mb-3"
          >
            <ArrowLeft className="size-3.5 rtl-flip-x" />
            {backLabel}
          </button>
          <div className="flex items-center gap-2 text-xs text-muted-foreground mb-1">
            <Layers className="size-3.5" />
            <span>{ENGINE_META.flashcard.label}</span>
          </div>
          <h1 className="text-2xl md:text-3xl font-bold tracking-tight mb-1">
            {folder.title}
          </h1>
          <p className="text-sm text-muted-foreground">
            {t("flash.dueToday", { due: totalDue, total: totalCards })}
          </p>
        </div>

        {/* The folder layer covers the hub home, so the stale notice has to
            live here too — a folder opened over the local list must not read
            as fresh just because the banner stayed underneath. */}
        {stale ? (
          <StaleTreeBanner
            testId="flashcards-folder-stale-banner"
            className="mb-4"
            retrying={retryingStale}
            onRetry={retryStale}
          />
        ) : null}

        {/* Study All + Export + Offline buttons */}
        <div className="flex flex-wrap items-center gap-2 mb-3">
          <button
            onClick={() => void openSessionDialog(folder)}
            className="h-10 px-4 rounded-xl bg-primary text-primary-foreground font-medium text-sm hover:bg-primary/90 transition-colors flex items-center gap-2"
          >
            <GraduationCap className="size-4" />
            {t("flash.home.studyAll")}
          </button>
          <button
            onClick={() => {
              haptic("selection");
              void getAnkiStatus()
                .then((status) => {
                  if (status.pluginsEnabled && status.enabled) void openPluginAnkiExport(folder);
                  else setAnkiNode(folder);
                })
                .catch(() => setAnkiNode(folder));
            }}
            className="h-10 px-4 rounded-xl border border-border text-foreground font-medium text-sm hover:bg-muted/60 transition-colors flex items-center gap-2"
          >
            <Download className="size-4" />
            {t("flash.exportAnki")}
          </button>
          <ContentCacheButton packId={folder.uid} urls={packUrls} />
        </div>

        {/* Child deck grid */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {children.map((child) => {
            const isBranch = child.items.length > 0;
            const count = nodeCardCount(child);
            const dueCount = dueByUid.get(child.uid) ?? 0;
            return (
              <button
                key={child.uid}
                onClick={() => {
                  if (isBranch) {
                    pushFolder(child);
                  } else {
                    void openSessionDialog(child);
                  }
                }}
                {...(!isBranch ? ctxLinkAttrs(routeFor("flashcards", { uid: child.uid }), child.title) : {})}
                className="osler-fade-in text-start bg-card border border-border rounded-xl p-5 hover:border-primary/40 hover:shadow-e2 hover:bg-primary/[0.02] transition-colors group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
              >
                <div className="flex items-center gap-3 mb-3">
                  <div
                    className="size-11 rounded-xl flex items-center justify-center shrink-0"
                    style={{
                      backgroundColor: `color-mix(in oklch, ${FLASHCARD_COLOR} 15%, transparent)`,
                      color: FLASHCARD_COLOR,
                    }}
                  >
                    {isBranch ? <Folder className="size-5" /> : <Layers className="size-5" />}
                  </div>
                  <div className="min-w-0">
                    <h2 className="font-semibold truncate">{child.title}</h2>
                    <p className="text-xs text-muted-foreground">
                      {isBranch
                        ? child.items.length === 1 ? t("flash.home.oneSubdeck") : t("flash.home.subdecks", { n: child.items.length })
                        : count === 1 ? t("flash.home.oneCard") : t("flash.home.cards", { n: count })}
                    </p>
                  </div>
                  <ChevronRight className="size-4 text-muted-foreground/40 group-hover:text-muted-foreground transition-colors ms-auto shrink-0 rtl-flip-x" />
                </div>
                {child.description && (
                  <p className="text-xs text-muted-foreground/70 line-clamp-2 mb-3">
                    {child.description}
                  </p>
                )}
                {dueCount > 0 && (
                  <div className="flex items-center gap-1.5">
                    <span className="inline-flex items-center gap-1 text-xs font-medium text-warning bg-warning/10 px-2 py-0.5 rounded-full">
                      <Clock className="size-3" />
                      {t("flash.dueCount", { count: dueCount })}
                    </span>
                  </div>
                )}
                {dueCount === 0 && count > 0 && (
                  <span className="text-xs text-muted-foreground/50">{t("flash.allReviewed")}</span>
                )}
              </button>
            );
          })}
        </div>
      </div>
    );
  };

  /* ── Decks view (grid + folder stack) ───────────────────────────────── */
  // The home layer (decks grid) renders underneath; one pushed layer per
  // folder depth slides in on drill-down and pops on swipe-back — the same
  // iOS-style stack as Settings and the QBank Content tab.
  return (
    // WEBKIT-FLEX-HEIGHT FIX: flex sizing (not a `h-full` percentage chain)
    // down to the NavigationStack — older WebKit collapses the percentage
    // chain inside a flexed parent and the whole hub renders invisible.
    <Motion.div {...swipeDismissProps} className="flex-1 min-h-0 flex flex-col w-full">
      <NavigationStack
        className="flex-1 min-h-0"
        homeClassName=""
        subpageClassName="osler-page"
        rtl={rtl}
        home={renderDecksView()}
        subpage={pathNodes.map((folder, depth) => renderFolderPage(folder, depth))}
        onBack={() => popFolder()}
      />
      <PluginAnkiExportDialog open={pluginExportOpen} onOpenChange={setPluginExportOpen} refs={pluginAnkiRefs} />
      <AnkiExportDialog
        node={ankiNode}
        exporting={ankiExporting}
        onClose={() => setAnkiNode(null)}
        onConfirm={() => void confirmAnkiExport()}
      />
      {sessionDialog}
      {resetDialog}
    </Motion.div>
  );
}
