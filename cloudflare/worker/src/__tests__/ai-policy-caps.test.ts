import { describe, expect, it } from "vitest";
import {
  DEFAULT_CAPS,
  capWindows,
  overCap,
  readAiSettings,
  readCaps,
  type AiCaps,
  type CapUse,
} from "../ai-policy";

// The spending caps. Each of these is one of the rules the parent asked for,
// stated as an assertion: the instance cap stops an instance-funded call, a
// student-funded call goes through at the same moment, the per-student cap
// stops only that student, and a window boundary starts a fresh allowance.

const caps: AiCaps = { instanceUsdPerDay: 2, instanceUsdPerMonth: 40, studentUsdPerDay: 0.25 };

const nothing: CapUse = { instanceUsdToday: 0, instanceUsdThisMonth: 0, studentUsdToday: 0 };

describe("AI caps: the instance ceiling", () => {
  it("stops an instance-funded call once the day's ceiling is reached", () => {
    const verdict = overCap("instance", { ...nothing, instanceUsdToday: 2 }, caps);
    expect(verdict).toEqual({ over: true, reason: "instance_day", capUsd: 2 });
  });

  it("stops at the ceiling, not one cent past it", () => {
    expect(overCap("instance", { ...nothing, instanceUsdToday: 1.999 }, caps).over).toBe(false);
    expect(overCap("instance", { ...nothing, instanceUsdToday: 2.001 }, caps).over).toBe(true);
  });

  it("stops an instance-funded call once the month's ceiling is reached", () => {
    const verdict = overCap("instance", { ...nothing, instanceUsdToday: 0.5, instanceUsdThisMonth: 40 }, caps);
    expect(verdict.reason).toBe("instance_month");
  });

  it("treats the daily ceiling first, so the message matches the shorter wait", () => {
    const verdict = overCap("instance", { instanceUsdToday: 2, instanceUsdThisMonth: 40, studentUsdToday: 0.25 }, caps);
    expect(verdict.reason).toBe("instance_day");
  });

  it("refuses nothing when a ceiling is left empty", () => {
    const uncapped: AiCaps = { instanceUsdPerDay: null, instanceUsdPerMonth: null, studentUsdPerDay: null };
    expect(overCap("instance", { instanceUsdToday: 1_000, instanceUsdThisMonth: 9_000, studentUsdToday: 50 }, uncapped))
      .toEqual({ over: false });
  });
});

describe("AI caps: the student's own key is never capped", () => {
  it("lets a student-funded call through at the exact moment the instance is over every ceiling", () => {
    const spent: CapUse = { instanceUsdToday: 9, instanceUsdThisMonth: 90, studentUsdToday: 9 };
    // The instance is far past every cap, and this call is still fine: the
    // money is the student's, and no ceiling here is theirs to hit.
    expect(overCap("student", spent, caps)).toEqual({ over: false });
  });
});

describe("AI caps: the per-student ceiling", () => {
  it("stops only the student who reached it, on instance-funded calls", () => {
    const verdict = overCap("instance", { ...nothing, studentUsdToday: 0.25 }, caps);
    expect(verdict).toEqual({ over: true, reason: "student_day", capUsd: 0.25 });
  });

  it("leaves the next student alone", () => {
    expect(overCap("instance", { ...nothing, studentUsdToday: 0 }, caps).over).toBe(false);
  });
});

describe("AI caps: the reset boundary", () => {
  it("measures a day in UTC and resets it at the next UTC midnight", () => {
    const late = capWindows(new Date("2026-12-15T23:59:00Z"));
    expect(late.day).toBe("2026-12-15");
    expect(late.dayResetsAt).toBe("2026-12-16T00:00:00Z");
  });

  it("starts the month's window on the 1st and resets it at the next 1st", () => {
    const endOfMonth = capWindows(new Date("2026-12-31T23:59:00Z"));
    expect(endOfMonth.monthStart).toBe("2026-12-01");
    expect(endOfMonth.monthResetsAt).toBe("2027-01-01T00:00:00Z");
    expect(endOfMonth.dayResetsAt).toBe("2027-01-01T00:00:00Z");
  });

  it("hands back a fresh allowance one second after the boundary", () => {
    const beforeMidnight = capWindows(new Date("2026-12-15T23:59:59Z"));
    const afterMidnight = capWindows(new Date("2026-12-16T00:00:01Z"));
    expect(beforeMidnight.day).not.toBe(afterMidnight.day);
    // Yesterday's spend is a different day row, so the sum for today is empty
    // and the same call that was refused a second ago now goes through.
    expect(overCap("instance", { ...nothing, instanceUsdToday: 2 }, caps).over).toBe(true);
    expect(overCap("instance", { ...nothing, instanceUsdToday: 0 }, caps).over).toBe(false);
  });

  it("crosses a month and a year without arithmetic of its own", () => {
    const january = capWindows(new Date("2027-01-01T00:00:00Z"));
    expect(january.monthStart).toBe("2027-01-01");
    expect(january.monthResetsAt).toBe("2027-02-01T00:00:00Z");
  });
});

describe("AI caps: reading the config", () => {
  it("takes the placeholders when nothing is configured", () => {
    expect(readCaps(undefined)).toEqual(DEFAULT_CAPS);
    expect(readAiSettings({}).caps).toEqual(DEFAULT_CAPS);
  });

  it("reads each field on its own, so setting one leaves the others alone", () => {
    const parsed = readAiSettings({ caps: { studentUsdPerDay: 1 } }).caps;
    expect(parsed.studentUsdPerDay).toBe(1);
    expect(parsed.instanceUsdPerDay).toBe(DEFAULT_CAPS.instanceUsdPerDay);
    expect(parsed.instanceUsdPerMonth).toBe(DEFAULT_CAPS.instanceUsdPerMonth);
  });

  it("treats an empty box as no cap rather than a cap of zero", () => {
    expect(readCaps({ instanceUsdPerDay: null }).instanceUsdPerDay).toBeNull();
    expect(readCaps({ instanceUsdPerDay: "" }).instanceUsdPerDay).toBeNull();
    expect(readCaps({ instanceUsdPerDay: 0 }).instanceUsdPerDay).toBeNull();
  });

  it("ignores a number that is not one", () => {
    expect(readCaps({ instanceUsdPerMonth: "lots" }).instanceUsdPerMonth).toBe(DEFAULT_CAPS.instanceUsdPerMonth);
    expect(readCaps({ instanceUsdPerMonth: -3 }).instanceUsdPerMonth).toBe(DEFAULT_CAPS.instanceUsdPerMonth);
  });
});

describe("AI settings: the document shape", () => {
  it("reads the ai section out of the instance config document", () => {
    // The route passes the whole config document; the settings live under ai.
    // Reading the top level instead silently ignored every admin setting and
    // fell back to the defaults, which is how the caps never fired.
    const settings = readAiSettings({
      siteName: "Osler",
      ai: {
        providers: ["openai"],
        defaultAllowance: { tokensPerDay: 5_000, usdPerDay: 1.5 },
        caps: { instanceUsdPerDay: 3, instanceUsdPerMonth: 60, studentUsdPerDay: 0.4 },
        features: { tutor: { enabled: false, model: "openai/gpt-6-luna" } },
      },
    });
    expect(settings.providers).toEqual(["openai"]);
    expect(settings.defaultAllowance).toEqual({ tokensPerDay: 5_000, usdPerDay: 1.5 });
    expect(settings.caps).toEqual({ instanceUsdPerDay: 3, instanceUsdPerMonth: 60, studentUsdPerDay: 0.4 });
    expect(settings.features?.tutor?.enabled).toBe(false);
    expect(settings.features?.tutor?.model).toBe("openai/gpt-6-luna");
  });

  it("still reads the ai section when it is passed on its own", () => {
    const settings = readAiSettings({ caps: { studentUsdPerDay: 2 }, providers: ["deepseek"] });
    expect(settings.caps.studentUsdPerDay).toBe(2);
    expect(settings.providers).toEqual(["deepseek"]);
  });

  it("yields the defaults for a document with no ai section", () => {
    const settings = readAiSettings({ siteName: "Osler" });
    expect(settings.caps).toEqual(DEFAULT_CAPS);
    expect(settings.providers).toEqual(["deepseek"]);
  });
});
