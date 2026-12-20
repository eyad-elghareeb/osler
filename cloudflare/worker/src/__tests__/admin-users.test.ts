import { describe, it, expect } from "vitest";
import { buildAdminUsersListQuery } from "../admin-users";

describe("buildAdminUsersListQuery", () => {
  it("returns no filter and newest-first by default", () => {
    const r = buildAdminUsersListQuery({});
    expect(r.where).toBe("");
    expect(r.binds).toEqual([]);
    expect(r.orderBy).toBe("created_at DESC");
  });

  it("builds the text search with escaped LIKE wildcards", () => {
    const r = buildAdminUsersListQuery({ q: "100%_x\\y" });
    expect(r.where).toContain("username LIKE ?");
    expect(r.binds).toEqual(["%100\\%\\_x\\\\y%", "%100\\%\\_x\\\\y%", "%100\\%\\_x\\\\y%"]);
  });

  it("accepts known roles and ignores unknown ones", () => {
    // The effective role: admin is the stored column, content_admin is a scope
    // row, and student is the column minus the scope.
    expect(buildAdminUsersListQuery({ role: "admin" }).where).toBe("WHERE role = 'admin'");
    expect(buildAdminUsersListQuery({ role: "admin" }).binds).toEqual([]);
    expect(buildAdminUsersListQuery({ role: "content_admin" }).where).toContain("us.scope = 'content_admin'");
    expect(buildAdminUsersListQuery({ role: "student" }).where).toContain("NOT EXISTS (SELECT 1 FROM user_scopes");
    expect(buildAdminUsersListQuery({ role: "superadmin" }).where).toBe("");
    expect(buildAdminUsersListQuery({ role: "superadmin" }).binds).toEqual([]);
  });

  it("maps tri-state flags to the right predicates", () => {
    expect(buildAdminUsersListQuery({ hasPassword: "1" }).where).toContain("has_password = 1");
    expect(buildAdminUsersListQuery({ hasPassword: "0" }).where).toContain("has_password = 0");
    expect(buildAdminUsersListQuery({ hasGoogle: "1" }).where).toContain("EXISTS (SELECT 1 FROM auth_identities");
    expect(buildAdminUsersListQuery({ hasGoogle: "0" }).where).toContain("NOT EXISTS (SELECT 1 FROM auth_identities");
    expect(buildAdminUsersListQuery({ hasEmail: "1" }).where).toContain("email IS NOT NULL");
    expect(buildAdminUsersListQuery({ hasEmail: "0" }).where).toContain("email IS NULL");
    expect(buildAdminUsersListQuery({ hasKey: "1" }).where).toContain("gemini_api_key IS NOT NULL");
    expect(buildAdminUsersListQuery({ hasKey: "0" }).where).toContain("gemini_api_key IS NULL");
    expect(buildAdminUsersListQuery({ verified: "1" }).where).toContain("email_verified_at IS NOT NULL");
    expect(buildAdminUsersListQuery({ verified: "0" }).where).toContain("email_verified_at IS NULL");
  });

  it("ignores garbage flag values", () => {
    const r = buildAdminUsersListQuery({ hasPassword: "yes", verified: "2" });
    expect(r.where).toBe("");
  });

  it("combines search, filters, and sort in one WHERE", () => {
    const r = buildAdminUsersListQuery({ q: "eyad", role: "student", verified: "1", sort: "username" });
    expect(r.where).toBe(
      "WHERE (username LIKE ? ESCAPE '\\' OR display_name LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\') AND role != 'admin' AND NOT EXISTS (SELECT 1 FROM user_scopes us WHERE us.user_id = users.id AND us.scope = 'content_admin') AND (email_verified_at IS NOT NULL AND email_verified_at > 0)",
    );
    expect(r.binds).toEqual(["%eyad%", "%eyad%", "%eyad%"]);
    expect(r.orderBy).toBe("username COLLATE NOCASE ASC");
  });

  it("allowlist sort with fallback to newest", () => {
    expect(buildAdminUsersListQuery({ sort: "oldest" }).orderBy).toBe("created_at ASC");
    expect(buildAdminUsersListQuery({ sort: "name" }).orderBy).toBe("display_name COLLATE NOCASE ASC");
    expect(buildAdminUsersListQuery({ sort: "updated" }).orderBy).toBe("updated_at DESC");
    expect(buildAdminUsersListQuery({ sort: "created_at; DROP TABLE users" }).orderBy).toBe("created_at DESC");
  });
});

describe("the cohort parameter on the users list", () => {
  it("changes nothing when it is absent", () => {
    // The rule for every narrowing read: no parameter means the query the list
    // has always run, byte for byte, so the control cannot alter a default.
    const before = buildAdminUsersListQuery({ q: "sam", role: "admin" });
    const withScope = buildAdminUsersListQuery({
      q: "sam",
      role: "admin",
      cohort: { all: true, clause: "", params: [] },
    });
    expect(withScope.where).toBe(before.where);
    expect(withScope.binds).toEqual(before.binds);
    expect(withScope.orderBy).toBe(before.orderBy);
  });

  it("narrows to one cohort, and only ever narrows", () => {
    const r = buildAdminUsersListQuery({ cohort: { all: false, clause: " AND users.cohort_id = ?", params: ["2027"] } });
    expect(r.where).toBe("WHERE users.cohort_id = ?");
    expect(r.binds).toEqual(["2027"]);
    // With a filter present, the cohort is one more AND - never an OR.
    const withQ = buildAdminUsersListQuery({ q: "sam", cohort: { all: false, clause: " AND users.cohort_id = ?", params: ["2027"] } });
    expect(withQ.where).toBe("WHERE (username LIKE ? ESCAPE '\\' OR display_name LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\') AND users.cohort_id = ?");
    expect(withQ.binds).toEqual(["%sam%", "%sam%", "%sam%", "2027"]);
  });
});
