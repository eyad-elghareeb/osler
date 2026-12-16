"use client";

import * as React from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, ArrowRight, Calculator, FlaskConical, Lock, Pencil, RotateCcw, Settings, Strikethrough, X } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import styles from "./nbme.module.css";

/**
 * The NBME skin: one page with the original's regions in the same places.
 *
 * Built from a live capture of the real interface (SPEC-04c13261.md), not from
 * memory: 64px and 44px bars, a 104px status panel, a 56vw stem column, one
 * bordered option group with 39.39px rows. The stylesheet is a CSS module, so
 * none of it can reach the rest of the app.
 *
 * This is the frame and the item screen. The end-of-block review, the
 * calculator and the Color Theme / Resize Text states are captured but not
 * built yet; the tools that open them are inert here on purpose.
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
}

function mmss(total: number): string {
  const safe = Math.max(0, Math.floor(total));
  return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, "0")}`;
}

export function NbmeScreen({ items, block, blockSeconds, daySeconds, startIndex = 0, onEndBlock, labValues }: NbmeScreenProps) {
  const { t } = useI18n();
  const [index, setIndex] = React.useState(Math.min(Math.max(startIndex, 0), Math.max(items.length - 1, 0)));
  const [selected, setSelected] = React.useState<Record<string, string>>({});
  const [struck, setStruck] = React.useState<Record<string, string[]>>({});
  const [marked, setMarked] = React.useState<Record<string, boolean>>({});
  const [labsOpen, setLabsOpen] = React.useState(false);
  const [labTab, setLabTab] = React.useState(0);
  const [labQuery, setLabQuery] = React.useState("");

  const item = items[index];
  const struckHere = item ? struck[item.id] ?? [] : [];

  const toggleStrike = (id: string, letter: string) => {
    setStruck((prev) => {
      const list = prev[id] ?? [];
      return { ...prev, [id]: list.includes(letter) ? list.filter((l) => l !== letter) : [...list, letter] };
    });
  };

  const rows = (labValues ?? []).filter((row) => !labQuery || row.test.toLowerCase().includes(labQuery.toLowerCase()));
  const tabs = [t("nbme.tabSerum"), t("nbme.tabCsf"), t("nbme.tabBlood"), t("nbme.tabUrine")];

  const [mounted, setMounted] = React.useState(false);
  React.useEffect(() => setMounted(true), []);

  if (!item) return null;

  const shell = (
    <div className={styles.skin} dir="auto">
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
                    ? { background: "#004976", color: "#fff", outline: "1px solid #fff", outlineOffset: "-3px" }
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
            <strong>{t("nbme.itemOf", { n: block.item, total: block.total })}</strong>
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
          <button type="button" className={styles.tool} onClick={() => setLabsOpen((v) => !v)} aria-pressed={labsOpen}>
            <FlaskConical size={22} />
            <span>{t("nbme.labValues")}</span>
          </button>
          <button type="button" className={styles.tool} disabled title={t("nbme.notBuilt")}>
            <Pencil size={22} />
            <span>{t("nbme.notes")}</span>
          </button>
          <button type="button" className={styles.tool} disabled title={t("nbme.notBuilt")}>
            <Calculator size={22} />
            <span>{t("nbme.calculator")}</span>
          </button>
          <button type="button" className={styles.tool} disabled title={t("nbme.notBuilt")}>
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
                    <Strikethrough size={16} />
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
        <button type="button" className={styles.endBlock} onClick={onEndBlock}>
          <span className={styles.endBlockIcon}>
            <RotateCcw size={11} />
          </span>
          <span>{t("nbme.endBlock")}</span>
        </button>
      </div>

      {/* ── Lab values, docked right like the original ── */}
      {labsOpen ? (
        <aside className={styles.labPanel} aria-label={t("nbme.labValues")}>
          <button type="button" className={styles.labClose} onClick={() => setLabsOpen(false)} aria-label={t("nbme.close")}>
            <X size={14} />
          </button>
          <div className={styles.labSearchRow}>
            <input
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
            {rows.map((row, i) => (
              <div key={row.test} className={i % 2 ? `${styles.labRow} ${styles.labRowAlt}` : styles.labRow}>
                <span>{row.test}</span>
                <span dir="ltr">{row.range}</span>
              </div>
            ))}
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
