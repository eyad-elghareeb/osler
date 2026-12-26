"use client";

import * as React from "react";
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
import { collectLeafUids, flattenAllNodes } from "@/lib/osler/content";
import type {
  AnyContent,
  FlashcardContent,
  ContentTreeNode,
  Flashcard,
  FlashcardImage,
} from "@/lib/osler/types";
import { flashcardReview } from "@/lib/osler/storage";

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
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



/** Due-card counts for every node in the given trees, computed in ONE review-
 *  cache pass. Each deck's cards are walked once against a single snapshot
 *  instead of once per rendered node, and the result re-subscribes to review
 *  writes so studying updates the grid without a content reload. Cards resolve
 *  through leafContent (populated by the content-tree warm pass); decks whose
 *  bodies haven't landed yet read 0 until they do. */
export function useDeckDueCounts(
  roots: ContentTreeNode[],
  leafContent: Map<string, AnyContent>,
  enabled = true,
): Map<string, number> {
  const [reviewTick, setReviewTick] = React.useState(0);
  const cachedRef = React.useRef<Map<string, number>>(new Map());
  React.useEffect(
    () => flashcardReview.subscribe(() => { if (enabled) setReviewTick((t) => t + 1); }),
    [enabled],
  );
  return React.useMemo(() => {
    if (!enabled) return cachedRef.current;
    // EVERY node, not just the roots and their leaves: a branch's due count is
    // the sum over its leaves, and a root whose only child is a folder (Learn's
    // `clinical-rotation/…` shape) used to be the only node missing from this
    // list while its grandchildren were present.
    const all = flattenAllNodes(roots);
    // Every leaf's review units, expanded once: a cloze card's blanks are
    // separate units, and `dueCounts` collapses them back to source cards.
    const leaves = new Map<string, string[]>();
    for (const node of all) {
      if (node.items.length > 0) continue;
      const c = leafContent.get(node.uid);
      leaves.set(
        node.uid,
        c?.type === "flashcard"
          ? expandCards((c as FlashcardContent).cards).map((u) => u.reviewId)
          : [],
      );
    }
    const perLeaf = flashcardReview.dueCounts(
      [...leaves].map(([uid, reviewIds]) => ({ uid, reviewIds })),
    );
    // Roll each leaf up into its ancestors. Counting per node (the old way)
    // looked up every cloze sibling as its own card and read a cloze deck as
    // always fully due.
    const out = new Map<string, number>();
    for (const node of all) {
      let sum = 0;
      for (const uid of collectLeafUids(node)) sum += perLeaf.get(uid) ?? 0;
      out.set(node.uid, sum);
    }
    cachedRef.current = out;
    return out;
  }, [roots, leafContent, reviewTick, enabled]);
}

/**
 * Bumps whenever any review is recorded, so scheduler reads that come from an
 * external store (the rate buttons' interval labels) refresh without
 * re-walking the whole review cache on every render.
 */
export function useReviewTick(): number {
  const [tick, setTick] = React.useState(0);
  React.useEffect(() => flashcardReview.subscribe(() => setTick((n) => n + 1)), []);
  return tick;
}
