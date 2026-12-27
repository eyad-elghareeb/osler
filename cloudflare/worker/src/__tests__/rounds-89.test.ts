/**
 * Round 89: a sync OCC token that cannot be read must refuse, not drop.
 *
 * The per-kind optimistic-concurrency guard is what stops one device
 * overwriting another's newer document (409 instead of a silent loss).
 * Both doors that accept the token used to drop a token they could not
 * read and push UNCONDITIONALLY:
 *
 *   - HTTP PUT /v1/sync parsed `x-sync-since-<kind>` /
 *     `If-Unmodified-Since` with Number() and kept only non-NaN values,
 *     so `x-sync-since-notes: garbage`, a duplicated header (combined
 *     by the platform into "111, 222"), or an HTTP-date in the legacy
 *     blanket header silently removed the guard for that kind. An
 *     `x-sync-since-<unknown>` header was ignored the same way: the
 *     caller believed a guard was in force that never ran.
 *   - The student MCP `sync_write` sanitized `sinceByKind` by filtering
 *     out unknown kinds and non-number/negative values, so
 *     `{ notes: "1730100000000" }` or `{ Notes: 1730100000000 }` wrote
 *     with no guard at all.
 *   - The shared push seam itself skipped a NaN/Infinity token
 *     (`Number.isFinite` in the comparison), so any future caller that
 *     forwarded a bad token inherited the same silent widening.
 *
 * A present token is now read strictly — the exact integer-millisecond
 * spelling the client sends (`String(occ)`) — and anything else is a
 * 400 naming the header/field, answered before the body is read and
 * before any D1 work. Absent stays absent (an unguarded push is a
 * legitimate choice), retired-kind headers from old clients stay
 * ignored, and a valid token still guards exactly as before.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Wiring the webhook dispatcher to its events remains pending.
 */
import { describe, expect, it } from "vitest";
import { parseSinceByKind, parseSyncSinceHeaders, SYNC_KINDS } from "../sync-docs";
import { applySyncPush, SyncPushError } from "../sync-store";

const headers = (init: Record<string, string> = {}) => new Headers(init);

describe("sync OCC headers refuse instead of dropping the guard", () => {
  it("absent headers stay absent — an unguarded push is a choice", () => {
    expect(parseSyncSinceHeaders(headers())).toEqual({ ok: true, sinceByKind: undefined });
  });

  it("a well-formed per-kind token is honoured, camelCase kinds included", () => {
    const parsed = parseSyncSinceHeaders(headers({
      "x-sync-since-notes": "1730100000000",
      "x-sync-since-articleHighlights": "0",
      "x-sync-since-videoProgress": "42",
    }));
    expect(parsed).toEqual({
      ok: true,
      sinceByKind: { notes: 1730100000000, articleHighlights: 0, videoProgress: 42 },
    });
  });

  it("the legacy blanket header guards every kind, per-kind wins", () => {
    const parsed = parseSyncSinceHeaders(headers({
      "If-Unmodified-Since": "1000",
      "x-sync-since-notes": "2000",
    }));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.sinceByKind?.notes).toBe(2000);
    for (const kind of SYNC_KINDS) {
      if (kind !== "notes") expect(parsed.sinceByKind?.[kind]).toBe(1000);
    }
  });

  it.each([
    ["garbage", "x-sync-since-notes"],
    ["", "x-sync-since-notes"],
    ["-1", "x-sync-since-notes"],
    ["1.5", "x-sync-since-notes"],
    ["1e12", "x-sync-since-notes"],
    ["0x10", "x-sync-since-notes"],
    ["+1000", "x-sync-since-notes"],
    ["1000 ", "x-sync-since-notes"], // platform trims; still a token
    ["99999999999999999999", "x-sync-since-notes"],
  ])("a malformed per-kind token %j refuses naming the header", (value, name) => {
    const parsed = parseSyncSinceHeaders(headers({ [name]: value }));
    if (value === "1000 ") {
      // Header values are trimmed by the platform before we see them;
      // what arrives is the token itself.
      expect(parsed).toEqual({ ok: true, sinceByKind: { notes: 1000 } });
      return;
    }
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toContain(name);
  });

  it("a duplicated header refuses — the platform combines it into a list", () => {
    const dup = headers({ "x-sync-since-notes": "111" });
    dup.append("x-sync-since-notes", "222");
    expect(dup.get("x-sync-since-notes")).toBe("111, 222");
    const parsed = parseSyncSinceHeaders(dup);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toContain("x-sync-since-notes");

    const identical = headers({ "x-sync-since-notes": "111" });
    identical.append("x-sync-since-notes", "111");
    expect(parseSyncSinceHeaders(identical).ok).toBe(false);
  });

  it("an unknown-kind header refuses instead of pretending to guard", () => {
    const parsed = parseSyncSinceHeaders(headers({ "x-sync-since-notez": "1000" }));
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toContain("x-sync-since-notez");
  });

  it("a retired-kind header from an old client stays ignored", () => {
    expect(parseSyncSinceHeaders(headers({ "x-sync-since-highlights": "1000" })))
      .toEqual({ ok: true, sinceByKind: undefined });
    expect(parseSyncSinceHeaders(headers({ "x-sync-since-writtenDrafts": "1000", "x-sync-since-notes": "5" })))
      .toEqual({ ok: true, sinceByKind: { notes: 5 } });
  });

  it("a malformed blanket header refuses, even under a per-kind override", () => {
    for (const init of [
      { "If-Unmodified-Since": "Wed, 21 Oct 2015 07:28:00 GMT" },
      { "If-Unmodified-Since": "garbage", "x-sync-since-notes": "2000" },
      { "If-Unmodified-Since": "" },
    ]) {
      const parsed = parseSyncSinceHeaders(headers(init));
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.error).toContain("if-unmodified-since");
    }
  });
});

describe("MCP sinceByKind refuses instead of filtering the guard away", () => {
  it("absent, null and empty stay absent", () => {
    for (const raw of [undefined, null, {}]) {
      expect(parseSinceByKind(raw)).toEqual({ ok: true, sinceByKind: undefined });
    }
  });

  it("a well-formed map is honoured verbatim", () => {
    expect(parseSinceByKind({ notes: 1730100000000, tracker: 0 }))
      .toEqual({ ok: true, sinceByKind: { notes: 1730100000000, tracker: 0 } });
  });

  it.each([
    [{ notes: "1730100000000" }, "sinceByKind.notes"],
    [{ notes: -1 }, "sinceByKind.notes"],
    [{ notes: 1.5 }, "sinceByKind.notes"],
    [{ notes: Number.NaN }, "sinceByKind.notes"],
    [{ notes: Number.POSITIVE_INFINITY }, "sinceByKind.notes"],
    [{ Notes: 1730100000000 }, "sinceByKind.Notes"],
    [{ notez: 1730100000000 }, "sinceByKind.notez"],
    [{ highlights: 1730100000000 }, "sinceByKind.highlights"],
    ["1730100000000", "sinceByKind"],
    [[1730100000000], "sinceByKind"],
    [1730100000000, "sinceByKind"],
  ])("a malformed token %j refuses naming the field", (raw, name) => {
    const parsed = parseSinceByKind(raw);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toContain(name);
  });
});

describe("the shared push seam refuses a bad token before any storage work", () => {
  it.each([
    { notes: Number.NaN },
    { notes: Number.POSITIVE_INFINITY },
    { notez: 1000 },
    { notes: -1 },
  ])("applySyncPush rejects %j with a 400, not an unguarded write", async (sinceByKind) => {
    // env is deliberately empty: validation must happen before the
    // shard/budget/storage reads, so a bad token never reaches D1.
    await expect(
      applySyncPush({} as any, { id: "u1", sync_shard: 1 } as any,
        { notes: { records: {} } }, { sinceByKind: sinceByKind as any, waitUntil: () => {} }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      applySyncPush({} as any, { id: "u1", sync_shard: 1 } as any,
        { notes: { records: {} } }, { sinceByKind: sinceByKind as any, waitUntil: () => {} }),
    ).rejects.toBeInstanceOf(SyncPushError);
  });
});
