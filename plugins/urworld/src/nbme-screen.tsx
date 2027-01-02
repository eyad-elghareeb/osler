"use client";

import * as React from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, ArrowRight, Calculator, FlaskConical, Lock, Pencil, RotateCcw, Settings, X } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { useModalFocus } from "@/lib/osler/use-modal-focus";
import styles from "./nbme.module.css";
import { formatPercent } from "@/lib/number-format";

/**
 * The NBME skin: one page with the original's regions in the same places.
 *
 * Built from a live capture of the real interface (SPEC-04c13261.md), not from
 * memory: 64px and 44px bars, a 104px status panel, a 56vw stem column, one
 * bordered option group with 39.39px rows. The stylesheet is a CSS module, so
 * none of it can reach the rest of the app.
 *
 * This is the frame, the item screen, the Result Summary, the Settings menu
 * (Resize Text, Color Theme) and the block review. The review is
 * RECONSTRUCTED, not captured: the reference ships review class names but no
 * capture of that screen (see plugins/urworld/NBME-SKIN.md). The calculator and Help are
 * still inert; their tools say so.
 */

export type NbmeStemBlock =
  | { kind: "paragraph"; text: string }
  /** A lab table inside the stem: two columns, no rules, no shading. It sits
   *  between paragraphs in the original, not after them. */
  | { kind: "labs"; rows: Array<{ label: string; value: string }> };

export interface NbmeItem {
  id: string;
  stem: NbmeStemBlock[];
  options: Array<{ letter: string; text: string }>;
}

export interface NbmeScreenProps {
  items: NbmeItem[];
  /** 1-based positions, as the original prints them. */
  block: { item: number; total: number; block: number; blocks: number };
  blockSeconds: number;
  daySeconds: number;
  startIndex?: number;
  onEndBlock?: () => void;
  /** Lab values table; the panel is a docked right column in the original. */
  labValues?: Array<{ test: string; range: string }>;
  /** Grading stays with the exam engine; the skin only prints what it is given.
   *  With no result, ending the block returns to the item instead of a score. */
  result?: { correct: number; total: number };
  /** Block review. RECONSTRUCTED: the reference ships class names for a review
   *  surface but no capture of it, so this is built from those names and the
   *  item screen's own vocabulary (see plugins/urworld/NBME-SKIN.md). Grading is the
   *  engine's: a null entry means the item was not scored. */
  review?: Array<{ id: string; correct: boolean | null }>;
  onClose?: () => void;
  /** The original puts these on <html>; collapsed to one page they belong to the
   *  skin root, which is the same thing scoped to this mode only. */
  theme?: "default" | "dark";
  zoom?: 100 | 125 | 150 | 175 | 200;
}

function mmss(total: number): string {
  const safe = Math.max(0, Math.floor(total));
  return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, "0")}`;
}

export function NbmeScreen({
  items,
  block,
  blockSeconds,
  daySeconds,
  startIndex = 0,
  onEndBlock,
  labValues,
  result,
  review,
  onClose,
  theme = "default",
  zoom = 100,
}: NbmeScreenProps) {
  const { t, lang } = useI18n();
  const [index, setIndex] = React.useState(Math.min(Math.max(startIndex, 0), Math.max(items.length - 1, 0)));
  const [selected, setSelected] = React.useState<Record<string, string>>({});
  const [struck, setStruck] = React.useState<Record<string, string[]>>({});
  const [marked, setMarked] = React.useState<Record<string, boolean>>({});
  const [labsOpen, setLabsOpen] = React.useState(false);
  const [phase, setPhase] = React.useState<"item" | "summary" | "review">("item");
  const [warnOpen, setWarnOpen] = React.useState(false);
  // The Settings menu owns these; the props seed them.
  const [themeNow, setThemeNow] = React.useState(theme);
  const [zoomNow, setZoomNow] = React.useState(zoom);
  const [menuOpen, setMenuOpen] = React.useState(false);
  const [submenu, setSubmenu] = React.useState<null | "text" | "theme">(null);
  // Help was a dead row: it closed the menu and did nothing. It now names the
  // keyboard the skin answers to, which is the only help this screen can give
  // without the reference's own help text.
  const [helpOpen, setHelpOpen] = React.useState(false);
  // The End Block warning is a real modal: it takes the keyboard while it is
  // open and gives it back to End Block when it closes.
  const warnRef = useModalFocus<HTMLDivElement>(warnOpen);
  const helpRef = useModalFocus<HTMLDivElement>(helpOpen);
  const [labTab, setLabTab] = React.useState(0);
  const [labQuery, setLabQuery] = React.useState("");

  const item = items[index];
  const struckHere = item ? struck[item.id] ?? [] : [];
  const unanswered = items.filter((row) => !selected[row.id]).length;
  // The capture only ever shows the warning path: End Block with items left
  // asks first. With nothing left it goes straight to the summary, which is the
  // one behaviour here the reference does not settle.
  const requestEndBlock = () => {
    if (unanswered > 0) setWarnOpen(true);
    else setPhase("summary");
  };
  const confirmEndBlock = () => {
    setWarnOpen(false);
    setPhase("summary");
    onEndBlock?.();
  };

  const toggleStrike = (id: string, letter: string) => {
    setStruck((prev) => {
      const list = prev[id] ?? [];
      return { ...prev, [id]: list.includes(letter) ? list.filter((l) => l !== letter) : [...list, letter] };
    });
  };

  const rows = (labValues ?? []).filter((row) => !labQuery || row.test.toLowerCase().includes(labQuery.toLowerCase()));
  const tabs = [t("nbme.tabSerum"), t("nbme.tabCsf"), t("nbme.tabBlood"), t("nbme.tabUrine")];

  // Keyboard, which the capture cannot show and an exam cannot do without:
  // A-E or 1-5 picks an option, the arrow keys move between items, and F marks
  // the item. Typing inside a field, or with a dialog or the menu open, is left
  // alone so this never eats a keystroke that belongs somewhere else.
  React.useEffect(() => {
    if (phase !== "item" || warnOpen || labsOpen || menuOpen) return;
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const key = event.key.toLowerCase();
      const letter = /^[a-e]$/.test(key) ? key.toUpperCase() : /^[1-5]$/.test(key) ? "ABCDE"[Number(key) - 1] : null;
      if (letter && item && item.options.some((option) => option.letter === letter)) {
        setSelected((prev) => ({ ...prev, [item.id]: letter }));
        event.preventDefault();
        return;
      }
      if (key === "arrowright") {
        setIndex((i) => Math.min(i + 1, items.length - 1));
        event.preventDefault();
        return;
      }
      if (key === "arrowleft") {
        setIndex((i) => Math.max(i - 1, 0));
        event.preventDefault();
        return;
      }
      if (key === "f" && item) {
        setMarked((prev) => ({ ...prev, [item.id]: !prev[item.id] }));
        event.preventDefault();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [phase, warnOpen, labsOpen, menuOpen, item, items.length]);

  // The menu owns theme and zoom once it is used, but a caller that changes
  // the prop (the preview page reads ?theme= and ?zoom= after mount) still has
  // to win: without this the query-string states silently rendered as default.
  React.useEffect(() => setThemeNow(theme), [theme]);
  React.useEffect(() => setZoomNow(zoom), [zoom]);

  // A menu that only closes on its own gear strands a keyboard user inside it.
  React.useEffect(() => {
    if (!menuOpen && !submenu && !warnOpen && !helpOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // Dialogs first: Escape on the warning or the help panel must not also
      // close something behind it.
      if (warnOpen) { setWarnOpen(false); return; }
      if (helpOpen) { setHelpOpen(false); return; }
      setSubmenu(null);
      setMenuOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [menuOpen, submenu, warnOpen, helpOpen]);

  const [mounted, setMounted] = React.useState(false);
  React.useEffect(() => setMounted(true), []);

  if (!item) return null;

  // One menu, three rows, two submenus - the capture shows it open under the
  // gear on the Result Summary. Resize Text drives the zoom class and Color
  // Theme the dark class, so both are real controls here, not pictures of one.
  const settingsMenu = menuOpen ? (
    <div id="nbme-settings-menu" className={styles.menu} role="menu">
      <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded={submenu === "text"} aria-controls={submenu === "text" ? "nbme-submenu-text" : undefined} className={styles.menuRow} onClick={() => setSubmenu(submenu === "text" ? null : "text")}>
        <span>{t("nbme.resizeText")}</span>
        <span aria-hidden>&#9654;</span>
      </button>
      {submenu === "text" ? (
        <div id="nbme-submenu-text" className={styles.submenu} role="menu">
          {([100, 125, 150, 175, 200] as const).map((level) => (
            <button
              key={level}
              type="button"
              role="menuitem"
              className={zoomNow === level ? `${styles.menuRow} ${styles.menuRowOn}` : styles.menuRow}
              onClick={() => { setZoomNow(level); setSubmenu(null); }}
            >
              {formatPercent(lang, level)}
            </button>
          ))}
        </div>
      ) : null}
      <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded={submenu === "theme"} aria-controls={submenu === "theme" ? "nbme-submenu-theme" : undefined} className={styles.menuRow} onClick={() => setSubmenu(submenu === "theme" ? null : "theme")}>
        <span>{t("nbme.colorTheme")}</span>
        <span aria-hidden>&#9654;</span>
      </button>
      {submenu === "theme" ? (
        <div id="nbme-submenu-theme" className={styles.submenu} role="menu">
          <button
            type="button"
            role="menuitem"
            className={themeNow === "default" ? `${styles.menuRow} ${styles.menuRowOn}` : styles.menuRow}
            onClick={() => { setThemeNow("default"); setSubmenu(null); }}
          >
            {t("nbme.themeDefault")}
          </button>
          <button
            type="button"
            role="menuitem"
            className={themeNow === "dark" ? `${styles.menuRow} ${styles.menuRowOn}` : styles.menuRow}
            onClick={() => { setThemeNow("dark"); setSubmenu(null); }}
          >
            {t("nbme.themeDark")}
          </button>
        </div>
      ) : null}
      <button
        type="button"
        role="menuitem"
        className={styles.menuRow}
        onClick={() => { setMenuOpen(false); setSubmenu(null); setHelpOpen(true); }}
      >
        {t("nbme.help")}
      </button>
    </div>
  ) : null;

  if (phase === "review") {
    // ── Block review: RECONSTRUCTED, not captured ────────────────────────
    // The captured stylesheets carry review class names but no capture of the
    // screen exists. Rows reuse the navigator's vocabulary (filled dot =
    // unanswered, flag = marked) so a student reads one set of symbols in both
    // places, and a row returns to its item. The skin prints a grade only when
    // the engine hands one in; it never computes or invents a score.
    const grades = new Map((review ?? []).map((row) => [row.id, row.correct]));
    return (
      <div
        className={`${styles.skin} ${themeNow === "dark" ? styles.themeDark : ""} ${styles[`zoom${zoomNow}`]} ${styles.reviewSkin}`}
        dir="auto"
      >
        <div className={styles.summaryTop}>
          <button
            type="button"
            className={styles.summaryGear}
            aria-label={t("nbme.settings")}
            aria-expanded={menuOpen}
            aria-controls={menuOpen ? "nbme-settings-menu" : undefined}
            onClick={() => setMenuOpen((v) => !v)}
          >
            <Settings size={20} />
            <span aria-hidden>&#9662;</span>
          </button>
        </div>
        {settingsMenu}
        <div className={styles.reviewHead}>
          <strong>{t("nbme.reviewTitle")}</strong>
          <span className={styles.reviewSub}>{t("nbme.reviewSub")}</span>
        </div>
        <ol className={styles.reviewList}>
          {items.map((row, i) => {
            const grade = grades.get(row.id);
            const isAnswered = Boolean(selected[row.id]);
            const isMarked = Boolean(marked[row.id]);
            return (
              <li key={row.id}>
                <button type="button" className={styles.reviewRow} onClick={() => { setIndex(i); setPhase("item"); }}>
                  <span className={styles.navGlyph} aria-hidden>
                    {isAnswered ? null : <span className={styles.navDot} />}
                  </span>
                  <span className={styles.reviewNum}>{i + 1}</span>
                  <span className={styles.reviewFlag} aria-hidden>{isMarked ? "\u2691" : ""}</span>
                  <span className={styles.reviewText}>
                    {row.stem.find((b) => b.kind === "paragraph")?.text ?? ""}
                  </span>
                  <span
                    className={
                      grade === true
                        ? `${styles.reviewGrade} ${styles.reviewGradeRight}`
                        : grade === false
                          ? `${styles.reviewGrade} ${styles.reviewGradeWrong}`
                          : styles.reviewGrade
                    }
                  >
                    {grade === true
                      ? t("nbme.reviewCorrect")
                      : grade === false
                        ? t("nbme.reviewIncorrect")
                        : t("nbme.reviewUngraded")}
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
        <div className={styles.reviewBottom}>
          <button type="button" className={styles.reviewBack} onClick={() => setPhase("summary")}>
            {t("nbme.reviewBack")}
          </button>
        </div>
      </div>
    );
  }

  if (phase === "summary") {
    // The capture's Result Summary is stripped chrome: a top bar with only the
    // gear, no navigator, no clock, and a serif face (that frame ships without
    // the item stylesheet). Reproduced as it renders, not as it might be tidied.
    const pct = result ? Math.round((result.correct / Math.max(result.total, 1)) * 100) : null;
    // The summary keeps the light chrome the capture shows. The dark class is
    // built for the item grid, where every surface has its own colour; applied
    // here it turned the text white on a white page, so the summary has no dark
    // variant rather than a broken one.
    return (
      <div className={`${styles.skin} ${styles.summarySkin}`} dir="auto">
        <div className={styles.summaryTop}>
          <button
            type="button"
            className={styles.summaryGear}
            aria-label={t("nbme.settings")}
            aria-expanded={menuOpen}
            aria-controls={menuOpen ? "nbme-settings-menu" : undefined}
            onClick={() => setMenuOpen((v) => !v)}
          >
            <Settings size={20} />
            <span aria-hidden>&#9662;</span>
          </button>
        </div>
        {settingsMenu}


        <div className={styles.summaryBody}>
          <p className={styles.summaryLine}>{t("nbme.completed")}</p>
          <p className={styles.summaryLink}>{t("nbme.resultSummary")}</p>
          {result ? (
            <div className={styles.summaryScore}>
              <p className={styles.summaryStrong}>{t("nbme.correctlyAnswered")}</p>
              <p className={styles.summaryLine}>
                {t("nbme.scoreLine", { correct: result.correct, total: result.total, percent: pct ?? 0 })}
              </p>
            </div>
          ) : null}
          <button type="button" className={styles.summaryClose} onClick={() => { setPhase("item"); onClose?.(); }}>
            {t("nbme.close")}
          </button>
        </div>
        <div className={styles.summaryBottom}>
          <button type="button" className={styles.reviewOpen} onClick={() => setPhase("review")}>
            {t("nbme.reviewOpen")}
          </button>
        </div>
      </div>
    );
  }

  const shell = (
    <div className={`${styles.skin} ${themeNow === "dark" ? styles.themeDark : ""} ${styles[`zoom${zoomNow}`]}`} dir="auto">
      {/* ── Left: question status ── */}
      <div className={styles.nav}>
        <div className={styles.navHeader}>{t("nbme.questionStatus")}</div>
        <div className={styles.navList}>
          {items.map((row, i) => {
            // The legend, from the captured panel: no glyph beside the number
            // means answered, a filled dot means unanswered, a red flag on the
            // right means marked, and the current row is the blue one.
            const isCurrent = i === index;
            const isAnswered = Boolean(selected[row.id]);
            const isMarked = Boolean(marked[row.id]);
            return (
              <button
                key={row.id}
                type="button"
                onClick={() => setIndex(i)}
                className={styles.navRow}
                style={
                  isCurrent
                    ? themeNow === "dark"
                      // The capture's dark theme marks the current row in cyan
                      // with black text, not in the bar blue.
                      ? { background: "#94eaff", color: "#000", outline: "1px solid #94eaff", outlineOffset: "-3px" }
                      : { background: "#004976", color: "#fff", outline: "1px solid #fff", outlineOffset: "-3px" }
                    : undefined
                }
                aria-current={isCurrent ? "true" : undefined}
                aria-label={t("nbme.navItem", { n: i + 1 })}
              >
                <span className={styles.navGlyph} aria-hidden>
                  {isAnswered ? null : <span className={styles.navDot} />}
                </span>
                <span>{i + 1}</span>
                <span className={styles.navFlag} aria-hidden>
                  {isMarked ? "\u2691" : ""}
                </span>
              </button>
            );
          })}
          <div className={styles.navKey}>{t("nbme.key")}</div>
        </div>
      </div>

      {/* ── Top bar ── */}
      <div className={styles.top}>
        <div className={styles.itemBox}>
          <div>
            {/* The bar counts the item on screen, not the first item of the block: the
              keyboard and the navigator both move `index`, and a header that
              stayed on the block's first number would name the wrong item. */}
            <strong>{t("nbme.itemOf", { n: block.item + index, total: block.total })}</strong>
          </div>
          <div>
            <strong>{t("nbme.blockOf", { n: block.block, total: block.blocks })}</strong>
          </div>
        </div>
        <div className={styles.pager}>
          <span className={styles.pagerSlot}>
            <button
              type="button"
              className={styles.pagerButton}
              onClick={() => setIndex((i) => Math.max(0, i - 1))}
              disabled={index === 0}
              aria-label={t("nbme.previous")}
            >
              <ArrowLeft size={18} className="rtl-flip-x" />
            </button>
            <span className={styles.pagerLabel}>{t("nbme.previous")}</span>
          </span>
          <span dir="ltr">{`${index + 1} / ${items.length}`}</span>
          <span className={styles.pagerSlot}>
            <button
              type="button"
              className={styles.pagerButton}
              onClick={() => setIndex((i) => Math.min(items.length - 1, i + 1))}
              disabled={index === items.length - 1}
              aria-label={t("nbme.next")}
            >
              <ArrowRight size={18} className="rtl-flip-x" />
            </button>
            <span className={styles.pagerLabel}>{t("nbme.next")}</span>
          </span>
        </div>
        <div className={styles.tools}>
          <button type="button" className={styles.tool} onClick={() => setLabsOpen((v) => !v)} aria-pressed={labsOpen} aria-label={t("nbme.labValues")}>
            <FlaskConical size={22} />
            <span>{t("nbme.labValues")}</span>
          </button>
          <button type="button" className={styles.tool} disabled title={t("nbme.notBuilt")} aria-label={t("nbme.notes")}>
            <Pencil size={22} />
            <span>{t("nbme.notes")}</span>
          </button>
          <button type="button" className={styles.tool} disabled title={t("nbme.notBuilt")} aria-label={t("nbme.calculator")}>
            <Calculator size={22} />
            <span>{t("nbme.calculator")}</span>
          </button>
          <button type="button" className={styles.tool} aria-expanded={menuOpen} aria-controls={menuOpen ? "nbme-settings-menu" : undefined} aria-label={t("nbme.settings")} onClick={() => setMenuOpen((v) => !v)}>
            <Settings size={22} />
            <span>{t("nbme.settings")}</span>
          </button>
        </div>
      </div>

      {/* ── Item ── */}
      <div className={styles.main}>
        {/* The chrome mirrors; the item does not. Stems, options and lab
            tables are English content, so they stay LTR inside an RTL shell. */}
        <div className={styles.column} dir="ltr" style={{ unicodeBidi: "isolate" }}>
          <label className={styles.mark}>
            <input
              type="checkbox"
              checked={Boolean(marked[item.id])}
              onChange={(e) => setMarked((prev) => ({ ...prev, [item.id]: e.target.checked }))}
            />
            <span className={styles.flag} aria-hidden>
              &#9873;
            </span>
            {t("nbme.markQuestion")}
          </label>

          <div className={styles.stem}>
            {item.stem.map((block, i) =>
              block.kind === "paragraph" ? (
                <p key={i}>{block.text}</p>
              ) : (
                <div key={i} className={styles.labs}>
                  {block.rows.map((row) => (
                    <React.Fragment key={row.label}>
                      <span className={styles.labsLabel}>{row.label}</span>
                      <span className={styles.labsValue} dir="ltr">
                        {row.value}
                      </span>
                    </React.Fragment>
                  ))}
                </div>
              ),
            )}
          </div>

          <div className={styles.options} role="radiogroup" aria-label={t("nbme.options")}>
            {item.options.map((option) => {
              const isStruck = struckHere.includes(option.letter);
              return (
                <div key={option.letter} className={isStruck ? `${styles.option} ${styles.optionStruck}` : styles.option}>
                  <input
                    type="radio"
                    className={styles.optionRadio}
                    name={`nbme-${item.id}`}
                    checked={selected[item.id] === option.letter}
                    onChange={() => setSelected((prev) => ({ ...prev, [item.id]: option.letter }))}
                    aria-label={`${option.letter}. ${option.text}`}
                  />
                  <span className={styles.optionText}>
                    {option.letter}. {option.text}
                  </span>
                  <button
                    type="button"
                    className={styles.strikeButton}
                    onClick={() => toggleStrike(item.id, option.letter)}
                    aria-pressed={isStruck}
                    aria-label={t("nbme.strike", { letter: option.letter })}
                  >
                    {/* The capture's control is an S with a line through it;
                        an icon at this size reads as a digit. */}
                    <span className={styles.strikeGlyph} aria-hidden>
                      S
                    </span>
                  </button>
                </div>
              );
            })}
          </div>

          <button type="button" className={styles.proceed} onClick={() => setIndex((i) => Math.min(items.length - 1, i + 1))}>
            {t("nbme.proceed")}
          </button>
        </div>
      </div>

      {/* ── Bottom bar ── */}
      <div className={styles.bottom}>
        <div className={styles.timers}>
          <div>
            {t("nbme.blockTime")}: <strong dir="ltr">{mmss(blockSeconds)}</strong>
          </div>
          <div>
            {t("nbme.dayTime")}: <strong dir="ltr">{mmss(daySeconds)}</strong>
          </div>
        </div>
        <div className={styles.lock}>
          <Lock size={14} />
          <span>{t("nbme.lock")}</span>
        </div>
        <button type="button" className={styles.endBlock} onClick={requestEndBlock}>
          <span className={styles.endBlockIcon}>
            <RotateCcw size={11} />
          </span>
          <span>{t("nbme.endBlock")}</span>
        </button>
      </div>

      {settingsMenu}

      {/* ── Help ── */}
      {helpOpen ? (
        <div className={styles.dialogWrap} role="dialog" aria-modal="true" aria-labelledby="nbme-help-title" ref={helpRef}>
          <div className={styles.dialog}>
            <div className={styles.dialogTitle}>
              <span id="nbme-help-title" className={styles.dialogTitleText}>
                {t("nbme.helpTitle")}
              </span>
              <button type="button" className={styles.dialogClose} onClick={() => setHelpOpen(false)} aria-label={t("nbme.close")}>
                <X size={12} />
              </button>
            </div>
            <div className={styles.dialogBody}>
              <p>{t("nbme.helpKeys")}</p>
              <p>{t("nbme.helpMark")}</p>
              <div className={styles.dialogButtons}>
                <button type="button" className={styles.dialogPrimary} onClick={() => setHelpOpen(false)}>
                  {t("nbme.close")}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {/* ── End Block warning ── */}
      {warnOpen ? (
        <div className={styles.dialogWrap} role="dialog" aria-modal="true" aria-labelledby="nbme-warning-title" ref={warnRef}>
          <div className={styles.dialog}>
            <div className={styles.dialogTitle}>
              <span id="nbme-warning-title" className={styles.dialogTitleText}>
                {t("nbme.warningTitle")}
              </span>
              <button type="button" className={styles.dialogClose} onClick={() => setWarnOpen(false)} aria-label={t("nbme.close")}>
                <X size={12} />
              </button>
            </div>
            <div className={styles.dialogBody}>
              <p>{t("nbme.unansweredLine", { n: unanswered })}</p>
              <p>{t("nbme.cannotReturn")}</p>
              <div className={styles.dialogButtons}>
                <button type="button" className={styles.dialogPrimary} onClick={confirmEndBlock}>
                  {t("nbme.endBlockConfirm")}
                </button>
                <button type="button" className={styles.dialogSecondary} onClick={() => setWarnOpen(false)}>
                  {t("nbme.remainInBlock")}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {/* ── Lab values, docked right like the original ── */}
      {labsOpen ? (
        <aside className={styles.labPanel} aria-label={t("nbme.labValues")}>
          <button type="button" className={styles.labClose} onClick={() => setLabsOpen(false)} aria-label={t("nbme.close")}>
            <X size={14} />
          </button>
          <div className={styles.labSearchRow}>
            <input aria-label={t("nbme.labSearch")}
              className={styles.labSearch}
              placeholder={t("nbme.labSearch")}
              value={labQuery}
              onChange={(e) => setLabQuery(e.target.value)}
            />
            <label className={styles.labSi}>
              <input type="checkbox" /> {t("nbme.siIntervals")}
            </label>
          </div>
          <div className={styles.labTabs}>
            {tabs.map((tab, i) => (
              <button
                key={tab}
                type="button"
                className={i === labTab ? `${styles.labTab} ${styles.labTabActive}` : styles.labTab}
                onClick={() => setLabTab(i)}
              >
                {tab}
              </button>
            ))}
          </div>
          <div className={styles.labTable}>
            <div className={styles.labHead}>
              <span>{t("nbme.labTest")}</span>
              <span>{t("nbme.labRange")}</span>
            </div>
            {rows.length === 0 ? (
              // An empty table with only its headers reads as a broken panel;
              // say that nothing matched the search.
              <div className={styles.labRow}>
                <span className={styles.labEmpty}>{t("nbme.labNoMatch", { q: labQuery })}</span>
              </div>
            ) : (
              rows.map((row, i) => (
                <div key={row.test} className={i % 2 ? `${styles.labRow} ${styles.labRowAlt}` : styles.labRow}>
                  <span>{row.test}</span>
                  <span dir="ltr">{row.range}</span>
                </div>
              ))
            )}
          </div>
        </aside>
      ) : null}
    </div>
  );

  // Rendered at the document root: the app's providers put transforms on their
  // wrappers, and a fixed-position child of a transformed ancestor anchors to
  // that ancestor instead of the viewport.
  return mounted ? createPortal(shell, document.body) : null;
}
