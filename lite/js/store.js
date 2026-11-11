/**
 * Osler Lite — local persistence.
 *
 * Everything lives in localStorage (no IndexedDB, no cloud sync): the lite
 * client is a single-device prototype. The shapes deliberately mirror the
 * host app's `QuestionRecord` / `PackProgress` so the mental model (and any
 * future export) stays recognisable.
 */

import { DEFAULT_SETTINGS } from "./config.js";

const KEY_SETTINGS = "osler-lite:settings";
const KEY_PROGRESS = "osler-lite:progress";
const KEY_SESSIONS = "osler-lite:sessions";

function readJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) ?? fallback;
  } catch {
    return fallback;
  }
}

function writeJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* quota — the prototype still works in-memory */
  }
}

/* ── Settings ─────────────────────────────────────────────────────────── */

export function getSettings() {
  return { ...DEFAULT_SETTINGS, ...readJSON(KEY_SETTINGS, {}) };
}

export function saveSettings(patch) {
  const next = { ...getSettings(), ...patch };
  writeJSON(KEY_SETTINGS, next);
  return next;
}

/* ── Question progress ────────────────────────────────────────────────── */

/**
 * Record one answer. Mirrors `storage.recordAnswer` in the host app:
 * `attempts` / `correctCount` accumulate, and `firstAttemptCorrect` is
 * frozen on the very first answer.
 */
export function recordAnswer({ uid, qid, engine, selected, correct, flagged, timeMs, tags, difficulty }) {
  const all = readJSON(KEY_PROGRESS, {});
  const key = `${uid}:${qid}`;
  const prev = all[key];
  const now = Date.now();

  const record = {
    uid,
    qid,
    engine: engine ?? prev?.engine ?? "quiz",
    selected,
    correct,
    flagged: flagged ?? prev?.flagged ?? false,
    timestamp: now,
    attempts: (prev?.attempts ?? 0) + 1,
    correctCount: (prev?.correctCount ?? 0) + (correct ? 1 : 0),
    firstAttemptCorrect: prev?.firstAttemptCorrect ?? correct,
    firstAttemptAt: prev?.firstAttemptAt ?? now,
    timeMs: timeMs ?? prev?.timeMs,
    avgTimeMs: prev?.avgTimeMs
      ? Math.round((prev.avgTimeMs * (prev.attempts ?? 1) + (timeMs ?? 0)) / ((prev.attempts ?? 1) + 1))
      : timeMs,
    tags: tags ?? prev?.tags,
    difficulty: difficulty ?? prev?.difficulty,
    everFlagged: prev?.everFlagged ?? (flagged ? now : undefined),
  };

  all[key] = record;
  writeJSON(KEY_PROGRESS, all);
  return record;
}

/** Toggle the flag on a question's record (creating it if needed). */
export function setFlag({ uid, qid, engine, flagged }) {
  const all = readJSON(KEY_PROGRESS, {});
  const key = `${uid}:${qid}`;
  const prev = all[key];
  const now = Date.now();
  all[key] = {
    uid,
    qid,
    engine: engine ?? prev?.engine ?? "quiz",
    selected: prev?.selected,
    correct: prev?.correct ?? false,
    flagged,
    timestamp: now,
    attempts: prev?.attempts ?? 0,
    correctCount: prev?.correctCount ?? 0,
    firstAttemptCorrect: prev?.firstAttemptCorrect,
    firstAttemptAt: prev?.firstAttemptAt,
    timeMs: prev?.timeMs,
    avgTimeMs: prev?.avgTimeMs,
    tags: prev?.tags,
    difficulty: prev?.difficulty,
    everFlagged: flagged ? (prev?.everFlagged ?? now) : prev?.everFlagged,
  };
  writeJSON(KEY_PROGRESS, all);
  return all[key];
}

/** Every progress record, as an array. */
function allProgress() {
  return Object.values(readJSON(KEY_PROGRESS, {}));
}

/** Progress summary for a set of pack uids. */
export function packProgressForUids(uids) {
  const set = new Set(uids);
  const records = allProgress().filter((r) => set.has(r.uid));
  const out = new Map();
  for (const uid of uids) out.set(uid, { uid, attempted: 0, correct: 0, wrong: 0, flagged: 0 });
  for (const r of records) {
    const p = out.get(r.uid);
    if (!p) continue;
    if ((r.attempts ?? 0) > 0) {
      p.attempted += 1;
      if (r.correct) p.correct += 1;
      else p.wrong += 1;
    }
    if (r.flagged) p.flagged += 1;
  }
  return out;
}

/** Wipe every progress record. */
export function clearProgress() {
  writeJSON(KEY_PROGRESS, {});
  writeJSON(KEY_SESSIONS, {});
}

/* ── Saved sessions ───────────────────────────────────────────────────── */

export function saveSession(session) {
  const all = readJSON(KEY_SESSIONS, {});
  all[session.id] = session;
  writeJSON(KEY_SESSIONS, all);
  return session;
}

export function listSessions() {
  return Object.values(readJSON(KEY_SESSIONS, {})).sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
}

export function getSession(id) {
  return readJSON(KEY_SESSIONS, {})[id] ?? null;
}
