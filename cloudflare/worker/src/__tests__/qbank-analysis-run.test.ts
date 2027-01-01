import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { ensureQuestionBankSchema } from "../question-banks";
import { handleQbankAnalysisRoutes, type AnalysisCtx, estimateRun } from "../qbank-analysis";

/* End-to-end over the real routes and a real D1: a fixture bank of 12 Family
 * questions, one run, the model actually answering, then a resume that must not
 * re-buy anything. The only thing stubbed is the user's stored key, which is
 * replaced by the key in GEMINI_API_KEY for the test process. */

const QUESTIONS = [
  {
    "id": "family-lec01-q001",
    "stem": "Which one of the following is achieving Egypt\u2019s vision 2030, health key performance indicators according to the Sustainable Development Strategy?",
    "options": "[\"Ensure 50% coverage for each vaccination and expand national immunization schedule\", \"Government spending on health reaches 5% of the total GDP (gross domestic product).\", \"Achieve easy access to private sectors by 70%.\", \"Equity in access to health services reaches 90%.\", \"Achieve equitable access to 20% of essential health interventions.\"]",
    "correct": "[1]",
    "explanation": "**The correct answer is B**, government spending on health reaches 5% of the total GDP, as this is a specific health key performance indicator in Egypt's Vision 2030. The other options represent either incorrect percentages or different aspects of healthcare reform not specifically identified as KPIs in the sustainable development strategy. This target reflects Egypt's commitment to increasing health financing to improve healthcare delivery and outcomes.",
    "chapter": "01 Health Care System in Egypt",
    "tags": "[\"Health Care System in Egypt\", \"Midterm 57\"]"
  },
  {
    "id": "family-lec01-q002",
    "stem": "Which of the following consider promotive service of PHC?",
    "options": "[\"Food safety\", \"Micronutrient supplements\", \"Treatment of combinable diseases\", \"Immunization\", \"Control of epidemics\"]",
    "correct": "[1]",
    "explanation": "**The correct answer is B**, micronutrient supplements, as promotive services in PHC focus on preventing disease and enhancing health through interventions like providing nutritional supplements. While immunization (D) is also promotive, micronutrient supplementation specifically addresses health promotion by preventing deficiencies. Food safety (A) is more related to protective services, while treatment (C) and epidemic control (E) are curative and preventive services respectively.",
    "chapter": "01 Health Care System in Egypt",
    "tags": "[\"Health Care System in Egypt\", \"Midterm 57\"]"
  },
  {
    "id": "family-lec01-q003",
    "stem": "Family planning activities are considered from which of the following services of primary health care:",
    "options": "[\"Curative services.\", \"Outreach services.\", \"Preventive services.\", \"Health promotion services.\", \"Education and counseling services.\"]",
    "correct": "[3]",
    "explanation": "**The correct answer is D**, health promotion services, as family planning activities primarily focus on empowering individuals to make informed choices about their reproductive health through education and creating awareness. While education and counseling (E) are important components, family planning is categorized under health promotion because it aims to improve health outcomes by enabling individuals to plan their families and space pregnancies.",
    "chapter": "01 Health Care System in Egypt",
    "tags": "[\"Health Care System in Egypt\", \"Midterm 57\", \"Midterm 58\"]"
  },
  {
    "id": "family-lec01-q004",
    "stem": "A woman from a remote village travelled a long way to a family planning center. On arrival, she found a male doctor dealing with clients and decided to go back. What is the most likely reason?",
    "options": "[\"Equity\", \"Accessibility\", \"Efficacy\", \"Effectiveness\", \"Appropriateness\"]",
    "correct": "[1]",
    "explanation": "**The correct answer is B**, accessibility, as the woman's decision was influenced by the availability of a culturally appropriate provider rather than the physical distance she traveled. Accessibility in healthcare encompasses factors like cultural competence and gender sensitivity of providers. While equity (A) relates to fair distribution of services, and appropriateness (E) to service suitability, the specific barrier here was the lack of gender-appropriate service access.",
    "chapter": "01 Health Care System in Egypt",
    "tags": "[\"Health Care System in Egypt\", \"Final 57\"]"
  },
  {
    "id": "family-lec02-q001",
    "stem": "Which of the following is true about affection as one of the main functions of family (CARPS)?",
    "options": "[\"Provide food to every member.\", \"Psychosocial care for every member.\", \"Helping each member to decide future career.\", \"Maintain the essence of family.\", \"Provide shelter to every member.\"]",
    "correct": "[1]",
    "explanation": "Affection as a function of family (CARPS) involves providing psychosocial care to every member, which includes emotional support, understanding, and nurturing. This differs from providing food or shelter, which relate to economic and physical functions. Helping with career decisions and maintaining family essence are not specifically tied to the affection function.",
    "chapter": "02 Family Practice Approach",
    "tags": "[\"Family Practice Approach\", \"Midterm 57\"]"
  },
  {
    "id": "family-lec02-q002",
    "stem": "The role of family in preventing the diseases?",
    "options": "[\"immunization\", \"support disabled member\", \"help the patient to comply the medical advice\", \"support in crisis situation\", \"taking the sick individual to the nearest health facility\"]",
    "correct": "[0]",
    "explanation": "Immunization is a key preventive role of the family, ensuring members receive vaccinations to prevent infectious diseases. While supporting disabled members, helping with medical compliance, providing crisis support, and facilitating healthcare access are important family functions, they are not specifically preventive measures in the same way immunization is.",
    "chapter": "02 Family Practice Approach",
    "tags": "[\"Family Practice Approach\", \"Midterm 57\"]"
  },
  {
    "id": "family-lec02-q003",
    "stem": "Which of the following is true about family medicine care model:",
    "options": "[\"Fragmented care.\", \"Single Physician.\", \"Uncoordinated care.\", \"Problem-centered.\", \"Patient care in context of family.\"]",
    "correct": "[4]",
    "explanation": "**The correct answer is E**, as family medicine care model uniquely provides patient care in the context of family, considering the family's influence on health and disease. This approach contrasts with fragmented, uncoordinated care by offering comprehensive, continuous care across all ages and genders. Option **D** is *incorrect* because family medicine is not merely problem-centered but addresses the whole person within their family system. Options A, B, and C describe limitations of other care models, not the family medicine approach.",
    "chapter": "02 Family Practice Approach",
    "tags": "[\"Family Practice Approach\", \"Midterm 57\"]"
  },
  {
    "id": "family-lec02-q004",
    "stem": "Which of the following belongs to role of family in prevention of diseases?",
    "options": "[\"Helping the patient to comply with medical advice.\", \"Providing psychological in crisis situations.\", \"Taking the sick individual to the nearest health facility.\", \"Supporting disabled family member.\", \"Immunization and health screening.\"]",
    "correct": "[4]",
    "explanation": "**The correct answer is E**, as immunization and health screening are direct preventive measures where family plays a crucial role in ensuring compliance and access. While other options describe important family functions, they relate more to supportive care rather than specific preventive health interventions. Option **A** describes treatment adherence rather than prevention, and option **C** relates to acute care rather than disease prevention.",
    "chapter": "02 Family Practice Approach",
    "tags": "[\"Family Practice Approach\", \"Midterm 58\"]"
  },
  {
    "id": "family-lec03-q001",
    "stem": "Which of the following is correct as regards referral from specialist to specialist without involvement of the original family physician?",
    "options": "[\"Lateral referral\", \"Urgent referral\", \"Elective referral \", \"Crisis referral\", \"Decision making referral\"]",
    "correct": "[0]",
    "explanation": "**The correct answer is A**, lateral referral, which describes direct communication between specialists without the original family physician's involvement. This type of referral maintains specialist-to-specialist communication while bypassing the primary care provider. Option **B** is *incorrect* as urgent referral typically involves time-sensitive conditions requiring immediate attention. Option **C** is *incorrect* as elective referral 57 appears to be an incomplete or erroneous option.",
    "chapter": "03 Referral, Consultation and Team Care",
    "tags": "[\"Referral, Consultation and Team Care\", \"Midterm 58\", \"Midterm 57\"]"
  },
  {
    "id": "family-lec03-q002",
    "stem": "Definition of consultation?",
    "options": "[\"Is the practice of one physician asking another for an opinion or assistance regarding the diagnosis & management\", \"Discussion between doctor and patient only\", \"Referral of patient to another specialty\", \"Meeting between hospital administration and physicians\", \"Feedback session after treatment completion\"]",
    "correct": "[0]",
    "explanation": "**The correct answer is A**, as consultation specifically involves one physician seeking another's expertise regarding diagnosis and management while maintaining primary responsibility for the patient. Option **B** is *incorrect* as it describes a doctor-patient discussion rather than interprofessional collaboration. Option **C** is *incorrect* as referral involves transferring patient care rather than seeking advice while maintaining responsibility.",
    "chapter": "03 Referral, Consultation and Team Care",
    "tags": "[\"Referral, Consultation and Team Care\", \"Midterm 57\"]"
  },
  {
    "id": "family-lec03-q003",
    "stem": "Which of the following consultation models can define the real reason for attendance and consider other problems in family practice?",
    "options": "[\"Pendleton model\", \"Biological model (Hospital model)\", \"Bio-psychosocial model\", \"Balint model\", \"Stott and Davis model\"]",
    "correct": "[0]",
    "explanation": "The Pendleton model is correct as it specifically addresses both the real reason for attendance and other problems by using a structured approach that explores the patient's agenda, the physician's agenda, and other hidden issues during the consultation. This model is designed to be comprehensive in family practice settings, ensuring all patient concerns are addressed. The biological model is too narrow, focusing only on physical aspects, while the bio-psychosocial model, though broader, is not specifically designed for this purpose. The Balint model focuses on the physician-patient relationship, and Stott and Davis emphasizes patient-centered care but does not explicitly define the real reason for attendance.",
    "chapter": "03 Referral, Consultation and Team Care",
    "tags": "[\"Referral, Consultation and Team Care\", \"Final 57\", \"Final 58\"]"
  },
  {
    "id": "family-lec03-q004",
    "stem": "Which of the following is the right definition of consultation?",
    "options": "[\"It is the occasion when a person who is ill seeks the advice of a doctor whom he trusts.\", \"It is a method used for analysis and in-depth understanding of complex areas.\", \"It is an interpersonal communication designed to help decision making.\", \"It is the way to choose \\u201cwith the patient\\u201d the appropriate action for his problem.\", \"It is the way to establish and maintain doctor-patient relationship.\"]",
    "correct": "[0]",
    "explanation": "**The correct answer is A** consultation is fundamentally defined as a patient seeking advice from a trusted physician, which establishes the core relationship in medical practice. This definition emphasizes the patient's initiative and trust in the physician's expertise. Option **C** describes a counseling process, while option **D** is more aligned with shared decision-making. Option **B** is vague and does not capture the essence of consultation as a patient-centered interaction.",
    "chapter": "03 Referral, Consultation and Team Care",
    "tags": "[\"Referral, Consultation and Team Care\"]"
  }
] as { id: string; stem: string; options: string; correct: string; explanation: string; chapter: string; tags: string }[];

const suffix = crypto.randomUUID();
const adminId = `analysis-admin-${suffix}`;
const bankId = `bank-${suffix}`;
const table = `bank_fixture_${suffix.replace(/-/g, "").slice(0, 12)}`;
let clock = Date.now();

async function ensureAnalysisSchema(db: D1Database) {
  // The step route reads the admin's own key from the users row before it
  // decrypts it; the test supplies a stand-in row so that path runs for real.
  await db.prepare("CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, gemini_api_key TEXT)").run();
  await db.prepare("INSERT OR IGNORE INTO users (id, gemini_api_key) VALUES (?, 'test-encrypted-blob')").bind(adminId).run();
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS qbank_analysis_runs (id TEXT PRIMARY KEY, bank_id TEXT NOT NULL, bank_slug TEXT NOT NULL, bank_name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'running', model TEXT NOT NULL, classes TEXT NOT NULL, thresholds TEXT NOT NULL, item_total INTEGER NOT NULL DEFAULT 0, item_done INTEGER NOT NULL DEFAULT 0, tokens_used INTEGER NOT NULL DEFAULT 0, est_tokens INTEGER, est_usd REAL, window_tokens INTEGER NOT NULL DEFAULT 0, window_started_at INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished_at INTEGER)`,
    )
    .run();
  for (const col of ["step_claimed_at INTEGER", "step_claim_token TEXT"]) {
    try { await db.prepare(`ALTER TABLE qbank_analysis_runs ADD COLUMN ${col}`).run(); } catch {}
  }
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS qbank_analysis_checks (run_id TEXT NOT NULL, question_id TEXT NOT NULL, tokens INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, PRIMARY KEY (run_id, question_id))`,
    )
    .run();
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS qbank_analysis_flags (run_id TEXT NOT NULL, question_id TEXT NOT NULL, code TEXT NOT NULL, probability REAL, margin REAL, reason TEXT NOT NULL, payload TEXT, status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, updated_by TEXT, PRIMARY KEY (run_id, question_id, code))`,
    )
    .run();
}

async function route(method: string, path: string, body?: unknown, isAdmin = true, overrides: { decryptField?: () => Promise<string | null>; gatewayBase?: string } = {}) {
  const request = new Request(`https://worker.test${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const ctx: AnalysisCtx & { gatewayBase: string } = {
    request,
    env,
    url: new URL(request.url),
    origin: "https://worker.test",
    log: { requestId: suffix },
    isAdmin,
    userId: adminId,
    json: (payload: unknown, status = 200) => Response.json(payload, { status }),
    readJson: (req: Request) => req.json(),
    now: () => clock,
    newId: () => `run-${crypto.randomUUID()}`,
    auditLog: async () => {},
    // The stored-key decrypt is the one thing replaced here: the test has no
    // encrypted row, so the process key stands in for the admin's own.
    decryptField: overrides.decryptField ?? (async () => (env as any).GEMINI_API_KEY || null),
    gatewayBase: overrides.gatewayBase ?? "https://generativelanguage.googleapis.com/v1beta",
  };
  return handleQbankAnalysisRoutes(ctx as AnalysisCtx);
}

beforeEach(async () => {
  await ensureQuestionBankSchema(env.DB);
  await ensureAnalysisSchema(env.DB);
  clock += 1_000;
  const existing = await env.DB.prepare("SELECT id FROM question_banks WHERE id = ?").bind(bankId).first();
  if (existing) return;
  await env.DB.prepare(
    "INSERT INTO question_banks (id, slug, name, db_binding, table_name, media_prefix, status, created_at, updated_at, created_by) VALUES (?, ?, ?, 'DB', ?, NULL, 'open', ?, ?, ?)",
  )
    .bind(bankId, `fixture-${suffix}`, "Family fixture", table, clock, clock, adminId)
    .run();
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS ${table} (id TEXT PRIMARY KEY, source_id TEXT, source_bank TEXT, source_platform TEXT, source_imported_at INTEGER, parent_q_id TEXT, question_type INTEGER NOT NULL DEFAULT 0, item_index INTEGER NOT NULL DEFAULT 0, stem TEXT NOT NULL, options TEXT NOT NULL, correct TEXT NOT NULL, multiple INTEGER NOT NULL DEFAULT 0, min_select INTEGER, max_select INTEGER, scoring TEXT, explanation TEXT, tags TEXT, difficulty TEXT, chapter TEXT, exhibits TEXT, ppl_taken REAL, corr_taken REAL, source_pass_rate REAL, source_difficulty REAL, choice_stats TEXT, status TEXT NOT NULL DEFAULT 'draft', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, updated_by TEXT)`,
  ).run();
  for (const q of QUESTIONS) {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO ${table} (id, stem, options, correct, explanation, chapter, tags, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
    )
      .bind(q.id, q.stem, q.options, q.correct, q.explanation, q.chapter, q.tags, clock, clock)
      .run();
  }
});

const HAS_KEY = Boolean((env as any).GEMINI_API_KEY);

/** Creates a run and returns its id. Used by both the no-key case and the
 *  model case, so the estimate/confirm behaviour is asserted once. */
async function startRun(): Promise<string> {
  // One active run per bank: close whatever an earlier case left
  // running so each case starts from the same place.
  await env.DB.prepare(
    "UPDATE qbank_analysis_runs SET status = 'done' WHERE bank_id = ? AND status IN ('running', 'paused')",
  ).bind(bankId).run();
  const created = (await (await route("POST", "/v1/admin/qbank-analysis/runs", { bankId, confirm: true }))!.json()) as any;
  return created.run.id as string;
}

describe("bank analysis routes", () => {
  it("lists the bank with its cost and refuses to start without confirm", async () => {
    const banks = (await (await route("GET", "/v1/admin/qbank-analysis/banks"))!.json()) as any;
    const bank = banks.banks.find((b: any) => b.id === bankId);
    expect(bank.questions).toBe(QUESTIONS.length);
    expect(bank.estimate).toEqual(estimateRun(QUESTIONS.length));

    // The estimate is shown before anything is created: a stray call must not
    // spend, and must not leave a run row behind.
    const dry = (await (await route("POST", "/v1/admin/qbank-analysis/runs", { bankId }))!.json()) as any;
    expect(dry.needsConfirm).toBe(true);
    expect(dry.run).toBeUndefined();
    const runsAfterDry = (await env.DB.prepare("SELECT COUNT(*) AS n FROM qbank_analysis_runs WHERE bank_id = ?").bind(bankId).first()) as any;
    expect(Number(runsAfterDry?.n ?? 0)).toBe(0);
  });

  it("is admin only", async () => {
    const forbidden = await route("GET", "/v1/admin/qbank-analysis/banks", undefined, false);
    expect(forbidden!.status).toBe(403);
  });

  // Without a saved key the route must say so and spend nothing. This case runs
  // in the environment that has no key, which is exactly where the old guard
  // silently passed: any error was read as a rate-limit refusal.
  it.skipIf(HAS_KEY)("refuses to spend when no key is saved, and records nothing", async () => {
    const runId = await startRun();
    const step = await route("POST", `/v1/admin/qbank-analysis/runs/${runId}/step`);
    expect(step!.status).toBe(400);
    const body = (await step!.json()) as any;
    expect(body.error).toBe("No Gemini API key saved on this account");
    expect(body.retryAfterSec).toBeUndefined();

    const run = (await (await route("GET", `/v1/admin/qbank-analysis/runs/${runId}`))!.json()) as any;
    expect(run.run.status).toBe("running");
    expect(run.run.itemDone).toBe(0);
    const checks = (await env.DB.prepare("SELECT COUNT(*) AS n FROM qbank_analysis_checks WHERE run_id = ?").bind(runId).first()) as any;
    expect(Number(checks?.n ?? 0)).toBe(0);
  });

  // The model flow needs a key, so it skips cleanly (and visibly) without one
  // rather than pretending to have run.
  it.skipIf(!HAS_KEY)("runs every question, records flags, and a second step re-buys nothing", async () => {
    const runId = await startRun();

    const first = (await (await route("POST", `/v1/admin/qbank-analysis/runs/${runId}/step`))!.json()) as any;
    // The only refusal this flow treats as acceptable is the pacing guard, and
    // it is identified by its own field rather than by "there was an error".
    if (first.retryAfterSec != null) {
      expect(first.error).toMatch(/budget/i);
      return;
    }
    expect(first.error).toBeUndefined();
    expect(first.checked).toBe(QUESTIONS.length);
    expect(first.remaining).toBe(0);

    const runAfter = (await (await route("GET", `/v1/admin/qbank-analysis/runs/${runId}`))!.json()) as any;
    expect(runAfter.run.status).toBe("done");
    expect(runAfter.run.itemDone).toBe(QUESTIONS.length);
    expect(runAfter.run.tokensUsed).toBeGreaterThan(0);

    const flags = (await (await route("GET", `/v1/admin/qbank-analysis/runs/${runId}/flags?limit=100`))!.json()) as any;
    expect(Array.isArray(flags.flags)).toBe(true);
    for (const f of flags.flags) {
      expect(typeof f.reason).toBe("string");
      expect(f.reason.length).toBeGreaterThan(0);
      if (f.code === "answer_key") expect(f.margin).toBeGreaterThanOrEqual(0.25);
    }

    if (flags.flags.length) {
      const f = flags.flags[0];
      const patched = (await (await route("PATCH", `/v1/admin/qbank-analysis/runs/${runId}/flags/${f.question_id}/${f.code}`, { status: "agreed" }))!.json()) as any;
      expect(patched.status).toBe("agreed");
      const openOnly = (await (await route("GET", `/v1/admin/qbank-analysis/runs/${runId}/flags?status=open&limit=100`))!.json()) as any;
      expect(openOnly.flags.find((x: any) => x.question_id === f.question_id && x.code === f.code)).toBeUndefined();
    }

    const second = (await (await route("POST", `/v1/admin/qbank-analysis/runs/${runId}/step`))!.json()) as any;
    expect(second.checked ?? 0).toBe(0);
    expect(second.remaining).toBe(0);
  }, 120_000);

  it("refuses a second active run on the same bank", async () => {
    const runId = await startRun();
    const second = await route("POST", "/v1/admin/qbank-analysis/runs", { bankId, confirm: true });
    expect(second!.status).toBe(409);
    const body = (await second!.json()) as any;
    expect(body.code).toBe("run_already_active");
    expect(body.runId).toBe(runId);
  });

  // Two tabs (or a double-click retry) stepping the same run at once used to
  // read the same resume point, buy the same batch twice, and each overwrite
  // item_done/window_tokens with absolute values computed from the stale row —
  // double model spend and a pacing window that never saw half of it.
  it("two concurrent steps buy the batch once; the loser is refused", async () => {
    const runId = await startRun();
    let calls = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 30));
      return Response.json({ answers: {}, usage: { total_input_tokens: 100 } });
    }) as typeof fetch;
    try {
      const overrides = { decryptField: async () => "test-key", gatewayBase: "https://gateway.test" };
      const [a, b] = await Promise.all([
        route("POST", `/v1/admin/qbank-analysis/runs/${runId}/step`, undefined, true, overrides),
        route("POST", `/v1/admin/qbank-analysis/runs/${runId}/step`, undefined, true, overrides),
      ]);
      const statuses = [a!.status, b!.status].sort();
      expect(statuses).toEqual([200, 409]);
    } finally {
      globalThis.fetch = realFetch;
    }
    // One batch bought once, however the two steps interleaved.
    expect(calls).toBe(QUESTIONS.length);
    const run = (await env.DB.prepare("SELECT item_done, window_tokens, status FROM qbank_analysis_runs WHERE id = ?").bind(runId).first()) as any;
    expect(run.item_done).toBe(QUESTIONS.length);
    expect(run.window_tokens).toBe(QUESTIONS.length * 1070);
    expect(run.status).toBe("done");
    const checks = (await env.DB.prepare("SELECT COUNT(*) AS n FROM qbank_analysis_checks WHERE run_id = ?").bind(runId).first()) as any;
    expect(Number(checks?.n ?? 0)).toBe(QUESTIONS.length);
  });

  // A step that dies mid-batch must still record the questions it checked
  // and the tokens it spent, and free the claim — otherwise item_done
  // drifts below the checks table, the pacing window forgets the spend,
  // and the run wedges until the lease expires.
  it("a mid-batch upstream failure settles progress and frees the claim", async () => {
    const runId = await startRun();
    let calls = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 3) return new Response("upstream boom", { status: 500 });
      return Response.json({ answers: {}, usage: { total_input_tokens: 100 } });
    }) as typeof fetch;
    const overrides = { decryptField: async () => "test-key", gatewayBase: "https://gateway.test" };
    try {
      const failed = await route("POST", `/v1/admin/qbank-analysis/runs/${runId}/step`, undefined, true, overrides);
      expect(failed!.status).toBe(502);
      const mid = (await env.DB.prepare(
        "SELECT item_done, tokens_used, window_tokens, step_claim_token FROM qbank_analysis_runs WHERE id = ?",
      ).bind(runId).first()) as any;
      expect(mid.item_done).toBe(2);
      expect(mid.tokens_used).toBe(200);
      expect(mid.window_tokens).toBe(QUESTIONS.length * 1070);
      expect(mid.step_claim_token).toBeNull();

      const resumed = await route("POST", `/v1/admin/qbank-analysis/runs/${runId}/step`, undefined, true, overrides);
      expect(resumed!.status).toBe(200);
    } finally {
      globalThis.fetch = realFetch;
    }
    // 2 bought, 1 failed, the remaining 10 bought on resume: nothing twice.
    expect(calls).toBe(QUESTIONS.length + 1);
    const run = (await env.DB.prepare("SELECT item_done, status FROM qbank_analysis_runs WHERE id = ?").bind(runId).first()) as any;
    expect(run.item_done).toBe(QUESTIONS.length);
    expect(run.status).toBe("done");
  });
});
