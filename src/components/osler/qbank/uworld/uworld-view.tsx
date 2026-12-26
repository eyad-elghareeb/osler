"use client";

/*
 * UWorld-style QBank test runner — a 1:1 visual port of the reference clone.
 *
 * The palette and layout in ./uworld.css are intentionally verbatim and scoped
 * under .uworld-experience. Unlike the rest of Osler this mode does NOT follow
 * the app's oklch theme tokens — the whole point of the user's choice is that
 * it looks like the UWorld exam runner. Osler's state model, i18n and content
 * rendering are used underneath; only the skin is third-party.
 */

import { readLocal, writeLocal } from "@/lib/osler/local";
import { sessionIsExamMode, settingLockedDuringExam } from "@/lib/osler/exam-settings";
import * as React from "react";
import { ArrowLeft, BarChart3, Clock3, CalendarDays, LayoutTemplate, Moon, Contrast, Highlighter, List, Timer, Type, BookOpen, Zap, Forward, GraduationCap, Loader2 } from "lucide-react";
import { Switch } from "@/components/ui/switch";
import type { QuizView } from "../quiz-view";
import { MarkdownContent } from "../markdown-content";
import { questionAssetBase, questionTimeKey, choiceLetter, imageListOf, ContentImageFigure, multiSelectAnswer, questionIsMcq } from "../shared";
import { rubricLabel } from "@/lib/osler/qbank-pool";
import { questionIsAnswered, questionIsCorrect } from "../results-analytics";
import { useI18n } from "@/components/osler/i18n-provider";
import { useModalFocus } from "@/lib/osler/use-modal-focus";
import { ReportTicketDialog } from "@/components/osler/report-ticket-dialog";
import { UwAssistantSurface, UwExhibitSurface, UwNotesSurface, type UwExhibitItem } from "./uworld-surfaces";
import { useUwWindow, useUwWindowManager } from "./uworld-window";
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
import { UwCalculator, UwFlag, UwLabPanel, UwIco, UwModal, UwMoreMenu } from "./uworld-ui";
import "./uworld.css";
import { formatPercent } from "@/lib/number-format";

type Props = React.ComponentProps<typeof QuizView>;

const LETTERS = ["A", "B", "C", "D", "E", "F", "G", "H"];
const UW_PREFS_KEY = "osler-uworld-prefs";

interface UwPrefs {
  dark?: boolean;
  rev?: boolean;
  zoom?: number;
  listOpen?: boolean;
  hlOn?: boolean;
  showPeerStats?: boolean;
  showTimer?: boolean;
}

function loadUwPrefs(): UwPrefs {
  try {
    const raw = readLocal(UW_PREFS_KEY);
    return raw ? (JSON.parse(raw) as UwPrefs) : {};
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

function UwSettingRow({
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
    <div className="uw-setting" role="group" aria-label={label}>
      <div className="uw-setting-icon" aria-hidden="true"><Icon className="size-4" /></div>
      <div className="uw-setting-body">
        <div className="uw-setting-label">{label}</div>
        {description && <div className="uw-setting-desc">{description}</div>}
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

export function UWorldQuizView(props: Props) {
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
    storageKey: "osler-uworld-explanation-width",
    defaultWidth: 450,
    minWidth: 280,
    maxWidth: 760,
  });

  const [prefs] = React.useState(loadUwPrefs);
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
  const [exhibits, setExhibits] = React.useState<UwExhibitItem[]>([]);
  const [exhibitId, setExhibitId] = React.useState<string | number | null>(null);
  const win = useUwWindowManager();
  // The two tools that open their own window. The bar button (wide bars) and the
  // overflow menu (narrow bars) call the same function, so they cannot drift.
  const toggleLab = () => { haptic("selection"); win.setWindowOpen("labvalues", !lab); setLab((v) => !v); };
  const toggleCalc = () => { haptic("selection"); win.setWindowOpen("calculator", !calc); setCalc((v) => !v); };
  const notesWin = useUwWindow({ id: "notes", manager: win, initial: { x: 0, y: 0, width: 600, height: 450 }, minWidth: 360, minHeight: 280 });
  const assistantWin = useUwWindow({ id: "assistant", manager: win, initial: { x: 0, y: 0, width: 620, height: 520 }, minWidth: 360, minHeight: 320 });
  const exhibitWin = useUwWindow({ id: "exhibit", manager: win, initial: { x: 0, y: 0, width: 750, height: 550 }, minWidth: 400, minHeight: 320 });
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
      writeLocal(UW_PREFS_KEY, JSON.stringify({ dark, rev, zoom, listOpen, hlOn, showPeerStats, showTimer }));
    } catch {
      /* private mode / quota — preferences stay session-only */
    }
  }, [dark, rev, zoom, listOpen, hlOn, showPeerStats, showTimer, preview]);

  // Live clock for the UWorld-style timer strings. Exam deadlines are absolute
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
    ? t("uworld.reviewMode")
    : isTimed
      ? t("uworld.blockTimeRemaining", { time: fmt(remainingSec) })
      : t("uworld.elapsedTime", { time: fmt(elapsedSec) });
  const timerSub = session.isReview
    ? t("uworld.review")
    : isTimed
      ? t("uworld.timed")
      : isTutor
        ? t("uworld.tutor")
        : t("uworld.untimed");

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

  const openExhibitItems = React.useCallback((items: UwExhibitItem[]) => {
    if (!items.length) return;
    haptic("light");
    setExhibits(items);
    setExhibitId(items[0].id);
    win.setWindowOpen("exhibit", true);
  }, [win]);

  const openExhibit = React.useCallback((src: string, alt: string) => {
    const existing = exhibits.find((item) => item.src === src);
    const item: UwExhibitItem = existing ?? { id: Date.now(), title: alt || t("uworld.exhibit"), type: "image", src, category: choiceBase.category, path: choiceBase.path };
    openExhibitItems(existing ? exhibits : [...exhibits, item]);
    setExhibitId(item.id);
  }, [exhibits, openExhibitItems, t, choiceBase]);

  const openQuestionExhibits = React.useCallback(() => {
    if (!q?.exhibits?.length) return;
    openExhibitItems(q.exhibits.map((ex, i) => ({
      id: ex.id || `${q.id}-ex-${i}`,
      title: ex.title || t("uworld.exhibitTab", { n: i + 1 }),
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
  }); // intentional: reads fresh render state each time, like the reference

  // The studio's Next handler calls requestFinish on the last question, which
  // would end the attempt without this runner's own confirmation. Keep the
  // UWorld two-step End Test flow instead.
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
      id: `uw-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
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
          {!isMCQ ? t("uworld.submitted") : correct ? t("uworld.correct") : selected.length === 0 ? t("uworld.omitted") : t("uworld.incorrect")}
        </div>
        <small>{t("uworld.correctAnswer")}</small>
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
          <div><b>{peerCorrectPct !== null ? formatPercent(lang, peerCorrectPct) : questionIsCorrect(session, q, idx) ? formatPercent(lang, 100) : formatPercent(lang, 0)}</b><small>{t("uworld.answeredCorrectly")}</small></div>
        </div>
      )}
      <div className="res-s">
        <Clock3 className="size-6 text-[#777]" aria-hidden="true" />
        <div><b>{fmtSpent(questionSec)}</b><small>{t("uworld.timeSpent")}</small></div>
      </div>
      <div className="res-s">
        <CalendarDays className="size-6 text-[#777]" aria-hidden="true" />
        <div><b>{lastUpdatedText}</b><small>{t("uworld.lastUpdated")}</small></div>
      </div>
    </div>
  ) : null;

  const explanationBlock = !revealed && session.d1Grading?.[idx] ? (
    <>
      <div className="tab">{t("uworld.explanation")}</div>
      <div className="expl" role="status" aria-live="polite">
        <span className="inline-flex items-center gap-2">
          <Loader2 className="size-4 animate-spin" aria-hidden="true" />
          {t("qbank.banks.grading")}
        </span>
      </div>
    </>
  ) : revealed ? (
    <>
      <div className="tab">{t("uworld.explanation")}</div>
      <div
        className="expl"
        onClick={(e) => {
          const img = (e.target as HTMLElement).closest?.("img") as HTMLImageElement | null;
          if (!img) return;
          e.preventDefault();
          e.stopPropagation();
          openExhibit(img.src, img.alt || t("uworld.exhibit"));
        }}
      >
        {imageListOf(q.explanationImages).length > 0 && (
          <div className="uw-images">
            {imageListOf(q.explanationImages).map((img) => (
              <ContentImageFigure
                key={img.src}
                img={img}
                category={choiceBase.category}
                path={choiceBase.path}
                className="uw-image"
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
          <div className="uw-tags">
            {q.tags.map((tag) => <span key={tag}>#{tag}</span>)}
          </div>
        )}
      </div>
    </>
  ) : null;

  return (
    <div ref={rootRef} className={cn("uworld-experience", rev && "rev", dark && "dark", `z${zoom}`)} data-suppress-ctx-longpress>
      {listOpen && (
        <div className="rt-list">
          <button
            type="button"
            className="uw-back"
            title={t("uworld.back")}
            aria-label={t("uworld.back")}
            onClick={() => { haptic("selection"); onExitRequest(); }}
          >
            <ArrowLeft className="size-4 rtl-flip-x" />
          </button>
          {session.questions.map(listItem)}
        </div>
      )}
      <div className="rt-main">
        <div className="rt-top osler-wco-bar osler-titlebar-safe-x osler-titlebar-pt">
          <button className="tb menu" onClick={() => { haptic("selection"); setListOpen((v) => !v); }} aria-label={listOpen ? t("uworld.hideListOpt") : t("uworld.showListOpt")}>
            <UwIco n="menu" s={24} />
            <span>{listOpen ? t("uworld.hideListOpt") : t("uworld.showListOpt")}</span>
          </button>
          {!listOpen && (
            <button
              type="button"
              className="tb"
              title={t("uworld.back")}
              aria-label={t("uworld.back")}
              onClick={() => { haptic("selection"); onExitRequest(); }}
            >
              <ArrowLeft className="size-5 rtl-flip-x" />
              <span>{t("uworld.back")}</span>
            </button>
          )}
          <div className="tb-info">
            <b>{t("uworld.item", { n: idx + 1, total: session.questions.length })}</b>
            {/* The site-wide number, labelled. The bare number is only
                meaningful beside its word: "سؤال 1042" cannot be read as a
                page or a pack-local number the way "1042" can. Content
                published before the corpus was numbered falls back to the
                pack-local id, which the old label already named as such. */}
            <small>{q.qid ? t("qid.question", { n: q.qid }) : t("qid.localId", { id: q.id })}</small>
          </div>
          <label className="mark">
            <input type="checkbox" checked={flagged} onChange={() => { haptic("selection"); onToggleFlag(); }} />
            <UwFlag on={flagged} />
            <span>{t("uworld.mark")}</span>
          </label>
          {/* Narrow bars only (see the `uwbar` container query): the two tools
              that open their own window live in this menu instead of the bar,
              and every other label stays. Placed before the flexible spacer so a
              bar that still has to scroll never puts this button out of reach. */}
          <button
            ref={moreBtnRef}
            type="button"
            className={cn("tb tb-more", moreOpen && "on")}
            aria-label={t("uworld.more")}
            aria-haspopup="menu"
            aria-expanded={moreOpen}
            onClick={() => { haptic("selection"); setMoreOpen((v) => !v); }}
          >
            <UwIco n="more" />
            <span>{t("uworld.more")}</span>
          </button>
          <div className="tb-sp" />
          <button className="tb" aria-label={t("uworld.previous")} disabled={idx === 0} onClick={onPrev}>
            <UwIco n="prev" /><span>{t("uworld.previous")}</span>
          </button>
          <button className="tb" aria-label={idx >= session.questions.length - 1 ? t("uworld.endBlock") : t("uworld.next")} onClick={handleNext}>
            <UwIco n="next" /><span>{idx >= session.questions.length - 1 ? t("uworld.endBlock") : t("uworld.next")}</span>
          </button>
          <div className="tb-sp2" />
          <button
            className="tb"
            aria-label={t("uworld.fullScreen")}
            onClick={() => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.())}
          >
            <UwIco n="full" /><span>{t("uworld.fullScreen")}</span>
          </button>
          {!toolsBanned && <button className="tb" aria-label={t("uworld.assistant")} onClick={() => { haptic("selection"); win.setWindowOpen("assistant", true); setAssistantOpen(true); }}><UwIco n="chat" /><span>{t("uworld.assistant")}</span></button>}
          {q?.exhibits && q.exhibits.length > 0 && (
            <button className="tb" aria-label={t("qbank.exhibit.title")} onClick={() => { haptic("selection"); openQuestionExhibits(); }}>
              <UwIco n="book" /><span>{t("qbank.exhibit.title")}</span>
            </button>
          )}
          <button className={cn("tb tb-lab", lab && "on")} aria-label={t("uworld.labValues")} aria-pressed={lab} onClick={toggleLab}><UwIco n="flask" /><span>{t("uworld.labValues")}</span></button>
          {!toolsBanned && <button className="tb" aria-label={t("uworld.notes")} onClick={() => { haptic("selection"); win.setWindowOpen("notes", true); setNotesOpen(true); }}><UwIco n="notes" /><span>{t("uworld.notes")}</span></button>}
          <button className={cn("tb tb-calc", calc && "on")} aria-label={t("uworld.calculator")} aria-pressed={calc} onClick={toggleCalc}><UwIco n="calc" /><span>{t("uworld.calculator")}</span></button>
          <button className="tb" aria-label={t("uworld.reverseColor")} aria-pressed={rev} onClick={() => { haptic("selection"); setRev((v) => !v); }}><UwIco n="contrast" /><span>{t("uworld.reverseColor")}</span></button>
          <button className="tb zoom" aria-label={t("uworld.textZoom")} onClick={() => { haptic("selection"); setZoom(zoom % 3 + 1); }}>
            <span className="zz">
              <b className={zoom === 1 ? "on" : ""} style={{ fontSize: 11 }}>A</b>
              <b className={zoom === 2 ? "on" : ""} style={{ fontSize: 15 }}>A</b>
              <b className={zoom === 3 ? "on" : ""} style={{ fontSize: 20 }}>A</b>
            </span>
            <span>{t("uworld.textZoom")}</span>
          </button>
          <button className="tb" aria-label={t("uworld.settings")} onClick={() => { haptic("selection"); setModal("settings"); }}><UwIco n="gear" /><span>{t("uworld.settings")}</span></button>
        </div>

        <div className="rt-body">
          <div className="rt-q">
            {/* Stem images — same resolver as the standard Osler view, so
                bare filenames resolve against the pack's images/ folder. */}
            {imageListOf(q.images).length > 0 && (
              <div className="uw-images">
                {imageListOf(q.images).map((img) => (
                  <ContentImageFigure
                    key={img.src}
                    img={img}
                    category={choiceBase.category}
                    path={choiceBase.path}
                    className="uw-image"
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
                  openExhibit(img.src, img.alt || t("uworld.exhibit"));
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
                      <span className={cn("radio", q.multiple && "uw-check", isSelected && "on")} />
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
                          <span className="uw-choice-images">
                            {imageListOf(q.choiceImages?.[c]).map((img) => (
                              <ContentImageFigure
                                key={img.src}
                                img={img}
                                category={choiceBase.category}
                                path={choiceBase.path}
                                className="uw-choice-image"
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
              <div className="uw-written">
                <div className="tab">{t("uworld.yourAnswer")}</div>
                <textarea aria-label={t("uworld.answerPlaceholder")}
                  className="uw-answer"
                  value={session.writtenDrafts[q.id]?.text ?? ""}
                  disabled={revealed || session.isReview}
                  placeholder={t("uworld.answerPlaceholder")}
                  onChange={(e) => {
                    const draft = session.writtenDrafts[q.id] ?? { text: "", rubricChecked: [], submitted: false };
                    onWrittenDraftChange(q.id, { ...draft, text: e.target.value });
                  }}
                />
                {q.rubric && q.rubric.length > 0 && (
                  <div className="uw-rubric">
                    <b>{t("uworld.rubric")}</b>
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
                    {t("uworld.submit")}
                  </button>
                )}
              </div>
            )}

            {!revealed && isTutor && !session.isReview && isMCQ && (
              <button className="submit" disabled={!canSubmit} onClick={submit}>{t("uworld.submit")}</button>
            )}
            {!isTutor && !session.isReview && <div className="hint">{t("uworld.hint")}</div>}
            {qHighlights.length > 0 && !revealed && (
              <button className="link" onClick={() => { onHighlightClearAll(); haptic("selection"); }}>{t("uworld.clearHighlights")}</button>
            )}

            {/* The result banner always sits directly below the question —
                only the explanation itself moves to the split panel. */}
            {resultBlock}
            {!splitExplanation && explanationBlock}
          </div>
          {splitExplanation && (
            <div
          className="uw-expl"
          style={{ width: explResize.width ?? 450 }}
          onClick={(e) => {
            const img = (e.target as HTMLElement).closest?.("img") as HTMLImageElement | null;
            if (img) openExhibit(img.src, img.alt || t("uworld.exhibit"));
          }}
        >
              <SidebarResizeHandle
                onPointerDown={explResize.onHandlePointerDown}
                active={explResize.isResizing}
                ariaLabel={t("uworld.resizeExplanation")}
              />
              {explanationBlock}
            </div>
          )}
          {lab && <UwLabPanel onClose={() => { win.setWindowOpen("labvalues", false); setLab(false); }} />}
        </div>

        <div ref={bottomBarRef} className="rt-bot">
          {showTimer && (isExam ? (
            <div className="timer"><b>{timerText}</b><small>{timerSub}</small></div>
          ) : (
            <button
              type="button"
              className="timer uw-timer-btn"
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
            aria-label={t("uworld.library")}
            onClick={() => { const first = articleTree.find((n) => n.items.length > 0); if (first) props.onOpenArticle(first.uid); }}
          >
            <UwIco n="book" s={24} /><span>{t("uworld.library")}</span>
          </button>
          )}
          <button className="tb sm" onClick={() => { haptic("light"); setReportOpen(true); }}><UwIco n="chat" s={24} /><span>{t("uworld.report")}</span></button>
          <button className="tb sm" onClick={() => setModal("suspend")}><span className="susp">❚❚</span><span>{t("uworld.suspend")}</span></button>
          <button
            className="tb sm"
            onClick={() => (session.isReview ? onExitRequest() : setModal("end1"))}
          >
            <UwIco n="stop" s={24} />
            <span>{session.isReview ? t("uworld.exitReview") : t("uworld.endBlock")}</span>
          </button>
        </div>
      </div>

      {calc && <UwCalculator onClose={() => { win.setWindowOpen("calculator", false); setCalc(false); }} />}
      {moreOpen && (
        <UwMoreMenu
          anchor={moreBtnRef.current}
          dark={dark}
          onClose={closeMore}
          items={[
            { key: "labvalues", label: t("uworld.labValues"), icon: "flask", on: lab, onSelect: () => { closeMore(); toggleLab(); } },
            { key: "calculator", label: t("uworld.calculator"), icon: "calc", on: calc, onSelect: () => { closeMore(); toggleCalc(); } },
          ]}
        />
      )}
      <ReportTicketDialog open={reportOpen} onOpenChange={setReportOpen} source="qbank" context={reportContext} />
      <UwNotesSurface
        open={notesOpen && !toolsBanned}
        onClose={() => { win.setWindowOpen("notes", false); setNotesOpen(false); }}
        win={notesWin}
        packUid={activeItem.uid}
        packTitle={activeItem.title}
        currentQuestionIdx={idx}
      />
      <UwAssistantSurface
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
      <UwExhibitSurface
        open={exhibitId !== null}
        win={exhibitWin}
        items={exhibits}
        currentId={exhibitId}
        onSelect={(id) => { haptic("selection"); setExhibitId(id); }}
        onClose={() => { win.setWindowOpen("exhibit", false); setExhibitId(null); }}
      />

      {modal === "end1" && (
        <UwModal
          dark={dark}
          title={isExam ? t("qbank.finishConfirm.examTitle") : t("uworld.endTest")}
          actions={<><button className="yes" onClick={() => setModal("end2")}>{isExam ? t("qbank.finishConfirm.examFinish") : t("uworld.yes")}</button><button className="no" onClick={() => setModal(null)}>{isExam ? t("qbank.finishConfirm.examStay") : t("uworld.no")}</button></>}
        >
          {isExam ? (
            <p><b>{t("qbank.finishConfirm.examBody", { answered: answeredCount, total: session.questions.length })}</b></p>
          ) : (
            <>
              <p><b>{t("uworld.endTestQ")}</b></p>
              <p><b>{t("uworld.endTestHint")}</b></p>
            </>
          )}
          {session.questions.some((_qq, j) => !questionIsAnswered(session, session.questions[j], j)) && (
            <p className="warn">
              {t("uworld.unanswered", { n: session.questions.filter((_qq, j) => !questionIsAnswered(session, session.questions[j], j)).length })}
            </p>
          )}
        </UwModal>
      )}
      {modal === "end2" && (
        <UwModal
          dark={dark}
          title={isExam ? t("qbank.finishConfirm.examTitle") : t("uworld.endTest")}
          color="#ee5766"
          actions={<><button className="yes" onClick={endNow}>{isExam ? t("qbank.finishConfirm.examFinish") : t("uworld.yes")}</button><button className="no" onClick={() => setModal(null)}>{isExam ? t("qbank.finishConfirm.examStay") : t("uworld.no")}</button></>}
        >
          <p><b>{t("uworld.finalWarning")}</b></p>
          <p><b>{t("uworld.finalWarningQ")}</b></p>
        </UwModal>
      )}
      {modal === "timeup" && (
        <UwModal dark={dark} title={t("uworld.timeUp")} color="var(--destructive)" actions={<button className="yes" onClick={() => { setModal(null); onTimeUp(); }}>{t("uworld.ok")}</button>}>
          <p><b>{t("uworld.timeUpBody")}</b></p>
        </UwModal>
      )}
      {modal === "suspend" && (
        <UwModal
          dark={dark}
          title={t("uworld.suspendTest")}
          actions={<><button className="yes" onClick={onSaveAndExit}>{t("uworld.yes")}</button><button className="no" onClick={() => setModal(null)}>{t("uworld.no")}</button></>}
        >
          <p><b>{t("uworld.suspendQ")}</b></p>
          <p><b>{t("uworld.suspendHint")}</b></p>
        </UwModal>
      )}
      {modal === "settings" && (
        <UwModal
          dark={dark}
          title={t("uworld.settingsTitle")}
          color="#3a50a4"
          wide
          actions={<button className="yes" onClick={() => setModal(null)}>{t("uworld.close")}</button>}
        >
          <div className="uw-settings-grid">
            <div className="uw-settings-col">
          {/* Interface switch — persisted, so the next session opens in the
              chosen view. Locked while a timed attempt runs: it swaps the
              mounted runner. */}
          {!settingLocked("interfaceMode") && (<>
          <div className="uw-section-head"><LayoutTemplate className="size-4" />{t("qbank.settings.interfaceMode")}</div>
          <div className="uw-iface-row">
            <button className="uw-iface-btn on" disabled>
              <GraduationCap className="size-4" />{t("qbank.settings.interfaceMode.uworld")}
            </button>
            <button
              className="uw-iface-btn"
              onClick={() => { haptic("selection"); updateQuizPrefs({ interfaceMode: "osler" }); setModal(null); }}
            >
              <BookOpen className="size-4" />{t("uworld.switchToOsler")}
            </button>
          </div>
          <small className="uw-hint">{t("uworld.switchToOslerHint")}</small>
          </>)}

          <div className="uw-section-head"><Contrast className="size-4" />{t("uworld.runnerOptions")}</div>
          <UwSettingRow icon={Moon} label={t("uworld.darkMode")}>
            <Switch checked={dark} onCheckedChange={(v) => { haptic("selection"); setDark(v); }} />
          </UwSettingRow>
          <UwSettingRow icon={Contrast} label={t("uworld.reverseColorOpt")}>
            <Switch checked={rev} onCheckedChange={(v) => { haptic("selection"); setRev(v); }} />
          </UwSettingRow>
          <UwSettingRow icon={Highlighter} label={t("uworld.highlightOpt")}>
            <Switch checked={hlOn} onCheckedChange={(v) => { haptic("selection"); setHlOn(v); }} />
          </UwSettingRow>
          <UwSettingRow icon={List} label={t("uworld.showListOpt")}>
            <Switch checked={listOpen} onCheckedChange={(v) => { haptic("selection"); setListOpen(v); }} />
          </UwSettingRow>
          <UwSettingRow icon={BarChart3} label={t("uworld.showPeerStats")}>
            <Switch checked={showPeerStats} onCheckedChange={(v) => { haptic("selection"); setShowPeerStats(v); }} />
          </UwSettingRow>
          {!settingLocked("showTimer") && (
          <UwSettingRow icon={Timer} label={t("uworld.showTimer")}>
            <Switch checked={showTimer} onCheckedChange={(v) => { haptic("selection"); setShowTimer(v); }} />
          </UwSettingRow>
          )}
          <UwSettingRow icon={Type} label={t("uworld.textSize")}>
            <select value={zoom} onChange={(e) => setZoom(Number(e.target.value))}>
              <option value={1}>{t("uworld.small")}</option>
              <option value={2}>{t("uworld.medium")}</option>
              <option value={3}>{t("uworld.large")}</option>
            </select>
          </UwSettingRow>

            </div>
            <div className="uw-settings-col">
          <div className="uw-section-head"><BookOpen className="size-4" />{t("uworld.explanationMode")}</div>
          <div className="uw-iface-row">
            <button
              className={cn("uw-iface-btn", quizPrefs.explanationMode === "continuous" && "on")}
              onClick={() => { haptic("selection"); updateQuizPrefs({ explanationMode: "continuous" }); }}
            >
              {t("uworld.explanationMode.continuous")}
            </button>
            <button
              className={cn("uw-iface-btn", quizPrefs.explanationMode === "split" && "on")}
              onClick={() => { haptic("selection"); updateQuizPrefs({ explanationMode: "split" }); }}
            >
              {t("uworld.explanationMode.split")}
            </button>
          </div>

          <div className="uw-section-head"><Zap className="size-4" />{t("uworld.sessionOptions")}</div>
          {!settingLocked("autoSubmit") && (
          <UwSettingRow icon={Zap} label={t("qbank.settings.autoSubmit")}>
            <Switch checked={quizPrefs.autoSubmit} onCheckedChange={(v) => { haptic("selection"); updateQuizPrefs({ autoSubmit: v }); }} />
          </UwSettingRow>
          )}
          {!settingLocked("autoAdvance") && (
          <UwSettingRow icon={Forward} label={t("qbank.settings.autoAdvance")}>
            <Switch checked={quizPrefs.autoAdvance} onCheckedChange={(v) => { haptic("selection"); updateQuizPrefs({ autoAdvance: v }); }} />
          </UwSettingRow>
          )}
            </div>
          </div>
        </UwModal>
      )}

      {session.examPaused && !isExam && (
        <div ref={pauseRef} tabIndex={-1} className="uw-lock" role="dialog" aria-modal="true" aria-label={t("qbank.session.pause")}>
          <div className="uw-lock-card">
            <b>{t("qbank.session.pause")}</b>
            <p>{timerText}</p>
            <button className="submit" onClick={() => { haptic("selection"); onTogglePause(); }}>{t("qbank.session.resume")}</button>
          </div>
        </div>
      )}
    </div>
  );
}
