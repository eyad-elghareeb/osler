import { readLocal, writeLocal, removeLocal } from "@/lib/osler/local";

export type LabCategory = "chem" | "hem" | "abg" | "coag" | "other";

export interface LabUnit {
  label: string;
  range: string;
}

export interface LabItem {
  name: string;
  range: string;
  note: string;
  /** Alternate unit systems, conventional first. When present the row
   *  renders a unit switcher and the global Conv/SI toggle picks index 0/1. */
  units?: LabUnit[];
}

/**
 * Built-in reference values (baked into the bundle so the panel renders
 * instantly and works fully offline). Instances extend, tweak or trim these
 * through `public/osler-content/labs/labs.json` — see `mergeLabsFile`.
 */
export const DEFAULT_LABS: Record<LabCategory, LabItem[]> = {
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

/* ───────────────────────── Instance configuration ─────────────────────
 * Labs are NOT part of osler.config.json. An instance that wants its own
 * reference ranges ships `public/osler-content/labs/labs.json` next to its
 * content tree (no code or redeploy-side changes; the manifest generator
 * ignores non-engine folders). The file is an UPSERT against the defaults:
 *
 * {
 *   "schemaVersion": 1,
 *   "labels": { "chem": "Clinical Chemistry" },   // optional tab labels
 *   "categories": {
 *     "chem": {
 *       "enabled": false,                          // optional: hide the tab
 *       "items": [
 *         { "name": "Sodium (Na)", "range": "…", "note": "…"},  // edits
 *         { "name": "My Lab", "range": "…"},                      // adds
 *         { "name": "Troponin I", "remove": true }                // deletes
 *       ]
 *     }
 *   }
 * }
 *
 * Items match on trimmed `name` (the identity). Existing names keep their
 * built-in position; new names are appended. Every field is optional — an
 * omitted field leaves the built-in value intact. Validation is lenient:
 * any entry that fails its shape is skipped with a console warning rather
 * than failing the whole file.
 */

export interface LabsConfigItem {
  name: string;
  range?: string;
  note?: string;
  units?: LabUnit[];
  remove?: boolean;
}

export interface LabsCategoryConfig {
  enabled?: boolean;
  items?: LabsConfigItem[];
}

export interface LabsConfigFile {
  schemaVersion?: number;
  labels?: Partial<Record<LabCategory, string>>;
  categories?: Partial<Record<LabCategory, LabsCategoryConfig>>;
}

export interface EffectiveLabs {
  labs: Record<LabCategory, LabItem[]>;
  /** Category tabs still present after instance edits, in tab order. */
  categories: LabCategory[];
  labels: Partial<Record<LabCategory, string>>;
}

function sanitizeUnits(units: unknown): LabUnit[] | undefined {
  if (!Array.isArray(units)) return undefined;
  const clean = units
    .filter((u): u is LabUnit => !!u && typeof u === "object" && typeof (u as LabUnit).label === "string" && typeof (u as LabUnit).range === "string")
    .map((u) => ({ label: u.label, range: u.range }));
  return clean.length > 1 ? clean : undefined;
}

export function mergeLabsFile(raw: unknown): EffectiveLabs {
  // Deep-copy every item first: the merge below REPLACES entries in place,
  // and a shallow spread would share item objects between the module-level
  // defaults and the result — two merges would then see mutated defaults.
  const labs = Object.fromEntries(
    (Object.entries(DEFAULT_LABS) as [LabCategory, LabItem[]][]).map(([k, items]) => [
      k,
      items.map((it) => ({ ...it, ...(it.units ? { units: it.units.map((u) => ({ ...u })) } : {}) })),
    ]),
  ) as Record<LabCategory, LabItem[]>;
  const labels: Partial<Record<LabCategory, string>> = {};
  const allCategories = Object.keys(labs) as LabCategory[];
  /** Tabs the file turns off. Collected, then applied once after the pass —
   *  splicing the list mid-loop skipped the category right after every
   *  disabled one, dropping its edits and ignoring its own `enabled: false`. */
  const disabled = new Set<LabCategory>();
  const file = (raw ?? {}) as LabsConfigFile;

  if (file.labels && typeof file.labels === "object") {
    for (const cat of allCategories) {
      const label = file.labels[cat];
      if (typeof label === "string" && label.trim()) labels[cat] = label.trim();
    }
  }

  let sawAnyEntry = false;
  if (file.categories && typeof file.categories === "object") {
    for (const cat of allCategories) {
      const conf = file.categories[cat];
      if (!conf || typeof conf !== "object") continue;

      if (conf.items && Array.isArray(conf.items)) {
        for (const entry of conf.items) {
          if (!entry || typeof entry !== "object" || typeof entry.name !== "string" || !entry.name.trim()) continue;
          sawAnyEntry = true;
          const key = entry.name.trim();
          const idx = labs[cat].findIndex((it) => it.name.trim() === key);
          if (entry.remove === true) {
            if (idx >= 0) labs[cat].splice(idx, 1);
            continue;
          }
          const base: LabItem = idx >= 0 ? labs[cat][idx] : { name: key, range: "", note: "" };
          const item: LabItem = {
            name: key,
            range: typeof entry.range === "string" && entry.range.trim() ? entry.range.trim() : base.range,
            note: typeof entry.note === "string" && entry.note.trim() ? entry.note.trim() : base.note,
          };
          const units = sanitizeUnits(entry.units);
          if (units) item.units = units; // replaces; omitted keeps the built-in
          else if (idx >= 0 && base.units) item.units = base.units;
          if (idx >= 0) labs[cat][idx] = item;
          else labs[cat].push(item);
        }
      }

      // Disabling a category that has items merged in is honored, but if the
      // instance removes every tab the file is treated as malformed and the
      // built-in set stands — an empty overlay must not blank the panel.
      if (conf.enabled === false) disabled.add(cat);
    }
  }

  const categories = allCategories.filter((cat) => !disabled.has(cat));

  if (categories.length === 0) {
    console.warn("labs.json disabled every lab category — falling back to built-ins");
    return { labs: { ...DEFAULT_LABS } as Record<LabCategory, LabItem[]>, categories: Object.keys(DEFAULT_LABS) as LabCategory[], labels: {} };
  }
  if (!sawAnyEntry && Object.keys(labels).length === 0) {
    // Nothing in the file did anything: surface a hint instead of silently
    // shipping the defaults as if they were configured.
    console.warn("labs.json loaded but contributed no overrides");
  }
  return { labs, categories, labels };
}

/* ───────────────────────── Loader ─────────────────────────────────────
 * Order of truth: a successful fetch wins (and refreshes the offline
 * cache); a network failure falls back to the cached copy from the last
 * successful fetch; anything else uses only the built-in defaults. A 404
 * means the instance removed its config on purpose — the built-ins stand
 * and the stale cache is retired.
 */
const LABS_CACHE_KEY = "osler-labs-override";
const LABS_URL = "/osler-content/labs/labs.json";

export async function loadLabsOverride(): Promise<EffectiveLabs | null> {
  if (typeof window === "undefined") return null;
  try {
    const res = await fetch(LABS_URL, { cache: "no-cache" });
    if (res.ok) {
      const parsed: unknown = await res.json();
      const effective = mergeLabsFile(parsed);
      try { writeLocal(LABS_CACHE_KEY, JSON.stringify(parsed)); } catch {}
      return effective;
    }
    if (res.status === 404) {
      try { removeLocal(LABS_CACHE_KEY); } catch {}
      return null;
    }
  } catch {
    // Offline or the static host is unreachable — below, the cache decides.
  }
  try {
    const raw = readLocal(LABS_CACHE_KEY);
    if (!raw) return null;
    return mergeLabsFile(JSON.parse(raw));
  } catch {
    return null;
  }
}
