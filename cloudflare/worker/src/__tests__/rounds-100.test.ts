/**
 * Round 100: the config doors validated `ai` and `worker.access` (round 74)
 * but not the rest of what `refreshWorkerPlan` reads from the same document.
 * Every reader there is lenient by design — a stored typo must not lock a
 * running instance — so a save through admin PUT /v1/admin/config or MCP
 * update_config could silently become a different instance than the one the
 * admin wrote:
 *
 * - `worker.paidPlan: "true"` read as a free instance (40-op ledger).
 * - `worker.guestEpoch: "revoke"` / 1.5 / -1 read as epoch 0/1, quietly
 *   un-revoking every guest credential the bump was meant to kill.
 * - `worker.billing` had no write check on either config door at all (the
 *   dedicated billing route only counted dropped plans/packs): a paid pack
 *   id the parser drops (`qbank//cardio`) opened for free, a plan field
 *   typo (`answersPerday`) vanished, answers/voice/storage clamped or
 *   floored, protection `"false"` stayed on.
 * - `worker.cohorts` host/default typos dropped the mapping, so that host
 *   served the default cohort; `worker.origins` entries that are not
 *   origins dropped out of the CORS set.
 * - `engines: { quiz: { enabled: "false" } }` (or a typo'd engine id) left
 *   the engine serving.
 *
 * Absent keeps each default; present-but-reinterpreted refuses at the write,
 * on both config doors and the billing route. No UI strings, so no Arabic
 * translation is owed.
 */
import { describe, expect, it } from "vitest";
import { validateBillingSettings } from "../entitlements";
import { validateCohortSettings, validateWorkerOrigins } from "../tenant";
import { validateEngineSettings } from "../engine-gate";
import { validateInstanceConfig } from "../worker-plan";
import rawAdmin from "../admin.ts?raw";
import rawTools from "../mcp/tools.ts?raw";
import rawConfigValidation from "../config-validation.ts?raw";
import { sourceText } from "./source-text";

const admin = sourceText(rawAdmin);
const tools = sourceText(rawTools);
const configValidation = sourceText(rawConfigValidation);

const VALID_BILLING = {
  plans: [
    {
      id: "pro",
      name: "Pro",
      priceLabel: "EGP 200 / term",
      answersPerDay: 50,
      voiceMinutesPerDay: 30,
      aiAllowance: { tokensPerDay: 90_000, usdPerDay: 0.5 },
      storageBytes: 500_000_000,
      packIds: ["qbank/cardio"],
    },
    // The billing panel's own new-plan shape: blank name/price, no numbers.
    { id: "basic", name: "", priceLabel: "", aiAllowance: {} },
  ],
  paidPacks: ["qbank/cardio", "library/atlas"],
  protection: { blockCopy: false, blockPrint: true, blockSelect: true, blockContextMenu: false },
};

describe("billing config refuses what the reader would rewrite", () => {
  it("absent and the panel's valid shapes pass", () => {
    expect(validateBillingSettings(undefined)).toEqual({ ok: true });
    expect(validateBillingSettings(null)).toEqual({ ok: true });
    expect(validateBillingSettings({})).toEqual({ ok: true });
    expect(validateBillingSettings(VALID_BILLING)).toEqual({ ok: true });
  });

  it("dropped plans and paid packs refuse instead of opening for free", () => {
    for (const billing of [
      "pro",
      [],
      { plans: "pro" },
      { plans: [{ id: "Pro" }] },
      { plans: [{ id: "-pro" }] },
      { plans: [{ id: "pro" }, { id: "pro" }] },
      { plans: Array.from({ length: 13 }, (_, i) => ({ id: `p${i}` })) },
      { paidPacks: "qbank/cardio" },
      { paidPacks: ["qbank//cardio"] },
      { paidPacks: ["../qbank/cardio"] },
      { paidPacks: ["qbank/cardio", "qbank/cardio"] },
      { plans: [{ id: "pro", packIds: ["qbank//cardio"] }] },
      { plans: [{ id: "pro", packIds: "qbank/cardio" }] },
    ]) {
      expect(validateBillingSettings(billing).ok).toBe(false);
    }
  });

  it("clamped, floored, dropped and typo'd plan fields refuse", () => {
    for (const plan of [
      { id: "pro", answersPerday: 50 },
      { id: "pro", answersPerDay: 5001 },
      { id: "pro", answersPerDay: 2.5 },
      { id: "pro", answersPerDay: 0 },
      { id: "pro", answersPerDay: "50" },
      { id: "pro", voiceMinutesPerDay: 1441 },
      { id: "pro", voiceMinutesPerDay: 0 },
      { id: "pro", storageBytes: 8 * 1024 * 1024 * 1024 + 1 },
      { id: "pro", storageBytes: 1.5 },
      { id: "pro", name: "x".repeat(41) },
      { id: "pro", name: 42 },
      { id: "pro", priceLabel: "x".repeat(61) },
      { id: "pro", aiAllowance: { tokensPerDay: 0 } },
      { id: "pro", aiAllowance: { tokensPerDay: 1.5 } },
      { id: "pro", aiAllowance: { usdPerDay: 0 } },
      { id: "pro", aiAllowance: { usdPerDay: -1 } },
      { id: "pro", aiAllowance: "lots" },
    ]) {
      expect(validateBillingSettings({ plans: [plan] }).ok).toBe(false);
    }
    expect(validateBillingSettings({ planz: [] }).ok).toBe(false);
    expect(validateBillingSettings({ protection: { blockCopy: "false" } }).ok).toBe(false);
    expect(validateBillingSettings({ protection: { blockcopy: false } }).ok).toBe(false);
    expect(validateBillingSettings({ protection: "off" }).ok).toBe(false);
  });
});

describe("cohort and origin config refuse dropped mappings", () => {
  it("valid cohort maps and origins pass", () => {
    expect(validateCohortSettings(undefined)).toEqual({ ok: true });
    expect(validateCohortSettings(null)).toEqual({ ok: true });
    expect(validateCohortSettings({ default: "batch-61", hosts: { "2027.example.com": "batch-62" } })).toEqual({ ok: true });
    expect(validateWorkerOrigins(undefined)).toEqual({ ok: true });
    expect(validateWorkerOrigins(["https://2027.example.com", "https://2028.example.com/", "http://localhost:3000"])).toEqual({ ok: true });
  });

  it("a host or default the reader drops refuses", () => {
    for (const cohorts of [
      "batch-61",
      { default: "Batch 61" },
      { default: "" },
      { default: 61 },
      { hosts: [] },
      { hosts: { "https://2027.example.com": "batch-62" } },
      { hosts: { "2027.example.com": "Batch 62" } },
      { hosts: { "2027.example.com": "" } },
      { hostz: {} },
    ]) {
      expect(validateCohortSettings(cohorts).ok).toBe(false);
    }
    for (const origins of [
      "https://2027.example.com",
      ["2027.example.com"],
      ["https://2027.example.com/path"],
      ["http://2027.example.com"],
      [""],
      [42],
    ]) {
      expect(validateWorkerOrigins(origins).ok).toBe(false);
    }
  });
});

describe("engine toggles refuse spellings that leave the engine on", () => {
  it("the shipped config shape passes, labels included", () => {
    expect(validateEngineSettings(undefined)).toEqual({ ok: true });
    expect(validateEngineSettings({
      quiz: { enabled: true },
      exam: { enabled: false, label: "Exams", singular: "Exam" },
    })).toEqual({ ok: true });
  });

  it("string flags, typo'd ids and non-object entries refuse", () => {
    for (const engines of [
      "quiz",
      { quiz: { enabled: "false" } },
      { quiz: false },
      { quzi: { enabled: false } },
      { quiz: { enabled: false, label: 42 } },
    ]) {
      expect(validateEngineSettings(engines).ok).toBe(false);
    }
  });
});

describe("the whole config document refuses a reinterpreted worker section", () => {
  it("absent sections and a full valid document pass", () => {
    expect(validateInstanceConfig({})).toEqual({ ok: true });
    expect(validateInstanceConfig({
      worker: {
        paidPlan: true,
        guestEpoch: 3,
        billing: VALID_BILLING,
        cohorts: { default: "default", hosts: { "2027.example.com": "batch-62" } },
        origins: ["https://2027.example.com"],
        // Sections with their own validators/readers stay untouched here.
        access: { mode: "invite" },
        email: { provider: "resend" },
        ai: { gatewayUrl: "https://gateway.example.com" },
      },
      engines: { quiz: { enabled: true }, exam: { enabled: false } },
    })).toEqual({ ok: true });
  });

  it("paidPlan and guestEpoch spellings that read as free/un-revoked refuse", () => {
    for (const worker of [
      "paid",
      { paidPlan: "true" },
      { paidPlan: 1 },
      { paidPlan: null },
      { guestEpoch: "3" },
      { guestEpoch: "revoke" },
      { guestEpoch: 1.5 },
      { guestEpoch: -1 },
      { guestEpoch: null },
      { billing: { paidPacks: ["qbank//cardio"] } },
      { cohorts: { hosts: { "2027.example.com": "Batch 62" } } },
      { origins: ["2027.example.com"] },
    ]) {
      expect(validateInstanceConfig({ worker }).ok).toBe(false);
    }
    expect(validateInstanceConfig({ engines: { quiz: { enabled: "false" } } }).ok).toBe(false);
  });

  it("both config doors and the billing route enforce it", () => {
    // Both doors run the one shared document validator, which is where
    // validateInstanceConfig now lives — a door that grows its own subset
    // again fails here.
    expect(admin).toContain("validateConfigDocument(");
    expect(admin).toContain("validateBillingSettings(");
    expect(tools).toContain("validateConfigDocument(");
    expect(configValidation).toContain("validateInstanceConfig(");
  });
});
