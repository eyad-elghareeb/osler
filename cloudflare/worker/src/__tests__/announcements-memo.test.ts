import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { clearAnnouncementsRouteMemo, readAnnouncementsMemoised } from "../announcements";
import { applyBaselineSchema, seedScope } from "./helpers/schema";

/**
 * The student announcements read, memoised without breaking its clock.
 *
 * #555 left this route uncached on purpose: a plain TTL would serve a
 * scheduled announcement late and an expired one past its expiry. The memo
 * is bounded by the next publish/expire boundary instead, and these tests
 * pin that against the real schema: inside the window the second poll
 * costs no query (proven by mutating the table underneath the memo), and
 * at the boundary instant the answer changes exactly on time.
 */

const db = () => (env as any).DB as D1Database;
const T0 = 1_700_000_000_000;

async function post(id: string, opts: { publishAt?: number | null; expiresAt?: number | null; semesterId?: string | null; status?: string } = {}) {
  await db().prepare(
    `INSERT INTO announcements (id, cohort_id, semester_id, title, body_md, level, status, pinned, publish_at, expires_at, created_by, created_at, updated_at)
     VALUES (?, 'b1', ?, ?, 'body', 'info', ?, 0, ?, ?, 'u1', ?, ?)`,
  ).bind(id, opts.semesterId ?? null, `Title ${id}`, opts.status ?? "published", opts.publishAt ?? null, opts.expiresAt ?? null, T0, T0).run();
}

const read = (nowMs: number, semesterId: string | null = "sem-7") =>
  readAnnouncementsMemoised({ db: db(), cohortId: "b1", semesterId, nowMs });

beforeAll(async () => {
  await applyBaselineSchema(db());
  await seedScope(db());
});

beforeEach(async () => {
  clearAnnouncementsRouteMemo();
  await db().prepare("DELETE FROM announcements").run();
});

describe("readAnnouncementsMemoised", () => {
  it("serves the window from memory: a row inserted underneath is invisible until invalidation", async () => {
    await post("a1");
    expect((await read(T0)).map((a) => a.id)).toEqual(["a1"]);
    // Bypass the route's invalidation the way another isolate's post would.
    await post("a2");
    expect((await read(T0 + 1_000)).map((a) => a.id)).toEqual(["a1"]);
    clearAnnouncementsRouteMemo("b1");
    expect((await read(T0 + 2_000)).map((a) => a.id).sort()).toEqual(["a1", "a2"]);
  });

  it("a scheduled publish appears at its exact instant, not a TTL later", async () => {
    await post("now");
    await post("later", { publishAt: T0 + 5_000 });
    expect((await read(T0)).map((a) => a.id)).toEqual(["now"]);
    expect((await read(T0 + 4_999)).map((a) => a.id)).toEqual(["now"]);
    // The memo was bounded by the boundary, so this poll re-reads.
    expect((await read(T0 + 5_000)).map((a) => a.id).sort()).toEqual(["later", "now"]);
  });

  it("an expiry disappears at its exact instant, not a TTL later", async () => {
    await post("short", { expiresAt: T0 + 5_000 });
    await post("long");
    expect((await read(T0)).map((a) => a.id).sort()).toEqual(["long", "short"]);
    expect((await read(T0 + 4_999)).map((a) => a.id).sort()).toEqual(["long", "short"]);
    expect((await read(T0 + 5_000)).map((a) => a.id)).toEqual(["long"]);
  });

  it("an empty scope still wakes for the first scheduled publish", async () => {
    await post("first", { publishAt: T0 + 5_000 });
    expect(await read(T0)).toEqual([]);
    expect((await read(T0 + 5_000)).map((a) => a.id)).toEqual(["first"]);
  });

  it("another semester's schedule does not bound this semester's memo, and drafts never wake it", async () => {
    await post("mine");
    await post("theirs", { semesterId: "sem-8", publishAt: T0 + 5_000 });
    await post("draft", { status: "draft", publishAt: T0 + 5_000 });
    expect((await read(T0)).map((a) => a.id)).toEqual(["mine"]);
    await post("sneaky");
    // Past sem-8's boundary the memo still holds: only b1/sem-7 rows bound it.
    expect((await read(T0 + 6_000)).map((a) => a.id)).toEqual(["mine"]);
  });

  it("batch-wide readers see only batch-wide rows, memoised separately", async () => {
    await post("batch");
    await post("sem", { semesterId: "sem-7" });
    expect((await read(T0, null)).map((a) => a.id)).toEqual(["batch"]);
    expect((await read(T0, "sem-7")).map((a) => a.id).sort()).toEqual(["batch", "sem"]);
  });
});
