"use client";

/**
 * TEMPORARY — PDF design preview harness. Generates every PDF family with
 * representative content and POSTs each one to a local sink so it can be
 * rasterized and reviewed. Delete this file when the design pass is done.
 */
import * as React from "react";
import type { ArticlePdfConfig, DashboardPdfConfig, FullQuestion, PdfExportConfig, PdfExportOptions, ResultsPdfConfig } from "@/lib/osler/pdf";

const Q = (stem: string, choices: string[], correct: number, explanation: string, modelAnswer?: string): FullQuestion => ({
  stem, choices, correct, explanation, modelAnswer,
});

const ACS: FullQuestion[] = [
  Q("A 58-year-old man presents with 40 minutes of crushing retrosternal chest pain radiating to the left arm, associated with sweating and nausea. He is a smoker with a 30 pack-year history. ECG shows ST elevation in leads II, III and aVF. Which coronary artery is most likely occluded?",
    ["Left anterior descending artery", "Left circumflex artery", "Right coronary artery", "Left main stem", "First diagonal branch"],
    2,
    "ST elevation in the inferior leads (II, III, aVF) localises to the inferior wall, which is supplied by the right coronary artery in about 80% of people. Reciprocal ST depression in I and aVL further supports an inferior infarct, since those leads face the lateral wall opposite the inferior territory."),
  Q("A 64-year-old woman is admitted with an inferior STEMI. Thirty minutes after thrombolysis she develops profound hypotension with raised JVP, clear lung fields and a new systolic murmur. What is the most likely diagnosis?",
    ["Acute mitral regurgitation", "Right ventricular infarction", "Cardiac tamponade", "Papillary muscle rupture", "Ventricular septal rupture"],
    1,
    "Hypotension with a raised JVP and clear lungs after an inferior infarct is the classic triad of right ventricular involvement. The right ventricle cannot generate enough preload, so cardiac output falls while the pulmonary circulation remains unflooded."),
  Q("A 71-year-old man with no prior cardiac history collapses. A rhythm strip is taken by the paramedics: it shows a broad-complex tachycardia at 180 bpm that is regular, with concordant precordial leads. He is alert with a blood pressure of 118/74. What is the most appropriate immediate management?",
    ["Urgent synchronised DC cardioversion", "Intravenous adenosine 6 mg", "Intravenous amiodarone 300 mg over 20 minutes", "Intravenous verapamil", "Bolus of 0.9% sodium chloride and observation"],
    2,
    "A broad-complex tachycardia that is regular and well tolerated is treated with anti-arrhythmic therapy while a specialist reviews. Amiodarone is the first-line drug in this setting; adenosine and verapamil are both contraindicated when a bystander accessory pathway cannot be excluded, and synchronised cardioversion is reserved for instability."),
  Q("A 49-year-old woman is started on simvastatin after a myocardial infarction. Six weeks later she develops generalised muscle aching with a creatine kinase of 4,800 U/L. Which single factor most increases the risk of this presentation?",
    ["Co-prescription of a macrolide antibiotic", "A high-fibre diet", "Regular aerobic exercise", "Co-prescription of paracetamol", "Vitamin D deficiency"],
    0,
    "Macrolides inhibit CYP3A4, the enzyme that clears most statins, so plasma statin concentrations rise sharply and the risk of myopathy with rhabdomyolysis climbs. Diltiazem, azoles, grapefruit juice and fibrates act through the same mechanism."),
  Q("A 55-year-old man presents with central chest pain that is worse on inspiration and eased by sitting forward. Examination reveals a pericardial friction rub. Which ECG finding best supports the diagnosis?",
    ["Widespread saddle-shaped ST elevation with PR depression", "ST elevation confined to two contiguous leads", "Deep symmetrical T-wave inversion in V2–V4", "A short PR interval with a delta wave", "Global ST depression with an elevated ST in aVR"],
    0,
    "Acute pericarditis produces widespread concave (saddle-shaped) ST elevation together with PR segment depression — changes that are not confined to a single coronary territory. Localised ST elevation with reciprocal change points instead to infarction."),
  Q("A 67-year-old man with longstanding hypertension presents with a 20-minute episode of chest pain at rest that has now resolved. Troponin is marginally raised and the ECG is normal. What is the most appropriate next step in management?",
    ["Discharge with outpatient exercise testing", "Immediate thrombolysis", "Admit for serial troponin and commence aspirin plus a P2Y12 inhibitor", "Commence a calcium-channel blocker alone", "Reassure and review in the community in one week"],
    2,
    "A raised troponin with a compatible history is a non-ST-elevation myocardial infarction until proven otherwise, even when the ECG has normalised. The patient needs admission for serial troponin sampling and early dual antiplatelet therapy."),
  Q("A 63-year-old man is admitted with chest pain. His ECG shows ST elevation in V1–V4 with a new right bundle branch block. Which territory is affected and which vessel is most likely occluded?",
    ["Anterior wall; left anterior descending artery", "Inferior wall; right coronary artery", "Lateral wall; left circumflex artery", "Posterior wall; right coronary artery", "Anterior wall; left main stem"],
    0,
    "V1 to V4 face the anterior and septal walls of the left ventricle, a territory supplied by the left anterior descending artery. A new bundle branch block in this context signals extensive myocardial injury and carries a worse prognosis."),
  Q("A 44-year-old woman uses combined oral contraception. She presents with sudden pleuritic chest pain and breathlessness. Her ECG shows sinus tachycardia. Which finding on the ECG would most suggest right heart strain?",
    ["T-wave inversion in V1–V3 with a right axis", "Peaked T waves in the precordial leads", "A shortened QT interval", "U waves in V4–V6", "Delta waves with a wide QRS"],
    0,
    "Right ventricular strain produces T-wave inversion in the right-sided chest leads together with a rightward axis shift and possibly an S1Q3T3 pattern. Peaked T waves and U waves point to potassium disturbance, not strain."),
  Q("A 72-year-old man with an anterior myocardial infarction develops new pulmonary oedema with a normal blood pressure two days after admission. Which intervention most improves long-term survival in this situation?",
    ["Intravenous furosemide alone", "An angiotensin-converting enzyme inhibitor", "Digoxin", "Short-acting nitrate infusion", "Strict bed rest for 72 hours"],
    1,
    "An ACE inhibitor started after a large myocardial infarction reduces remodelling, lessens afterload and improves survival. Diuretics and nitrates relieve symptoms but do not alter mortality."),
  Q("A 59-year-old man is reviewed four weeks after a myocardial infarction. He is in sinus rhythm with a left ventricular ejection fraction of 28%. Which additional therapy offers the greatest reduction in mortality?",
    ["A mineralocorticoid receptor antagonist", "A second antiplatelet agent", "A calcium-channel blocker", "A nicorandil infusion", "An oral nitrate"],
    0,
    "Once the ejection fraction falls below 35%, an aldosterone antagonist reduces both mortality and rehospitalisation. The benefit is additive to an ACE inhibitor and a beta-blocker, so all three are used together."),
  Q("A 68-year-old woman presents with retrosternal pain and a blood pressure of 168/94 in both arms. Her chest radiograph shows widening of the mediastinum. Which imaging test should be requested first?",
    ["Transthoracic echocardiography", "Chest radiograph in inspiration", "Emergency department bedside ultrasound", "CT angiography of the aorta", "Exercise tolerance testing"],
    3,
    "Suspected acute aortic dissection necessitates urgent CT angiography, which visualises the intimal flap, the extent of the dissection and any branch vessel involvement. Bedside ultrasound is a useful adjunct but cannot exclude the diagnosis."),
  Q("A 51-year-old woman is resuscitated after a cardiac arrest. Her rhythm was ventricular fibrillation and she has no clear cause identified. Which test should be arranged before discharge?",
    ["Coronary angiography and an echocardiogram", "An exercise tolerance test only", "A 24-hour Holter monitor only", "An MRI of the cervical spine", "Serum electrolytes only"],
    0,
    "An unexplained cardiac arrest requires a structured search for structural and ischaemic causes; coronary angiography plus echocardiography identifies reversible ischaemia and cardiomyopathies. The remaining options each interrogate only one element of the differential."),
];

const HF: FullQuestion[] = [
  Q("A 74-year-old man presents with three weeks of worsening breathlessness and bilateral ankle swelling. Examination reveals a raised jugular venous pressure, bibasal crackles and a third heart sound. Which therapy improves his prognosis as well as his symptoms?",
    ["Bumetanide", "Bisoprolol", "Furosemide", "Carvedilol", "A beta-blocker titrated to tolerance with an ACE inhibitor"],
    4,
    "Beta blockers licensed for heart failure, titrated slowly alongside an ACE inhibitor, are the two drug classes that consistently reduce mortality in heart failure with reduced ejection fraction. A loop diuretic relieves congestion but has no proven effect on survival."),
  Q("A 68-year-old woman with heart failure and an ejection fraction of 30% remains symptomatic despite optimal medical therapy. Her ECG shows a QRS duration of 168 ms with a left bundle branch block pattern. What is the most appropriate intervention?",
    ["Cardiac resynchronisation therapy", "An implantable cardioverter defibrillator alone", "Digoxin", "Rate-limiting calcium-channel blockade", "Strict fluid restriction to 1 litre daily"],
    0,
    "A wide QRS with left bundle branch morphology and persistent symptoms is the classic indication for cardiac resynchronisation, which restores mechanical synchrony and improves both symptoms and survival."),
  Q("A 79-year-old man presents with decompensated heart failure. He is breathless at rest with a systolic blood pressure of 128/80 and arterial oxygen saturation of 91% on air. He is given intravenous furosemide and responds to 1 litre of urine within the first two hours. Which monitoring is most important in the next six hours?",
    ["Repeat echocardiography", "Daily serum calcium", "Hourly urine output and serum electrolytes plus renal function", "Serial chest radiographs every hour", "An exercise test"],
    2,
    "Aggressive diuresis can cause hypokalaemia, hypomagnesaemia and acute kidney injury, and over-diuresis produces hypotension. Hourly urine output with repeated electrolytes and renal function is the safe monitoring plan."),
  Q("A 62-year-old man with heart failure and atrial fibrillation is considered for anticoagulation. His CHA2DS2-VASc score is 4 and his HAS-BLED score is 1. What is the most appropriate choice of anticoagulant?",
    ["No anticoagulation", "Dual antiplatelet therapy", "A direct oral anticoagulant", "Low-molecular-weight heparin long term", "Aspirin 75 mg daily"],
    2,
    "A CHA2DS2-VASc score of 4 confers a substantial stroke risk that clearly outweighs a low bleeding risk, so anticoagulation is indicated. A direct oral anticoagulant is preferred over warfarin in most patients with non-valvular atrial fibrillation."),
  Q("A 70-year-old woman with chronic heart failure reports ankle swelling that started after her medication was changed. Which agent is most likely responsible?",
    ["Aspirin", "Bisoprolol", "Eplerenone", "Amlodipine", "Ramipril"],
    3,
    "Dihydropyridine calcium-channel blockers such as amlodipine cause dose-dependent peripheral oedema through precapillary arteriolar vasodilatation. The oedema typically resolves on stopping the drug."),
];

const AR_Q: FullQuestion[] = [
  Q("رجل عمره ٥٨ عاماً يشكو من ألم صدري ضاغط منتشر إلى الذراع الأيسر مع تعرّق وغثيان. ما هو التشخيص الأكثر احتمالاً؟",
    ["الانحلال الرئوي", "احتشاء العضلة القلبية", "تسحّج الصدر", "التهاب التامور", "الانصباب الجنبي"],
    1,
    "المزيج من ألم صدري ضاغط منتشر إلى الذراع مع تعرّق وغثيان هو المظهر الكلاسيكي لاحتشاء العضلة القلبية، ويستوجب تخطيط قلب فوري وقياس التروبونين."),
  Q("امرأة عمره ٦٤ عاماً تصاب بانخفاض شديد في ضغط الدم بعد إعطاء المذيبات الدوائية. ما هو السبب الأكثر ترجيحاً؟",
    ["قصور الصمام التاجي الحاد", "احتشاء البطين الأيمن", "الانصباب التأموري التامض", "انثقاب الحاجز بين البطينين", "تسحّج الصدر"],
    1,
    "انخفاض الضغط مع ارتفاع ضغط الوداجي ورئة صافية يشير إلى إصابة البطين الأيمن، وهو ما يقلّل الحجم الدافع ويستدعي الإرواء الوريدي المباشر."),
];

const base: PdfExportOptions = {
  title: "Cardiology — Ischaemic Heart Disease",
  subtitle: "Block-wise question booklet",
  author: "Osler Medical",
  includeCover: true,
  page: { pageSize: "a4", orientation: "portrait" },
  styleMode: "standard",
  answersMode: "endchapter",
  showExplanations: true,
  twoCol: false,
  showScoreSummary: true,
  showReview: true,
  fontSize: "medium",
  fontType: "serif",
  lang: "en",
};

const booklet: PdfExportConfig = {
  page: base.page,
  includeCover: true,
  styleMode: "standard",
  answersMode: "endchapter",
  showExplanations: true,
  twoCol: false,
  author: "Osler Medical",
  fontSize: "medium",
  fontType: "serif",
  lang: "en",
  cover: {
    title: "Cardiology — Ischaemic Heart Disease",
    subtitle: "Acute coronary syndromes and heart failure",
    author: "Osler Medical",
    date: "October 2026",
    eyebrow: "Osler Question Booklet",
    description: "A single-subject booklet with answer keys, worked explanations and a chapter index for revision at the desk.",
    features: ["Worked explanation under every question", "Answer key at the end of each chapter", "Two-column tutor layout for printing"],
    footerNote: "Prepared with Osler · Revision edition",
  },
  chapters: [
    { title: "Acute Coronary Syndromes", description: "Presentation, immediate management and early complications of myocardial infarction.", questions: ACS },
    { title: "Heart Failure", description: "Chronic heart failure: diagnosis, therapy and monitoring.", questions: HF },
  ],
};

const bookletTwoCol: PdfExportConfig = { ...booklet, twoCol: true, answersMode: "inline", cover: { ...booklet.cover, title: "Cardiology — Tutor Sheet", subtitle: "Two-column tutor mode" } };

const bookletAr: PdfExportConfig = {
  ...booklet,
  lang: "ar",
  cover: { ...booklet.cover, title: "أمراض القلب — مرض القلب الإقفاري", subtitle: "كتيّب أسئلة بترتيب الفصول", eyebrow: "كتيّب أسئلة أوسلر", author: "أوسلر الطبية", description: "كتيّب لمادة واحدة يتضمن مفاتيح الأجوبة وشرحاً وافياً وفهرساً للفصول.", features: ["شرح وافٍ تحت كل سؤال", "مفتاح الأجوبة في نهاية كل فصل", "تخطيط عمودين للطباعة"], footerNote: "أُعدّ بأوسلر" },
  chapters: [{ title: "المتلازمات الإكليلية الحادة", description: "طريقة التقديم والتدبير الفوري والمضاعفات المبكرة.", questions: [...ACS.slice(0, 4), ...AR_Q] }],
};

const results: ResultsPdfConfig = {
  packTitle: "Cardiology — Ischaemic Heart Disease",
  mode: "timed",
  score: { pct: 67, correct: 8, total: 12, answered: 11, incorrect: 3, flagged: 2, percentile: 62, totalTime: "14:52", avgTime: "1:14" },
  questions: ACS.slice(0, 12),
  userAnswers: { 1: 2, 2: 1, 3: 2, 4: 0, 5: 0, 6: 2, 7: 0, 8: 0, 9: 4, 10: 0, 11: 3 },
  revealed: Object.fromEntries(ACS.slice(0, 12).map((_, i) => [i + 1, true])),
  flagged: { 2: true, 9: true },
  opts: { ...base, answersMode: "inline", twoCol: false, title: "Cardiology — Ischaemic Heart Disease", subtitle: "Session report" },
};

const dashboard: DashboardPdfConfig = {
  username: "Eyad",
  stats: { packs: 34, attempted: 22, correct: 418, accuracy: 74 },
  recentPacks: [
    { title: "Cardiology — Ischaemic Heart Disease", engine: "quiz", attempted: 40, correct: 32, lastAttempt: Date.now() - 86_400_000 },
    { title: "Renal Physiology", engine: "bank", attempted: 26, correct: 19, lastAttempt: Date.now() - 2 * 86_400_000 },
    { title: "Antimicrobials", engine: "flashcard", attempted: 60, correct: 60, lastAttempt: Date.now() - 3 * 86_400_000 },
    { title: "Acute Chest Pain", engine: "osce", attempted: 4, correct: 3, lastAttempt: Date.now() - 5 * 86_400_000 },
    { title: "Respiratory Examination", engine: "video", attempted: 0, correct: 0, lastAttempt: null },
    { title: "Nephrotic Syndrome: A Primer", engine: "library", attempted: 0, correct: 0, lastAttempt: null },
  ],
  opts: { ...base, includeCover: true, title: "Performance Report", subtitle: "Overall progress across all engines" },
};

const ARTICLE_HTML = `
<p>Asthma is a chronic inflammatory disorder of the airways characterised by reversible airflow obstruction, bronchial hyper-responsiveness and variable respiratory symptoms. Roughly one in twelve adults in the United Kingdom carries the diagnosis, and the burden falls disproportionately on children and young adults.</p>
<h2>Diagnosis</h2>
<p>Diagnosis rests on demonstrating <strong>variable</strong> airflow obstruction rather than on a single measurement. Spirometry is the investigation of choice and should be paired with a bronchodilator reversibility test.</p>
<blockquote class="osler-callout" data-callout="note">
  <div class="osler-callout-title">Key point</div>
  <p>An improvement in FEV1 of 12% or more <em>and</em> 200 mL after a short-acting beta-2 agonist confirms reversible obstruction.</p>
</blockquote>
<h3>Spirometry thresholds</h3>
<table>
  <thead><tr><th>Measure</th><th>Obstructive pattern</th><th>Restrictive pattern</th></tr></thead>
  <tbody>
    <tr><td>FEV1/FVC</td><td>Below 0.70</td><td>Normal or raised</td></tr>
    <tr><td>FEV1</td><td>Reduced</td><td>Reduced</td></tr>
    <tr><td>Total lung capacity</td><td>Normal or raised</td><td>Reduced</td></tr>
  </tbody>
</table>
<h2>Stepwise management</h2>
<p>Treatment escalates in steps until control is achieved, and de-escalates when control has been stable for three months.</p>
<ol>
  <li>Inhaled short-acting beta-2 agonist as required.</li>
  <li>Low-dose inhaled corticosteroid (ICS) added.</li>
  <li>ICS plus a long-acting beta-2 agonist (LABA).</li>
  <li>Consider a leukotriene receptor antagonist or a long-acting muscarinic antagonist.</li>
</ol>
<blockquote class="osler-callout" data-callout="warning">
  <div class="osler-callout-title">Exam alert</div>
  <p>Never use a LABA as monotherapy in asthma — it is associated with an increase in asthma-related deaths. It must always be paired with an ICS.</p>
</blockquote>
<h3>Spirometry in practice</h3>
<pre><code>FVC  = forced vital capacity
FEV1 = volume exhaled in the first second
Ratio = FEV1 / FVC  (obstruction &lt; 0.70)</code></pre>
<blockquote class="osler-callout" data-callout="tip">
  <div class="osler-callout-title">Tip</div>
  <p>Record the <strong>best of three</strong> acceptable blows. Effort-dependent variation of more than 200 mL between attempts suggests the technique needs repeating.</p>
</blockquote>
<h2>Acute severe asthma</h2>
<p>Acute severe asthma is a medical emergency. Signs of life-threatening disease include a silent chest, cyanosis, exhaustion and a rising PaCO2.</p>
<blockquote><p>Severity is judged on the patient in front of you, not on the peak flow number alone.</p></blockquote>
<blockquote class="osler-callout" data-callout="danger">
  <div class="osler-callout-title">Never miss</div>
  <p>A normal or rising PaCO2 in a breathless asthmatic patient is a pre-arrest sign, not reassurance. Escalate immediately.</p>
</blockquote>
<hr>
<p>Long-term follow-up should review inhaler technique at every visit, reinforce the avoidance of triggers, and confirm that the patient holds a personal action plan.</p>
`;

const article: ArticlePdfConfig = {
  title: "Asthma: Diagnosis & Stepwise Management",
  subtitle: "Respiratory medicine · Core article",
  author: "Dr Amara Okafor",
  content: ARTICLE_HTML,
  opts: { ...base, includeCover: true, title: "Asthma: Diagnosis & Stepwise Management", subtitle: "Respiratory medicine · Core article" },
};

async function save(name: string, doc: { output: (type: "blob") => Blob }) {
  const res = await fetch(`http://127.0.0.1:9999/save/${name}.pdf`, { method: "POST", body: doc.output("blob") });
  if (!res.ok) throw new Error(`save ${name} failed: ${res.status}`);
}

/** Ctrl/Cmd-click any button to export a single document instead of all. */
export default function PdfPreviewPage() {
  const [log, setLog] = React.useState<string[]>([]);
  const say = (s: string) => setLog((l) => [...l, s]);

  const run = React.useCallback(async (only?: string) => {
    setLog([]);
    const mod = await import("@/lib/osler/pdf");
    const jobs: Array<[string, () => Promise<{ output: (t: "blob") => Blob }>]> = [
      ["booklet", () => mod.generateQuizCompilationPdf(booklet)],
      ["booklet-2col", () => mod.generateQuizCompilationPdf(bookletTwoCol)],
      ["booklet-ar", () => mod.generateQuizCompilationPdf(bookletAr)],
      ["results", () => mod.generateResultsPdf(results)],
      ["article", () => mod.generateArticlePdf(article)],
      ["dashboard", () => mod.generateDashboardPdf(dashboard)],
    ];
    for (const [name, gen] of jobs) {
      if (only && only !== name) continue;
      try {
        say(`generating ${name}…`);
        const doc = await gen();
        await save(name, doc);
        say(`✓ ${name}`);
      } catch (e) {
        say(`✗ ${name}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    say("done");
  }, []);

  React.useEffect(() => { run(); }, [run]);

  return (
    <div style={{ font: "14px/1.5 system-ui", padding: 24 }}>
      <h1>PDF preview harness</h1>
      <p>Saving to <code>127.0.0.1:9999</code>. Re-run with a filter:</p>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 16 }}>
        {["booklet", "booklet-2col", "booklet-ar", "results", "article", "dashboard"].map((n) => (
          <button key={n} onClick={() => run(n)}>{n}</button>
        ))}
        <button onClick={() => run()}>all</button>
      </div>
      <pre style={{ background: "#f4f4f5", padding: 12, borderRadius: 8 }}>{log.join("\n")}</pre>
    </div>
  );
}
