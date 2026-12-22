import { describe, expect, it } from "vitest";
import { lookupRef, parseRefQuery } from "../ref-lookup";

/**
 * Exact-number search: what "1042" means.
 *
 * The stored numbers are bare, so a typed number is ambiguous between a
 * question and a ticket on purpose. What is pinned here:
 *
 *   - a bare number looks in both spaces and comes back labelled;
 *   - a Q/T prefix narrows it without being required;
 *   - ordinary text never takes this path;
 *   - a withdrawn pack is not a hit even when the index still lists it;
 *   - a paid pack the caller cannot open is not a hit either;
 *   - "could not read the index" is not "no such number".
 */

const MANIFEST = (packs: Array<{ uid: string; title: string; path: string }>) => JSON.stringify({
  items: packs.map((p) => ({ uid: p.uid, title: p.title, type: "quiz", path: p.path, files: ["questions.json"], images: [], items: [] })),
});

const INDEX = (entries: Record<string, [string, string]>) => JSON.stringify({ version: 1, entries });

/** A fake env: an R2 map and a D1 that answers the one ticket query. */
function fakeEnv(options: {
  objects?: Record<string, string>;
  ticket?: { id: string; ticket_no: number; subject: string; status: string; created_at: number } | null;
  dbFails?: boolean;
  indexFails?: boolean;
}) {
  const objects = options.objects ?? {};
  return {
    CONTENT: {
      async get(key: string) {
        if (options.indexFails && key.endsWith("qid-index.json")) throw new Error("r2 down");
        const text = objects[key];
        if (text === undefined) return null;
        return { size: text.length, async text() { return text; } };
      },
    },
    DB: {
      prepare(sql: string) {
        return {
          bind() {
            return {
              async first() {
                if (options.dbFails) throw new Error("no such column: ticket_no");
                if (!sql.includes("ticket_no")) return null;
                return options.ticket ?? null;
              },
            };
          },
        };
      },
    },
  } as any;
}

const QBANK = "qbank";

describe("parseRefQuery", () => {
  it("reads a bare number as a reference in both spaces", () => {
    expect(parseRefQuery("1042")).toEqual({ kind: "any", number: 1042 });
    expect(parseRefQuery("  1042 ")).toEqual({ kind: "any", number: 1042 });
  });

  it("lets Q and T narrow it", () => {
    expect(parseRefQuery("Q1042")).toEqual({ kind: "question", number: 1042 });
    expect(parseRefQuery("Q-1042")).toEqual({ kind: "question", number: 1042 });
    expect(parseRefQuery("t-1042")).toEqual({ kind: "ticket", number: 1042 });
  });

  it("parses a number written with its word, and the word picks the space", () => {
    expect(parseRefQuery("سؤال 1042")).toEqual({ kind: "question", number: 1042 });
    expect(parseRefQuery("تذكرة 1042")).toEqual({ kind: "ticket", number: 1042 });
    expect(parseRefQuery("Question 1042")).toEqual({ kind: "question", number: 1042 });
    expect(parseRefQuery("Ticket 1042")).toEqual({ kind: "ticket", number: 1042 });
    expect(parseRefQuery("سؤال ألف")).toBeNull();
  });

  it("leaves ordinary text to text search", () => {
    for (const text of ["", "1042a", "page 1042", "AR-Q-001", "007", "0", "heart failure"]) {
      expect(parseRefQuery(text)).toBeNull();
    }
  });
});

describe("lookupRef", () => {
  const objects = {
    [`content-files/${QBANK}/qid-index.json`]: INDEX({ "1042": ["cardiology/acute-coronary", "q-ac-001"] }),
    [`content-manifests/${QBANK}/manifest.json`]: MANIFEST([
      { uid: "uid-ac", title: "Acute coronary syndromes", path: "cardiology/acute-coronary" },
    ]),
  };

  it("resolves a question number to its pack and item, labelled", async () => {
    const out = await lookupRef(fakeEnv({ objects }), { input: "1042", categories: [QBANK] });
    expect(out.incomplete).toBe(false);
    expect(out.questions).toEqual([
      {
        kind: "question",
        category: QBANK,
        packUid: "uid-ac",
        packTitle: "Acute coronary syndromes",
        path: "cardiology/acute-coronary",
        itemId: "q-ac-001",
        qid: "1042",
        number: 1042,
      },
    ]);
    expect(out.tickets).toEqual([]);
  });

  it("returns both kinds for a bare number, and neither guesses", async () => {
    const ticket = { id: "t-1", ticket_no: 1042, subject: "Wrong answer key", status: "open", created_at: 1 };
    const out = await lookupRef(fakeEnv({ objects, ticket }), { input: "1042", categories: [QBANK], userId: "u-1" });
    expect(out.questions).toHaveLength(1);
    expect(out.tickets).toEqual([
      { kind: "ticket", ticketId: "t-1", ticketNo: 1042, subject: "Wrong answer key", status: "open", createdAt: 1 },
    ]);
  });

  it("a Q prefix skips tickets and a T prefix skips questions", async () => {
    const ticket = { id: "t-1", ticket_no: 1042, subject: "s", status: "open", created_at: 1 };
    const asQuestion = await lookupRef(fakeEnv({ objects, ticket }), { input: "Q1042", categories: [QBANK], userId: "u-1" });
    expect(asQuestion.tickets).toEqual([]);
    const asTicket = await lookupRef(fakeEnv({ objects, ticket }), { input: "T1042", categories: [QBANK], userId: "u-1" });
    expect(asTicket.questions).toEqual([]);
    expect(asTicket.tickets).toHaveLength(1);
  });

  it("never returns another user's ticket", async () => {
    const out = await lookupRef(fakeEnv({ objects, ticket: null }), { input: "1042", categories: [QBANK], userId: "u-2" });
    expect(out.tickets).toEqual([]);
    // A guest has no searchable ticket space at all.
    const guest = await lookupRef(fakeEnv({ objects, ticket: { id: "t", ticket_no: 1042, subject: "", status: "", created_at: 1 } }), {
      input: "1042",
      categories: [QBANK],
      userId: null,
    });
    expect(guest.tickets).toEqual([]);
  });

  it("a withdrawn pack is not a hit, even while the index still lists it", async () => {
    const env = fakeEnv({
      objects: {
        [`content-files/${QBANK}/qid-index.json`]: objects[`content-files/${QBANK}/qid-index.json`],
        [`content-manifests/${QBANK}/manifest.json`]: MANIFEST([]),
      },
    });
    const out = await lookupRef(env, { input: "1042", categories: [QBANK] });
    expect(out.questions).toEqual([]);
    expect(out.incomplete).toBe(false);
  });

  it("a blocked paid pack is not a hit", async () => {
    const out = await lookupRef(fakeEnv({ objects }), { input: "1042", categories: [QBANK], blockedPacks: new Set(["uid-ac"]) });
    expect(out.questions).toEqual([]);
  });

  it("an unreadable index makes the answer incomplete, not empty", async () => {
    const out = await lookupRef(fakeEnv({ objects, indexFails: true }), { input: "1042", categories: [QBANK] });
    expect(out.questions).toEqual([]);
    expect(out.incomplete).toBe(true);
  });

  it("a database without the counter says incomplete rather than no ticket", async () => {
    const out = await lookupRef(fakeEnv({ objects, dbFails: true }), { input: "1042", categories: [QBANK], userId: "u-1" });
    expect(out.tickets).toEqual([]);
    expect(out.incomplete).toBe(true);
  });

  it("a number nobody has is an answer, not a failure", async () => {
    const out = await lookupRef(fakeEnv({ objects }), { input: "999999", categories: [QBANK] });
    expect(out.questions).toEqual([]);
    expect(out.tickets).toEqual([]);
    expect(out.incomplete).toBe(false);
  });
});
