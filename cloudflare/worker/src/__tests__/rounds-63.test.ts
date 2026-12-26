/**
 * Round 63: dates that do not exist, a patch window nobody checked,
 * and a media flag spelled "false" that bundled the media anyway.
 *
 * 1. Cohort/semester startsOn/endsOn and curriculum lecture dates were
 *    checked by shape only (/^\d{4}-\d{2}-\d{2}$/), so 2026-02-31 and
 *    2026-13-01 stored verbatim — a batch that starts on a day that
 *    never happens, sorted and compared as if it did. The tracker due
 *    date parser (mcp/student-tools isIsoDate) already round-trips
 *    through Date; these two did not. A cohort PATCH naming only one
 *    end of the window also skipped the order check entirely, because
 *    the other end read as absent — patching endsOn before the stored
 *    startsOn stored an inverted window answering ok.
 * 2. Curriculum validation silently replaced a non-array children /
 *    links / todos with [] (the write succeeded, the data vanished),
 *    and a non-external link with an empty uid passed the "needs a
 *    uid" check the comment says exists because the client drops
 *    uid-less links on import.
 * 3. parseExportRequest read includeMedia as `!== false`, so
 *    "false" / 0 / null bundled up to 50MB of media the student
 *    asked to leave out. Absent still defaults to including it.
 */
import { describe, expect, it } from "vitest";
import { parseExportRequest } from "../announcements";
import { parseCohortPatch, parseCreateCohort, parseCreateSemester } from "../cohort-admin";
import { validateCurriculumTree } from "../curriculum";

/* ── 1. cohort/semester dates ───────────────────────────────────── */

describe("cohort dates must exist on the calendar", () => {
  it("real dates pass, including a leap day", () => {
    expect(parseCreateCohort({ id: "ok", startsOn: "2028-02-29", endsOn: "2028-06-30" }).ok).toBe(true);
    expect(parseCreateSemester({ slug: "s9", startsOn: "2026-09-01" }, "batch-61").ok).toBe(true);
  });

  it("impossible dates are refused on create and patch", () => {
    for (const bad of ["2026-02-31", "2026-02-29", "2026-13-01", "2026-00-10", "2026-04-31", "2026-01-00"]) {
      expect(parseCreateCohort({ id: "ok", startsOn: bad }).ok, `startsOn=${bad}`).toBe(false);
      expect(parseCreateCohort({ id: "ok", endsOn: bad }).ok, `endsOn=${bad}`).toBe(false);
      expect(parseCreateSemester({ slug: "s9", startsOn: bad }, "batch-61").ok, `semester startsOn=${bad}`).toBe(false);
      expect(parseCohortPatch({ startsOn: bad }).ok, `patch startsOn=${bad}`).toBe(false);
    }
  });

  it("a one-ended patch is checked against the stored other end", () => {
    const existing = { startsOn: "2026-09-01", endsOn: "2027-01-31" };
    expect(parseCohortPatch({ endsOn: "2026-08-01" }, existing).ok).toBe(false);
    expect(parseCohortPatch({ startsOn: "2027-02-01" }, existing).ok).toBe(false);
    expect(parseCohortPatch({ endsOn: "2026-12-31" }, existing).ok).toBe(true);
    expect(parseCohortPatch({ startsOn: "2026-10-01" }, existing).ok).toBe(true);
    // Clearing one end can never invert the window.
    expect(parseCohortPatch({ endsOn: null }, existing).ok).toBe(true);
    expect(parseCohortPatch({ startsOn: null }, existing).ok).toBe(true);
    // No stored window: a one-ended patch is fine on its own.
    expect(parseCohortPatch({ endsOn: "2026-08-01" }, { startsOn: null, endsOn: null }).ok).toBe(true);
  });
});

/* ── 2. curriculum tree ─────────────────────────────────────────── */

describe("curriculum validation refuses what it used to drop", () => {
  const lecture = (extra: Record<string, unknown> = {}) => [{ id: "l1", type: "lecture", name: "ECG", ...extra }];

  it("a real lecture date passes, an impossible one throws", () => {
    expect(validateCurriculumTree(lecture({ date: "2028-02-29" }))).toBe(1);
    for (const bad of ["2026-02-31", "2026-13-01", "2026-04-31", 20260228, true]) {
      expect(() => validateCurriculumTree(lecture({ date: bad })), `date=${String(bad)}`).toThrow(/YYYY-MM-DD/);
    }
  });

  it("non-array children/links/todos throw instead of being emptied", () => {
    expect(() => validateCurriculumTree([{ id: "f1", type: "folder", name: "Cardio", children: "l1" }])).toThrow(/children/);
    expect(() => validateCurriculumTree(lecture({ links: { kind: "qbank", uid: "u1" } }))).toThrow(/links/);
    expect(() => validateCurriculumTree(lecture({ todos: "revise" }))).toThrow(/todos/);
    // Absent still defaults to empty, as the editor sends it.
    expect(validateCurriculumTree([{ id: "f1", type: "folder", name: "Cardio" }])).toBe(0);
    expect(validateCurriculumTree(lecture())).toBe(1);
  });

  it("a link uid must name something", () => {
    expect(validateCurriculumTree(lecture({ links: [{ kind: "qbank", uid: "pack-1" }] }))).toBe(1);
    for (const bad of ["", "   ", 42, null]) {
      expect(
        () => validateCurriculumTree(lecture({ links: [{ kind: "qbank", uid: bad }] })),
        `uid=${String(bad)}`,
      ).toThrow(/uid/);
    }
  });
});

/* ── 3. export includeMedia ─────────────────────────────────────── */

describe("export includeMedia must be a real boolean", () => {
  it("absent defaults to including media, booleans are honoured", () => {
    expect(parseExportRequest({ scope: "all" })).toMatchObject({ ok: true, request: { includeMedia: true } });
    expect(parseExportRequest({ scope: "all", includeMedia: true })).toMatchObject({
      ok: true, request: { includeMedia: true },
    });
    expect(parseExportRequest({ scope: "all", includeMedia: false })).toMatchObject({
      ok: true, request: { includeMedia: false },
    });
  });

  it("other spellings are refused, never read as include", () => {
    for (const bad of ["false", "true", 0, 1, null, {}]) {
      expect(parseExportRequest({ scope: "all", includeMedia: bad }), `includeMedia=${String(bad)}`).toEqual({
        ok: false,
        code: "invalid_include_media",
      });
    }
  });
});
