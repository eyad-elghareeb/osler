import { describe, expect, it } from "vitest";
import { handleQuestionBankRoutes } from "../question-banks";

// Round 116: a question-bank PATCH must land on the row it read.
//
// updateBank fills every absent field from the row it read (absent status
// keeps the stored status, absent paidPackId keeps the gate, absent
// semesterId keeps the narrowing) and then wrote all four columns back
// with a bare UPDATE ... WHERE id = ?. An edit landing between the read
// and the write was silently overwritten by the stale snapshot: a
// name-only PATCH racing an admin closing the bank and putting it behind
// a paid pack reopened it to the whole cohort, ungated, answering ok —
// and audited the reopening as this admin's update.
//
// The write is now guarded on the snapshot it read (status, name, paid
// pack, semester, updated_at); a row that moved under it changes zero
// rows and the PATCH answers 409 with nothing written and no audit.
//
// No new user-facing strings, so no Arabic translation is owed.
// Webhook dispatcher remains deferred; main/osler-mu61 untouched.

type Row = Record<string, unknown>;

function makeBank(race?: (row: Row) => void) {
  const row: Row = {
    id: "bank-1",
    slug: "cardio",
    name: "Cardiology",
    db_binding: "DB",
    table_name: "bank_cardio",
    media_prefix: null,
    status: "open",
    cohort_id: "default",
    paid_pack_id: null,
    semester_id: null,
    created_by: "admin-1",
    created_at: 1_000,
    updated_at: 1_000,
  };
  const audits: string[] = [];
  let raced = false;

  // A minimal D1 stand-in that evaluates the UPDATE's own WHERE clause
  // against the live row, so the test proves the guard the SQL carries
  // rather than a guard the fake invents.
  const statement = (sql: string, args: unknown[]) => ({
    first: async () => (/FROM question_banks WHERE id = \?/i.test(sql) ? { ...row } : null),
    all: async () => ({ results: [] }),
    run: async () => {
      if (!/^UPDATE question_banks SET /i.test(sql)) return { meta: { changes: 1 } };
      if (race && !raced) {
        raced = true;
        race(row); // the other admin's edit lands after our read
      }
      const [, setClause, whereClause] = sql.match(/^UPDATE question_banks SET (.+?) WHERE (.+)$/i) ?? [];
      const setCols = [...setClause.matchAll(/(\w+) = \?/g)].map((m) => m[1]);
      const conditions = [...whereClause.matchAll(/(\w+) (=|IS|!=) \?/gi)];
      let bind = setCols.length;
      for (const [, col, op] of conditions) {
        const want = args[bind++];
        const have = row[col] ?? null;
        const equal = have === (want ?? null);
        if (op === "!=" ? equal : !equal) return { meta: { changes: 0 } };
      }
      setCols.forEach((col, i) => {
        row[col] = args[i];
      });
      return { meta: { changes: 1 } };
    },
  });
  const db = {
    prepare: (sql: string) => {
      const stmt: any = statement(sql, []);
      stmt.bind = (...args: unknown[]) => statement(sql, args);
      return stmt;
    },
  };

  const patch = async (body: unknown) => {
    const request = new Request("https://worker.test/v1/admin/question-banks/bank-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const res = await handleQuestionBankRoutes({
      request,
      env: { DB: db },
      url: new URL(request.url),
      origin: "https://worker.test",
      log: { requestId: "r116" },
      isAdmin: true,
      userId: "admin-1",
      json: (payload: unknown, status = 200) => Response.json(payload as any, { status }),
      readJson: (req: Request) => req.json(),
      r2Get: async () => null,
      auditLog: async (_env: unknown, _user: string, action: string) => void audits.push(action),
      now: () => 3_000,
      newId: () => "bank-new",
      cohort: "default",
      cohortDefault: "default",
    } as any);
    return { status: res!.status, body: await res!.json<any>() };
  };
  return { row, audits, patch };
}

describe("question-bank PATCH must land on the row it read", () => {
  it("a name-only edit racing a close + paid gate does not reopen the bank", async () => {
    const { row, audits, patch } = makeBank((r) => {
      r.status = "closed";
      r.paid_pack_id = "qbank/cardio";
      r.updated_at = 2_000;
    });
    const res = await patch({ name: "Cardiology II" });
    expect(res.status).toBe(409);
    expect(row.status).toBe("closed");
    expect(row.paid_pack_id).toBe("qbank/cardio");
    expect(row.name).toBe("Cardiology");
    expect(audits).not.toContain("question_bank_update");
  });

  it("a status edit racing a semester narrowing does not widen the bank", async () => {
    const { row, audits, patch } = makeBank((r) => {
      r.semester_id = "sem-9";
      r.updated_at = 2_000;
    });
    const res = await patch({ status: "closed" });
    expect(res.status).toBe(409);
    expect(row.semester_id).toBe("sem-9");
    expect(row.status).toBe("open");
    expect(audits).not.toContain("question_bank_update");
  });

  it("a same-millisecond race is still caught by the snapshot fields", async () => {
    // updated_at alone cannot tell these apart: the closing edit landed
    // in the same millisecond the row was stamped with.
    const { row, patch } = makeBank((r) => {
      r.status = "closed";
    });
    const res = await patch({ name: "Cardiology II" });
    expect(res.status).toBe(409);
    expect(row.status).toBe("closed");
    expect(row.name).toBe("Cardiology");
  });

  it("an unraced PATCH still lands, absent fields kept", async () => {
    const { row, audits, patch } = makeBank();
    const res = await patch({ name: "Cardiology II" });
    expect(res.status).toBe(200);
    expect(row.name).toBe("Cardiology II");
    expect(row.status).toBe("open");
    expect(row.paid_pack_id).toBeNull();
    expect(row.updated_at).toBe(3_000);
    expect(audits).toContain("question_bank_update");
  });

  it("an unraced explicit gate + close still lands", async () => {
    const { row, patch } = makeBank();
    const res = await patch({ status: "closed", paidPackId: "qbank/cardio" });
    expect(res.status).toBe(200);
    expect(row.status).toBe("closed");
    expect(row.paid_pack_id).toBe("qbank/cardio");
  });
});
