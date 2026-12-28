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
import type {
  AnyContent,
  FlashcardContent,
  ContentTreeNode,
  Flashcard,
  FlashcardImage,
} from "@/lib/osler/types";
import { formatDueIn, type ReviewRating } from "@/lib/osler/srs";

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
import { useI18n } from "../i18n-provider";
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



export function RateButton({
  label,
  minutes,
  showInterval,
  shortcut,
  rating,
  color,
  icon: Icon,
  disabled,
  onRate,
}: {
  label: string;
  /** Minutes until this card would come back if rated this way. */
  minutes: number;
  showInterval?: boolean;
  shortcut: string;
  rating: ReviewRating;
  color: "red" | "orange" | "emerald" | "blue";
  icon: React.ComponentType<{ className?: string }>;
  disabled?: boolean;
  onRate: (r: ReviewRating) => void;
}) {
  const { t } = useI18n();
  const due = formatDueIn(minutes);
  const colorMap = {
    red: "border-destructive/40 hover:border-destructive hover:bg-destructive/10 text-destructive",
    orange: "border-warning/40 hover:border-warning hover:bg-warning/10 text-warning",
    emerald: "border-success/40 hover:border-success hover:bg-success/10 text-success",
    blue: "border-info/40 hover:border-info hover:bg-info/10 text-info",
  };

  return (
    <Button
      type="button"
      variant="outline"
      disabled={disabled}
      aria-label={`${label} (${shortcut})`}
      onClick={() => onRate(rating)}
      className={cn(
        "h-auto w-full flex-col gap-0.5 px-1.5 py-2 rounded-xl border-2 transition-[border-color,box-shadow,background-color,transform,width]",
        colorMap[color],
      )}
    >
      <Icon className="size-4" />
      <span className="text-xs font-semibold">{label}</span>
      {/* Computed from the same scheduler that records the review, so the
          label can never promise a time the scheduler won't honour. Hidden
          lines are kept at their height (`invisible`, not removed) so turning
          the setting off never resizes the bar under the user's finger. */}
      {showInterval === false ? (
        <span className="text-2xs opacity-70 invisible" aria-hidden />
      ) : (
        <span className="text-2xs opacity-70 tabular-nums">
          {t(`flash.interval.${due.unit}`, { n: due.value })}
        </span>
      )}
      {/* Desktop only: the bar's footprint is reserved permanently now, so
          every pixel here is permanent mobile height. The same binding is
          listed in the hint strip below the grid on larger screens. */}
      <kbd className="hidden sm:inline text-2xs px-1 py-0.5 rounded-xs border border-current/20 opacity-50">
        {shortcut}
      </kbd>
    </Button>
  );
}


