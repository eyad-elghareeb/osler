import {
  GraduationCap,
  Clock,
  FileBadge,
  FileText,
  CheckCircle2,
  BarChart2,
  Sliders,
  MessageSquareWarning,
  Flag,
  Library,
  BookOpenText,
  Highlighter,
  Type,
  CloudDownload,
  Bookmark,
  BookmarkCheck,
  Plus,
  Sparkles,
  Layers,
  Play,
  Wrench,
  Sun,
  Zap,
  AlignLeft,
  ListChecks,
  Stethoscope,
  ClipboardList,
  Brain,
  LayoutDashboard,
  LayoutGrid,
  RotateCcw,
  type LucideIcon,
} from "lucide-react";
import type { StringKey } from "@/lib/osler/i18n";

export type TourId = "dashboard" | "qbank-hub" | "qbank-session" | "library" | "osce" | "flashcards";

export interface WalkthroughStep {
  id: string;
  targetSelector: string;
  titleKey: StringKey;
  subtitleKey: StringKey;
  /** Optional deeper teaching line rendered under the subtitle. */
  descriptionKey?: StringKey;
  /** Optional coach tip rendered as a highlighted callout. */
  tipKey?: StringKey;
  mainIcon: LucideIcon;
  preferredPlacement?: "top" | "bottom" | "left" | "right" | "auto";
  highlightPadding?: number;
  highlightRadius?: number;
  /** Tab id forwarded to the consumer's onAction when the step is entered
      (hub tours use it to switch tabs). */
  onEnterTab?: string;
  /** Action key forwarded to the consumer's onAction when the step is
      entered — puts the UI in the state the step teaches (open/close a
      dialog or panel) so Next-button users get the same tour as clickers. */
  onEnterAction?: string;
  /** Auto-advance past this step when its target isn't on screen (conditional
      dialog sections, platform-only toggles). Re-checked at two beats so tab
      switches, navigation and content fetches get a chance to mount it. */
  skipIfMissing?: boolean;
  /** Custom auto-advance beats (ms) for skipIfMissing steps whose target may
      legitimately take seconds to mount (content fetches). Defaults: fast
      beats for plain conditional steps, patient beats for action steps. */
  skipBeats?: [number, number];
  /** Step teaches desktop-only chrome (e.g. the sidebar tab strip) — filtered
      out of tours on phone viewports so it never flashes a targetless card. */
  desktopOnly?: boolean;
}

/** Card eyebrow label per tour. */
export const TOUR_META: Record<TourId, { badgeKey: StringKey }> = {
  dashboard: { badgeKey: "walkthrough.dashboard.badge" },
  "qbank-hub": { badgeKey: "walkthrough.qbankHub.badge" },
  "qbank-session": { badgeKey: "walkthrough.qbank.badge" },
  library: { badgeKey: "walkthrough.library.badge" },
  osce: { badgeKey: "walkthrough.osce.badge" },
  flashcards: { badgeKey: "walkthrough.flashcards.badge" },
};

export const DASHBOARD_STEPS: WalkthroughStep[] = [
  {
    id: "dash-header",
    targetSelector: "[data-walkthrough='dash-header']",
    titleKey: "walkthrough.dashboard.step1.title",
    subtitleKey: "walkthrough.dashboard.step1.subtitle",
    mainIcon: LayoutDashboard,
    preferredPlacement: "bottom",
    highlightPadding: 8,
    highlightRadius: 14,
  },
  {
    id: "dash-continue",
    targetSelector: "[data-walkthrough='dash-continue']",
    titleKey: "walkthrough.dashboard.step2.title",
    subtitleKey: "walkthrough.dashboard.step2.subtitle",
    descriptionKey: "walkthrough.dashboard.step2.desc",
    mainIcon: RotateCcw,
    preferredPlacement: "bottom",
    highlightPadding: 8,
    highlightRadius: 16,
    // Fresh accounts have no in-progress session or studied pack, so the
    // hero card doesn't mount — skip ahead instead of hanging.
    skipIfMissing: true,
  },
  {
    id: "dash-stats",
    targetSelector: "[data-walkthrough='dash-stats']",
    titleKey: "walkthrough.dashboard.step3.title",
    subtitleKey: "walkthrough.dashboard.step3.subtitle",
    descriptionKey: "walkthrough.dashboard.step3.desc",
    mainIcon: BarChart2,
    preferredPlacement: "bottom",
    highlightPadding: 8,
    highlightRadius: 14,
  },
  {
    id: "dash-quick",
    targetSelector: "[data-walkthrough='dash-quickActions']",
    titleKey: "walkthrough.dashboard.step4.title",
    subtitleKey: "walkthrough.dashboard.step4.subtitle",
    descriptionKey: "walkthrough.dashboard.step4.desc",
    tipKey: "walkthrough.dashboard.step4.tip",
    mainIcon: LayoutGrid,
    preferredPlacement: "top",
    highlightPadding: 8,
    highlightRadius: 16,
  },
  {
    id: "dash-to-qbank",
    targetSelector: "[data-walkthrough='dash-qa-qbank']",
    titleKey: "walkthrough.dashboard.step5.title",
    subtitleKey: "walkthrough.dashboard.step5.subtitle",
    descriptionKey: "walkthrough.dashboard.step5.desc",
    tipKey: "walkthrough.dashboard.step5.tip",
    mainIcon: GraduationCap,
    preferredPlacement: "top",
    highlightPadding: 8,
    highlightRadius: 14,
  },
];

export const QBANK_HUB_STEPS: WalkthroughStep[] = [
  {
    id: "qbank-hub-create-tab",
    targetSelector: "[data-walkthrough='qbank-create-tab-btn']",
    titleKey: "walkthrough.qbankHub.step1.title",
    subtitleKey: "walkthrough.qbankHub.step1.subtitle",
    mainIcon: Plus,
    preferredPlacement: "bottom",
    highlightPadding: 6,
    highlightRadius: 10,
    onEnterTab: "create",
  },
  {
    id: "qbank-hub-create-mode",
    targetSelector: "[data-walkthrough='qbank-create-mode']",
    titleKey: "walkthrough.qbankHub.step2.title",
    subtitleKey: "walkthrough.qbankHub.step2.subtitle",
    descriptionKey: "walkthrough.qbankHub.step2.desc",
    tipKey: "walkthrough.qbankHub.step2.tip",
    mainIcon: Sparkles,
    preferredPlacement: "bottom",
    highlightPadding: 8,
    highlightRadius: 14,
    skipIfMissing: true,
  },
  {
    id: "qbank-hub-create-start",
    targetSelector: "[data-walkthrough='qbank-create-start']",
    titleKey: "walkthrough.qbankHub.step3.title",
    subtitleKey: "walkthrough.qbankHub.step3.subtitle",
    descriptionKey: "walkthrough.qbankHub.step3.desc",
    mainIcon: Play,
    preferredPlacement: "top",
    highlightPadding: 8,
    highlightRadius: 14,
    skipIfMissing: true,
  },
  {
    id: "qbank-hub-tracker-tab",
    targetSelector: "[data-walkthrough='qbank-tracker-tab-btn']",
    titleKey: "walkthrough.qbankHub.step4.title",
    subtitleKey: "walkthrough.qbankHub.step4.subtitle",
    mainIcon: BarChart2,
    preferredPlacement: "bottom",
    highlightPadding: 6,
    highlightRadius: 10,
    onEnterTab: "tracker",
  },
  {
    // Exams step: only mounts when the exam plugin is enabled — otherwise the
    // skipIfMissing beats auto-advance. No onEnterAction-guarded beats needed:
    // the nav button exists whenever the plugin is on (it's outside the pane).
    id: "qbank-hub-exams-tab",
    targetSelector: "[data-walkthrough='qbank-exams-tab-btn']",
    titleKey: "walkthrough.qbankHub.stepExams.title",
    subtitleKey: "walkthrough.qbankHub.stepExams.subtitle",
    descriptionKey: "walkthrough.qbankHub.stepExams.desc",
    tipKey: "walkthrough.qbankHub.stepExams.tip",
    mainIcon: FileBadge,
    preferredPlacement: "bottom",
    highlightPadding: 6,
    highlightRadius: 10,
    onEnterTab: "exams",
    skipIfMissing: true,
  },
  {
    id: "qbank-hub-packs",
    targetSelector: "[data-walkthrough='qbank-packs']",
    titleKey: "walkthrough.qbankHub.step5.title",
    subtitleKey: "walkthrough.qbankHub.step5.subtitle",
    descriptionKey: "walkthrough.qbankHub.step5.desc",
    tipKey: "walkthrough.qbankHub.step5.tip",
    mainIcon: GraduationCap,
    preferredPlacement: "top",
    highlightPadding: 8,
    highlightRadius: 16,
    onEnterTab: "content",
  },
  {
    id: "qbank-hub-launch-mode",
    targetSelector: "[data-walkthrough='launch-mode']",
    titleKey: "walkthrough.qbankHub.step6.title",
    subtitleKey: "walkthrough.qbankHub.step6.subtitle",
    mainIcon: Sparkles,
    preferredPlacement: "bottom",
    highlightPadding: 8,
    highlightRadius: 14,
    // Reached via Next without a pack click — open the launch dialog on the
    // first pack so the dialog section of the tour can play out.
    onEnterAction: "open-launch-dialog",
    skipIfMissing: true,
  },
  {
    id: "qbank-hub-launch-chapters",
    targetSelector: "[data-walkthrough='launch-chapters']",
    titleKey: "walkthrough.qbankHub.step7.title",
    subtitleKey: "walkthrough.qbankHub.step7.subtitle",
    descriptionKey: "walkthrough.qbankHub.step7.desc",
    mainIcon: BookmarkCheck,
    preferredPlacement: "bottom",
    highlightPadding: 8,
    highlightRadius: 14,
    skipIfMissing: true,
  },
  {
    id: "qbank-hub-launch-filters",
    targetSelector: "[data-walkthrough='launch-filters']",
    titleKey: "walkthrough.qbankHub.step8.title",
    subtitleKey: "walkthrough.qbankHub.step8.subtitle",
    descriptionKey: "walkthrough.qbankHub.step8.desc",
    mainIcon: Flag,
    preferredPlacement: "bottom",
    highlightPadding: 8,
    highlightRadius: 14,
    skipIfMissing: true,
  },
  {
    id: "qbank-hub-launch-count",
    targetSelector: "[data-walkthrough='launch-count']",
    titleKey: "walkthrough.qbankHub.step9.title",
    subtitleKey: "walkthrough.qbankHub.step9.subtitle",
    descriptionKey: "walkthrough.qbankHub.step9.desc",
    mainIcon: Layers,
    preferredPlacement: "top",
    highlightPadding: 8,
    highlightRadius: 14,
    skipIfMissing: true,
  },
  {
    id: "qbank-hub-launch-start",
    targetSelector: "[data-walkthrough='launch-start']",
    titleKey: "walkthrough.qbankHub.step10.title",
    subtitleKey: "walkthrough.qbankHub.step10.subtitle",
    descriptionKey: "walkthrough.qbankHub.step10.desc",
    tipKey: "walkthrough.qbankHub.step10.tip",
    mainIcon: Play,
    preferredPlacement: "top",
    highlightPadding: 8,
    highlightRadius: 12,
    skipIfMissing: true,
  },
];

export const QBANK_SESSION_STEPS: WalkthroughStep[] = [
  {
    id: "qbank-session-bar",
    targetSelector: "[data-walkthrough='qbank-session-bar']",
    titleKey: "walkthrough.qbank.step1.title",
    subtitleKey: "walkthrough.qbank.step1.subtitle",
    descriptionKey: "walkthrough.qbank.step1.desc",
    mainIcon: Clock,
    preferredPlacement: "bottom",
    highlightPadding: 6,
    highlightRadius: 12,
  },
  {
    id: "qbank-question-stem",
    targetSelector: "[data-walkthrough='qbank-question-stem']",
    titleKey: "walkthrough.qbank.step2.title",
    subtitleKey: "walkthrough.qbank.step2.subtitle",
    mainIcon: FileText,
    preferredPlacement: "bottom",
    highlightPadding: 8,
    highlightRadius: 14,
    skipIfMissing: true,
  },
  {
    id: "qbank-options",
    targetSelector: "[data-walkthrough='qbank-options']",
    titleKey: "walkthrough.qbank.step3.title",
    subtitleKey: "walkthrough.qbank.step3.subtitle",
    tipKey: "walkthrough.qbank.step3.tip",
    mainIcon: CheckCircle2,
    preferredPlacement: "top",
    highlightPadding: 8,
    highlightRadius: 14,
    skipIfMissing: true,
  },
  {
    id: "qbank-annotate",
    targetSelector: "[data-walkthrough='qbank-annotate']",
    titleKey: "walkthrough.qbank.step4.title",
    subtitleKey: "walkthrough.qbank.step4.subtitle",
    mainIcon: Highlighter,
    preferredPlacement: "bottom",
    highlightPadding: 6,
    highlightRadius: 10,
    skipIfMissing: true,
  },
  {
    id: "qbank-settings",
    targetSelector: "[data-walkthrough='qbank-settings']",
    titleKey: "walkthrough.qbank.step5.title",
    subtitleKey: "walkthrough.qbank.step5.subtitle",
    mainIcon: Sliders,
    preferredPlacement: "bottom",
    highlightPadding: 6,
    highlightRadius: 10,
    // Leaving the settings-button step (either direction) puts the panel
    // away so the button itself is never spotlighted underneath it.
    onEnterAction: "close-quiz-settings",
  },
  {
    id: "qbank-settings-theme",
    targetSelector: "[data-walkthrough='quiz-settings-theme']",
    titleKey: "walkthrough.qbank.step6.title",
    subtitleKey: "walkthrough.qbank.step6.subtitle",
    mainIcon: Sun,
    preferredPlacement: "left",
    highlightPadding: 8,
    highlightRadius: 14,
    onEnterAction: "open-quiz-settings",
    skipIfMissing: true,
  },
  {
    id: "qbank-settings-typography",
    targetSelector: "[data-walkthrough='quiz-settings-typography']",
    titleKey: "walkthrough.qbank.step7.title",
    subtitleKey: "walkthrough.qbank.step7.subtitle",
    descriptionKey: "walkthrough.qbank.step7.desc",
    mainIcon: Type,
    preferredPlacement: "left",
    highlightPadding: 8,
    highlightRadius: 14,
    onEnterAction: "open-quiz-settings",
    skipIfMissing: true,
  },
  {
    id: "qbank-settings-behavior",
    targetSelector: "[data-walkthrough='quiz-settings-behavior']",
    titleKey: "walkthrough.qbank.step8.title",
    subtitleKey: "walkthrough.qbank.step8.subtitle",
    descriptionKey: "walkthrough.qbank.step8.desc",
    mainIcon: Zap,
    preferredPlacement: "left",
    highlightPadding: 8,
    highlightRadius: 14,
    onEnterAction: "open-quiz-settings",
    skipIfMissing: true,
  },
  {
    id: "qbank-settings-alignment",
    targetSelector: "[data-walkthrough='quiz-settings-alignment']",
    titleKey: "walkthrough.qbank.step9.title",
    subtitleKey: "walkthrough.qbank.step9.subtitle",
    mainIcon: AlignLeft,
    preferredPlacement: "left",
    highlightPadding: 8,
    highlightRadius: 14,
    // Hidden when the explanation layout is "split" — skipped gracefully.
    skipIfMissing: true,
  },
  {
    id: "qbank-submit",
    targetSelector: "[data-walkthrough='qbank-next']",
    titleKey: "walkthrough.qbank.step10.title",
    subtitleKey: "walkthrough.qbank.step10.subtitle",
    mainIcon: CheckCircle2,
    preferredPlacement: "top",
    highlightPadding: 8,
    highlightRadius: 12,
    onEnterAction: "close-quiz-settings",
  },
  {
    id: "qbank-navigator",
    targetSelector: "[data-walkthrough='qbank-nav-strip'], [data-walkthrough='qbank-nav-mobile']",
    titleKey: "walkthrough.qbank.step11.title",
    subtitleKey: "walkthrough.qbank.step11.subtitle",
    descriptionKey: "walkthrough.qbank.step11.desc",
    mainIcon: ListChecks,
    preferredPlacement: "right",
    highlightPadding: 6,
    highlightRadius: 12,
  },
  {
    id: "qbank-flag",
    targetSelector: "[data-walkthrough='qbank-flag']",
    titleKey: "walkthrough.qbank.step12.title",
    subtitleKey: "walkthrough.qbank.step12.subtitle",
    mainIcon: Flag,
    preferredPlacement: "top",
    highlightPadding: 6,
    highlightRadius: 10,
    skipIfMissing: true,
  },
  {
    id: "qbank-reporting",
    targetSelector: "[data-walkthrough='qbank-reporting']",
    titleKey: "walkthrough.qbank.step13.title",
    subtitleKey: "walkthrough.qbank.step13.subtitle",
    mainIcon: MessageSquareWarning,
    preferredPlacement: "top",
    highlightPadding: 6,
    highlightRadius: 10,
    skipIfMissing: true,
  },
  {
    id: "qbank-clinical-tools",
    targetSelector: "[data-walkthrough='qbank-tools']",
    titleKey: "walkthrough.qbank.step14.title",
    subtitleKey: "walkthrough.qbank.step14.subtitle",
    tipKey: "walkthrough.qbank.step14.tip",
    mainIcon: Wrench,
    preferredPlacement: "top",
    highlightPadding: 6,
    highlightRadius: 12,
    skipIfMissing: true,
  },
];

export const LIBRARY_STEPS: WalkthroughStep[] = [
  {
    id: "library-knowledge",
    targetSelector: "[data-walkthrough='library-tree']",
    titleKey: "walkthrough.library.step1.title",
    subtitleKey: "walkthrough.library.step1.subtitle",
    descriptionKey: "walkthrough.library.step1.desc",
    mainIcon: Library,
    preferredPlacement: "right",
    highlightPadding: 8,
    highlightRadius: 14,
    // Missing when the tour fires over a deep-linked open article — skip
    // ahead to the reader-toolbar steps instead of hanging.
    skipIfMissing: true,
  },
  {
    id: "library-toc",
    targetSelector: "[data-walkthrough='library-tabs']",
    titleKey: "walkthrough.library.step2.title",
    subtitleKey: "walkthrough.library.step2.subtitle",
    mainIcon: BookOpenText,
    preferredPlacement: "bottom",
    highlightPadding: 6,
    highlightRadius: 10,
    skipIfMissing: true,
    desktopOnly: true,
  },
  {
    id: "library-tools",
    targetSelector: "[data-walkthrough='library-tools']",
    titleKey: "walkthrough.library.step3.title",
    subtitleKey: "walkthrough.library.step3.subtitle",
    tipKey: "walkthrough.library.step3.tip",
    mainIcon: Highlighter,
    preferredPlacement: "bottom",
    highlightPadding: 6,
    highlightRadius: 12,
    skipIfMissing: true,
    // The toolbar steps teach controls that only exist once an article is
    // open — open a sample md article so the tour has its targets (the
    // consumer ignores the action when an article is already open).
    onEnterAction: "open-sample-article",
  },
  {
    id: "library-display",
    targetSelector: "[data-walkthrough='library-display']",
    titleKey: "walkthrough.library.step4.title",
    subtitleKey: "walkthrough.library.step4.subtitle",
    descriptionKey: "walkthrough.library.step4.desc",
    mainIcon: Type,
    preferredPlacement: "bottom",
    highlightPadding: 6,
    highlightRadius: 10,
    skipIfMissing: true,
    onEnterAction: "open-sample-article",
  },
  {
    id: "library-bookmark",
    targetSelector: "[data-walkthrough='library-bookmark']",
    titleKey: "walkthrough.library.step5.title",
    subtitleKey: "walkthrough.library.step5.subtitle",
    mainIcon: Bookmark,
    preferredPlacement: "bottom",
    highlightPadding: 6,
    highlightRadius: 10,
    skipIfMissing: true,
    onEnterAction: "open-sample-article",
  },
  {
    id: "library-offline-pdf",
    targetSelector: "[data-walkthrough='library-export']",
    titleKey: "walkthrough.library.step6.title",
    subtitleKey: "walkthrough.library.step6.subtitle",
    descriptionKey: "walkthrough.library.step6.desc",
    mainIcon: CloudDownload,
    preferredPlacement: "bottom",
    highlightPadding: 6,
    highlightRadius: 10,
    skipIfMissing: true,
    onEnterAction: "open-sample-article",
  },
  {
    id: "library-reporting",
    targetSelector: "[data-walkthrough='library-reporting']",
    titleKey: "walkthrough.library.step7.title",
    subtitleKey: "walkthrough.library.step7.subtitle",
    mainIcon: MessageSquareWarning,
    preferredPlacement: "bottom",
    highlightPadding: 6,
    highlightRadius: 10,
    skipIfMissing: true,
    onEnterAction: "open-sample-article",
  },
];

export const OSCE_STEPS: WalkthroughStep[] = [
  {
    id: "osce-grid",
    targetSelector: "[data-walkthrough='osce-grid']",
    titleKey: "walkthrough.osce.step1.title",
    subtitleKey: "walkthrough.osce.step1.subtitle",
    descriptionKey: "walkthrough.osce.step1.desc",
    mainIcon: Stethoscope,
    preferredPlacement: "top",
    highlightPadding: 8,
    highlightRadius: 16,
    // Missing while the manifest tree is still loading (or when no content
    // exists) — move on instead of hanging. Patient beats: the hub grid
    // mounts only after the content manifest resolves.
    skipIfMissing: true,
    skipBeats: [4000, 10000],
  },
  {
    id: "osce-brief",
    targetSelector: "[data-walkthrough='osce-brief']",
    titleKey: "walkthrough.osce.step2.title",
    subtitleKey: "walkthrough.osce.step2.subtitle",
    descriptionKey: "walkthrough.osce.step2.desc",
    mainIcon: ClipboardList,
    preferredPlacement: "bottom",
    highlightPadding: 8,
    highlightRadius: 14,
    // Reached via Next without a pack click — open the first station so the
    // lobby section of the tour can play out (the consumer ignores the
    // action once a station is already open).
    onEnterAction: "open-sample-station",
    skipIfMissing: true,
  },
  {
    id: "osce-task",
    targetSelector: "[data-walkthrough='osce-task']",
    titleKey: "walkthrough.osce.step3.title",
    subtitleKey: "walkthrough.osce.step3.subtitle",
    mainIcon: FileText,
    preferredPlacement: "bottom",
    highlightPadding: 8,
    highlightRadius: 14,
    skipIfMissing: true,
    onEnterAction: "open-sample-station",
  },
  {
    id: "osce-stats",
    targetSelector: "[data-walkthrough='osce-stats']",
    titleKey: "walkthrough.osce.step4.title",
    subtitleKey: "walkthrough.osce.step4.subtitle",
    mainIcon: Clock,
    preferredPlacement: "top",
    highlightPadding: 8,
    highlightRadius: 14,
    skipIfMissing: true,
    onEnterAction: "open-sample-station",
  },
  {
    id: "osce-enter",
    targetSelector: "[data-walkthrough='osce-enter']",
    titleKey: "walkthrough.osce.step5.title",
    subtitleKey: "walkthrough.osce.step5.subtitle",
    descriptionKey: "walkthrough.osce.step5.desc",
    tipKey: "walkthrough.osce.step5.tip",
    mainIcon: Play,
    preferredPlacement: "top",
    highlightPadding: 8,
    highlightRadius: 12,
    skipIfMissing: true,
    onEnterAction: "open-sample-station",
  },
];

export const FLASHCARD_STEPS: WalkthroughStep[] = [
  {
    id: "flash-stats",
    targetSelector: "[data-walkthrough='flash-stats']",
    titleKey: "walkthrough.flashcards.step1.title",
    subtitleKey: "walkthrough.flashcards.step1.subtitle",
    descriptionKey: "walkthrough.flashcards.step1.desc",
    mainIcon: Brain,
    preferredPlacement: "bottom",
    highlightPadding: 8,
    highlightRadius: 14,
  },
  {
    id: "flash-decks",
    targetSelector: "[data-walkthrough='flash-decks']",
    titleKey: "walkthrough.flashcards.step2.title",
    subtitleKey: "walkthrough.flashcards.step2.subtitle",
    descriptionKey: "walkthrough.flashcards.step2.desc",
    mainIcon: Layers,
    preferredPlacement: "top",
    highlightPadding: 8,
    highlightRadius: 16,
  },
  {
    id: "flash-card",
    targetSelector: "[data-walkthrough='flash-card']",
    titleKey: "walkthrough.flashcards.step3.title",
    subtitleKey: "walkthrough.flashcards.step3.subtitle",
    mainIcon: BookOpenText,
    preferredPlacement: "top",
    highlightPadding: 8,
    highlightRadius: 16,
    // Reached via Next without a deck click — start the first deck so the
    // study section of the tour can play out.
    onEnterAction: "open-sample-deck",
    skipIfMissing: true,
  },
  {
    id: "flash-rate",
    targetSelector: "[data-walkthrough='flash-rate']",
    titleKey: "walkthrough.flashcards.step4.title",
    subtitleKey: "walkthrough.flashcards.step4.subtitle",
    descriptionKey: "walkthrough.flashcards.step4.desc",
    tipKey: "walkthrough.flashcards.step4.tip",
    mainIcon: CheckCircle2,
    preferredPlacement: "top",
    highlightPadding: 8,
    highlightRadius: 14,
    // The rating bar mounts once the card is flipped — flip it for the user.
    onEnterAction: "flip-sample-card",
    skipIfMissing: true,
  },
];

export function getTourSteps(tour: TourId, opts: { mobile?: boolean } = {}): WalkthroughStep[] {
  const byTour: Record<TourId, WalkthroughStep[]> = {
    dashboard: DASHBOARD_STEPS,
    "qbank-hub": QBANK_HUB_STEPS,
    "qbank-session": QBANK_SESSION_STEPS,
    library: LIBRARY_STEPS,
    osce: OSCE_STEPS,
    flashcards: FLASHCARD_STEPS,
  };
  const steps = byTour[tour] ?? [];
  return opts.mobile ? steps.filter((step) => !step.desktopOnly) : steps;
}


