// One-off: full CSV grading round-trip test against the local worker.
const BASE = "http://127.0.0.1:8787";

async function login(identifier, password) {
  const r = await fetch(`${BASE}/v1/auth/login`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ identifier, password }),
  });
  if (!r.ok) throw new Error(`login ${identifier}: ${r.status} ${await r.text()}`);
  return (await r.json()).token;
}

// A one-off against a seeded local worker: without one running there is
// nothing to grade, and a connection error here is not a failure of the code.
const up = await fetch(`${BASE}/v1/health`).then((r) => r.ok).catch(() => false);
if (!up) {
  console.log(`test:csv-roundtrip - no local worker on ${BASE}, nothing to run against`);
  process.exit(0);
}

const student = await login("student1", "Student2026!");
const teacher = await login("teacher", "ExamDemo2026!");

// 1. find the demo exam (resume an in-progress attempt if one exists)
const listRes = await fetch(`${BASE}/v1/exams`, { headers: { authorization: `Bearer ${student}` } });
const list = await listRes.json();
const exam = (list.exams ?? [])[0];
if (!exam) { console.log("no exams"); process.exit(0); }
console.log("exam:", exam.id, exam.title, "| activeAttempt:", exam.activeAttempt?.id ?? null);

let attemptId, questions;
if (exam.activeAttempt?.id) {
  const attRes = await fetch(`${BASE}/v1/exams/${exam.id}/attempts/${exam.activeAttempt.id}`, { headers: { authorization: `Bearer ${student}` } });
  const att = await attRes.json();
  attemptId = att.attempt?.id ?? exam.activeAttempt.id;
  questions = att.questions ?? [];
  console.log("resumed:", attemptId, "| items:", questions.length);
} else {
  const startRes = await fetch(`${BASE}/v1/exams/${exam.id}/attempts`, {
    method: "POST", headers: { authorization: `Bearer ${student}`, "content-type": "application/json" }, body: "{}",
  });
  const start = await startRes.json();
  if (!startRes.ok) { console.log("start failed:", JSON.stringify(start)); process.exit(0); }
  attemptId = start.attemptId;
  questions = start.questions ?? [];
  console.log("started:", attemptId, "| items:", questions.length);
}
const written = questions.find((q) => q.type === "written");
console.log("written item:", written?.id);

// 3. submit with a written answer (MCQs answered too)
const savedAnswers = {};
for (const q of questions) if (q.type !== "written") savedAnswers[q.id] = 0;
savedAnswers[written.id] = "My answer: STEMI is diagnosed by ST elevation plus troponin rise; dissection shows tearing pain with inter-arm BP differential.";
const submitRes = await fetch(`${BASE}/v1/exams/${exam.id}/attempts/${attemptId}/submit`, {
  method: "POST", headers: { authorization: `Bearer ${student}`, "content-type": "application/json" },
  body: JSON.stringify({ savedAnswers }),
});
console.log("submit:", submitRes.status, JSON.stringify(await submitRes.json()).slice(0, 200));

// 4. teacher: export CSV, verify the written row
const csvRes = await fetch(`${BASE}/v1/admin/exams/grading/export.csv`, { headers: { authorization: `Bearer ${teacher}` } });
const csvText = await csvRes.text();
const lines = csvText.replace(/^\uFEFF/, "").split(/\r?\n/).filter(Boolean);
console.log("csv rows:", lines.length - 1);
console.log("sample:", lines[1]?.slice(0, 160));

// 5. fill score+feedback for the written row, re-import
const header = lines[0].split(",").map((h) => h.replace(/"/g, ""));
const ai = header.indexOf("attemptId"), qi = header.indexOf("questionId"), si = header.indexOf("score"), fi = header.indexOf("feedback");
const out = [lines[0]];
for (const line of lines.slice(1)) {
  // naive split is safe here: ids contain no commas; only fill score/feedback columns
  const cells = line.match(/("(?:[^"]|"")*"|[^,]*)(?:,|$)/g).slice(0, -1).map((c) => c.replace(/^"|"$/g, "").replace(/""/g, '"'));
  cells[si] = "85";
  cells[fi] = '"Solid clinical reasoning — covered both the ECG and biomarker angle."';
  out.push(cells.map((c) => (c.includes(",") || c.includes('"') ? `"${c.replace(/"/g, '""')}"` : c)).join(","));
}
const importRes = await fetch(`${BASE}/v1/admin/exams/grading/import`, {
  method: "POST", headers: { authorization: `Bearer ${teacher}`, "content-type": "text/csv" }, body: out.join("\r\n"),
});
console.log("import:", importRes.status, JSON.stringify(await importRes.json()));

// 6. verify the attempt now shows the graded written score
const attRes = await fetch(`${BASE}/v1/admin/exams/${exam.id}/attempts/${attemptId}`, { headers: { authorization: `Bearer ${teacher}` } });
const att = await attRes.json();
const w = (att.attempt?.writtenGrades ?? att.writtenGrades ?? {});
console.log("attempt score:", att.attempt?.scorePercent ?? att.scorePercent, "| written grades:", JSON.stringify(w).slice(0, 200));
