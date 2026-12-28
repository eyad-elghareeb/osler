/**
 * Choosing a batch at account creation, and an admin changing it later.
 *
 * The roadmap shape: a new student picks their own batch (and semester)
 * on the register form instead of silently landing in `default` for an
 * admin to fix; an invite still decides when one is supplied, because
 * the code is the enrolment instruction; and the admin checklist stays
 * the way a batch is changed on request, moving the active session and
 * the semester pointers with it while progress stays keyed to the
 * cohort it was earned in.
 *
 * Real fetch handler, local D1, every core migration from zero — the
 * same harness as semester-isolation-e2e.test.ts.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { env as testEnv } from "cloudflare:test";
import worker from "../index";
import { resetCacheFlags } from "../caching";
import { invalidateWorkerPlan } from "../worker-plan";
import { planSignupChoice } from "../cohort-admin";

const CORE_MIGRATIONS = import.meta.glob("../../migrations/*.sql", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const JWT_SECRET = "signup-cohort-test-secret";
const ORIGIN = "https://osler.example.com";
const CONFIG = JSON.stringify({
  site: { name: "Osler Local" },
  worker: { access: { mode: "open" }, cohorts: { default: "default", hosts: {} }, origins: [ORIGIN] },
});

const enc = new TextEncoder();
function b64url(bytes: Uint8Array): string {
  let str = "";
  for (let i = 0; i < bytes.length; i += 0x8000) str += String.fromCharCode.apply(null, [...bytes.subarray(i, i + 0x8000)]);
  return btoa(str).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
const sha256b64 = async (v: string) => b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(v))));
const hmacb64 = async (v: string, secret: string) =>
  b64url(new Uint8Array(await crypto.subtle.sign("HMAC", await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]), enc.encode(v))));

const suffix = crypto.randomUUID().slice(0, 8);
const ADMIN_ID = `u-admin-${suffix}`;
const tokens: Record<string, string> = {};
const ids: Record<string, string> = {};

const ctx = {
  waitUntil: (p: Promise<unknown>) => void Promise.resolve(p).catch(() => undefined),
  passThroughOnException: () => {},
} as any;

function env() {
  return {
    ...testEnv,
    JWT_SECRET,
    ALLOWED_ORIGIN: ORIGIN,
    WORKER_URL: ORIGIN,
    GOOGLE_CLIENT_ID: "google-client",
    GOOGLE_CLIENT_SECRET: "google-secret",
  } as any;
}

let ipCounter = 0;
async function call(who: string | null, method: string, path: string, body?: unknown) {
  // A fresh address per call: registration is metered per IP, and this
  // file registers a classroom's worth of refused and accepted picks.
  const headers: Record<string, string> = { origin: ORIGIN, "cf-connecting-ip": `203.0.113.${++ipCounter}` };
  if (who) headers.authorization = `Bearer ${tokens[who]}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await worker.fetch(
    new Request(`${ORIGIN}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" }),
    env(),
    ctx,
  );
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* redirects are not JSON */ }
  return { status: res.status, text, json, location: res.headers.get("location") };
}

function splitStatements(sql: string): string[] {
  const out: string[] = [];
  let current = "";
  let inString = false;
  let triggerDepth = 0;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1] ?? "";
    if (!inString && ch === "-" && next === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      current += "\n";
      continue;
    }
    if (ch === "'") {
      if (inString && next === "'") { current += "''"; i++; continue; }
      inString = !inString;
      current += ch;
      continue;
    }
    if (!inString && /[A-Za-z_]/.test(ch)) {
      let word = "";
      while (i < sql.length && /[A-Za-z0-9_]/.test(sql[i])) word += sql[i++];
      i--;
      const upper = word.toUpperCase();
      if (upper === "BEGIN") triggerDepth++;
      if (upper === "END" && triggerDepth > 0) triggerDepth--;
      current += word;
      continue;
    }
    current += ch;
    if (!inString && ch === ";" && triggerDepth === 0) {
      const statement = current.trim();
      if (statement && statement !== ";") out.push(statement);
      current = "";
    }
  }
  const tail = current.trim();
  if (tail) out.push(tail);
  return out;
}

async function row(sql: string, ...binds: unknown[]) {
  return testEnv.DB.prepare(sql).bind(...(binds as any[])).first<any>();
}

beforeAll(async () => {
  for (const name of Object.keys(CORE_MIGRATIONS).sort()) {
    for (const statement of splitStatements(CORE_MIGRATIONS[name])) await testEnv.DB.prepare(statement).run();
  }
  await testEnv.CONTENT.put("_osler.config.json", CONFIG);

  const t = Date.now();
  await testEnv.DB.prepare(
    "INSERT INTO users (id, username, email, display_name, password_hash, password_salt, role, cohort_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
  ).bind(ADMIN_ID, ADMIN_ID, `${ADMIN_ID}@example.invalid`, ADMIN_ID, "h", "s", "admin", "default", t, t).run();
  await testEnv.DB.prepare(
    "INSERT OR IGNORE INTO cohorts (id, label, kind, listed, guest_open, created_at, updated_at) VALUES ('default', 'Default', 'batch', 1, 1, ?, ?)",
  ).bind(t, t).run();
  await testEnv.DB.prepare(
    "INSERT INTO user_cohorts (user_id, cohort_id, role, is_primary, source, joined_at) VALUES (?, 'default', 'student', 1, 'manual', ?)",
  ).bind(ADMIN_ID, t).run();
  await testEnv.DB.prepare(
    "INSERT INTO staff_grants (id, user_id, cohort_id, role, granted_at) VALUES (?, ?, NULL, 'instance_admin', ?)",
  ).bind(`grant-${ADMIN_ID}`, ADMIN_ID, t).run();
  const sid = `s-${ADMIN_ID}`;
  const payload = b64url(enc.encode(JSON.stringify({ sub: ADMIN_ID, sid, role: "admin", exp: Math.floor((t + 7 * 86400_000) / 1000) })));
  tokens.admin = `${payload}.${await hmacb64(payload, JWT_SECRET)}`;
  await testEnv.DB.prepare("INSERT INTO sessions (id, user_id, active_cohort_id, token_hash, expires_at, created_at) VALUES (?,?,?,?,?,?)")
    .bind(sid, ADMIN_ID, "default", await sha256b64(tokens.admin), t + 7 * 86400_000, t)
    .run();

  resetCacheFlags();
  invalidateWorkerPlan();

  // The registry, through the admin API: two real batches, a group, an
  // archived batch and an unlisted one. `default` is unlisted so the
  // signup picker names exactly the two batches a student can be in.
  const cohorts: Array<Record<string, unknown>> = [
    { id: "batch-61", label: "Batch 61", sortOrder: 61 },
    { id: "batch-62", label: "Batch 62", sortOrder: 62, guestOpen: false },
    { id: "mrcp", label: "MRCP", kind: "group" },
    { id: "batch-old", label: "Batch Old" },
    { id: "batch-hidden", label: "Batch Hidden", listed: false },
  ];
  for (const body of cohorts) {
    const res = await call("admin", "POST", "/v1/admin/cohorts", body);
    expect(res.status, res.text).toBe(201);
  }
  const archive = await call("admin", "PATCH", "/v1/admin/cohorts/batch-old", { status: "archived" });
  expect(archive.status, archive.text).toBe(200);
  const unlist = await call("admin", "PATCH", "/v1/admin/cohorts/default", { listed: false });
  expect(unlist.status, unlist.text).toBe(200);

  const semesters: Array<[string, Record<string, unknown>]> = [
    ["batch-61", { id: "b61-s9", slug: "s9", label: "Semester 9" }],
    ["batch-61", { id: "b61-s10", slug: "s10", label: "Semester 10", listed: false }],
    ["batch-62", { id: "b62-s7", slug: "s7", label: "Semester 7" }],
  ];
  for (const [cohortId, body] of semesters) {
    const res = await call("admin", "POST", `/v1/admin/cohorts/${cohortId}/semesters`, body);
    expect(res.status, res.text).toBe(201);
  }
  // Every core migration from zero plus the registry through the admin
  // API is more than the default hook budget on a loaded machine.
}, 180_000);

describe("the signup choice plan", () => {
  const available = [
    { id: "batch-61", semesters: [{ id: "b61-s9" }] },
    { id: "batch-62", semesters: [{ id: "b62-s7" }] },
  ];
  it("needs no choice when no batch is on offer, and lands in default", () => {
    expect(planSignupChoice({ available: [], cohortId: undefined, semesterId: undefined }))
      .toEqual({ ok: true, cohortId: "default", semesterId: null });
  });
  it("takes the only batch on offer when the form named none", () => {
    expect(planSignupChoice({ available: [available[0]], cohortId: undefined, semesterId: undefined }))
      .toEqual({ ok: true, cohortId: "batch-61", semesterId: null });
  });
  it("refuses to guess between several batches", () => {
    const plan = planSignupChoice({ available, cohortId: undefined, semesterId: undefined });
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.code).toBe("cohort_required");
  });
  it("refuses a batch that is not on offer and a semester of another batch", () => {
    expect(planSignupChoice({ available, cohortId: "mrcp", semesterId: undefined }).ok).toBe(false);
    const wrong = planSignupChoice({ available, cohortId: "batch-61", semesterId: "b62-s7" });
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) expect(wrong.code).toBe("semester_invalid");
  });
  it("refuses present-but-malformed names instead of reading them as absent", () => {
    expect(planSignupChoice({ available, cohortId: 61, semesterId: undefined }).ok).toBe(false);
    expect(planSignupChoice({ available, cohortId: "batch-61", semesterId: {} }).ok).toBe(false);
  });
});

describe("signup cohort picker", () => {
  it("lists only active listed batches and their listed semesters", async () => {
    const res = await call(null, "GET", "/v1/auth/signup-cohorts");
    expect(res.status, res.text).toBe(200);
    // batch-62 is guest-closed and still listed: creating an account is
    // not walking in as a guest.
    expect(res.json.cohorts).toEqual([
      { id: "batch-61", label: "Batch 61", semesters: [{ id: "b61-s9", slug: "s9", label: "Semester 9" }] },
      { id: "batch-62", label: "Batch 62", semesters: [{ id: "b62-s7", slug: "s7", label: "Semester 7" }] },
    ]);
  });

  it("refuses registration with no choice between several batches", async () => {
    const username = `nochoice-${suffix}`;
    const res = await call(null, "POST", "/v1/auth/register", { username, password: "Passw0rd!" });
    expect(res.status, res.text).toBe(400);
    expect(res.json.code).toBe("cohort_required");
    expect(await row("SELECT id FROM users WHERE username = ?", username)).toBeNull();
  });

  it("refuses a group, archived, unlisted or unknown batch", async () => {
    for (const cohortId of ["mrcp", "batch-old", "batch-hidden", "shared", "batch-99"]) {
      const username = `bad-${cohortId}-${suffix}`;
      const res = await call(null, "POST", "/v1/auth/register", { username, password: "Passw0rd!", cohortId });
      expect(res.status, `${cohortId}: ${res.text}`).toBe(400);
      expect(res.json.code).toBe("cohort_invalid");
      expect(await row("SELECT id FROM users WHERE username = ?", username)).toBeNull();
    }
  });

  it("refuses a semester of another batch or an unlisted semester", async () => {
    for (const semesterId of ["b62-s7", "b61-s10"]) {
      const res = await call(null, "POST", "/v1/auth/register", {
        username: `badsem-${semesterId}-${suffix}`, password: "Passw0rd!", cohortId: "batch-61", semesterId,
      });
      expect(res.status, res.text).toBe(400);
      expect(res.json.code).toBe("semester_invalid");
    }
  });

  it("enrols the chosen batch and semester, session standing in it", async () => {
    const username = `student61-${suffix}`;
    const res = await call(null, "POST", "/v1/auth/register", {
      username, password: "Passw0rd!", cohortId: "batch-61", semesterId: "b61-s9",
    });
    expect(res.status, res.text).toBe(201);
    tokens.student = res.json.token;
    ids.student = res.json.user.id;

    const user = await row("SELECT cohort_id, semester_id FROM users WHERE id = ?", ids.student);
    expect(user).toMatchObject({ cohort_id: "batch-61", semester_id: "b61-s9" });
    const membership = await row(
      "SELECT cohort_id, is_primary, source, semester_id, left_at FROM user_cohorts WHERE user_id = ?", ids.student,
    );
    expect(membership).toMatchObject({ cohort_id: "batch-61", is_primary: 1, source: "self", semester_id: "b61-s9", left_at: null });
    expect(await row("SELECT semester_id FROM user_semesters WHERE user_id = ?", ids.student))
      .toMatchObject({ semester_id: "b61-s9" });
    const session = await row(
      "SELECT active_cohort_id FROM sessions WHERE user_id = ? AND revoked_at IS NULL", ids.student,
    );
    expect(session.active_cohort_id).toBe("batch-61");

    const me = await call("student", "GET", "/v1/me/cohorts");
    expect(me.status, me.text).toBe(200);
    expect(me.json.activeCohortId).toBe("batch-61");
    expect(me.json.homeCohortId).toBe("batch-61");
    expect(me.json.homeSemesterId).toBe("b61-s9");
    expect(me.json.activeSemesterId).toBe("b61-s9");
  });

  it("lets an invite decide, and refuses a conflicting pick without spending it", async () => {
    const invite = await call("admin", "POST", "/v1/admin/invites", { cohortId: "batch-62", semesterId: "b62-s7" });
    expect(invite.status, invite.text).toBe(201);
    const code = invite.json.code;

    const conflict = await call(null, "POST", "/v1/auth/register", {
      username: `conflict-${suffix}`, password: "Passw0rd!", inviteCode: code, cohortId: "batch-61",
    });
    expect(conflict.status, conflict.text).toBe(400);
    expect(conflict.json.code).toBe("cohort_conflict");
    const uses = await row("SELECT uses FROM invites ORDER BY created_at DESC LIMIT 1");
    expect(Number(uses.uses)).toBe(0);

    const res = await call(null, "POST", "/v1/auth/register", {
      username: `invited62-${suffix}`, password: "Passw0rd!", inviteCode: code,
    });
    expect(res.status, res.text).toBe(201);
    const user = await row("SELECT cohort_id, semester_id FROM users WHERE id = ?", res.json.user.id);
    expect(user).toMatchObject({ cohort_id: "batch-62", semester_id: "b62-s7" });
  });

  it("parks the pick on the Google state and refuses a bad one before the round trip", async () => {
    const ok = await call(null, "GET",
      `/v1/auth/google/start?returnTo=${encodeURIComponent(`${ORIGIN}/login`)}&cohort=batch-61&semester=b61-s9`);
    expect(ok.status, ok.text).toBe(302);
    expect(ok.location).toContain("accounts.google.com");
    const parked = await row(
      "SELECT signup_cohort_id, signup_semester_id FROM oauth_states ORDER BY created_at DESC LIMIT 1",
    );
    expect(parked).toMatchObject({ signup_cohort_id: "batch-61", signup_semester_id: "b61-s9" });

    const bad = await call(null, "GET",
      `/v1/auth/google/start?returnTo=${encodeURIComponent(`${ORIGIN}/login`)}&cohort=mrcp`);
    expect(bad.status, bad.text).toBe(302);
    expect(bad.location).toContain("cloudAuthError=cohort");
  });
});

describe("admin changes the batch later", () => {
  it("replacing the batch moves the session and pointers; progress stays behind", async () => {
    // Progress earned in batch-61, and a session switched into its semester.
    const t = Date.now();
    await testEnv.DB.prepare(
      "INSERT INTO pack_scores (user_id, cohort_id, semester_id, pack_uid, attempts, best_percent, last_percent, last_at) VALUES (?, 'batch-61', 'b61-s9', 'pack-1', 1, 80, 80, ?)",
    ).bind(ids.student, t).run();
    await testEnv.DB.prepare("UPDATE sessions SET active_semester_id = 'b61-s9' WHERE user_id = ?").bind(ids.student).run();

    const res = await call("admin", "PUT", `/v1/admin/users/${ids.student}/cohorts`, {
      cohortIds: ["batch-62"], primaryId: "batch-62",
    });
    expect(res.status, res.text).toBe(200);
    expect(res.json.cohortId).toBe("batch-62");

    const user = await row("SELECT cohort_id, semester_id FROM users WHERE id = ?", ids.student);
    expect(user.cohort_id).toBe("batch-62");
    expect(user.semester_id).toBeNull();
    const session = await row(
      "SELECT active_cohort_id, active_semester_id FROM sessions WHERE user_id = ? AND revoked_at IS NULL", ids.student,
    );
    expect(session).toMatchObject({ active_cohort_id: "batch-62", active_semester_id: null });
    const left = await row(
      "SELECT left_at, is_primary FROM user_cohorts WHERE user_id = ? AND cohort_id = 'batch-61'", ids.student,
    );
    expect(left.left_at).not.toBeNull();
    expect(Number(left.is_primary)).toBe(0);

    const me = await call("student", "GET", "/v1/me/cohorts");
    expect(me.json.activeCohortId).toBe("batch-62");
    expect(me.json.homeCohortId).toBe("batch-62");
    expect(me.json.homeSemesterId).toBeNull();

    // The score is history in the old cohort, not carried into the new one.
    expect(await row("SELECT attempts FROM pack_scores WHERE user_id = ? AND cohort_id = 'batch-61'", ids.student))
      .toMatchObject({ attempts: 1 });
    expect(await row("SELECT attempts FROM pack_scores WHERE user_id = ? AND cohort_id = 'batch-62'", ids.student))
      .toBeNull();
  });

  it("moving only the primary repoints the home semester and leaves the session put", async () => {
    const back = await call("admin", "PUT", `/v1/admin/users/${ids.student}/cohorts`, {
      cohortIds: ["batch-62", "batch-61"], primaryId: "batch-61",
    });
    expect(back.status, back.text).toBe(200);
    // batch-61's membership kept its semester, so home reads it again…
    let user = await row("SELECT cohort_id, semester_id FROM users WHERE id = ?", ids.student);
    expect(user).toMatchObject({ cohort_id: "batch-61", semester_id: "b61-s9" });
    // …while the live session stays in batch-62, where the student is.
    let session = await row(
      "SELECT active_cohort_id FROM sessions WHERE user_id = ? AND revoked_at IS NULL", ids.student,
    );
    expect(session.active_cohort_id).toBe("batch-62");

    const again = await call("admin", "PUT", `/v1/admin/users/${ids.student}/cohorts`, {
      cohortIds: ["batch-62", "batch-61"], primaryId: "batch-62",
    });
    expect(again.status, again.text).toBe(200);
    user = await row("SELECT cohort_id, semester_id FROM users WHERE id = ?", ids.student);
    expect(user.cohort_id).toBe("batch-62");
    // The home semester pointer must not keep naming batch-61's semester.
    expect(user.semester_id).toBeNull();
    session = await row(
      "SELECT active_cohort_id FROM sessions WHERE user_id = ? AND revoked_at IS NULL", ids.student,
    );
    expect(session.active_cohort_id).toBe("batch-62");
    const me = await call("student", "GET", "/v1/me/cohorts");
    expect(me.json.homeCohortId).toBe("batch-62");
    expect(me.json.homeSemesterId).toBeNull();
  });
});
