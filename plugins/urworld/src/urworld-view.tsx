"use client";

/*
 * UrWorld — Osler's classic exam-style QBank test runner.
 *
 * The palette and layout in ./urworld.css are Osler's own classic-runner
 * skin, scoped under .urworld-experience. Unlike the rest of Osler this mode
 * does NOT follow the app's oklch theme tokens — the point of the user's
 * choice is the plain, dense exam chrome. Osler's state model, i18n and
 * content rendering are used underneath.
 */

import { readLocal, removeLocal, writeLocal } from "@/lib/osler/local";
import { sessionIsExamMode, settingLockedDuringExam } from "@/lib/osler/exam-settings";
import * as React from "react";
import { ArrowLeft, BarChart3, Clock3, CalendarDays, LayoutTemplate, Moon, Contrast, Highlighter, List, Timer, Type, BookOpen, Zap, Forward, GraduationCap, Loader2 } from "lucide-react";
import { Switch } from "@/components/ui/switch";
import type { QuizView } from "@/components/osler/qbank/quiz-view";
import { MarkdownContent } from "@/components/osler/qbank/markdown-content";
import { questionAssetBase, questionTimeKey, choiceLetter, imageListOf, ContentImageFigure, multiSelectAnswer, questionIsMcq } from "@/components/osler/qbank/shared";
import { rubricLabel } from "@/lib/osler/qbank-pool";
import { questionIsAnswered, questionIsCorrect } from "@/components/osler/qbank/results-analytics";
import { useI18n } from "@/components/osler/i18n-provider";
import { useModalFocus } from "@/lib/osler/use-modal-focus";
import { ReportTicketDialog } from "@/components/osler/report-ticket-dialog";
import { UrwAssistantSurface, UrwExhibitSurface, UrwNotesSurface, type UrwExhibitItem } from "./urworld-surfaces";
import { useUrwWindow, useUrwWindowManager } from "./urworld-window";
import { useQuizSettings } from "@/hooks/use-quiz-settings";
import { useResizableSidebar, SidebarResizeHandle } from "@/hooks/use-resizable-sidebar";
import { haptic } from "@/lib/osler/native";
import { usePinnedBottomBar } from "@/hooks/use-pinned-bottom-bar";
import { isTextInput } from "@/lib/osler/shortcuts";
import { resolveContentAsset } from "@/lib/osler/richtext";
import { usePlatform } from "@/hooks/use-platform";
import { storage } from "@/lib/osler/storage";
import type { HighlightItem } from "@/lib/osler/storage";
import type { QuestionChoiceStats } from "@/lib/osler/question-stats";
import { cn } from "@/lib/utils";
import { AR_DATE_LOCALE } from "@/lib/osler/i18n";
import { UrwCalculator, UrwFlag, UrwLabPanel, UrwIco, UrwModal, UrwMoreMenu } from "./urworld-ui";
import "./urworld.css";
import { formatPercent } from "@/lib/number-format";
import { useCalculatorInstall } from "@plugins/calculator/src/install";
import { toggleCalculatorWidget, CALCULATOR_OPEN_STATE_EVENT } from "@plugins/calculator/src/widget-events";

type Props = React.ComponentProps<typeof QuizView> & {
  /** Runner skin: the classic UrWorld chrome, or the NBME theme over the
   *  exact same session and rules (see urworld-router.tsx). */
  theme?: "urworld" | "nbme";
};

const LETTERS = ["A", "B", "C", "D", "E", "F", "G", "H"];
const URW_PREFS_KEY = "osler-urworld-prefs";
// trademark-audit: legacy-migration — pre-rename key, read once then removed.
const URW_LEGACY_PREFS_KEY = "osler-uworld-prefs";
// trademark-audit: legacy-migration — pre-rename explanation-width key.
const URW_LEGACY_EXPL_WIDTH_KEY = "osler-uworld-explanation-width";

interface UrwPrefs {
  dark?: boolean;
  rev?: boolean;
  zoom?: number;
  listOpen?: boolean;
  hlOn?: boolean;
  showPeerStats?: boolean;
  showTimer?: boolean;
}

function loadUrwPrefs(): UrwPrefs {
  try {
    const raw = readLocal(URW_PREFS_KEY) ?? readLocal(URW_LEGACY_PREFS_KEY);
    if (raw) removeLocal(URW_LEGACY_PREFS_KEY);
    return raw ? (JSON.parse(raw) as UrwPrefs) : {};
  } catch {
    return {};
  }
}

function fmtSpent(sec: number) {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return m > 0 ? `${String(m).padStart(2, "0")} min, ${String(r).padStart(2, "0")} secs` : `${r} secs`;
}

function fmt(sec: number) {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

function UrwSettingRow({
  icon: Icon,
  label,
  description,
  children,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  description?: string;
  children: React.ReactNode;
}) {
  // Label every control with its row text — the runner's switches are
  // otherwise announced as unnamed controls.
  const control = React.isValidElement(children)
    ? React.cloneElement(children as React.ReactElement<Record<string, unknown>>, { "aria-label": label })
    : children;
  return (
    <div className="urw-setting" role="group" aria-label={label}>
      <div className="urw-setting-icon" aria-hidden="true"><Icon className="size-4" /></div>
      <div className="urw-setting-body">
        <div className="urw-setting-label">{label}</div>
        {description && <div className="urw-setting-desc">{description}</div>}
        {control}
      </div>
    </div>
  );
}

function choicePercent(stat: QuestionChoiceStats | undefined, idx: number, count: number): number | null {
  if (!stat || !stat.t || stat.c.length === 0) return null;
  if (stat.oc > 0 && stat.oc !== count) return null;
  if (idx < (stat.p?.length ?? 0)) return stat.p![idx];
  const c = idx < stat.c.length ? stat.c[idx] : 0;
  return Math.round((c / stat.t) * 100);
}

/**
 * Fit KaTeX display equations to the width they actually have.
 *
 * A display block is `white-space: nowrap`, so an equation wider than the
 * explanation pane is clipped at the pane edge - in the split layout the pane is
 * 449px wide on a landscape iPad and a three-step derivation runs past it. The
 * pane scrolls horizontally, which on a touch device has no visible affordance,
 * so scrolling only moves which end of the maths is unreadable. Scaling the
 * block to the space available keeps the whole equation on screen instead.
 *
 * Only font-size changes, so KaTeX's own metrics stay consistent and nothing is
 * hidden or truncated; a block that fits is left untouched at its natural size.
 */
function useFitDisplayMath(
  rootRef: React.RefObject<HTMLElement | null>,
  signature: unknown,
) {
  React.useEffect(() => {
    const root = rootRef.current;
    if (!root) return;

    const fit = () => {
      const blocks = root.querySelectorAll<HTMLElement>(".katex-display");
      blocks.forEach((block) => {
        const katex = block.querySelector<HTMLElement>(".katex");
        if (!katex) return;
        katex.style.fontSize = "";
        const available = block.clientWidth;
        if (!available) return;
        // Two passes: shrinking the type can change the intrinsic width slightly
        // (kerning and the fraction stack), so measure once more after the first
        // scale rather than trusting a single ratio.
        for (let pass = 0; pass < 2; pass += 1) {
          const needed = katex.scrollWidth;
          if (!needed || needed <= available + 1) break;
          const scale = Math.max(0.5, available / needed);
          const current = Number.parseFloat(katex.style.fontSize || "100") || 100;
          katex.style.fontSize = `${Math.max(50, Math.round(current * scale))}%`;
        }
      });
    };

    fit();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(fit);
    observer.observe(root);
    return () => observer.disconnect();
  }, [rootRef, signature]);
}

export function UrWorldQuizView(props: Props) {
  const theme = props.theme ?? "urworld";
  const isNbme = theme === "nbme";
  const {
    session,
    activeItem: activeItemProp,
    peerStats,
    onSelect,
    onToggleStrikethrough,
    onSubmit,
    onToggleFlag,
    onPrev,
    onNext,
    onTogglePause,
    onJumpTo,
    onGoHome,
    onSaveAndExit,
    onFinish,
    onTimeUp,
    onExitRequest,
    onHighlightAdd,
    onHighlightClearAll,
    onWrittenDraftChange,
    onRubricToggle,
    articleTree,
    parentDialogOpen = false,
    preview = false,
  } = props;

  const { t, lang } = useI18n();
  const { settings: quizPrefs, update: updateQuizPrefs } = useQuizSettings();
  const explResize = useResizableSidebar({
    storageKey: "osler-urworld-explanation-width",
    legacyStorageKey: URW_LEGACY_EXPL_WIDTH_KEY,
    defaultWidth: 450,
    minWidth: 280,
    maxWidth: 760,
  });

  const [prefs] = React.useState(loadUrwPrefs);
  const { isPhone } = usePlatform();
  const [listOpen, setListOpen] = React.useState(prefs.listOpen ?? !isPhone);
  const [rev, setRev] = React.useState(prefs.rev ?? false);
  const [dark, setDark] = React.useState(prefs.dark ?? false);
  const [zoom, setZoom] = React.useState(prefs.zoom ?? 1);
  const [modal, setModal] = React.useState<"end1" | "end2" | "settings" | "suspend" | "timeup" | null>(null);
  const [hlOn, setHlOn] = React.useState(prefs.hlOn ?? true);
  const [showPeerStats, setShowPeerStats] = React.useState(prefs.showPeerStats ?? true);
  const [showTimer, setShowTimer] = React.useState(prefs.showTimer ?? true);
  const [lab, setLab] = React.useState(false);
  const [calc, setCalc] = React.useState(false);
  // Overflow menu for a bar too narrow to hold both tools. CSS owns the width
  // decision (a container query on the bar); this is only the open state.
  const [moreOpen, setMoreOpen] = React.useState(false);
  const moreBtnRef = React.useRef<HTMLButtonElement>(null);
  const closeMore = React.useCallback(() => setMoreOpen(false), []);
  const [reportOpen, setReportOpen] = React.useState(false);
  const [notesOpen, setNotesOpen] = React.useState(false);
  const [assistantOpen, setAssistantOpen] = React.useState(false);
  const [exhibits, setExhibits] = React.useState<UrwExhibitItem[]>([]);
  const [exhibitId, setExhibitId] = React.useState<string | number | null>(null);
  const win = useUrwWindowManager();
  // The two tools that open their own window. The bar button (wide bars) and the
  // overflow menu (narrow bars) call the same function, so they cannot drift.
  const toggleLab = () => { haptic("selection"); win.setWindowOpen("labvalues", !lab); setLab((v) => !v); };
  const calculatorInstall = useCalculatorInstall();
  const toggleCalc = () => {
    haptic("selection");
    // Installed scientific-calculator plugin replaces the built-in one.
    if (calculatorInstall) { toggleCalculatorWidget(); return; }
    win.setWindowOpen("calculator", !calc); setCalc((v) => !v);
  };
  React.useEffect(() => {
    if (!calculatorInstall) return;
    setCalc(false);
    const onState = (e: Event) => setCalc((e as CustomEvent).detail === true);
    window.addEventListener(CALCULATOR_OPEN_STATE_EVENT, onState);
    return () => window.removeEventListener(CALCULATOR_OPEN_STATE_EVENT, onState);
  }, [calculatorInstall]);
  const notesWin = useUrwWindow({ id: "notes", manager: win, initial: { x: 0, y: 0, width: 600, height: 450 }, minWidth: 360, minHeight: 280 });
  const assistantWin = useUrwWindow({ id: "assistant", manager: win, initial: { x: 0, y: 0, width: 620, height: 520 }, minWidth: 360, minHeight: 320 });
  const exhibitWin = useUrwWindow({ id: "exhibit", manager: win, initial: { x: 0, y: 0, width: 750, height: 550 }, minWidth: 400, minHeight: 320 });
  const [now, setNow] = React.useState(() => Date.now());

  const activeItem = React.useMemo(
    () =>
      activeItemProp ?? {
        uid: session.itemId,
        title: session.itemTitle,
        type: session.engine,
        path: "",
        files: [],
        items: [],
      },
    [activeItemProp, session.itemId, session.itemTitle, session.engine],
  );

  const idx = session.current;
  const q = session.questions[idx];
  const selected = multiSelectAnswer(session, idx);
  const flagged = !!session.flagged[idx];
  const revealed = !!session.isReview || !!session.revealed[idx];
  // Scheduled exam items are key-stripped (correct: -1) but still carry
  // choices — they must render as MCQs, not as written prompts.
  const isMCQ = questionIsMcq(q, session.examAttempt);
  const correct = revealed && (q ? questionIsCorrect(session, q, idx) : false);
  // Timed only with a stored deadline, matching QBankTimer and the resume
  // policy: a legacy timed session with no timeEndsAt resumes without a
  // clock (timerLost), it does not expire on the spot.
  const isTimed = session.mode === "timed" && session.timeEndsAt != null;
  const isTutor = session.mode === "tutor";
  const isExam = !!session.examAttempt && !session.isReview;
  const toolsBanned = (!!session.examAttempt || session.mode === "timed") && !session.isReview;
  // A session swap (tutor → timed/exam) reuses this component, so a notes or
  // assistant window opened in tutor mode would otherwise stay registered in
  // the window manager while render-gated away: win.anyOpen would keep the
  // keyboard handler early-returning for the whole timed block, with no
  // visible window to close, and the surface would spontaneously reopen in
  // review. Force-close on ban, state and registry together.
  React.useEffect(() => {
    if (!toolsBanned) return;
    setNotesOpen(false);
    setAssistantOpen(false);
    win.setWindowOpen("notes", false);
    win.setWindowOpen("assistant", false);
  }, [toolsBanned, win.setWindowOpen]);
  // Pause is a lock, not a suggestion: windows portal above it, so an open
  // notes/assistant/lab/calculator/exhibit would stay fully usable with the
  // clock frozen. Force-close all of them on pause, registry included.
  React.useEffect(() => {
    if (!session.examPaused) return;
    setNotesOpen(false);
    setAssistantOpen(false);
    setLab(false);
    setCalc(false);
    setExhibitId(null);
    for (const id of ["notes", "assistant", "labvalues", "calculator", "exhibit"] as const) {
      win.setWindowOpen(id, false);
    }
  }, [session.examPaused, win.setWindowOpen]);
  // The exam-pause lock covers the whole session with one Resume button; keep
  // the keyboard in it instead of letting Tab reach the question behind.
  const pauseRef = useModalFocus<HTMLDivElement>(Boolean(session.examPaused) && !isExam);
  /** A timed attempt is running (scheduled exam or a timed practice block).
   *  The settings modal locks what would change it mid-flight, matching the
   *  Osler panel; see src/lib/osler/exam-settings.ts. */
  const examSettings = sessionIsExamMode(session);
  const settingLocked = (key: string) => examSettings && settingLockedDuringExam(key);
  const answeredCount = session.questions.filter((item, i) => questionIsAnswered(session, item, i)).length;
  const strikethroughs = session.strikethroughs[idx] ?? [];
  const qHighlights = (session.highlights?.[idx] ?? []).filter((h) => !h.deletedAt);
  const choiceBase = q ? questionAssetBase(q, activeItem) : { category: "", path: "" };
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

  // Runner-local preferences persist across sessions (admin previews don't write).
  React.useEffect(() => {
    if (preview) return;
    try {
      writeLocal(URW_PREFS_KEY, JSON.stringify({ dark, rev, zoom, listOpen, hlOn, showPeerStats, showTimer }));
    } catch {
      /* private mode / quota — preferences stay session-only */
    }
  }, [dark, rev, zoom, listOpen, hlOn, showPeerStats, showTimer, preview]);

  // Live clock for the UrWorld timer strings. Exam deadlines are absolute
  // and pause-adjusted in SessionData, so this stays correct across refreshes.
  React.useEffect(() => {
    const sync = () => setNow(Date.now());
    const id = window.setInterval(sync, 1000);
    // A frozen tab resumes with a stale clock — resync immediately so an
    // exam deadline can't appear to jump or fire late.
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("focus", sync);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("focus", sync);
    };
  }, []);

  // While paused, read the clock at the pause instant so the countdown and
  // elapsed time freeze — matching the standard Osler timer. The studio shifts
  // `timeEndsAt` on resume, so the frozen value stays coherent.
  const clockNow = session.examPaused && session.pauseStartedAt ? session.pauseStartedAt : now;
  const remainingSec = React.useMemo(() => {
    if (session.isReview) return 0;
    if (session.timeEndsAt) return Math.max(0, Math.ceil((session.timeEndsAt - clockNow) / 1000));
    // examTimeRemaining is SECONDS (minutes × 60 at session start), not ms:
    // subtracting elapsed ms from it read as zero after a few seconds.
    return Math.max(0, Math.ceil(session.examTimeRemaining - (clockNow - session.startedAt - (session.pausedMs ?? 0)) / 1000));
  }, [session.isReview, session.timeEndsAt, session.examTimeRemaining, session.startedAt, session.pausedMs, clockNow]);
  const elapsedSec = React.useMemo(
    () => Math.max(0, Math.floor((clockNow - session.startedAt - (session.pausedMs ?? 0)) / 1000)),
    [clockNow, session.startedAt, session.pausedMs],
  );

  const examSubmittedRef = React.useRef(false);
  React.useEffect(() => {
    if (session.examPaused) return;
    if (!session.isReview && isTimed && !preview && remainingSec <= 0 && modal !== "timeup") {
      if (isExam) {
        // A scheduled exam cannot be paused and submits the moment its
        // deadline passes — do not wait for the student to dismiss a modal.
        if (examSubmittedRef.current) return;
        examSubmittedRef.current = true;
        onTimeUp();
      } else {
        setModal("timeup");
      }
    }
  }, [remainingSec, isTimed, session.isReview, preview, modal, session.examPaused, isExam, onTimeUp]);

  const timerText = session.isReview
    ? t("urworld.reviewMode")
    : isTimed
      ? t("urworld.blockTimeRemaining", { time: fmt(remainingSec) })
      : t("urworld.elapsedTime", { time: fmt(elapsedSec) });
  const timerSub = session.isReview
    ? t("urworld.review")
    : isTimed
      ? t("urworld.timed")
      : isTutor
        ? t("urworld.tutor")
        : t("urworld.untimed");

  const statKey = q ? `${q.sourceUid ?? activeItem.uid}::${q.id}` : "";
  const stat: QuestionChoiceStats | undefined = statKey ? peerStats?.[statKey] : undefined;
  const questionSec = q ? Math.floor((session.questionTimes?.[questionTimeKey(q)] ?? session.questionTimes?.[q.id] ?? 0) / 1000) : 0;
  // Real progress timestamp for this question rather than the session start.
  const lastUpdated = React.useMemo(() => {
    const uid = q?.sourceUid ?? activeItem.uid;
    if (!q || !uid) return null;
    return storage.recordsForUids([uid]).find((r) => r.qid === q.id && !r.deletedAt)?.timestamp ?? null;
  }, [q, activeItem.uid]);
  const lastUpdatedText = lastUpdated
    ? new Date(lastUpdated).toLocaleDateString(activeItem.lang === "ar" ? AR_DATE_LOCALE : "en-US")
    : "—";
  /** The "answered correctly" figure comes from the same peer aggregate the
   *  choice percentages use — never from this learner's own outcome. */
  // An unanswered key (q.correct < 0, no explicit correctOptions) means there is
  // no peer figure to show. Reducing an empty set returned 0 and printed "0%",
  // which reads as "nobody got it right" rather than "not recorded".
  const peerCorrectSet = isMCQ
    ? q.multiple && q.correctOptions && q.correctOptions.length
      ? q.correctOptions
      : q.correct >= 0
        ? [q.correct]
        : []
    : [];
  const peerCorrectPct =
    stat && stat.t > 0 && peerCorrectSet.length > 0
      ? Math.round((peerCorrectSet.reduce((n, i) => n + (stat.c[i] ?? 0), 0) / stat.t) * 100)
      : null;
  const splitExplanation = revealed && quizPrefs.explanationMode === "split";
  // A display equation cannot wrap, so it is fitted to the width it has after
  // every reveal, question change and split-pane resize rather than clipped.
  const rootRef = React.useRef<HTMLDivElement | null>(null);
  // The runner's bottom bar owns the bottom edge, so floating surfaces rest
  // above it instead of on the primary button.
  const bottomBarRef = React.useRef<HTMLDivElement | null>(null);
  usePinnedBottomBar(bottomBarRef);
  useFitDisplayMath(
    rootRef,
    `${revealed ? 1 : 0}:${splitExplanation ? 1 : 0}:${explResize.width ?? 0}:${activeItem.uid}`,
  );

  const openExhibitItems = React.useCallback((items: UrwExhibitItem[]) => {
    if (!items.length) return;
    haptic("light");
    setExhibits(items);
    setExhibitId(items[0].id);
    win.setWindowOpen("exhibit", true);
  }, [win]);

  const openExhibit = React.useCallback((src: string, alt: string) => {
    const existing = exhibits.find((item) => item.src === src);
    const item: UrwExhibitItem = existing ?? { id: Date.now(), title: alt || t("urworld.exhibit"), type: "image", src, category: choiceBase.category, path: choiceBase.path };
    openExhibitItems(existing ? exhibits : [...exhibits, item]);
    setExhibitId(item.id);
  }, [exhibits, openExhibitItems, t, choiceBase]);

  const openQuestionExhibits = React.useCallback(() => {
    if (!q?.exhibits?.length) return;
    openExhibitItems(q.exhibits.map((ex, i) => ({
      id: ex.id || `${q.id}-ex-${i}`,
      title: ex.title || t("urworld.exhibitTab", { n: i + 1 }),
      type: ex.type,
      src: ex.src ? resolveContentAsset(ex.src, choiceBase.category, choiceBase.path) : undefined,
      content: ex.content,
      images: ex.images,
      category: choiceBase.category,
      path: choiceBase.path,
    })));
  }, [q, openExhibitItems, t, choiceBase]);

  const choose = (c: number) => {
    if (session.examPaused || session.isReview || revealed || !q) return;
    haptic("selection");
    onSelect(c);
  };
  const canSubmit = isMCQ ? selected.length >= (q?.multiple ? q.minSelect ?? 1 : 1) : (session.writtenDrafts[q?.id ?? ""]?.text ?? "").trim().length > 0;

  const submit = () => {
    if (session.isReview || revealed || !isTutor || !q || !canSubmit) return;
    if (!isMCQ && !(session.writtenDrafts[q.id]?.text ?? "").trim()) return;
    haptic("success");
    onSubmit();
  };
  const strike = (c: number, e?: React.MouseEvent) => {
    e?.preventDefault();
    if (revealed) return;
    haptic("selection");
    onToggleStrikethrough(c);
  };

  // Keyboard: A-E / 1-5 select, arrows move, Enter submits — exactly the clone.
  React.useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (modal || session.examPaused || reportOpen || parentDialogOpen || win.anyOpen || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.isComposing || isTextInput(e.target)) return;
      const k = e.key.toUpperCase();
      if (e.key === "ArrowRight") { e.preventDefault(); handleNext(); }
      else if (e.key === "ArrowLeft") { e.preventDefault(); haptic("selection"); onPrev(); }
      else if (LETTERS.includes(k) && LETTERS.indexOf(k) < (q?.choices.length ?? 0)) { e.preventDefault(); choose(LETTERS.indexOf(k)); }
      else if (/^[1-9]$/.test(k) && Number(k) - 1 < (q?.choices.length ?? 0)) { e.preventDefault(); choose(Number(k) - 1); }
      else if (e.key === "Enter") { e.preventDefault(); submit(); }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }); // intentional: reads fresh render state each time

  // The studio's Next handler calls requestFinish on the last question, which
  // would end the attempt without this runner's own confirmation. Keep the
  // UrWorld two-step End Test flow instead.
  const handleNext = () => {
    if (idx >= session.questions.length - 1) {
      if (session.isReview) onExitRequest();
      else setModal("end1");
      return;
    }
    haptic("selection");
    onNext();
  };

  const endNow = () => {
    setModal(null);
    if (session.isReview) {
      onExitRequest();
      return;
    }
    haptic("success");
    onFinish();
  };

  // iPad / Apple Pencil (and touch) do not reliably produce a `mouseup`
  // after a text selection. Track a recent non-mouse pointer release so the
  // synthesized mouse event cannot double-add the same highlight.
  const touchHighlightPending = React.useRef(false);
  const addHighlight = () => {
    if (!hlOn) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return;
    const raw = sel.toString();
    const text = raw.trim();
    if (!text) return;

    // Find the stem region and measure absolute text offsets against the
    // rendered Markdown container, exactly like the standard Osler view.
    // Without ranges the highlight painter cannot verify the selection and
    // falls back to the first matching word.
    let regionEl: HTMLElement | null = sel.anchorNode instanceof Element ? (sel.anchorNode as HTMLElement) : sel.anchorNode?.parentElement ?? null;
    while (regionEl && !regionEl.hasAttribute("data-hl-region")) regionEl = regionEl.parentElement;
    if (!regionEl) return;
    const textEl = (regionEl.querySelector(".osler-prose") as HTMLElement | null) ?? regionEl;

    const range = sel.getRangeAt(0);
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
    const absEnd = head.toString().length - trailingWs;
    const absStart = absEnd - text.length;
    if (absStart < 0) return;

    const item: HighlightItem = {
      id: `urw-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      color: "#fff176",
      text,
      target: "stem",
      ranges: [{ start: absStart, end: absEnd }],
      createdAt: new Date().toISOString(),
    };
    onHighlightAdd(idx, item);
    sel.removeAllRanges();
    haptic("selection");
  };

  const listItem = (_x: unknown, j: number) => {
    const item = session.questions[j];
    const anRevealed = !!session.isReview || !!session.revealed[j];
    const rowIsMCQ = questionIsMcq(item, session.examAttempt);
    const isCorrect = anRevealed && questionIsCorrect(session, item, j);
    const answered = questionIsAnswered(session, item, j);
    return (
      <div
        key={j}
        className={cn("li", j === idx && "cur", j % 2 ? "alt" : "")}
        onClick={() => { haptic("selection"); onJumpTo(j); }}
      >
        <span className="li-ic">
          {session.flagged[j] ? (
            <svg width="14" height="14" viewBox="0 0 26 26">
              <path d="M6 24V3" stroke="#555" strokeWidth="2" />
              <path d="M6 4c4-2 7 2 12 0v10c-5 2-8-2-12 0z" fill="#c8242b" />
            </svg>
          ) : anRevealed && rowIsMCQ ? (
            <span className={isCorrect ? "ok" : "no"}>{isCorrect ? "✓" : "✕"}</span>
          ) : answered ? (
            <span className="dot done">•</span>
          ) : (
            <span className="dot">•</span>
          )}
        </span>
        <span className="li-n">{j + 1}</span>
      </div>
    );
  };

  if (!q) return null;

  const resultBlock = revealed ? (
    <div className={cn("res", correct && "good", !isMCQ || selected.length === 0 ? "omitted" : "")}>
      <div className="res-c">
        <div className="big">
          {!isMCQ ? t("urworld.submitted") : correct ? t("urworld.correct") : selected.length === 0 ? t("urworld.omitted") : t("urworld.incorrect")}
        </div>
        <small>{t("urworld.correctAnswer")}</small>
        <div>
          {isMCQ
            ? ((q.multiple && q.correctOptions) || (q.correct >= 0 ? [q.correct] : []))
                .map((i) => choiceLetter(i, activeItem.lang ?? "en"))
                .join(", ") || "—"
            : "—"}
        </div>
      </div>
      {isMCQ && showPeerStats && (
        <div className="res-s">
          <BarChart3 className="size-6 text-[#777]" aria-hidden="true" />
          <div><b>{peerCorrectPct !== null ? formatPercent(lang, peerCorrectPct) : questionIsCorrect(session, q, idx) ? formatPercent(lang, 100) : formatPercent(lang, 0)}</b><small>{t("urworld.answeredCorrectly")}</small></div>
        </div>
      )}
      <div className="res-s">
        <Clock3 className="size-6 text-[#777]" aria-hidden="true" />
        <div><b>{fmtSpent(questionSec)}</b><small>{t("urworld.timeSpent")}</small></div>
      </div>
      <div className="res-s">
        <CalendarDays className="size-6 text-[#777]" aria-hidden="true" />
        <div><b>{lastUpdatedText}</b><small>{t("urworld.lastUpdated")}</small></div>
      </div>
    </div>
  ) : null;

  const explanationBlock = !revealed && session.d1Grading?.[idx] ? (
    <>
      <div className="tab">{t("urworld.explanation")}</div>
      <div className="expl" role="status" aria-live="polite">
        <span className="inline-flex items-center gap-2">
          <Loader2 className="size-4 animate-spin" aria-hidden="true" />
          {t("qbank.banks.grading")}
        </span>
      </div>
    </>
  ) : revealed ? (
    <>
      <div className="tab">{t("urworld.explanation")}</div>
      <div
        className="expl"
        onClick={(e) => {
          const img = (e.target as HTMLElement).closest?.("img") as HTMLImageElement | null;
          if (!img) return;
          e.preventDefault();
          e.stopPropagation();
          openExhibit(img.src, img.alt || t("urworld.exhibit"));
        }}
      >
        {imageListOf(q.explanationImages).length > 0 && (
          <div className="urw-images">
            {imageListOf(q.explanationImages).map((img) => (
              <ContentImageFigure
                key={img.src}
                img={img}
                category={choiceBase.category}
                path={choiceBase.path}
                className="urw-image"
                onOpenExhibit={openExhibit}
              />
            ))}
          </div>
        )}
        {q.explanation ? (
          <MarkdownContent
            markdown={q.explanation}
            category={choiceBase.category}
            packPath={choiceBase.path}
            highlights={[]}
            target="explanation"
          />
        ) : q.modelAnswer ? (
          <MarkdownContent
            markdown={q.modelAnswer}
            category={choiceBase.category}
            packPath={choiceBase.path}
            highlights={[]}
            target="explanation"
          />
        ) : null}
        {q.tags && q.tags.length > 0 && (
          <div className="urw-tags">
            {q.tags.map((tag) => <span key={tag}>#{tag}</span>)}
          </div>
        )}
      </div>
    </>
  ) : null;

  return (
    <div ref={rootRef} className={cn("urworld-experience", isNbme && "nbme-theme", rev && "rev", dark && "dark", `z${zoom}`)} data-interface-theme={theme} data-suppress-ctx-longpress>
      {listOpen && (
        <div className="rt-list">
          <button
            type="button"
            className="urw-back"
            title={t("urworld.back")}
            aria-label={t("urworld.back")}
            onClick={() => { haptic("selection"); onExitRequest(); }}
          >
            <ArrowLeft className="size-4 rtl-flip-x" />
          </button>
          {session.questions.map(listItem)}
        </div>
      )}
      <div className="rt-main">
        <div className="rt-top osler-wco-bar osler-titlebar-safe-x osler-titlebar-pt">
          <button className="tb menu" onClick={() => { haptic("selection"); setListOpen((v) => !v); }} aria-label={listOpen ? t("urworld.hideListOpt") : t("urworld.showListOpt")}>
            <UrwIco n="menu" s={24} />
            <span>{listOpen ? t("urworld.hideListOpt") : t("urworld.showListOpt")}</span>
          </button>
          {!listOpen && (
            <button
              type="button"
              className="tb"
              title={t("urworld.back")}
              aria-label={t("urworld.back")}
              onClick={() => { haptic("selection"); onExitRequest(); }}
            >
              <ArrowLeft className="size-5 rtl-flip-x" />
              <span>{t("urworld.back")}</span>
            </button>
          )}
          <div className="tb-info">
            <b>{t("urworld.item", { n: idx + 1, total: session.questions.length })}</b>
            {/* The site-wide number, labelled. The bare number is only
                meaningful beside its word: "سؤال 1042" cannot be read as a
                page or a pack-local number the way "1042" can. Content
                published before the corpus was numbered falls back to the
                pack-local id, which the old label already named as such. */}
            <small>{q.qid ? t("qid.question", { n: q.qid }) : t("qid.localId", { id: q.id })}</small>
          </div>
          <label className="mark">
            <input type="checkbox" checked={flagged} onChange={() => { haptic("selection"); onToggleFlag(); }} />
            <UrwFlag on={flagged} />
            <span>{t("urworld.mark")}</span>
          </label>
          {/* Narrow bars only (see the `uwbar` container query): the two tools
              that open their own window live in this menu instead of the bar,
              and every other label stays. Placed before the flexible spacer so a
              bar that still has to scroll never puts this button out of reach. */}
          <button
            ref={moreBtnRef}
            type="button"
            className={cn("tb tb-more", moreOpen && "on")}
            aria-label={t("urworld.more")}
            aria-haspopup="menu"
            aria-expanded={moreOpen}
            aria-controls={moreOpen ? "urworld-more-menu" : undefined}
            onClick={() => { haptic("selection"); setMoreOpen((v) => !v); }}
          >
            <UrwIco n="more" />
            <span>{t("urworld.more")}</span>
          </button>
          <div className="tb-sp" />
          <button className="tb" aria-label={t("urworld.previous")} disabled={idx === 0} onClick={onPrev}>
            <UrwIco n="prev" /><span>{t("urworld.previous")}</span>
          </button>
          <button className="tb" aria-label={idx >= session.questions.length - 1 ? t("urworld.endBlock") : t("urworld.next")} onClick={handleNext}>
            <UrwIco n="next" /><span>{idx >= session.questions.length - 1 ? t("urworld.endBlock") : t("urworld.next")}</span>
          </button>
          <div className="tb-sp2" />
          <button
            className="tb"
            aria-label={t("urworld.fullScreen")}
            onClick={() => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.())}
          >
            <UrwIco n="full" /><span>{t("urworld.fullScreen")}</span>
          </button>
          {!toolsBanned && <button className="tb" aria-label={t("urworld.assistant")} onClick={() => { haptic("selection"); win.setWindowOpen("assistant", true); setAssistantOpen(true); }}><UrwIco n="chat" /><span>{t("urworld.assistant")}</span></button>}
          {q?.exhibits && q.exhibits.length > 0 && (
            <button className="tb" aria-label={t("qbank.exhibit.title")} onClick={() => { haptic("selection"); openQuestionExhibits(); }}>
              <UrwIco n="book" /><span>{t("qbank.exhibit.title")}</span>
            </button>
          )}
          <button className={cn("tb tb-lab", lab && "on")} aria-label={t("urworld.labValues")} aria-pressed={lab} onClick={toggleLab}><UrwIco n="flask" /><span>{t("urworld.labValues")}</span></button>
          {!toolsBanned && <button className="tb" aria-label={t("urworld.notes")} onClick={() => { haptic("selection"); win.setWindowOpen("notes", true); setNotesOpen(true); }}><UrwIco n="notes" /><span>{t("urworld.notes")}</span></button>}
          <button className={cn("tb tb-calc", calc && "on")} aria-label={t("urworld.calculator")} aria-pressed={calc} onClick={toggleCalc}><UrwIco n="calc" /><span>{t("urworld.calculator")}</span></button>
          <button className="tb" aria-label={t("urworld.reverseColor")} aria-pressed={rev} onClick={() => { haptic("selection"); setRev((v) => !v); }}><UrwIco n="contrast" /><span>{t("urworld.reverseColor")}</span></button>
          <button className="tb zoom" aria-label={t("urworld.textZoom")} onClick={() => { haptic("selection"); setZoom(zoom % 3 + 1); }}>
            <span className="zz">
              <b className={zoom === 1 ? "on" : ""} style={{ fontSize: 11 }}>A</b>
              <b className={zoom === 2 ? "on" : ""} style={{ fontSize: 15 }}>A</b>
              <b className={zoom === 3 ? "on" : ""} style={{ fontSize: 20 }}>A</b>
            </span>
            <span>{t("urworld.textZoom")}</span>
          </button>
          <button className="tb" aria-label={t("urworld.settings")} onClick={() => { haptic("selection"); setModal("settings"); }}><UrwIco n="gear" /><span>{t("urworld.settings")}</span></button>
        </div>

        <div className="rt-body">
          <div className="rt-q">
            {/* Stem images — same resolver as the standard Osler view, so
                bare filenames resolve against the pack's images/ folder. */}
            {imageListOf(q.images).length > 0 && (
              <div className="urw-images">
                {imageListOf(q.images).map((img) => (
                  <ContentImageFigure
                    key={img.src}
                    img={img}
                    category={choiceBase.category}
                    path={choiceBase.path}
                    className="urw-image"
                    onOpenExhibit={openExhibit}
                  />
                ))}
              </div>
            )}
            <div
              className="stem"
              data-hl-region="stem"
              onClick={(e) => {
                const img = (e.target as HTMLElement).closest?.("img") as HTMLImageElement | null;
                if (img) {
                  // Stop the delegated Osler lightbox from opening as well.
                  e.preventDefault();
                  e.stopPropagation();
                  openExhibit(img.src, img.alt || t("urworld.exhibit"));
                }
              }}
              onPointerUp={(e) => {
                if (e.pointerType === "mouse") return;
                touchHighlightPending.current = true;
                // Selection handles settle after the finger/pen lifts.
                window.setTimeout(() => {
                  addHighlight();
                  touchHighlightPending.current = false;
                }, 300);
              }}
              onMouseUp={() => {
                if (touchHighlightPending.current) return;
                addHighlight();
              }}
            >
              <MarkdownContent
                markdown={q.stem}
                category={choiceBase.category}
                packPath={choiceBase.path}
                highlights={qHighlights}
                target="stem"
              />
            </div>

            {isMCQ ? (
              <div className="choices">
                {q.choices.map((choice, c) => {
                  const isSelected = selected.includes(c);
                  // Both arms of the old expression were [q.correct], so an unanswered key
                  // (q.correct === -1) produced [-1] and marked a phantom choice as
                  // correct. No key means no correct set.
                  const correctSet = q.correctOptions ?? (q.correct >= 0 ? [q.correct] : []);
                  const mark = revealed ? (correctSet.includes(c) ? "ok" : isSelected ? "no" : "") : "";
                  const pct = revealed && showPeerStats ? choicePercent(stat, c, q.choices.length) : null;
                  return (
                    <div
                      key={c}
                      className={cn("ch", strikethroughs.includes(c) && "el")}
                      onContextMenu={(e) => strike(c, e)}
                      onClick={() => choose(c)}
                    >
                      <span className={cn("ch-m", mark)}>{mark === "ok" ? "✓" : mark === "no" ? "✕" : ""}</span>
                      <span className={cn("radio", q.multiple && "urw-check", isSelected && "on")} />
                      <span className="ch-t">
                        <b>{choiceLetter(c, activeItem.lang ?? "en")}.</b>{" "}
                        <span className="ch-x">
                          <MarkdownContent
                            markdown={choice}
                            category={choiceBase.category}
                            packPath={choiceBase.path}
                            highlights={[]}
                            target={`choice-${c}`}
                          />
                          {pct !== null ? ` (${formatPercent(lang, pct)})` : ""}
                        </span>
                        {imageListOf(q.choiceImages?.[c]).length > 0 && (
                          <span className="urw-choice-images">
                            {imageListOf(q.choiceImages?.[c]).map((img) => (
                              <ContentImageFigure
                                key={img.src}
                                img={img}
                                category={choiceBase.category}
                                path={choiceBase.path}
                                className="urw-choice-image"
                              />
                            ))}
                          </span>
                        )}
                      </span>
                    </div>
                  );
                })}
                <div className="ch-bar" />
              </div>
            ) : (
              <div className="urw-written">
                <div className="tab">{t("urworld.yourAnswer")}</div>
                <textarea aria-label={t("urworld.answerPlaceholder")}
                  className="urw-answer"
                  value={session.writtenDrafts[q.id]?.text ?? ""}
                  disabled={revealed || session.isReview}
                  placeholder={t("urworld.answerPlaceholder")}
                  onChange={(e) => {
                    const draft = session.writtenDrafts[q.id] ?? { text: "", rubricChecked: [], submitted: false };
                    onWrittenDraftChange(q.id, { ...draft, text: e.target.value });
                  }}
                />
                {q.rubric && q.rubric.length > 0 && (
                  <div className="urw-rubric">
                    <b>{t("urworld.rubric")}</b>
                    {q.rubric.map((item, r) => (
                      <label key={r} className="st">
                        <input
                          type="checkbox"
                          checked={!!session.rubricState[q.id]?.[r]}
                          disabled={revealed || session.isReview}
                          onChange={() => { haptic("selection"); onRubricToggle(q.id, r); }}
                        />
                        {rubricLabel(item)}
                      </label>
                    ))}
                  </div>
                )}
                {!revealed && !session.isReview && (
                  <button className="submit" disabled={!(session.writtenDrafts[q.id]?.text ?? "").trim()} onClick={submit}>
                    {t("urworld.submit")}
                  </button>
                )}
              </div>
            )}

            {!revealed && isTutor && !session.isReview && isMCQ && (
              <button className="submit" disabled={!canSubmit} onClick={submit}>{t("urworld.submit")}</button>
            )}
            {!isTutor && !session.isReview && <div className="hint">{t("urworld.hint")}</div>}
            {qHighlights.length > 0 && !revealed && (
              <button className="link" onClick={() => { onHighlightClearAll(); haptic("selection"); }}>{t("urworld.clearHighlights")}</button>
            )}

            {/* The result banner always sits directly below the question —
                only the explanation itself moves to the split panel. */}
            {resultBlock}
            {!splitExplanation && explanationBlock}
          </div>
          {splitExplanation && (
            <div
          className="urw-expl"
          style={{ width: explResize.width ?? 450 }}
          onClick={(e) => {
            const img = (e.target as HTMLElement).closest?.("img") as HTMLImageElement | null;
            if (img) openExhibit(img.src, img.alt || t("urworld.exhibit"));
          }}
        >
              <SidebarResizeHandle
                onPointerDown={explResize.onHandlePointerDown}
                active={explResize.isResizing}
                ariaLabel={t("urworld.resizeExplanation")}
              />
              {explanationBlock}
            </div>
          )}
          {lab && <UrwLabPanel onClose={() => { win.setWindowOpen("labvalues", false); setLab(false); }} />}
        </div>

        <div ref={bottomBarRef} className="rt-bot">
          {showTimer && (isExam ? (
            <div className="timer"><b>{timerText}</b><small>{timerSub}</small></div>
          ) : (
            <button
              type="button"
              className="timer urw-timer-btn"
              title={session.examPaused ? t("qbank.session.resume") : t("qbank.session.pause")}
              aria-label={session.examPaused ? t("qbank.session.resume") : t("qbank.session.pause")}
              onClick={() => { haptic("selection"); onTogglePause(); }}
            >
              <b>{timerText}</b>
              <small>{session.examPaused ? t("qbank.session.resume") : timerSub}</small>
            </button>
          ))}
          <div className="bsp" />
          {!toolsBanned && (
          <button
            className="tb sm"
            aria-label={t("urworld.library")}
            onClick={() => { const first = articleTree.find((n) => n.items.length > 0); if (first) props.onOpenArticle(first.uid); }}
          >
            <UrwIco n="book" s={24} /><span>{t("urworld.library")}</span>
          </button>
          )}
          <button className="tb sm" onClick={() => { haptic("light"); setReportOpen(true); }}><UrwIco n="chat" s={24} /><span>{t("urworld.report")}</span></button>
          <button className="tb sm" onClick={() => setModal("suspend")}><span className="susp">❚❚</span><span>{t("urworld.suspend")}</span></button>
          <button
            className="tb sm"
            onClick={() => (session.isReview ? onExitRequest() : setModal("end1"))}
          >
            <UrwIco n="stop" s={24} />
            <span>{session.isReview ? t("urworld.exitReview") : t("urworld.endBlock")}</span>
          </button>
        </div>
      </div>

      {calc && !calculatorInstall && <UrwCalculator onClose={() => { win.setWindowOpen("calculator", false); setCalc(false); }} />}
      {moreOpen && (
        <UrwMoreMenu
          anchor={moreBtnRef.current}
          dark={dark}
          nbme={isNbme}
          onClose={closeMore}
          items={[
            { key: "labvalues", label: t("urworld.labValues"), icon: "flask", on: lab, onSelect: () => { closeMore(); toggleLab(); } },
            { key: "calculator", label: t("urworld.calculator"), icon: "calc", on: calc, onSelect: () => { closeMore(); toggleCalc(); } },
          ]}
        />
      )}
      <ReportTicketDialog open={reportOpen} onOpenChange={setReportOpen} source="qbank" context={reportContext} />
      <UrwNotesSurface
        open={notesOpen && !toolsBanned}
        onClose={() => { win.setWindowOpen("notes", false); setNotesOpen(false); }}
        win={notesWin}
        packUid={activeItem.uid}
        packTitle={activeItem.title}
        currentQuestionIdx={idx}
      />
      <UrwAssistantSurface
        open={assistantOpen && !toolsBanned}
        onClose={() => { win.setWindowOpen("assistant", false); setAssistantOpen(false); }}
        win={assistantWin}
        questionContext={{
          stem: q?.stem ?? "",
          choices: q?.choices,
          correct: q && q.correct >= 0 ? q.correct : undefined,
          engine: session.engine,
          submitted: revealed,
          lang: activeItem.lang ?? undefined,
        }}
      />
      <UrwExhibitSurface
        open={exhibitId !== null}
        win={exhibitWin}
        items={exhibits}
        currentId={exhibitId}
        onSelect={(id) => { haptic("selection"); setExhibitId(id); }}
        onClose={() => { win.setWindowOpen("exhibit", false); setExhibitId(null); }}
      />

      {modal === "end1" && (
        <UrwModal
          dark={dark}
          nbme={isNbme}
          title={isExam ? t("qbank.finishConfirm.examTitle") : t("urworld.endTest")}
          actions={<><button className="yes" onClick={() => setModal("end2")}>{isExam ? t("qbank.finishConfirm.examFinish") : t("urworld.yes")}</button><button className="no" onClick={() => setModal(null)}>{isExam ? t("qbank.finishConfirm.examStay") : t("urworld.no")}</button></>}
        >
          {isExam ? (
            <p><b>{t("qbank.finishConfirm.examBody", { answered: answeredCount, total: session.questions.length })}</b></p>
          ) : (
            <>
              <p><b>{t("urworld.endTestQ")}</b></p>
              <p><b>{t("urworld.endTestHint")}</b></p>
            </>
          )}
          {session.questions.some((_qq, j) => !questionIsAnswered(session, session.questions[j], j)) && (
            <p className="warn">
              {t("urworld.unanswered", { n: session.questions.filter((_qq, j) => !questionIsAnswered(session, session.questions[j], j)).length })}
            </p>
          )}
        </UrwModal>
      )}
      {modal === "end2" && (
        <UrwModal
          dark={dark}
          nbme={isNbme}
          title={isExam ? t("qbank.finishConfirm.examTitle") : t("urworld.endTest")}
          color="#ee5766"
          actions={<><button className="yes" onClick={endNow}>{isExam ? t("qbank.finishConfirm.examFinish") : t("urworld.yes")}</button><button className="no" onClick={() => setModal(null)}>{isExam ? t("qbank.finishConfirm.examStay") : t("urworld.no")}</button></>}
        >
          <p><b>{t("urworld.finalWarning")}</b></p>
          <p><b>{t("urworld.finalWarningQ")}</b></p>
        </UrwModal>
      )}
      {modal === "timeup" && (
        <UrwModal dark={dark} nbme={isNbme} title={t("urworld.timeUp")} color="var(--destructive)" actions={<button className="yes" onClick={() => { setModal(null); onTimeUp(); }}>{t("urworld.ok")}</button>}>
          <p><b>{t("urworld.timeUpBody")}</b></p>
        </UrwModal>
      )}
      {modal === "suspend" && (
        <UrwModal
          dark={dark}
          nbme={isNbme}
          title={t("urworld.suspendTest")}
          actions={<><button className="yes" onClick={onSaveAndExit}>{t("urworld.yes")}</button><button className="no" onClick={() => setModal(null)}>{t("urworld.no")}</button></>}
        >
          <p><b>{t("urworld.suspendQ")}</b></p>
          <p><b>{t("urworld.suspendHint")}</b></p>
        </UrwModal>
      )}
      {modal === "settings" && (
        <UrwModal
          dark={dark}
          nbme={isNbme}
          title={t("urworld.settingsTitle")}
          color={isNbme ? "#004976" : "#3a50a4"}
          wide
          actions={<button className="yes" onClick={() => setModal(null)}>{t("urworld.close")}</button>}
        >
          <div className="urw-settings-grid">
            <div className="urw-settings-col">
          {/* Interface switch — persisted, so the next session opens in the
              chosen view. UrWorld <-> NBME is a theme prop on this mounted
              runner, so the modal stays open and the attempt is untouched;
              switching to Osler swaps the runner and closes the modal.
              Locked while a timed attempt runs (exam-settings.ts). */}
          {!settingLocked("interfaceMode") && (<>
          <div className="urw-section-head"><LayoutTemplate className="size-4" />{t("qbank.settings.interfaceMode")}</div>
          <div className="urw-iface-row">
            <button
              className={cn("urw-iface-btn", !isNbme && "on")}
              disabled={!isNbme}
              aria-pressed={!isNbme}
              onClick={() => { haptic("selection"); updateQuizPrefs({ interfaceMode: "urworld" }); }}
            >
              <GraduationCap className="size-4" />{t("qbank.settings.interfaceMode.urworld")}
            </button>
            <button
              className={cn("urw-iface-btn", isNbme && "on")}
              disabled={isNbme}
              aria-pressed={isNbme}
              onClick={() => { haptic("selection"); updateQuizPrefs({ interfaceMode: "nbme" }); }}
            >
              <LayoutTemplate className="size-4" />{t("qbank.settings.interfaceMode.nbme")}
            </button>
            <button
              className="urw-iface-btn"
              onClick={() => { haptic("selection"); updateQuizPrefs({ interfaceMode: "osler" }); setModal(null); }}
            >
              <BookOpen className="size-4" />{t("urworld.switchToOsler")}
            </button>
          </div>
          <small className="urw-hint">{t("urworld.switchToOslerHint")}</small>
          </>)}

          <div className="urw-section-head"><Contrast className="size-4" />{t("urworld.runnerOptions")}</div>
          <UrwSettingRow icon={Moon} label={t("urworld.darkMode")}>
            <Switch checked={dark} onCheckedChange={(v) => { haptic("selection"); setDark(v); }} />
          </UrwSettingRow>
          <UrwSettingRow icon={Contrast} label={t("urworld.reverseColorOpt")}>
            <Switch checked={rev} onCheckedChange={(v) => { haptic("selection"); setRev(v); }} />
          </UrwSettingRow>
          <UrwSettingRow icon={Highlighter} label={t("urworld.highlightOpt")}>
            <Switch checked={hlOn} onCheckedChange={(v) => { haptic("selection"); setHlOn(v); }} />
          </UrwSettingRow>
          <UrwSettingRow icon={List} label={t("urworld.showListOpt")}>
            <Switch checked={listOpen} onCheckedChange={(v) => { haptic("selection"); setListOpen(v); }} />
          </UrwSettingRow>
          <UrwSettingRow icon={BarChart3} label={t("urworld.showPeerStats")}>
            <Switch checked={showPeerStats} onCheckedChange={(v) => { haptic("selection"); setShowPeerStats(v); }} />
          </UrwSettingRow>
          {!settingLocked("showTimer") && (
          <UrwSettingRow icon={Timer} label={t("urworld.showTimer")}>
            <Switch checked={showTimer} onCheckedChange={(v) => { haptic("selection"); setShowTimer(v); }} />
          </UrwSettingRow>
          )}
          <UrwSettingRow icon={Type} label={t("urworld.textSize")}>
            <select value={zoom} onChange={(e) => setZoom(Number(e.target.value))}>
              <option value={1}>{t("urworld.small")}</option>
              <option value={2}>{t("urworld.medium")}</option>
              <option value={3}>{t("urworld.large")}</option>
            </select>
          </UrwSettingRow>

            </div>
            <div className="urw-settings-col">
          <div className="urw-section-head"><BookOpen className="size-4" />{t("urworld.explanationMode")}</div>
          <div className="urw-iface-row">
            <button
              className={cn("urw-iface-btn", quizPrefs.explanationMode === "continuous" && "on")}
              onClick={() => { haptic("selection"); updateQuizPrefs({ explanationMode: "continuous" }); }}
            >
              {t("urworld.explanationMode.continuous")}
            </button>
            <button
              className={cn("urw-iface-btn", quizPrefs.explanationMode === "split" && "on")}
              onClick={() => { haptic("selection"); updateQuizPrefs({ explanationMode: "split" }); }}
            >
              {t("urworld.explanationMode.split")}
            </button>
          </div>

          <div className="urw-section-head"><Zap className="size-4" />{t("urworld.sessionOptions")}</div>
          {!settingLocked("autoSubmit") && (
          <UrwSettingRow icon={Zap} label={t("qbank.settings.autoSubmit")}>
            <Switch checked={quizPrefs.autoSubmit} onCheckedChange={(v) => { haptic("selection"); updateQuizPrefs({ autoSubmit: v }); }} />
          </UrwSettingRow>
          )}
          {!settingLocked("autoAdvance") && (
          <UrwSettingRow icon={Forward} label={t("qbank.settings.autoAdvance")}>
            <Switch checked={quizPrefs.autoAdvance} onCheckedChange={(v) => { haptic("selection"); updateQuizPrefs({ autoAdvance: v }); }} />
          </UrwSettingRow>
          )}
            </div>
          </div>
        </UrwModal>
      )}

      {session.examPaused && !isExam && (
        <div ref={pauseRef} tabIndex={-1} className="urw-lock" role="dialog" aria-modal="true" aria-label={t("qbank.session.pause")}>
          <div className="urw-lock-card">
            <b>{t("qbank.session.pause")}</b>
            <p>{timerText}</p>
            <button className="submit" onClick={() => { haptic("selection"); onTogglePause(); }}>{t("qbank.session.resume")}</button>
          </div>
        </div>
      )}
    </div>
  );
}
