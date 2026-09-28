"use client";

import * as React from "react";
import { motion, AnimatePresence } from "framer-motion";
import { FlaskConical, X, Search } from "lucide-react";
import { usePlatform } from "@/hooks/use-platform";
import {
  useResizableSidebar,
  SidebarResizeHandle,
} from "@/hooks/use-resizable-sidebar";
import { useSwipeBackDismiss } from "@/hooks/use-swipe-back-dismiss";
import { useI18n } from "./i18n-provider";
import { haptic } from "@/lib/osler/native";
import { MOTION_SPRING } from "@/lib/osler/motion";
import type { StringKey } from "@/lib/osler/i18n";

type LabCategory = "chem" | "hem" | "abg" | "coag" | "other";

const LAB_TAB_KEYS: { id: LabCategory; key: StringKey }[] = [
  { id: "chem", key: "lab.cat.chem" as StringKey },
  { id: "hem", key: "lab.cat.hem" as StringKey },
  { id: "abg", key: "lab.cat.abg" as StringKey },
  { id: "coag", key: "lab.cat.coag" as StringKey },
  { id: "other", key: "lab.cat.other" as StringKey },
];

interface LabUnit {
  label: string;
  range: string;
}

interface LabItem {
  name: string;
  range: string;
  note: string;
  /** Alternate unit systems, conventional first. When present the row
   *  renders a unit switcher and the global Conv/SI toggle picks index 0/1. */
  units?: LabUnit[];
}

const LABS_BY_CAT: Record<LabCategory, LabItem[]> = {
  chem: [
    { name: "Sodium (Na)", range: "135–145 mEq/L", note: "Major extracellular cation. Hyponatremia → SIADH, vomiting. Hypernatremia → DI, dehydration.", units: [{ label: "mEq/L", range: "135–145 mEq/L" }, { label: "mmol/L", range: "135–145 mmol/L" }] },
    { name: "Potassium (K)", range: "3.5–5.0 mEq/L", note: "Major intracellular cation. Hypokalemia → diuretics, diarrhea. Hyperkalemia → renal failure, ACEi.", units: [{ label: "mEq/L", range: "3.5–5.0 mEq/L" }, { label: "mmol/L", range: "3.5–5.0 mmol/L" }] },
    { name: "Chloride (Cl)", range: "98–107 mEq/L", note: "Follows Na. Elevated in hyperchloremic metabolic acidosis (e.g. diarrhea, RTA).", units: [{ label: "mEq/L", range: "98–107 mEq/L" }, { label: "mmol/L", range: "98–107 mmol/L" }] },
    { name: "Bicarbonate (HCO₃)", range: "22–28 mEq/L", note: "Primary buffer. Low in metabolic acidosis. High in metabolic alkalosis.", units: [{ label: "mEq/L", range: "22–28 mEq/L" }, { label: "mmol/L", range: "22–28 mmol/L" }] },
    { name: "BUN", range: "7–20 mg/dL", note: "Renal function + volume status. High → prerenal AKI, GI bleed, high protein.", units: [{ label: "mg/dL", range: "7–20 mg/dL" }, { label: "mmol/L", range: "2.5–7.1 mmol/L" }] },
    { name: "Creatinine (Cr)", range: "0.6–1.2 mg/dL", note: "Glomerular filtration marker. Rises in AKI, CKD. Used for eGFR calculation.", units: [{ label: "mg/dL", range: "0.6–1.2 mg/dL" }, { label: "µmol/L", range: "53–106 µmol/L" }] },
    { name: "Glucose (fasting)", range: "70–100 mg/dL", note: "Hyperglycemia → DM, stress. Hypoglycemia → insulinoma, liver failure, sepsis.", units: [{ label: "mg/dL", range: "70–100 mg/dL" }, { label: "mmol/L", range: "3.9–5.6 mmol/L" }] },
    { name: "Calcium (Ca)", range: "8.5–10.5 mg/dL", note: "Hypercalcemia → hyperPTH, malignancy. Hypocalcemia → hypoparathyroidism, Vit D def.", units: [{ label: "mg/dL", range: "8.5–10.5 mg/dL" }, { label: "mmol/L", range: "2.1–2.6 mmol/L" }] },
    { name: "Phosphate (PO₄)", range: "3.0–4.5 mg/dL", note: "Inversely related to Ca. High in renal failure. Low in hyperPTH, refeeding.", units: [{ label: "mg/dL", range: "3.0–4.5 mg/dL" }, { label: "mmol/L", range: "1.0–1.5 mmol/L" }] },
    { name: "Magnesium (Mg)", range: "1.7–2.2 mg/dL", note: "Hypomagnesemia → arrhythmia, hypokalemia (refractory). Hypermagnesemia → renal failure.", units: [{ label: "mg/dL", range: "1.7–2.2 mg/dL" }, { label: "mmol/L", range: "0.7–0.9 mmol/L" }] },
    { name: "Albumin", range: "3.5–5.0 g/dL", note: "Carrier protein. Low in cirrhosis, nephrotic syndrome, malnutrition. Correct Ca for low alb.", units: [{ label: "g/dL", range: "3.5–5.0 g/dL" }, { label: "g/L", range: "35–50 g/L" }] },
    { name: "Total Protein", range: "6.0–8.3 g/dL", note: "High in multiple myeloma (M spike), dehydration. Low in malnutrition, liver disease.", units: [{ label: "g/dL", range: "6.0–8.3 g/dL" }, { label: "g/L", range: "60–83 g/L" }] },
    { name: "AST", range: "10–40 U/L", note: "Hepatocellular injury marker (also in muscle/heart). AST:ALT > 2 in alcoholic hepatitis.", units: [{ label: "U/L", range: "10–40 U/L" }, { label: "µkat/L", range: "0.17–0.67 µkat/L" }] },
    { name: "ALT", range: "7–56 U/L", note: "More specific for liver than AST. High in viral hepatitis, NASH, drug-induced injury.", units: [{ label: "U/L", range: "7–56 U/L" }, { label: "µkat/L", range: "0.12–0.94 µkat/L" }] },
    { name: "ALP", range: "44–147 U/L", note: "Bile duct (cholestasis) + bone. High in obstruction, PBC, Paget disease, growing children.", units: [{ label: "U/L", range: "44–147 U/L" }, { label: "µkat/L", range: "0.74–2.46 µkat/L" }] },
    { name: "Total Bilirubin", range: "0.1–1.2 mg/dL", note: "Unconjugated → hemolysis, Gilbert. Conjugated → obstruction, hepatitis.", units: [{ label: "mg/dL", range: "0.1–1.2 mg/dL" }, { label: "µmol/L", range: "2–21 µmol/L" }] },
    { name: "LDH", range: "140–280 U/L", note: "Nonspecific. Elevated in hemolysis, MI, tumor lysis, pneumonia, tissue injury.", units: [{ label: "U/L", range: "140–280 U/L" }, { label: "µkat/L", range: "2.3–4.7 µkat/L" }] },
    { name: "Lipase", range: "0–160 U/L", note: "Pancreas-specific. Elevated in acute pancreatitis (3× ULN). More specific than amylase.", units: [{ label: "U/L", range: "0–160 U/L" }, { label: "µkat/L", range: "0–2.7 µkat/L" }] },
    { name: "Troponin I", range: "<0.04 ng/mL", note: "Gold standard for MI. Highly cardiac-specific. Rises 2-4h, peaks 12-24h.", units: [{ label: "ng/mL", range: "<0.04 ng/mL" }, { label: "µg/L", range: "<0.04 µg/L" }] },
  ],
  hem: [
    { name: "Hb (Male)", range: "13.5–17.5 g/dL", note: "Low → anemia. High → polycythemia, COPD, high altitude.", units: [{ label: "g/dL", range: "13.5–17.5 g/dL" }, { label: "g/L", range: "135–175 g/L" }, { label: "mmol/L", range: "8.4–10.9 mmol/L" }] },
    { name: "Hb (Female)", range: "12.0–15.5 g/dL", note: "Lower due to menstruation.", units: [{ label: "g/dL", range: "12.0–15.5 g/dL" }, { label: "g/L", range: "120–155 g/L" }, { label: "mmol/L", range: "7.4–9.6 mmol/L" }] },
    { name: "Hct (Male)", range: "41–53%", note: "Packed cell volume. ~3× Hb.", units: [{ label: "%", range: "41–53%" }, { label: "L/L", range: "0.41–0.53 L/L" }] },
    { name: "Hct (Female)", range: "36–46%", note: "Parallels Hb.", units: [{ label: "%", range: "36–46%" }, { label: "L/L", range: "0.36–0.46 L/L" }] },
    { name: "MCV", range: "80–100 fL", note: "Micro → IDA, thalassemia. Macro → B₁₂/folate def, alcohol, MDS." },
    { name: "WBC", range: "4.5–11.0 K/µL", note: "Leukocytosis → infection, inflammation, leukemia.", units: [{ label: "K/µL", range: "4.5–11.0 K/µL" }, { label: "×10⁹/L", range: "4.5–11.0 ×10⁹/L" }] },
    { name: "Neutrophils", range: "40–70%", note: "Bacterial infection, stress, steroids (↑)." },
    { name: "Lymphocytes", range: "20–40%", note: "Viral infection, CLL (↑). Immunodeficiency (↓)." },
    { name: "Platelets", range: "150–400 K/µL", note: "Thrombocytopenia → ITP, DIC, HIT. Thrombocytosis → iron def, reactive.", units: [{ label: "K/µL", range: "150–400 K/µL" }, { label: "×10⁹/L", range: "150–400 ×10⁹/L" }] },
    { name: "Reticulocytes", range: "0.5–2.5%", note: "↑ in hemolysis, blood loss. ↓ in BM failure." },
    { name: "Ferritin", range: "30–300 ng/mL", note: "Iron stores. Low = iron deficiency. High = inflammation, hemochromatosis.", units: [{ label: "ng/mL", range: "30–300 ng/mL" }, { label: "µg/L", range: "30–300 µg/L" }] },
    { name: "Iron", range: "60–170 µg/dL", note: "Low in IDA. High in hemochromatosis.", units: [{ label: "µg/dL", range: "60–170 µg/dL" }, { label: "µmol/L", range: "10.7–30.4 µmol/L" }] },
    { name: "TIBC", range: "240–450 µg/dL", note: "High in IDA. Low in anemia of chronic disease.", units: [{ label: "µg/dL", range: "240–450 µg/dL" }, { label: "µmol/L", range: "43–81 µmol/L" }] },
    { name: "Vitamin B₁₂", range: "200–900 pg/mL", note: "Low → macrocytic anemia, neuropathy.", units: [{ label: "pg/mL", range: "200–900 pg/mL" }, { label: "pmol/L", range: "148–664 pmol/L" }] },
    { name: "Folate", range: "3–17 ng/mL", note: "Low → macrocytic anemia, neural tube defects.", units: [{ label: "ng/mL", range: "3–17 ng/mL" }, { label: "nmol/L", range: "6.8–38.5 nmol/L" }] },
  ],
  abg: [
    { name: "pH (arterial)", range: "7.35–7.45", note: "Acidosis (<7.35) vs alkalosis (>7.45)." },
    { name: "PaCO₂", range: "35–45 mmHg", note: "Respiratory component. High → hypoventilation.", units: [{ label: "mmHg", range: "35–45 mmHg" }, { label: "kPa", range: "4.7–6.0 kPa" }] },
    { name: "PaO₂", range: "80–100 mmHg", note: "Hypoxemia on room air. <60 → severe.", units: [{ label: "mmHg", range: "80–100 mmHg" }, { label: "kPa", range: "10.7–13.3 kPa" }] },
    { name: "HCO₃ (arterial)", range: "22–26 mEq/L", note: "Metabolic component.", units: [{ label: "mEq/L", range: "22–26 mEq/L" }, { label: "mmol/L", range: "22–26 mmol/L" }] },
    { name: "Base Excess", range: "–2 to +2 mEq/L", note: "Metabolic acid-base status.", units: [{ label: "mEq/L", range: "–2 to +2 mEq/L" }, { label: "mmol/L", range: "–2 to +2 mmol/L" }] },
    { name: "Lactate", range: "0.5–2.0 mmol/L", note: "Tissue hypoperfusion, sepsis, ischemia.", units: [{ label: "mmol/L", range: "0.5–2.0 mmol/L" }, { label: "mg/dL", range: "4.5–18 mg/dL" }] },
    { name: "O₂ Saturation", range: "95–100%", note: "Hb-bound O₂. <90% → hypoxemia." },
    { name: "A-a Gradient", range: "10–20 mmHg", note: "↑ in V/Q mismatch, shunt, diffusion defect.", units: [{ label: "mmHg", range: "10–20 mmHg" }, { label: "kPa", range: "1.3–2.7 kPa" }] },
  ],
  coag: [
    { name: "PT / INR", range: "11–14 sec / 0.9–1.2", note: "Extrinsic pathway. ↑ in warfarin, liver disease, Vit K def, DIC." },
    { name: "aPTT", range: "25–35 sec", note: "Intrinsic pathway. ↑ in heparin, hemophilia." },
    { name: "Fibrinogen", range: "200–400 mg/dL", note: "Acute phase reactant. ↓ in DIC, liver failure.", units: [{ label: "mg/dL", range: "200–400 mg/dL" }, { label: "g/L", range: "2.0–4.0 g/L" }] },
    { name: "D-Dimer", range: "<0.5 µg/mL", note: "Sensitive but not specific for DVT/PE.", units: [{ label: "µg/mL", range: "<0.5 µg/mL" }, { label: "mg/L", range: "<0.5 mg/L" }] },
    { name: "Bleeding Time", range: "2–7 min", note: "Platelet function. ↑ in vWD, ASA use." },
    { name: "Factor VIII", range: "55–145%", note: "Hemophilia A (↓)." },
  ],
  other: [
    { name: "TSH", range: "0.4–4.0 mIU/L", note: "High → primary hypothyroidism. Low → hyperthyroidism.", units: [{ label: "mIU/L", range: "0.4–4.0 mIU/L" }, { label: "µIU/mL", range: "0.4–4.0 µIU/mL" }] },
    { name: "Free T4", range: "0.8–1.8 ng/dL", note: "Active thyroid hormone.", units: [{ label: "ng/dL", range: "0.8–1.8 ng/dL" }, { label: "pmol/L", range: "10–23 pmol/L" }] },
    { name: "HbA1c", range: "<5.7%", note: "Glycemic control over ~3 months. ≥6.5% → diabetes.", units: [{ label: "%", range: "<5.7%" }, { label: "mmol/mol", range: "<39 mmol/mol" }] },
    { name: "CRP", range: "<1.0 mg/L", note: "Nonspecific acute phase reactant.", units: [{ label: "mg/L", range: "<1.0 mg/L" }, { label: "mg/dL", range: "<0.10 mg/dL" }] },
    { name: "ESR", range: "0–20 mm/hr", note: "Nonspecific inflammation." },
    { name: "Uric Acid", range: "3.5–7.2 mg/dL", note: "High → gout, tumor lysis.", units: [{ label: "mg/dL", range: "3.5–7.2 mg/dL" }, { label: "µmol/L", range: "208–428 µmol/L" }] },
    { name: "Ammonia", range: "15–45 µg/dL", note: "High in hepatic encephalopathy.", units: [{ label: "µg/dL", range: "15–45 µg/dL" }, { label: "µmol/L", range: "9–26 µmol/L" }] },
    { name: "BNP", range: "<100 pg/mL", note: "HF marker. ↑ in systolic/diastolic HF.", units: [{ label: "pg/mL", range: "<100 pg/mL" }, { label: "pmol/L", range: "<29 pmol/L" }] },
  ],
};

export function LabValuesSidebar({ open, onClose }: { open?: boolean; onClose: () => void }) {
  const platform = usePlatform();
  const { t, rtl } = useI18n();
  const resizable = useResizableSidebar({
    storageKey: "osler-lab-values-width",
    defaultWidth: 384,
    minWidth: 320,
    maxWidth: 600,
    disabled: platform.isPhone,
  });
  const [tab, setTab] = React.useState<LabCategory>("chem");
  const [query, setQuery] = React.useState("");
  // Unit system: "conv" shows units[0], "si" shows units[1] where available.
  // Per-lab overrides win over the global switch; both persist locally.
  const [unitSystem, setUnitSystem] = React.useState<"conv" | "si">(() => {
    if (typeof window === "undefined") return "conv";
    try {
      return localStorage.getItem("osler-lab-unit-system") === "si" ? "si" : "conv";
    } catch {
      return "conv";
    }
  });
  const [unitSel, setUnitSel] = React.useState<Record<string, number>>(() => {
    if (typeof window === "undefined") return {};
    try {
      const raw = localStorage.getItem("osler-lab-unit-sel");
      const parsed = raw ? JSON.parse(raw) : {};
      return typeof parsed === "object" && parsed !== null ? parsed : {};
    } catch {
      return {};
    }
  });
  const effUnitIdx = React.useCallback((lab: LabItem) => {
    const n = lab.units?.length ?? 0;
    if (n <= 1) return 0;
    const sel = unitSel[lab.name];
    if (typeof sel === "number" && sel >= 0 && sel < n) return sel;
    return unitSystem === "si" ? 1 : 0;
  }, [unitSel, unitSystem]);
  const setSystem = React.useCallback((s: "conv" | "si") => {
    setUnitSystem(s);
    try {
      localStorage.setItem("osler-lab-unit-system", s);
    } catch {}
  }, []);
  const setLabUnit = React.useCallback((labName: string, idx: number) => {
    setUnitSel((prev) => {
      const next = { ...prev, [labName]: idx };
      try {
        localStorage.setItem("osler-lab-unit-sel", JSON.stringify(next));
      } catch {}
      return next;
    });
  }, []);
  const q = query.trim().toLowerCase();
  const allLabs = LABS_BY_CAT[tab];
  const labs = q
    ? allLabs.filter((lab) => {
        const hay = [lab.name, lab.range, lab.note, ...(lab.units ?? []).flatMap((u) => [u.label, u.range])].join(" ").toLowerCase();
        return q.split(/\s+/).every((tok) => hay.includes(tok));
      })
    : allLabs;

  // ── Swipe-to-dismiss (mirrors Settings NavigationStack pattern) ──────
  // Only meaningful in overlay mode (when `open` is provided). The hook
  // returns {} when disabled, so the embedded-mode render path is
  // unaffected.
  const isOverlay = open !== undefined;
  const isPhone = platform.isPhone;
  const dismissProps = useSwipeBackDismiss({
    onDismiss: () => onClose(),
    direction: isPhone ? "vertical" : "horizontal",
    rtl,
    disabled: !isOverlay,
  });

  const content = (
    <div className="h-full flex flex-col">
      {/* Height grows with the notch (content row stays 48px) so the bar
          is not crushed on notched iPhones. */}
      <div className="h-[calc(3rem+env(safe-area-inset-top,0px))] px-4 flex items-center justify-between border-b border-border bg-card/60 backdrop-blur-md shrink-0 safe-pt">
        <div className="flex items-center gap-2">
          <FlaskConical className="size-4 text-primary" />
          <h3 className="text-sm font-semibold text-foreground">{t("lab.title")}</h3>
        </div>
        <button
          onClick={onClose}
          className="osler-icon-btn-sm"
          aria-label={t("common.close")}
        >
          <X className="size-4" />
        </button>
      </div>

      <div className="px-3 pt-2 shrink-0 space-y-2">
        <div className="flex items-center gap-2 rounded-lg border border-border bg-background px-2.5 h-9">
          <Search className="size-3.5 text-muted-foreground shrink-0" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("lab.searchPlaceholder")}
            aria-label={t("lab.searchPlaceholder")}
            className="flex-1 bg-transparent outline-none text-sm placeholder:text-muted-foreground min-w-0"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              className="flex size-5 items-center justify-center rounded-full bg-muted text-muted-foreground hover:text-foreground shrink-0 transition-colors"
              aria-label={t("common.close")}
            >
              <X className="size-3" />
            </button>
          )}
        </div>
        <div className="flex items-center gap-2">
          <span className="text-[11px] font-medium text-muted-foreground">{t("lab.system")}</span>
          <div className="flex rounded-lg border border-border overflow-hidden" role="group" aria-label={t("lab.system")}>
            {(["conv", "si"] as const).map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => { haptic("selection"); setSystem(s); }}
                aria-pressed={unitSystem === s}
                className={`px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                  unitSystem === s
                    ? "bg-primary text-primary-foreground"
                    : "bg-card text-muted-foreground hover:text-foreground"
                }`}
              >
                {s === "conv" ? t("lab.conv") : t("lab.si")}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="flex border-b border-border bg-muted/30 shrink-0 overflow-x-auto mt-2">
        {LAB_TAB_KEYS.map((tb) => (
          <button
            key={tb.id}
            onClick={() => setTab(tb.id)}
            className={`px-3 py-2 text-[11px] font-semibold uppercase tracking-wider transition-colors border-b-2 whitespace-nowrap ${
              tab === tb.id
                ? "border-primary text-primary bg-card"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            {t(tb.key)}
          </button>
        ))}
      </div>

      <div className="flex-1 overflow-y-auto osler-scroll p-3">
        {labs.length === 0 ? (
          <p className="text-xs text-muted-foreground text-center py-8 px-4">
            {t("lab.noResults", { query })}
          </p>
        ) : (
        <div className="space-y-1.5">
          {labs.map((lab) => {
            const uIdx = effUnitIdx(lab);
            const shown = lab.units?.[uIdx]?.range ?? lab.range;
            return (
            <div
              key={lab.name}
              className="rounded-xl border border-border bg-card px-3 py-2 hover:border-primary/30 transition-colors"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-foreground">
                  {lab.name}
                </span>
                <span className="text-[11px] font-semibold text-primary-bright tabular-nums shrink-0" dir="ltr">
                  {shown}
                </span>
              </div>
              {(lab.units?.length ?? 0) > 1 && (
                <div className="flex items-center gap-1 mt-1.5 flex-wrap" role="group" aria-label={lab.name}>
                  {lab.units!.map((u, i) => (
                    <button
                      key={u.label}
                      type="button"
                      onClick={() => { haptic("selection"); setLabUnit(lab.name, i); }}
                      aria-pressed={uIdx === i}
                      className={`px-1.5 py-0.5 rounded-md text-[11px] font-semibold tabular-nums border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
                        uIdx === i
                          ? "border-primary bg-primary/10 text-primary"
                          : "border-border text-muted-foreground hover:text-foreground hover:border-primary/40 active:bg-muted/60"
                      }`}
                    >
                      {u.label}
                    </button>
                  ))}
                </div>
              )}
              <p className="text-[11px] text-muted-foreground mt-0.5 leading-relaxed">
                {lab.note}
              </p>
            </div>
            );
          })}
        </div>
        )}
      </div>
    </div>
  );

  if (open !== undefined) {
    const isPhone = platform.isPhone;
    return (
      <AnimatePresence>
        {open && (
          <motion.div
            initial={isPhone ? { y: "100%", opacity: 0 } : { x: rtl ? -360 : 360, opacity: 0 }}
            animate={isPhone ? { y: 0, opacity: 1 } : { x: 0, opacity: 1 }}
            exit={isPhone ? { y: "100%", opacity: 0 } : { x: rtl ? -360 : 360, opacity: 0 }}
            transition={isPhone ? MOTION_SPRING.snappy : MOTION_SPRING.soft}
            {...dismissProps}
            className={isPhone
              // Phone overlay owns side + bottom insets (the header above
              // owns the top inset itself).
              ? "fixed inset-0 z-50 bg-card flex flex-col safe-pb safe-px"
              // Docked root starts below the grown session header (which is
              // 3rem + top inset) so the two never overlap on inset devices.
              : "fixed right-0 top-[calc(3rem+env(safe-area-inset-top,0px))] bottom-0 z-50 border-l border-border bg-card shadow-e4 flex flex-col safe-pb"
            }
            style={
              isPhone
                ? undefined
                : { width: resizable.width ? `${resizable.width}px` : "24rem" }
            }
          >
            {!isPhone && (
              <SidebarResizeHandle
                onMouseDown={resizable.onDragHandleMouseDown}
                onTouchStart={resizable.onDragHandleTouchStart}
                active={resizable.isResizing}
                ariaLabel="Drag to resize"
              />
            )}
            {content}
          </motion.div>
        )}
      </AnimatePresence>
    );
  }

  return content;
}
