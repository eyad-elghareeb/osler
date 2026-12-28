/**
 * Paid-pack manifest metadata: a real manifest leaf is not the shape the
 * old fixture used. `buildFolderNode` (content.ts) and the local generator
 * emit EVERY node with `items: []`, a trailing-slash `path`, `files`,
 * `images`, `fileMeta` and counts — branch and leaf alike. The filter
 * treated any node carrying an `items` array as a grouping branch and
 * never judged its own path, so a paid pack's uid, title, path, files
 * and counts travelled to every non-entitled student and guest in the
 * same scope, while the fixture-shaped test (no `items` at all) passed.
 *
 * These cases pin the real shape, the semester/guest entitlement rules
 * the manifest route composes (`blockedPacksFor` + `filterManifestTree`
 * at the resolved scope), and that filtering never mutates the memoised
 * raw manifest the next reader is filtered from.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { parseBillingSettings } from "../entitlements";
import { blockedPacksFor, filterManifestTree, type ContentReader } from "../pack-access";

const BILLING = parseBillingSettings({
  plans: [{ id: "pro", name: "Pro", priceLabel: "2 USD", packIds: ["qbank/paid-pack"] }],
  paidPacks: ["qbank/paid-pack"],
});
const BLOCKED = new Set(["qbank/paid-pack"]);

/** One leaf exactly as buildFolderNode writes it. */
const leaf = (slug: string, title: string, questions: number) => ({
  uid: `quiz-${slug}`,
  title,
  type: "quiz",
  path: `${slug}/`,
  files: ["pack.json"],
  images: ["cover.png"],
  items: [],
  packCount: 1,
  fileMeta: { "pack.json": { meta: { questionCount: questions }, size: 1234 } },
  questionCount: questions,
  itemCount: questions,
});

/** The category root pack (path "") holding a paid and a free child, with
 *  the rollup counts summarizeNode writes over both. */
const realManifest = () => ({
  type: "quiz",
  version: 7,
  items: [
    {
      uid: "quiz",
      title: "Qbank",
      type: "quiz",
      path: "",
      files: [],
      images: [],
      items: [leaf("paid-pack", "Paid pack", 40), leaf("free-pack", "Free pack", 3)],
      questionCount: 43,
      itemCount: 43,
      packCount: 2,
      stationSummary: [{ id: "paid-station", title: "Paid station" }, { id: "free-station", title: "Free station" }],
      stationSpecialties: ["Cardiology", "Neurology"],
      stationDifficulties: ["hard"],
      stationTypes: ["osce"],
      stationTimeMax: 600,
    },
  ],
});

describe("filterManifestTree on a real manifest", () => {
  it("omits a paid leaf carrying items: [] — uid, title, path, files, counts, fileMeta", () => {
    const manifest = { type: "quiz", items: [leaf("paid-pack", "Paid pack", 40), leaf("free-pack", "Free pack", 3)] };
    const { manifest: visible, filtered } = filterManifestTree(manifest, "qbank", BLOCKED);
    expect(filtered).toBe(true);
    const text = JSON.stringify(visible);
    expect(text).toContain("Free pack");
    for (const leaked of ["Paid pack", "quiz-paid-pack", "paid-pack", "cover.png"]) {
      // cover.png is also the free leaf's image name; check the paid
      // node's own fields structurally instead for that one.
      if (leaked === "cover.png") continue;
      expect(text).not.toContain(leaked);
    }
    expect((visible as any).items).toHaveLength(1);
    expect((visible as any).items[0].uid).toBe("quiz-free-pack");
  });

  it("omits a paid branch root with its whole subtree", () => {
    const manifest = {
      type: "quiz",
      items: [
        {
          ...leaf("paid-pack", "Paid pack", 40),
          items: [{ ...leaf("paid-pack/sub", "Paid sub-pack", 9), path: "paid-pack/sub/" }],
          questionCount: 49,
          packCount: 2,
        },
        leaf("free-pack", "Free pack", 3),
      ],
    };
    const { manifest: visible, filtered } = filterManifestTree(manifest, "qbank", BLOCKED);
    expect(filtered).toBe(true);
    const text = JSON.stringify(visible);
    expect(text).not.toContain("Paid");
    expect(text).not.toContain("paid-pack");
    expect(text).toContain("Free pack");
  });

  it("recomputes an ancestor's rollup counts and station fields from the kept children", () => {
    const { manifest: visible, filtered } = filterManifestTree(realManifest(), "qbank", BLOCKED);
    expect(filtered).toBe(true);
    const root = (visible as any).items[0];
    expect(root.items.map((n: any) => n.uid)).toEqual(["quiz-free-pack"]);
    // 43/43/2 included the paid pack's 40 questions; the kept tree is 3/3/1.
    expect(root.questionCount).toBe(3);
    expect(root.itemCount).toBe(3);
    expect(root.packCount).toBe(1);
    // The station rollup named the paid pack's station; it must not ride
    // along on the ancestor either. The free leaf carries no station
    // summary of its own in this fixture, so the fields go entirely.
    expect(JSON.stringify(visible)).not.toContain("Paid station");
    expect(root.stationSummary).toBeUndefined();
    expect(root.stationSpecialties).toBeUndefined();
    expect(root.stationTimeMax).toBeUndefined();
  });

  it("never mutates the raw manifest it filtered (the memoised copy serves the next reader)", () => {
    const raw = realManifest();
    const before = JSON.stringify(raw);
    filterManifestTree(raw, "qbank", BLOCKED);
    expect(JSON.stringify(raw)).toBe(before);
  });

  it("returns the same object untouched when nothing is blocked", () => {
    const raw = realManifest();
    const { manifest, filtered } = filterManifestTree(raw, "qbank", new Set());
    expect(filtered).toBe(false);
    expect(manifest).toBe(raw);
  });
});

/* ── semester / guest composition, as the manifest route runs it ── */

// The 0060 shape, so semester-scoped grants resolve as they do in prod.
beforeEach(async () => {
  await env.DB.prepare("DROP TABLE IF EXISTS entitlements").run();
  await env.DB.prepare(
    `CREATE TABLE entitlements (
      id TEXT PRIMARY KEY, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL,
      kind TEXT NOT NULL, item_key TEXT NOT NULL, cohort_id TEXT, semester_id TEXT,
      source TEXT NOT NULL DEFAULT 'manual', note TEXT, granted_by TEXT,
      granted_at INTEGER NOT NULL, expires_at INTEGER, revoked_at INTEGER, revoked_by TEXT)`,
  ).run();
});

let seq = 0;
async function grant(subjectType: "user" | "cohort", subjectId: string, semesterId: string | null = null) {
  seq += 1;
  await env.DB.prepare(
    "INSERT INTO entitlements (id, subject_type, subject_id, kind, item_key, cohort_id, semester_id, granted_at) VALUES (?,?,?,?,?,?,?,?)",
  ).bind(`g${seq}`, subjectType, subjectId, "pack", "qbank/paid-pack", subjectType === "cohort" ? null : "61", semesterId, Date.now()).run();
}

const student = (userId: string): ContentReader => ({ kind: "student", userId, role: "student", cohort: "61", semester: null });
const guest = (semester: string | null): ContentReader => ({ kind: "guest", userId: null, role: null, cohort: "61", semester });

async function visibleText(reader: ContentReader, semesterId: string | null): Promise<string> {
  const blocked = await blockedPacksFor({
    db: env.DB,
    reader,
    billing: BILLING,
    scope: { cohortId: "61", semesterId },
  });
  return JSON.stringify(filterManifestTree(realManifest(), "qbank", blocked).manifest);
}

describe("who sees the paid node in the manifest", () => {
  it("a same-scope student with no grant does not, in either semester", async () => {
    for (const semester of ["61-s9", "61-s10", null]) {
      const text = await visibleText(student("u-free"), semester);
      expect(text).not.toContain("Paid pack");
      expect(text).toContain("Free pack");
    }
  });

  it("a guest does not — a cohort entitlement is not a guest entitlement", async () => {
    await grant("cohort", "61", "61-s10");
    // The cohort's own students in that semester are covered…
    expect(await visibleText(student("u-free"), "61-s10")).toContain("Paid pack");
    // …but a guest credential carries no grants, in that semester or any.
    for (const semester of ["61-s10", "61-s9", null]) {
      const text = await visibleText(guest(semester), semester);
      expect(text).not.toContain("Paid pack");
      expect(text).toContain("Free pack");
    }
  });

  it("a cohort grant narrowed to one semester opens only there", async () => {
    await grant("cohort", "61", "61-s10");
    expect(await visibleText(student("u-free"), "61-s10")).toContain("Paid pack");
    expect(await visibleText(student("u-free"), "61-s9")).not.toContain("Paid pack");
    expect(await visibleText(student("u-free"), null)).not.toContain("Paid pack");
  });

  it("a personally entitled student sees it; their semester-scoped grant stays in its semester", async () => {
    await grant("user", "u-rich", "61-s9");
    expect(await visibleText(student("u-rich"), "61-s9")).toContain("Paid pack");
    expect(await visibleText(student("u-rich"), "61-s10")).not.toContain("Paid pack");
    expect(await visibleText(student("u-free"), "61-s9")).not.toContain("Paid pack");
  });

  it("staff see everything", async () => {
    const staff: ContentReader = { kind: "staff", userId: "u-staff", role: "admin", cohort: "61" };
    expect(await visibleText(staff, "61-s9")).toContain("Paid pack");
  });
});
