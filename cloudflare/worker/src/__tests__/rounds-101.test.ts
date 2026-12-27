/**
 * Round 101: the admin/support list windows round 99 did not reach
 * must refuse, not clamp — and the numeric query doors beside them
 * must refuse a reinterpreted spelling.
 *
 * Round 99 closed the analytics panels, the question-bank lists and
 * the qbank-analysis flags list, but the audit log, the ticket queue,
 * the users list (accounts and guests), the admin content list and
 * the student's support-thread list still read page/limit through
 * clampInt/clampPageSize: limit=garbage answered the default,
 * limit=9999 the cap, page=1.9 page 1 — all ok, all a different
 * window than the one asked for, and the users/content lists still
 * paid their scans for the clamped window. Beside them, the audit
 * from/to bounds and the multipart partNumber went through Number(),
 * so from=1e3, to=0x10 and partNumber=1e1 were silently read as
 * 1000, 16 and part 10, and the support cursor's stamp likewise
 * accepted 1e12 for a cursor this route never minted.
 *
 * Absent keeps each door's default and a canonical in-range integer
 * is honoured; every other present spelling is a 400 before any scan
 * or write. No UI strings, so no Arabic translation is owed.
 * Webhook dispatcher remains deferred.
 */
import { describe, expect, it } from "vitest";
import { handleAdmin } from "../admin";
import { handleSupportThreadsList } from "../support";

const origin = "https://worker.test";
const log = { requestId: "r101", info() {}, warn() {}, error() {} } as any;
const session = {
  sessionId: "s1",
  user: {
    id: "r101-admin", username: "r101", display_name: "R101",
    email: null, role: "admin", cohort_id: null, created_at: 0, updated_at: 0,
  },
} as any;

async function admin(method: string, path: string, env: any = {}) {
  const request = new Request(`${origin}${path}`, { method });
  // An empty env proves the refusal lands before any scan or write:
  // a door that got past validation would throw on the missing DB
  // binding instead of answering.
  const res = await handleAdmin(request, env as any, session, new URL(request.url), origin, log, {} as any);
  return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any };
}

const BAD_WINDOWS = ["", "garbage", "0", "-5", "2.5", "1e3", " 20", "+20", "020"];

describe("admin list windows refuse, never clamp", () => {
  it("refuses a present-but-unusable page/limit on audit, tickets, users and content", async () => {
    for (const path of ["/v1/admin/audit", "/v1/admin/tickets", "/v1/admin/users", "/v1/admin/content"]) {
      for (const name of ["page", "limit"]) {
        for (const bad of [...BAD_WINDOWS, name === "limit" ? "101" : "100001"]) {
          const res = await admin("GET", `${path}?${name}=${encodeURIComponent(bad)}`);
          expect(res.status, `${path}?${name}=${JSON.stringify(bad)}`).toBe(400);
          expect(res.json.error, `${path}?${name}=${JSON.stringify(bad)}`).toContain(
            name === "limit" ? "limit must be an integer from 1 to 100" : "page must be an integer from 1 to 100000",
          );
        }
      }
    }
  });

  it("refuses a present-but-unusable guest window on the users list", async () => {
    for (const [name, message, over] of [
      ["guestPage", "guestPage must be an integer from 1 to 100000", "100001"],
      ["guestLimit", "guestLimit must be an integer from 1 to 100", "101"],
    ] as const) {
      for (const bad of [...BAD_WINDOWS, over]) {
        const res = await admin("GET", `/v1/admin/users?${name}=${encodeURIComponent(bad)}`);
        expect(res.status, `${name}=${JSON.stringify(bad)}`).toBe(400);
        expect(res.json.error).toContain(message);
      }
    }
  });

  it("refuses a reinterpreted audit date bound", async () => {
    for (const name of ["from", "to"]) {
      for (const bad of ["1e3", "0x10", "+5", " 5", "5.0", "-1", "garbage"]) {
        const res = await admin("GET", `/v1/admin/audit?${name}=${encodeURIComponent(bad)}`);
        expect(res.status, `${name}=${JSON.stringify(bad)}`).toBe(400);
        expect(res.json.error).toContain("from and to must be non-negative ms-epoch integers");
      }
    }
  });

  it("refuses a reinterpreted multipart partNumber before any upload lookup", async () => {
    for (const bad of ["1e1", "0x2", "+2", " 2", "2.0", "02", "", "garbage", "0", "-1"]) {
      const res = await admin(
        "PUT",
        `/v1/admin/content/upload-multipart/part?key=${encodeURIComponent("content-staging/r101.bin")}&uploadId=r101&partNumber=${encodeURIComponent(bad)}`,
        // A CONTENT stub passes the storage gate; the refusal must
        // still land before the upload lookup touches the DB.
        { CONTENT: {} },
      );
      expect(res.status, `partNumber=${JSON.stringify(bad)}`).toBe(400);
      expect(res.json.error).toContain("partNumber must be an integer between 1 and");
    }
  });
});

describe("support thread window refuses, never clamps", () => {
  async function threads(path: string) {
    const request = new Request(`${origin}${path}`);
    const res = await handleSupportThreadsList(request, {} as any, session, origin, log);
    return { status: res.status, json: (await res.json().catch(() => null)) as any };
  }

  it("refuses a present-but-unusable limit before any scan", async () => {
    for (const bad of [...BAD_WINDOWS, "51"]) {
      const res = await threads(`/v1/support/threads?limit=${encodeURIComponent(bad)}`);
      expect(res.status, `limit=${JSON.stringify(bad)}`).toBe(400);
      expect(res.json.error).toContain("limit must be an integer from 1 to 50");
    }
  });

  it("refuses a reinterpreted cursor stamp", async () => {
    for (const bad of ["1e12:abc", "0x10:abc", "+5:abc", " 5:abc", "5.0:abc", "05:abc"]) {
      const res = await threads(`/v1/support/threads?cursor=${encodeURIComponent(bad)}`);
      expect(res.status, `cursor=${JSON.stringify(bad)}`).toBe(400);
      expect(res.json.error).toContain("Invalid cursor");
    }
  });
});
