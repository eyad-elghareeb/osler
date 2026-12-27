import { QBANK_STATS_MAX_OPTIONS } from "./question-stats-aggregate";

export const QBANK_STATS_MAX_BATCH = 250;
const QBANK_STATS_ID_MAX_LEN = 160;

type Answer = [qid: string, choice: number, optionsCount: number];

/**
 * The stored stats key for a pack: scope-prefixed, because a pack uid is
 * only unique inside its cohort/semester — the same uid published by
 * batch 61 and by a group cohort is different content, and pooling
 * their choice counts handed each cohort the other's peer percentages
 * (and let one cohort's answers move the other's numbers). The prefix
 * rides in the existing uid column, so the cron cache and the admin
 * rollup inherit the separation with no schema change; pre-scope rows
 * are orphaned and the aggregates rebuild from new reports.
 */
export function scopedStatsUid(cohort: string, semester: string | null | undefined, uid: string): string {
  return `${cohort}/${semester ?? ""}/${uid}`;
}

/**
 * A stats id (pack uid or question id) exactly as named, or null.
 * Never clipped: slice(0, 160) read an over-long uid as the pack
 * whose uid is its prefix (the read doors refused that spelling in
 * rounds 79/80; the write door still authorised and wrote into
 * the clipped pack), and merged two question ids sharing a
 * 160-char prefix into one counter. A control past the cap was
 * clipped away with it, so it never even reached the check.
 */
export function sanitizeStatsId(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > QBANK_STATS_ID_MAX_LEN) return null;
  return /[\x00-\x1f\x7f]/.test(raw) ? null : raw;
}

function normalizedAnswers(input: unknown[]): Answer[] {
  const answers: Answer[] = [];
  const seen = new Set<string>();
  for (const pair of input) {
    if (!Array.isArray(pair) || pair.length < 2 || pair.length > 3) continue;
    const qid = sanitizeStatsId(pair[0]);
    const choice = pair[1];
    if (!qid || seen.has(qid) || !Number.isInteger(choice) || choice < 0 || choice >= QBANK_STATS_MAX_OPTIONS) continue;
    // Absent is the one "unknown" spelling (stored 0, which the
    // drift guard ignores). A present optionsCount must be the
    // count it claims: clamping 999 to 12 / flooring 2.5 stored a
    // count no question had, and oc aggregates as a max across
    // rows, so one such report hid the peer percentages for
    // everyone. A count at or below the chosen index is equally
    // impossible — the choice it carries could not exist.
    const optionsCount = pair.length === 2 ? 0 : pair[2];
    if (
      !Number.isInteger(optionsCount) || (optionsCount as number) < 0 ||
      (optionsCount as number) > QBANK_STATS_MAX_OPTIONS ||
      (optionsCount !== 0 && (optionsCount as number) <= (choice as number))
    ) continue;
    seen.add(qid);
    answers.push([qid, choice, optionsCount as number]);
  }
  return answers;
}

interface StatsReport {
  uid: string;
  aid: string;
  at: number;
  day: string;
  answers: unknown[];
  budgets: [readonly [string, number], readonly [string, number], readonly [string, number]];
}

// A batch is one SQLite transaction on one binding. The first statement
// applies only answers that fit all three counters; the second uses changes()
// from that statement to record the exact same prefix of unseen answers. The
// third uses changes() from the respondent insert to charge the three budgets.
// The choice is never stored with the contributor. A replay has no writes,
// and a concurrent report cannot pass a quota check made outside the batch.
const UNSEEN = `SELECT json_extract(j.value, '$[0]') AS qid,
                       json_extract(j.value, '$[1]') AS choice,
                       json_extract(j.value, '$[2]') AS options_count
                  FROM json_each(?1) j
                 WHERE NOT EXISTS (SELECT 1 FROM question_choice_respondents
                                    WHERE aid = ?2 AND uid = ?3 AND qid = json_extract(j.value, '$[0]'))
                 ORDER BY j.key`;

export async function writeQuestionStats(db: D1Database, report: StatsReport): Promise<number> {
  if (report.answers.length > QBANK_STATS_MAX_BATCH) throw new RangeError("Too many answers");
  const answers = normalizedAnswers(report.answers);
  if (answers.length === 0) return 0;
  const params = [JSON.stringify(answers), report.aid, report.uid, report.at] as const;
  const budgets = JSON.stringify(report.budgets);

  const [, respondents] = await db.batch([
    db.prepare(`INSERT INTO question_choice_stats (uid, qid, choice, options_count, count, updated_at)
      SELECT ?3, qid, choice, options_count, 1, ?4 FROM (
        ${UNSEEN}
        LIMIT (SELECT MAX(0, MIN(json_extract(b.value, '$[1]') - COALESCE(c.n, 0)) / 2)
                 FROM json_each(?5) b LEFT JOIN daily_counters c
                   ON c.name = json_extract(b.value, '$[0]') AND c.day = ?6)
      ) WHERE 1
      ON CONFLICT(uid, qid, choice) DO UPDATE SET count = count + 1,
        options_count = excluded.options_count, updated_at = excluded.updated_at`).bind(...params, budgets, report.day),
    db.prepare(`INSERT INTO question_choice_respondents (aid, uid, qid, created_at)
      SELECT ?2, ?3, qid, ?4 FROM (${UNSEEN} LIMIT changes())`).bind(...params),
    db.prepare(`INSERT INTO daily_counters (name, day, n)
      SELECT json_extract(value, '$[0]'), ?2, 2 * changes() FROM json_each(?1) WHERE changes() > 0
      ON CONFLICT(name, day) DO UPDATE SET n = n + excluded.n`).bind(budgets, report.day),
  ]);
  return Number(respondents.meta?.changes ?? 0);
}
