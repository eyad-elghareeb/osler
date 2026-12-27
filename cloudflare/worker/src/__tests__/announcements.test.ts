import { describe, it, expect } from "vitest";
import {
  announcementVisibilityClause,
  exportAccess,
  parseAnnouncementInput,
  parseExportRequest,
  planAnnouncementPlacement,
} from "../announcements";

/**
 * Announcements and exports: the two places where the seam decides what a
 * reader sees and where an author's post lands.
 *
 * The read rule is the one that fails quietly: a list that forgets the semester
 * shows next term's exam notice in week one, and nobody reports it because it
 * looks like the college being early.
 */

describe("announcementVisibilityClause", () => {
  it("sees batch-wide announcements plus this semester's, and no other semester's", () => {
    const { sql, params } = announcementVisibilityClause({ cohortId: "b1", semesterId: "sem-7", nowMs: 100 });
    expect(sql).toContain("cohort_id = ?");
    expect(sql).toContain("(semester_id IS NULL OR semester_id = ?)");
    expect(params).toEqual(["b1", "sem-7", 100, 100]);
  });

  it("at batch level, sees only batch-wide announcements", () => {
    const { sql, params } = announcementVisibilityClause({ cohortId: "b1", semesterId: null, nowMs: 100 });
    expect(sql).toContain("semester_id IS NULL");
    expect(sql).not.toContain("(semester_id IS NULL OR");
    expect(params).toEqual(["b1", 100, 100]);
  });

  it("always filters to published, and to the live window", () => {
    const { sql } = announcementVisibilityClause({ cohortId: "b1", semesterId: "sem-7", nowMs: 100 });
    expect(sql).toContain("status = 'published'");
    expect(sql).toContain("(publish_at IS NULL OR publish_at <= ?)");
    expect(sql).toContain("(expires_at IS NULL OR expires_at > ?)");
  });

  it("can be asked for unpublished rows, for the author's own list", () => {
    const { sql, params } = announcementVisibilityClause({ cohortId: "b1", semesterId: "sem-7", nowMs: 100, includeUnpublished: true });
    expect(sql).not.toContain("publish_at");
    expect(params).toEqual(["b1", "sem-7"]);
  });
});

describe("planAnnouncementPlacement", () => {
  it("stamps the scope's batch and semester", () => {
    expect(planAnnouncementPlacement({ scopeCohort: "b1", scopeSemester: "sem-7", mayPost: true }))
      .toEqual({ ok: true, cohortId: "b1", semesterId: "sem-7" });
  });

  it("posts batch-wide from a batch-level scope", () => {
    expect(planAnnouncementPlacement({ scopeCohort: "b1", scopeSemester: null, mayPost: true }))
      .toEqual({ ok: true, cohortId: "b1", semesterId: null });
  });

  it("refuses a body that names another batch", () => {
    expect(planAnnouncementPlacement({ scopeCohort: "b1", scopeSemester: null, mayPost: true, requestedCohort: "b2" }))
      .toEqual({ ok: false, code: "cohort_forbidden" });
  });

  it("refuses a semester outside the scope", () => {
    expect(planAnnouncementPlacement({ scopeCohort: "b1", scopeSemester: "sem-7", mayPost: true, requestedSemester: "sem-8" }))
      .toEqual({ ok: false, code: "semester_forbidden" });
  });

  it("refuses an author with no role in the batch", () => {
    expect(planAnnouncementPlacement({ scopeCohort: "b1", scopeSemester: null, mayPost: false }))
      .toEqual({ ok: false, code: "cohort_forbidden" });
  });
});

describe("parseAnnouncementInput", () => {
  const valid = { title: "Exam moved", bodyMd: "Room 4 at 9", level: "exam" };

  it("accepts a complete announcement", () => {
    expect(parseAnnouncementInput(valid)).toMatchObject({ ok: true, item: { title: "Exam moved", level: "exam", publish: true, pinned: false } });
  });

  it("refuses an empty title, empty body, or an expiry before the publish", () => {
    expect(parseAnnouncementInput({ ...valid, title: "  " })).toEqual({ ok: false, code: "invalid_title" });
    expect(parseAnnouncementInput({ ...valid, bodyMd: "" })).toEqual({ ok: false, code: "invalid_body_md" });
    expect(parseAnnouncementInput({ ...valid, publishAt: 500, expiresAt: 400 })).toEqual({ ok: false, code: "invalid_window" });
  });

  it("refuses a body past the stored-message ceiling, so one post cannot bloat every read", () => {
    // The title was capped at 200 and the body was not capped at all: the
    // route's 1 MB JSON ceiling was the only bound, the row stored it
    // verbatim, and the student read returns up to 50 announcements — one
    // staff post could make every cohort read tens of megabytes. The bound
    // reuses the 8,000-char ceiling the worker already applies to stored
    // assistant messages.
    expect(parseAnnouncementInput({ ...valid, bodyMd: "x".repeat(8_000) })).toMatchObject({ ok: true });
    expect(parseAnnouncementInput({ ...valid, bodyMd: "x".repeat(8_001) })).toEqual({
      ok: false,
      code: "invalid_body_md",
    });
    expect(parseAnnouncementInput({ ...valid, bodyMd: "x".repeat(1_000_000) })).toEqual({
      ok: false,
      code: "invalid_body_md",
    });
  });

  it("refuses an unknown level rather than posting it as info (rounds-69)", () => {
    expect(parseAnnouncementInput({ ...valid, level: "urgent" })).toEqual({ ok: false, code: "invalid_level" });
  });
});

describe("parseExportRequest", () => {
  it("requires a ref for pack, deck and due, and forbids one for all", () => {
    expect(parseExportRequest({ scope: "pack" })).toEqual({ ok: false, code: "invalid_scope_ref" });
    expect(parseExportRequest({ scope: "all", scopeRef: "x" })).toEqual({ ok: false, code: "invalid_scope_ref" });
    expect(parseExportRequest({ scope: "all" })).toMatchObject({ ok: true, request: { scope: "all", scopeRef: null } });
    expect(parseExportRequest({ scope: "deck", scopeRef: "d1" })).toMatchObject({ ok: true, request: { scope: "deck", scopeRef: "d1" } });
  });

  it("refuses an unknown scope", () => {
    expect(parseExportRequest({ scope: "everything" })).toEqual({ ok: false, code: "invalid_scope" });
  });
});

describe("exportAccess", () => {
  const row = { userId: "u1", status: "ready", r2Key: "exports/u1/a.apkg", expiresAt: 5_000 };

  it("lets the owner download a ready, unexpired export", () => {
    expect(exportAccess({ row, callerUserId: "u1", nowMs: 1_000 })).toEqual({ ok: true, key: "exports/u1/a.apkg" });
  });

  it("tells a stranger the export does not exist, rather than that it is not theirs", () => {
    expect(exportAccess({ row, callerUserId: "u2", nowMs: 1_000 })).toEqual({ ok: false, code: "export_unknown" });
  });

  it("refuses one that is not ready or has expired", () => {
    expect(exportAccess({ row: { ...row, status: "building" }, callerUserId: "u1", nowMs: 1_000 })).toEqual({ ok: false, code: "export_not_ready" });
    expect(exportAccess({ row, callerUserId: "u1", nowMs: 5_000 })).toEqual({ ok: false, code: "export_expired" });
  });
});
