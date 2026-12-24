/**
 * Reading a resource bundle's questions into our own shape.
 *
 * A bundle is a directory: `manifest.json`, a SQLite file, an icon, a media
 * folder. This module does not open the SQLite file - that happens where a
 * SQLite library exists (the node importer, `tools/import-bundle.mjs`). What
 * lives here is the mapping, pure and testable: rows in, our questions and a
 * refusal list out.
 *
 * The rules that matter for a bundle:
 *
 * 1. **A zero is not a measurement.** `pplTaken`, `corrTaken` and
 *    `Answers.correctPercentage` are 0 on every row of the bundles seen so far.
 *    A stored 0.0 would read as "0% got this right", which is a different and
 *    false claim, so a zero becomes absent, never a number.
 * 2. **The answer index is 1-based in `corrAns`.** It names an
 *    `Answers.answerId`, not a position: nothing promises answerIds are a
 *    gapless 1..N, so the marker is resolved by looking the id up among the
 *    question's answers (in the bundles seen so far the ids are gapless and
 *    `extraJson.correct_index`, 0-based, equals `corrAns - 1`). A row with
 *    `corrAns` 0 has no answer marker at all, and a `corrAns` naming no
 *    answerId row is a marker pointing at a deleted option; both are refused
 *    with a reason, never dropped silently or shifted onto a neighbour.
 * 3. **Difficulty is real data.** It is the one number these bundles actually
 *    carry, so it lands as ours to show - not as a "source" figure.
 * 4. **Identity is kept.** resourceId, the row id, `originalId` and
 *    `contentHash` ride along so a re-import recognises the same question.
 */

import type { SourceQuestion } from "../../../../cloudflare/worker/src/question-bank-backfill";

export interface BundleManifest {
  manifestVersion?: number;
  resourceId?: string;
  displayName?: string;
  description?: string;
  type?: string;
  publisher?: string;
  adapter?: string;
  version?: string;
  packagedAt?: string;
  tags?: string[];
  primaryDb?: string;
}

export interface BundleQuestionRow {
  id: number | string;
  question?: string | null;
  explanation?: string | null;
  corrAns?: number | null;
  subId?: number | null;
  sysId?: number | null;
  pplTaken?: number | null;
  corrTaken?: number | null;
  title?: string | null;
  questionType?: number | null;
  questionFormatType?: number | null;
  mediaName?: string | null;
  otherMedias?: string | null;
  parentQId?: number | null;
}

export interface BundleAnswerRow {
  id: number;
  qId: number | string;
  answerId: number;
  answerText?: string | null;
  correctPercentage?: number | null;
}

export interface BundleMetaRow {
  qId: number | string;
  source?: string | null;
  originalId?: string | null;
  examType?: string | null;
  difficulty?: string | null;
  subjectName?: string | null;
  systemName?: string | null;
  topic?: string | null;
  hash?: string | null;
  contentHash?: string | null;
  extraJson?: string | null;
}

export interface BundleRows {
  questions: BundleQuestionRow[];
  answers: BundleAnswerRow[];
  meta: BundleMetaRow[];
  subjects?: { id: number; name: string }[];
  systems?: { id: number; name: string }[];
}

export type BundleRefusal =
  | "empty_stem"
  | "no_options"
  | "no_correct_answer"
  | "answer_out_of_range";

export interface BundleImport {
  questions: SourceQuestion[];
  refused: { id: string; reason: BundleRefusal }[];
  /** What the bundle said about itself, for the import record. */
  source: { resourceId: string; displayName: string; publisher: string; version: string };
  /** Numbers we deliberately did not take, so the import can say so. */
  absent: { passRate: boolean; perChoiceUptake: boolean; groupedQuestions: boolean };
}

/** A count of zero is absence, not a measurement of zero. */
function countOrNull(n: unknown): number | null {
  const v = Number(n ?? 0);
  return Number.isFinite(v) && v > 0 ? v : null;
}

function parseExtra(json: unknown): Record<string, unknown> {
  if (typeof json !== "string" || !json.trim()) return {};
  try {
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * @param manifest the bundle's manifest.json
 * @param rows the content tables, already read
 */
export function readBundle(manifest: BundleManifest, rows: BundleRows): BundleImport {
  const subjectById = new Map((rows.subjects ?? []).map((s) => [Number(s.id), s.name]));
  const systemById = new Map((rows.systems ?? []).map((s) => [Number(s.id), s.name]));
  const metaByQid = new Map(rows.meta.map((m) => [String(m.qId), m]));

  const answersByQid = new Map<string, BundleAnswerRow[]>();
  for (const a of rows.answers) {
    const key = String(a.qId);
    const list = answersByQid.get(key);
    if (list) list.push(a);
    else answersByQid.set(key, [a]);
  }
  for (const list of answersByQid.values()) list.sort((a, b) => a.answerId - b.answerId);

  const questions: SourceQuestion[] = [];
  const refused: { id: string; reason: BundleRefusal }[] = [];
  let sawPassRate = false;
  let sawUptake = false;
  let sawGroups = false;

  for (const q of rows.questions) {
    const id = String(q.id);
    const meta = metaByQid.get(id);
    const extra = parseExtra(meta?.extraJson);
    const answers = answersByQid.get(id) ?? [];
    const stem = String(q.question ?? "").trim();

    if (!stem) {
      refused.push({ id, reason: "empty_stem" });
      continue;
    }
    if (answers.length === 0) {
      refused.push({ id, reason: "no_options" });
      continue;
    }

    // corrAns is 1-based into Answers.answerId; 0 means the row has no marker.
    // Resolve it by id, not by position: answerIds with a gap (a deleted
    // middle option) would otherwise shift the marker onto the next option.
    const corrAns = Number(q.corrAns ?? 0);
    const extraIndex = Number(extra.correct_index);
    let correctIndex: number | null = null;
    if (Number.isInteger(corrAns) && corrAns > 0) correctIndex = answers.findIndex((a) => Number(a.answerId) === corrAns);
    else if (Number.isInteger(extraIndex) && extraIndex >= 0) correctIndex = extraIndex;

    if (correctIndex == null) {
      refused.push({ id, reason: "no_correct_answer" });
      continue;
    }
    if (correctIndex < 0 || correctIndex >= answers.length) {
      refused.push({ id, reason: "answer_out_of_range" });
      continue;
    }

    const ppl = countOrNull(q.pplTaken);
    const corr = countOrNull(q.corrTaken);
    if (ppl != null) sawPassRate = true;

    const uptake: Record<string, number> = {};
    answers.forEach((a, i) => {
      const pct = countOrNull(a.correctPercentage);
      if (pct != null) {
        // Keyed by our option position, like `correct` — answerId - 1 is
        // only the same number while the bundle's ids stay gapless.
        uptake[String(i)] = pct;
        sawUptake = true;
      }
    });

    const questionType = Number(q.questionType ?? 0) || 0;
    const parentQId = Number(q.parentQId ?? 0) || 0;
    if (questionType !== 0 || parentQId !== 0) sawGroups = true;

    const subject = meta?.subjectName ?? subjectById.get(Number(q.subId ?? 0)) ?? null;
    const system = meta?.systemName ?? systemById.get(Number(q.sysId ?? 0)) ?? null;
    const tags = [subject, system, meta?.examType, meta?.topic].filter((v): v is string => !!v && String(v).trim() !== "");

    questions.push({
      id,
      stem,
      options: answers.map((a) => String(a.answerText ?? "")),
      correct: [correctIndex],
      explanation: q.explanation ?? (typeof extra.explanation === "string" ? extra.explanation : null),
      tags: tags.length ? tags : null,
      difficulty: meta?.difficulty ?? (typeof extra.difficulty === "string" ? extra.difficulty : null),
      chapter: subject,
      parentQId: parentQId ? String(parentQId) : null,
      questionType,
      itemIndex: 0,
      // Absent, not zero: see rule 1.
      pplTaken: ppl,
      corrTaken: corr,
      sourcePassRate: null,
      sourceDifficulty: null,
      choiceStats: Object.keys(uptake).length ? uptake : null,
      originalId: meta?.originalId ?? (typeof extra.id === "string" ? extra.id : null),
      contentHash: meta?.contentHash ?? meta?.hash ?? (typeof extra.content_hash === "string" ? extra.content_hash : null),
      status: "published",
    });
  }

  return {
    questions,
    refused,
    source: {
      resourceId: String(manifest.resourceId ?? ""),
      displayName: String(manifest.displayName ?? manifest.resourceId ?? ""),
      publisher: String(manifest.publisher ?? ""),
      version: String(manifest.version ?? ""),
    },
    absent: {
      passRate: !sawPassRate,
      perChoiceUptake: !sawUptake,
      groupedQuestions: !sawGroups,
    },
  };
}
