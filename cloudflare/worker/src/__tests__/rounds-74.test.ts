/**
 * Round 74: config/filter fields still changed meaning silently, the same
 * family as rounds 62-73, in the config-write and admin-list doors those
 * rounds had not reached. Absent/null keeps each default; every other
 * present spelling refuses before any write.
 *
 * 1. validateAiConfig checked models/providers/caps but not the rest of
 *    the section it guards: an empty providers/studentKeyProviders list
 *    read back as the default list (re-enabling google / student keys),
 *    a feature prompt clipped at 4,000, temperature/maxTokens/cache/
 *    cacheTtlSec/allowance garbage swapped for defaults, and the whole
 *    voice ceiling set unchecked — minutes 0 read as 60, a $0 voice cap
 *    read as the $1/$10 default, price 0 read as 23,000 micros/min.
 * 2. worker.access had no write-side check at all on either config door
 *    (admin PUT, MCP update_config): mode "invite-only" saved cleanly
 *    and left registration open, "true" flags stayed off, and MCP also
 *    lacked the admin route's worker.email.provider check.
 * 3. Admin list filters fell back instead of refusing: semester-request
 *    status "approved" listed the pending queue, entitlements
 *    subjectType garbage looked the id up as a user, and r2-keys scope
 *    garbage listed content-files.
 *
 * No new user-facing strings (the prompt box only gains the same 4,000
 * cap the worker keeps), so no Arabic translation is owed.
 */
import { describe, expect, it } from "vitest";
import { validateAccessConfig } from "../access";
import { validateAiConfig } from "../ai-policy";
import rawAdmin from "../admin.ts?raw";
import rawTools from "../mcp/tools.ts?raw";
import rawConfigValidation from "../config-validation.ts?raw";
import { sourceText } from "./source-text";

const admin = sourceText(rawAdmin);
const tools = sourceText(rawTools);
const configValidation = sourceText(rawConfigValidation);

describe("ai config refuses what the reader would rewrite", () => {
  it("accepts a full valid section, defaults and no-cap spellings included", () => {
    expect(validateAiConfig({
      providers: ["google"],
      studentKeyProviders: ["google"],
      studentKeyRateLimitPerMin: 20,
      logPayloads: false,
      gateway: { accountId: "acct", id: "gw" },
      features: {
        tutor: {
          enabled: true, temperature: 0.4, maxTokens: 1024, prompt: "Be brief",
          cache: true, cacheTtlSec: 3600, allowance: { tokensPerDay: 1000, usdPerDay: 0.1 },
        },
      },
      voice: {
        enabled: true, maxSecondsPerSession: 600, minutesPerDayPerStudent: null,
        usdPerDayPerStudent: null, usdPerDay: 10, priceMicrosPerMin: 23000,
      },
      caps: { instanceUsdPerDay: 0, studentUsdPerDay: null },
      defaultAllowance: { tokensPerDay: 60000, usdPerDay: 0 },
    })).toEqual({ ok: true });
    expect(validateAiConfig({})).toEqual({ ok: true });
  });

  it("empty provider lists refuse instead of re-enabling the defaults", () => {
    expect(validateAiConfig({ providers: [] }).ok).toBe(false);
    expect(validateAiConfig({ studentKeyProviders: [] }).ok).toBe(false);
  });

  it("feature fields refuse garbage, fractions and the clipped prompt", () => {
    for (const feature of [
      { temperature: "hot" }, { temperature: -1 },
      { maxTokens: 1.5 }, { maxTokens: -1 }, { maxTokens: "1024" },
      { prompt: 42 }, { prompt: "x".repeat(4001) },
      { cache: "true" }, { cacheTtlSec: 0 }, { cacheTtlSec: 1.5 },
      { allowance: { tokensPerDay: 1.5 } }, { allowance: { usdPerDay: -1 } },
      { allowance: "lots" },
    ]) {
      expect(validateAiConfig({ features: { tutor: feature } }).ok).toBe(false);
    }
    expect(validateAiConfig({ features: { tutor: { prompt: "x".repeat(4000) } } }).ok).toBe(true);
  });

  it("voice ceilings and price refuse the spellings that read as defaults", () => {
    for (const voice of [
      { maxSecondsPerSession: 29 }, { maxSecondsPerSession: 1801 },
      { maxSecondsPerSession: 600.5 }, { maxSecondsPerSession: "600" },
      { minutesPerDayPerStudent: 0 }, { minutesPerDayPerStudent: -5 },
      { usdPerDayPerStudent: 0 }, { usdPerDay: 0 }, { usdPerDay: "10" },
      { priceMicrosPerMin: 0 }, { priceMicrosPerMin: 23000.5 },
    ]) {
      expect(validateAiConfig({ voice }).ok).toBe(false);
    }
  });

  it("rate limit, log flag and gateway ids refuse present-but-invalid", () => {
    expect(validateAiConfig({ studentKeyRateLimitPerMin: 1.5 }).ok).toBe(false);
    expect(validateAiConfig({ studentKeyRateLimitPerMin: -1 }).ok).toBe(false);
    expect(validateAiConfig({ logPayloads: "true" }).ok).toBe(false);
    expect(validateAiConfig({ gateway: { accountId: " ", id: "gw" } }).ok).toBe(false);
    expect(validateAiConfig({ gateway: { accountId: "acct", id: "" } }).ok).toBe(false);
    expect(validateAiConfig({ defaultAllowance: { tokensPerDay: 1.5 } }).ok).toBe(false);
  });
});

describe("access config refuses a mode that would leave the door open", () => {
  it("absent/null and the documented spellings pass", () => {
    expect(validateAccessConfig(undefined)).toEqual({ ok: true });
    expect(validateAccessConfig(null)).toEqual({ ok: true });
    expect(validateAccessConfig({ mode: "invite", allowGuests: false, requestsOpen: true, requireEmail: true, guestRenewalDays: 180 })).toEqual({ ok: true });
    expect(validateAccessConfig({ mode: "open", guestRenewalDays: null })).toEqual({ ok: true });
  });

  it("unknown modes, string flags and garbage renewal days refuse", () => {
    for (const access of [
      { mode: "invite-only" }, { mode: "invte" }, { mode: true }, { mode: "" },
      { allowGuests: "true" }, { requestsOpen: "false" }, { requireEmail: 1 },
      { guestRenewalDays: 0 }, { guestRenewalDays: 1.5 },
      { guestRenewalDays: "30" }, { guestRenewalDays: 3651 },
      "invite", [],
    ]) {
      expect(validateAccessConfig(access).ok).toBe(false);
    }
  });

  it("both config doors enforce it, and MCP gained the email check", () => {
    // Both doors run the one shared document validator, which carries the
    // access and email-provider checks — MCP included.
    expect(admin).toContain("validateConfigDocument(");
    expect(tools).toContain("validateConfigDocument(");
    expect(configValidation).toContain("validateAccessConfig(");
    expect(configValidation).toContain("worker.email.provider");
  });
});

describe("admin list filters refuse unknown values", () => {
  it("semester status, entitlement subjectType and r2 scope are enums", () => {
    expect(admin).toContain('parseOptionalEnum(url.searchParams.get("status") ?? undefined, ["pending", "all"] as const)');
    expect(admin).toContain('parseOptionalEnum(url.searchParams.get("subjectType") ?? undefined, ["user", "cohort"] as const)');
    expect(admin).toContain('parseOptionalEnum(url.searchParams.get("scope") ?? undefined, ["content-files", "content-staging", "content"] as const)');
    expect(admin).not.toContain('url.searchParams.get("status") === "all" ? "all" : "pending"');
    expect(admin).not.toContain('url.searchParams.get("subjectType") === "cohort" ? "cohort" : "user"');
  });
});
