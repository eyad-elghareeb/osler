/**
 * Student-side reader for the worker's publish-time edit events.
 *
 * The worker records which questions changed when a pack was republished;
 * this module fetches that tiny cursor-based list and decides, against the
 * student's own progress, whether any of those questions were answered
 * before the edit. Nothing is stored per question on the client beyond the
 * content-version stamp already carried on QuestionRecord.
 */

import { contentRequestHeaders, ensureGuestCredential } from "./guest-credential";
import { scopedPath } from "./scope-path";

export type ContentEditField =
  | "stem"
  | "context"
  | "choices"
  | "correct"
  | "explanation"
  | "modelAnswer"
  | "rubric";

export interface ContentEditFieldChange {
  field: ContentEditField;
  before: string;
  after: string;
}

export interface ContentEditQuestionChange {
  qid: string;
  stem: string;
  changes: ContentEditFieldChange[];
}

export interface ContentEditEvent {
  id: number;
  packUid: string;
  packTitle: string;
  category: string;
  contentVersion: string;
  questions: ContentEditQuestionChange[];
  changedTotal: number;
  createdAt: number;
}

export interface ContentEditFeed {
  events: ContentEditEvent[];
  latestId: number;
}

/** Window event that opens the global "what changed" dialog. */
export const OPEN_CONTENT_CHANGES_EVENT = "osler-open-content-changes";

/** Server marker meaning "more questions changed than the payload lists".
 *  The client expands it against its own solved records for that pack. */
export const WILDCARD_QID = "*";

/** Upper bound on questions this function will enumerate for one event. The
 *  event itself lists at most ~201 qids, and the caller stores only the first
 *  12 with the rest carried as a count, so a 200-question rewrite stays cheap
 *  while `matchTotal` remains exact. */
const MAX_ALERT_QUESTIONS = 250;

/** Legacy records have no answeredVersion; allow this much clock skew before
 *  trusting their answer timestamp against the server's edit timestamp. */
const SKEW_MARGIN_MS = 5 * 60 * 1000;

function asQuestion(value: unknown): ContentEditQuestionChange | null {
  if (!value || typeof value !== "object") return null;
  const q = value as Record<string, unknown>;
  if (typeof q.qid !== "string") return null;
  const changes = Array.isArray(q.changes)
    ? q.changes
        .filter((c): c is Record<string, unknown> => !!c && typeof c === "object")
        .map((c) => ({
          field: (typeof c.field === "string" ? c.field : "other") as ContentEditField,
          before: typeof c.before === "string" ? c.before : "",
          after: typeof c.after === "string" ? c.after : "",
        }))
    : [];
  return {
    qid: q.qid,
    stem: typeof q.stem === "string" ? q.stem : q.qid,
    changes,
  };
}

function asEvent(value: unknown): ContentEditEvent | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (typeof row.pack_uid !== "string") return null;
  let questions: ContentEditQuestionChange[] = [];
  try {
    const parsed = JSON.parse(typeof row.changes_json === "string" ? row.changes_json : "[]");
    if (Array.isArray(parsed)) questions = parsed.map(asQuestion).filter((q): q is ContentEditQuestionChange => !!q);
  } catch {}
  return {
    id: Number(row.id) || 0,
    packUid: row.pack_uid,
    packTitle: typeof row.pack_title === "string" ? row.pack_title : row.pack_uid,
    category: typeof row.category === "string" ? row.category : "qbank",
    contentVersion: typeof row.content_version === "string" ? row.content_version : "",
    questions,
    changedTotal: Number(row.changed_total) || questions.length,
    createdAt: Number(row.created_at) || Date.now(),
  };
}

/**
 * Fetch edit events after `since`. `baseUrl` is the worker origin, or null on
 * bundled instances (which have no worker and therefore no edit events).
 * Returns null on any failure so the caller can leave its cursor untouched
 * and retry on the next refresh.
 */
/** Last validator the worker issued for one exact feed URL. The worker
 *  hashes the reader-filtered body into the tag, so replaying it after a
 *  grant change or on a shared device can only 304 when this reader's
 *  answer is byte-identical — the tag is a validator, not a credential. */
let editFeedValidator: { url: string; etag: string } | null = null;

export async function fetchContentEditEvents(
  baseUrl: string | null,
  since: number,
): Promise<ContentEditFeed | null> {
  if (!baseUrl || typeof fetch === "undefined") return null;
  try {
    const url = `${baseUrl.replace(/\/$/, "")}${scopedPath(`/v1/content/edit-events?since=${encodeURIComponent(String(since))}`)}`;
    // Replay the last validator for this exact cursor: the common poll
    // (nothing new) then answers a bodyless 304 instead of the same tiny
    // JSON body on every focus/timer refresh.
    const requestFeed = () => fetch(url, {
      cache: "no-store",
      headers: {
        ...contentRequestHeaders(),
        ...(editFeedValidator?.url === url ? { "If-None-Match": editFeedValidator.etag } : {}),
      },
    });
    let res = await requestFeed();
    if (res.status === 401) {
      // This feed is students-only now: it names packs, categories and how many
      // questions changed. A device with a live credential never reaches this
      // branch, so a 401 here means there is nothing usable to send.
      await ensureGuestCredential(true);
      res = await requestFeed();
    }
    if (res.status === 304) return { events: [], latestId: since };
    if (!res.ok) return null;
    const doc = (await res.json()) as Record<string, unknown>;
    if (!doc || !Array.isArray(doc.events)) return null;
    // Only now: a validator stored before the body parsed would let the
    // next poll 304 against events this client never actually received.
    const etag = res.headers?.get("etag");
    if (etag) editFeedValidator = { url, etag };
    return {
      events: doc.events.map(asEvent).filter((e): e is ContentEditEvent => !!e),
      latestId: Number(doc.latestId) || since,
    };
  } catch {
    return null;
  }
}

/** True when `rec` was recorded before the edit in `event`. */
export function answeredBeforeEdit(
  rec: { answeredVersion?: string; timestamp: number; attempts?: number } | null | undefined,
  event: ContentEditEvent,
): boolean {
  // A flag-only record is not an answer — flagging a question must never make
  // a student eligible for "your answer changed" alerts.
  if (!rec || !(rec.attempts && rec.attempts > 0)) return false;
  if (rec.answeredVersion) {
    const answered = Number(rec.answeredVersion);
    const edited = Number(event.contentVersion);
    if (Number.isFinite(answered) && Number.isFinite(edited)) return edited > answered;
    return rec.answeredVersion !== event.contentVersion;
  }
  // Legacy record: the earliest content-version stamps predate this field,
  // so fall back to a skew-guarded wall-clock comparison.
  return rec.timestamp < event.createdAt - SKEW_MARGIN_MS;
}

type ProgressLike = { qid: string; answeredVersion?: string; timestamp: number; attempts?: number };

/**
 * The questions in `event` this student answered before the edit — the only
 * ones worth telling them about. Never answered or answered after the fix
 * yields nothing, which is why the feature is silent for most students.
 *
 * `WILDCARD_QID` covers a rewrite too large to enumerate: without it a student
 * who solved only question 240 of a 300-question edit would never hear.
 */
export function selectAnsweredChanges(
  event: ContentEditEvent,
  getRecord: (uid: string, qid: string) => ProgressLike | null | undefined,
  recordsForUids: (uids: string[]) => ProgressLike[],
): ContentEditQuestionChange[] {
  const out: ContentEditQuestionChange[] = [];
  const seen = new Set<string>();
  for (const question of event.questions) {
    if (question.qid === WILDCARD_QID) continue;
    if (!answeredBeforeEdit(getRecord(event.packUid, question.qid), event)) continue;
    out.push(question);
    seen.add(question.qid);
    if (out.length >= MAX_ALERT_QUESTIONS) return out;
  }
  if (event.questions.some((question) => question.qid === WILDCARD_QID)) {
    const records = recordsForUids([event.packUid]).sort((a, b) => b.timestamp - a.timestamp);
    for (const rec of records) {
      if (seen.has(rec.qid) || !answeredBeforeEdit(rec, event)) continue;
      // The server sent only the marker, so this question's id and diff are
      // unknown here — never claim more than "this may have changed".
      out.push({ qid: rec.qid, stem: "", changes: [] });
      if (out.length >= MAX_ALERT_QUESTIONS) break;
    }
  }
  return out;
}
