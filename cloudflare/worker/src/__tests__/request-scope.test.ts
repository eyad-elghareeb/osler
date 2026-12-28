import { describe, it, expect } from "vitest";
import { accessSettingsFrom, isPublicPath, refusalResponse, resolveGuestClaim, resolveRequestScope } from "../request-scope";
import { DEFAULT_ACCESS_POLICY } from "../cohort-context";

/**
 * The scope guard's pure half.
 *
 * The coverage half — "every route runs after the one scope resolution" — is
 * checked by `scripts/check-seam-guard.mjs`, not here: the Worker test pool runs
 * inside workerd and has no filesystem, so a test cannot read index.ts. Run it
 * with `npm run check:seam`.
 */

describe("isPublicPath", () => {
  it("lets the app shell and static assets through", () => {
    expect(isPublicPath("/")).toBe(true);
    expect(isPublicPath("/learn")).toBe(true);
    expect(isPublicPath("/_next/static/chunk.js")).toBe(true);
    expect(isPublicPath("/assets/logo.svg")).toBe(true);
  });

  it("lets the routes that must answer before anyone signs in", () => {
    expect(isPublicPath("/v1/health")).toBe(true);
    expect(isPublicPath("/v1/config")).toBe(true);
    // Documented public sheet, and the same tree /v1/config already embeds:
    // without this line the handler below it is unreachable anonymously.
    expect(isPublicPath("/v1/curriculum")).toBe(true);
    expect(isPublicPath("/v1/instance/modules")).toBe(true);
    expect(isPublicPath("/v1/auth/login")).toBe(true);
    expect(isPublicPath("/v1/auth/register")).toBe(true);
    expect(isPublicPath("/v1/guest/token")).toBe(true);
    // The Turnstile guest door: a fresh guest holds no credential yet, so
    // without this the seam answered 401 no_identity before the handler
    // that mints their first credential could ever run.
    expect(isPublicPath("/v1/guest/verify")).toBe(true);
    expect(isPublicPath("/c/4/v1/guest/verify")).toBe(true);
    expect(isPublicPath("/v1/guest/renew")).toBe(true);
    expect(isPublicPath("/v1/webhooks/stream")).toBe(true);
    // The MCP OAuth surface is exempt explicitly: the token endpoint mints
    // an identity and has none of its own to scope.
    expect(isPublicPath("/v1/mcp/oauth/token")).toBe(true);
    expect(isPublicPath("/v1/mcp/oauth/register")).toBe(true);
    expect(isPublicPath("/v1/mcp/oauth/authorize")).toBe(true);
    // Requesting access is pre-auth: the asker has no identity to scope.
    // Safe only while the handler keeps Turnstile + rate limit + the
    // uniform duplicate answer (request-scope.ts).
    expect(isPublicPath("/v1/access/request")).toBe(true);
    expect(isPublicPath("/c/4/v1/access/request")).toBe(true);
  });

  it("needs a scope for everything else, including content and search", () => {
    expect(isPublicPath("/v1/content/qbank/x.json")).toBe(false);
    expect(isPublicPath("/v1/content-manifests/qbank")).toBe(false);
    expect(isPublicPath("/v1/search")).toBe(false);
    expect(isPublicPath("/v1/sync")).toBe(false);
    expect(isPublicPath("/v1/me/cohort")).toBe(false);
    expect(isPublicPath("/v1/admin/cohorts")).toBe(false);
    // MCP, realtime and support are NOT public: their credentials are
    // classified centrally by the seam (seam-identities.ts), not exempted.
    expect(isPublicPath("/v1/mcp")).toBe(false);
    expect(isPublicPath("/v1/mcp/upload")).toBe(false);
    expect(isPublicPath("/v1/realtime")).toBe(false);
    expect(isPublicPath("/v1/support/threads/thread-1")).toBe(false);
    // The exam-asset door is NOT exempt raw: its handler reads env.CONTENT
    // with database keys, so the ?t= ticket is classified as an account by
    // the seam instead.
    expect(isPublicPath("/v1/exams/exam-1/assets/images/a.png")).toBe(false);
  });

  it("keeps the handler-less public paths exact, never a prefix", () => {
    // `/v1/guest/renew` and `/v1/instance/modules` are listed public with no
    // handler behind them yet (request-scope.ts says why each stays). The
    // listing is an exact path, so a sibling or a child of either is an
    // ordinary scoped path: the exemption cannot be stretched into a family
    // by naming a longer path.
    expect(isPublicPath("/v1/guest/renewXYZ")).toBe(false);
    expect(isPublicPath("/v1/guest/renew/extra")).toBe(false);
    expect(isPublicPath("/v1/instance/modulesXYZ")).toBe(false);
    expect(isPublicPath("/v1/instance/modules/extra")).toBe(false);
    expect(isPublicPath("/v1/instance")).toBe(false);
  });

  it("answers the same with or without the scope segments", () => {
    expect(isPublicPath("/c/4/s/7/v1/health")).toBe(true);
    expect(isPublicPath("/c/4/v1/content/qbank/x.json")).toBe(false);
    expect(isPublicPath("/c/4/s/7/v1/search")).toBe(false);
  });
});

describe("refusalResponse", () => {
  it("tells a client what kind of refusal it got", () => {
    expect(refusalResponse("no_identity").status).toBe(401);
    expect(refusalResponse("no_membership").status).toBe(403);
    expect(refusalResponse("cohort_forbidden").status).toBe(403);
    expect(refusalResponse("semester_forbidden").status).toBe(403);
    expect(refusalResponse("cohort_unknown").status).toBe(404);
    expect(refusalResponse("email_unverified").status).toBe(403);
    const limited = refusalResponse("rate_limited");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
  });

  it("carries the machine-readable code and is never cached", () => {
    const response = refusalResponse("email_unverified");
    expect(response.headers.get("cache-control")).toBe("no-store");
    return response.json().then((body) => {
      expect(body.code).toBe("email_unverified");
      expect(typeof body.error).toBe("string");
    });
  });
});

/**
 * The guest claim: what a guest credential may be minted for.
 *
 * This is the one place a batch or a semester becomes a claim the content gate
 * trusts on its own, so the rules that matter are tested here rather than at the
 * endpoints: a guest may name any batch that is open to guests, a closed batch
 * refuses instead of handing back a different one, and a semester has to exist
 * in that batch and be open too.
 */
describe("resolveGuestClaim", () => {
  type Row = {
    cohort_id: string; cohort_guest_open: number | null; cohort_status: string | null;
    semester_id: string | null; semester_guest_open: number | null; semester_status: string | null;
  };
  /** A D1 stub that answers the one joined lookup, and records that it ran. */
  const envWith = (row: Row | null) => {
    const calls: unknown[][] = [];
    return {
      calls,
      env: {
        DB: {
          prepare: () => ({
            bind: (...args: unknown[]) => {
              calls.push(args);
              return { first: async () => row };
            },
          }),
        },
      } as any,
    };
  };
  const openBatch = (id: string, semester?: { id: string; open?: number; status?: string }): Row => ({
    cohort_id: id, cohort_guest_open: 1, cohort_status: "active",
    semester_id: semester?.id ?? null,
    semester_guest_open: semester ? semester.open ?? 1 : null,
    semester_status: semester ? semester.status ?? "active" : null,
  });
  const base = { instanceCohort: "batch-a", namedCohort: null, namedSemester: null, carriedCohort: null, carriedSemester: null };

  it("lets a guest name another batch, because the picker is theirs", async () => {
    const { env } = envWith(openBatch("batch-b"));
    const claim = await resolveGuestClaim(env, { ...base, namedCohort: "batch-b" });
    expect(claim).toEqual({ ok: true, cohort: "batch-b", semester: null });
  });

  it("refuses a batch that is closed to guests instead of substituting one", async () => {
    const { env } = envWith({ ...openBatch("batch-b"), cohort_guest_open: 0 });
    expect(await resolveGuestClaim(env, { ...base, namedCohort: "batch-b" })).toEqual({ ok: false, code: "cohort_guest_closed" });
  });

  it("refuses a batch that does not exist", async () => {
    const { env } = envWith(null);
    expect(await resolveGuestClaim(env, { ...base, namedCohort: "batch-z" })).toEqual({ ok: false, code: "cohort_unknown" });
  });

  it("takes the instance's batch when a fresh guest names none, after one registry read", async () => {
    // Naming none is still a FIRST claim on the instance batch: the guest
    // holds no credential carrying it, so it is checked like a named one.
    // Omitting the name must not be a way around a closed default batch.
    const { env, calls } = envWith(openBatch("batch-a"));
    expect(await resolveGuestClaim(env, base)).toEqual({ ok: true, cohort: "batch-a", semester: null });
    expect(calls).toEqual([[null, "batch-a"]]);
  });

  it("refuses a fresh unnamed guest when the instance's batch is closed or archived", async () => {
    for (const row of [{ ...openBatch("batch-a"), cohort_guest_open: 0 }, { ...openBatch("batch-a"), cohort_status: "archived" }]) {
      const { env, calls } = envWith(row);
      expect(await resolveGuestClaim(env, base)).toEqual({ ok: false, code: "cohort_guest_closed" });
      expect(calls).toHaveLength(1);
    }
  });

  it("refuses a fresh unnamed guest when the instance's batch is not in the registry", async () => {
    const { env } = envWith(null);
    expect(await resolveGuestClaim(env, base)).toEqual({ ok: false, code: "cohort_unknown" });
  });

  it("accepts a semester the registry opens to guests", async () => {
    const { env } = envWith(openBatch("batch-a", { id: "sem-7" }));
    expect(await resolveGuestClaim(env, { ...base, namedSemester: "sem-7" })).toEqual({ ok: true, cohort: "batch-a", semester: "sem-7" });
  });

  it("refuses a semester that is closed, archived, or in another batch", async () => {
    for (const row of [openBatch("batch-a", { id: "sem-9", open: 0 }), openBatch("batch-a", { id: "sem-9", status: "archived" }), openBatch("batch-a")]) {
      const { env } = envWith(row);
      expect(await resolveGuestClaim(env, { ...base, namedSemester: "sem-9" })).toEqual({ ok: false, code: "semester_unknown" });
    }
  });

  it("keeps a claim the credential already carries without a second read", async () => {
    // The stub would answer null; a carried claim must not consult it at all.
    const { env, calls } = envWith(null);
    const claim = await resolveGuestClaim(env, { ...base, carriedCohort: "batch-b", carriedSemester: "sem-7" });
    expect(claim).toEqual({ ok: true, cohort: "batch-b", semester: "sem-7" });
    expect(calls).toHaveLength(0);
  });

  it("renews a carried claim on the instance's batch without a read, even unnamed", async () => {
    // The renewal grace the fresh-mint check must not eat: a credential
    // minted before the default batch closed keeps renewing until it
    // lapses, exactly as a named carried claim does. The stub answering
    // null proves the registry is never consulted.
    const { env, calls } = envWith(null);
    expect(await resolveGuestClaim(env, { ...base, carriedCohort: "batch-a" })).toEqual({ ok: true, cohort: "batch-a", semester: null });
    expect(calls).toHaveLength(0);
  });
});

/**
 * The D1 policy row in the shape the access helpers read.
 *
 * The two shapes differ field by field, and a silent mismatch is either a guest
 * door that should be shut or an email requirement that should not be there.
 * So the mapping is pinned: each field, in both directions.
 */
describe("accessSettingsFrom", () => {
  it("maps every field the helpers read", () => {
    const mapped = accessSettingsFrom({
      accessMode: "invite",
      guests: "closed",
      requestsOpen: true,
      requireEmail: true,
      requireEmailVerified: true,
      guestRenewalDays: 30,
    });
    expect(mapped).toEqual({
      mode: "invite",
      guestsAllowed: false,
      requestsOpen: true,
      emailRequired: true,
      guestRenewalDays: 30,
    });
  });

  it("reads an open policy as guests allowed", () => {
    expect(accessSettingsFrom(DEFAULT_ACCESS_POLICY)).toEqual({
      mode: "open",
      guestsAllowed: true,
      requestsOpen: false,
      emailRequired: false,
      guestRenewalDays: null,
    });
  });

  it("does not carry requireEmailVerified, which is a gate on accounts, not an access setting", () => {
    const mapped = accessSettingsFrom({ ...DEFAULT_ACCESS_POLICY, requireEmailVerified: true });
    expect(Object.keys(mapped).sort()).toEqual(["emailRequired", "guestRenewalDays", "guestsAllowed", "mode", "requestsOpen"]);
  });
});

/**
 * The policy read is not on the public path.
 *
 * It used to run for every request, before the allowlist, with no error
 * handling — so on a database that had not applied this chain, every request
 * 500'd, `/v1/health` included. A health endpoint that depends on a table read
 * is not a health endpoint: on deploy day it is the difference between "the
 * instance is down" and "the instance is up and telling you what is wrong".
 */
describe("a database that cannot answer", () => {
  const brokenEnv = () => {
    let reads = 0;
    return {
      reads: () => reads,
      env: {
        DB: {
          prepare: () => {
            reads += 1;
            throw new Error("D1_ERROR: no such table: instance_settings");
          },
        },
      } as any,
    };
  };

  it("answers a public route without reading the policy at all", async () => {
    const { env, reads } = brokenEnv();
    const url = new URL("https://worker.example/v1/health");
    const scope = await resolveRequestScope({ request: new Request(url), env, url, session: async () => null });
    expect(scope).toEqual({ ok: true, kind: "public" });
    expect(reads()).toBe(0);
  });

  it("still refuses a scoped route, with a status that is not 500", async () => {
    const { env } = brokenEnv();
    const url = new URL("https://worker.example/v1/content/qbank/a.json");
    const scope = await resolveRequestScope({ request: new Request(url), env, url, session: async () => null });
    expect(scope.ok).toBe(false);
    // Anonymous with no credential: refused before anything is read. The point
    // is that the answer is a refusal, not an exception.
    expect(scope).toMatchObject({ ok: false, code: "no_identity" });
  });

  it("maps an unreadable policy to a 503, never to a default that opens a door", () => {
    expect(refusalResponse("policy_unavailable").status).toBe(503);
  });

  it("does not tell a signed-in reader they are signed out when the scope read fails", async () => {
    // The reader resolves (the session is good), then the membership read throws
    // — a database missing a scope table, which is what the whole worker suite
    // looked like before the fixtures carried the schema. Answering 401 here
    // sends the app to a login form that cannot fix a database; the honest
    // answer is a failure, and a 503.
    const { env } = brokenEnv();
    const url = new URL("https://worker.example/v1/account/export");
    const scope = await resolveRequestScope({
      request: new Request(url),
      env,
      url,
      session: async () => ({ user: { id: "u1", role: "student" }, sessionId: "s1" }),
    });
    expect(scope).toMatchObject({ ok: false, code: "scope_unavailable" });
    expect(refusalResponse("scope_unavailable").status).toBe(503);
  });

  it("does not demote a reader to anonymous when the session read itself throws", async () => {
    // requestReader used to catch every failure into ANONYMOUS_READER, so a
    // session lookup that threw (D1 down, a missing table) answered
    // 401 no_identity to a signed-in reader. A credential that merely does
    // not verify still resolves to anonymous; a thrown read is a failure.
    const { env } = brokenEnv();
    const url = new URL("https://worker.example/v1/account/export");
    const scope = await resolveRequestScope({
      request: new Request(url),
      env,
      url,
      session: async () => { throw new Error("D1_ERROR: no such table: sessions"); },
    });
    expect(scope).toMatchObject({ ok: false, code: "scope_unavailable" });
  });
});
