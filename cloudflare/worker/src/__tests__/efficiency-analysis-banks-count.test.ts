/**
 * Efficiency round 109: the qbank-analysis bank list was the last bank
 * list still running a raw COUNT(*) — a full scan of every bank's table
 * — per bank, sequentially, on every open. The admin and student lists
 * already ride a one-minute coalesced cache (questionCount); this list
 * now reads through the same cache, in parallel.
 *
 * Counted at the D1 boundary against a real D1: 12 banks of 25
 * questions send 12 count scans on the first open and 0 on a repeat
 * open inside the window, with the same counts and estimates. Before
 * the fold the repeat open sent the same 12 scans again. The estimate
 * is a preview — starting a run still counts fresh (covered by
 * qbank-analysis-run.test.ts).
 */
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { ensureQuestionBankSchema } from "../question-banks";
import { handleQbankAnalysisRoutes, estimateRun, type AnalysisCtx } from "../qbank-analysis";

const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
const BANKS = 12;
const QUESTIONS = 25;
const clock = Date.now();

const bankId = (i: number) => `eff109-bank-${suffix}-${i}`;
const tableName = (i: number) => `bank_eff109_${suffix}_${i}`;

async function seed() {
  await ensureQuestionBankSchema(env.DB);
  for (let i = 0; i < BANKS; i++) {
    await env.DB.prepare(
      "INSERT OR REPLACE INTO question_banks (id, slug, name, db_binding, table_name, media_prefix, status, created_at, updated_at, created_by, cohort_id) VALUES (?, ?, ?, 'DB', ?, NULL, 'open', ?, ?, 'eff109-admin', 'default')",
    ).bind(bankId(i), `eff109-${suffix}-${i}`, `Eff109 bank ${i}`, tableName(i), clock + i, clock + i).run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS ${tableName(i)} (id TEXT PRIMARY KEY)`).run();
    const values = Array.from({ length: QUESTIONS }, (_, q) => `('q${q}')`).join(", ");
    await env.DB.prepare(`INSERT OR IGNORE INTO ${tableName(i)} (id) VALUES ${values}`).run();
  }
}

afterEach(async () => {
  for (let i = 0; i < BANKS; i++) {
    await env.DB.prepare("DELETE FROM question_banks WHERE id = ?").bind(bankId(i)).run();
    await env.DB.prepare(`DROP TABLE IF EXISTS ${tableName(i)}`).run();
  }
});

function route(countingDb: unknown) {
  const request = new Request("https://worker.test/v1/admin/qbank-analysis/banks");
  const ctx = {
    request,
    env: { ...env, DB: countingDb },
    url: new URL(request.url),
    origin: "https://worker.test",
    log: { requestId: suffix, info() {}, warn() {}, error() {} },
    isAdmin: true,
    userId: "eff109-admin",
    json: (payload: unknown, status = 200) => Response.json(payload, { status }),
    readJson: (req: Request) => req.json(),
    now: () => clock,
    newId: () => `run-${crypto.randomUUID()}`,
    auditLog: async () => {},
    decryptField: async () => null,
  } as unknown as AnalysisCtx;
  return handleQbankAnalysisRoutes(ctx);
}

describe("qbank-analysis bank list counts", () => {
  it("12 banks scan once, then a repeat open inside the window scans 0", async () => {
    await seed();
    let countScans = 0;
    const countingDb = {
      prepare(sql: string) {
        if (new RegExp(`SELECT COUNT\\(\\*\\) AS n FROM bank_eff109_${suffix}_`).test(sql)) countScans++;
        return (env.DB as any).prepare(sql);
      },
      batch: (statements: unknown[]) => (env.DB as any).batch(statements),
    };

    const first = (await (await route(countingDb))!.json()) as any;
    const mine = first.banks.filter((b: any) => b.id.startsWith(`eff109-bank-${suffix}-`));
    expect(mine).toHaveLength(BANKS);
    for (const bank of mine) {
      expect(bank.questions).toBe(QUESTIONS);
      expect(bank.estimate).toEqual(estimateRun(QUESTIONS));
    }
    expect(countScans).toBe(BANKS);

    // A question lands after the first open: inside the window the list
    // still reports the cached count (the same freshness the admin list
    // promises) and sends no further scan. Before the fold this open
    // re-ran all 12 COUNT(*) scans.
    await env.DB.prepare(`INSERT OR IGNORE INTO ${tableName(0)} (id) VALUES ('q-late')`).run();
    const second = (await (await route(countingDb))!.json()) as any;
    const mineAgain = second.banks.filter((b: any) => b.id.startsWith(`eff109-bank-${suffix}-`));
    expect(mineAgain).toHaveLength(BANKS);
    for (const bank of mineAgain) expect(bank.questions).toBe(QUESTIONS);
    expect(countScans).toBe(BANKS);
  });
});
