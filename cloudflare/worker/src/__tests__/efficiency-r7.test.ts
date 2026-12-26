/**
 * Efficiency round 7 — the last single-slot memos on student hot paths.
 *
 * Rounds 4–6 coalesced the TTL memos that already had a Map. Three hot
 * memos still had the older shape: one slot for the whole isolate and no
 * in-flight sharing, so they only helped when one scope asked twice in a
 * row with nobody else asking at the same time:
 *
 * 1. Access policy: read on every scoped request, memoised 30s — but a
 *    cold-isolate burst each ran the same D1 point read.
 * 2. Content version: polled by every connected client, memoised 10s in
 *    ONE slot keyed by scope — two cohorts (or semesters) alternating
 *    evicted each other on every poll, and a burst each paid an R2 GET.
 * 3. Published pack sets: the search withdrawal filter re-read and
 *    re-parsed every category manifest per concurrent search on a cold
 *    isolate, and alternating cohorts thrashed the single slot.
 *
 * Each test counts the underlying D1/R2 reads. Before the fix the bursts
 * below cost ten reads and the alternating scopes cost one read per poll.
 */
import { describe, expect, it } from "vitest";
import { loadAccessPolicy } from "../request-scope";
import { readContentVersion } from "../content";
import { clearPublishedCache, searchContent } from "../search-index";

const suffix = crypto.randomUUID().slice(0, 8);
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const BURST = 10;

describe("access policy memo coalesces a cold burst", () => {
  it("ten concurrent scoped requests run one D1 read, not ten", async () => {
    let reads = 0;
    const env = {
      DB: {
        prepare: () => ({
          first: async () => {
            reads += 1;
            await delay(20);
            return { access_mode: "open", guests: "open", requests_open: 1, require_email: 0, require_email_verified: 0, guest_renewal_days: null };
          },
        }),
      },
    } as any;
    const nowMs = Date.now();
    const answers = await Promise.all(
      Array.from({ length: BURST }, () => loadAccessPolicy(env, nowMs)),
    );
    for (const policy of answers) expect(policy?.guests).toBe("open");
    expect(reads).toBe(1);
    // Warm: still one.
    await loadAccessPolicy(env, nowMs + 1_000);
    expect(reads).toBe(1);
  });

  it("a failed policy read is shared by the burst and retried after it", async () => {
    let reads = 0;
    const env = {
      DB: {
        prepare: () => ({
          first: async () => {
            reads += 1;
            await delay(10);
            throw new Error("no such table: instance_settings");
          },
        }),
      },
    } as any;
    const nowMs = Date.now();
    await Promise.all(Array.from({ length: BURST }, () => loadAccessPolicy(env, nowMs)));
    expect(reads).toBe(1);
    await loadAccessPolicy(env, nowMs);
    expect(reads).toBe(2);
  });
});

describe("content version memo is per scope and coalesced", () => {
  function versionEnv(cohort: string, gets: { n: number }) {
    return {
      COHORT: cohort,
      SEMESTER: null,
      CONTENT: {
        get: async () => {
          gets.n += 1;
          await delay(20);
          const text = JSON.stringify({ version: `v-${cohort}` });
          return { size: text.length, text: async () => text };
        },
      },
    } as any;
  }

  it("ten concurrent polls of one scope pay one R2 get", async () => {
    const gets = { n: 0 };
    const env = versionEnv(`eff7-burst-${suffix}`, gets);
    const answers = await Promise.all(
      Array.from({ length: BURST }, () => readContentVersion(env)),
    );
    for (const v of answers) expect(v).toBe(`v-eff7-burst-${suffix}`);
    expect(gets.n).toBe(1);
  });

  it("alternating cohorts do not evict each other", async () => {
    const getsA = { n: 0 };
    const getsB = { n: 0 };
    const a = versionEnv(`eff7-a-${suffix}`, getsA);
    const b = versionEnv(`eff7-b-${suffix}`, getsB);
    for (let i = 0; i < 5; i++) {
      expect(await readContentVersion(a)).toBe(`v-eff7-a-${suffix}`);
      expect(await readContentVersion(b)).toBe(`v-eff7-b-${suffix}`);
    }
    expect(getsA.n).toBe(1);
    expect(getsB.n).toBe(1);
  });
});

describe("published pack sets coalesce and survive alternating cohorts", () => {
  function searchEnv(cohort: string, gets: { n: number }) {
    const manifest = JSON.stringify({
      items: [{ uid: `pack-${cohort}`, title: "T", path: "folder", files: ["pack.json"] }],
    });
    return {
      COHORT: cohort,
      SEMESTER: null,
      CONTENT: {
        get: async () => {
          gets.n += 1;
          await delay(20);
          return { size: manifest.length, text: async () => manifest };
        },
      },
      DB: {
        prepare: (sql: string) => ({
          bind: (..._args: unknown[]) => ({
            all: async () => sql.includes("search_state")
              ? {
                  results: [{
                    category: "qbank", cohort_id: cohort, semester_id: "",
                    indexed_at: 1, dirty: 0, content_version: `cv-${cohort}`,
                    doc_count: 1, capped_packs: null,
                  }],
                }
              : { results: [] },
            first: async () => null,
          }),
        }),
      },
    } as any;
  }

  it("ten concurrent searches read the manifest once; a second cohort does not evict the first", async () => {
    clearPublishedCache();
    const getsA = { n: 0 };
    const getsB = { n: 0 };
    const a = searchEnv(`eff7-search-a-${suffix}`, getsA);
    const b = searchEnv(`eff7-search-b-${suffix}`, getsB);
    const answers = await Promise.all(
      Array.from({ length: BURST }, () => searchContent(a, { query: "heart" })),
    );
    for (const answer of answers) expect(answer.ok).toBe(true);
    expect(getsA.n).toBe(1);
    await searchContent(b, { query: "heart" });
    expect(getsB.n).toBe(1);
    // Back to the first cohort: its published set is still memoised.
    await searchContent(a, { query: "heart" });
    expect(getsA.n).toBe(1);
  });
});
