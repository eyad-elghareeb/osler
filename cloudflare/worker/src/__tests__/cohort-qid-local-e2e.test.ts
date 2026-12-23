/**
 * Cohort + qid end to end, locally, on the real thing.
 *
 * Eyad asked whether cohort/qid can be tested locally at all. This file is
 * the proof that almost all of it can: the real fetch handler, under
 * workerd, against local D1 and local R2 (miniflare), with the schema built
 * by applying every real migration from zero — not the hand-shaped tables
 * the authz matrix seeds, and not a stub bucket.
 *
 * The flow is the one a deployment would run:
 *
 * 1. Apply core + exams migrations from zero to the local D1 bindings.
 * 2. Seed an admin and one student per cohort, and an instance config in R2
 *    that maps two subdomains to two cohorts.
 * 3. Publish the same pack path — same target, same question number — on
 *    the default host and on the 2027 host, through the real admin routes.
 * 4. Run the search/qid index refresh the cron runs, once per cohort.
 * 5. Read as students: each cohort's student gets their own body, their own
 *    manifest and their own answer to "1042"; the other cohort's student is
 *    refused at the gate, and a crafted physical key cannot cross either.
 *
 * The companion script `scripts/test-cohort-qid-local.mjs` covers what needs
 * no Worker runtime (all four migration sets from zero, a pre-cohort
 * database upgraded with legacy rows/keys/grants, the bucket wrapper over a
 * legacy key layout). What neither can prove — DNS, certificates,
 * Google/Turnstile on a real subdomain, edge asset behaviour — is listed in
 * docs/cohort-tenancy.md, "What still needs a real deploy".
 */
import { beforeAll, describe, expect, it } from "vitest";
import { env as testEnv } from "cloudflare:test";
import worker from "../index";
import { resetCacheFlags } from "../caching";
import { invalidateWorkerPlan } from "../worker-plan";
import { parseCohortSettings, withCohort } from "../tenant";
import { refreshDirtyCategories } from "../search-index";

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

const JWT_SECRET = "cohort-qid-local-e2e-secret";
const ORIGIN = "https://osler.example.com";
const CONFIG = JSON.stringify({
  site: { name: "Osler Local" },
  worker: {
    access: { mode: "open" },
    cohorts: { default: "default", hosts: { "d2027.example.com": "2027", "d2026.example.com": "2026" } },
    origins: [ORIGIN, "https://d2027.example.com", "https://d2026.example.com"],
  },
});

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
const PEOPLE = {
  admin: { id: `u-admin-${suffix}`, role: "admin", cohort: "default" },
  studentDefault: { id: `u-def-${suffix}`, role: "student", cohort: "default" },
  student2026: { id: `u-2026-${suffix}`, role: "student", cohort: "2026" },
  student2027: { id: `u-2027-${suffix}`, role: "student", cohort: "2027" },
} as const;
const tokens: Record<string, string> = {};
const published: Record<string, { id: string; publishedKey: string }> = {};

const waitUntilPromises: Promise<unknown>[] = [];
const ctx = {
  waitUntil: (p: Promise<unknown>) => void waitUntilPromises.push(Promise.resolve(p).catch(() => undefined)),
  passThroughOnException: () => {},
} as any;

function env() {
  return { ...testEnv, JWT_SECRET, ALLOWED_ORIGIN: ORIGIN, WORKER_URL: ORIGIN } as any;
}

async function call(
  who: keyof typeof PEOPLE | null,
  method: string,
  host: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; text: string; json: any }> {
  const headers: Record<string, string> = { origin: `https://${host}`, "cf-connecting-ip": "203.0.113.7" };
  if (who) headers.authorization = `Bearer ${tokens[who]}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await worker.fetch(
    new Request(`https://${host}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env(),
    ctx,
  );
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* a pack body is JSON too, but a refusal page need not be */
  }
  return { status: res.status, text, json };
}

/**
 * Split a migration file into statements the way wrangler's migration
 * runner does. `db.exec()` cannot: miniflare's D1 exec is line-oriented and
 * rejects a leading `-- comment` line ("SQL code did not contain a
 * statement"), which every migration here starts with. Strings, line
 * comments and trigger bodies (`BEGIN …; …; END;`) are the three shapes a
 * naive split on `;` gets wrong, so all three are tracked.
 */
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
    for (const statement of splitStatements(files[name])) {
      await db.prepare(statement).run();
    }
  }
  return names.map((n) => n.split("/").pop()!);
}

function packBody(marker: string) {
  return JSON.stringify({
    title: `Cardiology ${marker}`,
    questions: [
      {
        id: "q-cardio-1",
        qid: "1042",
        question: `Which marker is this? ${marker}`,
        options: ["A", "B"],
        correct: 0,
        explanation: marker,
      },
    ],
  });
}

async function publishPack(host: string, marker: string) {
  const created = await call("admin", "POST", host, "/v1/admin/content", {
    contentType: "quiz",
    title: `Cardiology ${marker}`,
    targetPath: "cardiology",
    content: packBody(marker),
  });
  expect(created.status, `create on ${host}: ${created.text}`).toBe(201);
  const id = created.json.id as string;
  const res = await call("admin", "POST", host, `/v1/admin/content/${id}/publish`, { targetPath: "cardiology" });
  expect(res.status, `publish on ${host}: ${res.text}`).toBe(200);
  expect(res.json.status).toBe("published");
  return { id, publishedKey: res.json.publishedKey as string };
}

beforeAll(async () => {
  const core = await applyMigrations(testEnv.DB, CORE_MIGRATIONS);
  const exams = await applyMigrations(testEnv.EXAMS_DB, EXAMS_MIGRATIONS);
  expect(core.length, "core migrations applied from zero").toBeGreaterThanOrEqual(43);
  expect(core[core.length - 1]).toMatch(/^0043_/);
  expect(exams.length, "exams migrations applied from zero").toBeGreaterThanOrEqual(5);
  console.log(`[cohort-qid-local] migrations from zero: core ${core.length} (${core[0]}..${core[core.length - 1]}), exams ${exams.length}`);

  await testEnv.CONTENT.put("_osler.config.json", CONFIG);

  const t = Date.now();
  for (const [name, p] of Object.entries(PEOPLE)) {
    await testEnv.DB.prepare(
      "INSERT INTO users (id, username, email, display_name, password_hash, password_salt, role, cohort_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
    )
      .bind(p.id, p.id, `${p.id}@example.invalid`, p.id, "h", "s", p.role, p.cohort, t, t)
      .run();
    const sid = `s-${p.id}`;
    const payload = b64url(enc.encode(JSON.stringify({ sub: p.id, sid, role: p.role, exp: Math.floor((t + 7 * 86400_000) / 1000) })));
    const token = `${payload}.${await hmacb64(payload, JWT_SECRET)}`;
    await testEnv.DB.prepare("INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?,?,?,?,?)")
      .bind(sid, p.id, await sha256b64(token), t + 7 * 86400_000, t)
      .run();
    tokens[name] = token;
  }

  resetCacheFlags();
  invalidateWorkerPlan();

  // The same logical pack, published on both hosts. If the registry or the
  // bucket were not cohort-scoped, the second publish would collide with
  // the first instead of landing beside it.
  published.default = await publishPack("osler.example.com", "DEFAULT-MARKER");
  published["2027"] = await publishPack("d2027.example.com", "MARKER-2027");
  // A second pack that exists only in 2027, carrying the next question
  // number: the qid index is per cohort, so 1043 must resolve there and
  // nowhere else.
  const only2027 = await call("admin", "POST", "d2027.example.com", "/v1/admin/content", {
    contentType: "quiz",
    title: "Neurology 2027 only",
    targetPath: "neurology",
    content: JSON.stringify({
      title: "Neurology MARKER-2027",
      questions: [{ id: "q-neuro-1", qid: "1043", question: "betaunique stem", options: ["A", "B"], correct: 0 }],
    }),
  });
  expect(only2027.status, only2027.text).toBe(201);
  const onlyPublished = await call("admin", "POST", "d2027.example.com", `/v1/admin/content/${only2027.json.id}/publish`, {
    targetPath: "neurology",
  });
  expect(onlyPublished.status, onlyPublished.text).toBe(200);

  // Publishing must mark each cohort's category dirty, or the hourly cron
  // has nothing to refresh and the pack never becomes searchable. (The
  // wrangler-dev smoke found search_state empty after a publish; this pins
  // the marking itself, not just the refresh it feeds.)
  const dirtyRows = await testEnv.DB.prepare(
    "SELECT cohort_id, category, dirty FROM search_state ORDER BY cohort_id, category",
  ).all();
  expect(dirtyRows.results).toEqual(
    expect.arrayContaining([
      { cohort_id: "2027", category: "qbank", dirty: 1 },
      { cohort_id: "default", category: "qbank", dirty: 1 },
    ]),
  );

  // The cron's index pass, once per cohort, with each cohort's scoped env —
  // the same call runScheduled makes (cron.ts), without the rest of the
  // hourly sweep.
  const settings = parseCohortSettings(JSON.parse(CONFIG).worker.cohorts);
  for (const cohort of settings.ids) {
    const scoped = withCohort(env(), cohort, settings);
    const results = await refreshDirtyCategories(scoped);
    // 2026 published nothing, so its sweep is empty; the cohorts that
    // published must each have had their dirty category refreshed.
    if (cohort !== "2026") expect(results.length, `dirty categories for ${cohort}`).toBeGreaterThan(0);
    for (const result of results) {
      expect(result.complete, `search refresh for ${cohort}: ${JSON.stringify(result)}`).toBe(true);
    }
  }
  await Promise.all(waitUntilPromises);
}, 120_000);

describe("cohort + qid on local D1/R2, through the real Worker", () => {
  it("publishes the same logical path into two physical trees", async () => {
    expect(published.default.publishedKey).toBe(published["2027"].publishedKey);
    const listed = await testEnv.CONTENT.list({ prefix: "" });
    const keys = listed.objects.map((o) => o.key);
    console.log(`[cohort-qid-local] R2 keys: ${keys.sort().join(", ")}`);
    expect(keys).toContain("content-files/qbank/cardiology/questions.json");
    expect(keys).toContain("tenants/2027/content-files/qbank/cardiology/questions.json");
    expect(keys).toContain("content-manifests/qbank/manifest.json");
    expect(keys).toContain("tenants/2027/content-manifests/qbank/manifest.json");
    expect(keys).toContain("content-files/qbank/qid-index.json");
    expect(keys).toContain("tenants/2027/content-files/qbank/qid-index.json");

    const defaultIndex = JSON.parse(await (await testEnv.CONTENT.get("content-files/qbank/qid-index.json"))!.text());
    const index2027 = JSON.parse(await (await testEnv.CONTENT.get("tenants/2027/content-files/qbank/qid-index.json"))!.text());
    // Bare number plus the pre-numbering path alias, per item, per cohort.
    expect(Object.keys(defaultIndex.entries).sort()).toEqual(["1042", "CARDIOLOGY#Q-CARDIO-1"]);
    expect(Object.keys(index2027.entries).sort()).toEqual(["1042", "1043", "CARDIOLOGY#Q-CARDIO-1", "NEUROLOGY#Q-NEURO-1"]);

    const rows = await testEnv.DB.prepare(
      "SELECT cohort_id, published_r2_key, status FROM content_objects WHERE id IN (?, ?) ORDER BY cohort_id",
    )
      .bind(published.default.id, published["2027"].id)
      .all();
    expect(rows.results).toEqual([
      { cohort_id: "2027", published_r2_key: published.default.publishedKey, status: "published" },
      { cohort_id: "default", published_r2_key: published.default.publishedKey, status: "published" },
    ]);
  });

  it("serves each student their own cohort's body at the same URL path", async () => {
    const path = "/v1/content/qbank/cardiology/questions.json";
    const def = await call("studentDefault", "GET", "osler.example.com", path);
    expect(def.status, def.text).toBe(200);
    expect(def.text).toContain("DEFAULT-MARKER");
    expect(def.text).not.toContain("MARKER-2027");

    const own = await call("student2027", "GET", "d2027.example.com", path);
    expect(own.status, own.text).toBe(200);
    expect(own.text).toContain("MARKER-2027");
    expect(own.text).not.toContain("DEFAULT-MARKER");
  });

  it("refuses another cohort's student at the gate, before any bytes", async () => {
    const path = "/v1/content/qbank/cardiology/questions.json";
    for (const who of ["student2026", "studentDefault"] as const) {
      const res = await call(who, "GET", "d2027.example.com", path);
      expect(res.status, `${who} on the 2027 host`).toBe(401);
      expect(res.text).not.toContain("MARKER-2027");
    }
    const anon = await call(null, "GET", "d2027.example.com", path);
    expect(anon.status).toBe(401);
    expect(anon.text).not.toContain("MARKER-2027");
  });

  it("a crafted physical key cannot cross cohorts", async () => {
    // The student route prefixes content-files/ itself, and the bucket
    // wrapper prepends the cohort prefix: tenants/2027/… typed by a reader
    // resolves inside their own tree, never into 2027's.
    const crafted = await call(
      "studentDefault",
      "GET",
      "osler.example.com",
      "/v1/content/tenants/2027/content-files/qbank/cardiology/questions.json",
    );
    expect(crafted.status).not.toBe(200);
    expect(crafted.text).not.toContain("MARKER-2027");

    const traversal = await call("student2027", "GET", "d2027.example.com", "/v1/content/%2e%2e%2fcontent-files/qbank/cardiology/questions.json");
    expect(traversal.status).not.toBe(200);
    expect(traversal.text).not.toContain("DEFAULT-MARKER");
  });

  it("the manifest each cohort reads lists only its own pack", async () => {
    const def = await call("studentDefault", "GET", "osler.example.com", "/v1/content-manifests/qbank/manifest.json");
    expect(def.status, def.text).toBe(200);
    expect(def.text).toContain("cardiology");
    expect(def.text).not.toContain("neurology");
    expect(def.text).not.toContain("MARKER-2027");

    const own = await call("student2027", "GET", "d2027.example.com", "/v1/content-manifests/qbank/manifest.json");
    expect(own.status, own.text).toBe(200);
    expect(own.text).toContain("cardiology");
    expect(own.text).toContain("neurology");
    expect(own.text).not.toContain("DEFAULT-MARKER");
    // Same logical tree, different bytes: the manifest etags differ because
    // the bodies behind the same path differ per cohort.
    expect(own.text).not.toBe(def.text);
  });

  it("question number 1042 resolves inside the caller's cohort only", async () => {
    for (const [who, host] of [
      ["studentDefault", "osler.example.com"],
      ["student2027", "d2027.example.com"],
    ] as const) {
      const res = await call(who, "GET", host, "/v1/search?q=1042");
      expect(res.status, res.text).toBe(200);
      expect(res.json.items).toHaveLength(1);
      expect(res.json.items[0]).toMatchObject({ kind: "question", qid: "1042", itemId: "q-cardio-1" });
    }
    // 1043 exists only in 2027's index.
    const own = await call("student2027", "GET", "d2027.example.com", "/v1/search?q=1043");
    expect(own.status, own.text).toBe(200);
    expect(own.json.items).toHaveLength(1);
    expect(own.json.items[0]).toMatchObject({ qid: "1043", itemId: "q-neuro-1" });

    const def = await call("studentDefault", "GET", "osler.example.com", "/v1/search?q=1043");
    expect(def.status, def.text).toBe(200);
    expect(def.json.items).toHaveLength(0);

    // The same number, asked by the wrong cohort's student on 2027's host:
    // refused at the same gate as the pack itself, so the number is not an
    // oracle for another batch's content.
    const cross = await call("student2026", "GET", "d2027.example.com", "/v1/search?q=1043");
    expect(cross.status).toBe(401);
    expect(cross.text).not.toContain("q-neuro-1");
  });

  it("text search is cohort-sliced too", async () => {
    const own = await call("student2027", "GET", "d2027.example.com", "/v1/search?q=betaunique");
    expect(own.status, own.text).toBe(200);
    expect(own.json.items.length).toBeGreaterThan(0);

    const def = await call("studentDefault", "GET", "osler.example.com", "/v1/search?q=betaunique");
    expect(def.status, def.text).toBe(200);
    expect(def.json.items).toHaveLength(0);
  });

  it("a student MCP token cannot read another cohort by pointing at its host", async () => {
    // The web gate refuses a 2026 student on the 2027 host. The MCP student
    // suite reads the same manifests, index and stems, so it must refuse
    // the same identity on the same host — the bucket being host-scoped is
    // not a check, it is what makes the read land in 2027's tree.
    const raw = `osler_mcp_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
    await testEnv.DB.prepare(
      "INSERT INTO api_tokens (id, user_id, name, prefix, token_hash, scopes, created_at) VALUES (?,?,?,?,?,?,?)",
    )
      .bind(`tok-${suffix}`, PEOPLE.student2026.id, "e2e", raw.slice(0, 16), await sha256b64(raw), "student", Date.now())
      .run();
    const mcp = async (host: string, name: string, args: Record<string, unknown>) => {
      const res = await worker.fetch(
        new Request(`https://${host}/v1/mcp`, {
          method: "POST",
          headers: {
            origin: `https://${host}`,
            "cf-connecting-ip": "203.0.113.7",
            authorization: `Bearer ${raw}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
        }),
        env(),
        ctx,
      );
      return { status: res.status, text: await res.text() };
    };

    const cross = await mcp("d2027.example.com", "search_published_questions", { query: "betaunique" });
    expect(cross.text, "2026 student token searching 2027 via MCP").not.toContain("betaunique stem");
    expect(cross.text).not.toContain("q-neuro-1");
    expect([401, 403]).toContain(cross.status);

    const ownHost = await mcp("d2026.example.com", "search_published_questions", { query: "betaunique" });
    expect(ownHost.status, ownHost.text).toBe(200);
    expect(ownHost.text).not.toContain("q-neuro-1");
  });

  it("staff still read across cohorts (the documented exception)", async () => {
    const res = await call("admin", "GET", "d2027.example.com", "/v1/content/qbank/cardiology/questions.json");
    expect(res.status, res.text).toBe(200);
    expect(res.text).toContain("MARKER-2027");
  });
});
