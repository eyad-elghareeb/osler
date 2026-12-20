"use client";

import * as React from "react";
import { m as Motion, AnimatePresence, useMotionValue, useTransform, useSpring, animate } from "framer-motion";
import { ChevronLeft, ChevronRight, Flag, Check, X, Clock, Pause, Play, GraduationCap, RotateCcw, ListChecks, Timer, Sparkles, Calculator as CalcIcon, FlaskConical, BookOpen, NotebookPen, Sliders, Eye, Keyboard, Wrench, LogOut, MessageSquareWarning, PanelRightClose, PanelRightOpen } from "lucide-react";
import { ENGINE_META } from "@/lib/osler/content";
import { randomId } from "@/lib/osler/random";
import { toast } from "@/hooks/use-toast";
import type { ContentTreeNode } from "@/lib/osler/types";
import { type HighlightItem, type WrittenDraft } from "@/lib/osler/storage";
import { HIGHLIGHT_COLOR_KEYS, ERASER_TOOL } from "@/lib/osler/highlight-palette";
import { rubricText } from "@/lib/osler/qbank-pool";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { HighlighterToolbar } from "@/components/osler/highlighter-toolbar";
import { useShortcutBindings } from "@/hooks/use-shortcuts";
import { isTextInput, describeBinding } from "@/lib/osler/shortcuts";
import { useIsMobile, useIsTablet } from "@/hooks/use-mobile";
import { VerticalSnapGallery } from "@/components/osler/vertical-snap-gallery";
import { useSwipeTabs } from "@/hooks/use-swipe-tabs";
import { useQuizSettings } from "@/hooks/use-quiz-settings";
import { useProximitySidebar } from "@/hooks/use-proximity-sidebar";
import { haptic } from "@/lib/osler/native";
import { useTopSurfaceColor } from "@/lib/osler/native/top-surface";
import { MOTION_DURATION, MOTION_EASE_CSS, MOTION_SPRING, tabIndicator } from "@/lib/osler/motion";
import { gradeWithAI, createManualEvaluation, getApiKey } from "@/lib/osler/grading";
import { hasGeminiAccess } from "@/lib/osler/gemini-transport";
import { useI18n } from "@/components/osler/i18n-provider";
import { useTitlebarTheme } from "@/hooks/use-native";
import { ToolButton, SwipeableSheetContent } from "@/components/osler/ui-primitives";
import type { StringKey } from "@/lib/osler/i18n";
import { MarkdownContent } from "./markdown-content";
import { choiceLetter, matchSingleChordBinding, questionAssetBase, imageListOf, ContentImageFigure, SessionData, SessionQuestion, SessionToolRow, formatTime, formatMs, readQuestionTimeMs, multiSelectAnswer } from "./shared";
import { QuestionNavigatorSheet } from "./navigator-sheet";
import { questionIsCorrect, questionIsAnswered } from "./results-analytics";
import { QBankTimer } from "./qbank-timer";
import { ExplanationCard } from "./explanation-card";
import { ExhibitPanel } from "./exhibit-panel";
import { dirForContent } from "@/lib/osler/i18n";
import {
  TWO_COL_MIN_OPTIONS,
  TWO_COL_MIN_VIEWPORT,
  articleLeaves,
  contentIsRtl,
  findArticleFolder,
} from "@/components/osler/qbank/quiz-view/geometry";
import { hasArabic } from "@/lib/osler/text-script";
import { PeerChoicePercent } from "./peer-choice-percent";
import type { QuestionChoiceStats } from "@/lib/osler/question-stats";
import { WrittenEngineView, WrittenEvaluationPanel } from "./written-engine";
import { OsceEngineView } from "./osce-engine-view";
import { ReportTicketDialog } from "@/components/osler/report-ticket-dialog";
import { WalkthroughDialog, isWalkthroughCompleted } from "@/components/osler/walkthrough";
import { FolderTreeNav } from "@/components/osler/folder-tree-nav";








































































export function QuizView({
  session,
  activeItem: activeItemProp,
  calculatorOpen,
  labValuesOpen,
  aiAssistantOpen,
  quizSettingsOpen,
  onCloseQuizSettings,
  notesOpen,
  navOpenMobile,
  articleTree,
  onToggleCalculator,
  onToggleLabValues,
  onToggleAiAssistant,
  onToggleQuizSettings,
  onToggleNotes,
  onNewNote,
  onNavMobileChange,
  onOpenArticle,
  onSelect,
  onToggleStrikethrough,
  onSubmit,
  onWrittenDraftChange,
  onRubricToggle,
  onRate,
  onToggleFlag,
  onTogglePause,
  onPrev,
  onNext,
  onJumpTo,
  onRetry,
  onGoHome,
  onSaveAndExit,
  onFinish,
  onTimeUp,
  onExitRequest,
  peerStats,
  onHighlightAdd,
  onHighlightRemove,
  onHighlightClearAll,
  preview = false,
}: {
  session: SessionData;
  activeItem?: ContentTreeNode;
  calculatorOpen: boolean;
  labValuesOpen: boolean;
  aiAssistantOpen: boolean;
  quizSettingsOpen: boolean;
  /** Close the settings panel. Deliberately NOT the toggle: the tour teardown
   *  below means "close", and expressing a close as a toggle is what made
   *  Escape reopen the panel (see the teardown). */
  onCloseQuizSettings: () => void;
  notesOpen: boolean;
  navOpenMobile: boolean;
  articleTree: ContentTreeNode[];
  onToggleCalculator: () => void;
  onToggleLabValues: () => void;
  onToggleAiAssistant: () => void;
  onToggleQuizSettings: () => void;
  onToggleNotes: () => void;
  onNewNote: () => void;
  onNavMobileChange: (open: boolean) => void;
  onOpenArticle: (id: string) => void;
  onSelect: (idx: number) => void;
  onToggleStrikethrough: (idx: number) => void;
  onSubmit: () => void;
  onWrittenDraftChange: (qid: string, draft: WrittenDraft) => void;
  onRubricToggle: (qid: string, idx: number) => void;
  onRate: (qid: string, rating: "easy" | "hard" | "unknown") => void;
  onToggleFlag: () => void;
  onTogglePause: () => void;
  onTimeUp: () => void;
  onPrev: () => void;
  onNext: () => void;
  onJumpTo: (i: number) => void;
  onRetry: () => void;
  onGoHome: () => void;
  onSaveAndExit: () => void;
  onFinish: () => void;
  onExitRequest: () => void;
  /** Aggregated peer-choice stats keyed `${sourceUid}::${questionId}`.
   *  Optional — absent/empty renders no percentage labels. */
  peerStats?: Record<string, QuestionChoiceStats>;
  /** Session-bound highlight callbacks — all mutations go through these. */
  onHighlightAdd: (questionIdx: number, item: HighlightItem) => void;
  onHighlightRemove: (questionIdx: number, id: string) => void;
  onHighlightClearAll: () => void;
  /**
   * Admin student-preview mode. Keeps the exact student rendering but drops
   * chrome whose parent-owned panels are not mounted (calculator, notes, AI,
   * settings), suppresses the one-time session tour, report tickets and the
   * global split-ratio write, and fills its CONTAINER instead of the viewport
   * so it can live inside a dialog. Normal student sessions never set this.
   */
  preview?: boolean;
}) {
  const q = session.questions[session.current];
  const isLast = session.current >= session.questions.length - 1;
  const readonly = !!session.isReview;
  const isExamMode = session.mode === "timed" && !readonly;
  /** A scheduled exam attempt (server-graded, never revealed mid-attempt) —
   *  distinct from a plain timed quiz, which behaves like a normal session. */
  const isExamAttempt = !!session.examAttempt && !readonly;
  const submitted = readonly || (!isExamMode && session.revealed[session.current]) || false;
  const selected = multiSelectAnswer(session, session.current);
  const isMCQ = q ? q.correct >= 0 : false;
  const canSubmit = isMCQ ? selected.length >= (q?.multiple ? q.minSelect ?? 1 : 1) : true;
  const qIsWritten = q ? (q.correct == null || q.correct < 0) && (!!q.rubric?.length || !!q.modelAnswer || !!q.examWritten) : false;
  const isPausedOrLocked = session.examPaused;
  const { t, rtl } = useI18n();
  // Blend the OS-drawn overlay region carrying the window controls into
  // the exam-mode navy bar: Windows paints that strip from the meta
  // theme-color, so it must adopt this bar's tone (restores --background
  // when the session tears down).
  useTitlebarTheme("--primary");
  const hasMCQ = session.questions.some((q) => q.correct >= 0);
  const hasWritten = session.questions.some((q) => q.correct < 0 && q.rubric && q.rubric.length > 0);
  const isMixedQSession = hasMCQ && hasWritten;
  const engineLabel = isMixedQSession ? t("qbank.session.mixed") : ENGINE_META[session.engine].label;

  // P3-1/P2-4: when called from a custom session (no activeItem prop), build
  // a synthetic ContentTreeNode so the rest of QuizView (which assumes
  // activeItem is defined) keeps working. The values mirror what would have
  // been passed for the equivalent single-pack path.
  const activeItem: ContentTreeNode = activeItemProp ?? {
    uid: session.itemId,
    title: session.itemTitle,
    type: session.engine,
    path: "",
    files: [],
    items: [],
  };

  // The session chrome follows the CONTENT language, not the UI language: an
  // Arabic pack must lay out RTL even when the site itself is English (and an
  // English pack stays LTR in an Arabic UI). A declared lang wins; otherwise
  // detect Arabic glyphs in the active question so undeclared packs still flip.
  const contentRtl = React.useMemo(
    () => contentIsRtl(q, activeItem.lang, rtl),
    [q, activeItem.lang, rtl],
  );
  // Directional controls follow the content, not the UI language.
  const PrevChevron = contentRtl ? ChevronRight : ChevronLeft;
  const NextChevron = contentRtl ? ChevronLeft : ChevronRight;

  // Highlighter state — a single "tool": null = off, "eraser" = erase, or a color key
  const [tool, setTool] = React.useState<string | null>(null);
  const [color, setColor] = React.useState<string>(HIGHLIGHT_COLOR_KEYS[0]);
  const highlightMode = tool !== null && tool !== ERASER_TOOL;
  const eraserMode = tool === ERASER_TOOL;
  const highlightColor = tool !== null && tool !== ERASER_TOOL ? tool : color;
  // Live quiz settings (font, weight, line height, auto-submit, layout, alignment)
  const { settings: quizSettingsState, update: updateQuizSettings } = useQuizSettings();
  // Question navigation mode. ON (the default): the vertical snap gallery —
  // one question per page, swiped or wheeled through. OFF: one question on
  // screen and the next/previous buttons as the only way through it.
  const scrolling = quizSettingsState.scrolling ?? true;
  const [articlePickerOpen, setArticlePickerOpen] = React.useState(false);
  const [articleFolderUid, setArticleFolderUid] = React.useState<string | null>(null);
  const selectedArticleFolder = React.useMemo(() => findArticleFolder(articleTree, articleFolderUid), [articleTree, articleFolderUid]);
  const selectedArticleLeaves = React.useMemo(() => articleLeaves(selectedArticleFolder), [selectedArticleFolder]);
  const [toolsOpen, setToolsOpen] = React.useState(false);
  const [reportOpen, setReportOpen] = React.useState(false);
  const [walkthroughOpen, setWalkthroughOpen] = React.useState(false);
  // Tracks settings panels the SESSION TOUR auto-opened, so the panel is
  // put away when the tour ends (panels the user opened themselves stay).
  const tourOpenedSettingsRef = React.useRef(false);

  // Auto-open the session tour the very first time a quiz is launched
  React.useEffect(() => {
    if (preview) return; // a preview must never consume the admin's first-run tour
    if (!isWalkthroughCompleted("qbank-session")) {
      const timer = setTimeout(() => setWalkthroughOpen(true), 600);
      return () => clearTimeout(timer);
    }
  }, []); // mount-only: check the completed flag once per session mount
  // Compact layout: phones + tablet portrait — the split panes stack below
  // 1024px (see the .osler-qbank-split media query), so the sticky tab
  // switcher and mobile navigation apply there too.
  const isPhone = useIsMobile();
  const isTablet = useIsTablet();
  const isMobile = isPhone || isTablet;
  const [mobileTutorTab, setMobileTutorTab] = React.useState<"question" | "answer">("question");
  const [showShortcuts, setShowShortcuts] = React.useState(false);
  const bindings = useShortcutBindings();

  /** "Calculator (Ctrl+B)" — a disabled binding adds nothing to the label. */
  const withKey = React.useCallback(
    (label: string, actionId: string) => {
      const b = bindings[actionId] ?? "";
      return b.trim() ? `${label} (${describeBinding(b)})` : label;
    },
    [bindings],
  );

  // Auto-attached report context: pack identity, question id, a plain-text
  // stem excerpt for the summary line, and the FULL question (same shape the
  // AI assistant receives) so admins can see exactly what was wrong.
  const reportContext = React.useMemo(() => {
    if (!q) return undefined;
    return {
      packUid: q.sourceUid ?? session.itemId,
      packTitle: q.sourceTitle ?? session.itemTitle,
      qid: q.id,
      questionExcerpt: (q.stem || "").replace(/[#*`_[\]()!>]/g, " ").replace(/\s+/g, " ").trim().slice(0, 140),
      selectedAnswer: selected.length ? selected.map((n) => q.choices[n]).join(", ") : undefined,
      question: {
        stem: q.stem || "",
        choices: q.choices?.length ? q.choices : undefined,
        correct: Array.isArray(q.correct) ? q.correct[0] : q.correct,
        explanation: q.explanation || undefined,
        selected: selected[0],
        lang: session.packLang,
      },
    };
  }, [q, session.itemId, session.itemTitle, session.packLang, selected]);

  // Map settings → CSS
  const fontFamilyCss = React.useMemo(() => {
    switch (quizSettingsState.fontFamily) {
      case "serif": return "Lora, Georgia, serif";
      case "sans": return "Inter, system-ui, -apple-system, sans-serif";
      case "mono": return "ui-monospace, SFMono-Regular, Menlo, monospace";
      case "system":
      default: return "inherit";
    }
  }, [quizSettingsState.fontFamily]);

  // Stem typography. NOTE: `textAlign` is intentionally NOT set here —
  // alignment applies to the question BLOCK (the stem container and the
  // choices container), not to the inline text. The block alignment is
  // applied via `alignClass` below (margin-auto + max-width trick).
  const stemStyle = React.useMemo<React.CSSProperties>(
    () => ({
      fontFamily: fontFamilyCss,
      fontSize: `${quizSettingsState.fontSize}px`,
      fontWeight: quizSettingsState.fontWeight,
      lineHeight: quizSettingsState.lineHeight,
    }),
    [fontFamilyCss, quizSettingsState.fontSize, quizSettingsState.fontWeight, quizSettingsState.lineHeight]
  );

  const choiceStyle = React.useMemo<React.CSSProperties | undefined>(
    () => quizSettingsState.textAffectsChoices
      ? {
          fontFamily: fontFamilyCss,
          fontSize: `${quizSettingsState.fontSize}px`,
          fontWeight: quizSettingsState.fontWeight,
          lineHeight: quizSettingsState.lineHeight,
        }
      : undefined,
    [fontFamilyCss, quizSettingsState.fontSize, quizSettingsState.fontWeight, quizSettingsState.lineHeight, quizSettingsState.textAffectsChoices]
  );

  // ── Two-column choices for short ≥6-option lists ─────────────────────
  // Long option lists with short labels ("Norwegian", "Portuguese", …)
  // waste half the screen. Each question's widest option text is measured
  // against the live cell width; two columns are used only when EVERY
  // option is comfortably short — text under half the cell AND inside the
  // letter-chip chrome (padding + border + 28px chip + gap + slack).
  // Canvas measurement (same font stack as the choices) needs no DOM probe,
  // so the map covers the swipe-preview cards for free. LaTeX-bearing
  // choices always stay single column — canvas cannot measure KaTeX.
  const choicesRowRef = React.useRef<HTMLDivElement | null>(null);
  // Ties the answer-choice group to its "Select one answer" caption so the
  // group is announced with a name instead of as a bare list.
  const choicesLabelId = React.useId();
  const cellWidthRef = React.useRef(0);
  const [cellTick, setCellTick] = React.useState(0);
  const [fontsTick, setFontsTick] = React.useState(0);
  const [windowW, setWindowW] = React.useState(() => (typeof window === "undefined" ? 1200 : window.innerWidth));
  React.useEffect(() => {
    let mounted = true;
    window.addEventListener("resize", () => setWindowW(window.innerWidth));
    document.fonts?.ready.then(() => {
      if (mounted) setFontsTick(1);
    });
    return () => {
      mounted = false;
    };
  }, []);
  // The rows wrapper mounts with its ref by the time this runs: measure the
  // real cell width and re-run the memo below within the same frame (state
  // set in a layout effect flushes before the browser paints, so the two
  // columns never flash single-column).
  React.useLayoutEffect(() => {
    const w = choicesRowRef.current instanceof HTMLElement ? choicesRowRef.current.clientWidth : 0;
    if (w && w !== cellWidthRef.current) {
      cellWidthRef.current = w;
      setCellTick((t) => t + 1);
    }
  }, [session.current, session.questions]);
  const canvasFont = React.useMemo(() => {
    if (typeof document === "undefined") return "12px sans-serif";
    const affects = quizSettingsState.textAffectsChoices;
    const family = affects ? fontFamilyCss : getComputedStyle(document.body).fontFamily || "sans-serif";
    return `${affects ? quizSettingsState.fontWeight : 400} ${affects ? quizSettingsState.fontSize : 14}px ${family}`;
  }, [fontFamilyCss, quizSettingsState.textAffectsChoices, quizSettingsState.fontSize, quizSettingsState.fontWeight]);
  const twoColMap = React.useMemo<Record<number, boolean>>(() => {
    const ctx = document.createElement("canvas").getContext("2d");
    const cell = (cellWidthRef.current - 12) / 2; // gap-3
    const map: Record<number, boolean> = {};
    if (!ctx || cell <= 0) return map;
    if (windowW < TWO_COL_MIN_VIEWPORT) return map;
    ctx.font = canvasFont;
    for (let qIdx = 0; qIdx < session.questions.length; qIdx++) {
      const q = session.questions[qIdx];
      const isMcq = q.correct >= 0 || (!!session.examAttempt && q.choices.length > 0);
      if (!isMcq || q.choices.length < TWO_COL_MIN_OPTIONS) { map[qIdx] = false; continue; }
      if (q.choiceImages?.some((imgs) => imageListOf(imgs).length > 0)) { map[qIdx] = false; continue; }
      // Chrome inside a cell: px padding (12×2) + border (2×2) + 28px chip + gap 12 + slack.
      const eligible = q.choices.every((choice) => {
        const plain = choice
          .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
          .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
          .replace(/\*\*|__|~~|==|`/g, "")
          .trim();
        if (!plain) return false;
        if (choice.includes("$") || choice.includes("\\")) return false; // KaTeX
        const text = ctx.measureText(plain).width;
        return text <= cell / 2 && text + 80 <= cell;
      });
      map[qIdx] = eligible;
    }
    return map;
  }, [session.questions, session.examAttempt, canvasFont, cellTick, fontsTick, windowW]);


  // Resolve effective explanation layout. Split mode shows the explanation
  // in a separate column (side-by-side on desktop, stacked with tabs on mobile).
  // Continuous mode renders the explanation below the question in a single scroll.
  const useSplitExplanation = quizSettingsState.explanationMode === "split";

  // Whether we're currently rendering in 2-page (split) mode.
  // Split mode is active when: explanationMode is "split" AND the user has
  // submitted the answer, in tutor mode OR when reviewing an old session
  // (readonly — every question is already revealed, so the explanation is
  // always available).
  const isSplitMode = useSplitExplanation && (session.mode === "tutor" || readonly);

  const hasWrittenQuestions = session.questions.some(
    (question) => question.correct < 0 && (!!question.rubric?.length || !!question.modelAnswer),
  );
  React.useEffect(() => {
    if (hasWrittenQuestions) {
      void import("@/components/osler/milkdown-editor").catch(() => undefined);
    }
  }, [hasWrittenQuestions]);

  // Block-level alignment for the ENTIRE content area (question + choices).
  // Applied to the outer content wrapper so the block positions relative to
  // the full viewport / column, not a nested max-width sub-container.
  //
  // - left:   content fills available width (with a generous max for readability)
  // - center: content block capped at max-w-3xl, centered with mx-auto
  // - right:  content block capped at max-w-3xl, pushed to the inline-end
  //
  // IMPORTANT: In 2-page (split) mode, alignment is ALWAYS "left" (fill width).
  //   The question column is only ~55% wide; centering or right-aligning within
  //   that narrow column looks broken. The center/right options are honored
  //   only in continuous mode (single full-width scroll).
  //
  // The session wrapper carries the CONTENT direction (see contentRtl), so
  // logical properties (ms-auto / me-auto) flip with the content, not the UI.
  const contentAlignClass = React.useMemo(() => {
    // Split (2-page) mode: always fill width — ignore user alignment choice
    if (isSplitMode) return "max-w-5xl";
    switch (quizSettingsState.questionAlign) {
      case "center":
        return "mx-auto max-w-3xl";
      case "right":
        // ms-auto in LTR pushes block to the right (inline-end).
        // me-auto in RTL pushes block to the right (inline-start = right in RTL).
        // Both result in the block being physically on the right side.
        return contentRtl ? "me-auto max-w-3xl" : "ms-auto max-w-3xl";
      case "left":
      default:
        // Left = fill width but cap at a generous max for readability
        return "max-w-5xl";
    }
  }, [quizSettingsState.questionAlign, contentRtl, isSplitMode]);

  // Written AI grading state
  const [writtenAIGrading, setWrittenAIGrading] = React.useState<string | null>(null);
  const [writtenChildGrading, setWrittenChildGrading] = React.useState<{ qId: string; childIdx: number } | null>(null);
  const writtenAbortRef = React.useRef<AbortController | null>(null);
  // Ephemeral answer photos per question (memory-only: never persisted to
  // the session or synced, so image bytes cost no storage).
  const [photoImages, setPhotoImages] = React.useState<Record<string, string[]>>({});

  const handleWrittenAIGrade = React.useCallback(
    async (q: SessionQuestion, draft: WrittenDraft) => {
      if (isExamMode || preview) return;
      const apiKey = getApiKey();
      // Cloud users have no local key: theirs is used server-side by the proxy.
      if (!hasGeminiAccess(apiKey ?? "")) {
        toast({ title: t("qbank.written.noApiKey"), variant: "destructive" });
        return;
      }
      setWrittenAIGrading(q.id);
      const abort = new AbortController();
      writtenAbortRef.current = abort;
      try {
        const evaluation = await gradeWithAI({
          question: q.stem,
          modelAnswer: q.modelAnswer,
          rubric: rubricText(q.rubric),
          userAnswer: draft.text,
          signal: abort.signal,
        });
        onWrittenDraftChange(q.id, {
          ...draft,
          submitted: true,
          evaluation,
        });
      } catch (err) {
        if ((err as Error)?.name === "AbortError") return;
        const manual = createManualEvaluation(draft.text, (photoImages[q.id]?.length ?? 0) > 0);
        onWrittenDraftChange(q.id, {
          ...draft,
          submitted: true,
          evaluation: manual,
        });
      } finally {
        setWrittenAIGrading(null);
        writtenAbortRef.current = null;
      }
    },
    [isExamMode, preview, onWrittenDraftChange, photoImages],
  );

  const handleWrittenChildAIGrade = React.useCallback(
    async (q: SessionQuestion, draft: WrittenDraft, childIdx: number) => {
      if (isExamMode || preview) return;
      const apiKey = getApiKey();
      if (!hasGeminiAccess(apiKey ?? "")) return;
      const child = q.children?.[childIdx];
      if (!child) return;
      const childAns = draft.childAnswers?.[childIdx] ?? "";
      if (!childAns.trim()) return;
      setWrittenChildGrading({ qId: q.id, childIdx });
      try {
        const evaluation = await gradeWithAI({
          question: child.question || q.stem,
          modelAnswer: child.modelAnswer || q.modelAnswer,
          userAnswer: childAns,
        });
        const childEvals = [...(draft.childEvaluations ?? [])];
        childEvals[childIdx] = evaluation;
        onWrittenDraftChange(q.id, { ...draft, childEvaluations: childEvals });
      } catch {
        const manual = createManualEvaluation(childAns);
        const childEvals = [...(draft.childEvaluations ?? [])];
        childEvals[childIdx] = manual;
        onWrittenDraftChange(q.id, { ...draft, childEvaluations: childEvals });
      } finally {
        setWrittenChildGrading(null);
      }
    },
    [isExamMode, preview, onWrittenDraftChange],
  );

  // Notes panel state — replaced sticky-note floating cards. Notes are
  // persisted in IndexedDB and shared across the profile page.
  const questionBodyRef = React.useRef<HTMLElement>(null);
  // The session bar is the surface at the top of the screen, so it publishes the
  // colour the iOS status-bar strip paints (globals.css).
  const sessionBarRef = React.useRef<HTMLElement>(null);
  useTopSurfaceColor(sessionBarRef, []);

  // Vertical snap navigation — handled by the reusable VerticalSnapGallery.
  // Works on touch (drag up/down) and desktop (wheel / trackpad), in both
  // single-page (continuous) and 2-page (split) tutor mode. The gallery
  // shows prev/current/next pages driven by a single motion value for the
  // Instagram-Reels / TikTok feel. Drag works from anywhere on the screen
  // (including on a choice); a scrollable region scrolls first and only
  // snaps once it reaches its edge.
  const canSwipeQuestion = !isPausedOrLocked;

  const goNext = React.useCallback(() => { onNext(); }, [onNext]);
  const goPrev = React.useCallback(() => { onPrev(); }, [onPrev]);
  // Pause/resume is the hinge of the whole session clock — always give it a
  // tap haptic (button and Space shortcut share this one entry point).
  // Exam attempts never pause: the server clock keeps running, so the
  // control is hidden and the shortcut is a no-op.
  const togglePause = React.useCallback(() => {
    if (session.examAttempt) return;
    haptic("light");
    onTogglePause();
  }, [onTogglePause, session.examAttempt]);
  // Same shared-entry-point treatment for the three highest-frequency
  // session actions: tap and keyboard shortcut must feel identical.
  const selectWithHaptic = React.useCallback((idx: number) => {
    haptic("light");
    onSelect(idx);
  }, [onSelect]);
  const submitWithHaptic = React.useCallback(() => {
    haptic("success");
    onSubmit();
  }, [onSubmit]);
  const flagWithHaptic = React.useCallback(() => {
    haptic("selection");
    onToggleFlag();
  }, [onToggleFlag]);

  // Horizontal swipe-to-tab — mobile 2-page (split) mode only. Lets the
  // user swipe sideways between the "Question" and "Explanation" tabs
  // instead of tapping the tab bar. See use-swipe-tabs.ts for why this
  // can't interfere with the vertical swipe-to-next-question gesture above
  // (or with continuous mode, where it's simply disabled — no tabs exist
  // there since the explanation is already inline in the page).
  //
  // On mobile the two panels are rendered as a horizontal carousel: both
  // are full-width, side-by-side, and a framer-motion `swipeX` value
  // translates the wrapper to reveal the active panel. The gesture
  // handler drives `swipeX` during drag for live follow, then springs
  // to the target on release / tab change.
  //
  // Split layout is STRUCTURAL (session-stable: settings + mode), never
  // per-question. Gating tabs/columns/carousel on `submitted` remounted
  // the whole mobile chrome on every solved↔unsolved navigation (tab bar
  // pop, column 55%↔100% width jump, carousel flex↔contents swap). The
  // per-question `submitted` gate lives only in panel CONTENT below.
  const mobileTabsActive = isMobile && isSplitMode;
  // ── Desktop resizable split ──────────────────────────────────────────
  // Phones/tablets keep the 2-tab carousel above; on desktop (the flex-row
  // branch below) a pointer-draggable divider sets the question-column
  // fraction. Live value lives in local state during the drag (1:1 follow,
  // Apple §2) and persists to quiz settings on release; the stored value
  // is clamped so old/corrupt saves can never collapse a pane.
  const splitContainerRef = React.useRef<HTMLDivElement>(null);
  const splitValueRef = React.useRef<number | null>(null);
  const [splitDrag, setSplitDrag] = React.useState<number | null>(null);
  const desktopSplit = isSplitMode && !mobileTabsActive;
  const splitRatio = React.useMemo(() => {
    const raw = quizSettingsState.splitRatio;
    const base = typeof raw === "number" && Number.isFinite(raw) ? raw : 0.55;
    const clamped = Math.min(0.75, Math.max(0.3, base));
    return splitDrag ?? clamped;
  }, [quizSettingsState.splitRatio, splitDrag]);
  const splitFromClientX = React.useCallback((clientX: number): number | null => {
    const el = splitContainerRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return null;
    // In RTL the question column is the FIRST flex child, i.e. on the right.
    const frac = contentRtl ? (rect.right - clientX) / rect.width : (clientX - rect.left) / rect.width;
    return Math.min(0.75, Math.max(0.3, frac));  }, [contentRtl]);
  const persistSplit = React.useCallback((v: number) => {
    if (preview) return; // a throwaway preview must not change global UI prefs
    updateQuizSettings({ splitRatio: v });
  }, [updateQuizSettings, preview]);
  // No text selection while the divider is dragged.
  const isSplitDragging = splitDrag != null;
  React.useEffect(() => {
    if (!isSplitDragging) return;
    const prevSelect = document.body.style.userSelect;
    const prevCursor = document.body.style.cursor;
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";
    return () => {
      document.body.style.userSelect = prevSelect;
      document.body.style.cursor = prevCursor;
    };
  }, [isSplitDragging]);
  const swipeX = useMotionValue(0);
  const [carouselWidth, setCarouselWidth] = React.useState(0);
  // The split container's width — the proximity panel's own width is derived
  // from it (the panel keeps a CONSTANT width and slides; the column only
  // clips it). Measured in a layout effect so the first paint already has
  // the right geometry and never shows a stretched panel first.
  const [splitWidth, setSplitWidth] = React.useState(0);
  // The panel's width transition must not run on its FIRST application — the
  // panel would visibly grow from the column's width, which is exactly the
  // stretch this replaces. Armed once the geometry has settled.
  const [splitAnimated, setSplitAnimated] = React.useState(false);
  React.useLayoutEffect(() => {
    const el = splitContainerRef.current;
    if (!el) return;
    const measure = () => setSplitWidth(el.getBoundingClientRect().width);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  React.useEffect(() => {
    if (splitWidth > 0) setSplitAnimated(true);
  }, [splitWidth]);

  // ── Proximity-collapsible explanation sidebar (opt-in) ────────────────
  // `desktopSplit && proximitySidebar` arms the hook: the explanation column
  // folds to a slim rail that expands near the mouse and re-folds when the
  // pointer persists in the question area. Touch devices get the same
  // geometry with manual toggles only (the hook never points-follows on a
  // coarse or small viewport). Off (the default) leaves the plain split.
  const proximityAcolRef = React.useRef<HTMLDivElement | null>(null);
  const proximityEnabled =
    quizSettingsState.explanationMode === "split" && (quizSettingsState.proximitySidebar ?? false) && desktopSplit;
  const proximity = useProximitySidebar(proximityEnabled, splitContainerRef, proximityAcolRef);
  const proxExpanded = !proximityEnabled || proximity.expanded;
  // The proximity panel's geometry.
  //
  // ONE progress value drives the whole reveal: the question column's width,
  // the explanation column's width and the panel's travel are all read from
  // it. Driving them from one spring (instead of a CSS transition on the
  // columns plus a framer tween on the panel) is what keeps the panel's
  // leading edge flush with the question column at every frame — and it
  // makes the reveal interruptible: re-targeting the spring carries the
  // current velocity, so a pointer that comes back mid-flight reverses the
  // panel instead of restarting it (Apple §3, §5).
  const PROX_RAIL_PX = 36; // the folded rail's width (2.25rem)
  const proxPanelWidth = splitWidth > 0 ? Math.max(0, splitWidth * (1 - splitRatio)) : 0;
  // How far the panel travels: its WHOLE width, so it enters from the side
  // as a complete drawer — off-screen at the start, whole once it is on
  // screen. The column only clips what is past the screen's edge.
  const proxSlide = proxPanelWidth;
  const proxSlideX = contentRtl ? -proxSlide : proxSlide;
  // The panel's own width only changes when the split is resized; it rides
  // the house slow duration so it never drifts out of the column.
  const proxMs = MOTION_DURATION.slow * 1000;
  // The spring's progress: 0 = folded (rail), 1 = expanded.
  //
  // The source MUST be a MotionValue: framer's spring follower only watches
  // a MotionValue source — a plain number source is read once and never
  // re-read, so the spring would sit at its initial value and the reveal
  // would never play (and the columns would keep their first frame's
  // widths). The MotionValue is set in an effect, and framer carries the
  // running spring's analytical velocity into the new target, so a pointer
  // that comes back mid-flight reverses the panel from wherever it is
  // instead of restarting it (Apple §3, §5).
  const proxTarget = useMotionValue(proxExpanded ? 1 : 0);
  React.useEffect(() => {
    proxTarget.set(proxExpanded ? 1 : 0);
  }, [proxExpanded, proxTarget]);
  const proxProgress = useSpring(proxTarget, MOTION_SPRING.proxReveal);
  // The two columns share the progress, so they can never drift apart: the
  // question column gives up exactly what the explanation column takes.
  const proxQcolWidthPx = useTransform(
    proxProgress,
    (p) => splitWidth - PROX_RAIL_PX + (splitWidth * splitRatio - (splitWidth - PROX_RAIL_PX)) * p,
  );
  const proxAcolWidth = useTransform(
    proxProgress,
    (p) => PROX_RAIL_PX + (proxPanelWidth - PROX_RAIL_PX) * p,
  );
  // The panel travels with the same progress — its leading edge meets the
  // question column's edge exactly when the reveal lands.
  const proxPanelX = useTransform(proxProgress, (p) => proxSlideX * (1 - p));
  // Carousel travel direction: in RTL the answer panel sits to the LEFT
  // of the question panel (flex row flows right-to-left), so revealing
  // it is a +width shift; in LTR it is -width. Every swipeX target and
  // rubber-band bound below derives from this sign.
  const answerSign = contentRtl ? 1 : -1;
  const answerX = answerSign * carouselWidth;

  // Measure viewport width for the carousel translation target.
  // Using window.innerWidth directly — reliable on mobile and avoids
  // ref timing issues with measuring a parent element.
  React.useEffect(() => {
    if (!mobileTabsActive) { setCarouselWidth(0); return; }
    const measure = () => setCarouselWidth(window.innerWidth);
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [mobileTabsActive]);

  // Glide to the active tab position when tab changes (button tap or swipe
  // commit). A full-width trip on the calm `push` spring settles in ~450ms
  // and reads as sluggish — `snappy` lands in ~300ms with a whisper of
  // overshoot, which is honest here because swipe commits arrive with
  // finger momentum (Apple §4). Same spring as the tabIndicator token.
  React.useEffect(() => {
    if (!mobileTabsActive || carouselWidth === 0) return;
    const target = mobileTutorTab === "question" ? 0 : answerX;
    animate(swipeX, target, { ...MOTION_SPRING.snappy });
  }, [mobileTutorTab, mobileTabsActive, carouselWidth, swipeX, answerX]);

  // Live drag-follow during horizontal swipe gesture (Apple §2: content
  // stays glued to the finger 1:1; both panels are always mounted so the
  // incoming panel is real content, never a blank placeholder).
  const handleSwipeProgress = React.useCallback((dx: number) => {
    if (!mobileTabsActive || carouselWidth === 0) return;
    const base = mobileTutorTab === "question" ? 0 : answerX;
    let x = base + dx;
    // Progressive rubber-band resistance past the edges (Apple §9): the
    // further past the bound, the less the panel follows.
    const rubber = (over: number) =>
      (over * carouselWidth * 0.55) / (carouselWidth + 0.55 * Math.abs(over));
    if (mobileTutorTab === "question" && x * answerSign < 0) {
      x = rubber(x);
    }
    if (mobileTutorTab === "answer") {
      const over = x - answerX;
      if (over * answerSign > 0) x = answerX + rubber(over);
    }
    swipeX.set(x);
  }, [mobileTabsActive, mobileTutorTab, carouselWidth, swipeX, answerX, answerSign]);

  // Spring back when the gesture ends without committing.
  const handleSwipeEnd = React.useCallback(() => {
    if (!mobileTabsActive || carouselWidth === 0) return;
    const base = mobileTutorTab === "question" ? 0 : answerX;
    animate(swipeX, base, { ...MOTION_SPRING.snappy });
  }, [mobileTabsActive, mobileTutorTab, carouselWidth, swipeX, answerX]);

  const { tabSwipeRef } = useSwipeTabs<"question" | "answer">({
    tabs: ["question", "answer"],
    activeTab: mobileTutorTab,
    // Swiping onto a locked (unsubmitted) answer panel springs back — the
    // snap-back motion itself is the boundary feedback (Apple §9), the
    // same response a tap on the dimmed tab gives via haptic below.
    onTabChange: (tab) => {
      if (tab === "answer" && !submitted) {
        handleSwipeEnd();
        return;
      }
      setMobileTutorTab(tab);
    },
    rtl: contentRtl,
    disabled: !mobileTabsActive || !canSwipeQuestion,
    onSwipeProgress: handleSwipeProgress,
    onSwipeEnd: handleSwipeEnd,
  });

  // ── Question content renderer ────────────────────────────────────────
  // Renders the full question card (header + stem + choices + engine view)
  // for the question at the given index. Used for the current card AND the
  // prev/next preview cards in the iOS-style swipe gallery.
  //
  // When `interactive` is false (preview cards), all interactive elements
  // are rendered with pointer-events disabled so the user can't accidentally
  // tap a choice on a non-current card.
  // ── Explanation card renderer (the mobile explanation column) ────────
  // The explanation card for one question — the mobile explanation column
  // renders it (inside the snap gallery, or alone when scrolling is off).
  const renderMobileExplanation = (idx: number) => {
    const eq = session.questions[idx];
    if (!eq) return null;
    const eqSubmitted = readonly || (!isExamMode && session.revealed[idx]) || false;
    const eqSelected = multiSelectAnswer(session, idx);
    const eqIsMCQ = eq.correct >= 0;
    const eqIsWritten = !eqIsMCQ && (!!eq.rubric?.length || !!eq.modelAnswer || !!eq.examWritten);
    const eqHighlights = session.highlights?.[idx] ?? [];
    // Per-question draft verdict so preview cards match the committed card
    // (no content pop on snap settle).
    const eqDraft = session.writtenDrafts[eq.id] ?? {
      text: "",
      rubricChecked: eq.rubric ? eq.rubric.map(() => false) : [],
      submitted: false,
    };
    // Explanation cards stay settled here: the vertical page slide carries
    // this column's transition, so a per-card entrance fade would stack a
    // second motion on top of it (Apple §11: one transition, not two).
    return (
      <div className="h-full overflow-y-auto osler-scroll p-2 pb-6" style={{ touchAction: "none" }}>
         {eqIsWritten ? (
            <WrittenEvaluationPanel
              draft={eqDraft}
              question={eq}
              rubricState={session.rubricState[eq.id] ?? (eq.rubric ? eq.rubric.map(() => false) : [])}
              item={activeItem}
              lang={activeItem.lang ?? "en"}
              highlights={eqHighlights}
              onRubricToggle={() => {}}
              onPassFail={() => {}}
              onChildPassFail={() => {}}
            />
          ) : eqSubmitted ? (
            <ExplanationCard q={eq} selected={eqSelected} nonMcq={!eqIsMCQ} highlights={eqHighlights} packUid={activeItem.uid} questionIdx={idx} lang={activeItem.lang ?? "en"} item={activeItem} instant />
          ) : (
            <div className="flex items-center justify-center h-full text-sm text-muted-foreground">
              {eq.multiple ? t("qbank.session.selectMany") : t("qbank.session.selectOne")}
            </div>
          )}
      </div>
    );
  };

  // ── Question content renderer ────────────────────────────────────────
  // Renders the full question card (header + stem + choices + engine view)
  // for the question at the given index. Used for the current card AND the
  // prev/next preview cards in the iOS-style swipe gallery.
  //
  // When `interactive` is false (preview cards), all interactive elements
  // are rendered with pointer-events disabled so the user can't accidentally
  // tap a choice on a non-current card.
  //
  // `touchAction` is "none" inside the gallery (it owns the gesture) and
  // "pan-y" when the question stands alone — then a finger scrolls the
  // question itself instead of paging.
  const renderQuestionContent = (qIdx: number, interactive: boolean, touchAction: "none" | "pan-y" = "none") => {
    const question = session.questions[qIdx];
    if (!question) return null;
    const qSubmitted = readonly || (!isExamMode && session.revealed[qIdx]) || false;
    const qSelected = multiSelectAnswer(session, qIdx);
    // Exam payloads are sanitized: `correct` is always -1 (the key never
    // reaches the client), so MCQ-ness falls back to "has choices" — written
    // exam items carry an empty choices array.
    const qIsMCQ = question.correct >= 0 || (!!session.examAttempt && question.choices.length > 0);
    // Per-question written detection: non-MCQ with rubric or modelAnswer
    // (handles mixed sessions where both quiz and written coexist).
    const qIsWritten = !qIsMCQ && (!!question.rubric?.length || !!question.modelAnswer || !!question.examWritten);
    const qStrikethroughs = session.strikethroughs[qIdx] ?? [];
    const qHighlights = session.highlights?.[qIdx] ?? [];
    // Every option (and the stem) renders through `MarkdownContent`, which owns
    // its own full-GFM parse state. A hook cannot be called in here: this is a
    // render helper invoked once PER QUESTION, so a hook would run outside a
    // component's render and in a different order per question.
    const choiceBase = questionAssetBase(question, activeItem);
    const qWrittenDraft = session.writtenDrafts[question.id] ?? {
      text: "",
      rubricChecked: question.rubric ? question.rubric.map(() => false) : [],
      submitted: false,
    };
    const qRating = session.ratings[question.id];
    const qRubricState = session.rubricState[question.id] ?? (question.rubric ? question.rubric.map(() => false) : []);
    const qTimeMs = readQuestionTimeMs(session.questionTimes, question);
    // Peer stats are per-question — resolve once, shared across all choice rows.
    const peerStat = qSubmitted
      ? peerStats?.[`${question.sourceUid ?? activeItem?.uid}::${question.id}`]
      : undefined;

    return (
      <div className="h-full overflow-y-auto osler-scroll pe-1 -me-1 pb-4" style={{ touchAction }}>
        {/* Optional subtle difficulty indicator */}
        {question.difficulty && question.difficulty !== "standard" && (
          <div className="mb-2 text-2xs font-medium text-muted-foreground uppercase tracking-wider">
            {question.difficulty}
          </div>
        )}

        {/* EMQ theme banner — stems of one set share an option list, so the
            theme + instruction stay visible above every stem, linking the
            siblings the way a passage header links its sub-questions. */}
        {question.emqSetId && (
          <div className="mb-3 rounded-xl border border-primary/30 bg-primary/5 px-3 py-2" data-walkthrough="qbank-emq-theme">
            <div className="text-2xs font-semibold uppercase tracking-wider text-primary-bright">
              {t("qbank.session.emqLabel")}{question.emqTheme ? ` · ${question.emqTheme}` : ""}
            </div>
            <div className="text-xs text-muted-foreground mt-0.5">
              {question.emqInstruction || t("qbank.session.emqInstructionDefault")}
            </div>
            {(question.emqTotal ?? 0) > 1 && (
              <div className="text-2xs text-muted-foreground mt-1 tabular-nums">
                {t("qbank.session.emqStemOf", { i: (question.emqIndex ?? 0) + 1, n: question.emqTotal ?? 1 })}
              </div>
            )}
          </div>
        )}

        {/* Stem images */}
        {imageListOf(question.images).length > 0 && (
          <div className="flex flex-col gap-3 mb-4">
            {imageListOf(question.images).map((img) => (
              <ContentImageFigure
                key={img.src}
                img={img}
                category={questionAssetBase(question, activeItem).category}
                path={questionAssetBase(question, activeItem).path}
                className="rounded-xl border border-border max-h-[320px] w-auto mx-auto"
              />
            ))}
          </div>
        )}

        {/* Stem */}
        <div className="relative" data-walkthrough="qbank-question-stem">
          <div className="osler-prose" style={stemStyle} dir={dirForContent(activeItem.lang)} lang={activeItem.lang ?? undefined} data-hl-region="stem">
            <MarkdownContent
              markdown={question.stem}
              category={choiceBase.category}
              packPath={choiceBase.path}
              highlights={qHighlights}
              target="stem"
            />
          </div>
        </div>

        {/* UWorld-style supporting exhibits (tables, documents, media). */}
        {question.exhibits && question.exhibits.length > 0 && (
          <ExhibitPanel
            exhibits={question.exhibits}
            category={choiceBase.category}
            path={choiceBase.path}
          />
        )}

        {/* Choices (MCQ only) */}
        {qIsMCQ ? (
          <div className="mt-6 space-y-3" data-walkthrough="qbank-options">
            <div id={choicesLabelId} className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-2">
              {qSubmitted
                ? t("qbank.session.readOnly")
                : question.multiple
                  ? t("qbank.session.selectMany")
                  : t("qbank.session.selectOne")}
            </div>
            {qSubmitted && (
              <p role="status" className="sr-only">
                {t("qbank.choice.resultAnnounce", {
                  letter: (question.correctOptions ?? [question.correct])
                    .map((i) => choiceLetter(i, activeItem.lang ?? "en"))
                    .join(", "),
                })}
              </p>
            )}
            {qSubmitted && (
              <div className="mb-3 flex items-center gap-4 text-xs text-muted-foreground bg-muted/30 rounded-lg px-3 py-2 border border-border">
                <div className="flex items-center gap-1.5">
                  {questionIsCorrect(session, question, qIdx) ? (
                    <><Check className="size-3.5 text-success" /><span className="text-success font-semibold">{t("qbank.session.correct")}</span></>
                  ) : (
                    <><X className="size-3.5 text-destructive" /><span className="text-destructive font-semibold">{t("qbank.session.incorrect")}</span></>
                  )}
                </div>
                <div className="flex items-center gap-1.5">
                  <Timer className="size-3.5" />
                  {qTimeMs != null ? (
                    <span className="font-mono tabular-nums">{formatMs(qTimeMs)}</span>
                  ) : (
                    <span className="font-mono tabular-nums opacity-60">—</span>
                  )}
                  <span className="opacity-60">{t("qbank.session.timeSpent")}</span>
                </div>
              </div>
            )}
            {(() => {
              const qTwoCol = twoColMap[qIdx] ?? false;
              return (
                <div
                  ref={qIdx === session.current ? choicesRowRef : undefined}
                  // Radio semantics, not a row of anonymous buttons: the group
                  // carries the question's instruction as its name and each
                  // option reports whether it is the selected answer.
                  role="radiogroup"
                  aria-labelledby={choicesLabelId}
                  // Up/Down move between choices (the radio pattern). Left/Right
                  // stay bound to previous/next question, which this app treats
                  // as the primary navigation in a session.
                  onKeyDown={(e) => {
                    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
                    const group = e.currentTarget;
                    const radios = Array.from(group.querySelectorAll<HTMLElement>('[role="radio"]'));
                    const at = radios.indexOf(document.activeElement as HTMLElement);
                    if (at === -1) return;
                    e.preventDefault();
                    e.stopPropagation();
                    const next = e.key === "ArrowDown" ? at + 1 : at - 1;
                    radios[(next + radios.length) % radios.length]?.focus();
                  }}
                  className={qTwoCol ? "grid grid-cols-2 gap-3" : "space-y-3"}
                >
                  {question.choices.map((choice, idx) => {
              const isSelected = qSelected.includes(idx);
              const correctSet = question.correctOptions ?? (question.multiple && question.correct >= 0 ? [question.correct] : [question.correct]);
              const isCorrect = correctSet.includes(idx);
              const showResult = qSubmitted;
              const hasStrikethrough = qStrikethroughs.includes(idx);
              let stateClass = "border-border bg-card hover:border-primary/50 hover:bg-primary/5";
              let letterBg = "border-border bg-background text-muted-foreground";
              let letterContent: React.ReactNode = choiceLetter(idx, activeItem.lang ?? "en");

              if (showResult) {
                if (isCorrect) {
                  stateClass = "border-success bg-success-soft";
                  letterBg = "bg-success text-success-foreground border-success";
                  letterContent = <Check className="size-4" />;
                } else if (isSelected && !isCorrect) {
                  stateClass = "border-destructive bg-destructive-soft";
                  letterBg = "bg-destructive text-destructive-foreground border-destructive";
                  letterContent = <X className="size-4" />;
                } else {
                  stateClass = "border-border bg-card opacity-60";
                }
              } else if (isSelected) {
                stateClass = "border-primary bg-primary/5 ring-2 ring-primary/15";
                letterBg = "bg-primary text-primary-foreground border-primary";
              }

              // No entrance animation: choices render already settled so a
              // swiped-in question arrives complete (Instagram-style — the
              // page slide IS the transition). The old per-choice stagger
              // replayed on every navigation (up to ~0.44s for the last
              // choice) and read as sluggish. Selection, reveal, and
              // strikethrough feedback is state-driven and unaffected.
              return (
                <Motion.button
                  key={idx}
                  data-choice-idx={idx}
                  initial={false}
                  whileTap={qSubmitted || !interactive ? undefined : { scale: 0.99 }}
                  // Never use the native `disabled` attr for the submitted
                  // state: disabled buttons swallow click events, so the
                  // document-capture eraser listener never sees taps on
                  // choice highlights after submit. `aria-disabled` keeps
                  // the state exposed while events still dispatch; the
                  // onClick guard below is what blocks answer changes.
                  disabled={!interactive}
                  role="radio"
                  aria-checked={isSelected}
                  aria-disabled={qSubmitted || undefined}
                  onClick={() => {
                    if (!interactive || qSubmitted) return;
                    if (longPressFired.current) {
                      longPressFired.current = false;
                      return;
                    }
                    selectWithHaptic(idx);
                  }}
                  onContextMenu={(e) => {
                    if (!interactive) return;
                    e.preventDefault();
                    if (longPressFired.current) {
                      longPressFired.current = false;
                      return;
                    }
                    onToggleStrikethrough(idx);
                  }}
                  onTouchStart={(e) => interactive && startLongPress(idx, e)}
                  onTouchEnd={cancelLongPress}
                  onTouchMove={onChoiceTouchMove}
                  className={`w-full text-start p-3 sm:p-3.5 rounded-xl border-2 transition-colors flex items-start gap-3 ${stateClass} ${
                    qSubmitted ? "cursor-default" : "cursor-pointer"
                  } ${hasStrikethrough ? "opacity-60" : ""} osler-touch-target`}
                >
                  <div className={`size-7 ${question.multiple ? "rounded-md" : "rounded-full"} border-2 flex items-center justify-center text-sm font-semibold shrink-0 ${letterBg}`}>
                    {letterContent}
                  </div>
                  <div
                    className={`flex-1 min-w-0 osler-prose ${quizSettingsState.textAffectsChoices ? "" : "text-[14px] leading-relaxed"} pt-0.5 select-text ${hasStrikethrough ? "line-through text-muted-foreground" : ""}`}
                    style={choiceStyle}
                    dir={dirForContent(activeItem.lang)}
                    lang={activeItem.lang ?? undefined}
                  >
                    <MarkdownContent
                      markdown={choice}
                      category={choiceBase.category}
                      packPath={choiceBase.path}
                      highlights={qHighlights}
                      target={`choice-${idx}`}
                    />
                    {imageListOf(question.choiceImages?.[idx]).length > 0 && (
                      <div className="flex flex-col gap-2 mt-2">
                        {imageListOf(question.choiceImages?.[idx]).map((img) => (
                          <ContentImageFigure
                            key={img.src}
                            img={img}
                            category={questionAssetBase(question, activeItem).category}
                            path={questionAssetBase(question, activeItem).path}
                            className="rounded-lg border border-border max-h-[200px] w-auto"
                          />
                        ))}
                      </div>
                    )}
                  </div>
                  {showResult && (
                    <>
                      {/* Correctness is carried by colour and an icon for sighted
                          users; this is the same fact for everyone else. */}
                      <span className="sr-only">
                        {isCorrect
                          ? t("qbank.choice.correctAnswer")
                          : isSelected
                            ? t("qbank.choice.yourAnswerIncorrect")
                            : t("qbank.choice.notSelected")}
                      </span>
                      <PeerChoicePercent stat={peerStat} idx={idx} optionsCount={question.choices.length} />
                    </>
                  )}
                </Motion.button>
              );
                  })}
                </div>
              );
            })()}
          </div>
        ) : null}

        {/* Written engine: textarea + grading (interactive only — too complex for previews) */}
        {interactive && qIsWritten && (
          <WrittenEngineView
            contentDir={dirForContent(activeItem.lang)}
            question={question}
            draft={qWrittenDraft}
            examMode={isExamMode}
            hideAIGrading={preview}
            submitted={qSubmitted}
            grading={writtenAIGrading === question.id}
            onTextChange={(text) =>
              onWrittenDraftChange(question.id, { ...qWrittenDraft, text })
            }
            onRubricToggle={(idx) => {
              const cur = qWrittenDraft.rubricChecked;
              const next = [...cur];
              while (next.length < (question.rubric?.length ?? 0)) next.push(false);
              next[idx] = !next[idx];
              onWrittenDraftChange(question.id, { ...qWrittenDraft, rubricChecked: next });
            }}
            onGradeAI={() => handleWrittenAIGrade(question, qWrittenDraft)}
            onGradeManual={() => {
              const eval_ = createManualEvaluation(qWrittenDraft.text, (photoImages[question.id]?.length ?? 0) > 0);
              onWrittenDraftChange(question.id, {
                ...qWrittenDraft,
                submitted: true,
                evaluation: eval_,
              });
            }}
            onPassFail={(v) => {
              const ev = qWrittenDraft.evaluation;
              if (!ev) {
                const manual = createManualEvaluation(qWrittenDraft.text, (photoImages[question.id]?.length ?? 0) > 0);
                manual.manualVerdict = v;
                manual.passed = v === "pass";
                onWrittenDraftChange(question.id, {
                  ...qWrittenDraft,
                  submitted: true,
                  evaluation: manual,
                });
              } else {
                onWrittenDraftChange(question.id, {
                  ...qWrittenDraft,
                  evaluation: { ...ev, manualVerdict: v, passed: v === "pass" },
                });
              }
            }}
            onChildTextChange={(childIdx, text) => {
              const childAnswers = [...(qWrittenDraft.childAnswers ?? [])];
              while (childAnswers.length <= childIdx) childAnswers.push("");
              childAnswers[childIdx] = text;
              onWrittenDraftChange(question.id, { ...qWrittenDraft, childAnswers });
            }}
            onChildGradeAI={(childIdx) => handleWrittenChildAIGrade(question, qWrittenDraft, childIdx)}
            onChildGradeManual={(childIdx) => {
              const childAns = qWrittenDraft.childAnswers?.[childIdx] ?? "";
              const eval_ = createManualEvaluation(childAns);
              const childEvals = [...(qWrittenDraft.childEvaluations ?? [])];
              childEvals[childIdx] = eval_;
              onWrittenDraftChange(question.id, { ...qWrittenDraft, childEvaluations: childEvals });
            }}
            onChildPassFail={(childIdx, v) => {
              const childEvals = [...(qWrittenDraft.childEvaluations ?? [])];
              const ev = childEvals[childIdx];
              if (ev) {
                childEvals[childIdx] = { ...ev, manualVerdict: v, passed: v === "pass" };
                onWrittenDraftChange(question.id, { ...qWrittenDraft, childEvaluations: childEvals });
              }
            }}
            onPhotoAdd={(dataUrl) =>
              setPhotoImages((prev) => ({
                ...prev,
                [question.id]: [...(prev[question.id] ?? []), dataUrl],
              }))
            }
            onPhotoRemove={(idx) =>
              setPhotoImages((prev) => ({
                ...prev,
                [question.id]: (prev[question.id] ?? []).filter((_, i) => i !== idx),
              }))
            }
            photos={photoImages[question.id] ?? []}
            childGrading={writtenChildGrading?.qId === question.id ? writtenChildGrading.childIdx : null}
          />
        )}

        {/* OSCE engine: red flags + differential + rubric (interactive only) */}
        {interactive && session.engine === "osce" && (
          <OsceEngineView
            contentDir={dirForContent(activeItem.lang)}
            question={question}
            rubricState={qRubricState}
            submitted={qSubmitted}
            onRubricToggle={(idx) => onRubricToggle(question.id, idx)}
          />
        )}

        {/* Flashcard: rating buttons (after reveal, interactive only) */}
        {interactive && session.engine === "flashcard" && qSubmitted && (
          <div className="mt-6">
            <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-2">
              {t("qbank.written.rateCard")}
            </h4>
            <div className="grid grid-cols-3 gap-2">
              <button
                onClick={() => onRate(question.id, "hard")}
                className={`px-3 py-2 rounded-lg text-sm font-medium border-2 transition-[color,background-color,border-color,box-shadow,transform] ${
                  qRating === "hard"
                    ? "border-destructive bg-destructive-soft text-destructive"
                    : "border-border hover:border-destructive/40"
                }`}
              >
                <X className="size-4 mx-auto mb-1" />
                {t("flash.session.rateHard")}
              </button>
              <button
                onClick={() => onRate(question.id, "unknown")}
                className={`px-3 py-2 rounded-lg text-sm font-medium border-2 transition-[color,background-color,border-color,box-shadow,transform] ${
                  qRating === "unknown"
                    ? "border-warning bg-warning-soft text-warning"
                    : "border-border hover:border-warning/40"
                }`}
              >
                <Eye className="size-4 mx-auto mb-1" />
                {t("qbank.session.review")}
              </button>
              <button
                onClick={() => onRate(question.id, "easy")}
                className={`px-3 py-2 rounded-lg text-sm font-medium border-2 transition-[color,background-color,border-color,box-shadow,transform] ${
                  qRating === "easy"
                    ? "border-success bg-success-soft text-success"
                    : "border-border hover:border-success/40"
                }`}
              >
                <Check className="size-4 mx-auto mb-1" />
                {t("flash.session.rateEasy")}
              </button>
            </div>
          </div>
        )}

        {/* ── Inline explanation (continuous mode only) ──────────────
            In continuous mode the explanation lives INSIDE the page so
            the user can drag from it to scroll/snap. In split mode it
            lives in the right column (handled separately below).
            Only rendered for the current (interactive) card to avoid
            spoiling the next question's answer. Uses per-question state
            (qSubmitted, qSelected, qHighlights, qWrittenDraft) so it's
            accurate for any question index.
            Spacing: mt-3 (tight, not mt-6), border-t border-border
            (soft separator), py-3 sm:py-4 (compact on mobile). */}
        {interactive && qSubmitted && !useSplitExplanation && (
          <div className="mt-3 border-t border-border bg-muted/20 py-3 sm:py-4 px-4 sm:px-6 lg:px-8 -me-1 rounded-lg">
            <div className={contentAlignClass}>
              {qIsWritten ? (
                <WrittenEvaluationPanel
                  draft={qWrittenDraft}
                  question={question}
                  rubricState={qRubricState}
                  item={activeItem}
                  lang={activeItem.lang ?? "en"}
                  highlights={qHighlights}
                  onRubricToggle={(idx) => onRubricToggle(question.id, idx)}
                  onPassFail={(v) => {
                    const ev = qWrittenDraft.evaluation;
                    if (!ev) {
                      const manual = createManualEvaluation(qWrittenDraft.text, (photoImages[question.id]?.length ?? 0) > 0);
                      manual.manualVerdict = v;
                      manual.passed = v === "pass";
                      onWrittenDraftChange(question.id, {
                        ...qWrittenDraft,
                        submitted: true,
                        evaluation: manual,
                      });
                    } else {
                      onWrittenDraftChange(question.id, {
                        ...qWrittenDraft,
                        evaluation: { ...ev, manualVerdict: v, passed: v === "pass" },
                      });
                    }
                  }}
                  onChildPassFail={(childIdx, v) => {
                    const childEvals = [...(qWrittenDraft.childEvaluations ?? [])];
                    const ev = childEvals[childIdx];
                    if (ev) {
                      childEvals[childIdx] = { ...ev, manualVerdict: v, passed: v === "pass" };
                      onWrittenDraftChange(question.id, { ...qWrittenDraft, childEvaluations: childEvals });
                    }
                  }}
                />
              ) : (
                <ExplanationCard q={question} selected={qSelected} nonMcq={!qIsMCQ} highlights={qHighlights} packUid={activeItem.uid} questionIdx={qIdx} lang={activeItem.lang ?? "en"} item={activeItem} />
              )}
            </div>
          </div>
        )}

        {/* Non-MCQ explanation panel — exam mode (not tutor).
            Shown inline in continuous mode for non-MCQ questions. */}
        {interactive && qSubmitted && !qIsMCQ && session.mode !== "tutor" && !useSplitExplanation && (
          <div className="mt-3 border-t border-border bg-muted/20 py-3 sm:py-4 px-4 sm:px-6 lg:px-8 -me-1 rounded-lg">
            <div className={contentAlignClass}>
              {qIsWritten ? (
                <WrittenEvaluationPanel
                  draft={qWrittenDraft}
                  question={question}
                  rubricState={qRubricState}
                  item={activeItem}
                  lang={activeItem.lang ?? "en"}
                  highlights={qHighlights}
                  onRubricToggle={(idx) => onRubricToggle(question.id, idx)}
                  onPassFail={(v) => {
                    const ev = qWrittenDraft.evaluation;
                    if (!ev) {
                      const manual = createManualEvaluation(qWrittenDraft.text, (photoImages[question.id]?.length ?? 0) > 0);
                      manual.manualVerdict = v;
                      manual.passed = v === "pass";
                      onWrittenDraftChange(question.id, {
                        ...qWrittenDraft,
                        submitted: true,
                        evaluation: manual,
                      });
                    } else {
                      onWrittenDraftChange(question.id, {
                        ...qWrittenDraft,
                        evaluation: { ...ev, manualVerdict: v, passed: v === "pass" },
                      });
                    }
                  }}
                />
              ) : (
                <ExplanationCard q={question} selected={undefined} nonMcq highlights={qHighlights} packUid={activeItem.uid} questionIdx={qIdx} lang={activeItem.lang ?? "en"} item={activeItem} />
              )}
            </div>
          </div>
        )}
      </div>
    );
  };


  // Return to the question tab only when landing on an unsubmitted question
  // (its answer panel is locked). Otherwise stay where the user is: paging
  // vertically through explanations must flow explanation→explanation with
  // no horizontal yank back — one axis animates at a time (Apple §3, §7).
  // The re-seat is synchronous so the carousel never glides mid-navigation.
  React.useEffect(() => {
    if (submitted) return;
    if (mobileTutorTab === "question") return;
    setMobileTutorTab("question");
    swipeX.stop();
    swipeX.set(0);
  }, [activeItem.uid, session.current, submitted, mobileTutorTab, swipeX]);

  // Highlight mode: auto-apply on stable text selection (mouse + touch).
  //
  // On mouse/pointer devices we wait for `mouseup` so the highlight is not
  // applied mid-drag (while the button is still held). On touch devices we
  // use `selectionchange` with a slightly longer debounce (500ms) so the
  // highlight only applies once the user has finished adjusting the
  // selection — `touchend` fires before iOS Safari finalises the range.
  React.useEffect(() => {
    if (!highlightMode) return;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;

    const isTouch = () =>
      typeof window !== "undefined" &&
      window.matchMedia("(pointer: coarse)").matches;

    const applySelection = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
      const raw = sel.toString();
      const text = raw.trim();
      if (!text) return;

      const range = sel.getRangeAt(0);
      // Identify the region the selection lives in by walking up to the
      // nearest marker — the stem wrapper, a choice button, or the
      // explanation card. Ranges are then measured against that region's
      // *rendered* text (the same text painting matches against), so
      // markdown syntax in the raw source can never shift offsets.
      let target = "stem";
      let el: HTMLElement | null = range.startContainer instanceof Text
        ? range.startContainer.parentElement
        : (range.startContainer as HTMLElement);
      let regionEl: HTMLElement | null = null;
      while (el) {
        if (!regionEl && el.getAttribute?.("data-hl-region") === "stem") regionEl = el;
        const ci = el.getAttribute("data-choice-idx");
        if (ci !== null) {
          const idx = parseInt(ci, 10);
          target = `choice-${idx}`;
          regionEl = el;
          break;
        }
        if (el.getAttribute("data-explanation") !== null) {
          target = "explanation";
          regionEl = el;
          break;
        }
        el = el.parentElement;
      }
      if (!regionEl) return;
      // Narrow to the inner prose container — the exact text the painter
      // measures against. The choice button also holds the letter chip and
      // the explanation card holds its heading/tags; measuring against the
      // outer element shifts every offset and the paint falls back to the
      // first text match (the reported "previous word" bug).
      const textEl = regionEl.querySelector(".osler-prose") ?? regionEl;

      // Absolute offsets inside the region's rendered text. The raw range
      // string keeps its surrounding whitespace while `text` is trimmed,
      // so discount trailing whitespace — otherwise start drifts and the
      // stored range never verifies at paint time.
      const trailingWs = raw.length - raw.trimEnd().length;
      const head = document.createRange();
      head.selectNodeContents(textEl);
      const endRange = range.cloneRange();
      endRange.collapse(false);
      try {
        head.setEnd(endRange.startContainer, endRange.startOffset);
      } catch {
        return;
      }
      const absEndRaw = head.toString().length;
      const absEnd = absEndRaw - trailingWs;
      const absStart = absEnd - text.length;
      if (absStart < 0) return;
      const ranges = [{ start: absStart, end: absEnd }];

      const hl: HighlightItem = {
        id: randomId(),
        color: highlightColor,
        text,
        target,
        ranges,
        createdAt: new Date().toISOString(),
      };
      onHighlightAdd(session.current, hl);
      window.getSelection()?.removeAllRanges();
    };

    const onMouseUp = () => {
      if (isTouch()) return;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(applySelection, 0);
    };

    const onSelectionChange = () => {
      if (!isTouch()) return;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(applySelection, 500);
    };

    document.addEventListener("mouseup", onMouseUp);
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      document.removeEventListener("mouseup", onMouseUp);
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, [highlightMode, highlightColor, activeItem.uid, session.current, q]);

  // Eraser mode: click/tap a highlight span to remove it.
  // We listen to both `click` (mouse) and `touchend` (touch devices) so
  // erasing works on phones/tablets. A small delay on touchend prevents the
  // subsequent synthetic click event from double-firing.
  React.useEffect(() => {
    if (!eraserMode) return;
    const removeHighlight = (target: EventTarget | null): boolean => {
      const el = target as HTMLElement;
      if (!el) return false;
      const span = el.closest("[data-osler-hl-id]") as HTMLElement | null;
      if (span) {
        const id = span.getAttribute("data-osler-hl-id");
        if (id) {
          onHighlightRemove(session.current, id);
          return true;
        }
      }
      return false;
    };
    const onClick = (e: MouseEvent) => {
      const removed = removeHighlight(e.target);
      if (removed) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    const onTouchEnd = (e: TouchEvent) => {
      const touch = e.changedTouches[0];
      if (!touch) return;
      const el = document.elementFromPoint(touch.clientX, touch.clientY);
      // Prevent the synthetic click that follows touchend
      if (el && removeHighlight(el)) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    document.addEventListener("click", onClick, true);
    document.addEventListener("touchend", onTouchEnd, true);
    return () => {
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("touchend", onTouchEnd, true);
    };
  }, [eraserMode, activeItem.uid, session.current]);

  // Eraser affordance: ring highlights while the eraser tool is active
  React.useEffect(() => {
    document.body.classList.toggle("osler-hl-eraser", eraserMode);
    return () => document.body.classList.remove("osler-hl-eraser");
  }, [eraserMode]);

  const addStickyNote = React.useCallback(() => {
    // Legacy sticky-note hotkey is repurposed: it now toggles the notes
    // panel so the user can write a markdown note for the current question.
    onToggleNotes();
  }, [onToggleNotes]);

  // Keyboard shortcuts — resolved against the user's configured bindings so
  // everything shown in Settings → Keyboard is honored (and rebindable).
  React.useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (isTextInput(e.target)) return;
      const actionId = matchSingleChordBinding(e, bindings, "qbank");
      // In admin preview the panels these toggle are not mounted, and the
      // help overlay is fixed to the viewport — keep those shortcuts inert
      // rather than letting them cover the dialog or do nothing.
      if (preview && actionId && [
        "qbank.pause", "qbank.shortcutsHelp", "qbank.aiAssistant", "qbank.highlight",
        "qbank.eraser", "qbank.notes", "qbank.notesNew", "qbank.quizSettings",
        "qbank.calculator", "qbank.labValues",
      ].includes(actionId)) return;
      // Navigation, help and flagging shortcuts in readonly (review) mode.
      if (readonly) {
        if (actionId === "qbank.prev") { e.preventDefault(); goPrev(); }
        else if (actionId === "qbank.next") { e.preventDefault(); goNext(); }
        else if (actionId === "qbank.shortcutsHelp") { e.preventDefault(); setShowShortcuts((s) => !s); }
        else if (actionId === "qbank.goHome") { e.preventDefault(); onExitRequest(); }
        else if (actionId === "qbank.flag") { e.preventDefault(); flagWithHaptic(); }
        return;
      }
      // A paused session is a modal state — the overlay owns the screen, so
      // nothing behind it may change. Only the pause toggle (and help) answer.
      if (isPausedOrLocked) {
        if (actionId === "qbank.pause") { e.preventDefault(); togglePause(); }
        else if (actionId === "qbank.shortcutsHelp") { e.preventDefault(); setShowShortcuts((s) => !s); }
        return;
      }
      // Plain Enter always submits — the standard form convention, even if the
      // configured submit binding is a modifier chord.
      if (e.isComposing) return;
      if (e.key === "Enter" && !e.ctrlKey && !e.metaKey && !e.altKey && !submitted && !isExamMode) {
        // A focused toolbar button (Flag, Notes, Prev/Next…) must keep its
        // native Enter activation — don't also submit the question.
        if ((e.target as HTMLElement)?.closest?.("button, a, [role='button'], [role='tab']")) return;
        if (canSubmit) {
          e.preventDefault();
          submitWithHaptic();
        }
        return;
      }
      switch (actionId) {
        case "qbank.prev": e.preventDefault(); goPrev(); break;
        case "qbank.next": e.preventDefault(); goNext(); break;
        case "qbank.pause": e.preventDefault(); togglePause(); break;
        case "qbank.flag": e.preventDefault(); flagWithHaptic(); break;
        case "qbank.submit":
          if (!isExamMode && !submitted && canSubmit) {
            e.preventDefault();
            submitWithHaptic();
          }
          break;
        case "qbank.aiAssistant":
          if (!isExamMode) {
            e.preventDefault();
            onToggleAiAssistant();
          }
          break;
        case "qbank.highlight": { e.preventDefault(); setTool((t) => (t && t !== ERASER_TOOL ? null : color)); } break;
        case "qbank.eraser": { e.preventDefault(); setTool((t) => (t === ERASER_TOOL ? null : ERASER_TOOL)); } break;
        case "qbank.strike": {
          // Eliminating an option was mouse-only (right-click) and touch-only
          // (long-press). The keyboard path strikes the choice that holds
          // focus, so it needs no extra mode or cursor.
          const choiceEl = (e.target as HTMLElement | null)?.closest?.("[data-choice-idx]") as HTMLElement | null;
          const rawIdx = choiceEl?.dataset.choiceIdx;
          if (rawIdx != null && !submitted) {
            e.preventDefault();
            onToggleStrikethrough(Number(rawIdx));
          }
          break;
        }
        case "qbank.notes": if (!isExamMode) { e.preventDefault(); onToggleNotes(); } break;
        case "qbank.notesNew": if (!isExamMode) { e.preventDefault(); onNewNote(); } break;
        case "qbank.quizSettings": e.preventDefault(); onToggleQuizSettings(); break;
        case "qbank.calculator": { e.preventDefault(); onToggleCalculator(); } break;
        case "qbank.labValues": { e.preventDefault(); onToggleLabValues(); } break;
        case "qbank.retry":
          // Gated like the button: a hidden retry must not stay triggerable
          // from the keyboard, or the setting is theater.
          if (!isExamMode && submitted && quizSettingsState.allowRetry) { e.preventDefault(); onRetry(); }
          break;
        case "qbank.endTest": e.preventDefault(); onFinish(); break;
        case "qbank.goHome": e.preventDefault(); onExitRequest(); break;
        case "qbank.shortcutsHelp": e.preventDefault(); setShowShortcuts((s) => !s); break;
        case "qbank.answer1": case "qbank.answer2": case "qbank.answer3":
        case "qbank.answer4": case "qbank.answer5": {
          if (isMCQ && !submitted) {
            // The digit is read off the binding, so a custom binding ending in
            // "0" would compute -1 — and -1 is always < length. Guard both
            // ends: an index outside the choice list is never a selection.
            const idx = parseInt(actionId.slice(-1), 10) - 1;
            if (idx >= 0 && idx < q.choices.length) { e.preventDefault(); selectWithHaptic(idx); }
          }
          break;
        }
        default: return;
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [q, isMCQ, submitted, selected, isExamMode, isPausedOrLocked, preview, togglePause, flagWithHaptic, goPrev, goNext, selectWithHaptic, submitWithHaptic, onToggleAiAssistant, onToggleNotes, onNewNote, onToggleQuizSettings, onToggleCalculator, onToggleLabValues, onRetry, onFinish, onExitRequest, setTool, readonly, bindings, quizSettingsState.allowRetry, onToggleStrikethrough]);

  const currentHighlights = session.highlights?.[session.current] ?? [];
  const strikethroughs = session.strikethroughs[session.current] ?? [];

  // Long-press (touch) to strike through an option — mirrors the desktop
  // right-click context-menu behaviour. A ref flag prevents the synthetic
  // click that follows a long-press from also selecting the option.
  const longPressTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressFired = React.useRef(false);
  const longPressStart = React.useRef({ x: 0, y: 0 });
  const startLongPress = React.useCallback(
    (idx: number, e: React.TouchEvent) => {
      if (submitted) return;
      const touch = e.touches[0];
      longPressStart.current = { x: touch.clientX, y: touch.clientY };
      longPressFired.current = false;
      longPressTimer.current = setTimeout(() => {
        longPressFired.current = true;
        onToggleStrikethrough(idx);
      }, 500);
    },
    [submitted, onToggleStrikethrough]
  );
  const cancelLongPress = React.useCallback(() => {
    if (longPressTimer.current) {
      clearTimeout(longPressTimer.current);
      longPressTimer.current = null;
    }
  }, []);
  const onChoiceTouchMove = (e: React.TouchEvent) => {
    const touch = e.touches[0];
    const dx = touch.clientX - longPressStart.current.x;
    const dy = touch.clientY - longPressStart.current.y;
    if (dx * dx + dy * dy > 100) cancelLongPress();
  };
  React.useEffect(() => cancelLongPress, [cancelLongPress]);

  if (!q) return null;



  // Written draft
  const writtenDraft = session.writtenDrafts[q.id] ?? {
    text: "",
    rubricChecked: q.rubric ? q.rubric.map(() => false) : [],
    submitted: false,
  };
  const rubricState = session.rubricState[q.id] ?? (q.rubric ? q.rubric.map(() => false) : []);
  const rating = session.ratings[q.id];

  // One outcome predicate for every engine — written/OSCE/flashcard answers
  // are scored via rubric/rating, not stored in `answers`.
  let answeredCount = 0;
  let correctCount = 0;
  session.questions.forEach((qq, i) => {
    if (questionIsAnswered(session, qq, i)) answeredCount++;
    if (questionIsCorrect(session, qq, i)) correctCount++;
  });
  const flaggedCount = Object.values(session.flagged).filter(Boolean).length;
  const incorrectCount = answeredCount - correctCount;
  const progressPct = session.questions.length
    ? Math.round((answeredCount / session.questions.length) * 100)
    : 0;

  return (
    // Long-press is owned by the choices (strikethrough): opt out of the
    // global content menu's synthesized touch long-press so one hold can't
    // fire both. Desktop right-click is unaffected (the choice claims it).
    <div
      className={cn(preview ? "absolute inset-0" : "fixed inset-0 z-50", "bg-background flex flex-col safe-px")}
      dir={contentRtl ? "rtl" : "ltr"}
      lang={activeItem.lang ?? (contentRtl ? "ar" : "en")}
      data-suppress-ctx-longpress
    >
      {/* Outer owns only the landscape insets: the header grows its own
          height by the top inset and the bottom action bar pads its own
          bottom inset, so a full safe-screen here would double-count both
          (on a notched iPhone h-12 + safe-pt alone leaves ~4px of content). */}
      {/* ── Top bar (exam-mode navy) ────────────────────────────────────────
          All icon buttons in this bar share one 36px square recipe, so the
          mobile navigator is no longer a different size from the rest.
          Height grows with --osler-top-inset (border-box keeps the 48px
          content row intact) so the bar bleeds under the status bar on
          notched phones; under WCO the inset collapses to 0 — Chromium
          aliases the overlay strip into env(safe-area-inset-top) and
          absorbing it would push the tools under the caption buttons. */}
      <header
        ref={sessionBarRef}
        data-walkthrough="qbank-session-bar"
        className={cn(
          !preview && "osler-wco-bar osler-titlebar-safe-x",
          "h-[calc(3rem+var(--osler-top-inset,0px))] flex items-center ps-3 sm:ps-4 pe-1 sm:pe-2 gap-1.5 sm:gap-2 shrink-0 border-b border-primary-foreground/10 osler-titlebar-pt",
        )}
        style={{ backgroundColor: "var(--primary)", color: "var(--primary-foreground)" }}
      >
        <button onClick={onExitRequest} className="flex items-center gap-2 hover:opacity-80 transition-opacity shrink-0" title={session.isReview && session.completedAt ? t("qbank.results.backToResults") : t("qbank.session.backToHub")}>
          <div className="size-9 rounded-lg bg-primary-foreground/15 flex items-center justify-center shrink-0">
            <GraduationCap className="size-4" />
          </div>
          <span className="hidden sm:inline text-sm font-semibold tracking-tight">{t("nav.qbank")}</span>
        </button>

        <div className="h-5 w-px bg-primary-foreground/20 hidden sm:block" />

        <div className="hidden sm:flex items-center gap-2 text-xs opacity-90">
          <span className="font-medium">{activeItem.title}</span>
          <span className="opacity-50">·</span>
          <span>{session.mode === "timed" ? t("qbank.session.timedMode") : t("qbank.session.tutorMode")}</span>
        </div>

        <button
          onClick={() => { haptic("selection"); onNavMobileChange(!navOpenMobile); }}
          data-walkthrough="qbank-nav-mobile"
          className={`lg:hidden size-9 rounded-lg flex items-center justify-center me-1 shrink-0 transition-colors ${
            navOpenMobile
              ? "bg-primary-foreground/30 ring-1 ring-inset ring-primary-foreground/40"
              : "bg-primary-foreground/15 hover:bg-primary-foreground/25"
          }`}
          title={t("qbank.home.questionNavigator")}
          aria-label={t("qbank.home.questionNavigator")}
          aria-pressed={navOpenMobile}
        >
          <ListChecks className="size-4" />
        </button>

        <div
          className="flex-1 min-w-0 overflow-hidden flex items-center justify-center"
          role="status"
          aria-live="polite"
          aria-label={t("qbank.session.question", { n: session.current + 1, total: session.questions.length })}
        >
          <div className="min-w-0 flex items-center gap-2">
            <span className="hidden sm:block text-sm font-semibold tracking-wide truncate">
              {t("qbank.session.question", { n: session.current + 1, total: session.questions.length })}
            </span>
            <span className="sm:hidden text-xs font-semibold tabular-nums whitespace-nowrap" aria-hidden="true">
              {session.current + 1}/{session.questions.length}
            </span>
            {readonly && (
              <span className="hidden sm:inline-flex text-2xs font-semibold uppercase tracking-wider px-2 py-0.5 rounded-full bg-primary-foreground/15 text-primary-foreground/80">
                {t("qbank.review.title")}
              </span>
            )}
          </div>
        </div>

        {/* Quiz settings button — opens the full settings panel in every mode.
            A running timed attempt locks the settings that would change it
            mid-flight (see src/lib/osler/exam-settings.ts), so the button
            itself no longer has to disappear. */}
        {!preview && (
          <button
            data-walkthrough="qbank-settings"
            onClick={onToggleQuizSettings}
            className={`size-9 rounded-lg flex items-center justify-center transition-colors shrink-0 ${
              readonly ? "me-1.5 sm:me-2" : ""
            } ${
              quizSettingsOpen
                ? "bg-primary-foreground/30 ring-1 ring-inset ring-primary-foreground/40"
                : "bg-primary-foreground/15 hover:bg-primary-foreground/25"
            }`}
            title={t("qbank.settings.title")}
            aria-label={t("qbank.settings.title")}
            aria-pressed={quizSettingsOpen}
          >
            <Sliders className="size-3.5" />
          </button>
        )}

        {!readonly && !preview && (
          <div className="flex items-center gap-1">
            <QBankTimer key={session.startedAt} session={session} onExpire={onTimeUp} />
            {!session.examAttempt && (
              <button
                onClick={togglePause}
                aria-pressed={isPausedOrLocked}
                className="size-9 rounded-lg bg-primary-foreground/15 hover:bg-primary-foreground/25 flex items-center justify-center transition-colors shrink-0"
                title={isPausedOrLocked ? t("qbank.session.resume") : t("qbank.session.pause")}
                aria-label={isPausedOrLocked ? t("qbank.session.resume") : t("qbank.session.pause")}
              >
                {isPausedOrLocked ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
              </button>
            )}
          </div>
        )}

        {/* Annotation tools (highlighter + notes). The highlighter rides
            along even in timed/proctored attempts — highlighting the stem is
            honest work; notes stay barred in exam mode. */}
        {!readonly && !preview && (
          <div className="flex items-center gap-1.5 sm:gap-2" data-walkthrough="qbank-annotate">
            {/* Unified highlighter: colors + eraser tool */}
            <HighlighterToolbar
              tone="header"
              control={{
                tool,
                color,
                count: currentHighlights.length,
                onToolChange: setTool,
                onColorChange: setColor,
                onClearAll: onHighlightClearAll,
              }}
            />

            {/* Notes button — opens notes sidebar (replaces sticky notes).
                Calculator/lab-values/host-artifact sheets remain exam rules. */}
            {!isExamMode && (
              <button
                onClick={onToggleNotes}
                className={`size-9 rounded-lg flex items-center justify-center transition-colors shrink-0 ${
                  notesOpen
                    ? "bg-primary-foreground/30 ring-1 ring-inset ring-primary-foreground/40"
                    : "bg-primary-foreground/15 hover:bg-primary-foreground/25"
                }`}
                title={t("qbank.notes.title")}
                aria-label={t("qbank.notes.title")}
                aria-pressed={notesOpen}
              >
                <NotebookPen className="size-3.5" />
              </button>
            )}
          </div>
        )}
      </header>

      {/* ── Body: Question panel ─────────────────────────────────────────── */}
      <div className="flex flex-1 min-h-0 relative">

        {/* Question navigator — mobile bottom sheet (shadcn, no backdrop
            blur). Slides up natively, respects safe areas, and gives the
            whole palette to the fingers. Desktop keeps the left strip. */}
        <QuestionNavigatorSheet
          open={navOpenMobile}
          onOpenChange={onNavMobileChange}
          session={session}
          answeredCount={answeredCount}
          flaggedCount={flaggedCount}
          correctCount={correctCount}
          incorrectCount={incorrectCount}
          progressPct={progressPct}
          onJumpTo={onJumpTo}
          onEndTest={onFinish}
          readonly={readonly}
        />

        {/* Simple question navigator (left strip) — desktop pointers only.
            Tablets use the bottom-sheet navigator like phones (see above):
            the 40px strip buttons are finger-hostile and the sheet gives the
            whole palette to the fingers. */}
        <div className="hidden lg:flex flex-col w-12 shrink-0 border-e border-border bg-sidebar" data-walkthrough="qbank-nav-strip">
          <div className="flex-1 overflow-y-auto osler-scroll p-1 space-y-0.5">
            {session.questions.map((_, i) => {
              const isCurrent = i === session.current;
              const isFlagged = session.flagged[i];
              const isRevealed = session.revealed[i];
              const isAnswered = questionIsAnswered(session, session.questions[i], i);
              const isCorrect = questionIsCorrect(session, session.questions[i], i);
              const isIncorrect = isRevealed && !isCorrect;
              let bg = "bg-sidebar text-muted-foreground border-transparent";
              if (isCurrent) bg = "ring-2 ring-primary bg-sidebar-accent text-foreground";
              // A flagged question keeps the amber, but a DASHED border still
              // says "not answered" — the flag must not hide what is owed.
              else if (isFlagged) bg = isExamAttempt && !isAnswered
                ? "bg-warning/15 text-warning border-warning/30 border-dashed"
                : "bg-warning/15 text-warning border-warning/30";
              else if (isRevealed && isCorrect) bg = "bg-success/15 text-success border-success/30";
              else if (isRevealed && isIncorrect) bg = "bg-destructive/15 text-destructive border-destructive/30";
              else if (isAnswered) bg = "bg-primary/15 text-primary-bright border-primary/30";
              // Exam attempt: nothing is revealed mid-attempt, so an
              // unanswered question gets its own visible state — the student
              // must be able to spot what is still owed before submitting.
              // Cyan + dashed, never the destructive red: red is the app's
              // graded-wrong answer, and it must not accuse an unanswered
              // question of a mistake the student hasn't made yet.
              else if (isExamAttempt) bg = "bg-info-soft text-info border-info/30 border-dashed";
              return (
                <button
                  key={i}
                  onClick={() => onJumpTo(i)}
                  className={cn(
                    "w-full aspect-square rounded-md text-2xs font-semibold border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
                    bg,
                  )}
                  title={t("qbank.nav.jumpTo", { n: i + 1 })}
                  aria-label={t("qbank.nav.jumpTo", { n: i + 1 })}
                >
                  {i + 1}
                </button>
              );
            })}
          </div>
        </div>

        {/* Center — Question panel */}
        <main ref={questionBodyRef} className="flex-1 min-w-0 flex flex-col bg-background">
          <AnimatePresence>
            {isPausedOrLocked && !readonly && (
              <Motion.div
                initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
                className="absolute inset-0 z-30 bg-background/95 flex items-center justify-center"
              >
                <div className="text-center max-w-md">
                  <div className="size-16 rounded-full bg-warning/15 border-2 border-warning/30 flex items-center justify-center mx-auto mb-4">
                    <Pause className="size-7 text-warning" />
                  </div>
                  <h3 className="text-xl font-semibold tracking-tight text-foreground">{t("qbank.home.testPaused")}</h3>
                  <p className="text-sm text-muted-foreground mt-2">
                    {t("qbank.home.testPausedDesc")}
                  </p>
                  {/* The pause overlay covers the header, so repeat the frozen
                      countdown here — the clock the exam will resume from. */}
                  {isExamMode && session.timeEndsAt != null && (
                    <div className="mt-4 mb-6 inline-flex items-center gap-2 rounded-lg bg-warning/15 border border-warning/30 px-3 py-1.5 text-warning">
                      <Clock className="size-4 shrink-0" />
                      <span className="text-base font-semibold tabular-nums">
                        {formatTime(Math.max(0, Math.ceil((session.timeEndsAt - (session.pauseStartedAt ?? Date.now())) / 1000)))}
                      </span>
                      <span className="text-xs">{t("qbank.session.timeRemaining")}</span>
                    </div>
                  )}
                  <div className={cn("flex flex-col sm:flex-row gap-2 sm:justify-center", !isExamMode && "mt-6")}>
                    <Button onClick={togglePause} variant="default">
                      <Play className="size-4 me-2" /> {t("qbank.home.resumeTest")}
                    </Button>
                    <Button onClick={() => { haptic("warning"); onSaveAndExit(); }} variant="outline">
                      <LogOut className="size-4 me-2" /> {t("qbank.home.saveAndExit")}
                    </Button>
                  </div>
                </div>
              </Motion.div>
            )}
          </AnimatePresence>

          {/* Mobile tab switcher — phones AND tablets in split mode. Always
              mounted while the split layout is active (never gated on
              `submitted`) so solved↔unsolved navigation can't pop the bar
              and shift the gallery. The answer tab dims until submit; the
              active indicator slides between tabs on a shared layoutId. */}
          {isSplitMode && (
            <div className="lg:hidden flex border-b border-border bg-muted/30" role="tablist" aria-label={qIsWritten ? t("qbank.session.gradingTab") : t("qbank.session.explanation")}>
              <button
                role="tab"
                aria-selected={mobileTutorTab === "question"}
                onClick={() => { haptic("selection"); setMobileTutorTab("question"); }}
                className={cn(
                  "relative flex-1 min-h-[44px] flex items-center justify-center py-2.5 text-xs font-medium transition-colors",
                  mobileTutorTab === "question" ? "text-primary" : "text-muted-foreground"
                )}
              >
                {t("qbank.session.questionTab")}
                {mobileTutorTab === "question" && (
                  <Motion.span layoutId="qbank-tutor-tab" transition={tabIndicator} className="absolute inset-x-0 -bottom-px h-0.5 bg-primary" />
                )}
              </button>
              <button
                role="tab"
                aria-selected={mobileTutorTab === "answer"}
                aria-disabled={!submitted}
                onClick={() => {
                  if (!submitted) { haptic("error"); return; }
                  haptic("selection");
                  setMobileTutorTab("answer");
                }}
                className={cn(
                  "relative flex-1 min-h-[44px] flex items-center justify-center py-2.5 text-xs font-medium transition-colors",
                  mobileTutorTab === "answer" ? "text-primary" : "text-muted-foreground",
                  !submitted && "opacity-50"
                )}
              >
                {qIsWritten ? t("qbank.session.gradingTab") : t("qbank.session.explanation")}
                {mobileTutorTab === "answer" && (
                  <Motion.span layoutId="qbank-tutor-tab" transition={tabIndicator} className="absolute inset-x-0 -bottom-px h-0.5 bg-primary" />
                )}
              </button>
            </div>
          )}

          {/* touch-action:pan-y — the browser must never own horizontal
              pans here, or native handling fights the JS-driven swipeX and
              the drag feels sluggish and rubbery (Apple §2: one owner per
              gesture). Vertical stays with the inner snap galleries
              (touch-action:none wins for touches starting inside them). */}
          <div
            ref={(el) => {
              tabSwipeRef.current = el;
              splitContainerRef.current = el;
            }}
            className={cn(
              "flex-1 min-h-0 osler-qbank-split [touch-action:pan-y]",
              isSplitMode ? (isMobile ? "overflow-hidden" : "flex flex-row") : "flex flex-col"
            )}
          >
            {q ? (
              <>
                {/* Carousel wrapper — on mobile in split mode this is a
                    horizontal Motion.div driven by swipeX; on desktop it's
                    contents (transparent to layout). */}
                <Motion.div
                  style={mobileTabsActive ? { x: swipeX } : undefined}
                  className={mobileTabsActive ? "flex h-full" : "contents"}
                >
                  {/* Question column.
                      On mobile in split mode: full-width inside the carousel.
                      On desktop in split mode: resizable via the divider
                      (persisted splitRatio, default 55%).
                      In continuous mode: full-width, single column.
                      Always mounted with stable width — solved↔unsolved only
                      swaps panel content, never the structure. */}
                  <Motion.div
                    className={cn(
                      "osler-qbank-qcol",
                      contentRtl && "osler-content-ar",
                      isSplitMode
                        ? mobileTabsActive ? "w-full flex-none" : "border-e border-border"
                        : "flex-1",
                      "flex flex-col min-h-0"
                    )}
                    style={
                      desktopSplit
                        ? {
                            // Before the container is measured the share is
                            // still known as a percentage — the pixel form
                            // needs the measurement, and a 0-width column
                            // would flash.
                            width: splitWidth > 0 ? proxQcolWidthPx : `${splitRatio * 100}%`,
                          }
                        : undefined
                    }
                  >
                      <div className={cn("flex-1 min-h-0 flex flex-col px-4 sm:px-6", isSplitMode ? "py-4" : "lg:px-8 py-6", contentAlignClass)}>
                      {scrolling ? (
                        /* The vertical snap gallery, exactly as it was: one
                           question per page, swiped or wheeled through. */
                        <VerticalSnapGallery
                          items={session.questions}
                          currentIndex={session.current}
                          onNavigateNext={goNext}
                          onNavigatePrev={goPrev}
                          disabled={!canSwipeQuestion}
                          rtl={contentRtl}
                          threshold={90}
                          className="flex-1 min-h-0 w-full"
                          cardClassName="w-full h-full"
                          renderItem={(_item, idx, interactive) =>
                            renderQuestionContent(idx, interactive)
                          }
                        />
                      ) : (
                        /* Scrolling off: ONE question on screen, and the next
                           and previous buttons are the only way through it.
                           The question scrolls itself (the wheel and a
                           finger both work) — nothing pages under the
                           pointer. */
                        <div key={session.current} className="flex-1 min-h-0 w-full">
                          {renderQuestionContent(session.current, true, "pan-y")}
                        </div>
                      )}
                    </div>
                  </Motion.div>

                  {/* Right column: explanation / evaluation (split-screen in tutor mode only).
                      In continuous mode the explanation is rendered inside each
                      page by renderQuestionContent — not here.

                      On mobile in split mode this column is full-width and
                      contains a VerticalSnapGallery so the user can swipe
                      vertically to see the next/prev question's explanation.
                      On desktop it's a scrollable column filling the space
                      beside the resizable question column. */}
                  {/* Desktop split divider — pointer-draggable (1:1 follow with
                      capture so the drag never loses the pointer), keyboard
                      adjustable, double-click resets. Mounted on desktop only;
                      phones/tablets keep the 2-tab carousel. */}
                  {desktopSplit && (proxExpanded ? (
                    <div
                      role="separator"
                      aria-orientation="vertical"
                      aria-label={t("qbank.session.resizeSplit")}
                      aria-valuemin={30}
                      aria-valuemax={75}
                      aria-valuenow={Math.round(splitRatio * 100)}
                      tabIndex={0}
                      onPointerDown={(e) => {
                        e.preventDefault();
                        e.currentTarget.setPointerCapture(e.pointerId);
                        const v = splitFromClientX(e.clientX);
                        if (v != null) {
                          splitValueRef.current = v;
                          setSplitDrag(v);
                        }
                      }}
                      onPointerMove={(e) => {
                        if (splitValueRef.current == null) return;
                        const v = splitFromClientX(e.clientX);
                        if (v != null) {
                          splitValueRef.current = v;
                          setSplitDrag(v);
                        }
                      }}
                      onPointerUp={() => {
                        const v = splitValueRef.current;
                        splitValueRef.current = null;
                        setSplitDrag(null);
                        if (v != null) persistSplit(v);
                      }}
                      onPointerCancel={() => {
                        splitValueRef.current = null;
                        setSplitDrag(null);
                      }}
                      onDoubleClick={() => {
                        haptic("selection");
                        splitValueRef.current = null;
                        setSplitDrag(null);
                        persistSplit(0.55);
                      }}
                      onKeyDown={(e) => {
                        const step = (e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0) * (contentRtl ? -1 : 1) * 0.02;
                        if (step !== 0) {
                          e.preventDefault();
                          haptic("selection");
                          const next = Math.min(0.75, Math.max(0.3, splitRatio + step));
                          setSplitDrag(null);
                          persistSplit(next);
                        } else if (e.key === "Home") {
                          e.preventDefault();
                          haptic("selection");
                          setSplitDrag(null);
                          persistSplit(0.55);
                        }
                      }}
                      // z-10 is the fix, not decoration. The box overlaps each
                      // neighbour by 4px (-mx-1) and the visible 1px line is
                      // drawn at this box's own centre (left-1/2), which is
                      // exactly the pixel the explanation column paints over:
                      // it comes later in DOM order, so it won the hit test and
                      // the drawn line was never grabbable - only the left 4px
                      // of this box was. Lifting the separator above its
                      // neighbours makes the drawn line the line the pointer
                      // hits. It paints nothing of its own, so nothing moves.
                      // The ::before is a transparent hit extension: the box
                      // stays 8px wide (geometry untouched) while the pointer
                      // gets 16px centred on the line, which is the touch
                      // target a drag handle needs.
                      className="group/split relative z-10 w-2 -mx-1 shrink-0 cursor-col-resize outline-none focus-visible:ring-2 focus-visible:ring-primary/40 rounded-sm before:absolute before:inset-y-0 before:-inset-x-1 before:content-['']"
                      style={{ touchAction: "none" }}
                    >
                      <div
                        aria-hidden
                        className={
                          isSplitDragging
                            ? "absolute inset-y-0 left-1/2 -translate-x-1/2 w-0.5 rounded-full bg-primary"
                            : "absolute inset-y-0 left-1/2 -translate-x-1/2 w-px rounded-full bg-border group-hover/split:bg-primary/50 transition-colors"
                        }
                      />
                    </div>
                  ) : (
                    <div aria-hidden className={proximityEnabled ? "w-0 shrink-0 opacity-0" : "w-2 -mx-1 shrink-0"} />
                  ))}
                  {isSplitMode && (
                    <Motion.div
                      ref={proximityEnabled ? proximityAcolRef : undefined}
                      className={cn(
                        "osler-qbank-acol relative",
                        mobileTabsActive
                          ? "w-full flex-none"
                          : proxExpanded ? "flex-1 min-w-0" : "flex-none",
                        "flex flex-col min-h-0",
                        // Proximity mode: the column holds NO surface of its
                        // own — the panel carries it, and the rail strip
                        // carries it while the panel is away. A surface here
                        // would show as a growing band between the question
                        // column and the arriving panel.
                        proximityEnabled ? "bg-transparent" : "bg-muted/20",
                        // The panel paints WHOLE: `clip` (not `hidden`) lets
                        // it overflow the column without creating a scroll
                        // container, and the clip margin gives it the room
                        // it needs to render beyond the column's edge.
                        proximityEnabled && "overflow-clip"
                      )}
                      style={
                        mobileTabsActive || !proximityEnabled
                          ? undefined
                          : {
                              // Its width comes from the shared progress, so
                              // the column and the question column trade
                              // space in lockstep.
                              width: proxAcolWidth,
                              flex: "none",
                              overflowClipMargin: `${proxPanelWidth + PROX_RAIL_PX}px`,
                            }
                      }
                    >
                      {/* Folded rail — a slim strip at the inline-end screen
                          edge; expanding slides the explanation panel in from
                          that side as a whole drawer (it is off-screen until
                          it arrives, so it is never clipped or half-drawn).
                          The chevron is the expand affordance for touch
                          devices and keyboard-only users; pointer-follow
                          handles the rest. The panel content renders
                          underneath, inert (the `inert` attribute keeps it
                          out of the focus order and the a11y tree while it
                          is folded away). */}
                      {proximityEnabled && !proxExpanded && (
                        /* A strip pinned to the inline-end edge (absolute,
                           not a flex sibling: the panel below is absolutely
                           positioned, so flex-1 would center only within the
                           top half). pointer-events none on the overlay
                           itself; only the button grabs. It clears as the
                           panel slides over it. */
                        <AnimatePresence initial={false}>
                          <Motion.div
                            key="prox-rail-toggle"
                            /* Pinned to the column's START edge — the side
                               the question column is on, which is where the
                               folded rail sits. The panel slides in over it
                               and covers the handle as it arrives. */
                            className="absolute inset-y-0 start-0 w-9 flex items-center justify-center pointer-events-none"
                            initial={{ opacity: 0 }}
                            animate={{ opacity: 1 }}
                            exit={{ opacity: 0 }}
                            transition={{ duration: 0.1 }}
                          >
                            <Button
                              variant="ghost"
                              size="icon"
                              className="pointer-events-auto"
                              aria-label={t("qbank.session.proximityExpand")}
                              title={t("qbank.session.proximityExpand")}
                              // onMouseDown alone left touch, Pencil and
                              // keyboard activation without a working handle.
                              // The Button's native click covers all three.
                              onClick={() => { haptic("selection"); proximity.toggle(); }}
                            >
                              <PanelRightOpen className={cn("size-4", contentRtl && "-scale-x-100")} />
                            </Button>
                          </Motion.div>
                        </AnimatePresence>
                      )}
                      {/* The panel content — the box that SLIDES.
                          In proximity mode it is absolutely positioned at the
                          column's inline-end edge with a CONSTANT width, and
                          the column (overflow-hidden) is its clip: the content
                          never resizes, it travels in from the side. Its
                          leading edge stays flush with the question column
                          through the whole travel, so it arrives from the edge
                          rather than being resized (Apple §7: enter and exit
                          along the same path). Without proximity the wrapper
                          generates no box (`contents`), so the plain split
                          lays out exactly as before. */}
                      <Motion.div
                        className={
                          proximityEnabled && splitWidth > 0
                            ? "absolute inset-y-0 end-0 flex min-h-0 flex-col bg-muted/20"
                            : "contents"
                        }
                        // The slide is a transform (compositor-only, Apple §11)
                        // driven by the SAME progress as the two columns, so
                        // the panel's leading edge stays flush with the
                        // question column through the whole travel. MotionConfig
                        // makes it instant when the user turns animations off.
                        style={
                          proximityEnabled && splitWidth > 0
                            ? {
                                width: proxPanelWidth,
                                x: proxPanelX,
                                // The width only changes when the split
                                // itself is resized; it rides the same window
                                // so the panel never drifts out of the column.
                                transition: splitAnimated && !isSplitDragging
                                  ? `width ${proxMs}ms ${MOTION_EASE_CSS}`
                                  : "none",
                              }
                            : undefined
                        }
                        inert={proximityEnabled && !proxExpanded ? true : undefined}
                      >
                      {mobileTabsActive ? (
                        <div className="flex-1 min-h-0 flex flex-col">
                          {scrolling ? (
                            <VerticalSnapGallery
                              items={session.questions}
                              currentIndex={session.current}
                              onNavigateNext={goNext}
                              onNavigatePrev={goPrev}
                              disabled={!canSwipeQuestion}
                              rtl={contentRtl}
                              threshold={90}
                              className="flex-1 min-h-0 w-full"
                              cardClassName="w-full h-full"
                              renderItem={(_item, idx) => renderMobileExplanation(idx)}
                            />
                          ) : (
                            /* Scrolling off: one explanation on screen — the
                               next/previous buttons are the only way to
                               another question, here as everywhere else. */
                            <div key={session.current} className="h-full overflow-y-auto osler-scroll p-2 pb-6" style={{ touchAction: "pan-y" }}>
                              {renderMobileExplanation(session.current)}
                            </div>
                          )}
                        </div>
                      ) : !submitted ? (
                        <div className="flex-1 flex items-center justify-center p-6 text-sm text-muted-foreground">
                          {t("qbank.session.selectOne")}
                        </div>
                      ) : (
                        <div className="flex-1 overflow-y-auto osler-scroll">
                          <div className="px-4 sm:px-6 py-4">
                            {qIsWritten ? (
                              <WrittenEvaluationPanel
                                draft={writtenDraft}
                                question={q}
                                rubricState={rubricState}
                                item={activeItem}
                                lang={activeItem.lang ?? "en"}
                                highlights={currentHighlights}
                                onRubricToggle={(idx) => onRubricToggle(q.id, idx)}
                                onPassFail={(v) => {
                                  const ev = writtenDraft.evaluation;
                                  if (!ev) {
                                    const manual = createManualEvaluation(writtenDraft.text, (photoImages[q.id]?.length ?? 0) > 0);
                                    manual.manualVerdict = v;
                                    manual.passed = v === "pass";
                                    onWrittenDraftChange(q.id, {
                                      ...writtenDraft,
                                      submitted: true,
                                      evaluation: manual,
                                    });
                                  } else {
                                    onWrittenDraftChange(q.id, {
                                      ...writtenDraft,
                                      evaluation: { ...ev, manualVerdict: v, passed: v === "pass" },
                                    });
                                  }
                                }}
                                onChildPassFail={(childIdx, v) => {
                                  const childEvals = [...(writtenDraft.childEvaluations ?? [])];
                                  const ev = childEvals[childIdx];
                                  if (ev) {
                                    childEvals[childIdx] = { ...ev, manualVerdict: v, passed: v === "pass" };
                                    onWrittenDraftChange(q.id, { ...writtenDraft, childEvaluations: childEvals });
                                  }
                                }}
                              />
                            ) : (
                              <ExplanationCard q={q} selected={selected} nonMcq={!isMCQ} highlights={currentHighlights} packUid={activeItem.uid} questionIdx={session.current} lang={activeItem.lang ?? "en"} item={activeItem} />
                            )}
                          </div>
                        </div>
                      )}
                      </Motion.div>
                    </Motion.div>
                  )}
                </Motion.div>
              </>
            ) : (
              <div className="flex-1 flex items-center justify-center py-16">
                <div className="text-center">
                  <div className="size-10 border-2 border-primary/30 border-t-primary rounded-full animate-spin mx-auto" />
                  <p className="text-sm text-muted-foreground mt-3">{t("qbank.session.loading")}</p>
                </div>
              </div>
            )}
          </div>

          {/* Bottom action bar — desktop pointers only (tablets get the
              compact touch bar below: 40px targets + tools sheet). */}
          <footer className="hidden lg:flex border-t border-border bg-card px-4 sm:px-6 py-2.5 items-center gap-2 shrink-0">
            <Button variant="outline" size="sm" onClick={goPrev} disabled={session.current === 0} className="h-9 rounded-lg">
              <PrevChevron className="size-4 me-1" /> {t("common.previous")}
            </Button>

            <div className="flex-1" />

            {!readonly && !preview && (
              <>
                <div className="flex items-center gap-1" data-walkthrough="qbank-tools">
                  {/* Tooltips carry the live key, so the binding is visible
                      where the tool is used instead of only in a help modal.
                      Exam mode inhibits AI, notes and article search —
                      calculator and lab values stay available. */}
                  <ToolButton onClick={onToggleCalculator} icon={CalcIcon} active={calculatorOpen} title={withKey(t("qbank.session.calculator"), bindings["qbank.calculator"])} />
                  <ToolButton onClick={onToggleLabValues} icon={FlaskConical} active={labValuesOpen} title={withKey(t("qbank.session.labValues"), bindings["qbank.labValues"])} />
                  {!isExamMode && (
                    <ToolButton onClick={onToggleAiAssistant} icon={Sparkles} active={aiAssistantOpen} title={withKey(t("qbank.session.aiAssistant"), bindings["qbank.aiAssistant"])} />
                  )}
                  {!isPhone && !isExamMode && (
                    <ToolButton
                      onClick={() => { haptic("light"); setArticlePickerOpen(true); }}
                      icon={BookOpen}
                      title={t("qbank.session.openArticle")}
                    />
                  )}
                  <ToolButton onClick={() => setShowShortcuts((s) => !s)} icon={Keyboard} active={showShortcuts} title={t("qbank.session.keyboardShortcuts")} />
                </div>

                <div className="h-5 w-px bg-border mx-1 hidden sm:block" aria-hidden="true" />
              </>
            )}

            <Button
              variant="outline" size="sm" onClick={flagWithHaptic}
              data-walkthrough="qbank-flag"
              className={cn(`h-9 min-w-9 rounded-lg`, session.flagged[session.current] && "border-warning bg-warning-soft text-warning hover:bg-warning-soft hover:text-warning hover:border-warning")}
              title={session.flagged[session.current] ? t("qbank.session.unflagQuestion") : t("qbank.session.flagForReview")}
            >
              <Flag className={`size-4 ${session.flagged[session.current] ? "fill-warning text-warning" : ""}`} />
              <span className="hidden sm:inline ms-1">{session.flagged[session.current] ? t("qbank.session.flagged") : t("qbank.session.flag")}</span>
            </Button>

            {!preview && <Button
              variant="outline" size="sm"
              data-walkthrough="qbank-reporting"
              onClick={() => { haptic("light"); setReportOpen(true); }}
              className="h-9 min-w-9 rounded-lg"
              title={t("support.reportQuestion")}
            >
              <MessageSquareWarning className="size-4" />
              <span className="hidden lg:inline ms-1">{t("support.reportShort")}</span>
            </Button>}

            {!readonly && (
              <>
                <div className="h-5 w-px bg-border mx-1 hidden sm:block" aria-hidden="true" />

                {!isExamMode && !submitted && isMCQ && !(quizSettingsState.autoSubmit && session.mode === "tutor") && (
                  <Button size="sm" onClick={submitWithHaptic} disabled={!canSubmit} className="h-9 rounded-lg">
                    {t("qbank.session.submitAnswer")}
                  </Button>
                )}
                {!isExamMode && !submitted && !isMCQ && !qIsWritten && (
                  <Button size="sm" onClick={submitWithHaptic} className="h-9 rounded-lg">
                    {session.engine === "flashcard" ? t("qbank.session.revealAnswer") : t("qbank.session.submitSelfGrade")}
                  </Button>
                )}
                {submitted && session.mode === "tutor" && quizSettingsState.allowRetry && (
                  <Button variant="outline" size="sm" onClick={onRetry} className="h-9 rounded-lg" title={withKey(t("qbank.session.retryQuestion"), "qbank.retry")}>
                    <RotateCcw className="size-4 me-1" />
                    <span className="hidden sm:inline">{t("qbank.session.retry")}</span>
                  </Button>
                )}
              </>
            )}

            {/* Proximity sidebar manual toggle — collapse/expand for touch
                devices and pointer-free users; the mouse path needs it only
                as a convenience. Outline = expandable state pin. */}
            {proximityEnabled && (
              <Button
                variant="outline" size="icon" onClick={proximity.toggle}
                className={`size-9 rounded-lg shrink-0 osler-touch-target ${!proxExpanded ? "border-primary/40 text-primary" : ""}`}
                title={proxExpanded ? t("qbank.session.proximityCollapse") : t("qbank.session.proximityExpand")}
                aria-label={proxExpanded ? t("qbank.session.proximityCollapse") : t("qbank.session.proximityExpand")}
              >
                {proxExpanded ? <PanelRightClose className={cn("size-4", contentRtl && "-scale-x-100")} /> : <PanelRightOpen className={cn("size-4", contentRtl && "-scale-x-100")} />}
              </Button>
            )}

            <Button
              size="sm" onClick={goNext} data-walkthrough="qbank-next"
              className="h-9 rounded-lg"
              variant={readonly ? "default" : isLast ? "destructive" : "default"}
              title={isLast && !readonly ? withKey(t("qbank.session.endTest"), "qbank.endTest") : undefined}
            >
              {readonly ? (
                <>{isLast ? t("qbank.review.exit") : t("common.next")} <NextChevron className="size-4 ms-1" /></>
              ) : isLast ? (
                <>{t("qbank.session.endTest")} <NextChevron className="size-4 ms-1" /></>
              ) : submitted && session.mode === "tutor" ? (
                <>{t("qbank.session.nextQuestion")} <NextChevron className="size-4 ms-1" /></>
              ) : (
                <>{t("common.next")} <NextChevron className="size-4 ms-1" /></>
              )}
            </Button>
          </footer>

          {/* Bottom action bar — touch (phones + tablets, full tool parity
              via the tools sheet).
              Extra bottom padding (pb-[env+0.5rem]) ensures the action buttons
              clear the iOS home indicator with breathing room. */}
          <footer className="lg:hidden border-t border-border bg-card px-3 pt-2 pb-[min(max(env(safe-area-inset-bottom,0px),0.75rem),2.5rem)] flex items-center gap-1.5 shrink-0 osler-tap-none">
            <Button
              variant="outline" size="icon"
              onClick={goPrev} disabled={session.current === 0}
              className="size-10 rounded-lg shrink-0 osler-touch-target"
              title={t("common.previous")}
            >
              <PrevChevron className="size-4" />
            </Button>

            <Button
              variant="outline" size="icon"
              onClick={flagWithHaptic}
              data-walkthrough="qbank-flag"
              className={`size-10 rounded-lg shrink-0 osler-touch-target ${session.flagged[session.current] ? "border-warning bg-warning-soft text-warning hover:bg-warning-soft hover:text-warning hover:border-warning" : ""}`}
              title={session.flagged[session.current] ? t("qbank.session.unflagShort") : t("qbank.session.flag")}
            >
              <Flag className={`size-4 ${session.flagged[session.current] ? "fill-warning text-warning" : ""}`} />
            </Button>

            {!preview && <Button
              variant="outline" size="icon"
              onClick={() => { haptic("light"); setReportOpen(true); }}
              data-walkthrough="qbank-reporting"
              className="size-10 rounded-lg shrink-0 osler-touch-target"
              title={t("support.reportQuestion")}
              aria-label={t("support.reportQuestion")}
            >
              <MessageSquareWarning className="size-4" />
            </Button>}

            {!readonly && !preview && (
              <>
                {/* Tools menu for mobile - bottom sheet with tool shortcuts
                    + inline article picker. A sheet (not a popover) so it
                    slides up natively, respects safe areas, and never clips
                    against the viewport edge. In exam mode it hosts only the
                    allowed tools (calculator, lab values). */}
                <Sheet open={toolsOpen} onOpenChange={setToolsOpen}>
                  <SheetTrigger asChild>
                    <Button
                      variant="outline" size="icon"
                      onClick={() => { haptic("selection"); setToolsOpen(true); }}
                      data-walkthrough="qbank-tools"
                      className="size-10 rounded-lg shrink-0 osler-touch-target"
                      title={t("qbank.session.tools")}
                      aria-label={t("qbank.session.tools")}
                    >
                      <Wrench className="size-4" />
                    </Button>
                  </SheetTrigger>
                  <SwipeableSheetContent
                    onClose={() => setToolsOpen(false)}
                    className="px-0 pt-0 pb-[min(max(env(safe-area-inset-bottom,0px),0.75rem),2.5rem)] data-[state=open]:duration-200 data-[state=closed]:duration-150"
                  >
                    <SheetHeader className="flex-row items-center justify-between gap-2 px-4 pt-2.5 pb-1">
                      <SheetTitle className="flex items-center gap-2 text-sm font-semibold">
                        <span className="size-7 rounded-lg bg-primary/10 border border-primary/20 text-primary flex items-center justify-center shrink-0">
                          <Wrench className="size-4" />
                        </span>
                        {t("qbank.session.tools")}
                      </SheetTitle>
                    </SheetHeader>
                    <div className="px-2">
                      <SessionToolRow
                        icon={CalcIcon}
                        label={t("qbank.session.calculator")}
                        active={calculatorOpen}
                        onClick={() => { haptic("light"); setToolsOpen(false); onToggleCalculator(); }}
                      />
                      <SessionToolRow
                        icon={FlaskConical}
                        label={t("qbank.session.labValues")}
                        active={labValuesOpen}
                        onClick={() => { haptic("light"); setToolsOpen(false); onToggleLabValues(); }}
                      />
                      {!isExamMode && (
                        <SessionToolRow
                          icon={Sparkles}
                          label={t("qbank.session.aiAssistant")}
                          active={aiAssistantOpen}
                          onClick={() => { haptic("light"); setToolsOpen(false); onToggleAiAssistant(); }}
                        />
                      )}
                      {!isExamMode && (
                        <SessionToolRow
                          icon={NotebookPen}
                          label={t("qbank.notes.title")}
                          active={notesOpen}
                          onClick={() => { haptic("light"); setToolsOpen(false); onToggleNotes(); }}
                        />
                      )}
                      {submitted && session.mode === "tutor" && quizSettingsState.allowRetry && (
                        <SessionToolRow
                          icon={RotateCcw}
                          label={t("qbank.session.retry")}
                          onClick={() => { haptic("light"); setToolsOpen(false); onRetry(); }}
                        />
                      )}

                      {!isExamMode && (
                        <div className="mt-1 border-t border-border pt-3 pb-1 px-1">
                          <div className="flex items-center gap-2 px-2 pb-1.5 text-2xs uppercase tracking-wider text-muted-foreground font-medium">
                            <BookOpen className="size-3.5" />
                            {t("qbank.session.openArticle")}
                          </div>
                          <div className="max-h-56 overflow-y-auto osler-scroll">
                            {articleTree.length === 0 ? (
                              <p className="px-2 py-2 text-sm text-muted-foreground">
                                {t("qbank.session.noArticles")}
                              </p>
                            ) : (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="w-full"
                                onClick={() => { haptic("light"); setToolsOpen(false); setArticlePickerOpen(true); }}
                              >
                                {t("qbank.session.openArticle")}
                              </Button>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  </SwipeableSheetContent>
                </Sheet>

                <Dialog open={articlePickerOpen} onOpenChange={setArticlePickerOpen}>
                  <DialogContent className="flex h-[min(32rem,80dvh)] max-w-3xl flex-col overflow-hidden p-0">
                    <DialogHeader className="shrink-0 border-b border-border px-4 py-3 safe-pt">
                      <DialogTitle>{t("qbank.session.openArticle")}</DialogTitle>
                    </DialogHeader>
                    <div className="flex min-h-0 flex-1">
                      <div className="w-56 shrink-0 overflow-y-auto border-e border-border bg-muted/30 osler-scroll p-1">
                        {articleTree.length === 0 ? (
                          <p className="px-2 py-3 text-xs text-muted-foreground">{t("qbank.session.noArticles")}</p>
                        ) : (
                          <FolderTreeNav
                            tree={articleTree}
                            selected={selectedArticleFolder?.uid}
                            onSelect={(node) => {
                              haptic("selection");
                              if (node.items?.length) setArticleFolderUid(node.uid);
                              else { setArticlePickerOpen(false); onOpenArticle(node.uid); }
                            }}
                            className="p-0"
                          />
                        )}
                      </div>
                      <div className="min-w-0 flex-1 overflow-y-auto osler-scroll p-3">
                        {selectedArticleLeaves.length === 0 ? (
                          <p className="text-sm text-muted-foreground">{t("qbank.session.noArticles")}</p>
                        ) : (
                          <div className="grid gap-2 sm:grid-cols-2">
                            {selectedArticleLeaves.map((node) => (
                              <button
                                key={node.uid}
                                type="button"
                                onClick={() => { haptic("light"); setArticlePickerOpen(false); onOpenArticle(node.uid); }}
                                className="rounded-xl border border-border bg-card p-3 text-start transition-[border-color,box-shadow,transform] hover:border-primary/40 hover:shadow-e2 active:scale-[0.99]"
                              >
                                <span className="block truncate text-sm font-semibold">{node.title}</span>
                                {node.description && <span className="mt-1 block line-clamp-2 text-xs text-muted-foreground">{node.description}</span>}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  </DialogContent>
                </Dialog>
              </>
            )}

            {/* Primary action button — fills remaining space */}
            {readonly ? (
              <Button
                size="sm" onClick={goNext}
                variant="default"
                data-walkthrough="qbank-next"
                className="flex-1 h-10 rounded-lg osler-touch-target"
              >
                {isLast ? t("qbank.review.exit") : t("common.next")}
                <NextChevron className="size-4 ms-1" />
              </Button>
            ) : !isExamMode && !submitted && isMCQ && !(quizSettingsState.autoSubmit && session.mode === "tutor") ? (
              <Button
                size="sm" onClick={submitWithHaptic} disabled={!canSubmit}
                data-walkthrough="qbank-next"
                className="flex-1 h-10 rounded-lg osler-touch-target"
              >
                {t("qbank.session.submitAnswer")}
              </Button>
            ) : !isExamMode && !submitted && !isMCQ && !qIsWritten ? (
              <Button
                size="sm" onClick={submitWithHaptic}
                data-walkthrough="qbank-next"
                className="flex-1 h-10 rounded-lg osler-touch-target"
              >
                {session.engine === "flashcard" ? t("qbank.session.revealAnswer") : t("qbank.session.submit")}
              </Button>
            ) : (
              <Button
                size="sm" onClick={goNext}
                variant={isLast ? "destructive" : "default"}
                data-walkthrough="qbank-next"
                className="flex-1 h-10 rounded-lg osler-touch-target"
              >
                {isLast
                  ? t("qbank.session.endTest")
                  : submitted && session.mode === "tutor"
                  ? t("qbank.session.nextQuestion")
                  : t("common.next")}
                <NextChevron className="size-4 ms-1" />
              </Button>
            )}
          </footer>
        </main>
      </div>

      {/* Keyboard shortcuts help */}
      <AnimatePresence>
        {showShortcuts && (
          <Motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
            onClick={() => setShowShortcuts(false)}
          >
            <Motion.div
              initial={{ scale: 0.95, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.95, opacity: 0 }}
              className="bg-card border border-border rounded-xl shadow-e4 max-w-lg w-full p-5 max-h-[80dvh] overflow-y-auto"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between mb-4">
                <h3 className="text-sm font-semibold flex items-center gap-2">
                  <Keyboard className="size-4" />
                  {t("qbank.session.keyboardShortcuts")}
                </h3>
                <button
                  onClick={() => setShowShortcuts(false)}
                  aria-label={t("common.close")}
                  className="size-7 rounded-lg hover:bg-muted flex items-center justify-center"
                >
                  <X className="size-4" />
                </button>
              </div>
              <div className="space-y-2.5">
                {([
                  ["qbank.prev", "qbank.next", null, "qbank.session.shortcut.prev"],
                  ["qbank.answer1", "qbank.answer2", "qbank.answer3", "qbank.session.shortcut.select"],
                  ["qbank.answer4", "qbank.answer5", null, "qbank.session.shortcut.select"],
                  ["qbank.submit", null, null, "qbank.session.shortcut.submit"],
                  ["qbank.flag", null, null, "qbank.session.shortcut.flag"],
                  ...(!isExamMode ? [["qbank.aiAssistant", null, null, "qbank.session.shortcut.ai"] as [string, string | null, string | null, StringKey]] : []),
                  ["qbank.highlight", null, null, "qbank.session.shortcut.highlight"],
                  ["qbank.eraser", null, null, "qbank.session.shortcut.eraser"],
                  ["qbank.strike", null, null, "qbank.session.shortcut.strike"],
                  ["qbank.notes", null, null, "qbank.session.shortcut.notes"],
                  ["qbank.notesNew", null, null, "qbank.session.shortcut.notesNew"],
                  ["qbank.quizSettings", null, null, "qbank.session.shortcut.settings"],
                  ["qbank.calculator", null, null, "qbank.session.shortcut.calculator"],
                  ["qbank.labValues", null, null, "qbank.session.shortcut.labValues"],
                  ["qbank.retry", null, null, "qbank.session.shortcut.retry"],
                  ["qbank.pause", null, null, "qbank.session.shortcut.pause"],
                  ["qbank.endTest", null, null, "qbank.session.shortcut.endTest"],
                  ["qbank.goHome", null, null, "qbank.session.shortcut.goHome"],
                  ["qbank.shortcutsHelp", null, null, "qbank.session.shortcut.help"],
                ] as [string, string | null, string | null, StringKey][]).map(
                  ([first, second, third, descKey]) => (
                    <div key={descKey} className="flex items-center justify-between text-sm">
                      <span className="text-muted-foreground">{t(descKey)}</span>
                      <kbd className="px-2 py-0.5 rounded border border-border bg-muted/50 text-xs font-mono tabular-nums">
                        {first && describeBinding(bindings[first] ?? "")}
                        {second && ` / ${describeBinding(bindings[second] ?? "")}`}
                        {third && ` / ${describeBinding(bindings[third] ?? "")}`}
                      </kbd>
                    </div>
                  ),
                )}
              </div>
            </Motion.div>
          </Motion.div>
        )}
      </AnimatePresence>

      <ReportTicketDialog open={reportOpen} onOpenChange={setReportOpen} source="qbank" context={reportContext} />
      <WalkthroughDialog
        tour="qbank-session"
        open={walkthroughOpen}
        onOpenChange={(nextOpen) => {
          setWalkthroughOpen(nextOpen);
          if (!nextOpen && tourOpenedSettingsRef.current) {
            tourOpenedSettingsRef.current = false;
            // Close, not toggle. The tour's Escape reaches the panel's own
            // Escape handler in the same event, so the panel has already
            // queued "closed"; a batched toggle here computed !false and
            // reopened it one render later, which cancelled the exit after a
            // few pixels. A close is idempotent, so it needs no guard on the
            // prop either - reading `quizSettingsOpen` from the current render
            // is what made the toggle unsafe in the first place.
            onCloseQuizSettings();
          }
        }}
        onAction={(action) => {
          if (action === "open-quiz-settings") {
            if (!quizSettingsOpen) {
              onToggleQuizSettings();
              tourOpenedSettingsRef.current = true;
            }
          } else if (action === "close-quiz-settings") {
            // The panel covers the footer on phones — put it away so the
            // post-settings steps can spotlight their real targets.
            onCloseQuizSettings();
          }
        }}
      />
    </div>
  );
}

