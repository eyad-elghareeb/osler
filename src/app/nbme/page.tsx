"use client";

import * as React from "react";
import { RouteReady } from "@/components/osler/route-ready";
import { NbmeScreen, type NbmeItem } from "@/components/osler/qbank/nbme/nbme-screen";

/**
 * NBME capture preview — kept deliberately, but no longer the only NBME.
 *
 * A real session runs the NBME theme inside the UrWorld player
 * (`interfaceMode: "nbme"`, chosen in QBank settings or the player's own
 * settings modal; see urworld-router.tsx). This route remains what it was
 * built for: the captured frame driven by two fixed items, so the render
 * can be compared against the reference line for line. It is not wired to
 * a live attempt and must not become a second session engine.
 *
 * It sits outside the (app) route group on purpose: the original owns the whole
 * window, so the app's own header and navigation must not sit behind it.
 */

const ITEMS: NbmeItem[] = [
  {
    id: "nbme-1",
    stem: [
      { kind: "paragraph", text: "A 27-year-old woman comes to the emergency department because of a 1-hour history of severe shortness of breath. She has just returned from a cross-country flight. She has a history of borderline hypertension. Temperature is 36.9°C (98.5°F), pulse is 113/min, respirations are 28/min, and blood pressure is 138/85 mm Hg. Oxygen saturation is 89% on room air. Lungs are clear. The right calf has an increased circumference compared with the left calf, and there is tenderness behind the right knee." },
      { kind: "paragraph", text: "Which of the following is the most likely underlying cause of this patient's condition?" },
    ],
    options: [
      { letter: "A", text: "Antithrombin III deficiency" },
      { letter: "B", text: "Factor V Leiden mutation" },
      { letter: "C", text: "Glanzmann thrombasthenia" },
      { letter: "D", text: "Protein C deficiency" },
      { letter: "E", text: "von Willebrand disease" },
    ],
  },
  {
    id: "nbme-2",
    stem: [
      { kind: "paragraph", text: "A 32-year-old man comes to the office because of a 2-week history of fever and throat pain. He is 173 cm (5 ft 8 in) tall and weighs 63 kg (140 lb); BMI is 21 kg/m². His pulse is 110/min, respirations are 16/min, and blood pressure is 98/68 mm Hg. Physical examination shows scattered 2- to 4-cm lymph nodes in the neck, axillae, and inguinal regions. There is a bilateral tonsillar exudate but no ulcerations. Results of laboratory studies are shown:" },
      {
        kind: "labs",
        rows: [
          { label: "Hemoglobin", value: "9.6 g/dL" },
          { label: "Hematocrit", value: "29%" },
          { label: "Leukocyte count", value: "1500/mm³" },
          { label: "Platelet count", value: "60,000/mm³" },
        ],
      },
      { kind: "paragraph", text: "A heterophile antibody test result is negative. Which of the following is the most likely diagnosis?" },
    ],
    options: [
      { letter: "A", text: "Epstein-Barr virus infection" },
      { letter: "B", text: "Gonococcal pharyngitis" },
      { letter: "C", text: "HIV infection" },
      { letter: "D", text: "Lymphogranuloma venereum infection" },
      { letter: "E", text: "Streptococcal pharyngitis" },
    ],
  },
];

/** Demo-only third item, reached with `?demo=review`. The review has to show
 *  an unanswered row, a marked row and an ungraded row together, and the
 *  captured block only has two items; this gives the third row something real
 *  to print without touching the item screen's own renders. */
const REVIEW_DEMO_ITEM: NbmeItem = {
  id: "nbme-demo-3",
  stem: [
    {
      kind: "paragraph",
      text: "A 54-year-old man is brought to the emergency department 30 minutes after the sudden onset of substernal chest pressure that radiates to the left arm. He is diaphoretic. An electrocardiogram shows ST-segment elevation in leads II, III, and aVF. Which of the following arteries is most likely occluded?",
    },
  ],
  options: [
    { letter: "A", text: "Left anterior descending artery" },
    { letter: "B", text: "Left circumflex artery" },
    { letter: "C", text: "Right coronary artery" },
    { letter: "D", text: "Left main coronary artery" },
  ],
};

const LAB_VALUES = [
  { test: "Alanine aminotransferase", range: "7–55 U/L" },
  { test: "Albumin", range: "3.5–5.5 g/dL" },
  { test: "Amylase", range: "25–125 U/L" },
  { test: "Aspartate aminotransferase", range: "8–48 U/L" },
  { test: "Bilirubin, total", range: "0.1–1.0 mg/dL" },
  { test: "Calcium", range: "8.4–10.2 mg/dL" },
  { test: "Creatinine", range: "0.6–1.2 mg/dL" },
  { test: "Glucose, fasting", range: "70–100 mg/dL" },
  { test: "Hemoglobin", range: "12.0–16.0 g/dL" },
  { test: "Leukocyte count", range: "4500–11,000/mm³" },
  { test: "Platelet count", range: "150,000–400,000/mm³" },
  { test: "Sodium", range: "136–145 mEq/L" },
];

export default function NbmePage() {
  // The mode's theme and text size are chosen in the exam's own Settings menu;
  // until that menu exists these come from the query string so each state can
  // be rendered and compared against the capture.
  const [theme, setTheme] = React.useState<"default" | "dark">("default");
  const [zoom, setZoom] = React.useState<100 | 125 | 150 | 175 | 200>(100);
  const [demoReview, setDemoReview] = React.useState(false);
  React.useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("theme") === "dark") setTheme("dark");
    const z = Number(params.get("zoom"));
    if ([125, 150, 175, 200].includes(z)) setZoom(z as 125 | 150 | 175 | 200);
    if (params.get("demo") === "review") setDemoReview(true);
  }, []);

  const items = demoReview ? [...ITEMS, REVIEW_DEMO_ITEM] : ITEMS;

  return (
    <>
      <RouteReady />
      <NbmeScreen
        items={items}
        block={{ item: 1, total: items.length, block: 1, blocks: 1 }}
        blockSeconds={29 * 60 + 15}
        daySeconds={29 * 60 + 15}
        labValues={LAB_VALUES}
        result={{ correct: 1, total: items.length }}
        // Demo grading for the reconstructed review screen: the skin prints
        // these, it never derives them. A real caller passes the engine's.
        review={items.map((it, i) =>
          demoReview
            ? // The mixed render: row 1 unanswered and ungraded, row 2 marked
              // and wrong, row 3 answered and right.
              { id: it.id, correct: i === 2 ? true : i === 1 ? false : null }
            : { id: it.id, correct: i === 0 ? true : false },
        )}
        theme={theme}
        zoom={zoom}
      />
    </>
  );
}
