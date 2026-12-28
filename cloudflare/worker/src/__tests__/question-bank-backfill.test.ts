import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleQuestionBankRoutes, ensureQuestionBankSchema } from "../question-banks";
import { fingerprintQuestion, planBackfill, planSummary, type SourceQuestion } from "../question-bank-backfill";

/* The backfill writes into a student's bank, so the rules that matter are:
 * the preview and the write are the same plan, duplicates are reported rather
 * than dropped, and a question that cannot be inserted is named with a reason
 * instead of being skipped silently. */

const suffix = crypto.randomUUID();
const adminId = `bf-admin-${suffix}`;
let clock = Date.now();

const q = (over: Partial<SourceQuestion> = {}): SourceQuestion => ({
  id: "1",
  stem: "Which enzyme is inhibited?",
  options: ["A", "B", "C"],
  correct: [1],
  ...over,
});

const auditCalls: { action: string; targetId: string | null; detail: any }[] = [];

async function route(method: string, path: string, body?: unknown, opts: { actorBatches?: string[] | null } = {}) {
  const request = new Request(`https://worker.test${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return handleQuestionBankRoutes({
    request,
    env,
    url: new URL(request.url),
    origin: "https://worker.test",
    log: { requestId: suffix },
    isAdmin: true,
    actorBatches: opts.actorBatches,
    userId: adminId,
    json: (payload, status = 200) => Response.json(payload, { status }),
    readJson: (req) => req.json(),
    readJsonLarge: (req) => req.json(),
    r2Get: async () => null,
    auditLog: async (_env: any, _userId: string, action: string, targetId: string | null, detail: any) => {
      auditCalls.push({ action, targetId, detail });
    },
    now: () => clock,
    newId: () => `qb-${crypto.randomUUID()}`,
    // The registry is cohort-scoped; these cases run as the default cohort,
    // which is the instance a single-cohort deployment is.
    cohort: "default",
    cohortDefault: "default",
  });
}

beforeEach(async () => {
  await ensureQuestionBankSchema(env.DB);
  clock += 1_000;
});

afterEach(async () => {
  await env.DB.prepare("DELETE FROM question_banks WHERE created_by = ?").bind(adminId).run();
});

describe("backfill planning", () => {
  it("inserts what is new, reports what is already there, and names what cannot go in", () => {
    const plan = planBackfill(
      [
        q({ id: "1" }),
        q({ id: "2", stem: "Second question" }),
        q({ id: "3", stem: "Third", correct: [] }),
        q({ id: "4", stem: "Fourth", correct: [9] }),
        q({ id: "5", stem: "" }),
        q({ id: "6", stem: "Set item", questionType: 2, itemIndex: 2 }),
      ],
      [],
    );
    expect(plan.toInsert.map((x) => x.id)).toEqual(["1", "2"]);
    expect(plan.failed.map((f) => [f.question.id, f.reason])).toEqual([
      ["3", "no_correct_answer"],
      ["4", "answer_out_of_range"],
      ["5", "empty_stem"],
      ["6", "missing_parent"],
    ]);
    expect(planSummary(plan).failedByReason).toEqual({
      no_correct_answer: 1,
      answer_out_of_range: 1,
      empty_stem: 1,
      missing_parent: 1,
    });
  });

  it("skips by source id, by content fingerprint, and within the source itself", () => {
    const known = [{ sourceId: "1", fingerprint: fingerprintQuestion({ stem: "Other", options: ["x"] }) }];
    const plan = planBackfill(
      [
        q({ id: "1" }), // already there by id
        q({ id: "9" }), // same content as id 1, different id
        q({ id: "9", stem: "Twice in the source" }),
        q({ id: "10", stem: "Genuinely new" }),
      ],
      known,
    );
    expect(plan.toInsert.map((x) => x.id)).toEqual(["10"]);
    expect(plan.skipped.map((s) => s.reason)).toEqual(["source_id", "fingerprint", "duplicate_in_source"]);
  });

  it("does not care about markup, case or spacing when comparing content", () => {
    const a = fingerprintQuestion({ stem: "<p>Which  ENZYME</p>", options: ["A ", "b"] });
    const b = fingerprintQuestion({ stem: "which enzyme", options: ["a", "B"] });
    expect(a).toBe(b);
  });
});

describe("backfill routes", () => {
  it("previews without writing, then applies exactly what it previewed", async () => {
    const slug = `bf-${suffix.slice(0, 8)}`;
    const created = await route("POST", "/v1/admin/question-banks", { slug, name: "Backfilled", tableName: `bank_${slug.replace(/-/g, "_")}` });
    const { bank } = await created!.json<any>();

    const source = { kind: "questions", label: "PDF review", platform: "pdf", questions: [q({ id: "1" }), q({ id: "2", stem: "Second" }), q({ id: "3", stem: "Bad", correct: [] })] };
    const previewRes = await route("POST", `/v1/admin/question-banks/${bank.id}/backfill/preview`, { source });
    expect(previewRes?.status).toBe(200);
    const { preview } = await previewRes!.json<any>();
    expect(preview.insert).toBe(2);
    expect(preview.failed).toBe(1);
    expect(preview.target.currentCount).toBe(0);

    // The preview wrote nothing.
    const countAfterPreview = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${bank.tableName}`).first<any>();
    expect(countAfterPreview.n).toBe(0);

    const applied = await route("POST", `/v1/admin/question-banks/${bank.id}/backfill/apply`, { source, signature: preview.signature });
    expect(applied?.status).toBe(200);
    expect((await applied!.json<any>()).applied.inserted).toBe(2);
    const rows = await env.DB.prepare(`SELECT source_id, source_bank, source_platform, stem FROM ${bank.tableName} ORDER BY source_id`).all<any>();
    expect(rows.results?.map((r: any) => r.source_id)).toEqual(["1", "2"]);
    expect(rows.results?.[0].source_bank).toBe("PDF review");
    expect(rows.results?.[0].source_platform).toBe("pdf");

    // A second apply of the same source finds everything already there.
    const again = await route("POST", `/v1/admin/question-banks/${bank.id}/backfill/preview`, { source });
    const second = await again!.json<any>();
    expect(second.preview.insert).toBe(0);
    expect(second.preview.skipped).toBe(2);
    await env.DB.prepare(`DROP TABLE ${bank.tableName}`).run();
  });

  it("refuses an apply whose plan no longer matches the preview", async () => {
    const slug = `chg-${suffix.slice(0, 8)}`;
    const created = await route("POST", "/v1/admin/question-banks", { slug, name: "Changing", tableName: `bank_${slug.replace(/-/g, "_")}` });
    const { bank } = await created!.json<any>();
    const source = { kind: "questions", label: "PDF review", questions: [q({ id: "1" })] };
    const previewRes = await route("POST", `/v1/admin/question-banks/${bank.id}/backfill/preview`, { source });
    const { preview } = await previewRes!.json<any>();

    // The bank gains the very question the preview planned to insert - someone
    // else imported it in between - so the plan itself is no longer the same.
    await env.DB.prepare(
      `INSERT INTO ${bank.tableName} (id, source_id, stem, options, correct, created_at, updated_at)
       VALUES ('other', '1', 'Which enzyme is inhibited?', '["A","B","C"]', '[1]', 1, 1)`,
    ).run();

    const applied = await route("POST", `/v1/admin/question-banks/${bank.id}/backfill/apply`, { source, signature: preview.signature });
    expect(applied?.status).toBe(409);
    const payload = await applied!.json<any>();
    expect(payload.code).toBe("plan_changed");
    expect(payload.preview.signature).not.toBe(preview.signature);
    await env.DB.prepare(`DROP TABLE ${bank.tableName}`).run();
  });

  it("bounds one apply by billed rows and resumes from the delta", async () => {
    const slug = `bnd-${suffix.slice(0, 8)}`;
    const created = await route("POST", "/v1/admin/question-banks", { slug, name: "Bounded", tableName: `bank_${slug.replace(/-/g, "_")}` });
    const { bank } = await created!.json<any>();
    const questions = Array.from({ length: 1500 }, (_, i) => q({ id: String(i), stem: `Question ${i}` }));
    const source = { kind: "questions", label: "big pack", questions };

    let totalInserted = 0;
    let passes = 0;
    for (;;) {
      passes += 1;
      expect(passes).toBeLessThanOrEqual(5);
      const previewRes = await route("POST", `/v1/admin/question-banks/${bank.id}/backfill/preview`, { source });
      const { preview } = await previewRes!.json<any>();
      const appliedRes = await route("POST", `/v1/admin/question-banks/${bank.id}/backfill/apply`, { source, signature: preview.signature });
      expect(appliedRes?.status).toBe(200);
      const { applied } = await appliedRes!.json<any>();
      // The free per-pass cap is 3,000 billed rows; a pass never exceeds it
      // by more than the estimate slack of its final chunk.
      expect(applied.rowsWritten).toBeLessThanOrEqual(3000);
      expect(applied.inserted + applied.remaining).toBe(preview.insert);
      totalInserted += applied.inserted;
      if (applied.complete) break;
      expect(applied.remaining).toBeGreaterThan(0);
    }
    expect(passes).toBeGreaterThan(1);
    expect(totalInserted).toBe(1500);
    const count = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${bank.tableName}`).first<any>();
    expect(count.n).toBe(1500);
    await env.DB.prepare(`DROP TABLE ${bank.tableName}`).run();
  });

  it("requires a signature, so nothing is written blind", async () => {
    const slug = `sig-${suffix.slice(0, 8)}`;
    const created = await route("POST", "/v1/admin/question-banks", { slug, name: "Signed", tableName: `bank_${slug.replace(/-/g, "_")}` });
    const { bank } = await created!.json<any>();
    const res = await route("POST", `/v1/admin/question-banks/${bank.id}/backfill/apply`, { source: { kind: "questions", questions: [q()] } });
    expect(res?.status).toBe(400);
    expect((await res!.json<any>()).code).toBe("signature_required");
    await env.DB.prepare(`DROP TABLE ${bank.tableName}`).run();
  });
});

describe("backfill from an uploaded bundle file", () => {
  async function makeBank(tag: string) {
    const slug = `${tag}-${crypto.randomUUID().slice(0, 8)}`;
    const created = await route("POST", "/v1/admin/question-banks", { slug, name: tag, tableName: `bank_${slug.replace(/-/g, "_")}` });
    return (await created!.json<any>()).bank;
  }

  it("keys source identity by bundle: the same row id from another bundle is a different question", async () => {
    // Every bundle numbers its questions from 1. Two bundles into one bank
    // must not eat each other by id - only a re-upload of the SAME bundle
    // is a duplicate.
    const known = [{ sourceId: "1", sourceBank: "bundle_a", fingerprint: fingerprintQuestion({ stem: "Other", options: ["x"] }) }];
    const other = planBackfill([q({ id: "1", stem: "From bundle B" })], known, "bundle_b");
    expect(other.toInsert).toHaveLength(1);
    const same = planBackfill([q({ id: "1", stem: "From bundle B" })], known, "bundle_a");
    expect(same.skipped.map((s) => s.reason)).toEqual(["source_id"]);

    const bank = await makeBank("twobundles");
    const a = { kind: "questions", label: "bundle_a", platform: "DrillMed", fileName: "a.zip", format: "bundle-zip", questions: [q({ id: "1", stem: "Bundle A question" })] };
    const b = { kind: "questions", label: "bundle_b", platform: "DrillMed", fileName: "b.zip", format: "bundle-zip", questions: [q({ id: "1", stem: "Bundle B question" })] };
    for (const source of [a, b]) {
      const preview = (await (await route("POST", `/v1/admin/question-banks/${bank.id}/backfill/preview`, { source }))!.json<any>()).preview;
      expect(preview.insert).toBe(1);
      const applied = (await (await route("POST", `/v1/admin/question-banks/${bank.id}/backfill/apply`, { source, signature: preview.signature }))!.json<any>()).applied;
      expect(applied.inserted).toBe(1);
    }
    // Re-uploading bundle B is idempotent: nothing new, reported as already there.
    const again = (await (await route("POST", `/v1/admin/question-banks/${bank.id}/backfill/preview`, { source: b }))!.json<any>()).preview;
    expect(again.insert).toBe(0);
    expect(again.skipped).toBe(1);
    expect(again.target.cohortId).toBe("default");
    await env.DB.prepare(`DROP TABLE ${bank.tableName}`).run();
  });

  it("names malformed rows in the preview instead of failing the request", async () => {
    const bank = await makeBank("malformed");
    const source = {
      kind: "questions",
      label: "broken file",
      questions: [null, { id: 2, stem: 123, options: "nope", correct: "x" }, { id: 3, stem: "Fine", options: ["a", "b"], correct: [0] }, "junk"],
    };
    const res = await route("POST", `/v1/admin/question-banks/${bank.id}/backfill/preview`, { source });
    expect(res?.status).toBe(200);
    const { preview } = await res!.json<any>();
    expect(preview.insert).toBe(1);
    expect(preview.failed).toBe(3);
    expect(preview.failedSample).toHaveLength(3);
    await env.DB.prepare(`DROP TABLE ${bank.tableName}`).run();
  });

  it("refuses a source over the question cap", async () => {
    const bank = await makeBank("toomany");
    const questions = Array.from({ length: 20_001 }, (_, i) => q({ id: String(i), stem: `Q${i}` }));
    const res = await route("POST", `/v1/admin/question-banks/${bank.id}/backfill/preview`, { source: { kind: "questions", label: "huge", questions } });
    expect(res?.status).toBe(413);
    expect((await res!.json<any>()).code).toBe("too_many_questions");
    await env.DB.prepare(`DROP TABLE ${bank.tableName}`).run();
  });

  it("a scoped admin cannot backfill another cohort's bank", async () => {
    const bank = await makeBank("scoped");
    const source = { kind: "questions", label: "x", questions: [q()] };
    const preview = await route("POST", `/v1/admin/question-banks/${bank.id}/backfill/preview`, { source }, { actorBatches: ["some-other-batch"] });
    expect(preview?.status).toBe(404);
    const apply = await route("POST", `/v1/admin/question-banks/${bank.id}/backfill/apply`, { source, signature: "x" }, { actorBatches: ["some-other-batch"] });
    expect(apply?.status).toBe(404);
    await env.DB.prepare(`DROP TABLE ${bank.tableName}`).run();
  });

  it("audits the file, platform and scope an apply came from", async () => {
    const bank = await makeBank("audited");
    const source = { kind: "questions", label: "drillmed_General", platform: "DrillMed", fileName: "drillmed_General.zip", format: "bundle-zip", questions: [q({ id: "1" })] };
    const preview = (await (await route("POST", `/v1/admin/question-banks/${bank.id}/backfill/preview`, { source }))!.json<any>()).preview;
    auditCalls.length = 0;
    await route("POST", `/v1/admin/question-banks/${bank.id}/backfill/apply`, { source, signature: preview.signature });
    const entry = auditCalls.find((c) => c.action === "question_bank_backfill");
    expect(entry?.targetId).toBe(bank.id);
    expect(entry?.detail).toMatchObject({
      source: "drillmed_General",
      platform: "DrillMed",
      fileName: "drillmed_General.zip",
      format: "bundle-zip",
      cohortId: "default",
      inserted: 1,
    });
    await env.DB.prepare(`DROP TABLE ${bank.tableName}`).run();
  });
});
