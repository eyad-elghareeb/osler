import { describe, it, expect } from "vitest";
import {
  sha1Hex,
  countPackItems,
  checkLiveDivergence,
  liveDivergenceMessage,
  syncDraftFromLive,
} from "../publish-guard";

// Pure tests — no Cloudflare runtime needed beyond crypto.subtle (present in
// the workerd pool), and a stub draft store for the sync core.

const QUIZ2 = JSON.stringify({ questions: [{ id: "q1" }, { id: "q2" }] });
const QUIZ3 = JSON.stringify({ questions: [{ id: "q1" }, { id: "q2" }, { id: "q3" }] });

describe("sha1Hex", () => {
  it("matches the known SHA-1 test vector", async () => {
    expect(await sha1Hex("abc")).toBe("a9993e364706816aba3e25717850c26c9cd0d89d");
  });
});

describe("countPackItems", () => {
  it("counts flat quiz questions", () => {
    expect(countPackItems(QUIZ2)).toBe(2);
  });
  it("counts bank passages plus flat questions plus EMQ stems plus written prompts", () => {
    const body = JSON.stringify({
      passages: [{ id: "p1", questions: [{ id: "a" }, { id: "b" }] }],
      questions: [{ id: "c" }],
      emqs: [{ id: "e1", stems: [{ id: "s1" }, { id: "s2" }] }],
      prompts: [{ id: "w1" }],
    });
    expect(countPackItems(body)).toBe(2 + 1 + 2 + 1);
  });
  it("returns -1 for non-JSON and item-free bodies", () => {
    expect(countPackItems("not json")).toBe(-1);
    expect(countPackItems(JSON.stringify({ title: "x" }))).toBe(-1);
  });
});

describe("checkLiveDivergence", () => {
  it("passes on the first guarded publish (no baseline yet)", async () => {
    const check = await checkLiveDivergence({ storedSha: null, liveBody: QUIZ3, newBody: QUIZ2 });
    expect(check.diverged).toBe(false);
  });
  it("passes when the live file is gone (publish recreates it)", async () => {
    const check = await checkLiveDivergence({ storedSha: "abc", liveBody: null, newBody: QUIZ2 });
    expect(check.diverged).toBe(false);
  });
  it("passes when the live file still matches the baseline", async () => {
    const check = await checkLiveDivergence({ storedSha: await sha1Hex(QUIZ2), liveBody: QUIZ2, newBody: QUIZ2 });
    expect(check.diverged).toBe(false);
  });
  it("passes a byte-identical re-publish even with a stale baseline", async () => {
    const check = await checkLiveDivergence({ storedSha: await sha1Hex(QUIZ2), liveBody: QUIZ3, newBody: QUIZ3 });
    expect(check.diverged).toBe(false);
  });
  it("refuses when the live file changed and the draft would revert it", async () => {
    const check = await checkLiveDivergence({ storedSha: await sha1Hex(QUIZ2), liveBody: QUIZ3, newBody: QUIZ2 });
    expect(check.diverged).toBe(true);
    expect(check.liveItems).toBe(3);
    expect(check.newItems).toBe(2);
    const msg = liveDivergenceMessage("content-files/qbank/x/questions.json", check);
    expect(msg.startsWith("Refusing to publish: ")).toBe(true);
    expect(msg).toContain("content-files/qbank/x/questions.json");
    expect(msg).toContain("3");
  });
  it("force opts out explicitly", async () => {
    const check = await checkLiveDivergence({ storedSha: await sha1Hex(QUIZ2), liveBody: QUIZ3, newBody: QUIZ2, force: true });
    expect(check.diverged).toBe(false);
  });
});

describe("syncDraftFromLive", () => {
  const BASE = "content/quiz/obj1";
  const LIVE_KEY = "content-files/qbank/x/questions.json";

  function store(files: Record<string, string>, row: { updated_at: number }) {
    return {
      r2Get: async (key: string) => files[key] ?? null,
      r2Put: async (key: string, body: string) => void (files[key] = body),
      db: {
        prepare: (sql: string) => ({
          bind: (...args: any[]) => ({
            first: async () => ({ updated_at: row.updated_at }),
            run: async () => {
              if (/AND updated_at = \?/.test(sql)) {
                if (args[args.length - 1] !== row.updated_at) return { meta: { changes: 0 } };
                row.updated_at = args[0];
                return { meta: { changes: 1 } };
              }
              row.updated_at = args[0];
              return { meta: { changes: 1 } };
            },
          }),
        }),
      },
      draftKey: (base: string) => `${base}/draft.json`,
    };
  }

  it("copies the live file into the draft slot and bumps updated_at", async () => {
    const row = { updated_at: 100 };
    const files: Record<string, string> = { [LIVE_KEY]: QUIZ3, [`${BASE}/draft.json`]: QUIZ2 };
    const s = store(files, row);
    const res = await syncDraftFromLive(s, { id: "o1", r2_key_base: BASE, published_r2_key: LIVE_KEY }, 100);
    expect(files[`${BASE}/draft.json`]).toBe(QUIZ3);
    expect(res.bytes).toBe(QUIZ3.length);
    expect(res.updatedAt).toBeGreaterThan(100);
    expect(row.updated_at).toBe(res.updatedAt);
  });
  it("refuses on a stale token instead of overwriting newer draft work", async () => {
    const row = { updated_at: 200 };
    const s = store({ [LIVE_KEY]: QUIZ3 }, row);
    await expect(syncDraftFromLive(s, { id: "o1", r2_key_base: BASE, published_r2_key: LIVE_KEY }, 100)).rejects.toThrow(/SYNC_STALE/);
  });
  it("refuses a pack that was never published", async () => {
    const s = store({}, { updated_at: 100 });
    await expect(syncDraftFromLive(s, { id: "o1", r2_key_base: BASE, published_r2_key: null })).rejects.toThrow(/SYNC_NO_KEY/);
  });
  it("refuses when the live file is missing", async () => {
    const s = store({}, { updated_at: 100 });
    await expect(syncDraftFromLive(s, { id: "o1", r2_key_base: BASE, published_r2_key: LIVE_KEY })).rejects.toThrow(/SYNC_NO_LIVE/);
  });
});
