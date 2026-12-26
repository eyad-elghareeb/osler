import { describe, it, expect, beforeEach } from "vitest";
import {
  readCurriculumDoc,
  writeCurriculumDoc,
  validateCurriculumTree,
  deriveCourses,
  countTreeNodes,
  CURRICULUM_KEY,
  CONFIG_KEY,
  EMPTY_CURRICULUM,
  type MinimalEnv,
} from "../curriculum";

/** Minimal in-memory R2Bucket: text get/put for JSON documents. */
function makeEnv(): { env: MinimalEnv; stored: Map<string, string> } {
  const stored = new Map<string, string>();
  const bucket = {
    async get(key: string) {
      const text = stored.get(key);
      if (!text) return null;
      return { text: () => Promise.resolve(text) };
    },
    async put(key: string, value: string) {
      stored.set(key, value);
    },
  } as unknown as R2Bucket;
  return { env: { CONTENT: bucket }, stored };
}

const folder = (id: string, name: string, children: unknown[] = []) => ({ id, type: "folder", name, children });
const lecture = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id, type: "lecture", name, ...extra });

describe("deriveCourses", () => {
  it("maps one course per root folder, descendant lectures in document order", () => {
    const tree = [
      folder("f1", "Cardiology", [
        folder("f1a", "Basics", [lecture("l1", "ECG")]),
        lecture("l2", "Heart Failure"),
      ]),
      folder("f2", "Renal", [lecture("l3", "AKI"), lecture("l4", "CKD")]),
      lecture("l5", "Loose root lecture is not a course root"),
    ];
    const courses = deriveCourses(tree);
    expect(courses.map((c) => c.name)).toEqual(["Cardiology", "Renal"]);
    expect(courses[0].lectures).toEqual([lecture("l1", "ECG"), lecture("l2", "Heart Failure")]);
    expect(courses[1].lectures.map((l: any) => l.id)).toEqual(["l3", "l4"]);
  });
});

describe("validateCurriculumTree", () => {
  it("throws on duplicate ids", () => {
    expect(() => validateCurriculumTree([lecture("x", "A"), lecture("x", "B")])).toThrow(/Duplicate curriculum id: x/);
  });

  it("rejects a node without an id and unknown link kinds", () => {
    expect(() => validateCurriculumTree([lecture("", "Nameless")])).toThrow(/needs an id string/);
    expect(() =>
      validateCurriculumTree([lecture("l1", "A", { links: [{ kind: "youtube" }] })]),
    ).toThrow(/each link needs kind/);
  });

  it("requires external links to carry a url and dates to be YYYY-MM-DD", () => {
    expect(() => validateCurriculumTree([lecture("l1", "A", { links: [{ kind: "external" }] })])).toThrow(/external links need an http\(s\) url/);
    expect(() => validateCurriculumTree([lecture("l1", "A", { date: "next tuesday" })])).toThrow(/YYYY-MM-DD/);
  });

  it("caps depth at 6 levels and 500 nodes per level", () => {
    const deep = (d: number): unknown[] => (d === 6 ? [lecture("leaf", "L")] : [folder(`f${d}`, `F${d}`, deep(d + 1))]);
    expect(() => validateCurriculumTree(deep(0))).toThrow(/too deep/);
    expect(() => validateCurriculumTree(Array.from({ length: 501 }, (_, i) => lecture(`l${i}`, `L${i}`)))).toThrow(/too large/);
  });
});

describe("readCurriculumDoc", () => {
  it("returns the empty plan on a fresh instance", async () => {
    const { env } = makeEnv();
    expect(await readCurriculumDoc(env)).toEqual(EMPTY_CURRICULUM);
  });

  it("falls back to the config's embedded curriculum seed", async () => {
    const { env, stored } = makeEnv();
    stored.set(CONFIG_KEY, JSON.stringify({ site: {}, curriculum: { tree: [folder("f1", "Cardio", [lecture("l1", "ECG")])] } }));
    const doc = await readCurriculumDoc(env);
    expect(doc.tree).toHaveLength(1);
    expect(doc.courses).toEqual(deriveCourses((doc.tree as unknown[])));
    expect(doc.updatedAt).toBeNull();
  });

  it("prefers the dedicated doc over the config seed", async () => {
    const { env, stored } = makeEnv();
    stored.set(CONFIG_KEY, JSON.stringify({ curriculum: { tree: [folder("stale", "Old", [])] } }));
    stored.set(CURRICULUM_KEY, JSON.stringify({ schemaVersion: 1, tracks: [], tree: [folder("f1", "New", [lecture("l1", "ECG")])], updatedAt: 42, updatedBy: "admin-1" }));
    const doc = await readCurriculumDoc(env);
    expect((doc.tree[0] as any).id).toBe("f1");
    expect(doc.updatedAt).toBe(42);
    expect(doc.updatedBy).toBe("admin-1");
  });
});

describe("writeCurriculumDoc", () => {
  let h: ReturnType<typeof makeEnv>;
  beforeEach(() => { h = makeEnv(); });

  it("stamps, derives courses, and persists the dedicated file", async () => {
    const doc = await writeCurriculumDoc(h.env, { tree: [folder("f1", "Cardio", [lecture("l1", "ECG")])] }, "admin-1");
    expect(doc.updatedAt).toBeGreaterThan(0);
    expect(doc.updatedBy).toBe("admin-1");
    expect(doc.courses.map((c) => c.id)).toEqual(["f1"]);
    const stored = JSON.parse(h.stored.get(CURRICULUM_KEY)!);
    expect(stored.courses).toHaveLength(1);
    expect(h.stored.has(CONFIG_KEY)).toBe(false);
  });

  it("preserves tracks through the round-trip", async () => {
    const tracks = [{ id: "t1", name: "Semester 1" }];
    await writeCurriculumDoc(h.env, { tracks, tree: [] }, null);
    const doc = await readCurriculumDoc(h.env);
    expect(doc.tracks).toEqual(tracks);
  });

  it("maps validation failures to Error messages without storing anything", async () => {
    await expect(writeCurriculumDoc(h.env, { tree: [lecture("x", "A"), lecture("x", "B")] }, null)).rejects.toThrow(/Duplicate curriculum id/);
    await expect(writeCurriculumDoc(h.env, { noTree: true }, null)).rejects.toThrow(/tree is required/);
    expect(h.stored.size).toBe(0);
  });
});

describe("countTreeNodes", () => {
  it("counts folders and lectures over nested levels", () => {
    const tree = [folder("f1", "A", [folder("f2", "B", [lecture("l1", "L")]), lecture("l2", "L"), lecture("l3", "L")])];
    expect(countTreeNodes(tree)).toEqual({ lectures: 3, folders: 2 });
  });
});

describe("curriculum sync fixes", () => {
  it("rebuilds a folder/lecture tree from a legacy courses-only seed", async () => {
    const h = makeEnv();
    h.stored.set(CONFIG_KEY, JSON.stringify({
      curriculum: { courses: [{ id: "c1", name: "Cardiology", lectures: [{ id: "l1", name: "ECG" }] }] },
    }));
    const doc = await readCurriculumDoc(h.env);
    expect(doc.tree).toHaveLength(1);
    expect((doc.tree[0] as any).children[0]).toMatchObject({ id: "l1", type: "lecture" });
  });

  it("rejects a non-external link without a uid (the client would drop it)", () => {
    expect(() => validateCurriculumTree([lecture("l1", "A", { links: [{ kind: "qbank", title: "ECG" }] })])).toThrow(/need a uid/);
  });

  it("does not serve a stale cached doc after a write", async () => {
    const h = makeEnv();
    expect((await readCurriculumDoc(h.env)).tree).toHaveLength(0);
    await writeCurriculumDoc(h.env, { tree: [folder("f1", "Cardio")] }, "admin-1");
    expect((await readCurriculumDoc(h.env)).tree).toHaveLength(1);
  });
});

describe("curriculum read coalescing", () => {
  it("concurrent cold reads share one R2 read", async () => {
    const h = makeEnv();
    h.stored.set(CURRICULUM_KEY, JSON.stringify({ schemaVersion: 1, tracks: [], tree: [folder("f1", "Cardio")], updatedAt: 1, updatedBy: null }));
    let gets = 0;
    const bucket = h.env.CONTENT as any;
    const slow = bucket.get.bind(bucket);
    bucket.get = async (key: string) => {
      gets += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return slow(key);
    };
    const docs = await Promise.all(Array.from({ length: 5 }, () => readCurriculumDoc(h.env)));
    expect(docs.every((doc) => doc.tree.length === 1)).toBe(true);
    expect(gets).toBe(1);
    // And the memo serves the next read without touching R2.
    await readCurriculumDoc(h.env);
    expect(gets).toBe(1);
  });

  it("scopes the memo by cohort: one batch's doc never answers another's", async () => {
    const a = makeEnv();
    const b = makeEnv();
    a.stored.set(CURRICULUM_KEY, JSON.stringify({ schemaVersion: 1, tracks: [], tree: [folder("fa", "A")], updatedAt: 1, updatedBy: null }));
    b.stored.set(CURRICULUM_KEY, JSON.stringify({ schemaVersion: 1, tracks: [], tree: [folder("fb", "B")], updatedAt: 1, updatedBy: null }));
    const docA = await readCurriculumDoc({ ...a.env, COHORT: "batch-a", SEMESTER: null });
    const docB = await readCurriculumDoc({ ...b.env, COHORT: "batch-b", SEMESTER: null });
    expect((docA.tree[0] as any).id).toBe("fa");
    expect((docB.tree[0] as any).id).toBe("fb");
  });
});
