/**
 * Round 79: identity/filter params still widened silently, the same
 * family as rounds 62-78, in the doors those rounds had not reached.
 * Absent keeps each default; a present-but-blank (or clipped/control)
 * spelling refuses before any scan, roster or rollup.
 *
 * 1. Staff grants: userId= listed the whole staff roster in scope.
 * 2. Audit log: action=/q=/from=/to= dropped its constraint and
 *    answered the whole log.
 * 3. Semester requests: cohort= listed every batch in scope.
 * 4. Billing access: userId= resolved by username instead, cohortId=
 *    viewed the home cohort, semesterId= every semester.
 * 5. Searches: users/content/bank-questions q= listed everybody /
 *    the whole shelf / every question.
 * 6. Analytics: question-stats uid= widened to the pack rollup and
 *    question-quality pack= to the pack list; over-long spellings
 *    clipped to a different pack instead of refusing.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Wiring the webhook dispatcher to its events remains pending.
 */
import { describe, expect, it } from "vitest";
import rawAdmin from "../admin.ts?raw";
import rawAnalytics from "../analytics.ts?raw";
import rawBanks from "../question-banks.ts?raw";
import { validateAdminUsersListParams } from "../admin-users";
import { sourceText } from "./source-text";

const admin = sourceText(rawAdmin);
const analytics = sourceText(rawAnalytics);
const banks = sourceText(rawBanks);

describe("blank identity params refuse instead of widening", () => {
  it("staff-grants userId and semester-requests cohort", () => {
    expect(admin).toContain("userId !== null && !userId.trim()");
    expect(admin).toContain("userId must name a user or be omitted");
    expect(admin).toContain("cohortParam !== null && !cohortParam.trim()");
  });

  it("billing access identity and scope", () => {
    expect(admin).toContain('["userId", "username", "cohortId", "semesterId"]');
    expect(admin).toContain("must name a value or be omitted");
  });
});

describe("blank audit filters refuse instead of answering the whole log", () => {
  it("action/q/from/to are checked, and the bound no longer reads blank as unbounded", () => {
    expect(admin).toContain('["action", "q", "from", "to"]');
    expect(admin).not.toContain('if (raw === null || raw === "") return 0;');
  });
});

describe("blank searches refuse instead of listing everything", () => {
  it("users q is refused by the pure validator", () => {
    expect(validateAdminUsersListParams({})).toBeNull();
    expect(validateAdminUsersListParams({ q: "eyad" })).toBeNull();
    expect(validateAdminUsersListParams({ q: "" })).toContain("q");
    expect(validateAdminUsersListParams({ q: "   " })).toContain("q");
  });

  it("content and bank-questions q", () => {
    expect(admin).toContain('url.searchParams.get("q") !== null && !q');
    expect(banks).toContain('ctx.url.searchParams.get("q") !== null && !q');
  });
});

describe("present-but-invalid analytics pack ids refuse instead of rolling up", () => {
  it("question-stats uid and question-quality pack refuse before the cache", () => {
    expect(analytics).toContain("rawUidParam !== null && uid !== rawUidParam");
    expect(analytics).toContain("rawPackParam !== null && pack !== rawPackParam");
    expect(analytics.indexOf("uid !== rawUidParam")).toBeLessThan(
      analytics.indexOf('"/v1/admin/analytics/question-stats"') + 2000,
    );
  });
});
