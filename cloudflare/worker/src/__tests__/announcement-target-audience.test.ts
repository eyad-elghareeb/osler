import { describe, expect, it } from "vitest";
import { announcementsForReader, parseAnnouncementTarget } from "../content";

/**
 * A targeted announcement names its audience in `targetUsername`.
 * Absent/blank/null is the documented broadcast spelling. A present
 * value of any other shape (the array a JSON-importing client sends,
 * a number, an object) is a targeted announcement whose audience
 * cannot be read — it used to fall through to the broadcast branch,
 * so a message meant for one student was served (and pushed) to
 * everyone. The audience field must fail closed, never widen.
 */
describe("parseAnnouncementTarget", () => {
  it("reads absent, null and blank as the broadcast spelling", () => {
    expect(parseAnnouncementTarget(undefined)).toEqual({ ok: true, target: null });
    expect(parseAnnouncementTarget(null)).toEqual({ ok: true, target: null });
    expect(parseAnnouncementTarget("")).toEqual({ ok: true, target: null });
    expect(parseAnnouncementTarget("  ")).toEqual({ ok: true, target: null });
  });

  it("reads a named target, trimmed", () => {
    expect(parseAnnouncementTarget(" sara ")).toEqual({ ok: true, target: "sara" });
  });

  it("refuses a present target it cannot read instead of broadcasting", () => {
    for (const raw of [["sara"], { username: "sara" }, 42, true]) {
      expect(parseAnnouncementTarget(raw)).toEqual({ ok: false });
    }
  });

  it("refuses an over-long target instead of clipping it onto a prefix twin", () => {
    expect(parseAnnouncementTarget("s".repeat(81))).toEqual({ ok: false });
    expect(parseAnnouncementTarget("s".repeat(80))).toEqual({
      ok: true,
      target: "s".repeat(80),
    });
  });
});

describe("announcementsForReader audience", () => {
  const file = JSON.stringify({
    announcements: [
      { id: "broadcast", title: "All", body: "everyone" },
      { id: "blank", title: "All too", body: "everyone", targetUsername: "  " },
      { id: "named", title: "Sara", body: "hers", targetUsername: "Sara" },
      { id: "array", title: "Array target", body: "private-array", targetUsername: ["sara"] },
      { id: "object", title: "Object target", body: "private-object", targetUsername: { username: "sara" } },
      { id: "number", title: "Number target", body: "private-number", targetUsername: 42 },
    ],
  });
  const ids = (username: string | null) =>
    JSON.parse(announcementsForReader(file, username)).announcements.map(
      (a: { id: string }) => a.id,
    );

  it("serves a malformed-target entry to nobody, not to everyone", () => {
    expect(ids(null)).toEqual(["broadcast", "blank"]);
    expect(ids("omar")).toEqual(["broadcast", "blank"]);
    // Not even to the student the malformed value tried to name: the
    // audience is unreadable, so the entry is dropped, never guessed.
    expect(ids("sara")).toEqual(["broadcast", "blank", "named"]);
  });
});
