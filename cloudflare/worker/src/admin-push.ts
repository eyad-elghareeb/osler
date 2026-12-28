/**
 * Admin push notifications — the internal alternative to the webhook
 * dispatcher, which stays deferred and unwired (Eyad's decision: no
 * external system is in use, so events reach the admin's own devices
 * instead of an outside URL).
 *
 * A staff member chooses per event what reaches them, in Settings →
 * Notifications, next to the student toggles. The audience mirrors the
 * admin surface each event belongs to, so a push never tells somebody
 * about a queue they cannot open:
 *
 *   ticketCreated / ticketReply  instance admins only — the ticket
 *                                queue itself is instance-only.
 *   userRegistered / userLogin   instance admins, plus a batch_admin
 *   semesterRequest              of the event's cohort (the users and
 *                                access surfaces are batch-scoped).
 *   questionFlagged              instance admins, plus any staff tier
 *                                (batch/content admin) of the flagged
 *                                question's cohort/semester — fixing
 *                                questions is content work.
 *
 * A scoped admin therefore only hears about their own cohort and a
 * global admin hears everything. content_admin holds no people queue,
 * so the people events never reach that tier; question flags do.
 *
 * Delivery is immediate and best-effort (the test-send path, not the
 * hourly student fan-out: a ticket alert an hour late is a log entry,
 * not a notification), reusing sendPush — declarative payload, never
 * silent, dead subscriptions deleted. PUSH_CRON_ENABLED does not gate
 * it; that gate is for the student queue. Callers hand the promise to
 * waitUntil where they have one, and a failure here never fails the
 * act that caused the event.
 *
 * Login alerts are off by default and, once enabled, deduplicated to
 * one per account per UTC day (a push_events tombstone row): every
 * sign-in would otherwise buzz the admin for routine student traffic,
 * and refresh-token rotation is never an event at all — only a real
 * credential sign-in counts.
 */
import { now } from "./core";
import { pushConfigured, sendPush, type PushEnv, type PushSubscriptionRow } from "./push";

export const ADMIN_PUSH_EVENTS = [
  "ticketCreated",
  "ticketReply",
  "userRegistered",
  "userLogin",
  "semesterRequest",
  "questionFlagged",
] as const;
export type AdminPushEvent = (typeof ADMIN_PUSH_EVENTS)[number];
export type AdminPushPreferences = Record<AdminPushEvent, boolean>;

/** Conservative defaults: the queues a human works are on, routine
 *  sign-in traffic is off until an admin asks for it. */
export const ADMIN_PUSH_DEFAULTS: AdminPushPreferences = {
  ticketCreated: true,
  ticketReply: true,
  userRegistered: true,
  userLogin: false,
  semesterRequest: true,
  questionFlagged: true,
};

const COLUMN: Record<AdminPushEvent, string> = {
  ticketCreated: "ticket_created",
  ticketReply: "ticket_reply",
  userRegistered: "user_registered",
  userLogin: "user_login",
  semesterRequest: "semester_request",
  questionFlagged: "question_flagged",
};

/** The table, spelled once for the self-heal below. Migration 0071
 *  carries the same DDL for instances that migrate normally; this copy
 *  is for a database that has not applied it yet (the semester-requests
 *  pattern). Keep the two in step. No row = the defaults above. */
const ADMIN_PUSH_DDL =
  `CREATE TABLE IF NOT EXISTS admin_push_preferences (
     user_id TEXT PRIMARY KEY,
     ticket_created INTEGER NOT NULL DEFAULT 1,
     ticket_reply INTEGER NOT NULL DEFAULT 1,
     user_registered INTEGER NOT NULL DEFAULT 1,
     user_login INTEGER NOT NULL DEFAULT 0,
     semester_request INTEGER NOT NULL DEFAULT 1,
     question_flagged INTEGER NOT NULL DEFAULT 1,
     updated_at INTEGER NOT NULL
   )`;

let schemaReady = new WeakMap<D1Database, Promise<void>>();

export function resetAdminPushSchemaCache(): void {
  schemaReady = new WeakMap();
}

function ensureAdminPushSchema(db: D1Database): Promise<void> {
  const cached = schemaReady.get(db);
  if (cached) return cached;
  const run = (async () => {
    await db.prepare(ADMIN_PUSH_DDL).run();
    // A table created before migration 0074 has no question_flagged
    // column; CREATE IF NOT EXISTS cannot add it. The ALTER is the
    // self-heal, and "duplicate column" is the already-migrated case.
    await db.prepare(
      "ALTER TABLE admin_push_preferences ADD COLUMN question_flagged INTEGER NOT NULL DEFAULT 1",
    ).run().catch(() => {});
  })();
  schemaReady.set(db, run);
  run.catch(() => {
    if (schemaReady.get(db) === run) schemaReady.delete(db);
  });
  return run;
}

function rowToPreferences(row: Record<string, unknown> | null | undefined): AdminPushPreferences {
  const out = { ...ADMIN_PUSH_DEFAULTS };
  if (!row) return out;
  for (const event of ADMIN_PUSH_EVENTS) {
    const value = row[COLUMN[event]];
    if (value !== null && value !== undefined) out[event] = Number(value) === 1;
  }
  return out;
}

/** One staff member's choices; no row (or no table yet) = defaults. */
export async function readAdminPushPreferences(
  db: D1Database,
  userId: string,
): Promise<AdminPushPreferences> {
  const row = await db
    .prepare(
      "SELECT ticket_created, ticket_reply, user_registered, user_login, semester_request, question_flagged FROM admin_push_preferences WHERE user_id = ?",
    )
    .bind(userId)
    .first<Record<string, unknown>>()
    .catch(() => null);
  return rowToPreferences(row);
}

/** Partial update: an absent event keeps its stored value, and a first
 *  save seeds the untouched events from the defaults. */
export async function upsertAdminPushPreferences(
  db: D1Database,
  userId: string,
  toggles: Partial<AdminPushPreferences>,
  stamp: number,
): Promise<AdminPushPreferences> {
  await ensureAdminPushSchema(db);
  const seed = ADMIN_PUSH_EVENTS.map((event) =>
    toggles[event] === undefined ? (ADMIN_PUSH_DEFAULTS[event] ? 1 : 0) : toggles[event] ? 1 : 0,
  );
  const updates = ADMIN_PUSH_EVENTS.map(
    (event) => `${COLUMN[event]} = COALESCE(?, admin_push_preferences.${COLUMN[event]})`,
  ).join(", ");
  await db
    .prepare(
      `INSERT INTO admin_push_preferences (user_id, ticket_created, ticket_reply, user_registered, user_login, semester_request, question_flagged, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET ${updates}, updated_at = excluded.updated_at`,
    )
    .bind(
      userId, ...seed, stamp,
      ...ADMIN_PUSH_EVENTS.map((event) => (toggles[event] === undefined ? null : toggles[event] ? 1 : 0)),
    )
    .run();
  return readAdminPushPreferences(db, userId);
}

/** The toggles off the wire. A present non-boolean or an unknown event
 *  refuses rather than silently keeping the old value — the student
 *  preference flags learned that lesson (push.ts). */
export function parseAdminPushToggles(
  body: Record<string, unknown>,
): { ok: true; value: Partial<AdminPushPreferences> } | { ok: false; field: string } {
  const value: Partial<AdminPushPreferences> = {};
  for (const [field, raw] of Object.entries(body)) {
    if (!(ADMIN_PUSH_EVENTS as readonly string[]).includes(field)) return { ok: false, field };
    if (typeof raw !== "boolean") return { ok: false, field };
    value[field as AdminPushEvent] = raw;
  }
  return { ok: true, value };
}

/** Is this account in the audience at all (any staff tier)? Drives
 *  whether Settings shows the toggles and whether the save route
 *  accepts them. A database predating staff_grants answers from the
 *  legacy role alone. */
export async function isAdminPushAudience(
  db: D1Database,
  userId: string,
  legacyRole: string | null | undefined,
): Promise<boolean> {
  if (legacyRole === "admin") return true;
  const row = await db
    .prepare(
      "SELECT 1 AS ok FROM staff_grants WHERE user_id = ? AND revoked_at IS NULL AND role IN ('instance_admin', 'batch_admin', 'content_admin') LIMIT 1",
    )
    .bind(userId)
    .first<{ ok: number }>()
    .catch(() => null);
  return row != null;
}

/** Which event toggles this account should be offered: every event for
 *  instance/batch tiers, only question flags for content-only staff
 *  (the people queues never reach them, so offering those toggles
 *  would promise alerts that cannot arrive). Empty for students. */
export async function adminPushAudienceKinds(
  db: D1Database,
  userId: string,
  legacyRole: string | null | undefined,
): Promise<AdminPushEvent[]> {
  if (legacyRole === "admin") return [...ADMIN_PUSH_EVENTS];
  const rows = await db
    .prepare(
      "SELECT DISTINCT role FROM staff_grants WHERE user_id = ? AND revoked_at IS NULL AND role IN ('instance_admin', 'batch_admin', 'content_admin')",
    )
    .bind(userId)
    .all<{ role: string }>()
    .catch(() => ({ results: [] as Array<{ role: string }> }));
  const roles = new Set((rows.results ?? []).map((row) => row.role));
  if (roles.has("instance_admin") || roles.has("batch_admin")) return [...ADMIN_PUSH_EVENTS];
  if (roles.has("content_admin")) return ["questionFlagged"];
  return [];
}

export function adminPushCopy(
  language: string | null | undefined,
  kind: AdminPushEvent,
  detail: string,
): { title: string; body: string } {
  const safeDetail = detail.slice(0, 160) || "Osler";
  if (language === "ar") {
    switch (kind) {
      case "ticketCreated": return { title: "تيكيت دعم جديدة", body: safeDetail };
      case "ticketReply": return { title: "رد جديد على تيكيت", body: safeDetail };
      case "userRegistered": return { title: "طالب جديد سجّل", body: safeDetail };
      case "userLogin": return { title: "تسجيل دخول", body: safeDetail };
      case "semesterRequest": return { title: "طلب فتح ترم جديد", body: safeDetail };
      case "questionFlagged": return { title: "أسئلة مشبوهة إحصائيًا", body: `ظهر ${safeDetail} سؤال جديد محتاج مراجعة (نسبة إجابة صحيحة منخفضة جدًا)` };
    }
  }
  switch (kind) {
    case "ticketCreated": return { title: "New support ticket", body: safeDetail };
    case "ticketReply": return { title: "New ticket reply", body: safeDetail };
    case "userRegistered": return { title: "New student registered", body: safeDetail };
    case "userLogin": return { title: "Student signed in", body: safeDetail };
    case "semesterRequest": return { title: "New semester access request", body: safeDetail };
    case "questionFlagged": return { title: "Statistically suspicious questions", body: `${safeDetail} new question(s) need review (very low correct rate)` };
  }
}

export interface AdminPushNotifyInput {
  /** The cohort the event belongs to; null = instance-wide. A scoped
   *  admin matches only their own cohort (or, for a subject event, a
   *  cohort the subject belongs to). */
  cohortId?: string | null;
  /** The semester the event belongs to, when it names one (a semester
   *  request). A semester-bound admin matches only their semester. */
  semesterId?: string | null;
  /** The account the event is about (registration/login), so a batch
   *  admin of any cohort that account belongs to is in scope. */
  subjectUserId?: string | null;
  /** The actor: nobody is notified about their own act. */
  excludeUserId?: string | null;
  detail: string;
  navigate: string;
  fetchFn?: typeof fetch;
}

/** Recipients are staff-sized; the cap only bounds a pathological
 *  grant table, it is not a paging cursor. */
const MAX_ADMIN_SUBSCRIPTIONS = 100;

/**
 * Send one admin event to every subscribed device whose owner is in
 * the audience, in scope, and left the toggle on. Best-effort: any
 * failure answers zero rather than throwing into the caller's act.
 */
export async function notifyAdmins(
  env: PushEnv,
  kind: AdminPushEvent,
  input: AdminPushNotifyInput,
): Promise<{ sent: number; gone: number; failed: number }> {
  const counts = { sent: 0, gone: 0, failed: 0 };
  if (!pushConfigured(env)) return counts;
  try {
    await ensureAdminPushSchema(env.DB);
    const column = COLUMN[kind];
    const fallback = ADMIN_PUSH_DEFAULTS[kind] ? 1 : 0;
    const ticketEvent = kind === "ticketCreated" || kind === "ticketReply";
    // Question flags are content work: a content_admin of the scope is
    // in the audience alongside batch_admin. Every other scoped event
    // is a people queue content_admin does not hold.
    const scopedRoles = kind === "questionFlagged"
      ? "('batch_admin', 'content_admin')"
      : "('batch_admin')";
    const globalRoles = kind === "questionFlagged"
      ? "('instance_admin', 'batch_admin', 'content_admin')"
      : "('instance_admin', 'batch_admin')";
    // A batch-wide flag (no semester) is every semester admin's to fix;
    // a people event with no semester stays whole-batch tier only. The
    // subject's own semester membership also matches a semester-bound
    // grant of their cohort, in both scoped branches below.
    const semesterBinds = kind === "questionFlagged"
      ? [input.semesterId ?? null, input.semesterId ?? null]
      : [input.semesterId ?? null];
    const semesterClause = kind === "questionFlagged"
      ? "(g.semester_id IS NULL OR ? IS NULL OR g.semester_id = ?"
      : "(g.semester_id IS NULL OR g.semester_id = ?";
    // The audience is built staff-first, then joined to subscriptions
    // by user. The previous shape drove from push_subscriptions and
    // tested the audience per row, so every event — including every
    // credential sign-in, whose toggle defaults off — scanned every
    // student's subscription (plus a users and two preference probes
    // each) until 100 staff devices matched: at 5,000 subscribed
    // students that is >10,000 rows read per login to usually send
    // nothing. Each UNION branch here is index-bound (the partial
    // legacy-admin index from migration 0075, staff_grants_cohort for
    // cohort-less and event-cohort grants, the subject's live
    // memberships for subject-cohort grants), and CROSS JOIN keeps
    // the planner from flipping back to a subscription scan to
    // satisfy ORDER BY s.id; the sort then runs over staff devices
    // only. Global: the legacy admin role or a cohort-less grant of a
    // managing tier. Scoped: a grant on the event's cohort, or on a
    // cohort the subject account belongs to through a live membership.
    // A semester request is the exception: it is a queue item for
    // exactly the slice being requested INTO, so the subject's
    // current memberships must not widen it — the semester admin of
    // where the student sits today (or of another batch they belong
    // to) cannot open that request, and the push names the student.
    const exactSlice = kind === "semesterRequest";
    const audience = ticketEvent
      ? `SELECT id FROM users WHERE role = 'admin'
         UNION SELECT user_id FROM staff_grants
           WHERE revoked_at IS NULL AND cohort_id IS NULL AND role = 'instance_admin'`
      : exactSlice
        ? `SELECT id FROM users WHERE role = 'admin'
         UNION SELECT user_id FROM staff_grants
           WHERE revoked_at IS NULL AND cohort_id IS NULL AND role IN ${globalRoles}
         UNION SELECT g.user_id FROM staff_grants g
           WHERE g.revoked_at IS NULL AND g.role IN ${scopedRoles} AND g.cohort_id = ?
             AND (g.semester_id IS NULL OR g.semester_id = ?)`
        : `SELECT id FROM users WHERE role = 'admin'
         UNION SELECT user_id FROM staff_grants
           WHERE revoked_at IS NULL AND cohort_id IS NULL AND role IN ${globalRoles}
         UNION SELECT g.user_id FROM staff_grants g
           WHERE g.revoked_at IS NULL AND g.role IN ${scopedRoles} AND g.cohort_id = ?
             AND ${semesterClause}
               OR (? IS NOT NULL AND EXISTS (SELECT 1 FROM user_cohorts uc
                     WHERE uc.user_id = ? AND uc.cohort_id = g.cohort_id AND uc.left_at IS NULL
                       AND uc.semester_id = g.semester_id)))
         UNION SELECT g.user_id FROM user_cohorts uc
           JOIN staff_grants g ON g.cohort_id = uc.cohort_id
           WHERE uc.user_id = ? AND uc.left_at IS NULL
             AND g.revoked_at IS NULL AND g.role IN ${scopedRoles}
             AND ${semesterClause} OR uc.semester_id = g.semester_id)`;
    const binds: unknown[] = ticketEvent
      ? [input.excludeUserId ?? ""]
      : exactSlice
        ? [input.cohortId ?? null, input.semesterId ?? null, input.excludeUserId ?? ""]
        : [
          input.cohortId ?? null, ...semesterBinds,
          input.subjectUserId ?? null, input.subjectUserId ?? null,
          input.subjectUserId ?? null, ...semesterBinds,
          input.excludeUserId ?? "",
        ];
    const readRecipients = (audienceSql: string, audienceBinds: unknown[]) => env.DB.prepare(
      `WITH audience(user_id) AS MATERIALIZED (${audienceSql})
       SELECT s.id, s.user_id, s.endpoint, s.p256dh, s.auth, pp.language
         FROM audience a
         CROSS JOIN users u ON u.id = a.user_id
         CROSS JOIN push_subscriptions s ON s.user_id = a.user_id
         LEFT JOIN admin_push_preferences ap ON ap.user_id = a.user_id
         LEFT JOIN push_preferences pp ON pp.user_id = a.user_id
        WHERE a.user_id <> ?
          AND COALESCE(ap.${column}, ${fallback}) = 1
        ORDER BY s.id LIMIT ${MAX_ADMIN_SUBSCRIPTIONS}`,
    ).bind(...audienceBinds).all<PushSubscriptionRow & { language: string | null }>();
    // Pre-0073 database: no semester column, so every grant reads as
    // whole-batch — the audience this code had before the tier existed.
    const rows = await readRecipients(audience, binds).catch((error) => {
      if (ticketEvent || !/no such column/i.test(String(error))) throw error;
      const legacyAudience = exactSlice
        ? `SELECT id FROM users WHERE role = 'admin'
         UNION SELECT user_id FROM staff_grants
           WHERE revoked_at IS NULL AND cohort_id IS NULL AND role IN ${globalRoles}
         UNION SELECT user_id FROM staff_grants
           WHERE revoked_at IS NULL AND role IN ${scopedRoles} AND cohort_id = ?`
        : `SELECT id FROM users WHERE role = 'admin'
         UNION SELECT user_id FROM staff_grants
           WHERE revoked_at IS NULL AND cohort_id IS NULL AND role IN ${globalRoles}
         UNION SELECT user_id FROM staff_grants
           WHERE revoked_at IS NULL AND role IN ${scopedRoles} AND cohort_id = ?
         UNION SELECT g.user_id FROM user_cohorts uc
           JOIN staff_grants g ON g.cohort_id = uc.cohort_id
           WHERE uc.user_id = ? AND uc.left_at IS NULL
             AND g.revoked_at IS NULL AND g.role IN ${scopedRoles}`;
      return readRecipients(legacyAudience, exactSlice
        ? [input.cohortId ?? null, input.excludeUserId ?? ""]
        : [input.cohortId ?? null, input.subjectUserId ?? null, input.excludeUserId ?? ""]);
    });
    const recipients = rows.results ?? [];
    if (!recipients.length) return counts;

    if ((kind === "userLogin" || kind === "userRegistered") && input.subjectUserId) {
      // One login alert per account per UTC day, claimed atomically:
      // the tombstone row is already-sent so the student cron never
      // picks it up, and its 30-day cleanup removes it like any sent
      // row. Claimed only once a recipient exists, so enabling the
      // toggle mid-day still catches the next sign-in. A registration
      // claims the same row: the first sign-in is part of joining,
      // and the registration alert already said so.
      const day = new Date(now()).toISOString().slice(0, 10);
      const claim = await env.DB.prepare(
        "INSERT OR IGNORE INTO push_events (event_key, kind, title, body, navigate, cohort_id, created_at, sent_at) VALUES (?, 'admin_login_dedupe', '', '', '/', ?, ?, ?)",
      ).bind(`admin-login:${input.subjectUserId}:${day}`, input.cohortId ?? null, now(), now()).run();
      if (kind === "userLogin" && Number((claim as any).meta?.changes ?? 0) === 0) return counts;
    }

    for (const sub of recipients) {
      const copy = adminPushCopy(sub.language, kind, input.detail);
      const result = await sendPush(
        env,
        sub,
        { title: copy.title, body: copy.body, navigate: input.navigate },
        input.fetchFn,
      );
      counts[result === "retry" ? "failed" : result] += 1;
      if (result === "gone") {
        await env.DB.prepare("DELETE FROM push_subscriptions WHERE id = ?").bind(sub.id).run().catch(() => {});
      }
    }
  } catch {
    // Best-effort by design: the ticket/registration/request that
    // caused the event has already landed and must not fail for this.
  }
  return counts;
}
