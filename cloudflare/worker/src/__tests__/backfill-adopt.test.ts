/**
 * Battle tests for the shared adopt core (backfill-adopt.ts) and the pure
 * manifest metadata functions.
 *
 * These pin the production-readiness contract for enormous imports:
 *  - 1500 files converge across budget-starved runs with zero duplicates and
 *    zero silent losses (idempotent re-runs adopt nothing).
 *  - A transient R2 fault on one file records an error and does not poison
 *    its neighbors; the retry adopts it.
 *  - Oversized packs are refused with a clear error, never OOM.
 *  - Image shortfall is always REPORTED, and only a budget-caused one makes the
 *    caller retry: a pack over ADOPT_IMAGE_LIMIT is adopted with the gap named,
 *    because no retry can ever clear a fixed limit.
 *  - Per-file metadata aggregates exactly like the manifest generator.
 */

import { describe, it, expect } from "vitest";
import {
  adoptOneBackfillFile,
  metadataForDataFile,
  mergeFileMetas,
  MAX_MANAGED_PACK_BYTES,
  ADOPT_IMAGE_LIMIT,
} from "../backfill-adopt";

// ─── In-memory fakes ─────────────────────────────────────────────────────

/** Minimal R2 stand-in: real byte storage behind the same async surface the
 *  core touches (get/put/list), with optional fault injection. */
function makeFakeR2(opts: { faults?: Map<string, number>; big?: Map<string, number> } = {}) {
  const stored = new Map<string, Uint8Array>();
  const toStream = (v: Uint8Array): ReadableStream =>
    new ReadableStream({
      start(c) {
        c.enqueue(v);
        c.close();
      },
    });
  async function collect(s: ReadableStream): Promise<Uint8Array> {
    const out: number[] = [];
    const reader = s.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      out.push(...(value as Uint8Array));
    }
    return Uint8Array.from(out);
  }
  const r2 = {
    stored,
    async get(key: string) {
      const left = opts.faults?.get(key) ?? 0;
      if (left > 0) {
        opts.faults!.set(key, left - 1);
        throw new Error("injected R2 fault");
      }
      const v = stored.get(key);
      if (!v) return null;
      return {
        size: opts.big?.get(key) ?? v.length,
        body: toStream(v),
        async text() {
          return new TextDecoder().decode(v);
        },
        async arrayBuffer() {
          return v.buffer as ArrayBuffer;
        },
      };
    },
    async put(key: string, body: any) {
      if (body instanceof Uint8Array) stored.set(key, body);
      else if (typeof body === "string") stored.set(key, new TextEncoder().encode(body));
      else if (body && typeof body.getReader === "function") stored.set(key, await collect(body));
      else throw new Error("fake R2: unsupported body");
    },
    async list(opts2: { prefix: string; limit: number; cursor?: string }) {
      const all = [...stored.keys()].filter((k) => k.startsWith(opts2.prefix)).sort();
      const start = opts2.cursor ? Number(opts2.cursor) : 0;
      const page = all.slice(start, start + opts2.limit).map((k) => ({ key: k }));
      const next = start + opts2.limit;
      return { objects: page, truncated: next < all.length, cursor: String(next) };
    },
  };
  return r2 as unknown as R2Bucket & { stored: Map<string, Uint8Array> };
}

const pack = (n: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ questions: [{ id: `q${n}`, question: `Q${n}`, options: ["a", "b"], correct: 0, explanation: "e" }], ...extra });

/** A real PNG header — enough for the probe, which reads IHDR and stops. */
function pngBytes(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

// ─── The pixel ceiling at adopt time ─────────────────────────────────────

describe("the pixel ceiling at adopt time", () => {
  it("refuses a pack whose image declares gigapixels, and adopts nothing", async () => {
    const fake = makeFakeR2();
    fake.put("content-files/qbank/bomb/pack.json", JSON.stringify({ questions: [{ id: "q1" }] }));
    fake.put("content-files/qbank/bomb/images/bomb.png", pngBytes(100_000, 100_000));
    await expect(
      adoptOneBackfillFile(fake, "id-bomb", "content-files/qbank/bomb/pack.json", "content-files/qbank/bomb/", "qbank"),
    ).rejects.toThrow(/100000×100000/);
    // Refused before any write: no working copy is left behind to serve or
    // clean up, and the operator fixes the image and re-runs (adopt is
    // idempotent).
    expect([...fake.stored.keys()].filter((k) => k.startsWith("content/"))).toEqual([]);
  });

  it("adopts a pack whose images are legal, copying them byte-for-byte", async () => {
    const fake = makeFakeR2();
    fake.put("content-files/qbank/ok/pack.json", JSON.stringify({ questions: [{ id: "q1" }] }));
    fake.put("content-files/qbank/ok/images/fig.png", pngBytes(1600, 1200));
    const a = await adoptOneBackfillFile(fake, "id-ok", "content-files/qbank/ok/pack.json", "content-files/qbank/ok/", "qbank");
    expect(a.errors).toEqual([]);
    expect(a.imagesTruncated).toBe(false);
    const copied = fake.stored.get(`${a.r2Base}/images/fig.png`);
    expect(copied).toEqual(pngBytes(1600, 1200));
  });
});

// ─── Type inference ──────────────────────────────────────────────────────

describe("adoptOneBackfillFile type inference", () => {
  it("covers every engine shape", async () => {
    const r2 = makeFakeR2();
    const cases: Array<[string, string, string]> = [
      ["q.json", JSON.stringify({ questions: [{ id: "q1" }] }), "quiz"],
      ["b.json", JSON.stringify({ passages: [{ id: "p1", questions: [] }] }), "bank"],
      ["w.json", JSON.stringify({ prompts: [{ id: "w1" }] }), "written"],
      ["m.json", JSON.stringify({ questions: [{ id: "q1" }], prompts: [{ id: "w1" }] }), "mixed"],
      ["t.json", JSON.stringify({ type: "bank", questions: [] }), "bank"],
      ["c.json", JSON.stringify({ cards: [] }), "flashcard"],
      ["d.json", JSON.stringify({ decks: [] }), "flashcard"],
      ["s.json", JSON.stringify({ subdecks: [] }), "flashcard"],
      ["o.json", JSON.stringify({ stations: [] }), "osce"],
      ["v.json", JSON.stringify({ videos: [] }), "video"],
      ["a.md", "# article", "library"],
      ["a.pdf", "%PDF", "library"],
    ];
    for (const [file, body, want] of cases) {
      const key = `content-files/qbank/x/${file}`;
      (r2 as any).stored.set(key, new TextEncoder().encode(body));
      const out = await adoptOneBackfillFile(r2, `id-${file}`, key, "content-files/qbank/x/", "qbank");
      expect(out.contentType, file).toBe(want);
    }
  });

  it("falls back to the category default on empty shapes", async () => {
    const r2 = makeFakeR2();
    const key = "content-files/flashcard/x/empty.json";
    (r2 as any).stored.set(key, new TextEncoder().encode("{}"));
    const out = await adoptOneBackfillFile(r2, "id-1", key, "content-files/flashcard/x/", "flashcard");
    expect(out.contentType).toBe("flashcard");
  });

  it("refuses packs past the managed size cap with a clear error", async () => {
    const r2 = makeFakeR2({ big: new Map([["content-files/qbank/x/huge.json", MAX_MANAGED_PACK_BYTES + 1]]) });
    (r2 as any).stored.set("content-files/qbank/x/huge.json", new TextEncoder().encode("{}"));
    await expect(
      adoptOneBackfillFile(r2, "id-huge", "content-files/qbank/x/huge.json", "content-files/qbank/x/", "qbank"),
    ).rejects.toThrow(/30 MB/);
  });
});

// ─── 1500-file convergence ───────────────────────────────────────────────

describe("a pack with more images than the limit is adopted, not retried forever", () => {
  const seed = (imageCount: number) => {
    const fake = makeFakeR2();
    fake.put("content-files/qbank/big/pack.json", JSON.stringify({ questions: [{ id: "q1" }] }));
    for (let i = 0; i < imageCount; i++) {
      fake.put(`content-files/qbank/big/images/img-${String(i).padStart(4, "0")}.png`, new Uint8Array([1, 2, 3]));
    }
    return fake;
  };

  it("does not set imagesTruncated when the count is at the limit", async () => {
    const fake = seed(ADOPT_IMAGE_LIMIT);
    const a = await adoptOneBackfillFile(fake, "id-1", "content-files/qbank/big/pack.json", "content-files/qbank/big/", "qbank", ADOPT_IMAGE_LIMIT, { used: 0, cap: 10_000 });
    expect(a.imagesTruncated).toBe(false);
    expect(a.imagesOverLimit).toBe(0);
    expect(a.errors).toHaveLength(0);
  });

  it("adopts a pack over the limit and reports the shortfall", async () => {
    // The regression: `imagesTruncated` used to be set whenever the count
    // exceeded the limit, so the caller skipped the D1 insert, the next run
    // measured the same count, and the pack was NEVER adopted — the auto-looper
    // spun to its cap forever on an error that said "will be retried next run".
    const fake = seed(ADOPT_IMAGE_LIMIT + 17);
    const a = await adoptOneBackfillFile(fake, "id-2", "content-files/qbank/big/pack.json", "content-files/qbank/big/", "qbank", ADOPT_IMAGE_LIMIT, { used: 0, cap: 10_000 });
    // A LOWER BOUND, not the true 17: the listing stops at limit + 1, so R2 only
    // ever told us there were more than 200.
    expect(a.imagesOverLimit).toBeGreaterThanOrEqual(1);
    // Not retryable: the insert must proceed.
    expect(a.imagesTruncated).toBe(false);
    expect(a.errors.join(" ")).toMatch(/at least \d+ image\(s\) past the 200-image adopt limit/);
    // And the message must NOT claim a retry will fix it.
    expect(a.errors.join(" ")).not.toMatch(/retried next run/);
  });

  it("still copies the images that fit", async () => {
    const fake = seed(ADOPT_IMAGE_LIMIT + 5);
    const a = await adoptOneBackfillFile(fake, "id-3", "content-files/qbank/big/pack.json", "content-files/qbank/big/", "qbank", ADOPT_IMAGE_LIMIT, { used: 0, cap: 1_000_000 });
    // Count only the MANAGED working copy, not the source images still in place.
    const copied = [...fake.stored.keys()].filter((k) => k.startsWith(`${a.r2Base}/images/`));
    expect(copied).toHaveLength(ADOPT_IMAGE_LIMIT);
  });

  it("sets imagesTruncated when the BUDGET runs out, which a retry can fix", async () => {
    const fake = seed(40);
    // Room for the get + the two puts, then almost nothing: the image copy has
    // to stop early.
    const a = await adoptOneBackfillFile(fake, "id-4", "content-files/qbank/big/pack.json", "content-files/qbank/big/", "qbank", ADOPT_IMAGE_LIMIT, { used: 0, cap: 8 });
    expect(a.imagesTruncated).toBe(true);
    expect(a.imagesOverLimit).toBe(0);
    expect(a.errors.join(" ")).toMatch(/ran out of request budget/);
  });
});

describe("1500-file import converges without loss or duplication", () => {
  it("adopts everything across budget-starved runs; re-runs adopt nothing", async () => {
    const r2 = makeFakeR2();
    const N = 1500;
    const scope = "content-files/qbank/mega/";
    for (let i = 0; i < N; i++) {
      (r2 as any).stored.set(`${scope}pack${i}/questions.json`, new TextEncoder().encode(pack(i)));
      (r2 as any).stored.set(`${scope}pack${i}/images/fig.png`, Uint8Array.from([1, 2, 3]));
    }
    const registry = new Set<string>();
    let adopted = 0;
    let runs = 0;
    // Tiny op budget forces many runs — the production loop in miniature.
    for (; runs < 200; runs++) {
      const keys: string[] = [];
      let cursor: string | undefined = undefined;
      for (let page = 0; page < 10; page++) {
        const listed = await (r2 as any).list({ prefix: scope, limit: 1000, cursor });
        keys.push(...listed.objects.map((o: any) => o.key));
        if (!listed.truncated) break;
        cursor = listed.cursor;
      }
      const candidates = keys.filter((k: string) => k.endsWith(".json") && !registry.has(k)).slice(0, 20);
      if (!candidates.length) break;
      const budget = { used: 0, cap: 100 };
      for (const key of candidates) {
        if (budget.used >= 100 - 24) break;
        const out = await adoptOneBackfillFile(r2, `id-${adopted}`, key, scope, "qbank", 50, budget);
        expect(out.imagesTruncated).toBe(false);
        expect((r2 as any).stored.has(`${out.r2Base}/images/fig.png`)).toBe(true);
        registry.add(key);
        adopted += 1;
      }
    }
    expect(adopted).toBe(N);
    expect(runs).toBeLessThan(200);
    // Idempotency: a full re-pass finds zero candidates.
    const keys2: string[] = [];
    let c2: string | undefined = undefined;
    for (let page = 0; page < 10; page++) {
      const listed = await (r2 as any).list({ prefix: scope, limit: 1000, cursor: c2 });
      keys2.push(...listed.objects.map((o: any) => o.key));
      if (!listed.truncated) break;
      c2 = listed.cursor;
    }
    const leftover = keys2.filter((k: string) => k.endsWith(".json") && !registry.has(k));
    expect(leftover).toEqual([]);
    // 1500 files across budget-starved runs is the point of the case; the
    // default 5s ceiling measures the machine, not the convergence.
  }, 60_000);

  it("a transient fault records an error but the retry adopts the file", async () => {    const key = "content-files/qbank/x/flaky.json";
    const faults = new Map([[key, 1]]);
    const r2 = makeFakeR2({ faults });
    (r2 as any).stored.set(key, new TextEncoder().encode(pack(1)));
    await expect(adoptOneBackfillFile(r2, "id-1", key, "content-files/qbank/x/", "qbank")).rejects.toThrow(
      /injected R2 fault/,
    );
    const out = await adoptOneBackfillFile(r2, "id-1", key, "content-files/qbank/x/", "qbank");
    expect(out.contentType).toBe("quiz");
    expect(out.title).toContain("Flaky");
  });

  it("image overflow is reported, and the pack is still adopted", async () => {
    // This test used to assert `imagesTruncated === true` here, which is what
    // made the overflow livelock deliberate-looking: the caller skipped the D1
    // insert, the next run measured the same count, and the pack was never
    // adopted. Reporting the shortfall was always the requirement; refusing to
    // adopt was the bug.
    const r2 = makeFakeR2();
    const scope = "content-files/qbank/x/";
    (r2 as any).stored.set(`${scope}pack.json`, new TextEncoder().encode(pack(1)));
    for (let i = 0; i < ADOPT_IMAGE_LIMIT + 5; i++) {
      (r2 as any).stored.set(`${scope}images/img${i}.png`, Uint8Array.from([9]));
    }
    const out = await adoptOneBackfillFile(r2, "id-1", `${scope}pack.json`, scope, "qbank");
    expect(out.imagesOverLimit).toBeGreaterThan(0);
    expect(out.imagesTruncated).toBe(false);
    expect(out.errors.join("\n")).toMatch(/adopt limit/);
  });

  it("free-plan budget (40 ops) still converges — slowly, never dying", async () => {
    const r2 = makeFakeR2();
    const N = 100;
    const scope = "content-files/qbank/free/";
    for (let i = 0; i < N; i++) {
      (r2 as any).stored.set(`${scope}pack${i}/questions.json`, new TextEncoder().encode(pack(i)));
    }
    // Mirrors the handler's per-run gates with cap 40 / reserve 8: list (1)
    // + registry (1) + files until used >= 32.
    const registry = new Set<string>();
    let adopted = 0;
    let runs = 0;
    for (; runs < 100; runs++) {
      const ledger = { used: 0, cap: 40 };
      const reserve = 8;
      const listed = await (r2 as any).list({ prefix: scope, limit: 1000 });
      ledger.used += 1;
      ledger.used += 1; // registry query
      const candidates = listed.objects
        .map((o: any) => o.key)
        .filter((k: string) => k.endsWith(".json") && !registry.has(k))
        .slice(0, 40);
      if (!candidates.length) break;
      for (const key of candidates) {
        if (ledger.used >= ledger.cap - reserve) break;
        const out = await adoptOneBackfillFile(r2, `id-${adopted}`, key, scope, "qbank", 50, ledger);
        expect(out.imagesTruncated).toBe(false);
        registry.add(key);
        adopted += 1;
      }
    }
    expect(adopted).toBe(N);
    expect(runs).toBeLessThan(100);
    // Fewer than ~4 files per run on this budget — free plans trade runs
    // for survival; the client auto-loops.
    expect(runs).toBeGreaterThan(N / 10);
  });
});

// ─── Metadata parity + convergence ───────────────────────────────────────

describe("metadataForDataFile / mergeFileMetas", () => {
  it("counts questions, passages, EMQ stems and tags exactly", () => {
    const body = JSON.stringify({
      meta: { title: "Cardiology Essentials", description: "Cardio pack", lang: "en" },
      questions: [
        { id: "q1", tags: ["cardio", "ecg"] },
        { id: "q2", tags: ["cardio"] },
      ],
      emqs: [{ id: "e1", tags: ["emq"], stems: [{ id: "s1", tags: ["stem"] }, { id: "s2" }] }],
      passages: [{ id: "p1", questions: [{ id: "q3" }, { id: "q4" }] }, { id: "p2", questions: [] }],
      prompts: [{ id: "w1" }],
    });
    const m = metadataForDataFile("questions.json", body)!;
    // items: questions(2) + emq sets(1) + passages(2) + prompts(1)
    expect(m.itemCount).toBe(2 + 1 + 2 + 1);
    // questions: questions(2) + stems(2) + passage sub-questions(2+0) + prompts(1)
    expect(m.questionCount).toBe(2 + 2 + 2 + 1);
    expect(m.description).toBe("Cardio pack");
    expect(m.lang).toBe("en");
    // The authored title rides the aggregate so the leaf node can prefer
    // it over the folder-derived English name.
    expect(m.title).toBe("Cardiology Essentials");
    expect(mergeFileMetas([m]).title).toBe("Cardiology Essentials");
    expect(m.tags).toEqual(["cardio", "ecg", "emq", "stem"]);
  });

  it("rolls up OSCE station summaries like the generator", () => {
    const body = JSON.stringify({
      stations: [
        { id: "s1", title: "Chest pain", specialty: "EM", difficulty: "hard", type: "management", time: 8 },
        { id: "s2", title: "SOB", specialty: "Resp", difficulty: "easy", type: "history", time: 6 },
      ],
    });
    const agg = mergeFileMetas([metadataForDataFile("stations.json", body)!]);
    expect(agg.questionCount).toBe(2);
    expect(agg.stationSummary).toHaveLength(2);
    expect(agg.description).toBe("2 stations · EM, Resp");
    expect(agg.tags).toEqual(expect.arrayContaining(["EM", "management"]));
    expect(agg.stationTimeMax).toBe(8);
  });

  it("defers null bodies and counts non-JSON as one item", () => {
    expect(metadataForDataFile("x.json", null)).toBeNull();
    expect(metadataForDataFile("a.md", "")).toMatchObject({ questionCount: 0, itemCount: 1 });
    expect(metadataForDataFile("x.json", "not json{{")).toMatchObject({ questionCount: 0, itemCount: 0 });
  });

  it("1500 per-file metas merge to the exact total (convergence model)", () => {
    const parts = [];
    for (let i = 0; i < 1500; i++) parts.push(metadataForDataFile("q.json", pack(i, { meta: { lang: "en" } }))!);
    const agg = mergeFileMetas(parts);
    expect(agg.questionCount).toBe(1500);
    expect(agg.itemCount).toBe(1500);
    expect(agg.lang).toBe("en");
    // Partial merge (first 100) plus the rest equals the whole — the stale
    // convergence the scoped rebuilder relies on.
    const head = mergeFileMetas(parts.slice(0, 100));
    const tail = mergeFileMetas(parts.slice(100));
    expect(head.questionCount + tail.questionCount).toBe(agg.questionCount);
    expect(head.itemCount + tail.itemCount).toBe(agg.itemCount);
  });
});
