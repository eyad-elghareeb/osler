/**
 * Semester 9 / semester 10 isolation, end to end, on the TEST data model.
 *
 * The trial instance's shape (read back from its D1, 2026-12-24) is one
 * batch with two semesters — `test-batch-61` holding `test61-s9` and
 * `test61-s10` — plus a second batch. This file rebuilds that shape the
 * way an operator now can, through the real routes only (no SQL seeding
 * of cohorts, semesters or invites: that was the simulation finding),
 * and then proves the two semesters cannot see each other:
 *
 * 1. Admin creates the batch and both semesters via /v1/admin/cohorts.
 * 2. Invites carry batch+semester; open registration refuses a bad code
 *    instead of silently landing in the default batch, and a good code
 *    enrols into its semester.
 * 3. Content published under /c/<batch>/s/<semester> serves that
 *    semester's body at the shared path and refuses the other semester
 *    naming it.
 * 4. D1 banks narrowed to a semester list/read/answer only there, while
 *    a batch-wide bank stays open to both (migration 0052).
 * 5. The public guest picker lists both semesters.
 *
 * Real fetch handler, local D1/R2, every migration from zero — the same
 * harness as cohort-qid-local-e2e.test.ts, one level down the tree.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { env as testEnv } from "cloudflare:test";
import worker from "../index";
import { resetCacheFlags } from "../caching";
import { invalidateWorkerPlan } from "../worker-plan";

const CORE_MIGRATIONS = import.meta.glob("../../migrations/*.sql", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;
const EXAMS_MIGRATIONS = import.meta.glob("../../migrations-exams/*.sql", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const JWT_SECRET = "<redacted>";
const ORIGIN = "https://osler.example.com";
const CONFIG = JSON.stringify({
  site: { name: "Osler Local" },
  worker: { access: { mode: "open" }, cohorts: { default: "default", hosts: {} }, origins: [ORIGIN] },
});
const BATCH = "test-batch-61";
const S9 = "test61-s9";
const S10 = "test61-s10";

const enc = new TextEncoder();
function b64url(bytes: Uint8Array): string {
  let str = "";
  for (let i = 0; i < bytes.length; i += 0x8000) str += String.fromCharCode.apply(null, [...bytes.subarray(i, i + 0x8000)]);
  return btoa(str).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
const sha256b64 = async (v: string) => b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(v))));
const hmacb64 = async (v: string, secret: string) =>
  b64url(
    new Uint8Array(
      await crypto.subtle.sign(
        "HMAC",
        await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]),
        enc.encode(v),
      ),
    ),
  );

const suffix = crypto.randomUUID().slice(0, 8);
const ADMIN_ID = `u-admin-${suffix}`;
const tokens: Record<string, string> = {};
const banks: Record<string, string> = {};

const waitUntilPromises: Promise<unknown>[] = [];
const ctx = {
  waitUntil: (p: Promise<unknown>) => void waitUntilPromises.push(Promise.resolve(p).catch(() => undefined)),
  passThroughOnException: () => {},
} as any;

function env() {
  return { ...testEnv, JWT_SECRET, ALLOWED_ORIGIN: ORIGIN, WORKER_URL: ORIGIN } as any;
}

async function call(who: string | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { origin: ORIGIN, "cf-connecting-ip": "203.0.113.9" };
  if (who) headers.authorization = `Bearer ${tokens[who]}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await worker.fetch(
    new Request(`${ORIGIN}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
    env(),
    ctx,
  );
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* refusals need not be JSON */
  }
  return { status: res.status, text, json };
}

/** Split a migration file into statements (see cohort-qid-local-e2e). */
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
      if (inString && next === "'") {
        current += "''";
        i++;
        continue;
      }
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

async function applyMigrations(db: any, files: Record<string, string>): Promise<string[]> {
  const names = Object.keys(files).sort();
  for (const name of names) {
    for (const statement of splitStatements(files[name])) await db.prepare(statement).run();
  }
  return names.map((n) => n.split("/").pop()!);
}

function packBody(marker: string) {
  return JSON.stringify({
    title: `ENT ${marker}`,
    questions: [{ id: "q-ent-1", question: `Which marker is this? ${marker}`, options: ["A", "B"], correct: 0, explanation: marker }],
  });
}

beforeAll(async () => {
  const core = await applyMigrations(testEnv.DB, CORE_MIGRATIONS);
  await applyMigrations(testEnv.EXAMS_DB, EXAMS_MIGRATIONS);
  expect(core).toContain("0051_invite_semester_and_cohort_repair.sql");
  expect(core).toContain("0052_question_banks_semester.sql");
  await testEnv.CONTENT.put("_osler.config.json", CONFIG);

  // The one seeded row: an instance admin. Everything cohort-shaped below
  // is created through the admin API, which is the point.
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

  // 1. The batch and its semesters, through the admin API.
  const batch = await call("admin", "POST", "/v1/admin/cohorts", { id: BATCH, label: "TEST Batch 61" });
  expect(batch.status, batch.text).toBe(201);
  for (const [id, slug, label] of [[S9, "s9", "TEST Semester 9"], [S10, "s10", "TEST Semester 10"]] as const) {
    const sem = await call("admin", "POST", `/v1/admin/cohorts/${BATCH}/semesters`, { id, slug, label });
    expect(sem.status, sem.text).toBe(201);
    expect(sem.json.semester).toMatchObject({ id, slug, cohortId: BATCH });
  }

  // 2. Invites into each semester, then open registration with them.
  for (const [who, semesterId] of [["s9", S9], ["s10", S10]] as const) {
    const invite = await call("admin", "POST", "/v1/admin/invites", { cohortId: BATCH, semesterId });
    expect(invite.status, invite.text).toBe(201);
    const registered = await call(null, "POST", "/v1/auth/register", {
      username: `student-${who}-${suffix}`,
      password: "correct horse battery",
      inviteCode: invite.json.code,
    });
    expect(registered.status, registered.text).toBe(201);
    tokens[who] = registered.json.token;
    expect(tokens[who], "registration issues a session").toBeTruthy();
  }

  // 3. One pack per semester at the same logical path.
  for (const [semesterId, marker] of [[S9, "MARKER-S9"], [S10, "MARKER-S10"]] as const) {
    const prefix = `/c/${BATCH}/s/${semesterId}`;
    const created = await call("admin", "POST", `${prefix}/v1/admin/content`, {
      contentType: "quiz",
      title: `ENT ${marker}`,
      targetPath: "ent",
      content: packBody(marker),
    });
    expect(created.status, created.text).toBe(201);
    const published = await call("admin", "POST", `${prefix}/v1/admin/content/${created.json.id}/publish`, { targetPath: "ent" });
    expect(published.status, published.text).toBe(200);
  }

  // 4. One bank per semester (same slug), plus a batch-wide bank.
  for (const [key, slug, tableName, semesterId] of [
    ["s9", "ent", "bank_ent_s9", S9],
    ["s10", "ent", "bank_ent_s10", S10],
    ["wide", "shared-bank", "bank_wide", null],
  ] as const) {
    const created = await call("admin", "POST", `/v1/admin/question-banks?cohort=${BATCH}`, {
      slug,
      name: `Bank ${key}`,
      tableName,
      semesterId,
    });
    expect(created.status, created.text).toBe(201);
    banks[key] = created.json.bank.id;
    const opened = await call("admin", "PATCH", `/v1/admin/question-banks/${banks[key]}?cohort=${BATCH}`, { status: "open" });
    expect(opened.status, opened.text).toBe(200);
    await testEnv.DB.prepare(
      `INSERT INTO ${tableName} (id, stem, options, correct, status, created_at, updated_at) VALUES ('q1', ?, '["a","b"]', '[0]', 'published', ?, ?)`,
    ).bind(`Stem ${key}`, t, t).run();
  }
  await Promise.all(waitUntilPromises);
}, 120_000);

describe("semester 9 / 10 isolation on the TEST data model", () => {
  it("enrolled each invite holder into its batch and semester", async () => {
    const rows = await testEnv.DB.prepare(
      "SELECT cohort_id, semester_id FROM users WHERE username LIKE ? ORDER BY semester_id",
    ).bind(`student-%-${suffix}`).all();
    expect(rows.results).toEqual([
      { cohort_id: BATCH, semester_id: S10 },
      { cohort_id: BATCH, semester_id: S9 },
    ]);
  });

  it("refuses a bad invite code at open registration instead of defaulting", async () => {
    const res = await call(null, "POST", "/v1/auth/register", {
      username: `student-bad-${suffix}`,
      password: "correct horse battery",
      inviteCode: "OSLER-NOT-A-REAL-CODE",
    });
    expect(res.status, res.text).toBe(403);
    expect(res.json?.code).toBe("invite_required");
    const row = await testEnv.DB.prepare("SELECT id FROM users WHERE username = ?").bind(`student-bad-${suffix}`).first();
    expect(row).toBeNull();
  });

  it("serves each semester its own pack body at the shared path", async () => {
    const path = "/v1/content/qbank/ent/questions.json";
    const s9 = await call("s9", "GET", path);
    expect(s9.status, s9.text).toBe(200);
    expect(s9.text).toContain("MARKER-S9");
    expect(s9.text).not.toContain("MARKER-S10");
    const s10 = await call("s10", "GET", path);
    expect(s10.status, s10.text).toBe(200);
    expect(s10.text).toContain("MARKER-S10");
    expect(s10.text).not.toContain("MARKER-S9");
  });

  it("refuses naming the other semester in the path", async () => {
    const res = await call("s9", "GET", `/c/${BATCH}/s/${S10}/v1/content/qbank/ent/questions.json`);
    expect(res.status, res.text).toBe(403);
    expect(res.text).not.toContain("MARKER-S10");
  });

  it("lists each semester's bank plus the batch-wide one, and no other", async () => {
    const s9 = await call("s9", "GET", "/v1/question-banks");
    expect(s9.status, s9.text).toBe(200);
    expect(s9.json.banks.map((b: any) => b.name).sort()).toEqual(["Bank s9", "Bank wide"]);
    const s10 = await call("s10", "GET", "/v1/question-banks");
    expect(s10.json.banks.map((b: any) => b.name).sort()).toEqual(["Bank s10", "Bank wide"]);
  });

  it("a semester bank is not readable or answerable from the other semester", async () => {
    const read = await call("s9", "GET", `/v1/question-banks/${banks.s10}/questions`);
    expect(read.status, read.text).toBe(404);
    const answer = await call("s9", "POST", `/v1/question-banks/${banks.s10}/answer`, { questionId: "q1", chosen: [0] });
    expect(answer.status, answer.text).toBe(404);
    const own = await call("s9", "POST", `/v1/question-banks/${banks.s9}/answer`, { questionId: "q1", chosen: [0] });
    expect(own.status, own.text).toBe(200);
    expect(own.json.correct).toBe(true);
  });

  it("the guest picker lists the batch with both semesters", async () => {
    const res = await call(null, "GET", "/v1/cohorts");
    expect(res.status, res.text).toBe(200);
    const batch = (res.json.cohorts ?? res.json.registry ?? []).find((c: any) => c.id === BATCH);
    expect(batch, res.text).toBeTruthy();
    expect(batch.semesters.map((s: any) => s.id).sort()).toEqual([S10, S9]);
  });
});
