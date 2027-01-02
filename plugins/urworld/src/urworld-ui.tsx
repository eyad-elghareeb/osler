"use client";

import * as React from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/components/osler/i18n-provider";
import { menuNavTarget } from "@/lib/osler/menu-nav";
import { useModalFocus } from "@/lib/osler/use-modal-focus";

/** UrWorld toolbar icon set (inline paths, drawn for Osler). */
export function UrwIco({ n, s = 26 }: { n: string; s?: number }) {
  const p = {
    width: s,
    height: s,
    viewBox: "0 0 32 32",
    fill: "none",
    stroke: "#fff",
    strokeWidth: 2,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
  };
  const paths: Record<string, React.ReactNode> = {
    prev: <path d="M4 16l12-9v6h12v6H16v6z" fill="#fff" fillOpacity=".15" />,
    next: <path d="M28 16L16 7v6H4v6h12v6z" fill="#fff" fillOpacity=".15" />,
    full: <><path d="M4 11V4h7M21 4h7v7M28 21v7h-7M11 28H4v-7" /></>,
    help: <><circle cx="16" cy="16" r="12" /><path d="M12.5 12.5a3.5 3.5 0 117 0c0 2.5-3.5 2.5-3.5 5.5M16 23h.01" /></>,
    flask: <><path d="M12 4h8M14 4v8L6 26h20L18 12V4" fill="#7fd3f7" fillOpacity=".8" /></>,
    notes: <><rect x="4" y="6" width="18" height="12" fill="#fff" fillOpacity=".9" stroke="none" /><path d="M10 28l16-16 3 3L13 31z" fill="#f5a623" stroke="#fff" /></>,
    calc: <><rect x="6" y="3" width="20" height="26" rx="2" fill="#ddd" stroke="#555" /><rect x="9" y="6" width="14" height="5" fill="#fff" stroke="#555" /><path d="M10 15h2M15 15h2M20 15h2M10 20h2M15 20h2M20 20h2M10 25h2M15 25h2M20 25h2" stroke="#444" /></>,
    contrast: <><circle cx="16" cy="16" r="12" fill="#fff" /><path d="M16 4a12 12 0 000 24z" fill="#000" stroke="none" /></>,
    gear: <><circle cx="16" cy="16" r="4" /><path d="M16 3v4M16 25v4M3 16h4M25 16h4M7 7l3 3M22 22l3 3M7 25l3-3M22 10l3-3" /></>,
    menu: <path d="M5 8h22M5 16h22M5 24h22" strokeWidth="3" />,
    more: <><circle cx="8" cy="16" r="2.5" fill="#fff" /><circle cx="16" cy="16" r="2.5" fill="#fff" /><circle cx="24" cy="16" r="2.5" fill="#fff" /></>,
    book: <><rect x="8" y="4" width="16" height="24" rx="1" /><path d="M12 10h8M12 15h8M12 20h5" /></>,
    bolt: <path d="M18 3L8 18h7l-2 11 11-16h-8z" fill="#fff" />,
    chat: <path d="M4 6h24v16H15l-7 6v-6H4z" />,
    stop: <polygon points="11,3 21,3 29,11 29,21 21,29 11,29 3,21 3,11" fill="#e0262a" stroke="#fff" />,
  };
  return <svg {...p} aria-hidden="true">{paths[n]}</svg>;
}

export function UrwFlag({ on }: { on: boolean }) {
  return (
    <svg width="26" height="26" viewBox="0 0 26 26" aria-hidden="true">
      <path d="M6 24V3" stroke="#555" strokeWidth="2" />
      <path d="M6 4c4-2 7 2 12 0v10c-5 2-8-2-12 0z" fill={on ? "#d9232d" : "#c8242b"} stroke="#8a1117" strokeWidth=".8" />
    </svg>
  );
}

/** UrWorld draggable calculator. */
export function UrwCalculator({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const [pos, setPos] = React.useState({ x: 0, y: 0 });
  const [disp, setDisp] = React.useState("0");
  const [acc, setAcc] = React.useState<number | null>(null);
  const [op, setOp] = React.useState<string | null>(null);
  const [fresh, setFresh] = React.useState(true);
  const [mem, setMem] = React.useState(0);
  const drag = React.useRef<{ dx: number; dy: number } | null>(null);

  React.useEffect(() => {
    setPos({ x: Math.max(0, window.innerWidth - 270), y: Math.max(0, window.innerHeight - 340) });
  }, []);

  const calc = (a: number, b: number, o: string | null) =>
    o === "+" ? a + b : o === "-" ? a - b : o === "*" ? a * b : o === "/" ? (b === 0 ? NaN : a / b) : b;
  const show = (v: number) => setDisp(Number.isFinite(v) ? String(parseFloat(v.toPrecision(12))) : "Error");
  const press = (k: string) => {
    const cur = parseFloat(disp) || 0;
    if (/^\d$/.test(k)) {
      setDisp(fresh || disp === "0" ? k : disp + k);
      setFresh(false);
    } else if (k === ".") {
      if (fresh) { setDisp("0."); setFresh(false); }
      else if (!disp.includes(".")) setDisp(disp + ".");
    } else if (["+", "-", "*", "/"].includes(k)) {
      const v = acc !== null && op && !fresh ? calc(acc, cur, op) : cur;
      if (acc !== null && op && !fresh) show(v);
      setAcc(v);
      setOp(k);
      setFresh(true);
    } else if (k === "=") {
      if (op && acc !== null) { const v = calc(acc, cur, op); show(v); setAcc(null); setOp(null); setFresh(true); }
    } else if (k === "C") { setDisp("0"); setAcc(null); setOp(null); setFresh(true); }
    else if (k === "±") setDisp(String(-cur));
    else if (k === "sqrt") { show(Math.sqrt(cur)); setFresh(true); }
    else if (k === "inv") { show(1 / cur); setFresh(true); }
    else if (k === "M+") setMem(mem + cur);
    else if (k === "MC") setMem(0);
    else if (k === "MR") { setDisp(String(mem)); setFresh(true); }
  };
  const rows = [
    ["M+", "MR", "MC", "C"], ["±", "sqrt", "inv", "/"], ["7", "8", "9", "*"],
    ["4", "5", "6", "-"], ["1", "2", "3", "+"],
  ];
  const label: Record<string, string> = { sqrt: "√x", inv: "1/x", "/": "÷", "*": "×", "-": "−" };
  const cls = (k: string) =>
    /^M/.test(k) ? "km" : k === "C" ? "kc" : ["±", "sqrt", "inv", "/", "*", "-", "+"].includes(k) ? "ko" : "kn";

  return (
    <div className="calc" style={{ left: pos.x, top: pos.y }}>
      <div
        className="calc-h"
        onPointerDown={(e) => {
          drag.current = { dx: e.clientX - pos.x, dy: e.clientY - pos.y };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => drag.current && setPos({ x: e.clientX - drag.current.dx, y: e.clientY - drag.current.dy })}
        onPointerUp={() => { drag.current = null; }}
      >
        {t("urworld.calculator")}
        <button className="x" onClick={onClose} onPointerDown={(e) => e.stopPropagation()}>✕</button>
      </div>
      <div className="calc-b">
        <div className="calc-d"><span className="m">{mem !== 0 ? "M" : ""}</span><span className="v">{disp}</span></div>
        {rows.map((r, i) => <div className="calc-r" key={i}>{r.map((k) => <button key={k} className={cls(k)} onClick={() => press(k)}>{label[k] || k}</button>)}</div>)}
        <div className="calc-r">
          <button className="kn" style={{ flex: 1 }} onClick={() => press("0")}>0</button>
          <button className="kn" onClick={() => press(".")}>.</button>
          <button className="keq" onClick={() => press("=")}>=</button>
        </div>
      </div>
    </div>
  );
}

/** Standard lab reference intervals (Serum / CSF / Blood / Urine). */
export const URW_LAB_TABS: Record<string, Array<[string, string]>> = {
  Serum: [
    ["Sodium", "135-145 mEq/L"], ["Potassium", "3.5-5.0 mEq/L"], ["Chloride", "98-107 mEq/L"],
    ["CO2", "22-29 mEq/L"], ["BUN", "7-20 mg/dL"], ["Creatinine", "0.6-1.3 mg/dL"],
    ["Glucose", "70-99 mg/dL"], ["Calcium", "8.5-10.5 mg/dL"], ["Albumin", "3.5-5.0 g/dL"],
    ["Total Protein", "6.0-8.0 g/dL"], ["ALT", "7-55 U/L"], ["AST", "8-48 U/L"],
    ["Alkaline Phosphatase", "40-130 U/L"], ["Total Bilirubin", "0.1-1.2 mg/dL"],
  ],
  Cerebrospinal: [
    ["Appearance", "Clear, colorless"], ["Opening pressure", "50-200 mm H2O"],
    ["WBC", "0-5 cells/µL"], ["RBC", "0 cells/µL"], ["Protein", "15-45 mg/dL"],
    ["Glucose", "45-80 mg/dL"],
  ],
  Blood: [
    ["WBC", "4,500-11,000 /µL"], ["Hemoglobin", "13.5-17.5 g/dL (M), 12.0-15.5 g/dL (F)"],
    ["Hematocrit", "41-53% (M), 36-46% (F)"], ["Platelets", "150,000-400,000 /µL"],
    ["MCV", "80-100 fL"], ["INR", "0.8-1.2"], ["PT", "11-13.5 sec"], ["aPTT", "25-35 sec"],
  ],
  "Urine and BMI": [
    ["Specific gravity", "1.005-1.030"], ["pH", "4.5-8.0"], ["Protein", "Negative"],
    ["Glucose", "Negative"], ["BMI", "18.5-24.9 kg/m²"],
  ],
};

export function UrwLabPanel({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const [tab, setTab] = React.useState("Serum");
  const [q, setQ] = React.useState("");
  const [si, setSi] = React.useState(false);
  const rows = URW_LAB_TABS[tab].filter(([a]) => a.toLowerCase().includes(q.toLowerCase()));
  return (
    <div className="lab">
      <div className="lab-top">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="" aria-label={t("urworld.labValues")} />
        <label><input type="checkbox" checked={si} onChange={(e) => setSi(e.target.checked)} /> {t("urworld.siIntervals")}</label>
        <button className="x" onClick={onClose}>✕</button>
      </div>
      <div className="lab-tabs">
        {Object.keys(URW_LAB_TABS).map((t) => (
          <button key={t} className={t === tab ? "on" : ""} onClick={() => setTab(t)}>{t}</button>
        ))}
      </div>
      <div className="lab-body">
        <table>
          <thead><tr><th>{tab}</th><th>{t("urworld.referenceRange")}</th></tr></thead>
          <tbody>
            {rows.map(([a, b]) => (
              <tr key={a}><td>{a}</td><td>{si ? `${b} (${t("urworld.siIntervals")})` : b}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function UrwModal({
  title,
  color = "#f8a858",
  dark = false,
  nbme = false,
  wide = false,
  children,
  actions,
}: {
  title: string;
  color?: string;
  dark?: boolean;
  /** NBME theme of the runner: re-skins the portalled modal to match. */
  nbme?: boolean;
  wide?: boolean;
  children: React.ReactNode;
  actions: React.ReactNode;
}) {
  // aria-modal has to mean it: trap Tab inside (document-level guard),
  // restore focus to the trigger on close. Without this Tab walked into
  // the runner and Space/Enter activated timer/end/choices behind the
  // end/settings/time-up modals.
  const boxRef = useModalFocus<HTMLDivElement>(true);

  // Escape dismisses via the modal's cancel/close action (never its
  // confirm), and initial focus lands on that safe action.
  React.useEffect(() => {
    const box = boxRef.current;
    const cancel = box?.querySelector<HTMLElement>(".mo-f .no") ?? box?.querySelector<HTMLElement>(".mo-f button");
    cancel?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      cancel?.click();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [boxRef]);

  // Portal to body so the runner's full-screen stacking context cannot trap
  // its own modals beneath studio dialogs mounted later at the same z-index.
  return createPortal(
    <div className={`urworld-portal${dark ? " dark" : ""}${nbme ? " nbme-theme" : ""}`}>
      <div className="mo">
        <div ref={boxRef} className={wide ? "mo-box mo-wide" : "mo-box"} role="dialog" aria-modal="true" aria-label={title}>
        <div className="mo-h" style={{ background: color }}>{title}</div>
          <div className="mo-b">{children}</div>
          <div className="mo-f">{actions}</div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * The bar's overflow menu, for bars too narrow to hold the two tools that open
 * their own window (see the `uwbar` container query in urworld.css).
 *
 * Portalled to the body because the bar is a scroll container and would clip a
 * child panel, and placed by measurement rather than CSS so it can flip in RTL
 * and stay on screen near an edge. A transparent backdrop catches a touch
 * outside the menu; Escape and any scroll close it too, since the trigger moves
 * with the bar.
 */
export function UrwMoreMenu({
  anchor,
  dark,
  nbme = false,
  items,
  onClose,
}: {
  anchor: HTMLElement | null;
  dark: boolean;
  nbme?: boolean;
  items: Array<{ key: string; label: string; icon: string; on: boolean; onSelect: () => void }>;
  onClose: () => void;
}) {
  const boxRef = React.useRef<HTMLDivElement>(null);
  const [pos, setPos] = React.useState<{ top: number; left: number } | null>(null);

  React.useEffect(() => {
    const place = () => {
      const el = anchor;
      const box = boxRef.current;
      if (!el || !box) return;
      const rect = el.getBoundingClientRect();
      const width = box.offsetWidth;
      const height = box.offsetHeight;
      const rtl = getComputedStyle(el).direction === "rtl";
      const left = Math.min(
        Math.max(8, rtl ? rect.left : rect.right - width),
        Math.max(8, window.innerWidth - width - 8),
      );
      const below = rect.bottom + 4;
      const top = height && below + height > window.innerHeight - 8
        ? Math.max(8, rect.top - height - 4)
        : below;
      setPos({ top, left });
    };
    place();
    // The panel has no size until it paints; place it again once it does.
    const raf = requestAnimationFrame(place);
    const onKey = (e: KeyboardEvent) => {
      // Tab (either direction) closes the menu rather than leaving it open
      // behind focus; the default Tab move then continues from the trigger.
      if (e.key === "Tab") { onClose(); return; }
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    // The bar's container query hides the trigger above 860px. A hidden
    // trigger has no client rects; close instead of leaving the panel mounted.
    const closeIfTriggerGone = () => {
      if (anchor && (!anchor.isConnected || anchor.getClientRects().length === 0)) onClose();
    };
    const ro = typeof ResizeObserver !== "undefined" && anchor ? new ResizeObserver(closeIfTriggerGone) : null;
    if (ro && anchor) ro.observe(anchor);
    window.addEventListener("resize", closeIfTriggerGone);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", onClose, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      cancelAnimationFrame(raf);
      ro?.disconnect();
      window.removeEventListener("resize", closeIfTriggerGone);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", onClose, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [anchor, onClose]);

  // Arrow keys and Home/End walk the items, the same contract the content
  // context menu follows (src/lib/osler/menu-nav.ts). Tab and Escape keep
  // closing the menu through the listener above.
  const onMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(boxRef.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? []);
    const current = items.indexOf(document.activeElement as HTMLElement);
    const next = menuNavTarget(e.key, current, items.length);
    if (next === null) return;
    e.preventDefault();
    items[next]?.focus({ preventScroll: true });
  };

  // Focus enters the menu and returns to the trigger, like the modal does.
  // The panel is visibility:hidden until it has been placed, and a hidden
  // element cannot take focus, so focus waits for the first placement.
  const focusedRef = React.useRef(false);
  React.useEffect(() => {
    if (!pos || focusedRef.current) return;
    focusedRef.current = true;
    boxRef.current?.querySelector<HTMLElement>("[role=menuitemcheckbox]")?.focus({ preventScroll: true });
  }, [pos]);
  React.useEffect(() => () => anchor?.focus({ preventScroll: true }), [anchor]);

  return createPortal(
    <div className={`urw-more-portal${dark ? " dark" : ""}${nbme ? " nbme-theme" : ""}`}>
      <div className="urw-more-bd" aria-hidden="true" onPointerDown={onClose} />
      <div
        ref={boxRef}
        id="urworld-more-menu"
        className="urw-more"
        role="menu"
        onKeyDown={onMenuKeyDown}
        style={pos ? { top: pos.top, left: pos.left } : { visibility: "hidden" }}
      >
        {items.map((item) => (
          <button
            key={item.key}
            type="button"
            role="menuitemcheckbox"
            aria-checked={item.on}
            className={item.on ? "urw-more-item on" : "urw-more-item"}
            onClick={item.onSelect}
          >
            <UrwIco n={item.icon} s={20} />
            <span>{item.label}</span>
          </button>
        ))}
      </div>
    </div>,
    document.body,
  );
}
